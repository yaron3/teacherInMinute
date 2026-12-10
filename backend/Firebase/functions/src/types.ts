import { Timestamp } from "firebase-admin/firestore";

import { PayoutMethod } from "./payoutMethod";

// ─── Pricing / dispatch constants ───
// Per-minute pricing now lives in Remote Config (see pricing.ts); these
// constants remain only for dispatch sizing and connection-fee fallback.

// A Cloud Functions instance gets CPU in proportion to its memory, and the
// question path is almost entirely cold-start cost: at the 256MiB default,
// loading the module graph took ~4.4s before a single line of a handler ran.
// The extra memory buys ~3.5x the CPU, which is the only lever on cold starts
// short of paying for warm instances. It is close to free — these handlers
// finish in well under a second, and billing is memory x duration, so the
// shorter run largely pays for the bigger box.
export const HOT_PATH = { memory: "1GiB" as const };

export const WAVE_SIZES = [3, 5, 10] as const;
export const WAVE_TIMEOUT_SECONDS = 12;
/** How long a question searches when nothing says otherwise: the default of
 *  question_search_timeout_seconds (see ./questionLimits), and the life of a
 *  question with no `searchEndsAt` of its own, such as a demo question. */
export const INVITE_EXPIRY_SECONDS = 90;
/** A subject narrows the teachers a question goes to only while at least this
 *  many teachers who could take it now teach the subject. See subjectNarrows
 *  in ./scoring. */
export const MIN_SUBJECT_TEACHERS = 3;
export const HARD_CAP_MINUTES = 30;

// How long a teacher who accepted waits for the student to actually turn up
// before the lesson is written off. A student's app joins within seconds of
// seeing the acceptance, so this is generous; what it bounds is the case where
// the student is not there at all — their app was killed while searching, or
// they gave up before a teacher with a still-valid invite claimed the question.
// Nobody is charged for such a lesson, and clearing it is what ends the
// teacher's session, since the apps end when the live question node disappears.
export const ABANDONED_LESSON_GRACE_SECONDS = 120;

// How long the two apps have, from the teacher's acceptance, to both finish
// connecting. A lesson starts — and is billed — only once they have (see
// startLesson), so one still unstarted past this was abandoned mid-setup by
// apps that never ended it: both killed while connecting, say. It is written
// off like one the student never joined, since nothing else would end it: the
// hard cap is armed by the start too.
export const UNSTARTED_LESSON_TIMEOUT_SECONDS = 5 * 60;

// How long a side of a lesson that lost its connection has to come back. The
// other side is shown that it is reconnecting meanwhile. One that does not
// return in time has its lesson ended as of the moment its connection dropped
// — the lesson ends with the first side to go, whether it left or was cut off.
// See lessonPresence below, and endLostLesson in ./lessons.
export const LESSON_RECONNECT_GRACE_SECONDS = 30;

// How long a teacher's busy mark is believed without anything clearing it.
// Every way a session ends clears it, and the longest a session can run is the
// hard cap, so a mark older than that plus a margin is one whose clear was
// lost. Past it the teacher is treated as free, so a missed clear costs them
// at most this long out of the pool rather than every question from then on.
export const BUSY_STALE_AFTER_MINUTES = HARD_CAP_MINUTES + 15;

// How long a teacher's app can go without a keep-alive before it is taken to
// be gone. The app sends one a minute while the teacher is online, so this is
// three missed in a row rather than one late write. See ./keepAlive.
export const KEEPALIVE_TIMEOUT_SECONDS = 3 * 60;
export const CONNECTION_FEE_CENTS = 50;
// A lesson shorter than this is free; from it on, its first minute is charged.
// See billedMinutes in ./billing.
export const MIN_BILLABLE_SECONDS = 30;
export const ROUND_UP_SECONDS = 30;

// ─── RTDB — teachers/{uid} ────────────────────────────────────────────────────
//
// Written by the mobile app (goOnline / profile update).
// Dispatcher reads this collection to find eligible online teachers.

/**
 * The notifications a user chose in Settings → Notifications, written by the
 * app to `users/{uid}/notificationPreferences` and, for a teacher, to
 * `teachers/{uid}/notificationPreferences` as well. A choice that is absent is
 * on: older apps never write these, and their users keep every notification.
 *
 *   incomingMessages  what the lesson flow sends: a teacher's question invites,
 *                     a student's "teacher found" and "no teacher available"
 *   announcements     what the admin console sends
 */
