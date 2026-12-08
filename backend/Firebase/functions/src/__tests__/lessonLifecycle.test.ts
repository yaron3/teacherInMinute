const mockEnqueue = jest.fn();
const mockTaskQueueName = jest.fn();

// ─── Fakes ───────────────────────────────────────────────────────────────────
// A Firestore and an RTDB small enough to read in one sitting. The write path
// resolves the few field sentinels these handlers use, so `arrayUnion` behaves
// like arrayUnion rather than being stored as an object.

type DocData = Record<string, unknown>;
const store = new Map<string, DocData>();
const rtdb = new Map<string, unknown>();

function resolveSentinels(existing: DocData, data: DocData): DocData {
  const next: DocData = { ...existing };
  for (const [key, value] of Object.entries(data)) {
    const sentinel = value as {
      __arrayUnion?: unknown[];
      __serverTimestamp?: boolean;
      __increment?: number;
    };
    if (sentinel && typeof sentinel === "object" && Array.isArray(sentinel.__arrayUnion)) {
      const current = Array.isArray(next[key]) ? (next[key] as unknown[]) : [];
      next[key] = [...new Set([...current, ...sentinel.__arrayUnion])];
      continue;
    }
    if (sentinel && typeof sentinel === "object" && sentinel.__serverTimestamp) {
      next[key] = { __timestamp: "server" };
      continue;
    }
    // An increment adds to a number already there, so a balance a test seeded
    // shows every charge made against it. On a field with no number it is kept
    // as sent, for a test to read the charge itself.
    if (
      sentinel &&
      typeof sentinel === "object" &&
      typeof sentinel.__increment === "number" &&
      typeof next[key] === "number"
    ) {
      next[key] = (next[key] as number) + sentinel.__increment;
      continue;
    }
    next[key] = value;
  }
  return next;
}

function docSnapshot(path: string) {
  const data = store.get(path);
  return {
    exists: data !== undefined,
    id: path.split("/").pop() as string,
    ref: docRef(path),
    data: () => data,
  };
}

function docRef(path: string) {
  return {
    id: path.split("/").pop() as string,
    path,
    get: async () => docSnapshot(path),
    set: async (data: DocData, options?: { merge?: boolean }) => {
      store.set(path, resolveSentinels(options?.merge ? store.get(path) ?? {} : {}, data));
    },
    update: async (data: DocData) => {
      store.set(path, resolveSentinels(store.get(path) ?? {}, data));
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  };
}

type FakeDocRef = ReturnType<typeof docRef>;

function collectionRef(path: string) {
  const query = (predicate: (data: DocData) => boolean, limit?: number) => ({
    where: (field: string, _op: string, value: unknown) =>
      query((data) => predicate(data) && data[field] === value, limit),
    limit: (n: number) => query(predicate, n),
    get: async () => {
      const matches = [...store.entries()]
        .filter(([key]) => key.startsWith(`${path}/`) && key.split("/").length === path.split("/").length + 1)
        .filter(([, data]) => predicate(data))
        .slice(0, limit ?? Infinity)
        .map(([key]) => docSnapshot(key));
      return { empty: matches.length === 0, size: matches.length, docs: matches };
    },
  });

  return {
    doc: (id: string) => docRef(`${path}/${id}`),
    where: (field: string, op: string, value: unknown) => query(() => true).where(field, op, value),
    limit: (n: number) => query(() => true).limit(n),
  };
}

/** Transactions run one at a time, which is the guarantee real ones give. */
let transactionQueue: Promise<unknown> = Promise.resolve();

const fakeFirestore = {
  collection: (name: string) => collectionRef(name),
  runTransaction: <T>(
    body: (tx: {
      get: <S>(target: { get: () => Promise<S> }) => Promise<S>;
      update: (ref: FakeDocRef, data: DocData) => void;
      set: (ref: FakeDocRef, data: DocData, options?: { merge?: boolean }) => void;
    }) => Promise<T>
  ): Promise<T> => {
    const run = transactionQueue.then(() =>
      body({
        get: (target) => target.get(),
        update: (ref, data) => void ref.update(data),
        set: (ref, data, options) => void ref.set(data, options),
      })
    );
    transactionQueue = run.catch(() => undefined);
    return run;
  },
  batch: () => {
    const operations: Array<() => Promise<void>> = [];
    const batch = {
      set: (ref: FakeDocRef, data: DocData, options?: { merge?: boolean }) => {
        operations.push(() => ref.set(data, options));
        return batch;
      },
      update: (ref: FakeDocRef, data: DocData) => {
        operations.push(() => ref.update(data));
        return batch;
      },
      commit: async () => {
        for (const run of operations) await run();
      },
    };
    return batch;
  },
};

const fakeDatabase = {
  ref: (path: string) => ({
    once: async () => ({
      exists: () => rtdb.has(path),
      val: () => rtdb.get(path) ?? null,
    }),
    remove: async () => {
      rtdb.delete(path);
    },
    update: async (data: DocData) => {
      rtdb.set(path, { ...((rtdb.get(path) as DocData) ?? {}), ...data });
    },
  }),
};

jest.mock("firebase-admin", () => ({
  firestore: () => fakeFirestore,
  database: () => fakeDatabase,
}));

jest.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => ({ __serverTimestamp: true }),
    arrayUnion: (...values: unknown[]) => ({ __arrayUnion: values }),
    increment: (n: number) => ({ __increment: n }),
  },
  Timestamp: {
    now: () => ({ __timestamp: "now", toMillis: () => 1_700_000_000_000 }),
    fromDate: (date: Date) => ({ __timestamp: date.getTime(), toMillis: () => date.getTime() }),
    fromMillis: (millis: number) => ({ __timestamp: millis, toMillis: () => millis }),
  },
}));

