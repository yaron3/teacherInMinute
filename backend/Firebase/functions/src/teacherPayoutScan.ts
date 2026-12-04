// ─── Teacher payout scan ─────────────────────────────────────────────────────
//
// What each teacher is owed and has not been paid, for the admin console's
// Teacher Payouts page.
//
// A teacher's earnings are paid monthly (see ./payoutSchedule). Every payout
// the admin makes is recorded in `teacherPayouts`, and each record says which
// months it covered: `periodEnd` is the first instant after the last month
// paid. So on 4 December the scan asks, per teacher:
//
//   - Was November paid? The latest record's `periodEnd` is 1 December or
//     later: nothing is owed.
//   - Otherwise, everything from that record's `periodEnd` up to 1 December is
//     owed — however many months that spans.
//   - With no record at all, everything earned up to 1 December is owed, back
//     to the account's creation.
//
// Months are calendar months in UTC, the same buckets the teacher's own
// earnings screen shows (./earnings), so the two never disagree on which month
// a lesson belongs to.
//
// Pure and Firestore-free so it can be unit tested; ./teacherPayouts reads the
// data and writes the records.

import { monthKey } from "./payoutSchedule";

export const TEACHER_PAYOUTS_COLLECTION = "teacherPayouts";
export const PAYOUT_NOTICES_COLLECTION = "teacherPayoutNotices";
/** Lessons an admin ruled out of payment, one document per question id. Kept
 *  apart from `questions`, which the teacher can read, so the admin's reason
 *  stays private and no lesson write path can clear it. */
export const LESSON_DISAPPROVALS_COLLECTION = "lessonPayoutDisapprovals";
/** Payout records an admin undid, each with why, who and when. */
export const UNDONE_PAYOUTS_COLLECTION = "teacherPayoutsUndone";

/** Money per currency, in minor units (agorot, cents). */
export type Amounts = Record<string, number>;

/** One settled lesson, reduced to what the scan needs. */
export interface PayoutLesson {
  /** The question's document id — what a disapproval is keyed by. */
  questionId?: string;
  teacherUid: string;
  endedAtMs: number;
  earningsCents: number;
  currency: string;
  minutes: number;
}

/** A recorded payout, reduced to what the scan needs. */
export interface PayoutRecordLite {
  id: string;
  teacherUid: string;
  /** Exclusive end of the paid period: midnight UTC on the 1st of the month
   *  after the last month paid. */
  periodEndMs: number;
  /** "yyyy-MM" of the last month paid. */
  throughMonth: string;
  paidAtMs: number | null;
  amounts: Amounts;
}

export interface UnpaidMonth {
  monthId: string;
  amounts: Amounts;
  lessonCount: number;
  minutes: number;
}

export type UnpaidFromSource = "lastPayout" | "accountCreated" | "firstLesson";

export interface TeacherUnpaid {
  teacherUid: string;
  /** Where the unpaid period starts — the end of the last payout, else when
   *  the account was created, else the first unpaid lesson. */
  fromMs: number | null;
  fromSource: UnpaidFromSource;
  lastPayout: PayoutRecordLite | null;
  amounts: Amounts;
  lessonCount: number;
  minutes: number;
  months: UnpaidMonth[];
}

/** Raised for input the admin can fix. The message is shown in the console. */
export class PayoutInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayoutInputError";
  }
}

const MONTH_ID = /^(\d{4})-(\d{2})$/;

function parseMonthId(id: string): { year: number; month: number } | null {
  const match = MONTH_ID.exec(id);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12 || year < 2000) return null;
  return { year, month };
}

/** The month before `now`, UTC, as "yyyy-MM" — what a scan on 4 December
 *  covers by default (November). */
export function previousMonthId(now: Date): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return month === 1 ? monthKey(year - 1, 12) : monthKey(year, month - 1);
}

/**
 * The period a scan covers: up to and including `throughMonth` (default: last
 * month). The month still in progress cannot be paid, since it is still
 * earning.
 */
