/**
 * Wave routing, end to end, against an in-memory Firebase.
 *
 * Ten virtual teachers, all online for algebra and each with a different
 * rating, and virtual students — two for the concurrent-question scenarios, a
 * third who asks while a teacher is in a session. Questions go in through the
 * real createQuestion, waves fire from the task queue on a simulated clock through
 * the real evaluateWave, teachers claim through the real acceptInvite, and the
 * ranking is the real rankTeachers. Only the edges — push, LiveKit, pricing,
 * stats, rate limits — are stubbed.
 */

import {
  clock,
  FakeTimestamp,
  fakeFirestore,
  fakeRtdb,
  fakeTasks,
  resetFakeFirebase,
  ScheduledTask,
} from "./support/fakeFirebase";

jest.mock("firebase-admin", () => {
  const fake = require("./support/fakeFirebase");
  return {
    database: () => fake.fakeRtdb,
    firestore: () => fake.fakeFirestore,
  };
});

jest.mock("firebase-admin/firestore", () => {
  const fake = require("./support/fakeFirebase");
  return { FieldValue: fake.FakeFieldValue, Timestamp: fake.FakeTimestamp };
});

jest.mock("firebase-admin/functions", () => {
  const fake = require("./support/fakeFirebase");
  return { getFunctions: () => fake.fakeTasks };
});