jest.mock("firebase-admin/functions", () => ({
  getFunctions: () => ({
    taskQueue: (name: string) => {
      mockTaskQueueName(name);
      return { enqueue: (...args: unknown[]) => mockEnqueue(name, ...args) };
    },
  }),
}));

jest.mock("firebase-functions", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("firebase-functions/v2/https", () => ({
  onCall: (handler: unknown) => handler,
  HttpsError: class HttpsError extends Error {
    constructor(public code: string, message: string, public details?: unknown) {
      super(message);
    }
  },
}));

jest.mock("firebase-functions/v2/tasks", () => ({
  onTaskDispatched: (_options: unknown, handler: unknown) => handler,
}));

jest.mock("firebase-functions/v2/database", () => ({
  onValueWritten: (_ref: unknown, handler: unknown) => handler,
}));

jest.mock("uuid", () => ({ v4: () => "lesson-1" }));

jest.mock("../pricing", () => ({
  resolvePricingForStudent: jest.fn().mockResolvedValue({
    currency: "ILS",
    pricePerMinute: 2,
    exchangeRateToUsd: 4,
    teacherShare: 0.75,
  }),
  getConnectionFeeCents: jest.fn().mockResolvedValue(50),
  resolveTeacherRatePerMinute: jest.fn(
    async (teacher?: { teacherRatePerMinuteIls?: number }) => teacher?.teacherRatePerMinuteIls ?? 2
  ),
}));

jest.mock("../dispatch", () => ({
  backfillPendingQuestionsForTeacher: jest.fn().mockResolvedValue(undefined),
}));

const mockReleaseTeacherBusy = jest.fn().mockResolvedValue(undefined);
jest.mock("../busy", () => ({
  releaseTeacherBusy: (...args: unknown[]) => mockReleaseTeacherBusy(...args),
}));

import {
  endAbandonedLesson,
  endLesson,
  endLostLesson,
  enqueueAbandonedLessonCheck,
  extendLessonMinutes,
  forceEndLesson,
  onLessonConnectionLost,
  startLesson,
} from "../lessons";
import { backfillPendingQuestionsForTeacher } from "../dispatch";

type TaskHandler = (req: { data: { questionId: string; unstarted?: boolean } }) => Promise<void>;
type CallableHandler = (request: {
  auth?: { uid: string };
  data: Record<string, unknown>;
}) => Promise<Record<string, unknown>>;

const runAbandonedCheck = endAbandonedLesson as unknown as TaskHandler;
const runHardCap = forceEndLesson as unknown as (req: { data: { lessonId: string } }) => Promise<void>;
const callStartLesson = startLesson as unknown as CallableHandler;
const callEndLesson = endLesson as unknown as CallableHandler;

const QUESTION_PATH = "questions/q-1";

function seedQuestion(overrides: DocData = {}): void {
  store.set(QUESTION_PATH, {
    studentUid: "student-1",
    acceptedByTeacher: "teacher-1",
    topic: "algebra",
    status: "accepted",
    acceptedAt: { toMillis: () => 1_700_000_000_000 },
    ...overrides,
  });
  rtdb.set(QUESTION_PATH, { studentUid: "student-1", teacherUid: "teacher-1", acceptedAt: 1_700_000_000_000 });
}

function question(): DocData {
  return store.get(QUESTION_PATH) ?? {};
}

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  rtdb.clear();
});

