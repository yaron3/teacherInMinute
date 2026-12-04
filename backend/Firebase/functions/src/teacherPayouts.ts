// ─── Teacher payouts (admin) ─────────────────────────────────────────────────
//
// The admin console's Teacher Payouts page:
//
//   adminTeacherPayoutScan        — who is owed what, through last month
//   adminRecordTeacherPayout      — "mark as paid": adds a record to the log
//   adminListTeacherPayouts       — the payout log
//   adminDeleteTeacherPayout      — undo a teacher's latest record
//   adminSendPayoutMethodReminder — email a teacher with no payout account,
//                                   from payments@moreh-lerega.co.il
//
// The log lives in `teacherPayouts`, one document per payout, written only
// here (firestore.rules denies clients). The scan logic is in
// ./teacherPayoutScan.

import * as admin from "firebase-admin";
import { logger } from "firebase-functions";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

import { assertAdmin, pushTokensOf } from "./admin";
import { sendAdminPush } from "./fcm";
import {
  INBOX_COLLECTION,
  PAYOUT_METHOD_REMINDER_INBOX_ID,
  PayoutSentMessage,
  payoutInboxId,
  payoutMethodReminderMessage,
  payoutSentMessage,
} from "./inboxMessages";
import { DEMO_USER_FIELD, readDemoUserUids } from "./demoUsers";
import { DEFAULT_CURRENCY } from "./pricing";
import { PayoutMethod, payoutMethodSummary } from "./payoutMethod";
import { paymentsSmtpConfig, sendMail } from "./mailer";
import { contactEmailFor, storedContactEmail } from "./contactEmail";
import { CompletedQuestion, summarizeCompletedQuestions } from "./earnings";
import {
  Amounts,
  PAYOUT_NOTICES_COLLECTION,
  PayoutInputError,
  PayoutLesson,
  PayoutRecordLite,
  TEACHER_PAYOUTS_COLLECTION,
  TeacherUnpaid,
  anyDateToMs,
  inPayoutPeriod,
  isInPaidPeriod,
  LESSON_DISAPPROVALS_COLLECTION,
  UNDONE_PAYOUTS_COLLECTION,
  parsePayoutUndo,
  parseDisapproval,
  latestPayoutByTeacher,
  lessonFromQuestion,
  parsePaidAmounts,
  parsePaidDate,
  parsePaidVia,
  payoutPeriodEnd,
  summarizeUnpaidEarnings,
} from "./teacherPayoutScan";

const firestore = admin.firestore();

/** Bounds the read cost of one scan; far above the platform's lesson count. */
const MAX_SCANNED_LESSONS = 50_000;
/** The question fields the scan reads — `select` keeps the read small. */
const LESSON_FIELDS = [
  "status",
  "teacherUid",
  "teacherEarnings",
  "currencyCode",
  "durationSeconds",
  "endedAt",
  "completedAt",
  "finishedAt",
];
const NOTICE_SUBJECT_MAX = 200;
const NOTICE_TEXT_MAX = 10_000;
const NOTE_MAX = 1_000;

/** Turns a validation error into one the console shows as-is. */
function rethrowInput(err: unknown): never {
  if (err instanceof PayoutInputError) throw new HttpsError("invalid-argument", err.message);
  throw err;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function payoutFromDoc(doc: admin.firestore.DocumentSnapshot): PayoutRecordLite | null {
  const data = doc.data();
  if (!data) return null;
  const teacherUid = text(data.teacherUid);
  const periodEndMs = anyDateToMs(data.periodEnd);
  if (!teacherUid || periodEndMs === null) return null;
  return {
    id: doc.id,
    teacherUid,
    periodEndMs,
    throughMonth: text(data.throughMonth),
    paidAtMs: anyDateToMs(data.paidAt),
    amounts: (data.amounts ?? {}) as Amounts,
  };
}

/** Timestamps → millis, for the console. */
function serialize(value: unknown): unknown {
  if (value instanceof Timestamp) return value.toMillis();
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]));
  }
  return value;
}

/** Firebase Auth records for `uids`, 100 to a call (the API's maximum). */
async function authUsers(uids: string[]): Promise<Map<string, admin.auth.UserRecord>> {
  const map = new Map<string, admin.auth.UserRecord>();
  for (let i = 0; i < uids.length; i += 100) {
    const { users } = await admin.auth().getUsers(uids.slice(i, i + 100).map((uid) => ({ uid })));
    for (const user of users) map.set(user.uid, user);
  }
  return map;
}

async function userDocs(uids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < uids.length; i += 300) {
    const refs = uids.slice(i, i + 300).map((uid) => firestore.collection("users").doc(uid));
    if (!refs.length) continue;
    for (const snap of await firestore.getAll(...refs)) {
      map.set(snap.id, (snap.data() ?? {}) as Record<string, unknown>);
    }
  }
  return map;
}