jest.mock("firebase-functions", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("firebase-functions/v2/https", () => ({
  onCall: jest.fn((_options: unknown, handler: unknown) => handler),
  HttpsError: class HttpsError extends Error {
    constructor(public code: string, message: string, public details?: unknown) {
      super(message);
    }
  },
}));

jest.mock("firebase-functions/v2/firestore", () => ({
  onDocumentCreated: jest.fn((_options: unknown, handler: unknown) => handler),
}));

jest.mock("firebase-functions/v2/tasks", () => ({
  onTaskDispatched: jest.fn((_options: unknown, handler: unknown) => handler),
}));

jest.mock("firebase-functions/v2/database", () => ({
  onValueWritten: jest.fn((_path: string, handler: unknown) => handler),
}));

let mockNextQuestionNumber = 0;
jest.mock("uuid", () => ({ v4: () => `question-${++mockNextQuestionNumber}` }));

jest.mock("../livekit", () => ({
  lessonRoomName: (qid: string) => `lesson_${qid}`,
  mintLiveKitToken: jest.fn(async () => ({ token: "livekit-token", expiresAt: new Date(0) })),
}));

jest.mock("../fcm", () => ({
  sendInvitePush: jest.fn(),
  sendNoMatchPush: jest.fn(),
  sendAcceptedPush: jest.fn(),
}));

jest.mock("../pricing", () => ({ getConnectionFeeCents: jest.fn(async () => 50) }));
jest.mock("../stats", () => ({ recordQuestionConnected: jest.fn(async () => undefined) }));
jest.mock("../questionLimits", () => ({
  getQuestionMaxLength: jest.fn(async () => 1024),
  getQuestionRateLimits: jest.fn(async () => ({ perMinute: 10, perHour: 100 })),
  getSearchTimeoutSeconds: jest.fn(async () => 90),
}));
jest.mock("../rateLimit", () => ({
  checkQuestionAllowance: jest.fn(async () => ({ allowed: true })),
  recordSessionStart: jest.fn(async () => undefined),
}));
jest.mock("../remoteConfig", () => ({
  readRcBoolean: jest.fn(async () => undefined),
}));
jest.mock("../lessons", () => ({
  enqueueAbandonedLessonCheck: jest.fn(async () => undefined),
}));

import {
  applyQuestionDetails,
  backfillPendingQuestionsForTeacher,
  evaluateWave,
  onTeacherStatusChange,
  questionWatchdog,
} from "../dispatch";
import { createQuestion, acceptInvite, cancelQuestion } from "../questions";
import { getSearchTimeoutSeconds } from "../questionLimits";
import { readRcBoolean } from "../remoteConfig";
import { WAVE_SIZES, WAVE_TIMEOUT_SECONDS } from "../types";

// ─── The virtual roster ──────────────────────────────────────────────────────

/** Best first. Every one of them is online and teaches algebra, so rating is
 *  the only thing that separates them in the ranking. */
const TEACHERS_BY_RATING: Array<[uid: string, rating: number]> = [
  ["teacher-anna", 4.95],
  ["teacher-ben", 4.9],
  ["teacher-carmen", 4.8],
  ["teacher-dan", 4.7],
  ["teacher-eli", 4.6],
  ["teacher-fay", 4.5],
  ["teacher-gil", 4.4],
  ["teacher-hila", 4.3],
  ["teacher-idan", 4.2],
  ["teacher-jo", 4.1],
];

const RANKED = TEACHERS_BY_RATING.map(([uid]) => uid);
const STUDENTS = ["student-maya", "student-noam", "student-omer"];

/** The order they are written to RTDB in, deliberately not the rating order,
 *  so a pass cannot come from the dispatcher reading keys in insertion order. */
const SIGN_IN_ORDER = [7, 2, 9, 0, 5, 3, 8, 1, 6, 4];

const START_MS = Date.UTC(2026, 8, 23, 9, 0, 0);

function seedRoster(): void {
  for (const index of SIGN_IN_ORDER) {
    const [uid, rating] = TEACHERS_BY_RATING[index];
    fakeRtdb.write(`teachers/${uid}`, {
      status: "online",
      subjects: ["algebra"],
      ratingAvg: rating,
      ratingCount: 20,
      displayName: uid,
      fcmToken: `fcm-${uid}`,
    });
  }

  for (const uid of STUDENTS) {
    fakeFirestore.write(`users/${uid}`, { fullName: uid, remainingMinutes: 60 }, false);
  }
}

// ─── Driving the functions ───────────────────────────────────────────────────

type Callable = (req: { auth?: { uid: string }; data: Record<string, unknown> }) => Promise<
  Record<string, unknown>
>;
type TaskHandler = (req: { data: Record<string, unknown> }) => Promise<void>;

const TASK_HANDLERS: Record<string, TaskHandler> = {
  evaluateWave: evaluateWave as unknown as TaskHandler,
  questionWatchdog: questionWatchdog as unknown as TaskHandler,
};

async function ask(studentUid: string, topic = "algebra"): Promise<string> {
  const result = await (createQuestion as unknown as Callable)({
    auth: { uid: studentUid },
    data: { topic, text: "How do I solve 2x + 3 = 11?", conversationType: "text" },
  });
  return result.questionId as string;
}

function accept(teacherUid: string, questionId: string) {
  return (acceptInvite as unknown as Callable)({ auth: { uid: teacherUid }, data: { questionId } });
}

/** Moves the clock to `seconds` after the start, running every Cloud Task that
 *  falls due on the way, each at the moment it was scheduled for. */
async function advanceTo(seconds: number): Promise<void> {
  const target = START_MS + seconds * 1000;
  let task: ScheduledTask | undefined;
  while ((task = fakeTasks.takeNextDue(target))) {
    clock.nowMs = task.runAtMs;
    await TASK_HANDLERS[task.queue]({ data: task.payload });
  }
  clock.nowMs = target;
}

// ─── Reading what the apps would see ─────────────────────────────────────────

interface InviteView {
  wave: number;
  response: string;
}

function invitesFor(qid: string): Record<string, InviteView> {
  return fakeFirestore.readCollection(`questions/${qid}/invites`) as unknown as Record<
    string,
    InviteView
  >;
}

/** Teachers holding a live invite in `wave` — neither withdrawn nor declined. */
function pendingInWave(qid: string, wave: number): string[] {
  return Object.entries(invitesFor(qid))
    .filter(([, inv]) => inv.wave === wave && inv.response === "pending")
    .map(([uid]) => uid)
    .sort(byRank);
}

/** Teachers who currently have this question on their dashboard. */
function dashboardsShowing(qid: string): string[] {
  return RANKED.filter((uid) => fakeRtdb.read(`teacherInvites/${uid}/${qid}`) !== undefined);
}

function question(qid: string): Record<string, unknown> {
  return fakeFirestore.read(`questions/${qid}`) as Record<string, unknown>;
}

function byRank(a: string, b: string): number {
  return RANKED.indexOf(a) - RANKED.indexOf(b);
}

// ─── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  resetFakeFirebase(START_MS);
  mockNextQuestionNumber = 0;
  jest.spyOn(Date, "now").mockImplementation(() => clock.nowMs);
  seedRoster();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("wave routing with 10 teachers", () => {
  test("the roster is what the scenarios assume", () => {
    expect(WAVE_SIZES).toEqual([3, 5, 10]);
    expect(WAVE_TIMEOUT_SECONDS).toBe(12);
    expect(RANKED).toHaveLength(10);
  });

  test("wave 1 goes to the 3 best-rated teachers, and only them", async () => {
    const qid = await ask("student-maya");

    const top3 = RANKED.slice(0, 3);
    expect(pendingInWave(qid, 1)).toEqual(top3);
    expect(Object.keys(invitesFor(qid)).sort(byRank)).toEqual(top3);
    expect(dashboardsShowing(qid)).toEqual(top3);
    expect(question(qid)).toMatchObject({
      status: "searching",
      dispatchWave: 1,
      alreadyInvited: expect.arrayContaining(top3),
    });
    expect(question(qid).alreadyInvited).toHaveLength(3);

    // The next wave is scheduled 12 seconds out, not run now.
    expect(fakeTasks.history).toContainEqual(
      expect.objectContaining({
        queue: "evaluateWave",
        payload: { questionId: qid, wave: 1 },
        delaySeconds: 12,
      })
    );
  });

  test("nobody new is added before 12 seconds, and the next 5 are added at 12", async () => {
    const qid = await ask("student-maya");
    const top3 = RANKED.slice(0, 3);

    await advanceTo(11.9);
    expect(dashboardsShowing(qid)).toEqual(top3);
    expect(question(qid).dispatchWave).toBe(1);

    await advanceTo(12);
    const next5 = RANKED.slice(3, 8);
    expect(question(qid).dispatchWave).toBe(2);
    expect(pendingInWave(qid, 2)).toEqual(next5);
    // Wave 2 adds to wave 1 rather than replacing it: the first three keep
    // their invites for the full 90 seconds.
    expect(pendingInWave(qid, 1)).toEqual(top3);
    expect(dashboardsShowing(qid)).toEqual(RANKED.slice(0, 8));
  });

  test("wave 3 at 24 seconds reaches the remaining teachers", async () => {
    const qid = await ask("student-maya");

    await advanceTo(23.9);
    expect(question(qid).dispatchWave).toBe(2);
    expect(dashboardsShowing(qid)).toEqual(RANKED.slice(0, 8));

    await advanceTo(24);
    expect(question(qid).dispatchWave).toBe(3);
    expect(pendingInWave(qid, 3)).toEqual(RANKED.slice(8));
    expect(dashboardsShowing(qid)).toEqual(RANKED);
    expect(question(qid).alreadyInvited).toHaveLength(10);
  });

  test("no teacher is invited twice across waves", async () => {
    const qid = await ask("student-maya");
    await advanceTo(24);

    const invited = question(qid).alreadyInvited as string[];
    expect(new Set(invited).size).toBe(invited.length);
    expect(Object.keys(invitesFor(qid))).toHaveLength(10);
  });
});

describe("two students asking at the same time", () => {
  test("both questions go to the same 3 best-rated teachers", async () => {
    const [q1, q2] = await Promise.all([ask("student-maya"), ask("student-noam")]);
    const top3 = RANKED.slice(0, 3);

    expect(q1).not.toBe(q2);
    expect(pendingInWave(q1, 1)).toEqual(top3);
    expect(pendingInWave(q2, 1)).toEqual(top3);
    for (const uid of top3) {
      expect(Object.keys(fakeRtdb.read(`teacherInvites/${uid}`) as object).sort()).toEqual(
        [q1, q2].sort()
      );
    }
  });

  test("when one teacher takes the first question, the second keeps 3 live invites in wave 1", async () => {
    const [q1, q2] = await Promise.all([ask("student-maya"), ask("student-noam")]);
    const [anna, ben, carmen, dan] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    // The first student has their teacher, and the question is off everyone
    // else's dashboard.
    expect(question(q1)).toMatchObject({ status: "accepted", acceptedByTeacher: anna });
    expect(dashboardsShowing(q1)).toEqual([]);

    // The second question is still live …
    expect(question(q2)).toMatchObject({ status: "searching", dispatchWave: 1 });

    // … Anna is busy, so her invite to it is taken back …
    expect(invitesFor(q2)[anna].response).toBe("withdrawn");
    expect(fakeRtdb.read(`teacherInvites/${anna}/${q2}`)).toBeUndefined();

    // … Ben and Carmen still have it, and Dan — the next-best teacher who had
    // not seen it — is brought in, so wave 1 is back to 3.
    expect(pendingInWave(q2, 1)).toEqual([ben, carmen, dan]);
    expect(dashboardsShowing(q2)).toEqual([ben, carmen, dan]);
    expect(invitesFor(q2)[dan]).toMatchObject({ wave: 1, response: "pending" });
    expect(question(q2).alreadyInvited).toEqual(expect.arrayContaining([anna, ben, carmen, dan]));
  });

  test("the second question's next wave, at 12 seconds, skips everyone it has already reached", async () => {
    const [q1, q2] = await Promise.all([ask("student-maya"), ask("student-noam")]);
    const [anna, ben, carmen, dan] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    await advanceTo(12);

    // The accepted question does not fan out any further.
    expect(question(q1).dispatchWave).toBe(1);
    expect(dashboardsShowing(q1)).toEqual([]);

    // The second question moves on to the five after Dan; Anna, busy teaching,
    // is not invited back.
    expect(question(q2).dispatchWave).toBe(2);
    expect(pendingInWave(q2, 1)).toEqual([ben, carmen, dan]);
    expect(pendingInWave(q2, 2)).toEqual(RANKED.slice(4, 9));
    expect(dashboardsShowing(q2)).toEqual(RANKED.slice(1, 9));
    expect(dashboardsShowing(q2)).not.toContain(anna);
  });

  test("a replacement teacher can take the second question", async () => {
    const [q1, q2] = await Promise.all([ask("student-maya"), ask("student-noam")]);
    const [anna, , , dan] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);
    await advanceTo(5);
    await accept(dan, q2);

    expect(question(q2)).toMatchObject({ status: "accepted", acceptedByTeacher: dan });
    expect(dashboardsShowing(q2)).toEqual([]);
  });

  test("the busy teacher cannot also claim the second question", async () => {
    const [q1, q2] = await Promise.all([ask("student-maya"), ask("student-noam")]);
    const [anna] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    await expect(accept(anna, q2)).rejects.toMatchObject({ code: "failed-precondition" });
    expect(question(q2).status).toBe("searching");
  });
});