describe("endAbandonedLesson", () => {
  test("writes off a lesson the student never joined, charging nobody", async () => {
    seedQuestion({ joinedParticipants: ["teacher-1"] });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(question()).toMatchObject({
      status: "cancelled",
      endedBy: "system",
      endedReason: "student_never_joined",
      billedSeconds: 0,
      cost: 0,
      teacherEarnings: 0,
    });
    // Removing the live node is what ends the teacher's session.
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
  });

  test("writes off a lesson nobody joined at all", async () => {
    seedQuestion();

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(question().status).toBe("cancelled");
  });

  test("leaves a lesson the student did join", async () => {
    seedQuestion({ status: "in_progress", joinedParticipants: ["teacher-1", "student-1"] });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(question().status).toBe("in_progress");
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
  });

  test.each(["completed", "cancelled"])("leaves a question already %s", async (status) => {
    seedQuestion({ status, cost: 12 });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(question()).toMatchObject({ status, cost: 12 });
  });

  test("settles the lesson document the teacher opened", async () => {
    seedQuestion({ status: "in_progress", lessonId: "lesson-1", joinedParticipants: ["teacher-1"] });
    store.set("lessons/lesson-1", { questionId: "q-1", status: "in_progress" });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(store.get("lessons/lesson-1")).toMatchObject({
      status: "completed",
      endedBy: "system",
      cost: 0,
      teacherEarnings: 0,
    });
  });

  test("is armed twice when a teacher accepts: the grace period, then the start deadline", async () => {
    await enqueueAbandonedLessonCheck("q-1");

    expect(mockEnqueue).toHaveBeenCalledWith(
      "endAbandonedLesson",
      { questionId: "q-1" },
      { scheduleDelaySeconds: 120 }
    );
    expect(mockEnqueue).toHaveBeenCalledWith(
      "endAbandonedLesson",
      { questionId: "q-1", unstarted: true },
      { scheduleDelaySeconds: 5 * 60 }
    );
  });

  // Both apps joined, but they never both finished connecting, and neither
  // ended it — killed mid-setup, say. Nothing else would ever end it.
  test("the later check writes off a lesson that never started, charging nobody", async () => {
    seedQuestion({
      joinedParticipants: ["teacher-1", "student-1"],
      readyParticipants: ["teacher-1"],
    });

    await runAbandonedCheck({ data: { questionId: "q-1", unstarted: true } });

    expect(question()).toMatchObject({
      status: "cancelled",
      endedBy: "system",
      endedReason: "never_started",
      billedSeconds: 0,
      cost: 0,
      teacherEarnings: 0,
    });
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("the grace-period check leaves a joined lesson that is still connecting", async () => {
    seedQuestion({ joinedParticipants: ["teacher-1", "student-1"] });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(question().status).toBe("accepted");
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
  });

  test("the later check leaves a lesson that started", async () => {
    seedQuestion({
      status: "in_progress",
      lessonId: "lesson-1",
      joinedParticipants: ["teacher-1", "student-1"],
    });

    await runAbandonedCheck({ data: { questionId: "q-1", unstarted: true } });

    expect(question().status).toBe("in_progress");
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
    expect(mockReleaseTeacherBusy).not.toHaveBeenCalled();
  });
});

describe("startLesson", () => {
  test("records who joined and arms the hard cap", async () => {
    seedQuestion();

    await expect(
      callStartLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({ lessonId: "lesson-1" });

    expect(question()).toMatchObject({
      status: "in_progress",
      joinedParticipants: ["student-1"],
    });
    expect(mockEnqueue).toHaveBeenCalledWith(
      "forceEndLesson",
      { lessonId: "lesson-1" },
      { scheduleDelaySeconds: 30 * 60 }
    );
  });

  // Both apps call this as they connect, so arriving second is ordinary.
  test("is idempotent for the second participant", async () => {
    seedQuestion();

    await callStartLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });
    await expect(
      callStartLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({ lessonId: "lesson-1" });

    expect(question().joinedParticipants).toEqual(["student-1", "teacher-1"]);
  });

  test("refuses anyone who is not on the question", async () => {
    seedQuestion();

    await expect(
      callStartLesson({ auth: { uid: "stranger" }, data: { questionId: "q-1" } })
    ).rejects.toThrow("Not a participant in this lesson");
  });
});

describe("a lesson starts once both apps have finished connecting", () => {
  // What the current apps send: `ready: false` as their chat connects, then
  // `ready: true` once they are fully in the lesson.
  const report = (uid: string, ready: boolean) =>
    callStartLesson({ auth: { uid }, data: { questionId: "q-1", ready } });

  test("joining records the arrival without starting anything", async () => {
    seedQuestion();

    await expect(report("student-1", false)).resolves.toEqual({ lessonId: null, started: false });

    expect(question()).toMatchObject({ status: "accepted", joinedParticipants: ["student-1"] });
    expect(question().lessonId).toBeUndefined();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test("one side ready is not enough", async () => {
    seedQuestion();

    await expect(report("teacher-1", true)).resolves.toEqual({ lessonId: null, started: false });

    expect(question()).toMatchObject({ status: "accepted", readyParticipants: ["teacher-1"] });
    expect(store.has("lessons/lesson-1")).toBe(false);
    // Nothing published, so neither app starts counting.
    expect((rtdb.get(QUESTION_PATH) as DocData).startedAt).toBeUndefined();
  });

  test("the second side ready starts it", async () => {
    seedQuestion();
    await report("student-1", false);
    await report("teacher-1", true);

    await expect(report("student-1", true)).resolves.toEqual({
      lessonId: "lesson-1",
      started: true,
    });

    expect(question()).toMatchObject({
      status: "in_progress",
      lessonId: "lesson-1",
      joinedParticipants: ["student-1", "teacher-1"],
      readyParticipants: ["teacher-1", "student-1"],
    });
    expect(store.get("lessons/lesson-1")).toMatchObject({ status: "in_progress" });
    // Both apps count the session from here.
    expect((rtdb.get(QUESTION_PATH) as DocData).startedAt).toEqual(expect.any(Number));
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockEnqueue).toHaveBeenCalledWith(
      "forceEndLesson",
      { lessonId: "lesson-1" },
      { scheduleDelaySeconds: 30 * 60 }
    );
  });

  test("a report after the start changes nothing", async () => {
    seedQuestion();
    await report("teacher-1", true);
    await report("student-1", true);

    await expect(report("teacher-1", true)).resolves.toEqual({
      lessonId: "lesson-1",
      started: true,
    });
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  test("ending it before it started is free, and leaves no history", async () => {
    seedQuestion();
    store.set("users/student-1", { remainingMinutes: 20 });
    await report("student-1", true);

    await expect(
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).resolves.toMatchObject({ success: true, endedBy: "teacher", cancelledBeforeStart: true });

    expect(question()).toMatchObject({
      status: "cancelled",
      endedBy: "teacher",
      endedReason: "cancelled_while_connecting",
      billedSeconds: 0,
      cost: 0,
      teacherEarnings: 0,
    });
    // Nothing charged or paid, and the lesson is in neither history.
    expect(store.get("users/student-1")).toEqual({ remainingMinutes: 20 });
    expect(store.get("users/teacher-1")).toBeUndefined();
    // Removing the live node ends the other side's session, and the teacher
    // is free for the next question.
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
    expect(backfillPendingQuestionsForTeacher).toHaveBeenCalledWith("teacher-1");
  });

  test("the other side ending it afterwards is told it is already over", async () => {
    seedQuestion();
    await callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });

    await expect(
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).resolves.toMatchObject({ success: true, alreadyEnded: true });
    expect(question()).toMatchObject({ status: "cancelled", endedBy: "student" });
  });

  test("a ready report arriving after the cancel does not start it", async () => {
    seedQuestion();
    await report("teacher-1", true);
    await callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

    await expect(report("student-1", true)).resolves.toEqual({ lessonId: null, started: false });
    expect(question().status).toBe("cancelled");
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test("nobody else can end it", async () => {
    seedQuestion();

    await expect(
      callEndLesson({ auth: { uid: "stranger" }, data: { questionId: "q-1" } })
    ).rejects.toThrow("Not a participant in this lesson");
    expect(question().status).toBe("accepted");
  });
});

describe("the student's minute allowance", () => {
  /** Timestamp.now() is pinned in the fakes, so the billing clock is fixed. */
  const NOW_MS = 1_700_000_000_000;

  test("startLesson publishes what the student can afford", async () => {
    seedQuestion();
    store.set("users/student-1", { remainingMinutes: 20 });

    await callStartLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });

    const saved = question();
    expect(saved.minutesAvailable).toBe(20);
    expect(saved.heldSeconds).toBe(0);
    const deadline = (saved.minutesDeadlineAt as { __timestamp: number }).__timestamp;
    expect(deadline - Date.now()).toBeGreaterThan(19 * 60_000);
    expect(deadline - Date.now()).toBeLessThanOrEqual(20 * 60_000);

    // The apps count down against the live node.
    expect(rtdb.get(QUESTION_PATH)).toMatchObject({ minutesAvailable: 20 });
  });

  test("a student with nothing left starts already held", async () => {
    seedQuestion();
    store.set("users/student-1", { remainingMinutes: 0 });

    await callStartLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });

    const deadline = (question().minutesDeadlineAt as { __timestamp: number }).__timestamp;
    expect(question().minutesAvailable).toBe(0);
    expect(deadline).toBeLessThanOrEqual(Date.now());
  });

  // The clock is pinned rather than allowed a tolerance: held seconds are
  // computed from two separate reads of the clock, so a loaded machine turns an
  // exact expectation into a flake and a loose one into a test that proves
  // little.
  test("buying more lifts the hold and banks the wait", async () => {
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      seedQuestion({
        status: "in_progress",
        minutesAvailable: 10,
        heldSeconds: 0,
        minutesDeadlineAt: { toMillis: () => NOW_MS - 120_000 },
      });

      await expect(extendLessonMinutes("student-1", 10)).resolves.toBe(true);

      const saved = question();
      expect(saved.minutesAvailable).toBe(20);
      // The two minutes spent deciding to buy are not billed...
      expect(saved.heldSeconds).toBe(120);
      // ...and the ten just bought start from now, not from the old deadline,
      // so they are not eaten by the time spent buying them.
      expect((saved.minutesDeadlineAt as { __timestamp: number }).__timestamp).toBe(
        NOW_MS + 10 * 60_000
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  test.each([
    ["a student with no lesson running", "student-2", 10],
    ["a nonsense number of minutes", "student-1", 0],
  ])("does nothing for %s", async (_label, uid, minutes) => {
    seedQuestion({ status: "in_progress", minutesAvailable: 10 });

    await expect(extendLessonMinutes(uid as string, minutes as number)).resolves.toBe(false);
    expect(question().minutesAvailable).toBe(10);
  });

  test("held time is not billed", async () => {
    // Ten minutes on the clock, the last two of them held for want of minutes.
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.set(QUESTION_PATH, {
      studentUid: "student-1",
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 660_000,
      startedAt: NOW_MS - 600_000,
      minutesDeadlineAt: NOW_MS - 120_000,
    });

    await callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

    const saved = question();
    expect(saved.heldSeconds).toBe(120);
    // 8 billable minutes at 2 a minute, not the 10 on the wall clock.
    expect(saved.durationSeconds).toBe(480);
    expect(saved.cost).toBe(16);
    // The teacher's default 2 a minute, whatever the student pays.
    expect(saved.teacherRatePerMinute).toBe(2);
    expect(saved.teacherEarnings).toBe(16);
    expect(store.get("users/student-1")).toMatchObject({
      remainingMinutes: { __increment: -8 },
    });
  });

  it("pays a teacher's own rate instead of the default", async () => {
    store.set("users/teacher-1", { teacherRatePerMinuteIls: 3 });
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.set(QUESTION_PATH, {
      studentUid: "student-1",
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 660_000,
      startedAt: NOW_MS - 600_000,
    });

    await callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

    expect(question().teacherRatePerMinute).toBe(3);
    // 10 minutes at 3, though the student paid 2 a minute.
    expect(question().cost).toBe(20);
    expect(question().teacherEarnings).toBe(30);
  });
});

describe("a simulated question", () => {
  const NOW_MS = 1_700_000_000_000;

  function seedTenMinutes(studentUid: string): void {
    seedQuestion({ status: "in_progress", lessonId: "lesson-1", isDemo: true, studentUid });
    rtdb.set(QUESTION_PATH, {
      studentUid,
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 660_000,
      startedAt: NOW_MS - 600_000,
    });
  }

  it("pays the teacher nothing", async () => {
    seedTenMinutes("demo-student");

    await callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

    expect(question().teacherEarnings).toBe(0);
  });

  it("still pays for a real student's question that claims to be a demo", async () => {
    seedTenMinutes("student-1");

    await callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

    expect(question().teacherEarnings).toBe(20);
  });
});

describe("endLesson when the other side got there first", () => {
  test("reports success rather than an error", async () => {
    seedQuestion({ status: "completed" });
    rtdb.delete(QUESTION_PATH);

    await expect(
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).resolves.toMatchObject({ success: true, alreadyEnded: true });
  });

  test("still fails when the lesson is not over", async () => {
    // Started: one that never did is written off rather than settled, which
    // does not need the live node (see "a lesson starts once both apps...").
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.delete(QUESTION_PATH);

    await expect(
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).rejects.toThrow();
  });
});

// Every caller settles a lesson whenever its live node still exists, and the
// node is removed only after the billing commits. A call that dies in between
// leaves it for the other app, a retry or the hard cap to find.
describe("a lesson is billed once, however many calls end it", () => {
  /** Timestamp.now() is pinned in the fakes, so the billing clock is fixed. */
  const NOW_MS = 1_700_000_000_000;

  /** Eight minutes in: 16 at 2 a minute, of which the teacher earns 12. */
  function seedRunningLesson(): void {
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.set(QUESTION_PATH, {
      studentUid: "student-1",
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 540_000,
      startedAt: NOW_MS - 480_000,
    });
    store.set("lessons/lesson-1", { questionId: "q-1", status: "in_progress" });
    store.set("users/student-1", { remainingMinutes: 20 });
    store.set("users/teacher-1", { totalEarnings: 0 });
  }

  /** The same lesson once the teacher's call billed it and died before it
   *  removed the live node. */
  function seedSettledLessonWithLiveNode(): void {
    seedRunningLesson();
    store.set(QUESTION_PATH, {
      ...question(),
      status: "completed",
      endedBy: "teacher",
      cost: 16,
      teacherEarnings: 12,
    });
    store.set("lessons/lesson-1", {
      questionId: "q-1",
      status: "completed",
      endedBy: "teacher",
      cost: 16,
    });
    store.set("users/student-1", { remainingMinutes: 12 });
    store.set("users/teacher-1", { totalEarnings: 12 });
  }

  test("endLesson charges nothing more, and clears what the dead call left", async () => {
    seedSettledLessonWithLiveNode();

    await expect(
      callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({ success: true, questionId: "q-1", alreadyEnded: true });

    expect(store.get("users/student-1")).toEqual({ remainingMinutes: 12 });
    expect(store.get("users/teacher-1")).toEqual({ totalEarnings: 12 });
    expect(question()).toMatchObject({ status: "completed", endedBy: "teacher", cost: 16 });
    // Removing the node is what ends both apps' sessions, and the teacher is
    // free for the next question.
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("the hard cap charges nothing more", async () => {
    seedSettledLessonWithLiveNode();

    await runHardCap({ data: { lessonId: "lesson-1" } });

    expect(store.get("users/student-1")).toEqual({ remainingMinutes: 12 });
    expect(store.get("users/teacher-1")).toEqual({ totalEarnings: 12 });
    // Still the teacher's ending, not the cap's.
    expect(question()).toMatchObject({ status: "completed", endedBy: "teacher" });
    expect(store.get("lessons/lesson-1")).toMatchObject({ status: "completed", endedBy: "teacher" });
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("a lesson written off is not billed when its node survived the write-off", async () => {
    // endAbandonedLesson cancelled it, then died before removing the node.
    seedRunningLesson();
    store.set(QUESTION_PATH, { ...question(), status: "cancelled", endedBy: "system", cost: 0 });

    await expect(
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({ success: true, questionId: "q-1", alreadyEnded: true });

    expect(store.get("users/student-1")).toEqual({ remainingMinutes: 20 });
    expect(store.get("users/teacher-1")).toEqual({ totalEarnings: 0 });
    expect(question()).toMatchObject({ status: "cancelled", endedBy: "system", cost: 0 });
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
  });

  test("the other app ending a lesson whose settle died does not bill it again", async () => {
    seedRunningLesson();

    // The teacher ends it. The call bills the lesson, then dies before the
    // live node is removed.
    const workingRef = fakeDatabase.ref;
    const removalFails = jest.spyOn(fakeDatabase, "ref").mockImplementation((path: string) => ({
      ...workingRef(path),
      remove: async () => {
        throw new Error("deadline exceeded");
      },
    }));
    try {
      await expect(
        callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } })
      ).rejects.toThrow();
    } finally {
      removalFails.mockRestore();
    }
    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 12 });
    expect(rtdb.has(QUESTION_PATH)).toBe(true);

    // Told the time the dead call settled, so both apps show the same total.
    await expect(
      callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({
      success: true,
      questionId: "q-1",
      alreadyEnded: true,
      lessonSeconds: 480,
      durationSeconds: 480,
    });

    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 12 });
    expect(store.get("users/teacher-1")).toMatchObject({ totalEarnings: 16 });
    expect(question()).toMatchObject({ status: "completed", endedBy: "teacher" });
    // Completed along with the billing: the calls that clear up after a dead
    // one leave the lesson document alone.
    expect(store.get("lessons/lesson-1")).toMatchObject({ status: "completed", endedBy: "teacher" });
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("both apps ending it at the same moment bill it once", async () => {
    seedRunningLesson();

    const results = await Promise.all([
      callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } }),
      callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } }),
    ]);

    expect(results.filter((result) => result.alreadyEnded)).toHaveLength(1);
    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 12 });
    expect(store.get("users/teacher-1")).toMatchObject({ totalEarnings: 16 });
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
  });
});