export function payoutPeriodEnd(
  now: Date,
  throughMonth?: unknown
): { throughMonth: string; periodEndMs: number } {
  const requested =
    typeof throughMonth === "string" && throughMonth.trim() ? throughMonth.trim() : previousMonthId(now);
  const parsed = parseMonthId(requested);
  if (!parsed) throw new PayoutInputError(`Month must look like 2026-11, not "${requested}"`);

  const currentMonth = monthKey(now.getUTCFullYear(), now.getUTCMonth() + 1);
  if (requested >= currentMonth) {
    throw new PayoutInputError(`${requested} has not ended yet — choose ${previousMonthId(now)} or earlier`);
  }
  return {
    throughMonth: requested,
    // Date.UTC rolls month 12 → January of the next year.
    periodEndMs: Date.UTC(parsed.year, parsed.month, 1),
  };
}

/**
 * Epoch millis for a date in any shape the backend and apps write: a
 * Firestore Timestamp, a Date, epoch seconds or millis, or an ISO string.
 */
export function anyDateToMs(value: unknown): number | null {
  if (!value) return null;
  const ts = value as { toMillis?: () => number; toDate?: () => Date };
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.toDate === "function") return ts.toDate().getTime();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  const raw = value as { _seconds?: unknown; seconds?: unknown };
  const seconds = Number(raw._seconds ?? raw.seconds);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

/**
 * A completed question as a payable lesson, or null when it has nothing to
 * pay. Reads the same fields, the same way, as the teacher's earnings screen
 * (`summarizeCompletedQuestions` in ./earnings): `teacherEarnings` in major
 * units, ended at `endedAt`, else `completedAt`, else `finishedAt`.
 */
export function lessonFromQuestion(
  data: Record<string, unknown>,
  defaultCurrency: string,
  questionId = ""
): PayoutLesson | null {
  if (data.status !== "completed") return null;
  const teacherUid = typeof data.teacherUid === "string" ? data.teacherUid.trim() : "";
  if (!teacherUid) return null;

  const endedAtMs =
    anyDateToMs(data.endedAt) ?? anyDateToMs(data.completedAt) ?? anyDateToMs(data.finishedAt);
  if (endedAtMs === null) return null;

  const earnings = Number(data.teacherEarnings);
  const earningsCents = Number.isFinite(earnings) && earnings > 0 ? Math.round(earnings * 100) : 0;
  if (earningsCents === 0) return null;

  const currency =
    typeof data.currencyCode === "string" && data.currencyCode.trim()
      ? data.currencyCode.trim().toUpperCase()
      : defaultCurrency;

  const seconds = Math.floor(Number(data.durationSeconds));
  const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : 0;

  return { questionId, teacherUid, endedAtMs, earningsCents, currency, minutes };
}

export const DISAPPROVAL_REASONS = ["testing", "other"] as const;
export type DisapprovalReason = (typeof DISAPPROVAL_REASONS)[number];
export const DISAPPROVAL_NOTE_MAX = 500;

/**
 * Why a lesson is not paid: a testing question, or something else the admin
 * describes. "Other" needs the description; a testing question may carry one.
 */
export function parseDisapproval(input: unknown): { reason: DisapprovalReason; note: string } {
  const data = (input ?? {}) as Record<string, unknown>;
  const reason = typeof data.reason === "string" ? data.reason.trim().toLowerCase() : "";
  if (!(DISAPPROVAL_REASONS as readonly string[]).includes(reason)) {
    throw new PayoutInputError("Choose why the lesson is not paid");
  }
  const note = typeof data.note === "string" ? data.note.trim() : "";
  if (reason === "other" && !note) throw new PayoutInputError("Describe why the lesson is not paid");
  if (note.length > DISAPPROVAL_NOTE_MAX) throw new PayoutInputError("The reason is too long");
  return { reason: reason as DisapprovalReason, note };
}

export const PAYOUT_UNDO_REASONS = ["refund", "mistake", "other"] as const;
export type PayoutUndoReason = (typeof PAYOUT_UNDO_REASONS)[number];