describe("a student who cancels before a teacher's accept lands", () => {
  test("the accept is refused with a reason the app can tell apart", async () => {
    const qid = await ask("student-maya");
    const [anna] = RANKED;

    await advanceTo(3);
    await (cancelQuestion as unknown as Callable)({
      auth: { uid: "student-maya" },
      data: { questionId: qid },
    });

    // The teacher's app says the student cancelled, rather than dropping them
    // back on the dashboard with nothing on screen to explain it.
    await expect(accept(anna, qid)).rejects.toMatchObject({
      code: "failed-precondition",
      details: { reason: "question_cancelled" },
    });
    expect(question(qid).status).toBe("cancelled");
    expect(fakeRtdb.read(`teachers/${anna}/busy`)).toBeUndefined();
  });
});

describe("wave 1 with teachers whose app is not running", () => {
  /** Silent past the keep-alive timeout, so a question reaches them only by
   *  push; everyone else has just sent a keep-alive. */
  function terminate(...uids: string[]): void {
    for (const uid of RANKED) {
      const silent = uids.includes(uid);
      fakeRtdb.write(`teachers/${uid}/lastSeenAt`, START_MS - (silent ? 10 * 60_000 : 1_000));
    }
  }

  test("goes to the 3 best live teachers, plus the best teacher reached by push", async () => {
    const [anna, ben, carmen, dan, eli] = RANKED;
    terminate(anna, carmen);

    const qid = await ask("student-maya");

    expect(pendingInWave(qid, 1)).toEqual([anna, ben, dan, eli]);
    expect(dashboardsShowing(qid)).not.toContain(carmen);
  });

  test("wave 2 picks up where rank order left off, push teachers included", async () => {
    const [anna, , carmen, , , fay, gil, hila, idan] = RANKED;
    terminate(anna, carmen);

    const qid = await ask("student-maya");
    await advanceTo(12);

    expect(pendingInWave(qid, 2)).toEqual([carmen, fay, gil, hila, idan]);
  });

  test("with fewer than 3 live teachers, push teachers fill the empty places", async () => {
    const [anna, ben, carmen, dan] = RANKED;
    terminate(...RANKED.filter((uid) => uid !== carmen));

    const qid = await ask("student-maya");

    expect(pendingInWave(qid, 1)).toEqual([anna, ben, carmen, dan]);
  });

  // IT-28: a teacher who turned question notifications off is not pushed one,
  // and once their app is gone they are out of reach and out of the wave.
  test("a teacher who turned question notifications off is pushed nothing", async () => {
    const { sendInvitePush } = jest.requireMock("../fcm") as { sendInvitePush: jest.Mock };
    const [anna, ben, carmen, dan] = RANKED;
    terminate(anna);
    fakeRtdb.write(`teachers/${anna}/notificationPreferences`, { incomingMessages: false });
    fakeRtdb.write(`teachers/${ben}/notificationPreferences`, { incomingMessages: false });
    sendInvitePush.mockClear();

    const qid = await ask("student-maya");

    // Anna's app is gone and she will not be pushed: she is skipped.
    expect(pendingInWave(qid, 1)).toEqual([ben, carmen, dan]);
    // Ben's app is running, so he hears of it on his dashboard, without a push.
    const pushed = sendInvitePush.mock.calls.map(([p]) => p.teacherUid);
    expect(pushed.sort(byRank)).toEqual([carmen, dan]);
  });

  test("with every app running, wave 1 is the 3 best teachers as before", async () => {
    terminate();

    const qid = await ask("student-maya");

    expect(pendingInWave(qid, 1)).toEqual(RANKED.slice(0, 3));
  });
});

