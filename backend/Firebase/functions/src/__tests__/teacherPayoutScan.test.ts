import {
  PayoutInputError,
  PayoutLesson,
  PayoutRecordLite,
  anyDateToMs,
  inPayoutPeriod,
  isInPaidPeriod,
  lessonFromQuestion,
  parseDisapproval,
  parsePaidAmounts,
  parsePaidDate,
  parsePaidVia,
  parsePayoutUndo,
  payoutForMonth,
  teacherVisiblePayouts,
  payoutPeriodEnd,
  previousMonthId,
  summarizeUnpaidEarnings,
} from "../teacherPayoutScan";

const DEC_4 = new Date("2026-12-04T10:00:00Z");
const DEC_1_MS = Date.UTC(2026, 11, 1);
const NOV_1_MS = Date.UTC(2026, 10, 1);
const OCT_1_MS = Date.UTC(2026, 9, 1);

function lesson(overrides: Partial<PayoutLesson> & { at: string }): PayoutLesson {
  const { at, ...rest } = overrides;
  return { teacherUid: "t1", endedAtMs: Date.parse(at), earningsCents: 1000, currency: "ILS", minutes: 5, ...rest };
}

function payout(overrides: Partial<PayoutRecordLite>): PayoutRecordLite {
  return {
    id: "p1",
    teacherUid: "t1",
    periodEndMs: NOV_1_MS,
    throughMonth: "2026-10",
    paidAtMs: Date.UTC(2026, 10, 9, 12),
    amounts: { ILS: 5000 },
    ...overrides,
  };
}

describe("payoutPeriodEnd", () => {
  it("defaults to last month: on 4 December it covers through November", () => {
    expect(payoutPeriodEnd(DEC_4)).toEqual({ throughMonth: "2026-11", periodEndMs: DEC_1_MS });
  });

  it("wraps January back to December of the year before", () => {
    expect(previousMonthId(new Date("2027-01-03T00:00:00Z"))).toBe("2026-12");
    expect(payoutPeriodEnd(new Date("2027-01-03T00:00:00Z")).periodEndMs).toBe(Date.UTC(2027, 0, 1));
  });

  it("takes an earlier month, and ends December's period at 1 January", () => {
    expect(payoutPeriodEnd(DEC_4, "2026-10")).toEqual({ throughMonth: "2026-10", periodEndMs: NOV_1_MS });
    expect(payoutPeriodEnd(new Date("2027-02-01T00:00:00Z"), "2026-12").periodEndMs).toBe(Date.UTC(2027, 0, 1));
  });

  it("refuses the month still in progress, later months, and nonsense", () => {
    expect(() => payoutPeriodEnd(DEC_4, "2026-12")).toThrow(PayoutInputError);
    expect(() => payoutPeriodEnd(DEC_4, "2027-01")).toThrow(PayoutInputError);
    expect(() => payoutPeriodEnd(DEC_4, "2026-13")).toThrow(PayoutInputError);
    expect(() => payoutPeriodEnd(DEC_4, "November")).toThrow(PayoutInputError);
  });
});

describe("lessonFromQuestion", () => {
  const base = {
    status: "completed",
    teacherUid: "t1",
    endedAt: { toMillis: () => Date.parse("2026-11-10T08:00:00Z") },
    teacherEarnings: 12.5,
    currencyCode: "ils",
    durationSeconds: 300,
  };

  it("reads earnings in major units and the currency upper-cased", () => {
    expect(lessonFromQuestion(base, "ILS", "q-9")).toEqual({
      questionId: "q-9",
      teacherUid: "t1",
      endedAtMs: Date.parse("2026-11-10T08:00:00Z"),
      earningsCents: 1250,
      currency: "ILS",
      minutes: 5,
    });
  });

  it("falls back to completedAt, then finishedAt, in any date shape", () => {
    const { endedAt: _e, ...noEnd } = base;
    expect(lessonFromQuestion({ ...noEnd, completedAt: "2026-11-11T00:00:00Z" }, "ILS")?.endedAtMs).toBe(
      Date.parse("2026-11-11T00:00:00Z")
    );
    expect(lessonFromQuestion({ ...noEnd, finishedAt: 1_793_000_000 }, "ILS")?.endedAtMs).toBe(1_793_000_000_000);
  });

  it("skips what has nothing to pay", () => {
    expect(lessonFromQuestion({ ...base, status: "in_progress" }, "ILS")).toBeNull();
    expect(lessonFromQuestion({ ...base, teacherEarnings: 0 }, "ILS")).toBeNull();
    expect(lessonFromQuestion({ ...base, teacherUid: "" }, "ILS")).toBeNull();
    const { endedAt: _e, ...noEnd } = base;
    expect(lessonFromQuestion(noEnd, "ILS")).toBeNull();
  });

  it("uses the default currency when the lesson has none", () => {
    expect(lessonFromQuestion({ ...base, currencyCode: undefined }, "ILS")?.currency).toBe("ILS");
  });
});