function createdAtMs(doc: Record<string, unknown> | undefined, auth: admin.auth.UserRecord | undefined): number | null {
  const fromDoc = anyDateToMs(doc?.createdAt);
  if (fromDoc !== null) return fromDoc;
  const fromAuth = auth?.metadata.creationTime ? Date.parse(auth.metadata.creationTime) : NaN;
  return Number.isNaN(fromAuth) ? null : fromAuth;
}

function storedPayoutMethod(doc: Record<string, unknown> | undefined): PayoutMethod | null {
  const method = doc?.payoutMethod as PayoutMethod | undefined;
  if (!method || typeof method !== "object") return null;
  if (method.type !== "bank" && method.type !== "bit" && method.type !== "paypal") return null;
  return method;
}

function teacherName(doc: Record<string, unknown> | undefined, auth: admin.auth.UserRecord | undefined): string {
  return text(doc?.fullName) || text(auth?.displayName) || text(auth?.email) || "";
}

/** "he" or "en" — the language the teacher's app was last running in. */
function teacherLanguage(doc: Record<string, unknown> | undefined): "he" | "en" {
  const status = (doc?.deviceStatus ?? {}) as Record<string, unknown>;
  return text(status.appLanguage) === "he" ? "he" : "en";
}

// ─── adminTeacherPayoutScan ──────────────────────────────────────────────────

export const adminTeacherPayoutScan = onCall({ timeoutSeconds: 300 }, async (req) => {
  assertAdmin(req);
  const { throughMonth: requested, includeDemo } = (req.data ?? {}) as {
    throughMonth?: unknown;
    includeDemo?: unknown;
  };

  const now = new Date();
  let period: { throughMonth: string; periodEndMs: number };
  try {
    period = payoutPeriodEnd(now, requested);
  } catch (err) {
    rethrowInput(err);
  }

  const [questionSnap, payoutSnap, demoUids, disapprovalSnap] = await Promise.all([
    firestore
      .collection("questions")
      .where("status", "==", "completed")
      .select(...LESSON_FIELDS)
      .limit(MAX_SCANNED_LESSONS)
      .get(),
    firestore.collection(TEACHER_PAYOUTS_COLLECTION).get(),
    readDemoUserUids(),
    firestore.collection(LESSON_DISAPPROVALS_COLLECTION).select("teacherUid").get(),
  ]);

  const payouts = payoutSnap.docs.map(payoutFromDoc).filter((p): p is PayoutRecordLite => p !== null);
  const disapproved = new Set(disapprovalSnap.docs.map((d) => d.id));
  const allLessons = questionSnap.docs
    .filter((d) => !disapproved.has(d.id))
    .map((d) => lessonFromQuestion(d.data(), DEFAULT_CURRENCY, d.id))
    .filter((l): l is PayoutLesson => l !== null);

  const keepDemo = includeDemo === true;
  const lessons = keepDemo ? allLessons : allLessons.filter((l) => !demoUids.has(l.teacherUid));

  // Creation dates are needed only for teachers who earned something.
  const teacherUids = [...new Set(lessons.map((l) => l.teacherUid))];
  const [docs, auths] = await Promise.all([userDocs(teacherUids), authUsers(teacherUids)]);
  const created = new Map(teacherUids.map((uid) => [uid, createdAtMs(docs.get(uid), auths.get(uid))]));

  const unpaid = summarizeUnpaidEarnings({
    lessons,
    payouts,
    createdAtMs: created,
    periodEndMs: period.periodEndMs,
  });

  // Reminders sent per teacher (the latest and how many), so the console can
  // say one was sent. Failed attempts are in the log but not counted here.
  const noticeSnap = await firestore
    .collection(PAYOUT_NOTICES_COLLECTION)
    .orderBy("sentAt", "desc")
    .limit(1000)
    .get();
  const lastNotice = new Map<string, number>();
  const noticeCount = new Map<string, number>();
  for (const doc of noticeSnap.docs) {
    if (doc.get("status") === "failed") continue;
    const uid = text(doc.get("teacherUid"));
    const sentAt = anyDateToMs(doc.get("sentAt"));
    if (!uid || sentAt === null) continue;
    if (!lastNotice.has(uid)) lastNotice.set(uid, sentAt);
    noticeCount.set(uid, (noticeCount.get(uid) ?? 0) + 1);
  }

  const totals: Amounts = {};
  const teachers = unpaid.map((row: TeacherUnpaid) => {
    const doc = docs.get(row.teacherUid);
    const auth = auths.get(row.teacherUid);
    const method = storedPayoutMethod(doc);
    for (const [currency, cents] of Object.entries(row.amounts)) {
      totals[currency] = (totals[currency] ?? 0) + cents;
    }
    return {
      ...row,
      name: teacherName(doc, auth),
      // Where mail goes: the contact email when one is set, else sign-in.
      email: contactEmailFor(doc, auth?.email || text(doc?.email)) || null,
      loginEmail: auth?.email || text(doc?.email) || null,
      contactEmail: storedContactEmail(doc) || null,
      language: teacherLanguage(doc),
      isDemoUser: doc?.[DEMO_USER_FIELD] === true,
      accountDisabled: auth?.disabled === true,
      accountDeleted: !auth,
      payoutMethod: method ? serialize(method) : null,
      payoutMethodSummary: method ? payoutMethodSummary(method) : "",
      lastNoticeAt: lastNotice.get(row.teacherUid) ?? null,
      noticeCount: noticeCount.get(row.teacherUid) ?? 0,
    };
  });

  const latest = latestPayoutByTeacher(payouts);
  const paidUpCount = [...latest.values()].filter((p) => p.periodEndMs >= period.periodEndMs).length;

  logger.info(
    `[payouts] scan through=${period.throughMonth} lessons=${questionSnap.size} counted=${lessons.length} ` +
      `owed=${teachers.length} paidUp=${paidUpCount} demoExcluded=${!keepDemo} by=${req.auth?.token?.email}`
  );

  return {
    scannedAt: now.getTime(),
    throughMonth: period.throughMonth,
    periodEndMs: period.periodEndMs,
    teachers,
    totals,
    paidUpCount,
    scannedLessons: questionSnap.size,
    truncated: questionSnap.size >= MAX_SCANNED_LESSONS,
    smtpConfigured: (() => {
      const smtp = paymentsSmtpConfig();
      return Boolean(smtp.host && smtp.pass);
    })(),
  };
});