export interface NotificationPreferences {
  incomingMessages?: boolean;
  announcements?: boolean;
}

export interface TeacherRecord {
  status: "online" | "offline";
  /** What the teacher asked for, as opposed to `status`, which ./keepAlive
   *  also writes when their app goes silent. Written only when they work the
   *  availability toggle. */
  availability?: "available" | "dnd";
  subjects: string[];       // ["algebra", "geometry", ...]
  /** 0–5, and absent until a student has actually rated them. Written by the
   *  backend alone — `rateTeacher` mirrors it here and presence stamps it when
   *  a teacher comes online — so it cannot be set by the app that benefits
   *  from it. Absent means unrated, which ./scoring reads as a prior rather
   *  than as zero. */
  ratingAvg?: number;
  /** How many ratings `ratingAvg` is the mean of. */
  ratingCount?: number;
  /** 0–1. Absent until there is anything to measure. */
  acceptRate?: number;
  /** Unix ms. Android writes it; iOS does not, so absence means "unknown",
   *  not "idle". */
  lastActiveAt?: number;
  /** Unix ms of the app's latest keep-alive, on the server's clock (the
   *  database rules refuse any other). Written as the teacher goes online and
   *  then once a minute while the app runs. Absent on app versions from before
   *  the keep-alive, which are judged on `status` alone. See ./keepAlive. */
  lastSeenAt?: number;
  fcmToken?: string;        // registered by the app on login
  /** The teacher's choices in Settings → Notifications, mirrored here so
   *  dispatch reads them with the record it already has. See ./fcm. */
  notificationPreferences?: NotificationPreferences;
  displayName: string;
  /** Set by the backend alone while the teacher is in a session — from the
   *  moment they accept a question until it ends however it ends — and absent
   *  otherwise. A busy teacher stays online but is not sent questions. See
   *  ./busy. */
  busy?: TeacherBusy;
  photoUrl?: string;
}

export interface TeacherBusy {
  /** The question whose session the teacher is in. */
  questionId: string;
  /** Unix ms the session was claimed. */
  since: number;
}

// ─── RTDB — lessonPresence/{qid}/{role} ──────────────────────────────────────
//
// Written by each side's app while its lesson runs, under "student" or
// "teacher". Kept beside the question node rather than in it: a disconnect
// handler can fire after the lesson has ended, and it must not bring the
// question node back. Removed with the question node when the lesson ends.

export type LessonRole = "student" | "teacher";

export interface LessonSidePresence {
  /** One entry per live connection of this side's app. Each connection's
   *  disconnect handler removes its own entry, so the side is connected while
   *  any remain — including while an old connection's handler is still to
   *  fire after the app has already reconnected. */
  connections?: Record<string, true>;
  /** Unix ms, server clock, of this side's connection last dropping. Written by
   *  the disconnect handler; only meaningful while no connection remains. */
  lostAt?: number;
  /** Unix ms, server clock, of this side's app last saying it is still there.
   *  Restamped every few seconds, so the other side notices an app that went
   *  silent without the server having seen its connection drop. Absent from
   *  apps from before it existed. */
  beatAt?: number;
  /** Unix ms, server clock, of this side leaving the lesson on purpose. */
  leftAt?: number;
}

// ─── Firestore — questions/{qid} ─────────────────────────────────────────────

export type QuestionStatus =
  | "searching"
  | "accepted"
  | "in_progress"
  | "completed"
  | "cancelled"
  | "unanswered";

export type ConversationType = "text" | "audio" | "video";
export const CONVERSATION_TYPES: ConversationType[] = ["text", "audio", "video"];
export const DEFAULT_CONVERSATION_TYPE: ConversationType = "text";

/** The subjects a question can be put in. ANY_TOPIC (see ./scoring) is the
 *  other value a question can have: the camera home asks without one, and
 *  the student names the subject while the search runs. */
export const QUESTION_TOPICS = [
  "algebra",
  "geometry",
  "trigonometry",
  "calculus",
  "statistics",
  "arithmetic",
] as const;

/** Why the student is stuck, as they tell it while the search runs. Invited
 *  teachers are shown it on the question's card. */
export type QuestionStruggle = "cant_solve" | "different_results" | "repeating_mistake" | "other";
export const QUESTION_STRUGGLES: QuestionStruggle[] = [
  "cant_solve",
  "different_results",
  "repeating_mistake",
  "other",
];

