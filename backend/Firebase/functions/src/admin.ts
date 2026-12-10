import { randomUUID } from "node:crypto";

import * as admin from "firebase-admin";
import { logger } from "firebase-functions";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { recomputeRegisteredTeacherCount, STATS_COLLECTION, PLATFORM_STATS_DOC } from "./stats";
import { republishAllTeacherPresence, ONLINE_TEACHERS_PATH } from "./presence";
import { PILOT_COLLECTION } from "./pilot";
import { summarizeOnlineTeachers } from "./presenceHistory";
import { readLiveStatus } from "./liveStatus";
import { readLiveDetails } from "./liveDetails";
import { repairQuestionTimes } from "./questionTimes";
import { DEMO_USER_FIELD, inChunks, readDemoUserUids } from "./demoUsers";
import { deleteAccountData } from "./accountDeletion";
import { sendMail, supportSmtpConfig } from "./mailer";
import { CONTACT_EMAIL_FIELD } from "./contactEmail";
import { validateEmail, emailRejectionMessage } from "./emailValidation";
import { readSupportSettings, supportCaseUrl, writeSupportSettings } from "./supportSettings";
import { contactAttachmentPaths } from "./contactAttachments";
import { sendAdminPush } from "./fcm";
import { normalizeCurrencyCode } from "./currencyCode";
import { wantsPush } from "./scoring";
import { MAX_TEACHER_RATE_ILS, parseAdminTeacherRate } from "./pricing";
import { PURCHASE_WINDOWS, PurchaseRow, purchaseMethod, summarizePurchases } from "./purchaseStats";
import {
  STALE_LIVE_AFTER_MS,
  STALE_LIVE_CLOSE_MAX,
  StaleLiveRef,
  StaleLiveResult,
  buildStaleLivePreview,
  closeStaleLiveItem,
  isStaleLiveRef,
} from "./staleLive";
import {
  DEMO_CLEANUP_ACCOUNTS_MAX,
  DEMO_CLEANUP_ITEMS_MAX,
  buildDemoCleanupPreview,
  deleteDemoCleanupItem,
  DemoCleanupItemRef,
  isCleanupKind,
} from "./demoCleanup";
import {
  isPlausibleEmail,
  parseRecipients,
  readDailyReportSettings,
  RECIPIENTS_MAX,
  sendDailyReport,
  writeDailyReportSettings,
} from "./dailyReport";

const firestore = admin.firestore();
const db = admin.database();

/**
 * Fallback allowlist, kept so setting the custom claim below cannot lock the
 * operator out of their own console. Remove it — and this constant — once
 * `admin: true` is set on the account and verified to work.
 */
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "yaronj3@gmail.com";

/**
 * Gate for every admin callable.
 *
 * Authorization is the `admin` custom claim, set out-of-band with the Admin
 * SDK (see scripts/set-admin-claim.js). A claim cannot be obtained by
 * registering an address, survives an email change, and is revocable without a
 * redeploy — none of which is true of matching on an email address.
 *
 * `email_verified` is required on both paths. Firebase populates the `email`
 * claim on email/password signup while leaving `email_verified` false, so
 * without this check anyone able to create an account with the allowlisted
 * address would have had full admin.
 */
export function assertAdmin(req: CallableRequest): void {
  const token = req.auth?.token;
  const emailVerified = token?.email_verified === true;
  const hasClaim = token?.admin === true;
  const allowlisted = typeof token?.email === "string" && token.email === ADMIN_EMAIL;

  if (!emailVerified || (!hasClaim && !allowlisted)) {
    logger.warn(
      `[admin] access denied uid=${req.auth?.uid ?? "anonymous"} emailVerified=${emailVerified} claim=${hasClaim}`
    );
    throw new HttpsError("permission-denied", "Admin access required");
  }
}

/**
 * People who answer support cases without being admins, one document per uid,
 * added and removed on the console's Support page. A document rather than a
 * custom claim so that removing someone takes effect on their next call, not
 * when their ID token next refreshes.
 */
export const SUPPORT_AGENTS_COLLECTION = "supportAgents";

/**
 * Gate for the support-case callables (list, read, reply): an admin, or a
 * support agent. Agents need a verified email for the same reason as admins.
 */
async function assertSupport(req: CallableRequest): Promise<void> {
  const token = req.auth?.token;
  const emailVerified = token?.email_verified === true;
  if (emailVerified && (token?.admin === true || token?.email === ADMIN_EMAIL)) return;
  const uid = req.auth?.uid;
  if (emailVerified && uid && (await firestore.collection(SUPPORT_AGENTS_COLLECTION).doc(uid).get()).exists) return;

  logger.warn(`[admin] support access denied uid=${uid ?? "anonymous"} emailVerified=${emailVerified}`);
  throw new HttpsError("permission-denied", "Support access required");
}

/**
 * Epoch millis for any date the app writes.
 *
 * Dates reach Firestore in three shapes and the console has to render all of
 * them: `Timestamp` from the backend, epoch millis from the RTDB mirror, and
 * ISO-8601 strings from the iOS/Android client (`users/{uid}.createdAt`,
 * `contactRequests.sentAt`). Missing the string case is what left every
 * teacher on the verification queue showing "Joined —".
 */
function tsToMs(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? (numeric < 1e12 ? numeric * 1000 : numeric) : null;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.toMillis === "function") return (obj as { toMillis: () => number }).toMillis();
  if (typeof obj._seconds === "number") return (obj._seconds as number) * 1000;
  if (typeof obj.seconds === "number") return (obj.seconds as number) * 1000;
  return null;
}

/** `tsToMs` for fields that are only ever dates — a plain number stays a
 *  number, so this must not be used on counters. */
function dateFieldToMs(value: unknown): number | null {
  return tsToMs(value);
}

/**
 * Flattens a document for the console: timestamps become epoch millis at every
 * depth. Nested objects matter now that user documents carry `savedPayPal` and
 * `payoutMethod`, each with a `Timestamp` inside that would otherwise reach the
 * browser as an opaque `{_seconds}` pair.
 */
function serializeDoc(data: Record<string, unknown>): Record<string, unknown> {
  return serializeValue(data) as Record<string, unknown>;
}

