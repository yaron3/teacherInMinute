import * as admin from "firebase-admin";
import { logger } from "firebase-functions";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { v4 as uuidv4 } from "uuid";

import { lessonRoomName, mintLiveKitToken } from "./livekit";
import { sendAcceptedPush } from "./fcm";
import {
  QuestionDoc,
  DispatchInviteDoc,
  ConversationType,
  CONVERSATION_TYPES,
  DEFAULT_CONVERSATION_TYPE,
  HOT_PATH,
  QUESTION_STRUGGLES,
  QUESTION_TOPICS,
  QuestionStruggle,
} from "./types";
import { getConnectionFeeCents } from "./pricing";
import { getQuestionMaxLength, getQuestionRateLimits, getSearchTimeoutSeconds } from "./questionLimits";
import { checkQuestionAllowance, recordSessionStart } from "./rateLimit";
import { isOwnQuestionImageUrl } from "./storageUrls";
import { recordQuestionConnected } from "./stats";
import {
  applyQuestionDetails,
  dispatchFirstWave,
  enqueueQuestionWatchdog,
  getUseWaveQuestion,
  QuestionDetails,
  withdrawTeacherFromOtherQuestions,
} from "./dispatch";
import { enqueueAbandonedLessonCheck } from "./lessons";
import { markTeacherBusy, releaseTeacherBusy } from "./busy";
import { ANY_TOPIC, isTeacherBusy, wantsPush } from "./scoring";
import { blockedTeacherUids } from "./moderation";
import { DEMO_USER_FIELD, includesDemoUser } from "./demoUsers";

const db = admin.database();
const firestore = admin.firestore();

// ANY_TOPIC asks every online teacher, whatever they teach.
const VALID_TOPICS: string[] = [...QUESTION_TOPICS, ANY_TOPIC];

type LiveQuestionStatus = "searching" | "accepted" | "in_progress";

async function upsertLiveQuestion(
  questionId: string,
  patch: Record<string, unknown>,
  status: LiveQuestionStatus,
  reason: string
): Promise<void> {
  const payload = {
    ...patch,
    status,
    updatedAt: Date.now(),
  };

  logger.info(
    `[questions] upsertLiveQuestion start qid=${questionId} status=${status} reason=${reason} keys=${Object.keys(payload).sort().join(",")}`
  );
  await db.ref(`questions/${questionId}`).update(payload);
  logger.info(`[questions] upsertLiveQuestion done qid=${questionId} status=${status} reason=${reason}`);
}

async function cleanupRtdb(questionId: string, alreadyInvited: string[]): Promise<void> {
  logger.info(
    `[questions] cleanupRtdb start qid=${questionId} invitesToClear=${alreadyInvited.length}`
  );

  const questionRef = db.ref(`questions/${questionId}`);
  const questionExists = (await questionRef.once("value")).exists();
  logger.info(
    `[questions] cleanupRtdb precheck qid=${questionId} rtdbQuestionExists=${questionExists}`
  );

  await Promise.all([
    questionRef.remove(),
    ...alreadyInvited.map((tid) => db.ref(`teacherInvites/${tid}/${questionId}`).remove()),
  ]);

  logger.info(
    `[questions] cleanupRtdb done qid=${questionId} removedQuestion=${questionExists} removedTeacherInvites=${alreadyInvited.length}`
  );
}

// ─── createQuestion ───────────────────────────────────────────────────────────
// FR-B-010: callable — student initiates the question + dispatch pipeline and
// fans out wave 1 before returning.

