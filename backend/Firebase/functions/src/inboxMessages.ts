// ─── Inbox messages ──────────────────────────────────────────────────────────
//
// What the apps' bell lists: `users/{uid}/incomingMessages`, until now written
// only from the admin panel. Signing up, the verification email and the
// welcome rewards each leave one here too (IT-51), so a user who dismissed a
// dialog, or never saw one, can still read what happened to their account.
//
// The writers below run where the language the user reads in is not always
// known (the sign-up reward is granted by a Firestore trigger), so every
// message carries both languages: `title` / `text` in English, as the admin
// panel's messages do, and `titleHe` / `textHe`, which the app shows instead
// when it is in Hebrew.
//
// Each kind has a fixed document id, so a message is never listed twice: a
// resent verification email replaces the earlier note, and a reward can only
// be granted once anyway.

import { Timestamp } from "firebase-admin/firestore";

import type { RewardRole } from "./emailRewards";
import type { PayoutMethod } from "./payoutMethod";
import { findBankByCode } from "./israeliBanks";

export interface InboxMessage {
  title: string;
  text: string;
  titleHe: string;
  textHe: string;
}

export const INBOX_COLLECTION = "incomingMessages";

/** Fixed ids, one per kind of message. */
export const INBOX_MESSAGE_IDS = {
  verificationSent: "account-verification-email",
  emailReward: "account-email-reward",
  signupMinutes: "account-signup-minutes",
} as const;

/** The stored document: the message, when it was written, and what it is. */
export function inboxDocument(kind: keyof typeof INBOX_MESSAGE_IDS, message: InboxMessage): Record<string, unknown> {
  return { ...message, kind, createdAt: Timestamp.now() };
}

function percent(share: number): number {
  return Math.round(share * 100);
}

/**
 * Written as the verification email goes out: the account exists, where the
 * link was sent, and what verifying unlocks while the offer still stands.
 */
export function verificationSentMessage(
  role: RewardRole,
  email: string,
  reward: { studentMinutes: number; teacherShare: number; teacherBonusMinutes: number } | undefined
): InboxMessage {
  let rewardEn = "";
  let rewardHe = "";
  if (reward && role === "teacher" && reward.teacherBonusMinutes > 0) {
    const p = percent(reward.teacherShare);
    rewardEn = ` Verify it to keep ${p}% of your earnings for your first ${reward.teacherBonusMinutes} minutes of teaching.`;
    rewardHe = ` אמת/י אותו וקבל/י ${p}% מההכנסות על ${reward.teacherBonusMinutes} דקות ההוראה הראשונות שלך.`;
  } else if (reward && role === "student" && reward.studentMinutes > 0) {
    rewardEn = ` Verify it to get ${reward.studentMinutes} free minutes.`;
    rewardHe = ` אמת/י אותו וקבל/י ${reward.studentMinutes} דקות חינם.`;
  }
  return {
    title: "Your account is ready",
    text: `We sent a verification link to ${email}. Open it on this phone to verify your email address.${rewardEn}`,
    titleHe: "החשבון שלך מוכן",
    textHe: `שלחנו קישור אימות אל ${email}. פתח/י אותו בטלפון הזה כדי לאמת את כתובת המייל.${rewardHe}`,
  };
}

/** Written as the verified-email reward is granted. */
export function emailRewardMessage(
  role: RewardRole,
  reward: { studentMinutes: number; teacherShare: number; teacherBonusMinutes: number }
): InboxMessage {
  if (role === "teacher") {
    const p = percent(reward.teacherShare);
    return {
      title: "Welcome bonus unlocked",
      text: `Your email address is verified. You keep ${p}% of your earnings for your next ${reward.teacherBonusMinutes} minutes of teaching.`,
      titleHe: "בונוס ההצטרפות הופעל",
      textHe: `כתובת המייל שלך אומתה. את/ה מקבל/ת ${p}% מההכנסות על ${reward.teacherBonusMinutes} דקות ההוראה הבאות שלך.`,
    };
  }
  return {
    title: `${reward.studentMinutes} free minutes added`,
    text: `Your email address is verified, and ${reward.studentMinutes} free minutes were added to your account. Enjoy your first lessons!`,
    titleHe: `נוספו ${reward.studentMinutes} דקות חינם`,
    textHe: `כתובת המייל שלך אומתה, ו-${reward.studentMinutes} דקות חינם נוספו לחשבון שלך. תהנה/י מהשיעורים הראשונים!`,
  };
}