export interface QuestionDoc {
  studentUid: string;
  studentName?: string;       // snapshot of the student's name at question creation
  studentImageURL?: string;   // snapshot of the student's shared profile image (respects privacy setting)
  topic: string;             // one of QUESTION_TOPICS, or ANY_TOPIC
  /** Why the student is stuck, once they have said. See updateQuestion. */
  struggle?: QuestionStruggle;
  text: string;
  photoUrls: string[];
  voiceMemoUrl?: string;
  conversationType: ConversationType;
  status: QuestionStatus;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** When the search gives up: `createdAt` plus the search timeout the
   *  question was asked under. Every invite can be accepted until then, and
   *  the watchdog ends the search then. Absent on a demo question, and on one
   *  from before it, which search for INVITE_EXPIRY_SECONDS. */
  searchEndsAt?: Timestamp;
  dispatchWave: number;      // wave currently being evaluated (1 | 2 | 3)
  alreadyInvited: string[];  // all teacher UIDs invited across all waves
  /** Asked while Remote Config's use_wave_question was false: wave 1 goes to
   *  every eligible teacher at once, no later waves follow, and a teacher who
   *  comes online is backfilled without a wave-size cap. Absent means waves. */
  sendToAll?: boolean;
  /** Teachers the student had blocked when asking, copied here by
   *  createQuestion so dispatch never invites them (see moderation.ts). */
  blockedTeachers?: string[];
  acceptedByTeacher?: string;
  acceptedAt?: Timestamp;
  startedAt?: Timestamp;
  endedAt?: Timestamp;
  billedSeconds?: number;
  totalCents?: number;
  endedBy?: "student" | "teacher" | "system";
  /** Why a question ended other than by someone leaving it: without a lesson
   *  being taught (`cancelled_while_connecting`, `never_started`,
   *  `student_never_joined`), or with `endedBy`'s connection lost for good
   *  (`connection_lost`). */
  endedReason?: string;
  lessonId?: string;
  /** Participants whose app has reported it finished connecting. An app that
   *  reports this has the lesson start only once both participants are here —
   *  see startLesson in ./lessons. */
  readyParticipants?: string[];
  /** Written by the demo-student service — a simulated question, not a real one. */
  isDemo?: boolean;
  /** The teacher who asked for the simulation; the only one invited to it. */
  demoTeacherUid?: string;
  /** Simulated without the local AI service — replies come from Remote Config. */
  demoFallback?: boolean;
  /** Asked by a student marked as a demo user (`users/{uid}.isDemoUser`, see
   *  ./demoUsers), stamped by createQuestion. Dispatch invites only demo
   *  teachers to it, so a demo question never pages or bills a real teacher.
   *  Unrelated to `isDemo`, which marks a question the demo-student service
   *  simulated. */
  askedByDemoUser?: boolean;
}

// ─── Firestore — questions/{qid}/invites/{tid} ───────────────────────────────

/** `withdrawn`: the teacher accepted a different question while this invite was
 *  still pending, so the backend took it back and gave the slot to someone else. */
export type InviteResponse = "pending" | "accept" | "decline" | "timeout" | "withdrawn";

export interface DispatchInviteDoc {
  teacherUid: string;
  questionId: string;
  sentAt: Timestamp;
  expiresAt: Timestamp;
  response: InviteResponse;
  wave: number;
  conversationType: ConversationType;
}

// ─── Firestore — lessons/{lid} ───────────────────────────────────────────────

export type LessonStatus = "in_progress" | "completed";

export interface LessonDoc {
  questionId: string;
  studentUid: string;
  teacherUid: string;
  startedAt: Timestamp;
  hardCapAt: Timestamp;         // startedAt + 30 min — Cloud Task fires here
  endedAt?: Timestamp;
  billedSeconds?: number;
  baseRatePerMinCents: number;
  connectionFeeCents: number;
  // Currency-aware pricing snapshot — frozen at startLesson so RC changes
  // mid-lesson do not retroactively alter the price.
  currencyCode: string;          // e.g. "ILS", "USD"
  pricePerMinute: number;        // in major units of currencyCode
  teacherShare: number;          // 0–1, e.g. 0.75
  /** What the teacher is paid per billed minute, in major units of
   *  `currencyCode`. Absent on a lesson started before fixed rates. */
  teacherRatePerMinute?: number;
  exchangeRateToUsd: number;     // multiplicative rate USD → currencyCode
  totalCents?: number;
  /** Settled at endLesson, in major units of `currencyCode` (not cents). */
  cost?: number;
  /** The teacher's share of `cost`, also in major units. */
  teacherEarnings?: number;
  status: LessonStatus;
  liveKitRoom: string;          // "lesson_<questionId>"
  liveKitTokenExpiry: Timestamp;
  endedBy?: "student" | "teacher" | "system";
  /** Inherited from the question — a lesson taught to the simulated demo student. */
  isDemo?: boolean;
}