// ─── adminRecordTeacherPayout ────────────────────────────────────────────────

/**
 * Records that a teacher was paid through `throughMonth`. The amount owed is
 * worked out again here, from the teacher's own lessons, rather than taken
 * from the console, and stored beside what the admin says was paid so a
 * difference stays visible in the log.
 *
 * One record per teacher and month (`{uid}_{yyyy-MM}`), written in a
 * transaction that refuses a period already paid — two admins clicking at
 * once, or a double click, cannot pay twice.
 */
export const adminRecordTeacherPayout = onCall(async (req) => {
  assertAdmin(req);
  const data = (req.data ?? {}) as Record<string, unknown>;
  const teacherUid = text(data.teacherUid);
  if (!teacherUid) throw new HttpsError("invalid-argument", "teacherUid required");

  const now = new Date();
  let period: { throughMonth: string; periodEndMs: number };
  let amounts: Amounts;
  let paid: { paidDate: string; paidAtMs: number };
  let paidVia: string;
  try {
    period = payoutPeriodEnd(now, data.throughMonth);
    amounts = parsePaidAmounts(data.amounts);
    paid = parsePaidDate(data.paidDate, now);
    paidVia = parsePaidVia(data.paidVia);
  } catch (err) {
    rethrowInput(err);
  }
  const reference = text(data.reference).slice(0, 200);
  const note = text(data.note).slice(0, NOTE_MAX);

  const [userSnap, auth, questionSnap] = await Promise.all([
    firestore.collection("users").doc(teacherUid).get(),
    admin.auth().getUser(teacherUid).catch(() => undefined),
    firestore.collection("questions").where("teacherUid", "==", teacherUid).select(...LESSON_FIELDS).get(),
  ]);
  const userDoc = (userSnap.data() ?? {}) as Record<string, unknown>;
  const allLessons = questionSnap.docs
    .map((d) => lessonFromQuestion(d.data(), DEFAULT_CURRENCY, d.id))
    .filter((l): l is PayoutLesson => l !== null && l.teacherUid === teacherUid);
  const method = storedPayoutMethod(userDoc);
  const recordedBy = req.auth?.token?.email ?? req.auth?.uid ?? null;

  const ref = firestore.collection(TEACHER_PAYOUTS_COLLECTION).doc(`${teacherUid}_${period.throughMonth}`);
  const record = await firestore.runTransaction(async (tx) => {
    const existing = await tx.get(
      firestore.collection(TEACHER_PAYOUTS_COLLECTION).where("teacherUid", "==", teacherUid)
    );
    const payouts = existing.docs.map(payoutFromDoc).filter((p): p is PayoutRecordLite => p !== null);
    const last = latestPayoutByTeacher(payouts).get(teacherUid) ?? null;
    if (last && last.periodEndMs >= period.periodEndMs) {
      throw new HttpsError("already-exists", `Already paid through ${last.throughMonth}`);
    }

    // Read here, with the payouts, so a lesson disapproved or approved while
    // this runs cannot slip between the amount and the record.
    const disapprovalSnap = await tx.get(
      firestore.collection(LESSON_DISAPPROVALS_COLLECTION).where("teacherUid", "==", teacherUid)
    );
    const disapproved = new Set(disapprovalSnap.docs.map((d) => d.id));
    const lessons = allLessons.filter((l) => !disapproved.has(l.questionId ?? ""));
    const excludedLessonIds = allLessons
      .filter(
        (l) =>
          disapproved.has(l.questionId ?? "") &&
          inPayoutPeriod(l.endedAtMs, last?.periodEndMs ?? null, period.periodEndMs)
      )
      .map((l) => l.questionId);

    const [owed] = summarizeUnpaidEarnings({
      lessons,
      payouts,
      createdAtMs: new Map([[teacherUid, createdAtMs(userDoc, auth)]]),
      periodEndMs: period.periodEndMs,
    });

    const entry = {
      teacherUid,
      teacherName: teacherName(userDoc, auth),
      teacherEmail: auth?.email ?? null,
      throughMonth: period.throughMonth,
      // [periodStart, periodEnd): what this payout covers.
      periodStart: owed?.fromMs != null ? Timestamp.fromMillis(owed.fromMs) : last ? Timestamp.fromMillis(last.periodEndMs) : null,
      periodStartSource: owed?.fromSource ?? (last ? "lastPayout" : null),
      periodEnd: Timestamp.fromMillis(period.periodEndMs),
      months: owed?.months.map((m) => m.monthId) ?? [],
      paidDate: paid.paidDate,
      paidAt: Timestamp.fromMillis(paid.paidAtMs),
      amounts,
      computedAmounts: owed?.amounts ?? {},
      lessonCount: owed?.lessonCount ?? 0,
      minutes: owed?.minutes ?? 0,
      // Lessons in the period left unpaid because they were disapproved.
      disapprovedLessonIds: excludedLessonIds,
      paidVia,
      payoutMethod: method ?? null,
      payoutMethodSummary: method ? payoutMethodSummary(method) : "",
      reference,
      note,
      previousPayoutId: last?.id ?? null,
      recordedAt: FieldValue.serverTimestamp(),
      recordedBy,
    };
    tx.create(ref, entry);
    return entry;
  });

  logger.info(
    `[payouts] recorded ${ref.id} amounts=${JSON.stringify(amounts)} computed=${JSON.stringify(record.computedAmounts)} ` +
      `via=${paidVia} by=${recordedBy}`
  );

  // Tell the teacher, unless the admin is only recording an old payment.
  const notified = data.notifyTeacher === false
    ? null
    : await notifyTeacherOfPayout({
        teacherUid,
        payoutId: ref.id,
        userDoc,
        amounts,
        months: record.months,
        throughMonth: period.throughMonth,
        paidDate: paid.paidDate,
        // Named only when the money went to the account on file.
        method: method && method.type === paidVia ? method : null,
      });

  return { payout: serialize({ ...record, id: ref.id, recordedAt: Date.now() }), notified };
});