/**
 * Why a recorded payout is undone: the money came back (a refund, a bounced
 * transfer), it was marked paid by mistake, or something else the admin
 * describes. "Other" needs the description; the others may carry one.
 */
export function parsePayoutUndo(input: unknown): { reason: PayoutUndoReason; note: string } {
  const data = (input ?? {}) as Record<string, unknown>;
  const reason = typeof data.reason === "string" ? data.reason.trim().toLowerCase() : "";
  if (!(PAYOUT_UNDO_REASONS as readonly string[]).includes(reason)) {
    throw new PayoutInputError("Choose why the payment is undone");
  }
  const note = typeof data.note === "string" ? data.note.trim() : "";
  if (reason === "other" && !note) throw new PayoutInputError("Describe why the payment is undone");
  if (note.length > DISAPPROVAL_NOTE_MAX) throw new PayoutInputError("The reason is too long");
  return { reason: reason as PayoutUndoReason, note };
}

/** Whether a lesson that ended at `endedAtMs` was in a period already paid —
 *  then its approval is settled history, and changing it would leave the log
 *  out of step with the lessons it paid for. */
export function isInPaidPeriod(endedAtMs: number, lastPayout: PayoutRecordLite | null): boolean {
  return lastPayout !== null && endedAtMs < lastPayout.periodEndMs;
}

function addAmount(amounts: Amounts, currency: string, cents: number): void {
  amounts[currency] = (amounts[currency] ?? 0) + cents;
}

/** Sum of every currency — only for ordering rows, never shown as money. */
export function amountsSortKey(amounts: Amounts): number {
  return Object.values(amounts).reduce((sum, cents) => sum + cents, 0);
}

/** The latest payout per teacher: the one paid furthest forward. */
export function latestPayoutByTeacher(payouts: PayoutRecordLite[]): Map<string, PayoutRecordLite> {
  const latest = new Map<string, PayoutRecordLite>();
  for (const payout of payouts) {
    const current = latest.get(payout.teacherUid);
    if (
      !current ||
      payout.periodEndMs > current.periodEndMs ||
      (payout.periodEndMs === current.periodEndMs && (payout.paidAtMs ?? 0) > (current.paidAtMs ?? 0))
    ) {
      latest.set(payout.teacherUid, payout);
    }
  }
  return latest;
}

/**
 * Whether a lesson that ended at `endedAtMs` belongs to the period
 * [`startMs`, `endMs`). A null start is open: a teacher never paid is owed
 * everything before the end. The one rule the scan, the lesson list behind a
 * row and the lesson list behind a log record all share, so their totals agree.
 */
export function inPayoutPeriod(endedAtMs: number, startMs: number | null, endMs: number): boolean {
  return endedAtMs < endMs && (startMs === null || endedAtMs >= startMs);
}

/**
 * What every teacher is owed for lessons that ended before `periodEndMs` and
 * after their last payout. Teachers owed nothing are left out. Sorted by
 * amount owed, largest first.
 */