/** Written as a new student's sign-up minutes are granted. */
export function signupMinutesMessage(minutes: number): InboxMessage {
  return {
    title: `${minutes} free minutes added`,
    text: `Welcome! ${minutes} free minutes were added to your account for signing up.`,
    titleHe: `נוספו ${minutes} דקות חינם`,
    textHe: `ברוך/ה הבא/ה! ${minutes} דקות חינם נוספו לחשבון שלך על ההרשמה.`,
  };
}

// ─── Payout sent ─────────────────────────────────────────────────────────────

/** One message per payout, so recording it again (after an undo) replaces it
 *  and removing the payout can remove its message. */
export function payoutInboxId(payoutId: string): string {
  return `payout-${payoutId}`;
}

export interface PayoutSentInput {
  /** Minor units per currency. */
  amounts: Record<string, number>;
  /** "yyyy-MM" months the payout covered. */
  months: string[];
  throughMonth: string;
  /** "yyyy-MM-dd", the day it was sent. */
  paidDate: string;
  /** Where it went, when known: only passed when it was sent to the method on
   *  file, so the message never names an account the money did not go to. */
  method: PayoutMethod | null;
}

export interface PayoutSentMessage {
  inbox: InboxMessage;
  /** A shorter text for the push, in the language the teacher's app runs in. */
  push: { en: { title: string; body: string }; he: { title: string; body: string } };
}

type Lang = "en" | "he";
const LOCALES: Record<Lang, string> = { en: "en-GB", he: "he-IL" };