describe("every way a session ends frees the teacher", () => {
  test("endLesson, before the teacher is offered the next question", async () => {
    seedQuestion({ status: "in_progress", startedAt: { toMillis: () => 1_700_000_060_000 } });
    const order: string[] = [];
    mockReleaseTeacherBusy.mockImplementationOnce(async () => void order.push("release"));
    (backfillPendingQuestionsForTeacher as jest.Mock).mockImplementationOnce(
      async () => void order.push("backfill")
    );

    await callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });

    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
    expect(order).toEqual(["release", "backfill"]);
  });

  test("endAbandonedLesson, when the student never turned up", async () => {
    seedQuestion();

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("but not endAbandonedLesson on a lesson the student did join", async () => {
    seedQuestion({ joinedParticipants: ["student-1", "teacher-1"] });

    await runAbandonedCheck({ data: { questionId: "q-1" } });

    expect(mockReleaseTeacherBusy).not.toHaveBeenCalled();
  });

  test("forceEndLesson, at the hard cap", async () => {
    seedQuestion({
      status: "in_progress",
      lessonId: "lesson-1",
      startedAt: { toMillis: () => 1_700_000_060_000 },
    });
    store.set("lessons/lesson-1", { questionId: "q-1", status: "in_progress" });

    await (forceEndLesson as unknown as (req: { data: { lessonId: string } }) => Promise<void>)({
      data: { lessonId: "lesson-1" },
    });

    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });
});