export const createQuestion = onCall(HOT_PATH, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const {
    topic,
    text,
    photoUrls = [],
    voiceMemoUrl,
    conversationType: rawConversationType,
  } = req.data as {
    topic: string;
    text: string;
    photoUrls?: string[];
    voiceMemoUrl?: string;
    conversationType?: string;
  };

  const conversationType: ConversationType =
    CONVERSATION_TYPES.includes(rawConversationType as ConversationType)
      ? (rawConversationType as ConversationType)
      : DEFAULT_CONVERSATION_TYPE;

  // Anything that is not a string cannot be a photo URL, and the stored value
  // has to be an array whatever the client sent.
  const photos: string[] = Array.isArray(photoUrls)
    ? photoUrls.filter((url): url is string => typeof url === "string")
    : [];

  const hasText = !!text?.trim();
  const hasPhoto = photos.length > 0;

  if (!topic) {
    throw new HttpsError("invalid-argument", "topic is required");
  }
  if (!hasText && !hasPhoto) {
    throw new HttpsError("invalid-argument", "Provide question text or attach at least one photo");
  }

  if (!VALID_TOPICS.includes(topic)) {
    throw new HttpsError("invalid-argument", `topic must be one of: ${VALID_TOPICS.join(", ")}`);
  }

  if (hasText && text.trim().length < 10 && !hasPhoto) {
    throw new HttpsError("invalid-argument", "Question text must be at least 10 characters");
  }

  // Every photo has to be one this student uploaded into our own bucket. These
  // URLs are handed to invited teachers and fetched by their devices, so an
  // arbitrary link would let a question aim teachers' apps at a server the
  // student controls, or at another user's files.
  if (photos.some((url) => !isOwnQuestionImageUrl(url, uid))) {
    logger.warn(`[questions] createQuestion rejected foreign photo url student=${uid}`);
    throw new HttpsError(
      "invalid-argument",
      "Question photos must be uploaded through the app",
      { reason: "photo_url_rejected" }
    );
  }

  // The limits and the student's balance are independent reads, so they
  // overlap rather than queueing up on the ask path. The limits and the search
  // timeout (and the wave flag) come from one cached Remote Config template, so
  // this is a single fetch, usually cached.
  const [studentSnap, maxQuestionLength, rateLimits, searchTimeoutSeconds, blockedTeachers, useWaves] =
    await Promise.all([
      firestore.collection("users").doc(uid).get(),
      getQuestionMaxLength(),
      getQuestionRateLimits(),
      getSearchTimeoutSeconds(),
      blockedTeacherUids(uid),
      getUseWaveQuestion(),
    ]);

  // Measured after trimming, so the limit counts what is stored rather than
  // whitespace the student cannot see.
  const trimmedText = text?.trim() ?? "";
  if (trimmedText.length > maxQuestionLength) {
    // `details` carries the machine-readable half: the message above is English
    // and written for a log, while the app switches on `reason` to show its own
    // localized sentence, with `limit` filled in from whatever is published
    // rather than a number the client hardcodes.
    throw new HttpsError(
      "invalid-argument",
      `Question text must be at most ${maxQuestionLength} characters`,
      { reason: "question_too_long", limit: maxQuestionLength }
    );
  }

  const studentData = studentSnap.data() ?? {};
  const remainingMinutes: number = (studentData.remainingMinutes as number | undefined) ?? 0;
  if (remainingMinutes < 2) {
    throw new HttpsError("resource-exhausted", "Not enough time left");
  }

  // A read, not a spend: the allowance is spent when a teacher accepts (see
  // acceptInvite below), so a question nobody answers costs the student
  // nothing. What this refuses is a student who has already *started* more
  // lessons than the allowance permits.
  const allowance = await checkQuestionAllowance(
    uid,
    rateLimits.perMinute,
    rateLimits.perHour
  );
  if (!allowance.allowed) {
    logger.info(
      `[questions] createQuestion rate limited student=${uid} scope=${allowance.scope} retryAfter=${allowance.retryAfterSeconds}s`
    );
    // Shares the `resource-exhausted` code with an empty balance, so the app
    // tells them apart by `reason` — see StudentHomeViewModel.askTeacher.
    throw new HttpsError(
      "resource-exhausted",
      `Too many questions — try again in ${allowance.retryAfterSeconds}s`,
      {
        reason: "rate_limited",
        scope: allowance.scope,
        retryAfterSeconds: allowance.retryAfterSeconds,
      }
    );
  }

  // Snapshot the student's name + (privacy-respecting) profile image so invited
  // teachers can see who is asking before they accept.
  const studentName = (studentData.fullName as string | undefined) ?? "";
  const studentProfileImage =
    (studentData.profileImageURL as string | undefined) ??
    (studentData.profilePhotoURL as string | undefined) ??
    (studentData.photoURL as string | undefined) ??
    "";
  // Respect the "Show my profile image" setting — don't share the photo when off.
  const studentImageURL = studentData.showProfileImage === false ? "" : studentProfileImage;

  const qid = uuidv4();
  const roomName = lessonRoomName(qid);

  logger.info(
    `[questions] createQuestion start qid=${qid} student=${uid} topic=${topic} conversationType=${conversationType}`
  );

  // The student's LiveKit token is minted here, alongside the writes and the
  // dispatch below, and handed back with the question id. Minting it only once
  // a teacher accepted put a getQuestionStatus call — on a function that may be
  // cold — between "a teacher accepted" and the student connecting. The search
  // gives up within ten minutes at most (see getSearchTimeoutSeconds) and a
  // lesson is capped at 30, both inside the token's 60. getQuestionStatus stays
  // the fallback, so a failed mint costs
  // that round trip back, never the question. A text question gets one too:
  // either side may switch the lesson to audio or video once it is running.
  const studentMedia: Promise<{ liveKitRoom: string; liveKitToken: string } | null> =
    mintLiveKitToken(roomName, uid).then(
      (minted) => ({ liveKitRoom: roomName, liveKitToken: minted.token }),
      (error) => {
        logger.warn(`[questions] createQuestion student token mint failed qid=${qid}`, error);
        return null;
      }
    );

  const question: QuestionDoc = {
    studentUid: uid,
    studentName,
    studentImageURL,
    topic,
    text: trimmedText,
    photoUrls: photos,
    ...(voiceMemoUrl ? { voiceMemoUrl } : {}),
    conversationType,
    status: "searching",
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
    searchEndsAt: Timestamp.fromMillis(Date.now() + searchTimeoutSeconds * 1000),
    // Born claiming wave 1, because this function dispatches it below rather
    // than waiting for the onCreate trigger. The trigger sees the 1 and stands
    // down; if the dispatch throws we reset it to 0 and hand the question back.
    dispatchWave: 1,
    alreadyInvited: [],
    // Stamped once, so the question keeps the mode it was asked under even if
    // use_wave_question is flipped while it is searching.
    ...(useWaves ? {} : { sendToAll: true }),
    ...(blockedTeachers.length > 0 ? { blockedTeachers } : {}),
    // A demo student's questions go to demo teachers only (see rosterFor in
    // ./dispatch). Stamped once, from the user document already read above.
    ...(studentData[DEMO_USER_FIELD] === true ? { askedByDemoUser: true } : {}),
  };

  const liveQuestion: Record<string, unknown> = {
    questionId: qid,
    studentUid: uid,
    studentName,
    studentImageURL,
    topic,
    text: trimmedText,
    photoUrls: photos,
    ...(voiceMemoUrl ? { voiceMemoUrl } : {}),
    conversationType,
    dispatchWave: 1,
    createdAt: Date.now(),
  };

  await upsertLiveQuestion(qid, liveQuestion, "searching", "createQuestion");
  logger.info(`[questions] createQuestion RTDB-upsert done qid=${qid}`);

  await firestore.collection("questions").doc(qid).set(question);

  logger.info(
    `[questions] createQuestion firestore-set done qid=${qid} status=${question.status} dispatchWave=${question.dispatchWave}`
  );

  // Fan the question out here rather than leaving it to the onCreate trigger.
  // The trigger still exists as a safety net, but going through it cost every
  // question an Eventarc delivery plus a second function's cold start before
  // any teacher was told — several seconds, on the one path where seconds are
  // the product.
  try {
    await dispatchFirstWave(qid, question);
  } catch (error) {
    // Give the wave back so the onCreate trigger can pick it up: it only acts
    // on a question whose dispatchWave is still 0.
    logger.error(`[questions] inline dispatch failed qid=${qid}, releasing to trigger`, error);
    await firestore
      .collection("questions")
      .doc(qid)
      .update({ dispatchWave: 0 })
      .catch((releaseError) => {
        logger.error(`[questions] failed releasing wave qid=${qid}`, releaseError);
      });

    // The trigger may already have fired and stood down before that release
    // landed, which would leave nobody to pick the question up. dispatchFirstWave
    // arms the watchdog itself, but it never got that far, so arm it here: a
    // question that no one recovers must still stop searching rather than hang.
    await enqueueQuestionWatchdog(qid, question).catch((watchdogError) => {
      logger.error(`[questions] failed arming watchdog qid=${qid}`, watchdogError);
    });
  }

  logger.info(`[questions] created qid=${qid} topic=${topic} student=${uid}`);
  const [connectionFeeCents, studentMediaCredentials] = await Promise.all([
    getConnectionFeeCents(),
    studentMedia,
  ]);
  // The app gives up on its side when the question's search ends, so it is
  // told how long that is rather than keeping its own count.
  return {
    questionId: qid,
    connectionFeeCents,
    searchTimeoutSeconds,
    ...(studentMediaCredentials ?? {}),
  };
});

