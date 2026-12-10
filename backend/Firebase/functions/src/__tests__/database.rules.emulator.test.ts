/**
 * The Realtime Database rules, run against the real rules engine.
 *
 * Write permission in RTDB *cascades*: a `.write` that grants access at
 * `questions/$qid` grants it everywhere beneath, and no rule further down can
 * take it back. That is why "only the teacher may clear the board" could not be
 * added as a rule on `board/strokes` alone — the grant had to move off the
 * question node onto its children, which risks silently denying a write the app
 * depends on.
 *
 * So this covers both halves: the one thing that must now be refused, and every
 * path the iOS and Android clients write, which must all still work.
 *
 * These need the database emulator, so they are kept out of `npm test` by the
 * `.emulator.test.ts` suffix. Run them with:
 *
 *     npm run test:rules
 */
import * as fs from "fs";
import * as path from "path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  get,
  goOffline,
  onDisconnect,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
} from "firebase/database";

const TEACHER = "teacher-uid";
const STUDENT = "student-uid";
const STRANGER = "stranger-uid";
const QID = "q1";

/** A question names its two people under either spelling, depending on who
 *  wrote the node, so both have to behave the same. */
const SHAPES: Array<[string, Record<string, string>]> = [
  ["teacherId/studentId", { teacherId: TEACHER, studentId: STUDENT }],
  ["teacherUid/studentUid", { teacherUid: TEACHER, studentUid: STUDENT }],
];

const RULES_PATH = path.join(__dirname, "..", "..", "..", "database.rules.json");

let testEnv: RulesTestEnvironment;

/**
 * `firebase emulators:exec` announces the emulator through
 * FIREBASE_DATABASE_EMULATOR_HOST. Falling back to the port firebase.json
 * pins lets the suite also run against an emulator started by hand.
 */
function emulatorAddress(): { host: string; port: number } {
  const announced = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  if (!announced) return { host: "127.0.0.1", port: 9000 };
  const colon = announced.lastIndexOf(":");
  return {
    host: announced.slice(0, colon) || "127.0.0.1",
    port: Number(announced.slice(colon + 1)),
  };
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-teacher-in-a-moment",
    database: {
      rules: fs.readFileSync(RULES_PATH, "utf8"),
      ...emulatorAddress(),
    },
  });
});

afterAll(async () => {
  await testEnv?.cleanup();
});

function db(uid: string) {
  return testEnv.authenticatedContext(uid).database();
}

const stroke = (uid: string) => ({
  points: [{ x: 10, y: 20 }, { x: 30, y: 40 }],
  createdAt: 1_700_000_000_000,
  senderUid: uid,
});