// A lesson ends with the first side to go: the moment it left, or lost its
// connection and did not come back. One algorithm, run once when the lesson is
// settled, gives the time the student pays for, the time the teacher is paid
// for, and the time both apps show.
describe("a lesson ends with the first side to go", () => {
  /** Timestamp.now() is pinned in the fakes, so the billing clock is fixed. */
  const NOW_MS = 1_700_000_000_000;
  const PRESENCE_PATH = "lessonPresence/q-1";

  /** Ten minutes in, counted from startedAt as both apps count it. */
  function seedTenMinuteLesson(live: DocData = {}): void {
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.set(QUESTION_PATH, {
      studentUid: "student-1",
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 660_000,
      startedAt: NOW_MS - 600_000,
      ...live,
    });
    store.set("lessons/lesson-1", { questionId: "q-1", status: "in_progress" });
    store.set("users/student-1", { remainingMinutes: 20 });
    store.set("users/teacher-1", { totalEarnings: 0 });
  }

  const endedAtMs = () => (question().endedAt as { __timestamp: number }).__timestamp;
  const endAsTeacher = () =>
    callEndLesson({ auth: { uid: "teacher-1" }, data: { questionId: "q-1" } });

  test("when the first side left, however much later it is settled", async () => {
    seedTenMinuteLesson();
    // The student left six minutes in. The teacher's app ends it only now.
    rtdb.set(PRESENCE_PATH, {
      student: { leftAt: NOW_MS - 240_000, connections: { c1: true } },
      teacher: { connections: { c1: true } },
    });

    await expect(endAsTeacher()).resolves.toEqual({
      success: true,
      questionId: "q-1",
      endedBy: "student",
      lessonSeconds: 360,
      durationSeconds: 360,
    });

    expect(question()).toMatchObject({
      endedBy: "student",
      lessonSeconds: 360,
      durationSeconds: 360,
      cost: 12,
      teacherEarnings: 12,
    });
    expect(question().endedReason).toBeUndefined();
    expect(endedAtMs()).toBe(NOW_MS - 240_000);
    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 14 });
    expect(store.get("users/teacher-1")).toMatchObject({ totalEarnings: 12 });
    // Cleared with the question node.
    expect(rtdb.has(PRESENCE_PATH)).toBe(false);
  });

  test("when a side's connection dropped, if it never came back", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: NOW_MS - 300_000 },
      teacher: { connections: { c1: true } },
    });

    await endAsTeacher();

    expect(question()).toMatchObject({
      endedBy: "student",
      endedReason: "connection_lost",
      lessonSeconds: 300,
      durationSeconds: 300,
      cost: 10,
    });
    expect(endedAtMs()).toBe(NOW_MS - 300_000);
  });

  test("not when the side that dropped came back", async () => {
    seedTenMinuteLesson();
    // Its old connection's handler can fire after it has already reconnected.
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: NOW_MS - 300_000, connections: { c2: true } },
      teacher: { connections: { c1: true } },
    });

    await endAsTeacher();

    expect(question()).toMatchObject({ endedBy: "teacher", lessonSeconds: 600, durationSeconds: 600 });
    expect(question().endedReason).toBeUndefined();
    expect(endedAtMs()).toBe(NOW_MS);
  });

  test("whichever side went first", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: NOW_MS - 400_000 },
      teacher: { leftAt: NOW_MS - 200_000 },
    });

    await endAsTeacher();

    // 3 minutes 20 seconds in, billed as 3 minutes.
    expect(question()).toMatchObject({
      endedBy: "student",
      endedReason: "connection_lost",
      lessonSeconds: 200,
      durationSeconds: 180,
      cost: 6,
    });
  });

  test("counted from the start both apps count from, not a phone's acceptedAt", async () => {
    // The teacher's app stamps acceptedAt with its own clock, which can run ahead.
    seedTenMinuteLesson({ acceptedAt: NOW_MS - 60_000 });

    await endAsTeacher();

    expect(question()).toMatchObject({ lessonSeconds: 600, durationSeconds: 600 });
  });

  test("counted from the start the backend recorded, not one an app rewrote", async () => {
    seedTenMinuteLesson({ startedAt: NOW_MS - 60_000 });
    store.set(QUESTION_PATH, { ...question(), startedAt: { toMillis: () => NOW_MS - 600_000 } });

    await endAsTeacher();

    expect(question()).toMatchObject({ lessonSeconds: 600, durationSeconds: 600 });
  });

  test("with a hold still open when the first side left, only the time before it", async () => {
    // Minutes ran out five minutes in; the student left three minutes later.
    seedTenMinuteLesson({ minutesDeadlineAt: NOW_MS - 300_000 });
    rtdb.set(PRESENCE_PATH, { student: { leftAt: NOW_MS - 120_000 } });

    await endAsTeacher();

    expect(question()).toMatchObject({ lessonSeconds: 300, heldSeconds: 180, durationSeconds: 300 });
  });

  // From the two sides connecting to the first of them leaving, to the
  // second, and charged by the bands in billedMinutes: under half a minute
  // free, 0:30–1:30 one minute.
  test.each([
    [29, 0, 0],
    [30, 1, 2],
    [90, 1, 2],
    [91, 2, 4],
  ])("a %i-second lesson is charged %i minute(s)", async (seconds, minutes, cost) => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, { student: { leftAt: NOW_MS - 600_000 + seconds * 1000 } });

    await endAsTeacher();

    expect(question()).toMatchObject({
      lessonSeconds: seconds,
      durationSeconds: minutes * 60,
      cost,
    });
    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 20 - minutes });
  });

  test("both apps are told the same total", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, { student: { leftAt: NOW_MS - 240_000 } });

    const settled = await endAsTeacher();
    // The student's app, calling in turn, finds the lesson already over.
    const told = await callEndLesson({ auth: { uid: "student-1" }, data: { questionId: "q-1" } });

    expect(told).toMatchObject({
      alreadyEnded: true,
      lessonSeconds: settled.lessonSeconds,
      durationSeconds: settled.durationSeconds,
    });
  });

  test("an outsider asking after a lesson is told nothing of it", async () => {
    seedQuestion({ status: "completed", lessonSeconds: 300, durationSeconds: 300 });
    rtdb.delete(QUESTION_PATH);

    await expect(
      callEndLesson({ auth: { uid: "stranger" }, data: { questionId: "q-1" } })
    ).resolves.toEqual({ success: true, questionId: "q-1", alreadyEnded: true });
  });

  test("the hard cap ends it at the first side's departure too", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: NOW_MS - 300_000 },
      teacher: { connections: { c1: true } },
    });

    await runHardCap({ data: { lessonId: "lesson-1" } });

    expect(question()).toMatchObject({
      endedBy: "student",
      endedReason: "connection_lost",
      lessonSeconds: 300,
    });
    // Not rewritten as ended by the cap.
    expect(store.get("lessons/lesson-1")).toMatchObject({
      status: "completed",
      endedBy: "student",
      lessonSeconds: 300,
    });
  });
});