// ─── cancelQuestion ───────────────────────────────────────────────────────────
// FR-B-010: student cancels while still in "searching" state. Free before a
// teacher has accepted. We do not charge for pilot (no Stripe hold).

export const cancelQuestion = onCall(HOT_PATH, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const { questionId } = req.data as { questionId: string };
  if (!questionId) throw new HttpsError("invalid-argument", "questionId required");

  logger.info(`[questions] cancelQuestion requested qid=${questionId} by student=${uid}`);

  const qRef = firestore.collection("questions").doc(questionId);
  let alreadyInvited: string[] = [];
  let sessionTeacherUid: string | undefined;

  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(qRef);
    if (!snap.exists) throw new HttpsError("not-found", "Question not found");

    const data = snap.data() as QuestionDoc;
    logger.info(
      `[questions] cancelQuestion tx-read qid=${questionId} status=${data.status} alreadyInvited=${(data.alreadyInvited ?? []).length}`
    );
    if (data.studentUid !== uid) throw new HttpsError("permission-denied", "Not your question");

    const cancellable: QuestionDoc["status"][] = ["searching", "accepted", "unanswered"];
    if (!cancellable.includes(data.status)) {
      throw new HttpsError("failed-precondition", `Cannot cancel a question with status: ${data.status}`);
    }

    alreadyInvited = data.alreadyInvited ?? [];
    // Cancelling after a teacher accepted ends that teacher's session.
    if (data.status === "accepted") sessionTeacherUid = data.acceptedByTeacher;

    tx.update(qRef, {
      status: "cancelled",
      endedBy: "student",
      endedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  await cleanupRtdb(questionId, alreadyInvited);

  if (sessionTeacherUid) {
    await releaseTeacherBusy(sessionTeacherUid, questionId).catch((error) => {
      logger.error(`[questions] failed releasing teacher=${sessionTeacherUid} qid=${questionId}`, error);
    });
  }

  logger.info(`[questions] cancelled qid=${questionId} by student=${uid}`);
  return { success: true };
});

// ─── updateQuestion ───────────────────────────────────────────────────────────
// The student fills in their question while the search runs: its subject, why
// they are stuck, and how they would like to start. Each is optional, and only
// a question still searching takes them — once a teacher has it, the lesson
// is under way. See applyQuestionDetails in ./dispatch for what the teachers
// holding it are shown, and who stops holding it.

export const updateQuestion = onCall(HOT_PATH, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const { questionId, topic, struggle, conversationType } = req.data as {
    questionId?: string;
    topic?: string;
    struggle?: string;
    conversationType?: string;
  };
  if (!questionId) throw new HttpsError("invalid-argument", "questionId required");

  const details: QuestionDetails = {};
  if (topic !== undefined) {
    if (!VALID_TOPICS.includes(topic)) {
      throw new HttpsError("invalid-argument", `topic must be one of: ${VALID_TOPICS.join(", ")}`);
    }
    details.topic = topic;
  }
  if (struggle !== undefined) {
    if (!QUESTION_STRUGGLES.includes(struggle as QuestionStruggle)) {
      throw new HttpsError("invalid-argument", `struggle must be one of: ${QUESTION_STRUGGLES.join(", ")}`);
    }
    details.struggle = struggle as QuestionStruggle;
  }
  if (conversationType !== undefined) {
    if (!CONVERSATION_TYPES.includes(conversationType as ConversationType)) {
      throw new HttpsError(
        "invalid-argument",
        `conversationType must be one of: ${CONVERSATION_TYPES.join(", ")}`
      );
    }
    details.conversationType = conversationType as ConversationType;
  }
  if (Object.keys(details).length === 0) {
    throw new HttpsError("invalid-argument", "Nothing to update");
  }

  const qRef = firestore.collection("questions").doc(questionId);
  const status = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(qRef);
    if (!snap.exists) throw new HttpsError("not-found", "Question not found");

    const data = snap.data() as QuestionDoc;
    if (data.studentUid !== uid) throw new HttpsError("permission-denied", "Not your question");
    if (data.status !== "searching") return data.status;

    tx.update(qRef, { ...details, updatedAt: FieldValue.serverTimestamp() });
    return data.status;
  });

  if (status !== "searching") {
    logger.info(`[questions] updateQuestion skipped qid=${questionId} status=${status}`);
    return { updated: false, status };
  }

  const { withdrawn, refilled } = await applyQuestionDetails(questionId, details);
  logger.info(
    `[questions] updateQuestion qid=${questionId} keys=${Object.keys(details).join(",")} withdrawn=${withdrawn.length} refilled=${refilled.length}`
  );
  return { updated: true, status };
});