type InAppResult = { inbox: boolean; devices: number; devicesSent: number };

/** Tells the teacher a payout went out (adminRecordTeacherPayout). */
function notifyTeacherOfPayout(params: {
  teacherUid: string;
  payoutId: string;
  userDoc: Record<string, unknown>;
  amounts: Amounts;
  months: string[];
  throughMonth: string;
  paidDate: string;
  method: PayoutMethod | null;
}): Promise<InAppResult> {
  return notifyTeacherInApp({
    teacherUid: params.teacherUid,
    userDoc: params.userDoc,
    inboxId: payoutInboxId(params.payoutId),
    message: payoutSentMessage(params),
    fields: { kind: "payoutSent", payoutId: params.payoutId },
  });
}

/**
 * Leaves the teacher a message in the app's bell (users/{uid}/incomingMessages,
 * in English and Hebrew) and pushes the same news to their devices, in the
 * language their app runs in. Whatever prompted it (a payout recorded, an
 * email sent) has already happened, so neither step can undo it: each failure
 * is logged and reported back instead.
 *
 * Sent whatever the teacher's announcements setting, the way a bank tells you
 * about a deposit: it is about their own money, not an announcement.
 */
async function notifyTeacherInApp(params: {
  teacherUid: string;
  userDoc: Record<string, unknown>;
  /** Fixed per subject, so sending again replaces the message (unread again). */
  inboxId: string;
  message: PayoutSentMessage;
  /** `kind` and ids stored with the message; also the push's data. */
  fields: Record<string, string>;
}): Promise<InAppResult> {
  const { teacherUid, userDoc, inboxId, message, fields } = params;

  let inbox = false;
  try {
    await firestore
      .collection("users")
      .doc(teacherUid)
      .collection(INBOX_COLLECTION)
      .doc(inboxId)
      .set({ ...message.inbox, ...fields, createdAt: Timestamp.now() });
    inbox = true;
  } catch (err) {
    logger.error(`[payouts] inbox message ${inboxId} for ${teacherUid} failed`, err);
  }

  let devices = 0;
  let devicesSent = 0;
  try {
    const tokens = await pushTokensOf(teacherUid);
    devices = tokens.length;
    const push = message.push[teacherLanguage(userDoc)];
    const result = await sendAdminPush({ tokens, title: push.title, body: push.body, data: fields });
    devicesSent = result.sent;
  } catch (err) {
    logger.error(`[payouts] push ${inboxId} for ${teacherUid} failed`, err);
  }

  logger.info(`[payouts] teacher notified in app teacher=${teacherUid} message=${inboxId} inbox=${inbox} push=${devicesSent}/${devices}`);
  return { inbox, devices, devicesSent };
}