describe("a teacher whose accept lands after another teacher's", () => {
  test("the accept is refused with a reason the app can tell apart", async () => {
    const qid = await ask("student-maya");
    const [anna, ben] = RANKED;

    await advanceTo(3);
    await accept(anna, qid);

    // Often a teacher who tapped the notification and never saw the card go,
    // so the app has to say the question is gone.
    await expect(accept(ben, qid)).rejects.toMatchObject({
      code: "already-exists",
      details: { reason: "question_unavailable" },
    });
    expect(question(qid)).toMatchObject({ status: "accepted", acceptedByTeacher: anna });
  });
});

describe("a teacher in a session is busy", () => {
  test("accepting marks the teacher busy with that question", async () => {
    const qid = await ask("student-maya");
    const [anna] = RANKED;

    await advanceTo(3);
    await accept(anna, qid);

    expect(fakeRtdb.read(`teachers/${anna}/busy`)).toEqual({
      questionId: qid,
      since: START_MS + 3000,
    });
    // Still online — the app's own status is left alone.
    expect(fakeRtdb.read(`teachers/${anna}/status`)).toBe("online");
  });

  test("a question asked during the session skips the busy teacher in every wave", async () => {
    const q1 = await ask("student-maya");
    const [anna, ben, carmen, dan] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    await advanceTo(4);
    const q2 = await ask("student-omer");
    expect(pendingInWave(q2, 1)).toEqual([ben, carmen, dan]);

    await advanceTo(4 + 12);
    expect(pendingInWave(q2, 2)).toEqual(RANKED.slice(4, 9));

    await advanceTo(4 + 24);
    // Every free teacher has it; the one teaching never did.
    expect(dashboardsShowing(q2)).toEqual(RANKED.slice(1));
    expect(invitesFor(q2)[anna]).toBeUndefined();
  });

  test("the busy teacher cannot accept a second question", async () => {
    const q1 = await ask("student-maya");
    const [anna] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    // Plant an invite as if one had slipped through before the mark landed.
    const q2 = await ask("student-omer");
    fakeFirestore.write(
      `questions/${q2}/invites/${anna}`,
      {
        teacherUid: anna,
        questionId: q2,
        wave: 1,
        response: "pending",
        expiresAt: { toMillis: () => START_MS + 90_000 },
      },
      false
    );

    await expect(accept(anna, q2)).rejects.toMatchObject({ code: "failed-precondition" });
    expect(question(q2).status).toBe("searching");
  });

  test("when the student cancels the accepted question, the teacher is free again", async () => {
    const q1 = await ask("student-maya");
    const [anna] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);
    await (cancelQuestion as unknown as Callable)({
      auth: { uid: "student-maya" },
      data: { questionId: q1 },
    });

    expect(fakeRtdb.read(`teachers/${anna}/busy`)).toBeUndefined();

    const q2 = await ask("student-omer");
    expect(pendingInWave(q2, 1)).toEqual(RANKED.slice(0, 3));
  });

  test("a mark left behind past the longest possible session stops blocking the teacher", async () => {
    const [anna] = RANKED;
    fakeRtdb.write(`teachers/${anna}/busy`, { questionId: "lost", since: START_MS });

    await advanceTo(46 * 60);
    const qid = await ask("student-maya");

    expect(pendingInWave(qid, 1)).toEqual(RANKED.slice(0, 3));
  });
});