function serializeValue(value: unknown, depth = 0): unknown {
  if (value instanceof Timestamp) return value.toMillis();
  if (Array.isArray(value)) {
    return depth > 6 ? value : value.map((v) => serializeValue(v, depth + 1));
  }
  if (value && typeof value === "object") {
    const ms = tsToMs(value);
    if (ms !== null) return ms;
    if (depth > 6) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** The first non-empty string among the alternatives, or null. Profile photos
 *  and names are written under several spellings depending on which client
 *  version created the document. */
function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return null;
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Lessons and completed questions store money in major units of their own
 *  `currencyCode` (12.5 ILS, not 1250). The console works in cents. */
function majorUnitsToCents(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * The verification / rating record at Firestore `teachers/{uid}`.
 *
 * `rateTeacher` maintains `averageRate` and `ratingCount` here, and
 * `adminVerifyTeacher` writes `verifiedAt`. This replaced the RTDB
 * `ratingAvg` / `acceptRate` fields, which nothing writes any more — the app
 * now only writes `status` and `subjects` to RTDB `teachers/{uid}`.
 */
interface TeacherAggregate {
  verifiedAt: number | null;
  averageRate: number | null;
  ratingCount: number | null;
}

async function readTeacherAggregates(uids: string[]): Promise<Map<string, TeacherAggregate>> {
  const map = new Map<string, TeacherAggregate>();
  if (uids.length === 0) return map;

  const snaps = await firestore.getAll(
    ...uids.map((uid) => firestore.collection("teachers").doc(uid))
  );
  for (const snap of snaps) {
    const data = snap.data() ?? {};
    map.set(snap.id, {
      verifiedAt: dateFieldToMs(data.verifiedAt),
      averageRate: numberOrNull(data.averageRate),
      ratingCount: numberOrNull(data.ratingCount),
    });
  }
  return map;
}

// ─── adminDashboardStatus ─────────────────────────────────────────────────────

const DAY_MS = 24 * 3600 * 1000;

/** A question asked by, or taken by, a demo user. */
function involvesDemoUser(q: Record<string, unknown>, demoUids: Set<string>): boolean {
  return demoUids.has(String(q.studentUid ?? "")) || demoUids.has(String(q.acceptedByTeacher ?? ""));
}

/**
 * How many questions per status involve a demo user, so the dashboard can take
 * them off the all-time counts. Reads only the demo users' own questions,
 * which stay few, rather than every question.
 */
async function countDemoQuestionsByStatus(demoUids: Set<string>): Promise<Record<string, number>> {
  const uids = [...demoUids];
  const queries = inChunks(uids).flatMap((chunk) => [
    firestore.collection("questions").where("studentUid", "in", chunk).get(),
    firestore.collection("questions").where("acceptedByTeacher", "in", chunk).get(),
  ]);
  // A demo teacher answering a demo student turns up in both queries.
  const statusById = new Map<string, string>();
  for (const snap of await Promise.all(queries)) {
    for (const d of snap.docs) statusById.set(d.id, String(d.data().status ?? ""));
  }
  const counts: Record<string, number> = {};
  for (const status of statusById.values()) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

/**
 * Questions asked in the last 24 hours: how many no teacher took, and how long
 * the ones a teacher did take waited for them.
 *
 * "Not answered" is any question that left the queue without an `acceptedAt` —
 * timed out (`unanswered`) or cancelled by the student while still waiting.
 * Questions still searching are neither, and are counted live elsewhere.
 */
async function summarizeLastDayQuestions(nowMs: number, demoUids: Set<string>) {
  const snap = await firestore
    .collection("questions")
    .where("createdAt", ">=", Timestamp.fromMillis(nowMs - DAY_MS))
    .get();
  const docs = snap.docs.filter((d) => !involvesDemoUser(d.data(), demoUids));

  let notAnswered = 0;
  let timedOut = 0;
  let cancelledWaiting = 0;
  let answered = 0;
  let totalWaitMs = 0;

  for (const doc of docs) {
    const q = doc.data();
    const createdAt = tsToMs(q.createdAt);
    const acceptedAt = tsToMs(q.acceptedAt);
    if (acceptedAt !== null && createdAt !== null && acceptedAt >= createdAt) {
      answered += 1;
      totalWaitMs += acceptedAt - createdAt;
    } else if (acceptedAt === null && q.status === "unanswered") {
      notAnswered += 1;
      timedOut += 1;
    } else if (acceptedAt === null && q.status === "cancelled") {
      notAnswered += 1;
      cancelledWaiting += 1;
    }
  }

  return {
    asked: docs.length,
    notAnswered,
    timedOut,
    cancelledWaiting,
    answered,
    avgWaitSeconds: answered > 0 ? Math.round(totalWaitMs / answered / 1000) : null,
  };
}

/**
 * Recomputes the cached platform counters. Seeds `registeredTeacherCount` for
 * teachers who registered before the counter existed — after that the
 * `onUserRoleChange` trigger keeps it current on its own.
 */
/**
 * Rebuilds the public `onlineTeachers` projection from the authoritative
 * presence node. Run once after deploying the projection — teachers already
 * online will not rewrite `status`, so nothing else would publish them.
 */
export const adminRepublishOnlineTeachers = onCall(async (req) => {
  assertAdmin(req);
  const onlineCount = await republishAllTeacherPresence();
  return { onlineCount };
});

export const adminRecomputePlatformStats = onCall(async (req) => {
  assertAdmin(req);
  const registeredTeacherCount = await recomputeRegisteredTeacherCount();
  return { registeredTeacherCount };
});

export const adminDashboardStatus = onCall(async (req) => {
  assertAdmin(req);

  const [
    presenceSnap,
    onlineSnap,
    rtdbQsSnap,
    searchingCount,
    acceptedCount,
    inProgressCount,
    completedCount,
    unansweredCount,
    cancelledCount,
    userCountSnap,
    activeLessonsSnap,
    teacherUsersSnap,
    platformStatsSnap,
    demoUids,
  ] = await Promise.all([
    db.ref("teachers").once("value"),
    db.ref(ONLINE_TEACHERS_PATH).once("value"),
    db.ref("questions").once("value"),
    firestore.collection("questions").where("status", "==", "searching").count().get(),
    firestore.collection("questions").where("status", "==", "accepted").count().get(),
    firestore.collection("questions").where("status", "==", "in_progress").count().get(),
    firestore.collection("questions").where("status", "==", "completed").count().get(),
    firestore.collection("questions").where("status", "==", "unanswered").count().get(),
    firestore.collection("questions").where("status", "==", "cancelled").count().get(),
    firestore.collection("users").count().get(),
    firestore.collection("lessons").where("status", "==", "in_progress").get(),
    firestore.collection("users").where("role", "==", "teacher").get(),
    firestore.collection(STATS_COLLECTION).doc(PLATFORM_STATS_DOC).get(),
    readDemoUserUids(),
  ]);

  // Demo users (see ./demoUsers) are left out of every figure below. They
  // still appear in the online list, flagged, so they can be taken offline.
  const demoQuestionCounts = await countDemoQuestionsByStatus(demoUids);
  const realCount = (status: string, total: number) => Math.max(0, total - (demoQuestionCounts[status] ?? 0));
  const realTeacherDocs = teacherUsersSnap.docs.filter((d) => !demoUids.has(d.id));

  // Teachers who uploaded credentials but have no `verifiedAt` on their
  // Firestore `teachers/{uid}` record.
  const teacherUidsWithDocs = realTeacherDocs
    .filter((d) => ((d.data().uploadedDocuments as string[] | undefined) ?? []).length > 0)
    .map((d) => d.id);

  const teacherAggregates = await readTeacherAggregates(teacherUidsWithDocs);
  const pendingVerificationCount = teacherUidsWithDocs.filter(
    (uid) => !teacherAggregates.get(uid)?.verifiedAt
  ).length;

  // Presence lives in two RTDB nodes. `teachers/{uid}` is authoritative but the
  // app only writes `status` and `subjects` there — name, photo and `since` are
  // in the `onlineTeachers` projection the backend publishes (see
  // ./presence.ts). Read both so the console shows the same teachers students
  // see, and flags any teacher present in one node but not the other.
  const presenceRecords = (presenceSnap.val() ?? {}) as Record<string, Record<string, unknown>>;
  const onlineProjection = (onlineSnap.val() ?? {}) as Record<string, Record<string, unknown>>;

  const onlineUids = [
    ...new Set([
      ...Object.entries(presenceRecords)
        .filter(([, t]) => t?.status === "online")
        .map(([uid]) => uid),
      ...Object.keys(onlineProjection),
    ]),
  ];

  const [onlineUserDocs, onlineAggregates] = await Promise.all([
    onlineUids.length
      ? firestore.getAll(...onlineUids.map((uid) => firestore.collection("users").doc(uid)))
      : Promise.resolve([]),
    readTeacherAggregates(onlineUids),
  ]);
  const onlineUserMap = new Map(onlineUserDocs.map((d) => [d.id, d.data() ?? {}]));

  const onlineTeachers = onlineUids.map((uid) => {
    const presence = presenceRecords[uid] ?? {};
    const projected = onlineProjection[uid] ?? {};
    const user = onlineUserMap.get(uid) ?? {};
    const aggregate = onlineAggregates.get(uid);
    const projectedSubjects = Array.isArray(projected.subjects) ? (projected.subjects as string[]) : null;
    const presenceSubjects = Array.isArray(presence.subjects) ? (presence.subjects as string[]) : null;

    return {
      uid,
      displayName:
        firstString(projected.displayName, user.fullName, presence.displayName) ?? uid,
      photoUrl: firstString(
        projected.photoUrl,
        user.profileImageURL,
        user.profilePhotoURL,
        user.photoURL
      ),
      subjects: projectedSubjects ?? presenceSubjects ?? [],
      since: dateFieldToMs(projected.since),
      averageRate: aggregate?.averageRate ?? null,
      ratingCount: aggregate?.ratingCount ?? null,
      verified: Boolean(aggregate?.verifiedAt),
      // A teacher marked online whose projection is missing (or vice versa) is
      // invisible to students, or visible after going offline. Either way it
      // needs `adminRepublishOnlineTeachers`.
      presenceStatus: (presence.status as string) ?? null,
      published: uid in onlineProjection,
      stale: (presence.status === "online") !== (uid in onlineProjection),
      demo: demoUids.has(uid),
    };
  });

  const rtdbQs = (rtdbQsSnap.val() ?? {}) as Record<string, Record<string, unknown>>;
  const rtdbQList = Object.entries(rtdbQs)
    .filter(([, q]) => !demoUids.has(String(q.studentUid ?? q.userId ?? "")))
    .map(([qid, q]) => ({
    qid,
    status: q.status,
    createdAt: dateFieldToMs(q.createdAt),
    topic: q.topic,
    studentUid: q.studentUid ?? q.userId,
  }));

  let oldestSearching: Record<string, unknown> | null = null;
  if (realCount("searching", searchingCount.data().count) > 0) {
    const snap = await firestore
      .collection("questions")
      .where("status", "==", "searching")
      .orderBy("createdAt", "asc")
      .limit(5 + (demoQuestionCounts.searching ?? 0))
      .get();
    const oldest = snap.docs.find((d) => !involvesDemoUser(d.data(), demoUids));
    if (oldest) oldestSearching = { id: oldest.id, ...serializeDoc(oldest.data()) };
  }

  const [completedPaymentsSnap, recentCheckoutsSnap] = await Promise.all([
    firestore.collection("paymentCheckouts").where("status", "==", "completed").get(),
    // Checkouts opened in the longest purchase window, for the abandoned counts.
    firestore
      .collection("paymentCheckouts")
      .where("createdAt", ">=", Timestamp.fromMillis(Date.now() - PURCHASE_WINDOWS[PURCHASE_WINDOWS.length - 1].ms))
      .get(),
  ]);

  // Sums, averages and the outlier check are per currency: 5000 ILS and 5000
  // USD are not the same payment, so nothing here adds or compares across them.
  const totalCentsByCurrency: Record<string, number> = {};
  const countByCurrency: Record<string, number> = {};
  const maxByCurrency: Record<string, { cents: number; id: string }> = {};

  const realPayments = completedPaymentsSnap.docs.filter((d) => !demoUids.has(String(d.data().uid ?? "")));
  for (const d of realPayments) {
    const c = normalizeCurrencyCode(d.data().currency);
    const cents = Number(d.data().priceCents) || 0;
    totalCentsByCurrency[c] = (totalCentsByCurrency[c] ?? 0) + cents;
    countByCurrency[c] = (countByCurrency[c] ?? 0) + 1;
    if (cents > (maxByCurrency[c]?.cents ?? 0)) maxByCurrency[c] = { cents, id: d.id };
  }

  const sortedCurrencies = Object.entries(totalCentsByCurrency).sort((a, b) => b[1] - a[1]);
  const revenueCurrency = sortedCurrencies[0]?.[0] ?? "USD";
  const totalRevenueCents = sortedCurrencies[0]?.[1] ?? 0;
  // `avg` and `max` describe `revenueCurrency` only, the one the card labels them in.
  const avgPaymentCents = countByCurrency[revenueCurrency]
    ? Math.round(totalRevenueCents / countByCurrency[revenueCurrency])
    : 0;
  const maxPaymentCents = maxByCurrency[revenueCurrency]?.cents ?? 0;
  const maxPaymentId = maxByCurrency[revenueCurrency]?.id ?? "";

  // A live lesson is worth showing with the people in it, so the row can be
  // acted on without copying UIDs into the users page.
  const realActiveLessons = activeLessonsSnap.docs.filter((d) => {
    const data = d.data();
    return !demoUids.has(String(data.studentUid ?? "")) && !demoUids.has(String(data.teacherUid ?? ""));
  });
  const activeLessonUids = [
    ...new Set(
      realActiveLessons.flatMap((d) => {
        const data = d.data();
        return [data.studentUid, data.teacherUid].filter((v): v is string => typeof v === "string");
      })
    ),
  ];
  const activeLessonUserDocs = activeLessonUids.length
    ? await firestore.getAll(...activeLessonUids.map((uid) => firestore.collection("users").doc(uid)))
    : [];
  const lessonNameMap = new Map(
    activeLessonUserDocs.map((d) => [d.id, firstString(d.data()?.fullName) ?? null])
  );

  const activeLessons = realActiveLessons.map((d) => {
    const data = serializeDoc(d.data());
    return {
      id: d.id,
      ...data,
      studentName: lessonNameMap.get(String(data.studentUid ?? "")) ?? null,
      teacherName: lessonNameMap.get(String(data.teacherUid ?? "")) ?? null,
    };
  });

  const nowMs = Date.now();
  const purchaseRows = new Map<string, PurchaseRow>();
  for (const d of [...completedPaymentsSnap.docs, ...recentCheckoutsSnap.docs]) {
    const data = d.data();
    purchaseRows.set(d.id, {
      uid: String(data.uid ?? ""),
      status: String(data.status ?? ""),
      currency: normalizeCurrencyCode(data.currency),
      priceCents: Number(data.priceCents) || 0,
      minutes: Number(data.minutes) || 0,
      method: purchaseMethod(data),
      createdAtMs: dateFieldToMs(data.createdAt),
      completedAtMs: dateFieldToMs(data.completedAt),
    });
  }
  const purchases = summarizePurchases([...purchaseRows.values()], nowMs, demoUids);

  const [lastDayQuestions, lastDayTeachers] = await Promise.all([
    summarizeLastDayQuestions(nowMs, demoUids),
    summarizeOnlineTeachers(nowMs, DAY_MS),
  ]);

  const platformStats = platformStatsSnap.exists
    ? serializeDoc(platformStatsSnap.data() as Record<string, unknown>)
    : null;

  return {
    pendingVerifications: pendingVerificationCount,
    demoUsers: demoUids.size,
    teachers: {
      total: realTeacherDocs.length,
      online: onlineTeachers.filter((t) => !t.demo).length,
      list: onlineTeachers,
      // Presence rows and published rows that disagree — see `stale` above.
      staleProjections: onlineTeachers.filter((t) => t.stale).length,
    },
    questions: {
      searching: realCount("searching", searchingCount.data().count),
      accepted: realCount("accepted", acceptedCount.data().count),
      inProgress: realCount("in_progress", inProgressCount.data().count),
      completed: realCount("completed", completedCount.data().count),
      unanswered: realCount("unanswered", unansweredCount.data().count),
      cancelled: realCount("cancelled", cancelledCount.data().count),
      rtdbActive: rtdbQList.length,
      rtdbList: rtdbQList.slice(0, 20),
      oldestSearching,
    },
    lessons: {
      active: activeLessons,
    },
    users: {
      total: Math.max(0, userCountSnap.data().count - demoUids.size),
    },
    lastDay: {
      questions: lastDayQuestions,
      teachers: lastDayTeachers,
    },
    platform: platformStats,
    purchases,
    revenue: {
      totalCents: totalRevenueCents,
      currency: revenueCurrency,
      byCurrency: totalCentsByCurrency,
      completedPayments: realPayments.length,
      avgPaymentCents,
      maxPaymentCents,
      maxPaymentId,
    },
  };
});

/** The Live page's poll: system checks, teachers online, questions answered
 *  in the last hour (see ./liveStatus). */
export const adminLiveStatus = onCall(async (req) => {
  assertAdmin(req);
  return readLiveStatus(Date.now());
});

/**
 * Turns question times saved as plain milliseconds back into Timestamps (see
 * ./questionTimes). `dryRun` only counts. Call again while `more` is true.
 */
export const adminRepairQuestionTimes = onCall({ timeoutSeconds: 300 }, async (req) => {
  assertAdmin(req);
  const dryRun = (req.data as { dryRun?: unknown })?.dryRun !== false;
  const result = await repairQuestionTimes(dryRun);
  logger.info(`[admin] question times ${dryRun ? "dry run" : "repair"} found=${result.found} repaired=${result.repaired} more=${result.more} by=${req.auth?.token?.email}`);
  return result;
});

/** The Live page's slower poll: each online teacher in detail, and recent
 *  sign-ups (see ./liveDetails). */
export const adminLiveDetails = onCall({ timeoutSeconds: 120 }, async (req) => {
  assertAdmin(req);
  return readLiveDetails(Date.now());
});

// ─── adminListUsers ────────────────────────────────────────────────────────────

export const adminListUsers = onCall(async (req) => {
  assertAdmin(req);

  const { pageToken, limit } = req.data as { pageToken?: string; limit?: number };
  // The console now loads every page, so it asks for big ones; 1000 is the
  // Auth maximum and well within one `getAll`.
  const pageSize = Math.min(Math.max(Number(limit) || 100, 1), 1000);

  const listResult = await admin.auth().listUsers(pageSize, pageToken);

  const uids = listResult.users.map((u) => u.uid);
  const firestoreDocs = uids.length
    ? await firestore.getAll(...uids.map((uid) => firestore.collection("users").doc(uid)))
    : [];
  // `getAll` returns a snapshot for missing documents too, so existence has
  // to be read off the snapshot, not off membership in the map.
  const fsMap = new Map(firestoreDocs.map((d) => [d.id, (d.data() ?? {}) as Record<string, unknown>]));
  const withProfile = new Set(firestoreDocs.filter((d) => d.exists).map((d) => d.id));

  const users = listResult.users.map((u) => {
    const fs = fsMap.get(u.uid) ?? {};
    return {
      uid: u.uid,
      email: u.email ?? null,
      displayName: firstString(fs.fullName, u.displayName),
      photoURL: firstString(fs.profileImageURL, fs.profilePhotoURL, fs.photoURL, u.photoURL),
      disabled: u.disabled,
      emailVerified: u.emailVerified,
      createdAt: u.metadata.creationTime ? new Date(u.metadata.creationTime).getTime() : null,
      lastSignIn: u.metadata.lastSignInTime ? new Date(u.metadata.lastSignInTime).getTime() : null,
      // `role` decides which columns mean anything: `remainingMinutes` is a
      // student's balance, `totalMinutes` a teacher's minutes taught.
      role: firstString(fs.role),
      currency: firstString(fs.currency),
      remainingMinutes: fs.remainingMinutes ?? 0,
      totalMinutes: fs.totalMinutes ?? 0,
      totalMinutesUsed: fs.totalMinutesUsed ?? null,
      // Major units of the user's own `currency`, not cents.
      totalEarnings: numberOrNull(fs.totalEarnings),
      hasProfile: withProfile.has(u.uid),
      anonymous: isAnonymous(u),
      isDemoUser: fs[DEMO_USER_FIELD] === true,
      lastActiveAt: lastActiveMs(u) || null,
    };
  });

  return {
    users,
    nextPageToken: listResult.pageToken ?? null,
  };
});

// ─── adminSetDemoUsers ────────────────────────────────────────────────────────

export const DEMO_MARK_MAX = 500;

/**
 * Marks `uids` as demo users, or clears the mark, so every statistic leaves
 * them out (see ./demoUsers). Sets the flag on the Firestore user document,
 * creating one for an account that has none, and recounts teachers so the
 * figure the app shows follows at once.
 */
export const adminSetDemoUsers = onCall(async (req) => {
  assertAdmin(req);
  const { uids, isDemo } = req.data as { uids?: unknown; isDemo?: unknown };
  if (!Array.isArray(uids) || uids.length === 0 || !uids.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "uids must be a non-empty list");
  }
  if (uids.length > DEMO_MARK_MAX) throw new HttpsError("invalid-argument", `At most ${DEMO_MARK_MAX} users per call`);
  if (typeof isDemo !== "boolean") throw new HttpsError("invalid-argument", "isDemo must be true or false");

  const unique = [...new Set(uids as string[])];
  const batch = firestore.batch();
  for (const uid of unique) {
    batch.set(
      firestore.collection("users").doc(uid),
      { [DEMO_USER_FIELD]: isDemo ? true : FieldValue.delete() },
      { merge: true }
    );
  }
  await batch.commit();

  await recomputeRegisteredTeacherCount().catch((err) => {
    logger.warn(`[admin] teacher recount after demo change failed`, err);
  });

  logger.info(`[admin] ${isDemo ? "marked" : "unmarked"} ${unique.length} demo user(s) by=${req.auth?.token?.email}`);
  return { updated: unique.length };
});

// ─── adminGetUserDetail ────────────────────────────────────────────────────────

export const adminGetUserDetail = onCall(async (req) => {
  assertAdmin(req);

  const { uid } = req.data as { uid: string };
  if (!uid) throw new HttpsError("invalid-argument", "uid required");

  const [
    authUser,
    fsDoc,
    purchasesSnap,
    askedSnap,
    taughtSnap,
    teacherDocSnap,
    ratingsSnap,
    messagesSnap,
    presenceSnap,
    onlineSnap,
  ] = await Promise.all([
    admin.auth().getUser(uid),
    firestore.collection("users").doc(uid).get(),
    firestore.collection("users").doc(uid).collection("purchases").orderBy("purchasedAt", "desc").limit(20).get(),
    firestore
      .collection("questions")
      .where("studentUid", "==", uid)
      .orderBy("createdAt", "desc")
      .limit(20)
      .get(),
    // Lessons this user taught. `endLesson` writes `acceptedByTeacher` (and a
    // `teacherId` alias) onto the question, so a teacher's history lives here
    // rather than on the sparsely-written `lessons` collection.
    //
    // Degrades to an empty list rather than rejecting: this needs a composite
    // index (see firestore.indexes.json), and until that is deployed a missing
    // index must not take the whole user detail down with it.
    firestore
      .collection("questions")
      .where("acceptedByTeacher", "==", uid)
      .orderBy("createdAt", "desc")
      .limit(20)
      .get()
      .catch((err) => {
        logger.warn(`[admin] taught-questions query failed uid=${uid}`, err);
        return null;
      }),
    firestore.collection("teachers").doc(uid).get(),
    firestore.collection("teachers").doc(uid).collection("ratings").orderBy("endedAt", "desc").limit(10).get(),
    firestore.collection("users").doc(uid).collection("incomingMessages").orderBy("createdAt", "desc").limit(20).get(),
    db.ref(`teachers/${uid}`).once("value"),
    db.ref(`${ONLINE_TEACHERS_PATH}/${uid}`).once("value"),
  ]);

  const fsData = serializeDoc((fsDoc.data() ?? {}) as Record<string, unknown>);
  const purchases = purchasesSnap.docs.map((d) => ({ id: d.id, ...serializeDoc(d.data() as Record<string, unknown>) }));
  const questions = askedSnap.docs.map((d) =>
    normalizeQuestion(d.id, d.data() as Record<string, unknown>)
  );
  const taughtQuestions = (taughtSnap?.docs ?? []).map((d) =>
    normalizeQuestion(d.id, d.data() as Record<string, unknown>)
  );
  const ratings = ratingsSnap.docs.map((d) => ({ id: d.id, ...serializeDoc(d.data() as Record<string, unknown>) }));
  const messages = messagesSnap.docs.map((d) => ({ id: d.id, ...serializeDoc(d.data() as Record<string, unknown>) }));

  const teacherAggregate = teacherDocSnap.exists
    ? serializeDoc(teacherDocSnap.data() as Record<string, unknown>)
    : null;

  // RTDB presence, split the way it is actually stored: `teachers/{uid}` holds
  // only what the app writes, `onlineTeachers/{uid}` the published projection.
  const presence = presenceSnap.val();
  const onlineEntry = onlineSnap.val();

  return {
    auth: {
      uid: authUser.uid,
      email: authUser.email ?? null,
      displayName: authUser.displayName ?? null,
      photoURL: authUser.photoURL ?? null,
      disabled: authUser.disabled,
      emailVerified: authUser.emailVerified,
      providers: authUser.providerData.map((p) => p.providerId),
      createdAt: authUser.metadata.creationTime ? new Date(authUser.metadata.creationTime).getTime() : null,
      lastSignIn: authUser.metadata.lastSignInTime ? new Date(authUser.metadata.lastSignInTime).getTime() : null,
      lastActiveAt: lastActiveMs(authUser) || null,
    },
    firestore: fsData,
    purchases,
    questions,
    taughtQuestions,
    teacherDoc: teacherAggregate,
    ratings,
    messages,
    presence: presence
      ? {
          status: (presence.status as string) ?? null,
          subjects: Array.isArray(presence.subjects) ? presence.subjects : [],
          hasFcmToken: Boolean(presence.fcmToken),
        }
      : null,
    onlineEntry: onlineEntry
      ? {
          displayName: (onlineEntry.displayName as string) ?? null,
          photoUrl: (onlineEntry.photoUrl as string) ?? null,
          subjects: Array.isArray(onlineEntry.subjects) ? onlineEntry.subjects : [],
          since: dateFieldToMs(onlineEntry.since),
        }
      : null,
  };
});

// ─── adminMutateUser ──────────────────────────────────────────────────────────

/**
 * Clears both presence nodes, so dispatch stops inviting the teacher. Signing
 * out does not do this on its own. It sticks only for an app that is gone: a
 * running app with the toggle on re-sends `status: "online"` with every
 * keep-alive (see ./keepAlive).
 */
async function takeTeacherOffline(uid: string): Promise<void> {
  await db.ref(`teachers/${uid}/status`).set("offline");
  await db.ref(`${ONLINE_TEACHERS_PATH}/${uid}`).remove();
}

/**
 * The same purge as the in-app deletion: questions, Storage uploads (including
 * ID documents), RTDB presence and every subcollection. It refuses while a
 * lesson or search is live, and runs before the auth delete so a failure
 * leaves an account that can be deleted again.
 */
async function deleteUserCompletely(uid: string): Promise<void> {
  await deleteAccountData(uid);
  await admin.auth().deleteUser(uid).catch((err) => {
    if (err?.code !== "auth/user-not-found") throw err;
  });
}

// Deletion walks every question, file and subcollection of the account, which
// can take far longer than the default 60s.
export const adminMutateUser = onCall({ timeoutSeconds: 540 }, async (req) => {
  assertAdmin(req);

  const data = req.data as {
    action:
      | "delete"
      | "adjustMinutes"
      | "passwordResetLink"
      | "disable"
      | "enable"
      | "goOffline"
      | "setRole"
      | "setTeacherRate"
      | "setContactEmail";
    uid: string;
    delta?: number;
    role?: string;
    /** ILS per minute; null returns the teacher to the default rate. */
    ratePerMinuteIls?: number | null;
    email?: string;
  };

  const { action, uid } = data;
  if (!uid) throw new HttpsError("invalid-argument", "uid required");

  logger.info(`[admin] mutateUser action=${action} uid=${uid} by=${req.auth?.token?.email}`);

  switch (action) {
    case "delete": {
      if (uid === req.auth?.uid) throw new HttpsError("failed-precondition", "You cannot delete your own admin account");
      await deleteUserCompletely(uid);
      logger.info(`[admin] deleted user uid=${uid}`);
      return { success: true };
    }

    case "adjustMinutes": {
      const delta = Number(data.delta);
      if (!Number.isFinite(delta)) throw new HttpsError("invalid-argument", "delta must be a number");
      await firestore.collection("users").doc(uid).set(
        { remainingMinutes: FieldValue.increment(delta) },
        { merge: true }
      );
      logger.info(`[admin] adjusted minutes uid=${uid} delta=${delta}`);
      return { success: true };
    }

    case "passwordResetLink": {
      const userRecord = await admin.auth().getUser(uid);
      if (!userRecord.email) throw new HttpsError("failed-precondition", "User has no email");
      const link = await admin.auth().generatePasswordResetLink(userRecord.email);
      logger.info(`[admin] generated password reset link uid=${uid}`);
      return { success: true, link };
    }

    // A disabled account must stop working now, not when its ID token
    // expires, and a disabled teacher must stop being dispatched to — the
    // keep-alive otherwise keeps them available by push.
    case "disable": {
      await admin.auth().updateUser(uid, { disabled: true });
      await admin.auth().revokeRefreshTokens(uid);
      await takeTeacherOffline(uid);
      logger.info(`[admin] disabled user uid=${uid}`);
      return { success: true };
    }

    case "enable": {
      await admin.auth().updateUser(uid, { disabled: false });
      logger.info(`[admin] enabled user uid=${uid}`);
      return { success: true };
    }

    case "goOffline": {
      await takeTeacherOffline(uid);
      logger.info(`[admin] forced teacher offline uid=${uid}`);
      return { success: true };
    }

    case "setRole": {
      const role = data.role;
      if (role !== "student" && role !== "teacher") {
        throw new HttpsError("invalid-argument", "role must be \"student\" or \"teacher\"");
      }
      await firestore.collection("users").doc(uid).set({ role }, { merge: true });
      logger.info(`[admin] set role uid=${uid} role=${role}`);
      return { success: true };
    }

    // Applies to lessons that start after it: a running lesson keeps its rate.
    case "setTeacherRate": {
      const rate = parseAdminTeacherRate(data.ratePerMinuteIls);
      if (rate === undefined) {
        throw new HttpsError("invalid-argument", `Rate must be above 0 and at most ${MAX_TEACHER_RATE_ILS}`);
      }
      await firestore.collection("users").doc(uid).set(
        { teacherRatePerMinuteIls: rate === null ? FieldValue.delete() : rate },
        { merge: true }
      );
      logger.info(`[admin] set teacher rate uid=${uid} rateIls=${rate ?? "default"} by=${req.auth?.token?.email}`);
      return { success: true };
    }

    case "setContactEmail": {
      // Empty clears it, so mail goes back to the sign-in address.
      const raw = typeof data.email === "string" ? data.email.trim() : "";
      if (!raw) {
        await firestore.collection("users").doc(uid).set({ [CONTACT_EMAIL_FIELD]: FieldValue.delete() }, { merge: true });
        logger.info(`[admin] cleared contact email uid=${uid} by=${req.auth?.token?.email}`);
        return { success: true, contactEmail: null };
      }
      const check = await validateEmail(raw);
      if (!check.valid) throw new HttpsError("invalid-argument", emailRejectionMessage(check));
      await firestore.collection("users").doc(uid).set({ [CONTACT_EMAIL_FIELD]: check.email }, { merge: true });
      logger.info(`[admin] set contact email uid=${uid} by=${req.auth?.token?.email}`);
      return { success: true, contactEmail: check.email };
    }

    default:
      throw new HttpsError("invalid-argument", `Unknown action: ${action}`);
  }
});

// ─── adminListQuestions ────────────────────────────────────────────────────────

/**
 * Normalises one question for the console.
 *
 * The billing fields moved: `endLesson` writes `durationSeconds` plus `cost`
 * and `teacherEarnings` in major units of the question's own `currencyCode`.
 * The console used to read `billedSeconds` / `totalCents`, which only ever
 * existed on the `lessons` collection, so every completed question showed a
 * blank duration and a price in the wrong currency.
 */
function normalizeQuestion(id: string, raw: Record<string, unknown>): Record<string, unknown> {
  const data = serializeDoc(raw);
  const durationSeconds =
    numberOrNull(data.durationSeconds) ?? numberOrNull(data.billedSeconds);

  return {
    ...data,
    id,
    teacherUid: firstString(data.acceptedByTeacher, data.teacherId),
    durationSeconds,
    // Cents, in `currency` — never mixed with the dashboard's default.
    costCents: majorUnitsToCents(data.cost) ?? numberOrNull(data.totalCents),
    teacherEarningsCents: majorUnitsToCents(data.teacherEarnings),
    currency: firstString(data.currencyCode) ?? null,
    studentRating: numberOrNull(data.studentRating),
    text: firstString(data.text, data.questionText, data.originalQuestion, data.message) ?? "",
  };
}

export const adminListQuestions = onCall(async (req) => {
  assertAdmin(req);

  const { status, limit = 50, startAfter } = req.data as {
    status?: string;
    limit?: number;
    startAfter?: number;
  };

  const pageSize = Math.min(limit, 100);
  let query = firestore.collection("questions").orderBy("createdAt", "desc").limit(pageSize);

  if (status && status !== "all") {
    query = firestore
      .collection("questions")
      .where("status", "==", status)
      .orderBy("createdAt", "desc")
      .limit(pageSize);
  }

  if (startAfter) {
    query = query.startAfter(Timestamp.fromMillis(startAfter));
  }

  const snap = await query.get();
  const docs = snap.docs.map((d) => normalizeQuestion(d.id, d.data() as Record<string, unknown>));

  // Names, so a row reads as "Dana → Yossi" rather than two truncated UIDs.
  const uids = [
    ...new Set(
      docs.flatMap((q) => [q.studentUid, q.teacherUid].filter((v): v is string => typeof v === "string"))
    ),
  ];
  const userDocs = uids.length
    ? await firestore.getAll(...uids.map((uid) => firestore.collection("users").doc(uid)))
    : [];
  const nameMap = new Map(userDocs.map((d) => [d.id, firstString(d.data()?.fullName)]));

  const questions = docs.map((q) => ({
    ...q,
    studentName: firstString(q.studentName) ?? nameMap.get(String(q.studentUid ?? "")) ?? null,
    teacherName: nameMap.get(String(q.teacherUid ?? "")) ?? null,
  }));

  return { questions, hasMore: docs.length === pageSize };
});

// ─── adminListLessons ─────────────────────────────────────────────────────────

/**
 * The `lessons` collection: one document per lesson that actually connected,
 * with the pricing snapshot frozen at `startLesson` and the settlement written
 * at `endLesson`. Money here is in major units of `currencyCode`, like on
 * questions.
 */
export const adminListLessons = onCall(async (req) => {
  assertAdmin(req);

  const { status, limit = 50, startAfter } = req.data as {
    status?: string;
    limit?: number;
    startAfter?: number;
  };

  const pageSize = Math.min(limit, 100);
  let query = firestore.collection("lessons").orderBy("startedAt", "desc").limit(pageSize);

  if (status && status !== "all") {
    query = firestore
      .collection("lessons")
      .where("status", "==", status)
      .orderBy("startedAt", "desc")
      .limit(pageSize);
  }

  if (startAfter) {
    query = query.startAfter(Timestamp.fromMillis(startAfter));
  }

  const snap = await query.get();
  const rows: Record<string, unknown>[] = snap.docs.map((d) => {
    const data = serializeDoc(d.data() as Record<string, unknown>);
    return {
      ...data,
      id: d.id,
      durationSeconds: numberOrNull(data.durationSeconds) ?? numberOrNull(data.billedSeconds),
      costCents: majorUnitsToCents(data.cost) ?? numberOrNull(data.totalCents),
      teacherEarningsCents: majorUnitsToCents(data.teacherEarnings),
      currency: firstString(data.currencyCode) ?? null,
    };
  });

  const uids = [
    ...new Set(
      rows.flatMap((l) => [l.studentUid, l.teacherUid].filter((v): v is string => typeof v === "string"))
    ),
  ];
  const userDocs = uids.length
    ? await firestore.getAll(...uids.map((uid) => firestore.collection("users").doc(uid)))
    : [];
  const nameMap = new Map(userDocs.map((d) => [d.id, firstString(d.data()?.fullName)]));

  const lessons = rows.map((l) => ({
    ...l,
    studentName: nameMap.get(String(l.studentUid ?? "")) ?? null,
    teacherName: nameMap.get(String(l.teacherUid ?? "")) ?? null,
  }));

  return { lessons, hasMore: rows.length === pageSize };
});

// ─── adminListPricing ─────────────────────────────────────────────────────────

/** The `pricing` packages the payment flows read. World-readable, so worth
 *  being able to check what students are actually offered. */
export const adminListPricing = onCall(async (req) => {
  assertAdmin(req);

  const snap = await firestore.collection("pricing").get();
  const packages: Record<string, unknown>[] = snap.docs.map((d) => ({
    ...serializeDoc(d.data() as Record<string, unknown>),
    id: d.id,
  }));
  packages.sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0));

  return { packages };
});

// ─── adminCreatePricing ───────────────────────────────────────────────────────

const PRICING_TYPES = ["pay_as_you_go", "unlimited_week", "unlimited_month", "unlimited_year"];

/** Adds a package to `pricing`. Clients can't write the collection, so this is
 *  the only way in besides the console. The doc ID is what purchases record,
 *  so an existing one is never overwritten. */
export const adminCreatePricing = onCall(async (req) => {
  assertAdmin(req);

  const d = req.data as {
    id?: string;
    name?: string;
    heName?: string;
    description?: string;
    heDescription?: string;
    type?: string;
    priceCents?: number;
    currency?: string;
    minutes?: number;
    sortOrder?: number;
    isHighlighted?: boolean;
    active?: boolean;
    purchaseSKU?: string;
  };

  const name = String(d.name ?? "").trim();
  if (!name) throw new HttpsError("invalid-argument", "name required");
  const type = String(d.type ?? "");
  if (!PRICING_TYPES.includes(type)) throw new HttpsError("invalid-argument", `type must be one of ${PRICING_TYPES.join(", ")}`);
  const priceCents = Math.round(Number(d.priceCents));
  if (!Number.isFinite(priceCents) || priceCents <= 0) throw new HttpsError("invalid-argument", "priceCents must be positive");
  const currency = String(d.currency ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new HttpsError("invalid-argument", "currency must be a 3-letter ISO code");
  const minutes = Math.floor(Number(d.minutes));
  if (!Number.isFinite(minutes) || minutes <= 0) throw new HttpsError("invalid-argument", "minutes must be positive");
  const sortOrder = Number.isFinite(Number(d.sortOrder)) ? Math.floor(Number(d.sortOrder)) : 0;

  const customId = String(d.id ?? "").trim();
  if (customId && !/^[A-Za-z0-9_-]{1,64}$/.test(customId))
    throw new HttpsError("invalid-argument", "id may only contain letters, digits, - and _");
  const ref = customId ? firestore.collection("pricing").doc(customId) : firestore.collection("pricing").doc();

  const doc: Record<string, unknown> = {
    name,
    type,
    priceCents,
    currency,
    minutes,
    sortOrder,
    isHighlighted: d.isHighlighted === true,
    active: d.active !== false,
    createdAt: Timestamp.now(),
  };
  const optional: Record<string, unknown> = {
    he_name: d.heName,
    description: d.description,
    he_description: d.heDescription,
    purchaseSKU: d.purchaseSKU,
  };
  for (const [key, value] of Object.entries(optional)) {
    const s = String(value ?? "").trim();
    if (s) doc[key] = s;
  }

  try {
    await ref.create(doc);
  } catch (e) {
    if ((e as { code?: number }).code === 6) throw new HttpsError("already-exists", `Package "${ref.id}" already exists`);
    throw e;
  }
  logger.info(`[admin] pricing package created id=${ref.id} by=${req.auth?.uid}`);

  return { id: ref.id };
});

// ─── adminListCoupons ─────────────────────────────────────────────────────────

export const adminListCoupons = onCall(async (req) => {
  assertAdmin(req);

  const snap = await firestore.collection("coupons").orderBy("createdAt", "desc").get();
  const coupons = snap.docs.map((d) => ({ id: d.id, ...serializeDoc(d.data() as Record<string, unknown>) }));

  return { coupons };
});

// ─── adminCreateCoupon ────────────────────────────────────────────────────────

export const adminCreateCoupon = onCall(async (req) => {
  assertAdmin(req);

  const { studentUserId, numberOfMinutes, price, createdBy, couponId, applyDirectly } = req.data as {
    studentUserId: string;
    numberOfMinutes: number;
    price: number;
    createdBy: string;
    couponId?: string;
    applyDirectly?: boolean;
  };

  if (!studentUserId) throw new HttpsError("invalid-argument", "studentUserId required");
  if (!numberOfMinutes || numberOfMinutes <= 0) throw new HttpsError("invalid-argument", "numberOfMinutes must be positive");
  if (!createdBy) throw new HttpsError("invalid-argument", "createdBy required");

  const docId = couponId?.trim() || generateCouponCode();
  const ref = firestore.collection("coupons").doc(docId);
  const safePrice = Number(price);
  const normalizedPrice = Number.isFinite(safePrice) && safePrice >= 0 ? safePrice : 0;

  await firestore.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) throw new HttpsError("already-exists", `Coupon code "${docId}" already exists`);

    const now = Timestamp.now();

    tx.set(ref, {
      studentUserId,
      numberOfMinutes,
      price: normalizedPrice,
      createdBy,
      createdAt: now,
      activatedAt: applyDirectly ? now : null,
    });

    if (!applyDirectly) return;

    const userRef = firestore.collection("users").doc(studentUserId);
    tx.set(
      userRef,
      {
        remainingMinutes: FieldValue.increment(numberOfMinutes),
        totalMinutes: FieldValue.increment(numberOfMinutes),
      },
      { merge: true }
    );

    const purchaseRef = userRef.collection("purchases").doc(docId);
    tx.set(purchaseRef, {
      pricingOptionId: docId,
      provider: "coupon",
      amountCents: Math.round(normalizedPrice * 100),
      currency: "USD",
      type: "pay_as_you_go",
      status: "active",
      purchasedAt: now,
      updatedAt: now,
      minutesPurchased: numberOfMinutes,
      minutesRemaining: numberOfMinutes,
      minutesUsed: 0,
      createdBy,
    });
  });

  logger.info(`[admin] created coupon id=${docId} for uid=${studentUserId} minutes=${numberOfMinutes} applyDirectly=${Boolean(applyDirectly)}`);
  return { success: true, couponId: docId, appliedDirectly: Boolean(applyDirectly) };
});