// ─── adminTeacherPayoutLessons ───────────────────────────────────────────────

/**
 * The lessons behind a payout amount, for the console to list when a row is
 * clicked:
 *
 *   { teacherUid, throughMonth } — what the scan counts as owed now: from the
 *                                  end of the latest payout to `throughMonth`.
 *   { payoutId }                 — what a recorded payout covered.
 *
 * Lessons are read and shaped as the teacher's own history screen reads them
 * (`summarizeCompletedQuestions` in ./earnings), and counted only when they
 * earned something — as the scan counts them, so the list adds up to the row.
 */
export const adminTeacherPayoutLessons = onCall(async (req) => {
  assertAdmin(req);
  const data = (req.data ?? {}) as Record<string, unknown>;
  const payoutId = text(data.payoutId);

  let teacherUid = text(data.teacherUid);
  let startMs: number | null;
  let endMs: number;
  let throughMonth: string;

  if (payoutId) {
    const snap = await firestore.collection(TEACHER_PAYOUTS_COLLECTION).doc(payoutId).get();
    const payout = payoutFromDoc(snap);
    if (!payout) throw new HttpsError("not-found", "No such payout record");
    teacherUid = payout.teacherUid;
    endMs = payout.periodEndMs;
    throughMonth = payout.throughMonth;
    // Only a start taken from an earlier payout is a real boundary. A teacher's
    // first payout covered everything before its end, whatever date the
    // record shows as the start (account creation, or the first lesson).
    startMs = snap.get("periodStartSource") === "lastPayout" ? anyDateToMs(snap.get("periodStart")) : null;
  } else {
    if (!teacherUid) throw new HttpsError("invalid-argument", "teacherUid or payoutId required");
    try {
      ({ throughMonth, periodEndMs: endMs } = payoutPeriodEnd(new Date(), data.throughMonth));
    } catch (err) {
      rethrowInput(err);
    }
    const existing = await firestore
      .collection(TEACHER_PAYOUTS_COLLECTION)
      .where("teacherUid", "==", teacherUid)
      .get();
    const payouts = existing.docs.map(payoutFromDoc).filter((p): p is PayoutRecordLite => p !== null);
    startMs = latestPayoutByTeacher(payouts).get(teacherUid)?.periodEndMs ?? null;
  }

  const [questionSnap, disapprovalSnap] = await Promise.all([
    firestore.collection("questions").where("teacherUid", "==", teacherUid).get(),
    firestore.collection(LESSON_DISAPPROVALS_COLLECTION).where("teacherUid", "==", teacherUid).get(),
  ]);
  const disapprovals = new Map(disapprovalSnap.docs.map((d) => [d.id, d.data()]));
  const questions = questionSnap.docs.map((d) => ({ ...(d.data() as CompletedQuestion), id: d.id }));
  const { lessons: all } = summarizeCompletedQuestions(questions, new Date());

  const lessons = all
    .filter((l) => l.earningsCents > 0 && inPayoutPeriod(Date.parse(l.endedAt), startMs, endMs))
    .map((l) => {
      const d = disapprovals.get(l.questionId);
      return {
        ...l,
        currency: l.currency || DEFAULT_CURRENCY,
        disapproval: d
          ? { reason: d.reason ?? "other", note: d.note ?? "", by: d.disapprovedBy ?? null, at: anyDateToMs(d.disapprovedAt) }
          : null,
      };
    })
    .sort((a, b) => a.endedAt.localeCompare(b.endedAt));

  // What is paid, and what is held back, never added together.
  const totals: Amounts = {};
  const disapprovedTotals: Amounts = {};
  for (const l of lessons) {
    const into = l.disapproval ? disapprovedTotals : totals;
    into[l.currency] = (into[l.currency] ?? 0) + l.earningsCents;
  }

  return {
    teacherUid,
    payoutId: payoutId || null,
    throughMonth,
    startMs,
    endMs,
    lessons,
    totals,
    disapprovedTotals,
    // A paid period is settled; only lessons still owed can change.
    editable: !payoutId,
  };
});