describe("how long a question searches", () => {
  test("after the last wave it stays with its teachers until the search ends", async () => {
    const qid = await ask("student-maya");

    // Wave 3's evaluation, which used to declare the question unanswered.
    await advanceTo(36);
    expect(question(qid).status).toBe("searching");
    expect(dashboardsShowing(qid)).toEqual(RANKED);

    await advanceTo(89.9);
    expect(question(qid).status).toBe("searching");

    await advanceTo(90);
    expect(question(qid).status).toBe("unanswered");
    expect(dashboardsShowing(qid)).toEqual([]);
  });

  test("a teacher can still take it after the last wave", async () => {
    const qid = await ask("student-maya");
    await advanceTo(60);

    await accept("teacher-jo", qid);

    expect(question(qid)).toMatchObject({ status: "accepted", acceptedByTeacher: "teacher-jo" });
  });

  test("every invite runs until the search ends, whichever wave it came in", async () => {
    const qid = await ask("student-maya");
    await advanceTo(24);

    for (const uid of RANKED) {
      const invite = fakeFirestore.read(`questions/${qid}/invites/${uid}`) as {
        expiresAt: { toMillis(): number };
      };
      expect(invite.expiresAt.toMillis()).toBe(START_MS + 90_000);
      expect(fakeRtdb.read(`teacherInvites/${uid}/${qid}/expiresAt`)).toBe(START_MS + 90_000);
    }
  });

  test("searches for as long as Remote Config says", async () => {
    (getSearchTimeoutSeconds as jest.Mock).mockResolvedValueOnce(120);
    const qid = await ask("student-maya");

    await advanceTo(119.9);
    expect(question(qid).status).toBe("searching");

    await advanceTo(120);
    expect(question(qid).status).toBe("unanswered");
  });
});

describe("with use_wave_question off", () => {
  beforeEach(() => {
    (readRcBoolean as jest.Mock).mockImplementation(async (key: string) =>
      key === "use_wave_question" ? false : undefined
    );
  });

  afterEach(() => {
    (readRcBoolean as jest.Mock).mockImplementation(async () => undefined);
  });

  test("the question goes to every available teacher at once", async () => {
    const qid = await ask("student-maya");

    expect(pendingInWave(qid, 1)).toEqual(RANKED);
    expect(dashboardsShowing(qid)).toEqual(RANKED);
    expect(question(qid)).toMatchObject({ sendToAll: true, dispatchWave: 1 });
    expect(question(qid).alreadyInvited).toHaveLength(RANKED.length);
  });

  test("no later waves are scheduled", async () => {
    await ask("student-maya");

    expect(fakeTasks.history).not.toContainEqual(
      expect.objectContaining({ queue: "evaluateWave" })
    );
    expect(fakeTasks.history).toContainEqual(
      expect.objectContaining({ queue: "questionWatchdog" })
    );
  });

  test("a teacher who comes online later still gets the question", async () => {
    const qid = await ask("student-maya");

    fakeRtdb.write("teachers/teacher-kim", {
      status: "online",
      subjects: ["algebra"],
      ratingAvg: 4.0,
      ratingCount: 20,
      displayName: "teacher-kim",
      fcmToken: "fcm-teacher-kim",
    });
    await backfillPendingQuestionsForTeacher("teacher-kim");

    expect(fakeRtdb.read(`teacherInvites/teacher-kim/${qid}`)).toBeDefined();
    expect(invitesFor(qid)["teacher-kim"]).toMatchObject({ wave: 1, response: "pending" });
  });

  test("a question asked during a session skips the teacher who is teaching it", async () => {
    const q1 = await ask("student-maya");
    const [anna] = RANKED;

    await advanceTo(3);
    await accept(anna, q1);

    await advanceTo(4);
    const q2 = await ask("student-omer");
    expect(dashboardsShowing(q2)).toEqual(RANKED.slice(1));
    expect(invitesFor(q2)[anna]).toBeUndefined();
  });

  test("a teacher who starts a session loses the other questions sent to them", async () => {
    const q1 = await ask("student-maya");
    const q2 = await ask("student-omer");
    const [anna] = RANKED;
    expect(dashboardsShowing(q2)).toContain(anna);

    await advanceTo(3);
    await accept(anna, q1);

    expect(fakeRtdb.read(`teacherInvites/${anna}/${q2}`)).toBeUndefined();
    expect(invitesFor(q2)[anna]).toMatchObject({ response: "withdrawn" });
  });

  test("a busy teacher is not backfilled into a waiting question", async () => {
    const q1 = await ask("student-maya");
    const [anna] = RANKED;
    await advanceTo(3);
    await accept(anna, q1);

    await advanceTo(4);
    const q2 = await ask("student-omer");
    await backfillPendingQuestionsForTeacher(anna);

    expect(fakeRtdb.read(`teacherInvites/${anna}/${q2}`)).toBeUndefined();
    expect(invitesFor(q2)[anna]).toBeUndefined();
  });
});