// A side whose connection drops has LESSON_RECONNECT_GRACE_SECONDS to come
// back. The backend ends the lesson once it has not — as of the moment it
// dropped — even when neither app is left running to do it.
describe("a side cut off for the whole grace period", () => {
  const NOW_MS = 1_700_000_000_000;
  const PRESENCE_PATH = "lessonPresence/q-1";
  const LOST_AT = NOW_MS - 300_000;

  type LostEvent = { params: Record<string, string>; data: { after: { val: () => unknown } } };
  const connectionLost = onLessonConnectionLost as unknown as (event: LostEvent) => Promise<void>;
  const runLostCheck = endLostLesson as unknown as (req: {
    data: { questionId: string; role: string; lostAt: number };
  }) => Promise<void>;
  const lostEvent = (value: unknown): LostEvent => ({
    params: { questionId: "q-1", role: "student" },
    data: { after: { val: () => value } },
  });
  const checkStudent = () =>
    runLostCheck({ data: { questionId: "q-1", role: "student", lostAt: LOST_AT } });

  function seedTenMinuteLesson(): void {
    seedQuestion({ status: "in_progress", lessonId: "lesson-1" });
    rtdb.set(QUESTION_PATH, {
      studentUid: "student-1",
      teacherUid: "teacher-1",
      acceptedAt: NOW_MS - 660_000,
      startedAt: NOW_MS - 600_000,
    });
    store.set("lessons/lesson-1", { questionId: "q-1", status: "in_progress" });
    store.set("users/student-1", { remainingMinutes: 20 });
  }

  test("a dropped connection starts it", async () => {
    await connectionLost(lostEvent(LOST_AT));

    expect(mockEnqueue).toHaveBeenCalledWith(
      "endLostLesson",
      { questionId: "q-1", role: "student", lostAt: LOST_AT },
      { scheduleDelaySeconds: 30 }
    );
  });

  test("clearing the mark starts nothing", async () => {
    await connectionLost(lostEvent(null));

    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  test("ends the lesson as of the moment the connection dropped", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: LOST_AT },
      teacher: { connections: { c1: true } },
    });

    await checkStudent();

    expect(question()).toMatchObject({
      status: "completed",
      endedBy: "student",
      endedReason: "connection_lost",
      lessonSeconds: 300,
      cost: 10,
    });
    expect(store.get("users/student-1")).toMatchObject({ remainingMinutes: 15 });
    expect(store.get("lessons/lesson-1")).toMatchObject({ status: "completed" });
    // Both apps end on the node going, and the teacher is free again.
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(rtdb.has(PRESENCE_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
  });

  test("leaves the lesson of a side that came back in time", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, { student: { lostAt: LOST_AT, connections: { c2: true } } });

    await checkStudent();

    expect(question().status).toBe("in_progress");
    expect(store.get("users/student-1")).toEqual({ remainingMinutes: 20 });
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
  });

  test("leaves a later loss to its own check", async () => {
    seedTenMinuteLesson();
    rtdb.set(PRESENCE_PATH, { student: { lostAt: NOW_MS - 100_000 } });

    await checkStudent();

    expect(question().status).toBe("in_progress");
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
  });

  test("clears what a disconnect handler left after the lesson had ended", async () => {
    seedQuestion({ status: "completed", cost: 10 });
    rtdb.delete(QUESTION_PATH);
    rtdb.set(PRESENCE_PATH, { student: { lostAt: LOST_AT } });

    await checkStudent();

    expect(rtdb.has(PRESENCE_PATH)).toBe(false);
    expect(question()).toMatchObject({ status: "completed", cost: 10 });
  });

  // IT-38: a side whose app is killed while the two are still connecting.
  test("writes off a lesson still connecting, charging nobody", async () => {
    seedQuestion({ joinedParticipants: ["student-1"] });
    rtdb.set(PRESENCE_PATH, {
      student: { lostAt: LOST_AT },
      teacher: { connections: { c1: true } },
    });

    await checkStudent();

    expect(question()).toMatchObject({
      status: "cancelled",
      endedBy: "student",
      endedReason: "cancelled_while_connecting",
      billedSeconds: 0,
      cost: 0,
      teacherEarnings: 0,
    });
    // The teacher's connecting screen ends on the node going, and they are
    // free again at once.
    expect(rtdb.has(QUESTION_PATH)).toBe(false);
    expect(rtdb.has(PRESENCE_PATH)).toBe(false);
    expect(mockReleaseTeacherBusy).toHaveBeenCalledWith("teacher-1", "q-1");
    expect(backfillPendingQuestionsForTeacher).toHaveBeenCalledWith("teacher-1");
  });

  test("writes it off as the teacher's when the teacher dropped", async () => {
    seedQuestion({ joinedParticipants: ["student-1"] });
    rtdb.set(PRESENCE_PATH, { teacher: { lostAt: LOST_AT } });

    await runLostCheck({ data: { questionId: "q-1", role: "teacher", lostAt: LOST_AT } });

    expect(question()).toMatchObject({ status: "cancelled", endedBy: "teacher", billedSeconds: 0 });
  });

  test("leaves a side finishing setup in Settings to the check for lessons that never started", async () => {
    seedQuestion({ joinedParticipants: ["student-1"] });
    rtdb.set(`${QUESTION_PATH}/connectionSetup/student`, "settings");
    rtdb.set(PRESENCE_PATH, { student: { lostAt: LOST_AT } });

    await checkStudent();

    expect(question().status).toBe("accepted");
    expect(rtdb.has(QUESTION_PATH)).toBe(true);
    expect(mockReleaseTeacherBusy).not.toHaveBeenCalled();
  });
});