function moneyText(amounts: Record<string, number>, lang: Lang): string {
  const entries = Object.entries(amounts).filter(([, cents]) => cents > 0);
  return entries
    .map(([currency, cents]) =>
      new Intl.NumberFormat(LOCALES[lang], { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)
    )
    .join(" + ");
}

function monthLabel(monthId: string, lang: Lang): string {
  const [year, month] = monthId.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(LOCALES[lang], { month: "long", year: "numeric", timeZone: "UTC" });
}

function dayLabel(isoDay: string, lang: Lang): string {
  return new Date(`${isoDay}T12:00:00Z`).toLocaleDateString(LOCALES[lang], { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function destinationText(method: PayoutMethod | null, lang: Lang): string {
  if (!method) return "";
  if (method.type === "bank") {
    const name = lang === "he" ? findBankByCode(method.bankCode)?.nameHe ?? method.bankName : method.bankName;
    return `${name} ••••${method.accountNumber.slice(-4)}`;
  }
  if (method.type === "bit") return `Bit ${method.phone}`;
  return `PayPal ${method.email}`;
}

/** Written as an admin records a payout (adminRecordTeacherPayout). */
export function payoutSentMessage(input: PayoutSentInput): PayoutSentMessage {
  const months = (input.months.length ? input.months : [input.throughMonth]).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
  const [first, last] = [months[0], months[months.length - 1]];

  const amountEn = moneyText(input.amounts, "en");
  const amountHe = moneyText(input.amounts, "he");
  const periodEn = months.length > 1 ? `from ${monthLabel(first, "en")} to ${monthLabel(last, "en")}` : `in ${monthLabel(first, "en")}`;
  const periodHe = months.length > 1 ? `בחודשים ${monthLabel(first, "he")} – ${monthLabel(last, "he")}` : `בחודש ${monthLabel(first, "he")}`;
  const toEn = destinationText(input.method, "en");
  const toHe = destinationText(input.method, "he");
  const titleEn = `Payment sent: ${amountEn}`;
  const titleHe = `התשלום נשלח: ${amountHe}`;

  return {
    inbox: {
      title: titleEn,
      text:
        `We sent you ${amountEn} for your teaching ${periodEn}, on ${dayLabel(input.paidDate, "en")}` +
        `${toEn ? `, to ${toEn}` : ""}. It may take a few business days to reach your account.`,
      titleHe,
      textHe:
        `שלחנו לך ${amountHe} עבור ההוראה ${periodHe}, בתאריך ${dayLabel(input.paidDate, "he")}` +
        `${toHe ? `, אל ${toHe}` : ""}. ייתכן שיעברו כמה ימי עסקים עד שהכסף יגיע לחשבון.`,
    },
    push: {
      en: { title: titleEn, body: `For your teaching ${periodEn}. It's on its way${toEn ? ` to ${toEn}` : ""}.` },
      he: { title: titleHe, body: `עבור ההוראה ${periodHe}. הכסף בדרך${toHe ? ` אל ${toHe}` : ""}.` },
    },
  };
}

// ─── Payout details missing ──────────────────────────────────────────────────

/** One per teacher: a new reminder replaces the last (and shows as unread
 *  again), and adding a payout method removes it. */
export const PAYOUT_METHOD_REMINDER_INBOX_ID = "payout-method-reminder";

/** Sent with the admin console's "no payout account" email
 *  (adminSendPayoutMethodReminder): money is waiting, and where to add the
 *  details that let it be sent. */
export function payoutMethodReminderMessage(input: { amounts: Record<string, number>; months: string[] }): PayoutSentMessage {
  const months = input.months.filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
  const [first, last] = [months[0], months[months.length - 1]];
  const amountEn = moneyText(input.amounts, "en");
  const amountHe = moneyText(input.amounts, "he");
  const periodEn = !first ? "" : months.length > 1
    ? ` from ${monthLabel(first, "en")} to ${monthLabel(last, "en")}`
    : ` in ${monthLabel(first, "en")}`;
  const periodHe = !first ? "" : months.length > 1
    ? ` בחודשים ${monthLabel(first, "he")} – ${monthLabel(last, "he")}`
    : ` בחודש ${monthLabel(first, "he")}`;
  const waitingEn = amountEn ? `You have ${amountEn} waiting for your teaching${periodEn}` : "You have earnings waiting";
  const waitingHe = amountHe ? `מחכים לך ${amountHe} עבור ההוראה${periodHe}` : "מחכה לך תשלום על ההוראה";

  return {
    inbox: {
      title: "Add your payout details to get paid",
      text:
        `${waitingEn}, but we don't have an account to send it to yet. ` +
        "Open Settings → Teacher Payout Settings and add a bank account, Bit or PayPal, and we'll send your payment.",
      titleHe: "הוסף/י פרטי תשלום כדי לקבל את הכסף",
      textHe:
        `${waitingHe}, אבל עדיין אין לנו חשבון להעביר אליו את הכסף. ` +
        "פתח/י הגדרות ← הגדרות תשלום למורה והוסף/י חשבון בנק, Bit או PayPal, ונשלח לך את התשלום.",
    },
    push: {
      en: {
        title: amountEn ? `${amountEn} is waiting for you` : "A payment is waiting for you",
        body: "Add a bank account, Bit or PayPal in Settings → Teacher Payout Settings so we can send it.",
      },
      he: {
        title: amountHe ? `${amountHe} מחכים לך` : "מחכה לך תשלום",
        body: "הוסף/י חשבון בנק, Bit או PayPal בהגדרות ← הגדרות תשלום למורה כדי שנוכל להעביר את הכסף.",
      },
    },
  };
}
