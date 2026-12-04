import * as admin from "firebase-admin";
admin.initializeApp();

// Auth lifecycle
export { onUserCreate } from "./users";
export { deleteAccount, deleteAnonymousAccount } from "./accountDeletion";

// Dispatch pipeline
export { dispatchQuestion, evaluateWave, questionWatchdog, onTeacherStatusChange } from "./dispatch";

// Question lifecycle (all callable — FR-B-010)
export {
  createQuestion,
  updateQuestion,
  cancelQuestion,
  acceptInvite,
  declineInvite,
  getQuestionStatus,
} from "./questions";

// Lesson lifecycle (all callable — FR-B-010)
export {
  startLesson,
  endLesson,
  forceEndLesson,
  endAbandonedLesson,
  onLessonConnectionLost,
  endLostLesson,
  rateTeacher,
} from "./lessons";

// Public online-teacher projection students can read
export {
  onTeacherPresenceStatusWritten,
  onTeacherPresenceSubjectsWritten,
  onTeacherPresenceBusyWritten,
  onTeacherProfileUpdated,
} from "./presence";

// Takes offline teachers whose app stopped sending keep-alives and who have no
// push token to be reached by instead
export { teacherKeepAliveWatchdog } from "./keepAlive";

// Once a minute: removes invite cards and searching questions whose search ended
export { staleQuestionSweep } from "./staleInvites";

// Platform statistics
export { onUserRoleChange } from "./stats";

// Sunday–Friday 09:00 Israel summary email; recipients set in the admin console
export { dailySummaryReport } from "./dailyReport";

// Demo tooling — simulated student questions (local AI service, or canned
// Remote Config messages when it is not running)
export { simulateDemoQuestion, demoStudentAutoReply } from "./demoStudent";

// Coupons
export { redeemCoupon } from "./coupons";

// Teacher rating aggregates (star average + review count)
export { teacherRatingSummary } from "./ratings";

// Teacher earnings, payout schedule and payout method
export {
  teacherEarningsSummary,
  updateTeacherPayoutMethod,
  verifyPayPalPayoutAccount,
} from "./earnings";

// Admin console: unpaid teacher earnings, the payout log, payout-account reminders
export {
  adminTeacherPayoutScan,
  adminRecordTeacherPayout,
  adminListTeacherPayouts,
  adminTeacherPayoutLessons,
  adminSetLessonDisapproval,
  adminDeleteTeacherPayout,
  adminSendPayoutMethodReminder,
  adminListPayoutNotices,
} from "./teacherPayouts";

// Welcome reward for a verified email, once per real mailbox
export { claimEmailReward } from "./emailRewards";
// Welcome minutes as soon as a student has an account, verified or not
export { onStudentSignup } from "./signupRewards";
export { sendVerificationEmail, verifyEmailLink } from "./emailVerification";

// Contact Us messages are emailed to the recipients in support-config.json
export { onContactRequestCreated } from "./contactSupport";

// Android pilot sign-ups from the website, and the "you can download" email
export { registerPilot, onPilotRegistrationUpdated } from "./pilot";

// Reporting and blocking teachers
export { reportTeacher, blockTeacher, unblockTeacher, listBlockedTeachers } from "./moderation";

// Shared email checking — used by the payout form and available to signup
export { validateEmailAddress } from "./emailValidation";

// Public, read-only status page (public/status.html)
export { publicLiveStatus } from "./publicStatus";

// Admin dashboard
export {
  adminDashboardStatus,
  adminLiveStatus,
  adminLiveDetails,
  adminRepairQuestionTimes,
  adminListUsers,
  adminSetDemoUsers,
  adminGetUserDetail,
  adminMutateUser,
  adminListQuestions,
  adminListLessons,
  adminListPricing,
  adminCreatePricing,
  adminListCoupons,
  adminCreateCoupon,
  adminDeleteCoupon,
  adminListPayments,
  adminListContactRequests,
  adminGetContactRequest,
  adminCreateSampleContactRequest,
  adminGetSupportSettings,
  adminSetSupportSettings,
  adminListSupportAgents,
  adminAddSupportAgent,
  adminRemoveSupportAgent,
  adminRespondToContactRequest,
  adminListPilotRegistrations,
  adminSetPilotStatus,
  adminListPendingTeachers,
  adminGetTeacherDocs,
  adminVerifyTeacher,
  adminSendTeacherMessage,
  adminSendInboxMessage,
  adminRecomputePlatformStats,
  adminRepublishOnlineTeachers,
  adminFindInactiveAnonymous,
  adminBulkDeleteUsers,
  adminDemoCleanupPreview,
  adminDemoCleanup,
  adminStaleLivePreview,
  adminCloseStaleLive,
  adminSendEmail,
  adminSendPush,
  adminCheckPushTokens,
  adminGetDailyReportSettings,
  adminSetDailyReportSettings,
  adminSendDailyReportNow,
} from "./admin";

// Payments — PayPal Checkout + Braintree (Apple Pay, Google Pay) + Tranzila (cards, Apple Pay, Google Pay)
export {
  createCheckoutSession,
  createPaymentSettingsSession,
  createApplePayCheckout,
  confirmApplePayPayment,
  createGooglePayCheckout,
  confirmGooglePayPayment,
  createPayPalVaultClientToken,
  savePayPalVault,
  removeSavedPayPal,
  chargeSavedPayPal,
  payCardCheckout,
  tranzilaCheckout,
  tranzilaCharge,
  tranzilaCheckoutStatus,
  tranzilaNotify,
  paypalSuccess,
  getPayPalWebConfig,
  capturePayPalOrder,
  getGooglePayWebConfig,
  paypalCancel,
  paypalWebhook,
  billingPage,
} from "./payments";