// ─── QA test plan rows ───────────────────────────────────────────────────────

type StatusTrigger = (event: {
  params: { uid: string };
  data: { before: { val: () => unknown }; after: { val: () => unknown } };
}) => Promise<void>;

/** What RTDB does when the app writes teachers/{uid}/status. */
async function statusWritten(uid: string, before: string | null, after: string): Promise<void> {
  const record = (fakeRtdb.read(`teachers/${uid}`) ?? {}) as Record<string, unknown>;
  fakeRtdb.write(`teachers/${uid}`, { ...record, status: after });
  await (onTeacherStatusChange as unknown as StatusTrigger)({
    params: { uid },
    data: { before: { val: () => before }, after: { val: () => after } },
  });
}

// IOS-D-20 / AND-D-20
describe("a teacher who comes online while a question is searching", () => {
  function seedOffline(uid: string, subjects = ["algebra"]): void {
    fakeRtdb.write(`teachers/${uid}`, {
      status: "offline",
      subjects,
      ratingAvg: 4.0,
      ratingCount: 20,
      displayName: uid,
      fcmToken: `fcm-${uid}`,
    });
  }

  test("is sent the question at once, in the wave that is open", async () => {
    const qid = await ask("student-maya");
    seedOffline("teacher-kim");

    await statusWritten("teacher-kim", "offline", "online");

    expect(fakeRtdb.read(`teacherInvites/teacher-kim/${qid}`)).toBeDefined();
    expect(invitesFor(qid)["teacher-kim"]).toMatchObject({ wave: 1, response: "pending" });
    expect(question(qid).alreadyInvited).toContain("teacher-kim");
  });

  test("a keep-alive from a teacher already online sends nothing new", async () => {
    seedOffline("teacher-kim");
    await statusWritten("teacher-kim", "offline", "online");
    const qid = await ask("student-maya");

    await statusWritten("teacher-kim", "online", "online");

    expect(invitesFor(qid)["teacher-kim"]).toBeUndefined();
  });

  test("going offline sends nothing", async () => {
    const qid = await ask("student-maya");
    seedOffline("teacher-kim");

    await statusWritten("teacher-kim", "online", "offline");

    expect(invitesFor(qid)["teacher-kim"]).toBeUndefined();
  });

  test("is not sent a question in a subject they do not teach, once three others do", async () => {
    for (const uid of RANKED.slice(0, 3)) {
      fakeRtdb.write(`teachers/${uid}/subjects`, ["algebra", "geometry"]);
    }
    const qid = await ask("student-maya", "geometry");
    seedOffline("teacher-kim", ["algebra"]);

    await statusWritten("teacher-kim", "offline", "online");

    expect(invitesFor(qid)["teacher-kim"]).toBeUndefined();
    expect(fakeRtdb.read(`teacherInvites/teacher-kim/${qid}`)).toBeUndefined();
  });

  test("is not sent a question that has already been taken", async () => {
    const qid = await ask("student-maya");
    await accept(RANKED[0], qid);
    seedOffline("teacher-kim");

    await statusWritten("teacher-kim", "offline", "online");

    expect(invitesFor(qid)["teacher-kim"]).toBeUndefined();
  });
});