describe("summarizeUnpaidEarnings", () => {
  it("owes November when the last payout covered through October", () => {
    const [row, ...rest] = summarizeUnpaidEarnings({
      lessons: [
        lesson({ at: "2026-10-20T10:00:00Z" }), // paid already
        lesson({ at: "2026-11-02T10:00:00Z" }),
        lesson({ at: "2026-11-29T10:00:00Z", earningsCents: 250 }),
        lesson({ at: "2026-12-02T10:00:00Z" }), // this month, not yet payable
      ],
      payouts: [payout({})],
      createdAtMs: new Map([["t1", Date.UTC(2026, 0, 1)]]),
      periodEndMs: DEC_1_MS,
    });
    expect(rest).toEqual([]);
    expect(row.amounts).toEqual({ ILS: 1250 });
    expect(row.lessonCount).toBe(2);
    expect(row.fromSource).toBe("lastPayout");
    expect(row.fromMs).toBe(NOV_1_MS);
    expect(row.months.map((m) => m.monthId)).toEqual(["2026-11"]);
  });

  it("walks back across every unpaid month to the last payout", () => {
    const [row] = summarizeUnpaidEarnings({
      lessons: [
        lesson({ at: "2026-08-15T10:00:00Z" }), // paid (through August)
        lesson({ at: "2026-09-15T10:00:00Z" }),
        lesson({ at: "2026-10-15T10:00:00Z" }),
        lesson({ at: "2026-11-15T10:00:00Z" }),
      ],
      payouts: [payout({ periodEndMs: Date.UTC(2026, 8, 1), throughMonth: "2026-08" })],
      createdAtMs: new Map(),
      periodEndMs: DEC_1_MS,
    });
    expect(row.months.map((m) => m.monthId)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(row.amounts).toEqual({ ILS: 3000 });
    expect(row.fromMs).toBe(Date.UTC(2026, 8, 1));
  });

  it("goes back to account creation when the teacher was never paid", () => {
    const created = Date.UTC(2026, 5, 3);
    const [row] = summarizeUnpaidEarnings({
      lessons: [lesson({ at: "2026-07-01T10:00:00Z" }), lesson({ at: "2026-11-01T10:00:00Z" })],
      payouts: [],
      createdAtMs: new Map([["t1", created]]),
      periodEndMs: DEC_1_MS,
    });
    expect(row.fromSource).toBe("accountCreated");
    expect(row.fromMs).toBe(created);
    expect(row.lastPayout).toBeNull();
    expect(row.amounts).toEqual({ ILS: 2000 });
  });

  it("starts at the first lesson when the creation date is missing or later than it", () => {
    const [row] = summarizeUnpaidEarnings({
      lessons: [lesson({ at: "2026-07-01T10:00:00Z" })],
      payouts: [],
      createdAtMs: new Map([["t1", Date.UTC(2026, 9, 1)]]),
      periodEndMs: DEC_1_MS,
    });
    expect(row.fromSource).toBe("firstLesson");
    expect(row.fromMs).toBe(Date.parse("2026-07-01T10:00:00Z"));
  });

  it("leaves out a teacher already paid through the period", () => {
    expect(
      summarizeUnpaidEarnings({
        lessons: [lesson({ at: "2026-11-15T10:00:00Z" })],
        payouts: [payout({ periodEndMs: OCT_1_MS }), payout({ id: "p2", periodEndMs: DEC_1_MS, throughMonth: "2026-11" })],
        createdAtMs: new Map(),
        periodEndMs: DEC_1_MS,
      })
    ).toEqual([]);
  });

  it("counts a lesson at the very end of the month in that month (UTC)", () => {
    const [row] = summarizeUnpaidEarnings({
      lessons: [lesson({ at: "2026-11-30T23:59:59Z" }), lesson({ at: "2026-12-01T00:00:00Z" })],
      payouts: [],
      createdAtMs: new Map(),
      periodEndMs: DEC_1_MS,
    });
    expect(row.lessonCount).toBe(1);
  });

  it("keeps currencies apart and sorts teachers by amount owed", () => {
    const rows = summarizeUnpaidEarnings({
      lessons: [
        lesson({ at: "2026-11-02T10:00:00Z", teacherUid: "small", earningsCents: 100 }),
        lesson({ at: "2026-11-02T10:00:00Z", teacherUid: "big", earningsCents: 9000 }),
        lesson({ at: "2026-11-03T10:00:00Z", teacherUid: "big", earningsCents: 500, currency: "USD" }),
      ],
      payouts: [],
      createdAtMs: new Map(),
      periodEndMs: DEC_1_MS,
    });
    expect(rows.map((r) => r.teacherUid)).toEqual(["big", "small"]);
    expect(rows[0].amounts).toEqual({ ILS: 9000, USD: 500 });
    expect(rows[0].months[0].amounts).toEqual({ ILS: 9000, USD: 500 });
  });
});

describe("admin input", () => {
  it("parses paid amounts to minor units and drops zeros", () => {
    expect(parsePaidAmounts({ ILS: "123.45", usd: 0 })).toEqual({ ILS: 12345 });
    expect(() => parsePaidAmounts({ ILS: 0 })).toThrow(PayoutInputError);
    expect(() => parsePaidAmounts({ ILS: -1 })).toThrow(PayoutInputError);
    expect(() => parsePaidAmounts({ ILS: "" })).toThrow(PayoutInputError);
    expect(() => parsePaidAmounts({ SHEKEL: 5 })).toThrow(PayoutInputError);
    expect(() => parsePaidAmounts(null)).toThrow(PayoutInputError);
  });

  it("parses the date paid and refuses future or impossible dates", () => {
    expect(parsePaidDate("2026-12-04", DEC_4)).toEqual({
      paidDate: "2026-12-04",
      paidAtMs: Date.UTC(2026, 11, 4, 12),
    });
    expect(() => parsePaidDate("2026-12-09", DEC_4)).toThrow(PayoutInputError);
    expect(() => parsePaidDate("2026-02-30", DEC_4)).toThrow(PayoutInputError);
    expect(() => parsePaidDate("4/12/2026", DEC_4)).toThrow(PayoutInputError);
  });

  it("accepts only the known payout channels", () => {
    expect(parsePaidVia("Bank")).toBe("bank");
    expect(parsePaidVia("bit")).toBe("bit");
    expect(() => parsePaidVia("cash")).toThrow(PayoutInputError);
  });

  it("reads Timestamps, ISO strings, seconds and millis alike", () => {
    expect(anyDateToMs({ toMillis: () => 5 })).toBe(5);
    expect(anyDateToMs("2026-11-01T00:00:00Z")).toBe(NOV_1_MS);
    expect(anyDateToMs(NOV_1_MS / 1000)).toBe(NOV_1_MS);
    expect(anyDateToMs(NOV_1_MS)).toBe(NOV_1_MS);
    expect(anyDateToMs({ _seconds: NOV_1_MS / 1000 })).toBe(NOV_1_MS);
    expect(anyDateToMs("garbage")).toBeNull();
  });
});

describe("inPayoutPeriod", () => {
  it("includes the start, excludes the end", () => {
    expect(inPayoutPeriod(NOV_1_MS, NOV_1_MS, DEC_1_MS)).toBe(true);
    expect(inPayoutPeriod(DEC_1_MS - 1, NOV_1_MS, DEC_1_MS)).toBe(true);
    expect(inPayoutPeriod(DEC_1_MS, NOV_1_MS, DEC_1_MS)).toBe(false);
    expect(inPayoutPeriod(NOV_1_MS - 1, NOV_1_MS, DEC_1_MS)).toBe(false);
  });

  it("with no start, takes everything before the end", () => {
    expect(inPayoutPeriod(0, null, DEC_1_MS)).toBe(true);
    expect(inPayoutPeriod(DEC_1_MS, null, DEC_1_MS)).toBe(false);
  });
});

describe("lesson disapproval", () => {
  it("takes a testing question with or without a note, and other only with one", () => {
    expect(parseDisapproval({ reason: "testing" })).toEqual({ reason: "testing", note: "" });
    expect(parseDisapproval({ reason: "Testing", note: " my own test " })).toEqual({ reason: "testing", note: "my own test" });
    expect(parseDisapproval({ reason: "other", note: "Student complained" })).toEqual({ reason: "other", note: "Student complained" });
    expect(() => parseDisapproval({ reason: "other", note: "  " })).toThrow(PayoutInputError);
    expect(() => parseDisapproval({ reason: "spam" })).toThrow(PayoutInputError);
    expect(() => parseDisapproval({ reason: "other", note: "x".repeat(501) })).toThrow(PayoutInputError);
  });

  it("treats a lesson before the last payout's end as settled", () => {
    const last = payout({ periodEndMs: DEC_1_MS });
    expect(isInPaidPeriod(DEC_1_MS - 1, last)).toBe(true);
    expect(isInPaidPeriod(DEC_1_MS, last)).toBe(false);
    expect(isInPaidPeriod(0, null)).toBe(false);
  });
});

describe("what the teacher sees of their payouts", () => {
  const doc = (id: string, throughMonth: string, overrides: Record<string, unknown> = {}) => ({
    id, teacherUid: "t-1", throughMonth, months: [throughMonth], paidDate: "2026-11-09",
    paidAt: { toMillis: () => Date.UTC(2026, 10, 9, 12) }, amounts: { ILS: 84250 }, paidVia: "bank",
    payoutMethodSummary: "Bank Hapoalim ••••3456", note: "internal", reference: "REF-1", recordedBy: "admin@x",
    computedAmounts: { ILS: 90000 }, ...overrides,
  });

  it("keeps only what the teacher may see, newest first", () => {
    const rows = teacherVisiblePayouts([
      doc("t-1_2026-09", "2026-09", { paidDate: "2026-10-09", months: ["2026-08", "2026-09"] }),
      doc("t-1_2026-10", "2026-10"),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["t-1_2026-10", "t-1_2026-09"]);
    expect(rows[0]).toEqual({
      id: "t-1_2026-10", paidDate: "2026-11-09", amounts: { ILS: 84250 }, months: ["2026-10"],
      throughMonth: "2026-10", paidVia: "bank", payoutMethodSummary: "Bank Hapoalim ••••3456",
    });
    expect(rows[1].months).toEqual(["2026-08", "2026-09"]);
  });

  it("falls back on paidAt for the date and on the last month for the months, and skips broken records", () => {
    const rows = teacherVisiblePayouts([
      doc("a", "2026-10", { paidDate: undefined, months: [], amounts: { ILS: "500", usd: 3, EUR: -1 } }),
      doc("b", "bad"),
      doc("c", "2026-09", { paidDate: undefined, paidAt: undefined }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "a", paidDate: "2026-11-09", months: ["2026-10"], amounts: { ILS: 500 } });
  });

  it("finds the payout that paid a month, including a month without lessons", () => {
    const payouts = teacherVisiblePayouts([
      doc("p1", "2026-08", { months: ["2026-06", "2026-08"], paidDate: "2026-09-09" }),
      doc("p2", "2026-10", { months: ["2026-10"], paidDate: "2026-11-09" }),
    ]);
    expect(payoutForMonth("2026-06", payouts)?.id).toBe("p1");
    expect(payoutForMonth("2026-07", payouts)?.id).toBe("p1"); // no lessons, still covered
    expect(payoutForMonth("2026-09", payouts)?.id).toBe("p2");
    expect(payoutForMonth("2026-11", payouts)).toBeUndefined();
    expect(payoutForMonth("2026-01", [])).toBeUndefined();
  });
});

describe("undoing a payout", () => {
  it("takes a refund or a mistake, with or without a note", () => {
    expect(parsePayoutUndo({ reason: "refund" })).toEqual({ reason: "refund", note: "" });
    expect(parsePayoutUndo({ reason: " Mistake ", note: " wrong teacher " })).toEqual({ reason: "mistake", note: "wrong teacher" });
  });

  it("needs words for Other, and a known reason", () => {
    expect(() => parsePayoutUndo({ reason: "other" })).toThrow("Describe why the payment is undone");
    expect(parsePayoutUndo({ reason: "other", note: "Bank returned the transfer" })).toEqual({ reason: "other", note: "Bank returned the transfer" });
    expect(() => parsePayoutUndo({})).toThrow("Choose why the payment is undone");
    expect(() => parsePayoutUndo({ reason: "because" })).toThrow(PayoutInputError);
    expect(() => parsePayoutUndo({ reason: "refund", note: "x".repeat(501) })).toThrow("too long");
  });
});