describe.each(SHAPES)("database rules (%s)", (_name, people) => {
  beforeEach(async () => {
    await testEnv.clearDatabase();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      // As the dispatcher leaves it, plus a stroke from each side to delete.
      await set(ref(context.database(), `questions/${QID}`), {
        ...people,
        status: "dispatched",
        text: "why is the derivative of x^2 equal to 2x?",
        board: {
          strokes: {
            "stroke-teacher": stroke(TEACHER),
            "stroke-student": stroke(STUDENT),
          },
        },
      });
    });
  });

  // ─── what the change is for ────────────────────────────────────────────────

  it("lets the teacher clear the board", async () => {
    await assertSucceeds(remove(ref(db(TEACHER), `questions/${QID}/board/strokes`)));
  });

  it("refuses to let the student clear the board", async () => {
    await assertFails(remove(ref(db(STUDENT), `questions/${QID}/board/strokes`)));
  });

  it("refuses to let the student clear it one stroke at a time", async () => {
    // Looping over `strokes` is the same wipe by another name, so the
    // teacher's strokes stay out of the student's reach one by one too.
    await assertFails(
      remove(ref(db(STUDENT), `questions/${QID}/board/strokes/stroke-teacher`))
    );
  });

  it("lets the student erase their own stroke", async () => {
    // The eraser (IT-1): a student takes back what they drew, and only that.
    await assertSucceeds(
      remove(ref(db(STUDENT), `questions/${QID}/board/strokes/stroke-student`))
    );
  });

  it("refuses to let the student erase a stroke they forged in the teacher's name", async () => {
    // Deleting goes by the stroke's sender: one created claiming the teacher
    // is the teacher's to erase, not the student's.
    await assertSucceeds(
      set(ref(db(STUDENT), `questions/${QID}/board/strokes/forged`), stroke(TEACHER))
    );
    await assertFails(remove(ref(db(STUDENT), `questions/${QID}/board/strokes/forged`)));
  });

  it("refuses to let the student overwrite a stroke", async () => {
    // Replacing the teacher's stroke with a degenerate one erases it just as
    // surely as deleting it, so the student is create-only under `strokes`.
    await assertFails(
      set(ref(db(STUDENT), `questions/${QID}/board/strokes/stroke-teacher`), stroke(STUDENT))
    );
  });

  it("lets the teacher remove a single stroke", async () => {
    await assertSucceeds(
      remove(ref(db(TEACHER), `questions/${QID}/board/strokes/stroke-student`))
    );
  });

  // ─── what must keep working: every path the clients write ──────────────────

  it("lets either side draw", async () => {
    await assertSucceeds(
      set(ref(db(TEACHER), `questions/${QID}/board/strokes/t2`), stroke(TEACHER))
    );
    await assertSucceeds(
      set(ref(db(STUDENT), `questions/${QID}/board/strokes/s2`), stroke(STUDENT))
    );
  });

  it("lets either side send a message", async () => {
    for (const uid of [TEACHER, STUDENT]) {
      await assertSucceeds(
        set(ref(db(uid), `questions/${QID}/messages/m-${uid}`), {
          text: "hello",
          senderUid: uid,
          senderRole: uid === TEACHER ? "teacher" : "student",
          createdAt: 1_700_000_000_000,
          kind: "text",
        })
      );
    }
  });

  it("lets either side report its viewport", async () => {
    for (const [uid, role] of [[TEACHER, "teacher"], [STUDENT, "student"]]) {
      await assertSucceeds(
        set(ref(db(uid), `questions/${QID}/board/viewports/${role}`), {
          x: 0, y: 0, width: 900, height: 1600, updatedAt: 1_700_000_000_000,
        })
      );
    }
  });

  it("lets either side pause the chat and flag pending media", async () => {
    for (const [uid, role] of [[TEACHER, "teacher"], [STUDENT, "student"]]) {
      await assertSucceeds(
        set(ref(db(uid), `questions/${QID}/chatPaused/${role}`), true)
      );
      await assertSucceeds(
        set(ref(db(uid), `questions/${QID}/mediaPending/${role}`), true)
      );
    }
  });

  it("lets either side tell the other what holds up its setup, and clear it", async () => {
    // A permission prompt it is waiting on, cleared once answered, then a
    // cancel — the three things ChatSessionService.setConnectionSetupSignal
    // writes.
    for (const [uid, role] of [[TEACHER, "teacher"], [STUDENT, "student"]]) {
      const entry = ref(db(uid), `questions/${QID}/connectionSetup/${role}`);
      await assertSucceeds(set(entry, "microphone"));
      await assertSucceeds(remove(entry));
      await assertSucceeds(set(entry, "cancelled"));
    }
  });

  it("lets either side switch the conversation type", async () => {
    await assertSucceeds(
      set(ref(db(TEACHER), `questions/${QID}/conversationType`), "video")
    );
  });

  it("lets the teacher ask for audio, and the student answer", async () => {
    // LessonMediaRequest: the teacher asks under a request id, and the student
    // answers under the same one.
    const request = { requestId: "r1", conversationType: "audio", updatedAt: serverTimestamp() };
    await assertSucceeds(
      set(ref(db(TEACHER), `questions/${QID}/mediaRequest`), { ...request, status: "requested" })
    );
    await assertSucceeds(
      set(ref(db(STUDENT), `questions/${QID}/mediaRequest`), { ...request, status: "approvedTeacherOnly" })
    );
    await assertFails(
      set(ref(db(STRANGER), `questions/${QID}/mediaRequest`), { ...request, status: "declined" })
    );
  });

  it("lets the teacher accept the question", async () => {
    // markQuestionAccepted writes these three together.
    await assertSucceeds(set(ref(db(TEACHER), `questions/${QID}/status`), "accepted"));
    await assertSucceeds(
      set(ref(db(TEACHER), `questions/${QID}/acceptedAt`), 1_700_000_000_000)
    );
    await assertSucceeds(set(ref(db(TEACHER), `questions/${QID}/teacherId`), TEACHER));
  });

  it("lets either side append to the question text", async () => {
    for (const uid of [TEACHER, STUDENT]) {
      await assertSucceeds(set(ref(db(uid), `questions/${QID}/text`), "more"));
      await assertSucceeds(set(ref(db(uid), `questions/${QID}/questionText`), "more"));
    }
  });

  // ─── and nobody else gets in ───────────────────────────────────────────────

  it("keeps everyone else out", async () => {
    const outsider = db(STRANGER);
    await assertFails(
      set(ref(outsider, `questions/${QID}/board/strokes/x`), stroke(STRANGER))
    );
    await assertFails(remove(ref(outsider, `questions/${QID}/board/strokes`)));
    await assertFails(set(ref(outsider, `questions/${QID}/status`), "accepted"));
    await assertFails(
      set(ref(outsider, `questions/${QID}/messages/x`), { text: "hi" })
    );
    // Nobody else can tell a teacher their student left.
    await assertFails(
      set(ref(outsider, `questions/${QID}/connectionSetup/student`), "cancelled")
    );
  });
});