// IOS-D-24 / AND-D-24
describe("a question in a subject only some teachers teach", () => {
  test("taught by three or more, it reaches only them, in every wave", async () => {
    const geometry = [RANKED[2], RANKED[5], RANKED[8]];
    for (const uid of geometry) fakeRtdb.write(`teachers/${uid}/subjects`, ["algebra", "geometry"]);

    const qid = await ask("student-maya", "geometry");
    await advanceTo(30);

    expect(Object.keys(invitesFor(qid)).sort(byRank)).toEqual(geometry);
    expect(dashboardsShowing(qid)).toEqual(geometry);
  });

  test("taught by fewer than three, it is not narrowed: its teachers come first, then everyone", async () => {
    // Narrowing to one or two teachers would leave the student waiting on
    // them alone; see subjectNarrows.
    const [only] = [RANKED[6]];
    fakeRtdb.write(`teachers/${only}/subjects`, ["algebra", "geometry"]);

    const qid = await ask("student-maya", "geometry");

    expect(pendingInWave(qid, 1)).toContain(only);
    expect(pendingInWave(qid, 1)).toHaveLength(3);
    await advanceTo(30);
    expect(dashboardsShowing(qid)).toEqual(RANKED);
  });
});

// IOS-G-07 / AND-G-07
describe("Show my profile image turned off", () => {
  test("a student's photo is not on the teachers' cards or the question", async () => {
    fakeFirestore.write(
      "users/student-maya",
      { fullName: "Maya", remainingMinutes: 60, profileImageURL: "https://img/maya.jpg", showProfileImage: false },
      false
    );
    const qid = await ask("student-maya");

    expect(question(qid).studentImageURL).toBe("");
    for (const uid of dashboardsShowing(qid)) {
      expect(fakeRtdb.read(`teacherInvites/${uid}/${qid}`)).toMatchObject({ studentImageURL: "" });
    }
  });

  test("a student who keeps it on is shown with their photo", async () => {
    fakeFirestore.write(
      "users/student-maya",
      { fullName: "Maya", remainingMinutes: 60, profileImageURL: "https://img/maya.jpg" },
      false
    );
    const qid = await ask("student-maya");

    expect(question(qid).studentImageURL).toBe("https://img/maya.jpg");
  });

  test("the teacher's photo is not passed to the student when they accept", async () => {
    const [anna] = RANKED;
    fakeFirestore.write(
      `users/${anna}`,
      { fullName: "Anna", profileImageURL: "https://img/anna.jpg", showProfileImage: false },
      false
    );
    const qid = await ask("student-maya");

    await accept(anna, qid);

    expect(question(qid)).toMatchObject({ teacherName: "Anna", teacherImageURL: "" });
  });

  test("a teacher who keeps it on is passed with their photo", async () => {
    const [anna] = RANKED;
    fakeFirestore.write(`users/${anna}`, { fullName: "Anna", profileImageURL: "https://img/anna.jpg" }, false);
    const qid = await ask("student-maya");

    await accept(anna, qid);

    expect(question(qid).teacherImageURL).toBe("https://img/anna.jpg");
  });
});

// ─── Demo accounts ───────────────────────────────────────────────────────────
// A demo student's question goes to demo teachers only — in every wave, in
// every backfill and refill, and whatever the subject — so a screenshot or
// test session never pages or bills a real teacher. Demo teachers still get
// real students' questions like anyone else. See rosterFor in ../dispatch.