export function summarizeUnpaidEarnings(input: {
  lessons: PayoutLesson[];
  payouts: PayoutRecordLite[];
  /** When each teacher's account was created, where known. */
  createdAtMs: Map<string, number | null>;
  periodEndMs: number;
}): TeacherUnpaid[] {
  const latest = latestPayoutByTeacher(input.payouts);
  const byTeacher = new Map<string, TeacherUnpaid & { monthMap: Map<string, UnpaidMonth>; firstLessonMs: number }>();

  for (const lesson of input.lessons) {
    const lastPayout = latest.get(lesson.teacherUid) ?? null;
    // Before the last payout's period closed, it was paid already.
    if (!inPayoutPeriod(lesson.endedAtMs, lastPayout?.periodEndMs ?? null, input.periodEndMs)) continue;

    let row = byTeacher.get(lesson.teacherUid);
    if (!row) {
      row = {
        teacherUid: lesson.teacherUid,
        fromMs: null,
        fromSource: "firstLesson",
        lastPayout,
        amounts: {},
        lessonCount: 0,
        minutes: 0,
        months: [],
        monthMap: new Map(),
        firstLessonMs: lesson.endedAtMs,
      };
      byTeacher.set(lesson.teacherUid, row);
    }

    addAmount(row.amounts, lesson.currency, lesson.earningsCents);
    row.lessonCount += 1;
    row.minutes += lesson.minutes;
    row.firstLessonMs = Math.min(row.firstLessonMs, lesson.endedAtMs);

    const ended = new Date(lesson.endedAtMs);
    const monthId = monthKey(ended.getUTCFullYear(), ended.getUTCMonth() + 1);
    let month = row.monthMap.get(monthId);
    if (!month) {
      month = { monthId, amounts: {}, lessonCount: 0, minutes: 0 };
      row.monthMap.set(monthId, month);
    }
    addAmount(month.amounts, lesson.currency, lesson.earningsCents);
    month.lessonCount += 1;
    month.minutes += lesson.minutes;
  }

  const result: TeacherUnpaid[] = [];
  for (const row of byTeacher.values()) {
    const { monthMap, firstLessonMs, ...summary } = row;
    if (summary.lastPayout) {
      summary.fromMs = summary.lastPayout.periodEndMs;
      summary.fromSource = "lastPayout";
    } else {
      const created = input.createdAtMs.get(summary.teacherUid) ?? null;
      // A creation date after the first lesson is a bad record, not a real
      // start: the lesson proves the account existed.
      if (created !== null && created <= firstLessonMs) {
        summary.fromMs = created;
        summary.fromSource = "accountCreated";
      } else {
        summary.fromMs = firstLessonMs;
        summary.fromSource = "firstLesson";
      }
    }
    summary.months = [...monthMap.values()].sort((a, b) => a.monthId.localeCompare(b.monthId));
    result.push(summary);
  }

  return result.sort((a, b) => amountsSortKey(b.amounts) - amountsSortKey(a.amounts));
}

const CURRENCY = /^[A-Z]{3}$/;
/** Well above any monthly payout; catches a misplaced decimal point. */
export const MAX_PAYOUT_MAJOR_UNITS = 1_000_000;

/**
 * The amounts an admin says they paid, `{ ILS: 1234.5 }` in major units, as
 * minor units. Every currency must be a 3-letter code and every amount a
 * non-negative number; at least one must be above zero.
 */
export function parsePaidAmounts(input: unknown): Amounts {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PayoutInputError("Enter the amount paid");
  }
  const amounts: Amounts = {};
  for (const [rawCurrency, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const currency = rawCurrency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) throw new PayoutInputError(`Unknown currency "${rawCurrency}"`);
    const value = typeof rawValue === "string" ? Number(rawValue.trim()) : Number(rawValue);
    if (rawValue === "" || rawValue === null || !Number.isFinite(value) || value < 0) {
      throw new PayoutInputError(`The ${currency} amount must be a number of 0 or more`);
    }
    if (value > MAX_PAYOUT_MAJOR_UNITS) {
      throw new PayoutInputError(`The ${currency} amount is too large`);
    }
    const cents = Math.round(value * 100);
    if (cents > 0) amounts[currency] = cents;
  }
  if (Object.keys(amounts).length === 0) throw new PayoutInputError("The amount paid must be above zero");
  return amounts;
}

/**
 * The day the money was sent, "yyyy-MM-dd", as midday UTC on that day — midday
 * so the date reads the same in Israel and in UTC. Cannot be in the future.
 */
export function parsePaidDate(input: unknown, now: Date): { paidDate: string; paidAtMs: number } {
  const text = typeof input === "string" ? input.trim() : "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw new PayoutInputError("Enter the date paid as yyyy-mm-dd");
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const paidAtMs = Date.UTC(year, month - 1, day, 12);
  const check = new Date(paidAtMs);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new PayoutInputError(`${text} is not a real date`);
  }
  if (year < 2024) throw new PayoutInputError("The date paid is too far in the past");
  // A day of slack: it is already tomorrow in Israel for part of the UTC day.
  if (paidAtMs > now.getTime() + 36 * 60 * 60 * 1000) {
    throw new PayoutInputError("The date paid cannot be in the future");
  }
  return { paidDate: text, paidAtMs };
}