// ─── the teacher keep-alive ──────────────────────────────────────────────────
//
// `lastSeenAt` is how the backend decides whether a teacher's app is still
// running (functions/src/keepAlive.ts), and it is compared with the server's
// clock. A phone whose clock runs slow would make a live app look silent, so
// only the server's own timestamp is accepted.

describe("teacher keep-alive", () => {
  const teacherNode = (uid: string) => ref(db(uid), `teachers/${TEACHER}`);

  beforeEach(async () => {
    await testEnv.clearDatabase();
  });

  it("lets a teacher go online stamped with the server's clock", async () => {
    // What both apps write as the toggle goes on, in one update.
    await assertSucceeds(
      update(teacherNode(TEACHER), {
        availability: "available",
        status: "online",
        subjects: ["algebra"],
        lastSeenAt: serverTimestamp(),
      })
    );
  });

  it("lets a teacher send a keep-alive", async () => {
    await assertSucceeds(
      update(teacherNode(TEACHER), { status: "online", lastSeenAt: serverTimestamp() })
    );
  });

  it("refuses a keep-alive stamped with the phone's clock", async () => {
    await assertFails(
      update(teacherNode(TEACHER), { status: "online", lastSeenAt: 1_700_000_000_000 })
    );
    await assertFails(set(ref(db(TEACHER), `teachers/${TEACHER}/lastSeenAt`), Date.now() + 3_600_000));
  });

  it("lets a teacher go offline without touching it", async () => {
    await assertSucceeds(update(teacherNode(TEACHER), { availability: "dnd", status: "offline" }));
  });

  it("keeps everyone else from keeping a teacher alive", async () => {
    await assertFails(
      update(teacherNode(STRANGER), { status: "online", lastSeenAt: serverTimestamp() })
    );
  });
});

// ─── lesson presence ─────────────────────────────────────────────────────────
//
// Each side's app keeps its presence while a lesson runs: a connection entry
// its disconnect handler removes, `lostAt` that handler stamps, `beatAt` it
// restamps every few seconds while it is still there, and `leftAt` as it
// leaves on purpose (functions/src/types.ts, LessonSidePresence). The lesson
// ends — and is billed — as of the first of those, so they must be the
// server's clock, each side's own, and a leave cannot be moved once stamped.