function generateCouponCode(length = 8): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

// ─── adminDeleteCoupon ────────────────────────────────────────────────────────

export const adminDeleteCoupon = onCall(async (req) => {
  assertAdmin(req);

  const { couponId } = req.data as { couponId: string };
  if (!couponId) throw new HttpsError("invalid-argument", "couponId required");

  const ref = firestore.collection("coupons").doc(couponId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Coupon not found");
  if (snap.data()?.activatedAt) throw new HttpsError("failed-precondition", "Cannot delete an activated coupon");

  await ref.delete();
  logger.info(`[admin] deleted coupon id=${couponId}`);
  return { success: true };
});

// ─── adminListPayments ────────────────────────────────────────────────────────

export const adminListPayments = onCall(async (req) => {
  assertAdmin(req);

  const { limit = 50, statusFilter } = req.data as { limit?: number; statusFilter?: string };

  const pageSize = Math.min(limit, 200);
  let query = firestore.collection("paymentCheckouts").orderBy("createdAt", "desc").limit(pageSize);

  if (statusFilter && statusFilter !== "all") {
    query = firestore
      .collection("paymentCheckouts")
      .where("status", "==", statusFilter)
      .orderBy("createdAt", "desc")
      .limit(pageSize);
  }

  let snap: FirebaseFirestore.QuerySnapshot;
  try {
    snap = await query.get();
  } catch (err) {
    // A status tab needs the (status, createdAt) index in
    // firestore.indexes.json; until it is built Firestore refuses with
    // FAILED_PRECONDITION, which reached the console as a bare "internal".
    logger.error(`[admin] adminListPayments failed statusFilter=${statusFilter ?? "all"}`, err);
    const missingIndex = (err as { code?: unknown }).code === 9;
    throw new HttpsError(
      missingIndex ? "failed-precondition" : "internal",
      missingIndex
        ? "This filter needs a Firestore index that is not built yet. Deploy firestore:indexes and try again in a few minutes."
        : `Could not read payments: ${(err as Error).message ?? err}`
    );
  }
  const payments = snap.docs.map((d) => {
    const data = serializeDoc(d.data() as Record<string, unknown>);
    // Checkout is no longer PayPal-only: Braintree handles Apple Pay, Google
    // Pay and cards, Tranzila handles cards once configured, and a vaulted
    // account charges without a redirect. Which one ran is told by
    // `paypalCaptureId`, `braintreeTransactionId` or `tranzilaTransactionId`;
    // `paymentMethod` records the wallet the buyer picked, and is absent on
    // the plain PayPal flow.
    const provider = data.paypalCaptureId
      ? "paypal"
      : data.braintreeTransactionId
        ? "braintree"
        : data.tranzilaTransactionId
          ? "tranzila"
          : data.paypalOrderId
            ? "paypal"
            : null;
    return {
      ...data,
      id: d.id,
      currency: normalizeCurrencyCode(data.currency),
      provider,
      paymentMethod: firstString(data.paymentMethod) ?? (provider === "paypal" ? "paypal" : null),
      transactionId: firstString(
        data.paypalCaptureId,
        data.braintreeTransactionId,
        data.tranzilaTransactionId
      ),
    };
  });

  return { payments };
});

// ─── adminListContactRequests ─────────────────────────────────────────────────

export const adminListContactRequests = onCall(async (req) => {
  await assertSupport(req);

  const snap = await firestore
    .collection("contactRequests")
    .orderBy("sentAt", "desc")
    .limit(100)
    .get();

  const requests = snap.docs.map((d) => {
    const data = d.data() as Record<string, unknown>;
    return {
      // Serialized for the `sentAt` timestamps inside `responses`.
      ...serializeDoc(data),
      id: d.id,
      // Written by the client as an ISO-8601 string (see firestore.rules), so
      // it needs parsing rather than the Timestamp path.
      sentAtMs: dateFieldToMs(data.sentAt),
    };
  });
  return { requests };
});

/** One support case, for the hosted support page an emailed case link opens. */
export const adminGetContactRequest = onCall(async (req) => {
  await assertSupport(req);
  const { requestId } = req.data as { requestId?: unknown };
  if (typeof requestId !== "string" || !requestId) {
    throw new HttpsError("invalid-argument", "requestId required");
  }

  const snap = await firestore.collection("contactRequests").doc(requestId).get();
  if (!snap.exists) throw new HttpsError("not-found", "No such support request");
  const data = snap.data() as Record<string, unknown>;
  return {
    request: {
      ...serializeDoc(data),
      id: snap.id,
      sentAtMs: dateFieldToMs(data.sentAt),
      attachmentUrls: await contactAttachmentUrls(data),
    },
  };
});

/**
 * Short-lived signed links to a request's attachments, for the support page.
 * The files are owner-only in storage.rules, so the page cannot read them
 * itself. A file that cannot be signed comes back as null, so the page can
 * still say it was sent.
 */
async function contactAttachmentUrls(data: Record<string, unknown>): Promise<(string | null)[]> {
  const bucket = admin.storage().bucket();
  return Promise.all(
    contactAttachmentPaths(data).map(async (path) => {
      try {
        const [url] = await bucket.file(path).getSignedUrl({
          action: "read",
          expires: Date.now() + 3600 * 1000,
        });
        return url;
      } catch (e) {
        logger.warn(`[admin] failed to sign URL for ${path}: ${e}`);
        return null;
      }
    })
  );
}

/**
 * Writes a support request the way the app's Contact Us does, so the whole
 * path — alert email, case link, support page, reply — can be tried without a
 * phone. It is from the calling admin, so a reply to it reaches them, and
 * carries `sample: true`, which puts [TEST] in the alert's subject.
 */
export const adminCreateSampleContactRequest = onCall(async (req) => {
  assertAdmin(req);
  const token = req.auth!.token;
  // The app's IDs are Swift's UUID().uuidString: upper case.
  const id = randomUUID().toUpperCase();
  await firestore.collection("contactRequests").doc(id).set({
    id,
    title: "Sample support request",
    description: "This is a sample request created from the admin console to test support alerts.\nReplying to it emails the admin who created it.",
    userId: req.auth!.uid,
    userName: typeof token.name === "string" && token.name ? token.name : "Admin console",
    userEmail: token.email ?? "",
    sentAt: new Date().toISOString(),
    deviceType: "Admin console",
    osVersion: "—",
    locale: "en",
    role: "student",
    sample: true,
  });
  logger.info(`[admin] sample contact request ${id} by=${token.email}`);
  return { id, caseUrl: supportCaseUrl(id) };
});

// ─── Support agents ───────────────────────────────────────────────────────────

export const adminListSupportAgents = onCall(async (req) => {
  assertAdmin(req);
  const snap = await firestore.collection(SUPPORT_AGENTS_COLLECTION).orderBy("addedAt").get();
  return { agents: snap.docs.map((d) => ({ ...serializeDoc(d.data()), uid: d.id })) };
});

/** Lets an existing account answer support cases, found by email or by its
 *  Firebase Auth user ID. They need an account — from the app or Google sign-in
 *  on the support page — before they can be added. */
export const adminAddSupportAgent = onCall(async (req) => {
  assertAdmin(req);
  const { email: emailArg, uid: uidArg } = req.data as { email?: unknown; uid?: unknown };
  const uid = String(uidArg ?? "").trim();
  const email = String(emailArg ?? "").trim().toLowerCase();
  if (!uid && !isPlausibleEmail(email)) throw new HttpsError("invalid-argument", "Enter an email address or a user ID");

  let user: admin.auth.UserRecord;
  try {
    user = uid ? await admin.auth().getUser(uid) : await admin.auth().getUserByEmail(email);
  } catch (err) {
    if ((err as { code?: string }).code === "auth/user-not-found") {
      throw new HttpsError("not-found", uid
        ? `No account has the user ID ${uid}.`
        : `No account uses ${email}. They need to sign up first.`);
    }
    throw err;
  }

  await firestore.collection(SUPPORT_AGENTS_COLLECTION).doc(user.uid).set({
    email: user.email ?? (email || null),
    displayName: user.displayName ?? null,
    emailVerified: user.emailVerified,
    addedAt: Timestamp.now(),
    addedBy: req.auth?.token?.email ?? null,
  });
  logger.info(`[admin] support agent added uid=${user.uid} by=${req.auth?.token?.email}`);
  return { uid: user.uid, email: user.email ?? null, emailVerified: user.emailVerified };
});

export const adminRemoveSupportAgent = onCall(async (req) => {
  assertAdmin(req);
  const { uid } = req.data as { uid?: unknown };
  if (typeof uid !== "string" || !uid) throw new HttpsError("invalid-argument", "uid required");
  await firestore.collection(SUPPORT_AGENTS_COLLECTION).doc(uid).delete();
  logger.info(`[admin] support agent removed uid=${uid} by=${req.auth?.token?.email}`);
  return { removed: uid };
});

/** Who is emailed when a support request comes in. */
export const adminGetSupportSettings = onCall(async (req) => {
  assertAdmin(req);
  return readSupportSettings();
});

export const adminSetSupportSettings = onCall(async (req) => {
  assertAdmin(req);
  const list = reportRecipients((req.data as { recipients?: unknown }).recipients);
  if (list.length === 0) throw new HttpsError("invalid-argument", "Add at least one recipient");

  await writeSupportSettings(list, req.auth?.token?.email);
  logger.info(`[admin] support recipients=${list.length} by=${req.auth?.token?.email}`);
  return readSupportSettings();
});

/** Strips CR/LF so ticket text cannot inject mail headers through a subject. */
function oneLine(text: unknown): string {
  return String(text ?? "").replace(/[\r\n]+/g, " ").trim();
}

/** The subject of a reply to a support ticket. Carries the case ID so a reply
 *  to the reply can be matched back to its ticket. */
export function supportReplySubject(caseId: string, title: unknown): string {
  return `Re: ${oneLine(title) || "Your support request"} [Case #${caseId}]`;
}

export const SUPPORT_REPLY_MAX_CHARS = 10_000;

/**
 * Emails a reply to the sender of `contactRequests/{requestId}` from the
 * support address, then records it on the ticket under `responses`.
 *
 * The record is written only after the send succeeds, so a ticket never shows
 * a reply its sender did not get.
 */
export const adminRespondToContactRequest = onCall(async (req) => {
  await assertSupport(req);
  const { requestId, message } = req.data as { requestId?: unknown; message?: unknown };
  if (typeof requestId !== "string" || !requestId) {
    throw new HttpsError("invalid-argument", "requestId required");
  }
  const text = typeof message === "string" ? message.trim() : "";
  if (!text) throw new HttpsError("invalid-argument", "message required");
  if (text.length > SUPPORT_REPLY_MAX_CHARS) {
    throw new HttpsError("invalid-argument", `message is over ${SUPPORT_REPLY_MAX_CHARS} characters`);
  }

  const smtp = supportSmtpConfig();
  if (!smtp.host || !smtp.pass || !smtp.from) {
    throw new HttpsError(
      "failed-precondition",
      "Support email is not configured (SUPPORT_SMTP_HOST, SUPPORT_SMTP_PASS and SUPPORT_SMTP_FROM)"
    );
  }

  const ref = firestore.collection("contactRequests").doc(requestId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "No such support request");
  const ticket = snap.data() as Record<string, unknown>;

  const to = typeof ticket.userEmail === "string" ? ticket.userEmail.trim() : "";
  if (!to.includes("@")) {
    throw new HttpsError("failed-precondition", "The request has no email address to reply to");
  }

  const subject = supportReplySubject(requestId, ticket.title);
  const askedAtMs = dateFieldToMs(ticket.sentAt);
  const quoted = String(ticket.description ?? "")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const body = [
    text,
    "",
    "—",
    `Case #${requestId}`,
    askedAtMs ? `On ${new Date(askedAtMs).toUTCString()} you wrote:` : "You wrote:",
    quoted,
  ].join("\n");

  let messageId: string | false;
  try {
    messageId = await sendMail({ to, subject, text: body }, smtp);
  } catch (err) {
    logger.error(`[admin] support reply failed request=${requestId}`, err);
    throw new HttpsError("internal", `Sending failed: ${(err as Error).message}`);
  }
  if (!messageId) throw new HttpsError("failed-precondition", "Support email is not configured");

  const response = {
    to,
    from: smtp.from,
    subject,
    message: text,
    sentAt: Timestamp.now(),
    sentBy: req.auth?.token?.email ?? req.auth?.uid ?? null,
    messageId,
  };
  await ref.update({
    responses: FieldValue.arrayUnion(response),
    lastRespondedAt: response.sentAt,
  });

  logger.info(`[admin] support reply sent request=${requestId} by=${response.sentBy}`);
  return { response: serializeDoc(response) };
});

// ─── Android pilot registrations ──────────────────────────────────────────────
//
// Sign-ups from the website (see pilot.ts). Approving one emails the person
// that they can download, via onPilotRegistrationUpdated.

export const adminListPilotRegistrations = onCall(async (req) => {
  assertAdmin(req);

  const snap = await firestore
    .collection(PILOT_COLLECTION)
    .orderBy("createdAt", "desc")
    .limit(200)
    .get();

  const registrations = snap.docs.map((d) => {
    const data = d.data() as Record<string, unknown>;
    return {
      id: d.id,
      email: data.email,
      app: data.app,
      lang: data.lang,
      status: data.status,
      createdAtMs: tsToMs(data.createdAt),
      notifiedAtMs: tsToMs(data.notifiedAt),
    };
  });
  return { registrations };
});

export const adminSetPilotStatus = onCall(async (req) => {
  assertAdmin(req);

  const { id, status } = req.data as { id: string; status: string };
  if (!id) throw new HttpsError("invalid-argument", "id required");
  if (status !== "approved" && status !== "pending") {
    throw new HttpsError("invalid-argument", "status must be approved or pending");
  }

  const ref = firestore.collection(PILOT_COLLECTION).doc(id);
  if (!(await ref.get()).exists) throw new HttpsError("not-found", "No such registration");
  await ref.update({ status, statusChangedAt: Timestamp.now() });

  logger.info(`[admin] pilot ${id} → ${status} by=${req.auth?.token?.email}`);
  return { success: true, status };
});

// ─── adminListPendingTeachers ─────────────────────────────────────────────────

export const adminListPendingTeachers = onCall(async (req) => {
  assertAdmin(req);

  const teacherUsersSnap = await firestore.collection("users").where("role", "==", "teacher").get();
  const teachersWithDocs = teacherUsersSnap.docs.filter(
    (d) => ((d.data().uploadedDocuments as string[] | undefined) ?? []).length > 0
  );

  if (teachersWithDocs.length === 0) return { teachers: [] };

  const aggregates = await readTeacherAggregates(teachersWithDocs.map((d) => d.id));

  const results = await Promise.all(
    teachersWithDocs.map(async (d) => {
      const fsData = d.data();
      const authUser = await admin.auth().getUser(d.id).catch(() => null);
      const aggregate = aggregates.get(d.id);
      return {
        uid: d.id,
        email: authUser?.email ?? (fsData.email as string) ?? null,
        displayName: firstString(fsData.fullName, authUser?.displayName),
        photoURL: firstString(
          fsData.profileImageURL,
          fsData.profilePhotoURL,
          authUser?.photoURL
        ),
        uploadedDocuments: (fsData.uploadedDocuments as string[]) ?? [],
        // The app writes `createdAt` as an ISO-8601 string, not a Timestamp
        // (see UserProfile.firestoreData) — the old `instanceof Timestamp`
        // check meant this was always null.
        createdAt: dateFieldToMs(fsData.createdAt),
        phoneNumber: firstString(fsData.phoneNumber),
        subjectSelections: (fsData.subjectSelections as Record<string, string[]>) ?? {},
        averageRate: aggregate?.averageRate ?? null,
        ratingCount: aggregate?.ratingCount ?? null,
        isVerified: Boolean(aggregate?.verifiedAt),
      };
    })
  );

  const pending = results.filter((t) => !t.isVerified);
  logger.info(`[admin] listPendingTeachers returning ${pending.length} pending`);
  return { teachers: pending };
});

// ─── adminGetTeacherDocs ──────────────────────────────────────────────────────

export const adminGetTeacherDocs = onCall(async (req) => {
  assertAdmin(req);

  const { uid } = req.data as { uid: string };
  if (!uid) throw new HttpsError("invalid-argument", "uid required");

  const userDoc = await firestore.collection("users").doc(uid).get();
  if (!userDoc.exists) throw new HttpsError("not-found", "User not found");

  const uploadedDocuments = (userDoc.data()?.uploadedDocuments as string[]) ?? [];
  const bucket = admin.storage().bucket();

  const docs = await Promise.all(
    uploadedDocuments.map(async (docName) => {
      const file = bucket.file(`documents/${uid}/${docName}.jpg`);
      try {
        const [url] = await file.getSignedUrl({
          action: "read",
          expires: Date.now() + 3600 * 1000,
        });
        return { name: docName, url };
      } catch (e) {
        logger.warn(`[admin] failed to sign URL for ${uid}/${docName}: ${e}`);
        return { name: docName, url: null };
      }
    })
  );

  return { docs };
});

// ─── adminVerifyTeacher ───────────────────────────────────────────────────────

export const adminVerifyTeacher = onCall(async (req) => {
  assertAdmin(req);

  const { uid, verified = true } = req.data as { uid: string; verified?: boolean };
  if (!uid) throw new HttpsError("invalid-argument", "uid required");

  // `verifiedAt: null` rather than a field delete, so `isTeacherVerified` in
  // the app (which treats NSNull as unverified) reads it correctly.
  await firestore.collection("teachers").doc(uid).set(
    { verifiedAt: verified ? Timestamp.now() : null },
    { merge: true }
  );

  logger.info(
    `[admin] ${verified ? "verified" : "unverified"} teacher uid=${uid} by=${req.auth?.token?.email}`
  );
  return { success: true, verified };
});

// ─── adminSendTeacherMessage ──────────────────────────────────────────────────

export const adminSendTeacherMessage = onCall(async (req) => {
  assertAdmin(req);

  const { uid, title, text } = req.data as { uid: string; title: string; text: string };
  if (!uid) throw new HttpsError("invalid-argument", "uid required");
  if (!title?.trim() || !text?.trim()) throw new HttpsError("invalid-argument", "title and text required");

  // The app reads this inbox for students and teachers alike
  // (NotificationMessageService), so nothing here is teacher-specific.
  const msgRef = firestore.collection("users").doc(uid).collection("incomingMessages").doc();
  await msgRef.set({
    title: title.trim(),
    text: text.trim(),
    createdAt: Timestamp.now(),
    readTimestamp: null,
  });

  logger.info(`[admin] sent message to uid=${uid} title="${title}" by=${req.auth?.token?.email}`);
  return { success: true };
});

// ─── Bulk actions ─────────────────────────────────────────────────────────────
//
// The console works through a selection in chunks — one call per chunk — so a
// large cleanup reports progress and never runs into a function timeout.

export const BULK_DELETE_MAX = 20;
export const BULK_EMAIL_MAX = 100;

/** An account with no linked provider: a guest session the app opened with
 *  `signInAnonymously`, never turned into a real account. */
function isAnonymous(user: admin.auth.UserRecord): boolean {
  return user.providerData.length === 0 && !user.email && !user.phoneNumber;
}

/** The latest sign of life: a token refresh happens every hour the app is
 *  open, so it is a far better measure than the last explicit sign-in. */
function lastActiveMs(user: admin.auth.UserRecord): number {
  const m = user.metadata as admin.auth.UserMetadata & { lastRefreshTime?: string | null };
  return Math.max(
    ...[m.lastRefreshTime, m.lastSignInTime, m.creationTime]
      .map((t) => (t ? Date.parse(t) : NaN))
      .filter((n) => Number.isFinite(n)),
    0
  );
}

function inactiveDays(value: unknown): number {
  const days = Number(value ?? 7);
  if (!Number.isFinite(days) || days < 1) throw new HttpsError("invalid-argument", "days must be at least 1");
  return days;
}

/**
 * Anonymous accounts nobody has used for `days` (default 7). Accounts holding
 * minutes are left out and counted instead — a guest who paid keeps what they
 * paid for.
 */
export const adminFindInactiveAnonymous = onCall({ timeoutSeconds: 300 }, async (req) => {
  assertAdmin(req);
  const days = inactiveDays((req.data as { days?: number })?.days);
  const cutoff = Date.now() - days * DAY_MS;

  const stale: admin.auth.UserRecord[] = [];
  let scanned = 0;
  let pageToken: string | undefined;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    scanned += page.users.length;
    stale.push(...page.users.filter((u) => isAnonymous(u) && lastActiveMs(u) < cutoff));
    pageToken = page.pageToken;
  } while (pageToken);

  const balances = new Map<string, number>();
  for (let i = 0; i < stale.length; i += 300) {
    const refs = stale.slice(i, i + 300).map((u) => firestore.collection("users").doc(u.uid));
    for (const snap of await firestore.getAll(...refs)) {
      balances.set(snap.id, Number(snap.data()?.remainingMinutes) || 0);
    }
  }

  const accounts = stale
    .filter((u) => !(balances.get(u.uid)! > 0))
    .map((u) => ({ uid: u.uid, createdAt: Date.parse(u.metadata.creationTime) || null, lastActiveAt: lastActiveMs(u) || null }))
    .sort((a, b) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0));

  logger.info(`[admin] inactive anonymous: scanned=${scanned} found=${accounts.length} withBalance=${stale.length - accounts.length} days=${days}`);
  return { days, scanned, accounts, skippedWithBalance: stale.length - accounts.length };
});