export const PAYOUT_PAID_VIA = ["bank", "paypal", "bit", "other"] as const;
export type PayoutPaidVia = (typeof PAYOUT_PAID_VIA)[number];

export function parsePaidVia(input: unknown): PayoutPaidVia {
  const value = typeof input === "string" ? input.trim().toLowerCase() : "";
  if ((PAYOUT_PAID_VIA as readonly string[]).includes(value)) return value as PayoutPaidVia;
  throw new PayoutInputError("Choose how the payout was sent");
}

// ─── What the teacher sees of their payouts ──────────────────────────────────

/** A recorded payout as the teacher's own app shows it: when, how much, for
 *  which months, and where it went. The admin's note and reference, who
 *  recorded it, and the amount the scan computed stay in the console. */
export interface TeacherVisiblePayout {
  id: string;
  /** "yyyy-MM-dd", the day the money was sent. */
  paidDate: string;
  /** Minor units per currency. */
  amounts: Amounts;
  /** "yyyy-MM" months the payout covered, oldest first. */
  months: string[];
  /** The last month covered, "yyyy-MM". */
  throughMonth: string;
  paidVia: string;
  /** Masked destination, as stored when the payout was recorded. */
  payoutMethodSummary: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Payout log documents → the teacher's view of them, newest first. */
export function teacherVisiblePayouts(docs: Array<Record<string, unknown> & { id: string }>): TeacherVisiblePayout[] {
  const rows: Array<TeacherVisiblePayout & { sortMs: number }> = [];
  for (const doc of docs) {
    const throughMonth = str(doc.throughMonth);
    if (!/^\d{4}-\d{2}$/.test(throughMonth)) continue;
    const paidAtMs = anyDateToMs(doc.paidAt);
    const paidDate = /^\d{4}-\d{2}-\d{2}$/.test(str(doc.paidDate))
      ? str(doc.paidDate)
      : paidAtMs !== null
        ? new Date(paidAtMs).toISOString().slice(0, 10)
        : "";
    if (!paidDate) continue;

    const amounts: Amounts = {};
    const raw = doc.amounts && typeof doc.amounts === "object" ? (doc.amounts as Record<string, unknown>) : {};
    for (const [currency, cents] of Object.entries(raw)) {
      const value = Math.round(Number(cents));
      if (/^[A-Z]{3}$/.test(currency) && Number.isFinite(value) && value > 0) amounts[currency] = value;
    }
    const months = Array.isArray(doc.months)
      ? doc.months.filter((m): m is string => typeof m === "string" && /^\d{4}-\d{2}$/.test(m)).sort()
      : [];

    rows.push({
      id: doc.id,
      paidDate,
      amounts,
      months: months.length ? months : [throughMonth],
      throughMonth,
      paidVia: str(doc.paidVia),
      payoutMethodSummary: str(doc.payoutMethodSummary),
      sortMs: paidAtMs ?? Date.parse(`${paidDate}T12:00:00Z`),
    });
  }
  return rows
    .sort((a, b) => b.throughMonth.localeCompare(a.throughMonth) || b.sortMs - a.sortMs)
    .map(({ sortMs: _sortMs, ...row }) => row);
}

/**
 * The payout that paid for a month, or undefined while it is unpaid. Payout
 * periods follow each other with no gap, and the first starts at the account's
 * creation, so a month is paid by the earliest payout running through it or
 * later — even when that payout's month list skips it for having no lessons.
 */
export function payoutForMonth(monthId: string, payouts: TeacherVisiblePayout[]): TeacherVisiblePayout | undefined {
  let match: TeacherVisiblePayout | undefined;
  for (const payout of payouts) {
    if (payout.throughMonth >= monthId && (!match || payout.throughMonth < match.throughMonth)) match = payout;
  }
  return match;
}