describe.each(SHAPES)("lesson presence (%s)", (_name, people) => {
  const presence = (uid: string, path: string) =>
    ref(db(uid), `lessonPresence/${QID}/${path}`);

  beforeEach(async () => {
    await testEnv.clearDatabase();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await set(ref(context.database(), `questions/${QID}`), { ...people, status: "in_progress" });
    });
  });

  /** Reads as the backend does, past the rules. */
  async function stored(path: string): Promise<unknown> {
    let value: unknown;
    await testEnv.withSecurityRulesDisabled(async (context) => {
      value = (await get(ref(context.database(), `lessonPresence/${QID}/${path}`))).val();
    });
    return value;
  }

  it("lets each side mark a connection of its own", async () => {
    await assertSucceeds(set(presence(STUDENT, "student/connections/c1"), true));
    await assertSucceeds(set(presence(TEACHER, "teacher/connections/c1"), true));
  });

  it("lets each side stamp its leaving with the server's clock, once", async () => {
    for (const [uid, role] of [[STUDENT, "student"], [TEACHER, "teacher"]]) {
      await assertSucceeds(set(presence(uid, `${role}/leftAt`), serverTimestamp()));
      // A leave already stamped is where the lesson ended; it cannot be moved.
      await assertFails(set(presence(uid, `${role}/leftAt`), serverTimestamp()));
    }
  });

  it("lets each side beat, on the server's clock, as often as it likes", async () => {
    for (const [uid, role] of [[STUDENT, "student"], [TEACHER, "teacher"]]) {
      await assertSucceeds(set(presence(uid, `${role}/beatAt`), serverTimestamp()));
      await assertSucceeds(set(presence(uid, `${role}/beatAt`), serverTimestamp()));
    }
  });

  it("refuses a time from the phone's clock", async () => {
    await assertFails(set(presence(STUDENT, "student/leftAt"), Date.now()));
    await assertFails(set(presence(STUDENT, "student/lostAt"), 1_700_000_000_000));
    await assertFails(set(presence(STUDENT, "student/beatAt"), Date.now()));
  });

  it("lets a side register the disconnect handler the server then runs", async () => {
    const studentDb = db(STUDENT);
    const side = `lessonPresence/${QID}/student`;
    await assertSucceeds(set(ref(studentDb, `${side}/connections/c1`), true));
    await assertSucceeds(onDisconnect(ref(studentDb, `${side}/connections/c1`)).remove());
    await assertSucceeds(onDisconnect(ref(studentDb, `${side}/lostAt`)).set(serverTimestamp()));

    const before = Date.now();
    goOffline(studentDb);

    // The server runs the handlers once it sees the connection close.
    let lostAt: unknown;
    for (let attempt = 0; attempt < 50 && typeof lostAt !== "number"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      lostAt = await stored("student/lostAt");
    }
    expect(typeof lostAt).toBe("number");
    expect(lostAt as number).toBeGreaterThanOrEqual(before - 5_000);
    expect(await stored("student/connections")).toBeNull();
  });

  it("refuses writing the other side's presence", async () => {
    await assertFails(set(presence(STUDENT, "teacher/leftAt"), serverTimestamp()));
    await assertFails(set(presence(TEACHER, "student/connections/c1"), true));
    await assertFails(set(presence(STUDENT, "teacher/lostAt"), serverTimestamp()));
    await assertFails(set(presence(STUDENT, "teacher/beatAt"), serverTimestamp()));
  });

  it("refuses anything else under a side", async () => {
    await assertFails(set(presence(STUDENT, "student/connections/c1"), "yes"));
    await assertFails(set(presence(STUDENT, "student/status"), "online"));
    await assertFails(set(presence(STUDENT, "someoneElse/leftAt"), serverTimestamp()));
  });

  it("lets the two sides read it, and nobody else", async () => {
    await assertSucceeds(get(ref(db(TEACHER), `lessonPresence/${QID}`)));
    await assertSucceeds(get(ref(db(STUDENT), `lessonPresence/${QID}`)));
    await assertFails(get(ref(db(STRANGER), `lessonPresence/${QID}`)));
    await assertFails(set(presence(STRANGER, "student/leftAt"), serverTimestamp()));
  });

  it("takes nothing once the lesson's question is gone", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await remove(ref(context.database(), `questions/${QID}`));
    });

    await assertFails(set(presence(STUDENT, "student/leftAt"), serverTimestamp()));
    await assertFails(set(presence(STUDENT, "student/connections/c1"), true));
  });
});

// ─── the online-teachers projection ──────────────────────────────────────────
//
// The student home reads `onlineTeachers` to show who is available, and both
// apps check it before asking. It is open to any signed-in user and to nobody
// else, which is why the Android reader skips the read after a sign-out
// (AndroidTeacherPresenceManager.onlineTeachersJSON) rather than let it be
// refused.

describe("online-teachers projection", () => {
  beforeEach(async () => {
    await testEnv.clearDatabase();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      // As functions/src/presence.ts publishes it.
      await set(ref(context.database(), `onlineTeachers/${TEACHER}`), {
        subjects: ["algebra"],
        displayName: "Teacher",
        photoUrl: "",
        since: 1_700_000_000_000,
        busy: false,
      });
    });
  });

  it("lets any signed-in user read it", async () => {
    for (const uid of [STUDENT, STRANGER]) {
      await assertSucceeds(get(ref(db(uid), "onlineTeachers")));
    }
  });

  it("refuses a read with nobody signed in", async () => {
    await assertFails(get(ref(testEnv.unauthenticatedContext().database(), "onlineTeachers")));
  });
});