// ─── acceptInvite ─────────────────────────────────────────────────────────────
// FR-B-004: atomic Firestore transaction guarantees exactly one teacher wins.
// Returns Agora token for the teacher; pushes token to student via FCM.

/** `acceptInvite`'s reason for a question this teacher can no longer take —
 *  another teacher took it, or the invite expired or was withdrawn. The app
 *  shows the teacher that the question is gone, which matters most when they
 *  tapped a notification and never saw the card disappear. */
const QUESTION_UNAVAILABLE = "question_unavailable";

export const acceptInvite = onCall(HOT_PATH, async (req) => {
  const teacherUid = req.auth?.uid;
  if (!teacherUid) throw new HttpsError("unauthenticated", "Sign in required");

  const { questionId } = req.data as { questionId: string };
  if (!questionId) throw new HttpsError("invalid-argument", "questionId required");

  logger.info(`[questions] acceptInvite requested qid=${questionId} by teacher=${teacherUid}`);

  const qRef = firestore.collection("questions").doc(questionId);
  const inviteRef = qRef.collection("invites").doc(teacherUid);

  let studentUid = "";
  let questionCreatedAtMillis: number | undefined;

  // One session at a time. Their other invites are withdrawn as they accept,
  // but two cards tapped in quick succession can both get here first.
  const acceptingTeacher = (await db.ref(`teachers/${teacherUid}`).once("value")).val();
  if (
    acceptingTeacher &&
    isTeacherBusy(acceptingTeacher) &&
    acceptingTeacher.busy.questionId !== questionId
  ) {
    logger.info(
      `[questions] acceptInvite refused qid=${questionId} teacher=${teacherUid} busyWith=${acceptingTeacher.busy.questionId}`
    );
    throw new HttpsError("failed-precondition", "Already in a session");
  }

  // Atomic claim — only one teacher can win
  await firestore.runTransaction(async (tx) => {
    const [qSnap, invSnap] = await Promise.all([tx.get(qRef), tx.get(inviteRef)]);

    if (!qSnap.exists) throw new HttpsError("not-found", "Question not found");
    if (!invSnap.exists) throw new HttpsError("not-found", "Invite not found");

    const q = qSnap.data() as QuestionDoc;
    const inv = invSnap.data() as DispatchInviteDoc;

    logger.info(
      `[questions] acceptInvite tx-read qid=${questionId} questionStatus=${q.status} inviteResponse=${inv.response} inviteWave=${inv.wave}`
    );

    // FR-B-004: fail only if someone else already claimed it.
    // "unanswered" means all waves timed out but no one accepted — a teacher with
    // a still-valid invite (INVITE_EXPIRY_SECONDS > WAVE_TIMEOUT_SECONDS * waves)
    // can still legitimately accept it.
    if (q.status === "accepted" || q.status === "in_progress" || q.status === "completed") {
      throw new HttpsError("already-exists", "Question already claimed by another teacher", {
        reason: QUESTION_UNAVAILABLE,
      });
    }
    if (q.status === "cancelled") {
      // The app tells this apart by `reason`: the teacher is shown that the
      // student cancelled, rather than just dropped back on the dashboard.
      throw new HttpsError("failed-precondition", "Question was cancelled by the student", {
        reason: "question_cancelled",
      });
    }
    if (q.status !== "searching" && q.status !== "unanswered") {
      throw new HttpsError("failed-precondition", `Question is not available (status: ${q.status})`, {
        reason: QUESTION_UNAVAILABLE,
      });
    }

    if (inv.response !== "pending") {
      throw new HttpsError("failed-precondition", "Invite is no longer pending", {
        reason: QUESTION_UNAVAILABLE,
      });
    }

    // Invited before the student blocked them is still blocked.
    if ((q.blockedTeachers ?? []).includes(teacherUid)) {
      throw new HttpsError("failed-precondition", "Invite is no longer pending", {
        reason: QUESTION_UNAVAILABLE,
      });
    }

    // A demo student's question is for demo teachers only. Dispatch never
    // invites anyone else (see rosterFor in ./dispatch); this is the backstop
    // at the point a lesson, and its bill, would start.
    if (q.askedByDemoUser && !(await includesDemoUser([teacherUid]))) {
      logger.error(
        `[questions] acceptInvite refused qid=${questionId} teacher=${teacherUid} reason=demo-question-real-teacher`
      );
      throw new HttpsError("failed-precondition", "Invite is no longer pending", {
        reason: QUESTION_UNAVAILABLE,
      });
    }

    // Check invite hasn't expired
    if (inv.expiresAt.toMillis() < Date.now()) {
      throw new HttpsError("deadline-exceeded", "Invite has expired", {
        reason: QUESTION_UNAVAILABLE,
      });
    }

    studentUid = q.studentUid;
    questionCreatedAtMillis = q.createdAt?.toMillis?.();

    tx.update(qRef, {
      status: "accepted",
      acceptedByTeacher: teacherUid,
      acceptedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.update(inviteRef, { response: "accept" });
  });

  // Out of the pool from this moment, before anything slower below, so no wave
  // that fires in the meantime can page a teacher who is already taken. A
  // failure must not undo a claim that has committed; the teacher is then only
  // as reachable as before this existed.
  await markTeacherBusy(teacherUid, questionId).catch((error) => {
    logger.error(`[questions] failed marking teacher=${teacherUid} busy qid=${questionId}`, error);
  });

  await upsertLiveQuestion(
    questionId,
    {
      studentUid,
      teacherUid,
      teacherId: teacherUid,
      acceptedByTeacher: teacherUid,
      acceptedAt: Date.now(),
    },
    "accepted",
    "acceptInvite"
  );

  // Mint LiveKit tokens for both parties
  const channelName = lessonRoomName(questionId);
  const [teacherToken, studentToken] = await Promise.all([
    mintLiveKitToken(channelName, teacherUid),
    mintLiveKitToken(channelName, studentUid),
  ]);

  // Snapshot both participants' name+image so lesson history can render without
  // cross-user reads (Firestore rules block students from reading teacher docs
  // and vice versa). These fields are frozen at accept-time on purpose.
  const [teacherRecord, studentFcmToken, studentPrefs, teacherUserSnap, studentUserSnap] = await Promise.all([
    db.ref(`teachers/${teacherUid}`).once("value").then((s) => s.val()),
    db.ref(`users/${studentUid}/fcmToken`).once("value").then((s) => s.val() as string | null),
    db.ref(`users/${studentUid}/notificationPreferences`).once("value").then((s) => s.val()),
    firestore.collection("users").doc(teacherUid).get(),
    firestore.collection("users").doc(studentUid).get(),
  ]);

  const teacherUser = teacherUserSnap.data() ?? {};
  const studentUser = studentUserSnap.data() ?? {};
  const pickImage = (u: FirebaseFirestore.DocumentData): string =>
    (u.profileImageURL as string | undefined) ??
    (u.profilePhotoURL as string | undefined) ??
    (u.photoURL as string | undefined) ??
    "";
  // Respect the user's "Show my profile image" privacy setting. When the user
  // has turned it off, don't share their photo with the other participant.
  const pickSharedImage = (u: FirebaseFirestore.DocumentData): string =>
    u.showProfileImage === false ? "" : pickImage(u);

  // Not when the student turned lesson notifications off in Settings.
  if (studentFcmToken && wantsPush(studentPrefs, "incomingMessages")) {
    await sendAcceptedPush({
      fcmToken: studentFcmToken,
      teacherName: teacherRecord?.displayName ?? "Your teacher",
      questionId,
      agoraChannel: channelName,
      agoraToken: studentToken.token,
      agoraUid: 0,
    });
  }

  // Store the LiveKit room name + name/image snapshots on the question doc.
  await qRef.update({
    agoraChannel: channelName,
    teacherName: (teacherUser.fullName as string | undefined) ?? "",
    teacherImageURL: pickSharedImage(teacherUser),
    studentName: (studentUser.fullName as string | undefined) ?? "",
    studentImageURL: pickSharedImage(studentUser),
    updatedAt: FieldValue.serverTimestamp(),
  });

  await upsertLiveQuestion(
    questionId,
    {
      agoraChannel: channelName,
      teacherName: (teacherUser.fullName as string | undefined) ?? "",
      teacherImageURL: pickSharedImage(teacherUser),
      studentName: (studentUser.fullName as string | undefined) ?? "",
      studentImageURL: pickSharedImage(studentUser),
    },
    "accepted",
    "acceptInvite-profile-sync"
  );

  // Clear RTDB invite signals for ALL teachers who were invited — question is taken
  const qSnap = await qRef.get();
  const alreadyInvited: string[] = (qSnap.data() as QuestionDoc).alreadyInvited ?? [];
  logger.info(
    `[questions] acceptInvite clearing teacher RTDB invites qid=${questionId} invitedCount=${alreadyInvited.length}`
  );
  await Promise.all(
    alreadyInvited.map((uid) => db.ref(`teacherInvites/${uid}/${questionId}`).remove())
  );

  // This teacher is now busy, so any other question still waiting on them gets
  // their slot handed to someone else. Best-effort: the lesson is already
  // claimed, and those questions still have their other invites and waves.
  await withdrawTeacherFromOtherQuestions(teacherUid, questionId).catch((error) => {
    logger.warn(`[questions] failed withdrawing teacher=${teacherUid} from other questions`, error);
  });

  // Feeds the "avg time to connect" the student home shows. Best-effort: the
  // teacher has already claimed the question, so a stats failure must not fail
  // the accept.
  await recordQuestionConnected(questionId, questionCreatedAtMillis, Date.now(), [studentUid, teacherUid]).catch((error) => {
    logger.warn(`[questions] failed recording connect stat qid=${questionId}`, error);
  });

  // The allowance is spent here rather than at creation: a question becomes a
  // session only now. Stamped with when it was sent, so a question that waited
  // for a teacher does not push the student's next ask further out. Best-effort
  // — the lesson is already claimed, and losing one entry is not worth failing
  // it over.
  await recordSessionStart(studentUid, questionCreatedAtMillis ?? Date.now()).catch((error) => {
    logger.warn(`[questions] failed recording the session allowance qid=${questionId}`, error);
  });

  // The teacher starts waiting the moment they claim the question, so the grace
  // period starts here: if the student never turns up, the lesson is written
  // off rather than left running with nothing to stop it.
  await enqueueAbandonedLessonCheck(questionId).catch((error) => {
    logger.error(`[questions] failed arming abandoned-lesson check qid=${questionId}`, error);
  });

  logger.info(`[questions] accepted qid=${questionId} teacher=${teacherUid}`);

  return {
    liveKitRoom: channelName,
    liveKitToken: teacherToken.token,
    studentUid,
  };
});

// ─── getQuestionStatus ────────────────────────────────────────────────────────
// Polled by the student app every 3s while in "searching" state.
// Returns {status} plus LiveKit credentials if the question was accepted.
// The accepted teacher may call it too, to fetch credentials again when a
// lesson switches to audio or video after it started.

export const getQuestionStatus = onCall(HOT_PATH, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const { questionId } = req.data as { questionId: string };
  if (!questionId) throw new HttpsError("invalid-argument", "questionId required");

  const qSnap = await firestore.collection("questions").doc(questionId).get();
  if (!qSnap.exists) throw new HttpsError("not-found", "Question not found");

  const q = qSnap.data() as QuestionDoc;
  if (q.studentUid !== uid && q.acceptedByTeacher !== uid) {
    throw new HttpsError("permission-denied", "Not your question");
  }

  logger.info(`[questions] getQuestionStatus qid=${questionId} caller=${uid} status=${q.status}`);

  if (q.status === "accepted" || q.status === "in_progress") {
    const roomName = lessonRoomName(questionId);
    const token = await mintLiveKitToken(roomName, uid);
    return { status: q.status, liveKitRoom: roomName, liveKitToken: token.token };
  }

  return { status: q.status };
});

// ─── declineInvite ────────────────────────────────────────────────────────────
// FR-B-010: teacher explicitly declines. Updates invite; accept_rate signal
// is recomputed by a scheduled function (deferred for pilot).

export const declineInvite = onCall(HOT_PATH, async (req) => {
  const teacherUid = req.auth?.uid;
  if (!teacherUid) throw new HttpsError("unauthenticated", "Sign in required");

  const { questionId } = req.data as { questionId: string };
  if (!questionId) throw new HttpsError("invalid-argument", "questionId required");

  logger.info(`[questions] declineInvite requested qid=${questionId} by teacher=${teacherUid}`);

  const inviteRef = firestore
    .collection("questions")
    .doc(questionId)
    .collection("invites")
    .doc(teacherUid);

  const snap = await inviteRef.get();
  if (!snap.exists) throw new HttpsError("not-found", "Invite not found");

  const inv = snap.data() as DispatchInviteDoc;
  if (inv.response !== "pending") {
    throw new HttpsError("failed-precondition", "Invite already responded to");
  }

  await inviteRef.update({ response: "decline" });

  // Remove RTDB signal for this teacher only — others still have their invite
  await db.ref(`teacherInvites/${teacherUid}/${questionId}`).remove();

  logger.info(`[questions] declined qid=${questionId} teacher=${teacherUid}`);
  return { success: true };
});