describe("a question from a demo student", () => {
  /** Mid-ranked on purpose: with the real ranking, neither would make wave 1. */
  const DEMO_TEACHERS = [RANKED[4], RANKED[8]];
  const REAL_TEACHERS = RANKED.filter((uid) => !DEMO_TEACHERS.includes(uid));
  const DEMO_STUDENT = "student-maya";

  function markDemo(uid: string): void {
    fakeFirestore.write(`users/${uid}`, { isDemoUser: true }, "set-merge");
  }

  beforeEach(() => {
    DEMO_TEACHERS.forEach(markDemo);
    markDemo(DEMO_STUDENT);
  });

  test("is stamped as a demo student's question; a real student's is not", async () => {
    const demoQid = await ask(DEMO_STUDENT);
    const realQid = await ask("student-noam");

    expect(question(demoQid).askedByDemoUser).toBe(true);
    expect(question(realQid).askedByDemoUser).toBeUndefined();
  });

  test("reaches only demo teachers, in every wave", async () => {
    const qid = await ask(DEMO_STUDENT);

    expect(pendingInWave(qid, 1)).toEqual(DEMO_TEACHERS);
    await advanceTo(30);

    expect(Object.keys(invitesFor(qid)).sort(byRank)).toEqual(DEMO_TEACHERS);
    expect(dashboardsShowing(qid)).toEqual(DEMO_TEACHERS);
    expect((question(qid).alreadyInvited as string[]).sort(byRank)).toEqual(DEMO_TEACHERS);
  });

  test("in a subject too few teachers teach to narrow it, still reaches only demo teachers", async () => {
    // One teacher teaches geometry, so the subject does not narrow the
    // question (subjectNarrows) and a real student's would go to everyone.
    fakeRtdb.write(`teachers/${RANKED[6]}/subjects`, ["algebra", "geometry"]);

    const qid = await ask(DEMO_STUDENT, "geometry");
    await advanceTo(30);

    expect(dashboardsShowing(qid)).toEqual(DEMO_TEACHERS);
  });

  test("with use_wave_question off, still reaches only demo teachers", async () => {
    (readRcBoolean as jest.Mock).mockImplementation(async (key: string) =>
      key === "use_wave_question" ? false : undefined
    );
    try {
      const qid = await ask(DEMO_STUDENT);

      expect(question(qid).sendToAll).toBe(true);
      expect(dashboardsShowing(qid)).toEqual(DEMO_TEACHERS);
    } finally {
      (readRcBoolean as jest.Mock).mockImplementation(async () => undefined);
    }
  });

  test("a real student's question still reaches demo teachers, in the usual order", async () => {
    const qid = await ask("student-noam");

    expect(pendingInWave(qid, 1)).toEqual(RANKED.slice(0, 3));
    await advanceTo(30);
    expect(dashboardsShowing(qid)).toEqual(RANKED);
  });

  test("a demo teacher can take a real student's question", async () => {
    const qid = await ask("student-noam");
    await advanceTo(12);

    await accept(DEMO_TEACHERS[0], qid);

    expect(question(qid)).toMatchObject({ status: "accepted", acceptedByTeacher: DEMO_TEACHERS[0] });
  });

  describe("with no demo teacher online", () => {
    beforeEach(() => {
      for (const uid of DEMO_TEACHERS) fakeRtdb.write(`teachers/${uid}/status`, "offline");
    });

    test("pages no real teacher, and ends unanswered when the search runs out", async () => {
      const qid = await ask(DEMO_STUDENT);

      await advanceTo(30);
      expect(invitesFor(qid)).toEqual({});
      expect(dashboardsShowing(qid)).toEqual([]);
      expect(question(qid).status).toBe("searching");

      await advanceTo(91);
      expect(question(qid).status).toBe("unanswered");
      expect(invitesFor(qid)).toEqual({});
    });

    test("a real teacher coming online is not sent it", async () => {
      const qid = await ask(DEMO_STUDENT);
      fakeRtdb.write(`teachers/teacher-kim`, {
        status: "offline",
        subjects: ["algebra"],
        displayName: "teacher-kim",
      });

      await statusWritten("teacher-kim", "offline", "online");

      expect(invitesFor(qid)).toEqual({});
      expect(fakeRtdb.read(`teacherInvites/teacher-kim/${qid}`)).toBeUndefined();
    });

    test("a demo teacher coming online is sent it", async () => {
      const qid = await ask(DEMO_STUDENT);
      const [demo] = DEMO_TEACHERS;
      fakeRtdb.write(`teachers/${demo}/status`, "online");

      await statusWritten(demo, "offline", "online");

      expect(Object.keys(invitesFor(qid))).toEqual([demo]);
      expect(dashboardsShowing(qid)).toEqual([demo]);
    });
  });

  test("a slot a demo teacher leaves by taking another question is not refilled by a real teacher", async () => {
    markDemo("student-noam");
    const [q1, q2] = await Promise.all([ask(DEMO_STUDENT), ask("student-noam")]);
    expect(dashboardsShowing(q2)).toEqual(DEMO_TEACHERS);

    await accept(DEMO_TEACHERS[0], q1);

    expect(invitesFor(q2)[DEMO_TEACHERS[0]].response).toBe("withdrawn");
    expect(dashboardsShowing(q2)).toEqual([DEMO_TEACHERS[1]]);
    for (const uid of REAL_TEACHERS) expect(invitesFor(q2)[uid]).toBeUndefined();
  });

  test("a new subject real teachers teach does not take it from its demo teacher", async () => {
    // Three real teachers teach geometry, so on the whole roster the subject
    // would narrow the question and drop both demo teachers, who do not.
    for (const uid of REAL_TEACHERS.slice(0, 3)) {
      fakeRtdb.write(`teachers/${uid}/subjects`, ["algebra", "geometry"]);
    }
    const qid = await ask(DEMO_STUDENT);

    fakeFirestore.write(`questions/${qid}`, { topic: "geometry" }, true);
    const { withdrawn, refilled } = await applyQuestionDetails(qid, { topic: "geometry" });

    expect(withdrawn).toEqual([]);
    expect(refilled).toEqual([]);
    expect(dashboardsShowing(qid)).toEqual(DEMO_TEACHERS);
  });

  test("a real teacher holding an invite to it anyway cannot accept it", async () => {
    // Dispatch never writes this invite; acceptInvite is the backstop.
    const qid = await ask(DEMO_STUDENT);
    const [anna] = REAL_TEACHERS;
    fakeFirestore.write(
      `questions/${qid}/invites/${anna}`,
      {
        teacherUid: anna,
        questionId: qid,
        sentAt: FakeTimestamp.fromMillis(clock.nowMs),
        expiresAt: FakeTimestamp.fromMillis(clock.nowMs + 60_000),
        response: "pending",
        wave: 1,
        conversationType: "text",
      },
      false
    );

    await expect(accept(anna, qid)).rejects.toMatchObject({ code: "failed-precondition" });
    expect(question(qid).status).toBe("searching");

    await accept(DEMO_TEACHERS[0], qid);
    expect(question(qid)).toMatchObject({ status: "accepted", acceptedByTeacher: DEMO_TEACHERS[0] });
  });
});