// ─── adminSetLessonDisapproval ───────────────────────────────────────────────

/**
 * Rules a lesson out of payment, or back in: `{ questionId, disapproved: true,
 * reason: "testing" | "other", note }`, or `{ questionId, disapproved: false }`.
 *
 * Only for a lesson not yet paid: one in a period a payout already covered is
 * refused, since the payout record says what was paid for it.
 */
export const adminSetLessonDisapproval = onCall(async (req) => {
  assertAdmin(req);
  const data = (req.data ?? {}) as Record<string, unknown>;
  const questionId = text(data.questionId);
  if (!questionId || questionId.includes("/")) throw new HttpsError("invalid-argument", "questionId required");
  const disapprove = data.disapproved === true;

  let reason: { reason: string; note: string } | null = null;
  if (disapprove) {
    try {
      reason = parseDisapproval(data);
    } catch (err) {
      rethrowInput(err);
    }
  }

  const questionSnap = await firestore.collection("questions").doc(questionId).get();
  const lesson = questionSnap.exists ? lessonFromQuestion(questionSnap.data() ?? {}, DEFAULT_CURRENCY, questionId) : null;
  if (!lesson) throw new HttpsError("not-found", "No completed lesson with earnings by that id");

  const by = req.auth?.token?.email ?? req.auth?.uid ?? null;
  const ref = firestore.collection(LESSON_DISAPPROVALS_COLLECTION).doc(questionId);
  await firestore.runTransaction(async (tx) => {
    const existing = await tx.get(
      firestore.collection(TEACHER_PAYOUTS_COLLECTION).where("teacherUid", "==", lesson.teacherUid)
    );
    const payouts = existing.docs.map(payoutFromDoc).filter((p): p is PayoutRecordLite => p !== null);
    const last = latestPayoutByTeacher(payouts).get(lesson.teacherUid) ?? null;
    if (isInPaidPeriod(lesson.endedAtMs, last)) {
      throw new HttpsError(
        "failed-precondition",
        `This lesson was in a period already paid (through ${last?.throughMonth}); remove that payout first to change it`
      );
    }
    if (disapprove && reason) {
      tx.set(ref, {
        questionId,
        teacherUid: lesson.teacherUid,
        reason: reason.reason,
        note: reason.note,
        earningsCents: lesson.earningsCents,
        currency: lesson.currency,
        endedAt: Timestamp.fromMillis(lesson.endedAtMs),
        disapprovedAt: Timestamp.now(),
        disapprovedBy: by,
      });
    } else {
      tx.delete(ref);
    }
  });

  logger.info(
    `[payouts] lesson ${questionId} ${disapprove ? `disapproved reason=${reason?.reason}` : "approved"} ` +
      `teacher=${lesson.teacherUid} by=${by}`
  );
  return { questionId, disapproved: disapprove };
});

// ─── adminListTeacherPayouts ─────────────────────────────────────────────────

export const adminListTeacherPayouts = onCall(async (req) => {
  assertAdmin(req);
  const { teacherUid, limit } = (req.data ?? {}) as { teacherUid?: unknown; limit?: unknown };
  const size = Math.min(Math.max(Number(limit) || 200, 1), 500);

  const uid = text(teacherUid);
  const [snap, undoneSnap] = await Promise.all([
    uid
      ? firestore.collection(TEACHER_PAYOUTS_COLLECTION).where("teacherUid", "==", uid).get()
      : firestore.collection(TEACHER_PAYOUTS_COLLECTION).orderBy("paidAt", "desc").limit(size).get(),
    uid
      ? firestore.collection(UNDONE_PAYOUTS_COLLECTION).where("teacherUid", "==", uid).get()
      : firestore.collection(UNDONE_PAYOUTS_COLLECTION).orderBy("undoneAt", "desc").limit(size).get(),
  ]);

  const all = snap.docs.map((d) => payoutFromDoc(d)).filter((p): p is PayoutRecordLite => p !== null);
  const latestIds = new Set([...latestPayoutByTeacher(all).values()].map((p) => p.id));

  const payouts = snap.docs
    .map((d): Record<string, unknown> & { id: string } => ({ ...(serialize(d.data()) as Record<string, unknown>), id: d.id }))
    .sort((a, b) => Number(b.paidAt ?? 0) - Number(a.paidAt ?? 0))
    // Only a teacher's latest record can be undone, or the chain of periods
    // would get a hole in it. With the unfiltered list that is "latest among
    // the records shown" — the delete call checks it against all of them.
    .map((p) => ({ ...p, isLatest: latestIds.has(p.id) }));

  // Undone payouts, newest undo first: the record as it was, plus why.
  const undone = undoneSnap.docs
    .map((d): Record<string, unknown> & { id: string } => ({ ...(serialize(d.data()) as Record<string, unknown>), id: d.id }))
    .sort((a, b) => Number(b.undoneAt ?? 0) - Number(a.undoneAt ?? 0));

  return { payouts, undone };
});