/**
 * Deletes up to BULK_DELETE_MAX accounts, each the way a single delete does,
 * and reports per account — one failure (a live lesson, say) does not stop
 * the rest.
 *
 * With `requireInactiveAnonymousDays`, each account is checked again right
 * before it goes: a guest who signed up, topped up or came back since the
 * list was built is skipped, never deleted.
 */
export const adminBulkDeleteUsers = onCall({ timeoutSeconds: 540 }, async (req) => {
  assertAdmin(req);
  const { uids, requireInactiveAnonymousDays } = req.data as {
    uids?: unknown;
    requireInactiveAnonymousDays?: number;
  };
  if (!Array.isArray(uids) || uids.length === 0 || !uids.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "uids must be a non-empty list");
  }
  if (uids.length > BULK_DELETE_MAX) {
    throw new HttpsError("invalid-argument", `At most ${BULK_DELETE_MAX} users per call`);
  }
  const days = requireInactiveAnonymousDays == null ? null : inactiveDays(requireInactiveAnonymousDays);

  const results: { uid: string; status: "deleted" | "skipped" | "failed"; reason?: string }[] = [];
  for (const uid of uids as string[]) {
    try {
      if (uid === req.auth?.uid) {
        results.push({ uid, status: "skipped", reason: "your own admin account" });
        continue;
      }
      if (days != null) {
        const user = await admin.auth().getUser(uid).catch(() => null);
        if (!user) { results.push({ uid, status: "skipped", reason: "already gone" }); continue; }
        if (!isAnonymous(user)) { results.push({ uid, status: "skipped", reason: "no longer anonymous" }); continue; }
        if (lastActiveMs(user) >= Date.now() - days * DAY_MS) {
          results.push({ uid, status: "skipped", reason: "active again" });
          continue;
        }
        const balance = Number((await firestore.collection("users").doc(uid).get()).data()?.remainingMinutes) || 0;
        if (balance > 0) { results.push({ uid, status: "skipped", reason: "holds minutes" }); continue; }
      }
      await deleteUserCompletely(uid);
      results.push({ uid, status: "deleted" });
    } catch (err) {
      results.push({ uid, status: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const deleted = results.filter((r) => r.status === "deleted").length;
  logger.info(`[admin] bulk delete: requested=${uids.length} deleted=${deleted} anonymousOnly=${days != null} by=${req.auth?.token?.email}`);
  return { results };
});

// ─── Demo data cleanup ─────────────────────────────────────────────────────────
//
// The console lists what demo users left behind (see ./demoCleanup) as a
// checklist, then sends the ticked records and accounts back in chunks.

/** Every demo account and record the cleanup could delete. Reads only. */
export const adminDemoCleanupPreview = onCall({ timeoutSeconds: 120 }, async (req) => {
  assertAdmin(req);
  const preview = await buildDemoCleanupPreview();
  logger.info(`[admin] demo cleanup preview accounts=${preview.accounts.length} items=${preview.items.length} by=${req.auth?.token?.email}`);
  return preview;
});

/**
 * Deletes the ticked records, then the ticked accounts. Each is checked again
 * first: a record that is live or involves a real user, or an account no
 * longer marked demo, is skipped and reported, never deleted.
 */
export const adminDemoCleanup = onCall({ timeoutSeconds: 540 }, async (req) => {
  assertAdmin(req);
  const { items = [], accounts = [] } = req.data as { items?: unknown; accounts?: unknown };
  if (!Array.isArray(items) || !items.every((i) => isCleanupItemRef(i))) {
    throw new HttpsError("invalid-argument", "items must be a list of {kind, id}");
  }
  if (!Array.isArray(accounts) || !accounts.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "accounts must be a list of uids");
  }
  if (items.length > DEMO_CLEANUP_ITEMS_MAX) throw new HttpsError("invalid-argument", `At most ${DEMO_CLEANUP_ITEMS_MAX} records per call`);
  if (accounts.length > DEMO_CLEANUP_ACCOUNTS_MAX) throw new HttpsError("invalid-argument", `At most ${DEMO_CLEANUP_ACCOUNTS_MAX} accounts per call`);
  if (items.length === 0 && accounts.length === 0) throw new HttpsError("invalid-argument", "Nothing selected");

  const demoUids = await readDemoUserUids();

  const itemResults: (DemoCleanupItemRef & { status: string; reason?: string })[] = [];
  for (const ref of items as DemoCleanupItemRef[]) {
    try {
      itemResults.push({ ...ref, ...(await deleteDemoCleanupItem(ref, demoUids)) });
    } catch (err) {
      itemResults.push({ ...ref, status: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const accountResults: { uid: string; status: string; reason?: string }[] = [];
  for (const uid of [...new Set(accounts as string[])]) {
    try {
      if (uid === req.auth?.uid) accountResults.push({ uid, status: "skipped", reason: "your own admin account" });
      else if (!demoUids.has(uid)) accountResults.push({ uid, status: "skipped", reason: "not a demo user" });
      else {
        await deleteUserCompletely(uid);
        accountResults.push({ uid, status: "deleted" });
      }
    } catch (err) {
      accountResults.push({ uid, status: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  if (accountResults.some((r) => r.status === "deleted")) {
    await recomputeRegisteredTeacherCount().catch((err) => logger.warn(`[admin] teacher recount after demo cleanup failed`, err));
  }

  const count = (rs: { status: string }[], s: string) => rs.filter((r) => r.status === s).length;
  logger.info(
    `[admin] demo cleanup records deleted=${count(itemResults, "deleted")}/${items.length} accounts deleted=${count(accountResults, "deleted")}/${accounts.length} by=${req.auth?.token?.email}`
  );
  return { items: itemResults, accounts: accountResults };
});

// ─── Stale live questions and lessons ────────────────────────────────────────
//
// Records still marked live long after any lesson could be running (see
// ./staleLive). The console lists them and closes the ticked ones as a
// write-off: nobody is charged or paid.

/** Every stale live question and lesson. Reads only. */
export const adminStaleLivePreview = onCall({ timeoutSeconds: 120 }, async (req) => {
  assertAdmin(req);
  const items = await buildStaleLivePreview();
  logger.info(`[admin] stale live preview items=${items.length} by=${req.auth?.token?.email}`);
  return { items, staleAfterHours: STALE_LIVE_AFTER_MS / 3600000 };
});

/** Closes the ticked records, each checked again first. */
export const adminCloseStaleLive = onCall({ timeoutSeconds: 540 }, async (req) => {
  assertAdmin(req);
  const { items } = req.data as { items?: unknown };
  if (!Array.isArray(items) || items.length === 0 || !items.every((i) => isStaleLiveRef(i))) {
    throw new HttpsError("invalid-argument", "items must be a non-empty list of {kind, id}");
  }
  if (items.length > STALE_LIVE_CLOSE_MAX) throw new HttpsError("invalid-argument", `At most ${STALE_LIVE_CLOSE_MAX} records per call`);

  const results: (StaleLiveRef & StaleLiveResult)[] = [];
  for (const ref of items as StaleLiveRef[]) {
    try {
      results.push({ ...ref, ...(await closeStaleLiveItem(ref)) });
    } catch (err) {
      results.push({ ...ref, status: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  logger.info(
    `[admin] stale live closed=${results.filter((r) => r.status === "closed").length}/${items.length} by=${req.auth?.token?.email}`
  );
  return { items: results };
});

function isCleanupItemRef(value: unknown): value is DemoCleanupItemRef {
  const v = value as DemoCleanupItemRef | null;
  return !!v && typeof v === "object" && isCleanupKind(v.kind) && typeof v.id === "string" && v.id.length > 0 && !v.id.includes("/");
}

/**
 * Emails up to BULK_EMAIL_MAX users, one message each — recipients never see
 * one another's addresses. Accounts without an email (anonymous ones) are
 * counted, not failed.
 */
export const adminSendEmail = onCall({ timeoutSeconds: 540 }, async (req) => {
  assertAdmin(req);
  const { uids, subject, text } = req.data as { uids?: unknown; subject?: string; text?: string };
  if (!Array.isArray(uids) || uids.length === 0 || !uids.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "uids must be a non-empty list");
  }
  if (uids.length > BULK_EMAIL_MAX) throw new HttpsError("invalid-argument", `At most ${BULK_EMAIL_MAX} users per call`);
  if (!subject?.trim() || !text?.trim()) throw new HttpsError("invalid-argument", "subject and text required");
  if (!process.env.SMTP_HOST) throw new HttpsError("failed-precondition", "Email is not configured (SMTP_HOST is not set)");

  const { users } = await admin.auth().getUsers((uids as string[]).map((uid) => ({ uid })));
  const emails = [...new Set(users.map((u) => u.email).filter((e): e is string => Boolean(e)))];

  let sent = 0;
  const failed: string[] = [];
  for (const to of emails) {
    try {
      await sendMail({ to, subject: subject.trim(), text: text.trim() });
      sent++;
    } catch (err) {
      logger.warn(`[admin] email to ${to} failed`, err);
      failed.push(to);
    }
  }

  logger.info(`[admin] bulk email "${subject.trim()}": sent=${sent} failed=${failed.length} by=${req.auth?.token?.email}`);
  return {
    sent,
    failed,
    withoutEmail: users.filter((u) => !u.email).length,
    notFound: uids.length - users.length,
  };
});

export const BULK_INBOX_MAX = 100;

/**
 * Leaves one message per user in the list the app's bell opens. The English
 * title and text are required; the Hebrew pair is optional and, when given,
 * is what the app shows while it is in Hebrew. Uids with no account are
 * counted and skipped, so a stale selection cannot create a stray user path.
 */
export const adminSendInboxMessage = onCall({ timeoutSeconds: 120 }, async (req) => {
  assertAdmin(req);
  const { uids, title, text, titleHe, textHe } = req.data as {
    uids?: unknown;
    title?: string;
    text?: string;
    titleHe?: string;
    textHe?: string;
  };
  if (!Array.isArray(uids) || uids.length === 0 || !uids.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "uids must be a non-empty list");
  }
  if (uids.length > BULK_INBOX_MAX) throw new HttpsError("invalid-argument", `At most ${BULK_INBOX_MAX} users per call`);
  if (!title?.trim() || !text?.trim()) throw new HttpsError("invalid-argument", "title and text required");
  const hebrewTitle = titleHe?.trim() ?? "";
  const hebrewText = textHe?.trim() ?? "";
  if (Boolean(hebrewTitle) !== Boolean(hebrewText)) {
    throw new HttpsError("invalid-argument", "Hebrew title and text go together");
  }

  const unique = [...new Set(uids as string[])];
  const { users } = await admin.auth().getUsers(unique.map((uid) => ({ uid })));
  const message = {
    title: title.trim(),
    text: text.trim(),
    ...(hebrewTitle ? { titleHe: hebrewTitle, textHe: hebrewText } : {}),
    kind: "admin",
    createdAt: Timestamp.now(),
    readTimestamp: null,
  };
  const batch = firestore.batch();
  for (const user of users) {
    batch.set(firestore.collection("users").doc(user.uid).collection("incomingMessages").doc(), message);
  }
  await batch.commit();

  logger.info(`[admin] inbox message "${message.title}": sent=${users.length} notFound=${unique.length - users.length} by=${req.auth?.token?.email}`);
  return { sent: users.length, notFound: unique.length - users.length };
});

export const BULK_PUSH_MAX = 100;
export const PUSH_TITLE_MAX_CHARS = 100;
export const PUSH_BODY_MAX_CHARS = 500;
export const PUSH_DATA_MAX_FIELDS = 10;
export const PUSH_DATA_KEY_MAX_CHARS = 64;
/** Well under FCM's 4 KB payload limit, leaving room for the notification. */
export const PUSH_DATA_MAX_BYTES = 2048;

/** Keys FCM rejects or reserves for itself, plus the `type` the app routes on. */
function isReservedPushKey(key: string): boolean {
  const k = key.toLowerCase();
  return ["type", "from", "message_type", "collapse_key", "notification"].includes(k)
    || k.startsWith("google.") || k.startsWith("gcm.");
}

/** The optional custom data, checked: string keys and values only, since FCM
 *  data payloads carry nothing else. */
function pushData(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new HttpsError("invalid-argument", "data must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > PUSH_DATA_MAX_FIELDS) {
    throw new HttpsError("invalid-argument", `At most ${PUSH_DATA_MAX_FIELDS} data fields`);
  }
  const data: Record<string, string> = {};
  for (const [rawKey, v] of entries) {
    const key = rawKey.trim();
    if (!key) throw new HttpsError("invalid-argument", "Data keys must not be empty");
    if (key.length > PUSH_DATA_KEY_MAX_CHARS) {
      throw new HttpsError("invalid-argument", `Data key "${key.slice(0, 20)}…" is over ${PUSH_DATA_KEY_MAX_CHARS} characters`);
    }
    if (isReservedPushKey(key)) throw new HttpsError("invalid-argument", `"${key}" is a reserved data key`);
    if (typeof v !== "string") throw new HttpsError("invalid-argument", `Data value for "${key}" must be text`);
    if (key in data) throw new HttpsError("invalid-argument", `Data key "${key}" appears twice`);
    data[key] = v;
  }
  if (Buffer.byteLength(JSON.stringify(data)) > PUSH_DATA_MAX_BYTES) {
    throw new HttpsError("invalid-argument", `Data is over ${PUSH_DATA_MAX_BYTES} bytes`);
  }
  return data;
}

/** Every push token a user's devices registered: the latest one at
 *  `users/{uid}/fcmToken`, and one per device under `devices/` — a user signed
 *  in on a phone and a tablet has two. */
export async function pushTokensOf(uid: string): Promise<string[]> {
  const [latest, devices] = await Promise.all([
    db.ref(`users/${uid}/fcmToken`).get(),
    db.ref(`users/${uid}/devices`).get(),
  ]);
  const tokens = new Set<string>();
  if (typeof latest.val() === "string" && latest.val()) tokens.add(latest.val());
  const byDevice = (devices.val() ?? {}) as Record<string, { fcmToken?: unknown }>;
  for (const device of Object.values(byDevice)) {
    if (typeof device?.fcmToken === "string" && device.fcmToken) tokens.add(device.fcmToken);
  }
  return [...tokens];
}

/** Whether the user lets admin announcements through (Settings →
 *  Notifications). Absent means yes; see NotificationPreferences. */
async function wantsAnnouncements(uid: string): Promise<boolean> {
  const prefs = (await db.ref(`users/${uid}/notificationPreferences`).get()).val();
  return wantsPush(prefs, "announcements");
}

function pushUids(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((u) => typeof u === "string" && u)) {
    throw new HttpsError("invalid-argument", "uids must be a non-empty list");
  }
  if (value.length > BULK_PUSH_MAX) throw new HttpsError("invalid-argument", `At most ${BULK_PUSH_MAX} users per call`);
  return [...new Set(value as string[])];
}

/**
 * Which of up to BULK_PUSH_MAX users have a device registered for push, so the
 * console can name the rest before sending and offer them email instead. A
 * user with no token never allowed notifications, or never signed in on a
 * device since the app started registering them.
 */
export const adminCheckPushTokens = onCall(async (req) => {
  assertAdmin(req);
  const uids = pushUids((req.data as { uids?: unknown })?.uids);
  const counts = await Promise.all(uids.map(async (uid) => [uid, (await pushTokensOf(uid)).length] as const));
  return {
    registered: counts.filter(([, n]) => n > 0).map(([uid]) => uid),
    unregistered: counts.filter(([, n]) => n === 0).map(([uid]) => uid),
  };
});

/**
 * Sends a push notification to every device of up to BULK_PUSH_MAX users.
 * Users who never granted notifications have no token; they are counted, not
 * failed. Reports per user: reached means at least one device took it.
 */
export const adminSendPush = onCall({ timeoutSeconds: 300 }, async (req) => {
  assertAdmin(req);
  const { uids, title, body, data } = req.data as { uids?: unknown; title?: string; body?: string; data?: unknown };
  const unique = pushUids(uids);
  const t = title?.trim() ?? "";
  const b = body?.trim() ?? "";
  if (!t) throw new HttpsError("invalid-argument", "title required");
  if (t.length > PUSH_TITLE_MAX_CHARS) throw new HttpsError("invalid-argument", `Title is over ${PUSH_TITLE_MAX_CHARS} characters`);
  if (b.length > PUSH_BODY_MAX_CHARS) throw new HttpsError("invalid-argument", `Message is over ${PUSH_BODY_MAX_CHARS} characters`);
  const extra = pushData(data);

  // A user who turned announcements off in Settings is not sent one.
  const optedOutUids = new Set(
    (await Promise.all(unique.map(async (uid) => [uid, await wantsAnnouncements(uid)] as const)))
      .filter(([, wants]) => !wants)
      .map(([uid]) => uid)
  );
  const recipients = unique.filter((uid) => !optedOutUids.has(uid));
  const tokensByUid = new Map(await Promise.all(recipients.map(async (uid) => [uid, await pushTokensOf(uid)] as const)));
  const tokens = [...new Set([...tokensByUid.values()].flat())];
  const { sent, dead, failed } = await sendAdminPush({ tokens, title: t, body: b || undefined, data: extra });

  const undelivered = new Set([...dead, ...failed]);
  let reached = 0;
  let withoutToken = 0;
  let unreachable = 0;
  for (const userTokens of tokensByUid.values()) {
    if (userTokens.length === 0) withoutToken++;
    else if (userTokens.some((tok) => !undelivered.has(tok))) reached++;
    else unreachable++;
  }

  logger.info(
    `[admin] push "${t}": users=${unique.length} reached=${reached} withoutToken=${withoutToken} unreachable=${unreachable} optedOut=${optedOutUids.size} ` +
      `devices=${sent}/${tokens.length} dead=${dead.length} by=${req.auth?.token?.email}`
  );
  return {
    reached,
    withoutToken,
    unreachable,
    optedOut: optedOutUids.size,
    devicesSent: sent,
    devicesFailed: failed.length + dead.length,
  };
});

// ─── Daily summary email ───────────────────────────────────────────────────────

export const adminGetDailyReportSettings = onCall(async (req) => {
  assertAdmin(req);
  return readDailyReportSettings();
});

/** Recipients from a list or a comma/newline-separated string. */
function reportRecipients(value: unknown): string[] {
  const recipients = parseRecipients(value);
  const invalid = recipients.filter((r) => !isPlausibleEmail(r));
  if (invalid.length > 0) throw new HttpsError("invalid-argument", `Not an email address: ${invalid.join(", ")}`);
  if (recipients.length > RECIPIENTS_MAX) {
    throw new HttpsError("invalid-argument", `At most ${RECIPIENTS_MAX} recipients`);
  }
  return recipients;
}

export const adminSetDailyReportSettings = onCall(async (req) => {
  assertAdmin(req);
  const { enabled, recipients } = req.data as { enabled?: unknown; recipients?: unknown };
  if (typeof enabled !== "boolean") throw new HttpsError("invalid-argument", "enabled must be true or false");
  const list = reportRecipients(recipients);
  if (enabled && list.length === 0) throw new HttpsError("invalid-argument", "Add a recipient, or turn the report off");

  await writeDailyReportSettings({ enabled, recipients: list }, req.auth?.token?.email);
  logger.info(`[admin] daily report enabled=${enabled} recipients=${list.length} by=${req.auth?.token?.email}`);
  return readDailyReportSettings();
});

/** Sends the report for the last 24 hours now, to the saved recipients or to
 *  the ones given. Sends even when the schedule is turned off. */
export const adminSendDailyReportNow = onCall({ timeoutSeconds: 300 }, async (req) => {
  assertAdmin(req);
  const given = (req.data as { recipients?: unknown } | null)?.recipients;
  const recipients = given === undefined ? undefined : reportRecipients(given);
  const result = await sendDailyReport(Date.now(), recipients);
  logger.info(`[admin] daily report sent now sent=${result.sent} by=${req.auth?.token?.email}`);
  return result;
});