// ─── Firestore — pricing/{pricingOptionId} ────────────────────────────────────

export type PlanType = "pay_as_you_go" | "unlimited_week" | "unlimited_month" | "unlimited_year";

export interface PricingDoc {
  name: string;
  priceCents: number;
  currency: string;
  type: PlanType;
  minutes?: number;          // minutes granted on purchase (primary field)
  minutesGranted?: number;   // legacy alias for minutes
  description?: string;
  isHighlighted?: boolean;
  sortOrder?: number;
  active?: boolean;
}

// ─── Firestore — paymentCheckouts/{checkoutId} ───────────────────────────────

export type CheckoutStatus =
  | "created"
  | "paypal_created"
  /** Card checkout routed to Tranzila, waiting for the buyer's card. */
  | "tranzila_created"
  /** A Tranzila debit is in flight, or its outcome is unknown — never retried
   *  automatically, since the card may already have been charged. */
  | "tranzila_charging"
  | "completed"
  | "cancelled";

export interface PaymentCheckoutDoc {
  uid: string;
  packageId: string;
  packageType?: PlanType;
  priceCents: number;
  currency: string;
  minutes: number;
  status: CheckoutStatus;
  createdAt: Timestamp;
  updatedAt?: Timestamp;
  paypalOrderId: string | null;
  approvalUrl?: string;
  completedAt?: Timestamp;
  paypalCaptureId?: string;
  braintreeTransactionId?: string;
  tranzilaTransactionId?: string;
  tranzilaAuthNumber?: string;
  /** Latest handshake token minted for this checkout's Tranzila page. */
  tranzilaThtk?: string;
  /** Wallet the buyer picked, e.g. "apple_pay", "credit_card". Undefined means default PayPal flow. */
  paymentMethod?: string;
  /** For a checkout opened by the web client: the page to come back to when
   *  the payment pages finish, instead of the app's `teacherminute://` link.
   *  Always one of the project's own Hosting origins (allowedWebReturnUrl). */
  webReturnUrl?: string;
}

// ─── Firestore — users/{uid} ─────────────────────────────────────────────────

export interface UserDoc {
  remainingMinutes: number;  // students: minutes available to use
  totalMinutes: number;      // teachers: cumulative minutes taught
  questions?: string[];
  currency?: string;         // ISO 4217 code; controls pricing for students and display for teachers
  /** A student's vaulted PayPal account (see ./braintree.ts), for one-tap
   *  future purchases without a PayPal login redirect. Unrelated to
   *  `paypalEmail` below, which is a teacher's payout destination. */
  savedPayPal?: {
    paymentMethodToken: string;
    email: string;
    updatedAt: Timestamp;
  };
  paypalEmail?: string;       // teachers: PayPal payout destination
  /** Teachers: where the monthly payout is sent — a bank account, Bit, or
   *  PayPal. Written only by `updateTeacherPayoutMethod`, which validates the
   *  fields required for the chosen type (see ./payoutMethod). */
  payoutMethod?: PayoutMethod & { updatedAt: Timestamp };
}

// ─── Firestore — coupons/{couponId} ──────────────────────────────────────────

export interface CouponDoc {
  price: number;            // price amount (e.g. USD)
  numberOfMinutes: number;
  createdAt: Timestamp;
  activatedAt?: Timestamp;  // set when redeemed
  studentUserId: string;    // the student this coupon is for
  createdBy: string;        // display name of the creator
}

// ─── Firestore — users/{uid}/purchases/{purchaseId} ───────────────────────────

export type PurchaseStatus = "active" | "expired" | "refunded";

export interface PurchaseDoc {
  pricingOptionId: string;
  provider: "paypal" | "braintree" | "tranzila";
  amountCents: number;
  currency: string;
  type: PlanType;
  status: PurchaseStatus;
  purchasedAt: Timestamp;
  expiresAt?: Timestamp;
  updatedAt?: Timestamp;
  minutesPurchased?: number;
  minutesRemaining?: number;
  minutesUsed?: number;
}