// ─── adminDeleteTeacherPayout ────────────────────────────────────────────────

/**
 * Undoes a recorded payout, with the reason: a refund, a payment marked by
 * mistake, or another the admin describes. Only the teacher's latest record,
 * so the months it covered go back to owed and no earlier period is left
 * unaccounted for. The record is not lost: it moves, whole, to
 * teacherPayoutsUndone with the reason, who undid it and when.
 */
export const adminDeleteTeacherPayout = onCall(async (req) => {
  assertAdmin(req);
  const payoutId = text((req.data ?? {}).payoutId);
  if (!payoutId) throw new HttpsError("invalid-argument", "payoutId required");
  let undo: { reason: string; note: string };
  try {
    undo = parsePayoutUndo(req.data);
  } catch (err) {
    rethrowInput(err);
  }
  const undoneBy = req.auth?.token?.email ?? req.auth?.uid ?? null;

  const ref = firestore.collection(TEACHER_PAYOUTS_COLLECTION).doc(payoutId);
  const archive = firestore.collection(UNDONE_PAYOUTS_COLLECTION).doc();
  const removed = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const target = payoutFromDoc(snap);
    if (!target) throw new HttpsError("not-found", "No such payout record");
    const siblings = await tx.get(
      firestore.collection(TEACHER_PAYOUTS_COLLECTION).where("teacherUid", "==", target.teacherUid)
    );
    const all = siblings.docs.map(payoutFromDoc).filter((p): p is PayoutRecordLite => p !== null);
    if (latestPayoutByTeacher(all).get(target.teacherUid)?.id !== target.id) {
      throw new HttpsError("failed-precondition", "Only the teacher's latest payout can be removed");
    }
    tx.set(archive, {
      ...snap.data(),
      payoutId,
      undoReason: undo.reason,
      undoNote: undo.note,
      undoneAt: FieldValue.serverTimestamp(),
      undoneBy,
    });
    tx.delete(ref);
    return snap.data();
  });

  // The teacher's "payment sent" message would now be wrong; a push already
  // delivered cannot be taken back.
  const teacherUid = text(removed?.teacherUid);
  if (teacherUid) {
    await firestore
      .collection("users")
      .doc(teacherUid)
      .collection(INBOX_COLLECTION)
      .doc(payoutInboxId(payoutId))
      .delete()
      .catch((err) => logger.error(`[payouts] removing the inbox message for ${payoutId} failed`, err));
  }

  logger.warn(
    `[payouts] undone ${payoutId} reason=${undo.reason} note=${JSON.stringify(undo.note)} by=${undoneBy} archive=${archive.id}`,
    serialize(removed)
  );
  return { deleted: payoutId, undoneId: archive.id };
});

// ─── adminListPayoutNotices ──────────────────────────────────────────────────

/** The reminder-email log: every reminder sent (or attempted), newest first,
 *  for one teacher or for everyone. */
export const adminListPayoutNotices = onCall(async (req) => {
  assertAdmin(req);
  const { teacherUid, limit } = (req.data ?? {}) as { teacherUid?: unknown; limit?: unknown };
  const size = Math.min(Math.max(Number(limit) || 200, 1), 500);

  const uid = text(teacherUid);
  // One teacher's reminders are few, so they are sorted here rather than
  // needing a composite index on (teacherUid, sentAt).
  const snap = uid
    ? await firestore.collection(PAYOUT_NOTICES_COLLECTION).where("teacherUid", "==", uid).get()
    : await firestore.collection(PAYOUT_NOTICES_COLLECTION).orderBy("sentAt", "desc").limit(size).get();

  const rows = snap.docs
    .map((d) => {
      const n = d.data();
      return {
        id: d.id,
        teacherUid: text(n.teacherUid),
        teacherName: text(n.teacherName),
        to: text(n.to),
        from: text(n.from),
        subject: text(n.subject),
        text: text(n.text),
        amounts: (n.amounts && typeof n.amounts === "object" ? n.amounts : {}) as Amounts,
        sentAt: anyDateToMs(n.sentAt),
        sentBy: text(n.sentBy) || null,
        // Reminders logged before attempts were recorded were all sent.
        status: n.status === "failed" ? "failed" : "sent",
        error: text(n.error) || null,
        // What reached the app with it: { inbox, devices, devicesSent }, or
        // null when it was not sent there (older reminders, or unticked).
        inApp: n.inApp && typeof n.inApp === "object" ? (n.inApp as InAppResult) : null,
      };
    })
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))
    .slice(0, size);

  // Older entries carry no name; look those teachers up.
  const missing = [...new Set(rows.filter((r) => !r.teacherName && r.teacherUid).map((r) => r.teacherUid))];
  if (missing.length) {
    const [docs, auths] = await Promise.all([userDocs(missing), authUsers(missing)]);
    for (const r of rows) {
      if (!r.teacherName && r.teacherUid) r.teacherName = teacherName(docs.get(r.teacherUid), auths.get(r.teacherUid));
    }
  }

  return { notices: rows };
});

// ─── adminSendPayoutMethodReminder ───────────────────────────────────────────

/**
 * Emails a teacher, from the payments address, that money is waiting but there
 * is no account to send it to. The admin writes (or edits) the message in the
 * console; the recipient is the teacher's contact email (else their sign-in
 * address), never one the console supplies. Each attempt is logged in
 * teacherPayoutNotices.
 */
export const adminSendPayoutMethodReminder = onCall(async (req) => {
  assertAdmin(req);
  const data = (req.data ?? {}) as Record<string, unknown>;
  const teacherUid = text(data.teacherUid);
  const subject = text(data.subject);
  const body = text(data.text);
  if (!teacherUid) throw new HttpsError("invalid-argument", "teacherUid required");
  if (!subject || !body) throw new HttpsError("invalid-argument", "Subject and message are required");
  if (subject.length > NOTICE_SUBJECT_MAX || body.length > NOTICE_TEXT_MAX) {
    throw new HttpsError("invalid-argument", "The message is too long");
  }

  const smtp = paymentsSmtpConfig();
  if (!smtp.host || !smtp.pass) {
    throw new HttpsError(
      "failed-precondition",
      "Email is not configured on this project (SUPPORT_SMTP_* or SMTP_*: host, user and key)"
    );
  }

  const [auth, userSnap] = await Promise.all([
    admin.auth().getUser(teacherUid).catch(() => undefined),
    firestore.collection("users").doc(teacherUid).get(),
  ]);
  // The teacher's contact email when an admin set one, else their sign-in address.
  const to = contactEmailFor(userSnap.data(), auth?.email);
  if (!to.includes("@")) throw new HttpsError("failed-precondition", "This teacher has no email address");

  const amounts = data.amounts && typeof data.amounts === "object" ? (data.amounts as Amounts) : {};
  // Every attempt goes in the reminder log — what was written, to whom, by
  // which admin — and a failed one says so, so the log shows what really went out.
  const notice = {
    teacherUid,
    teacherName: teacherName(userSnap.data(), auth),
    to,
    from: smtp.from,
    subject,
    text: body,
    // What the console said was owed when it was sent, in minor units.
    amounts: Object.fromEntries(
      Object.entries(amounts)
        .filter(([c, v]) => /^[A-Z]{3}$/.test(c) && Number.isFinite(Number(v)))
        .map(([c, v]) => [c, Math.round(Number(v))])
    ),
    sentAt: Timestamp.now(),
    sentBy: req.auth?.token?.email ?? req.auth?.uid ?? null,
  };
  const log = firestore.collection(PAYOUT_NOTICES_COLLECTION);

  let messageId: string | false;
  try {
    messageId = await sendMail({ to, subject, text: body, replyTo: smtp.from }, smtp);
  } catch (err) {
    logger.error(`[payouts] reminder to ${teacherUid} failed`, err);
    const error = (err as Error).message || String(err);
    await log.add({ ...notice, status: "failed", error }).catch((e) => logger.error("[payouts] notice log failed", e));
    throw new HttpsError("internal", `Sending failed: ${error}`);
  }
  if (!messageId) throw new HttpsError("failed-precondition", "Payments email is not configured");

  // The same news in the app — a 🔔 message and a push — unless the admin
  // unticked it. Sent once the email has gone, so a failed send that the
  // admin retries does not push the teacher twice.
  const months = Array.isArray(data.months)
    ? data.months.filter((m): m is string => typeof m === "string" && /^\d{4}-\d{2}$/.test(m)).slice(0, 120)
    : [];
  const inApp = data.notifyInApp === false
    ? null
    : await notifyTeacherInApp({
        teacherUid,
        userDoc: (userSnap.data() ?? {}) as Record<string, unknown>,
        inboxId: PAYOUT_METHOD_REMINDER_INBOX_ID,
        message: payoutMethodReminderMessage({ amounts: notice.amounts, months }),
        fields: { kind: "payoutMethodReminder" },
      });

  const ref = await log.add({ ...notice, status: "sent", messageId, inApp });

  logger.info(`[payouts] payout-method reminder sent teacher=${teacherUid} by=${notice.sentBy} notice=${ref.id}`);
  return { sentAt: notice.sentAt.toMillis(), to, noticeId: ref.id, inApp };
});
