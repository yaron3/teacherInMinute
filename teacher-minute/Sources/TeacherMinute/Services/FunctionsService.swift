//
//  FunctionsService.swift
//  teacher-minute
//
// Calls Firebase Cloud Functions (callable) via raw HTTPS.
// Works on both iOS and Android through SkipFoundation's URLSession.
//
// Callable protocol:
//   POST https://{region}-{projectId}.cloudfunctions.net/{functionName}

//   Headers: Content-Type: application/json
//            Authorization: Bearer {firebaseIdToken}
//   Body:    { "data": { ... } }
//   Success: { "result": { ... } }
//   Error:   { "error": { "message": "...", "status": "..." } }

import Foundation

#if !os(Android)
import FirebaseAuth
import FirebaseCore
#else
import SkipBridge
import SkipFirebaseAuth
import SkipFirebaseCore
#endif

// MARK: - Project

/// The Firebase project this build talks to, as its config file names it.
enum FirebaseProject {
  static let stagingID = "teacher-in-a-moment-staging"

  /// True for a build pointed at staging (a Debug build, or
  /// `TIM_FIREBASE_ENV=Staging`) — see STAGING.md.
  static var isStaging: Bool {
    FirebaseApp.app()?.options.projectID == stagingID
  }
}

// MARK: - Errors

/// The machine-readable half of a callable's error, from `error.details`.
///
/// The `message` a function throws is English and written for a log; anything
/// the app has to *act* on — show its own localized copy for, fill a number
/// into — travels here instead, where it can be switched on safely.
struct ServerErrorDetails: Sendable, Equatable {
  /// Stable identifier for why the call was refused, e.g. `question_too_long`.
  let reason: String
  /// The limit `reason` refers to, when it names one. Sent by the backend so
  /// the app never has to keep its own copy of a number Remote Config owns.
  let limit: Int?
  /// Which allowance ran out — "minute" or "hour" — for a refusal that names
  /// one.
  let scope: String?
  /// How long until the same call is worth making again.
  let retryAfterSeconds: Int?

  init?(_ raw: [String: Any]?) {
    guard let reason = raw?["reason"] as? String, !reason.isEmpty else { return nil }
    self.reason = reason
    self.limit = Self.intValue(raw?["limit"])
    self.scope = raw?["scope"] as? String
    self.retryAfterSeconds = Self.intValue(raw?["retryAfterSeconds"])
  }

  /// JSON numbers arrive as `Int` or `Double` depending on the platform's
  /// deserializer, and as a string from a backend that quoted them.
  private static func intValue(_ value: Any?) -> Int? {
    if let int = value as? Int { return int }
    if let double = value as? Double { return Int(double) }
    if let string = value as? String { return Int(string) }
    return nil
  }
}

extension ServerErrorDetails {
  /// `createQuestion` refused the text for exceeding the published length
  /// limit; `limit` carries that limit.
  static let questionTooLong = "question_too_long"

  /// `createQuestion` refused because the student has asked too often;
  /// `scope` names the allowance and `retryAfterSeconds` says how long.
  static let rateLimited = "rate_limited"

  /// `acceptInvite` refused because the student cancelled the question first.
  static let questionCancelled = "question_cancelled"

  /// `acceptInvite` refused because another teacher took the question, or
  /// this teacher's invite expired or was withdrawn.
  static let questionUnavailable = "question_unavailable"

  /// The value `scope` carries when it is the hourly allowance.
  static let hourScope = "hour"
}

enum FunctionsError: Error {
  case notSignedIn
  case httpError(statusCode: Int)
  case serverError(message: String, status: String, details: ServerErrorDetails? = nil)
  case decodingError(function: String? = nil, response: String? = nil)
}

extension FunctionsError: LocalizedError {
  var errorDescription: String? {
    switch self {
    case .notSignedIn:
      "Not signed in"
    case .httpError(let statusCode):
      "HTTP error \(statusCode)"
    case .serverError(let message, let status, _):
      "\(status): \(message)"
    case .decodingError(let function, let response):
      "Could not decode \(function ?? "function") response. \(response ?? "")"
    }
  }
}

// MARK: - Call result

struct AcceptInviteResult {
  let liveKitRoom: String?
  let liveKitToken: String?
  let studentId: String?
  let questionId: String?
}

/// What `startLesson` answered. `started` stays false until both participants
/// have finished connecting; `lessonId` is empty until then.
struct StartLessonResult {
  let lessonId: String
  let started: Bool
}

/// What `endLesson` answered: the lesson's time as the backend settled it, as
/// of the first side to go. Both apps are told the same, whichever of them
/// ended it. Nil for a lesson that never started, and from a backend that
/// predates it.
struct EndLessonResult {
  /// How long the lesson ran, to the second, holds excluded.
  let lessonSeconds: Int?
  /// `lessonSeconds` rounded to the minutes billed, in seconds.
  let billedSeconds: Int?
}

struct CreateQuestionResult {
  let questionId: String
  /// The student's LiveKit room and token for an audio or video question,
  /// minted with it so the lesson can connect the moment a teacher accepts.
  /// Absent for a text question, and from a backend that predates this.
  let liveKitRoom: String?
  let liveKitToken: String?
  /// How long the backend keeps the question searching, in seconds, from
  /// `question_search_timeout_seconds`. Absent from a backend that predates it.
  var searchTimeoutSeconds: Int? = nil
}

struct QuestionStatusResult {
  let status: String
  let liveKitRoom: String?
  let liveKitToken: String?
  let questionId: String?
  let aiAnswer: String?
  let aiAnswered: Bool
}

struct CheckoutSessionResult {
  let checkoutURL: URL
  /// The PayPal order behind a plain PayPal checkout, and our checkout doc,
  /// for approving it in the native SDK and capturing it afterwards. Absent
  /// for the wallet and card flows, which only have a URL.
  var checkoutID: String? = nil
  var orderID: String? = nil
}

/// What the native PayPal SDK is configured with. `merchantID` is empty until
/// the backend has PAYPAL_MERCHANT_ID; the SDK cannot run without it.
struct PayPalSDKConfig {
  let clientID: String
  let isLive: Bool
  let merchantID: String
}

struct ApplePayCheckoutSession {
  let checkoutId: String
  /// Set when the backend runs Apple Pay through Tranzila: the wallet pays on
  /// this hosted page in the browser, and the remaining fields are unused.
  var hostedCheckoutURL: URL? = nil
  let clientToken: String
  let amountCents: Int
  let currency: String
  let label: String
}

struct GooglePayCheckoutSession {
  let checkoutId: String
  /// Set when the backend runs Google Pay through Tranzila: the wallet pays on
  /// this hosted page in the browser, and the remaining fields are unused.
  var hostedCheckoutURL: URL? = nil
  let clientToken: String
  let amountCents: Int
  let currency: String
  let label: String
  /// Google's wallet environment — "TEST" or "PRODUCTION", tracking the
  /// backend's Braintree environment.
  let environment: String
  let merchantName: String
  let countryCode: String
}

struct EmailValidationResult {
  /// Trimmed and lowercased by the backend — store this, not what was typed.
  let email: String
  let isValid: Bool
  /// Why it was rejected, ready to show. Nil when the address is usable.
  let message: String?
}

struct PaymentSettingsSessionResult {
  let settingsURL: URL
}

struct PayPalVaultClientTokenResult {
  let clientToken: String
}

struct RedeemCouponResult {
  let minutesAdded: Int
}

/// Outcome of a demo simulation request.
/// `mode` is "local" when the laptop service will write the question with the
/// local AI model, "fallback" when the backend already created one from the
/// Remote Config message.
struct SimulateDemoQuestionResult {
  let mode: String
  let requestId: String
  let questionId: String
  let questionText: String

  var usedLocalAI: Bool { mode == "local" }
}

/// What `claimEmailReward` reports. The offer amounts come back on every
/// status, so the app can describe the reward before it is earned.
struct EmailRewardStatus {
  enum Status: String {
    case granted
    case alreadyGranted = "already_granted"
    case notVerified = "not_verified"
    case claimedByOtherAccount = "claimed_by_other_account"
    case notEligible = "not_eligible"
    case unavailable
    /// Every student slot of the promotion has been taken.
    case promotionEnded = "promotion_ended"
  }

  let status: Status
  /// "student" or "teacher"; nil before a role is chosen.
  let role: String?
  let studentMinutes: Int
  /// Students the promotion can still reward.
  let studentSlotsRemaining: Int
  let teacherSharePercent: Int
  let teacherBonusMinutes: Int
  let teacherBonusMinutesRemaining: Int
}

// MARK: - Teacher earnings

/// One 7-day span within a month, as aggregated by the `teacherEarningsSummary`
/// backend service. Labels are built client-side so they follow the app language.
struct EarningsWeek {
  let index: Int
  let startDay: Int
  let endDay: Int
  let earningsCents: Int
  let minutesCount: Int
  let lessonCount: Int
}

struct EarningsMonth {
  let id: String   // "yyyy-MM"
  let year: Int
  let month: Int   // 1-12
  let earningsCents: Int
  let minutesCount: Int
  let lessonCount: Int
  let isCurrentMonth: Bool
  let weeks: [EarningsWeek]
  /// The day this month's earnings were paid out, "yyyy-MM-dd", or empty
  /// while they are unpaid.
  let paidDate: String
}

/// The pending payout: a month's earnings, paid on the 9th of the month after
/// it (March is paid on 9 April) — see functions/src/payoutSchedule.ts.
struct EarningsNextPayment {
  let amountCents: Int
  /// Payout day as "yyyy-MM-dd"; formatted for display by the view model.
  let payoutDate: String
  /// "yyyy-MM" of the earnings period this payout covers.
  let periodMonthId: String
  /// The day that month was paid, "yyyy-MM-dd", once it has been; empty
  /// until then.
  let paidDate: String
}

/// A payout an admin recorded as sent to the teacher (the admin console's
/// "Mark paid"), as the backend shares it with the teacher.
struct EarningsPayout {
  let id: String
  /// The day the money was sent, "yyyy-MM-dd".
  let paidDate: String
  /// Minor units per currency code — normally a single currency.
  let amounts: [String: Int]
  /// "yyyy-MM" months the payout covered, oldest first.
  let months: [String]
  /// "bank", "bit", "paypal" or "other".
  let paidVia: String
  /// Masked destination, as it was when the payout was recorded.
  let payoutMethodSummary: String
}

struct TeacherEarningsSummaryResult {
  let currency: String
  let totalEarningsCents: Int
  let months: [EarningsMonth]
  /// Exactly the lessons the totals above were computed from, newest first.
  /// The teacher's history list renders these rather than assembling its own
  /// set from the `questions` array on the user document — that array is
  /// maintained by a separate write and drifts, which is how the two screens
  /// came to show different totals for the same teacher.
  let lessons: [HistoryLesson]
  /// When the oldest counted lesson ended, so the running total can say what
  /// period it covers. `nil` when there are no lessons yet.
  let firstLessonAt: Date?
  let nextPayment: EarningsNextPayment?
  /// Payouts already sent, newest first.
  let payouts: [EarningsPayout]
  /// Where the payout is sent, or `nil` if the teacher has not set one up.
  let payoutMethod: TeacherPayoutMethod?
  /// Short, non-sensitive description of the destination — a bank account is
  /// already masked to its last 4 digits by the backend.
  let payoutMethodSummary: String
  /// The banks the backend accepts, for the payout form's picker.
  let banks: [PayoutBank]
  /// The teacher's profile phone, offered as the Bit number so they don't have
  /// to retype a number the app already holds.
  let profilePhone: String
}

// MARK: - Teacher ratings

/// A teacher's public reputation, as aggregated by the `teacherRatingSummary`
/// backend service. `ratingCount == 0` means nobody has rated this teacher yet,
/// which the screens render as "no rating" rather than as zero stars.
struct TeacherRatingSummary {
  let teacherId: String
  let averageRating: Double
  let ratingCount: Int

  var hasRating: Bool { ratingCount > 0 }

  static func empty(teacherId: String) -> TeacherRatingSummary {
    TeacherRatingSummary(teacherId: teacherId, averageRating: 0, ratingCount: 0)
  }
}

// MARK: - Service

@MainActor
final class FunctionsService {
  static let shared = FunctionsService()
  private init() {}

  private let baseURLKey = "baseURL"
  /// The functions of the project this build signs in to. A fixed production
  /// address sent a staging build's calls to production, which turned its
  /// staging ID token away as UNAUTHENTICATED.
  private var defaultBaseURL: String {
    let project = FirebaseApp.app()?.options.projectID ?? "teacher-in-a-moment"
    return "https://us-central1-\(project).cloudfunctions.net"
  }

  // MARK: - Student callables

  func createQuestion(topic: String, text: String, photoUrls: [String] = [], conversationType: String = "text") async throws -> CreateQuestionResult {
    let result = try await call(
      function: "createQuestion",
      data: ["topic": topic, "text": text, "photoUrls": photoUrls, "conversationType": conversationType]
    )
    guard let questionId = result["questionId"] as? String
    else { throw FunctionsError.decodingError() }
    return CreateQuestionResult(
      questionId: questionId,
      liveKitRoom: result["liveKitRoom"] as? String,
      liveKitToken: result["liveKitToken"] as? String,
      searchTimeoutSeconds: Self.intValue(result["searchTimeoutSeconds"])
    )
  }

  /// Asks the backend for a simulated student question. The backend decides who
  /// answers: the local AI service when it is running, canned Remote Config
  /// messages when it is not.
  func simulateDemoQuestion(
    topic: String,
    difficulty: String,
    conversationType: String,
    language: String,
    hint: String,
    teacherName: String
  ) async throws -> SimulateDemoQuestionResult {
    let result = try await call(
      function: "simulateDemoQuestion",
      data: [
        "topic": topic,
        "difficulty": difficulty,
        "conversationType": conversationType,
        "language": language,
        "hint": hint,
        "teacherName": teacherName
      ]
    )
    return SimulateDemoQuestionResult(
      mode: (result["mode"] as? String) ?? "local",
      requestId: (result["requestId"] as? String) ?? "",
      questionId: (result["questionId"] as? String) ?? "",
      questionText: (result["questionText"] as? String) ?? ""
    )
  }

  func cancelQuestion(questionId: String) async throws {
    _ = try await call(function: "cancelQuestion", data: ["questionId": questionId])
  }

  /// What the student adds to a question while it is still being offered:
  /// its subject, why they are stuck, and how they would like to start. Only
  /// the details passed are sent. False when a teacher already has the
  /// question, which then keeps what it was asked with.
  @discardableResult
  func updateQuestion(
    questionId: String,
    topic: String? = nil,
    struggle: String? = nil,
    conversationType: String? = nil
  ) async throws -> Bool {
    var data: [String: Any] = ["questionId": questionId]
    if let topic { data["topic"] = topic }
    if let struggle { data["struggle"] = struggle }
    if let conversationType { data["conversationType"] = conversationType }
    let result = try await call(function: "updateQuestion", data: data)
    return (result["updated"] as? Bool)
      ?? (result["updated"] as? NSNumber)?.boolValue
      ?? false
  }

  /// `comment` is the student's optional written feedback. The backend trims it
  /// and stores it on the rating; the teacher later reads it without the
  /// student's identity attached.
  func rateTeacher(questionId: String, teacherId: String, rating: Int, comment: String = "") async throws {
    var data: [String: Any] = [
      "questionId": questionId,
      "teacherId": teacherId,
      "rating": rating
    ]
    let trimmed = comment.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
      data["comment"] = trimmed
    }
    _ = try await call(function: "rateTeacher", data: data)
  }

  // MARK: - Reporting and blocking teachers

  /// Reports the teacher of the student's lesson `questionId`, and blocks them
  /// too when `block` is set. The backend works out who the teacher is.
  func reportTeacher(questionId: String, reason: TeacherReportReason, details: String, block: Bool) async throws {
    _ = try await call(function: "reportTeacher", data: [
      "questionId": questionId,
      "reason": reason.rawValue,
      "details": details.trimmingCharacters(in: .whitespacesAndNewlines),
      "block": block,
    ])
  }

  /// Blocks the teacher of the student's lesson `questionId`: they are not
  /// sent this student's questions again.
  func blockTeacher(questionId: String) async throws {
    _ = try await call(function: "blockTeacher", data: ["questionId": questionId])
  }

  func unblockTeacher(teacherUid: String) async throws {
    _ = try await call(function: "unblockTeacher", data: ["teacherUid": teacherUid])
  }

  func listBlockedTeachers() async throws -> [BlockedTeacher] {
    let result = try await call(function: "listBlockedTeachers", data: [:])
    let rows = result["teachers"] as? [[String: Any]] ?? []
    return rows.compactMap { row in
      guard let uid = row["teacherUid"] as? String, !uid.isEmpty else { return nil }
      let millis = Self.doubleValue(row["blockedAtMillis"]) ?? 0
      return BlockedTeacher(
        teacherUid: uid,
        teacherName: row["teacherName"] as? String ?? "",
        blockedAt: Date(timeIntervalSince1970: millis / 1000)
      )
    }
  }

  func getQuestionStatus(questionId: String) async throws -> QuestionStatusResult {
    let result = try await call(function: "getQuestionStatus", data: ["questionId": questionId])
    guard let status = result["status"] as? String else { throw FunctionsError.decodingError() }
    return QuestionStatusResult(
      status: status,
      liveKitRoom: result["liveKitRoom"] as? String,
      liveKitToken: result["liveKitToken"] as? String,
      questionId: Self.firstString(in: result, keys: ["questionId", "questionID", "id"]),
      aiAnswer: nil,
      aiAnswered: false
    )
  }

  func redeemCoupon(couponCode: String) async throws -> RedeemCouponResult {
    let result = try await call(function: "redeemCoupon", data: ["couponCode": couponCode])
    guard let minutes = result["minutesAdded"] as? Int else {
      throw FunctionsError.decodingError(function: "redeemCoupon")
    }
    return RedeemCouponResult(minutesAdded: minutes)
  }

  /// Claims the verified-email welcome reward for the caller's role. Safe to
  /// call repeatedly: once granted it just reports `alreadyGranted`.
  func claimEmailReward() async throws -> EmailRewardStatus {
    let result = try await call(function: "claimEmailReward", data: [:])
    guard let raw = result["status"] as? String,
          let status = EmailRewardStatus.Status(rawValue: raw) else {
      throw FunctionsError.decodingError(function: "claimEmailReward")
    }
    return EmailRewardStatus(
      status: status,
      role: result["role"] as? String,
      studentMinutes: Self.intValue(result["studentMinutes"]) ?? 0,
      studentSlotsRemaining: Self.intValue(result["studentSlotsRemaining"]) ?? 0,
      teacherSharePercent: Int(((Self.doubleValue(result["teacherShare"]) ?? 0) * 100).rounded()),
      teacherBonusMinutes: Self.intValue(result["teacherBonusMinutes"]) ?? 0,
      teacherBonusMinutesRemaining: Self.intValue(result["teacherBonusMinutesRemaining"]) ?? 0
    )
  }

  /// Deletes the signed-in account and everything it owns — profile, teacher
  /// record, lessons, questions, purchases, uploads, presence — then its Auth
  /// user (functions/src/accountDeletion.ts). The server accepts it only from
  /// an email/password session re-authenticated in the last five minutes, and
  /// refuses it during a search or a running lesson.
  func deleteAccount() async throws {
    _ = try await call(function: "deleteAccount", data: ["confirmDeletion": true])
  }

  /// Deletes the anonymous account a student started with, after they signed
  /// in to one they already had. `idToken` is the anonymous session's, taken
  /// before signing in (functions/src/accountDeletion.ts).
  func deleteAnonymousAccount(idToken: String) async throws {
    _ = try await call(function: "deleteAnonymousAccount", data: ["anonymousIdToken": idToken])
  }

  /// Emails the signed-in user a link that verifies `email` — the account's own
  /// address when nil — and opens the app with the outcome
  /// (functions/src/emailVerification.ts). A different address replaces the
  /// account's once the link is followed.
  func sendVerificationEmail(email: String? = nil) async throws {
    var data: [String: Any] = [
      "language": LocalizationSupport.currentLanguageCode == "he" ? "he" : "en",
      // Which app the link should open. Sent rather than read from the
      // profile, which a brand-new account has not saved yet.
      "app": AuthRole.appRole.rawValue,
    ]
    if let email {
      data["email"] = email
    }
    _ = try await call(function: "sendVerificationEmail", data: data)
  }

  func createCheckoutSession(pricingOptionID: String, paymentMethod: PaymentMethod = .paypal) async throws -> CheckoutSessionResult {
    var data: [String: Any] = [
      "pricingOptionId": pricingOptionID,
      "platform": Self.platformIdentifier
    ]
    // Keep this payload aligned with the backend callable schema. Sending legacy
    // aliases like `packageId`/`pricingOptionID` can fail strict validation with
    // INVALID_ARGUMENT before the function reaches the payment-provider code.
    if let wallet = paymentMethod.walletParameter {
      data["paymentMethod"] = wallet
    }
    let result = try await call(function: "createCheckoutSession", data: data)
    guard
      let urlString = Self.firstString(in: result, keys: ["checkoutUrl", "checkoutURL", "url"]),
      let checkoutURL = URL(string: urlString)
    else {
      logger.error("[PaymentReturn] createCheckoutSession missing checkout URL in result=\(result)")
      throw FunctionsError.decodingError(function: "createCheckoutSession", response: "\(result)")
    }
    return CheckoutSessionResult(
      checkoutURL: checkoutURL,
      checkoutID: Self.firstString(in: result, keys: ["checkoutId", "checkoutID"]),
      orderID: Self.firstString(in: result, keys: ["orderId", "orderID"])
    )
  }

  /// The public PayPal settings the native SDK needs (`getPayPalWebConfig`,
  /// shared with the web's JS SDK).
  func payPalSDKConfig() async throws -> PayPalSDKConfig {
    let result = try await call(function: "getPayPalWebConfig", data: [:])
    guard let clientID = Self.firstString(in: result, keys: ["clientId"]) else {
      throw FunctionsError.decodingError(function: "getPayPalWebConfig", response: "\(result)")
    }
    return PayPalSDKConfig(
      clientID: clientID,
      isLive: (result["environment"] as? String) == "live",
      merchantID: Self.firstString(in: result, keys: ["merchantId"]) ?? ""
    )
  }

  /// Captures a PayPal order the buyer approved in the native SDK and credits
  /// the minutes; the same call the web makes from PayPal's onApprove.
  func capturePayPalOrder(checkoutID: String, orderID: String) async throws {
    _ = try await call(function: "capturePayPalOrder", data: ["checkoutId": checkoutID, "orderId": orderID])
  }

  func createApplePayCheckout(pricingOptionID: String) async throws -> ApplePayCheckoutSession {
    let result = try await call(function: "createApplePayCheckout", data: ["pricingOptionId": pricingOptionID])
    if let checkoutId = Self.firstString(in: result, keys: ["checkoutId", "checkoutID"]),
       let hostedURL = Self.hostedCheckoutURL(in: result) {
      return ApplePayCheckoutSession(
        checkoutId: checkoutId, hostedCheckoutURL: hostedURL,
        clientToken: "", amountCents: 0, currency: "", label: ""
      )
    }
    guard
      let checkoutId = Self.firstString(in: result, keys: ["checkoutId", "checkoutID"]),
      let clientToken = result["clientToken"] as? String,
      let amountCents = result["amountCents"] as? Int,
      let currency = result["currency"] as? String
    else {
      logger.error("[PaymentReturn] createApplePayCheckout missing fields result=\(result)")
      throw FunctionsError.decodingError(function: "createApplePayCheckout", response: "\(result)")
    }
    let label = result["label"] as? String ?? "TeacherMinute"
    return ApplePayCheckoutSession(
      checkoutId: checkoutId,
      clientToken: clientToken,
      amountCents: amountCents,
      currency: currency,
      label: label
    )
  }

  /// The Tranzila page a wallet checkout continues on, when the backend
  /// returned one instead of a Braintree client token.
  private static func hostedCheckoutURL(in result: [String: Any]) -> URL? {
    guard let urlString = firstString(in: result, keys: ["checkoutUrl", "checkoutURL"]) else { return nil }
    return URL(string: urlString)
  }

  func confirmApplePayPayment(checkoutId: String, nonce: String) async throws {
    _ = try await call(function: "confirmApplePayPayment", data: ["checkoutId": checkoutId, "nonce": nonce])
  }

  func createGooglePayCheckout(pricingOptionID: String) async throws -> GooglePayCheckoutSession {
    let result = try await call(function: "createGooglePayCheckout", data: ["pricingOptionId": pricingOptionID])
    if let checkoutId = Self.firstString(in: result, keys: ["checkoutId", "checkoutID"]),
       let hostedURL = Self.hostedCheckoutURL(in: result) {
      return GooglePayCheckoutSession(
        checkoutId: checkoutId, hostedCheckoutURL: hostedURL,
        clientToken: "", amountCents: 0, currency: "", label: "",
        environment: "", merchantName: "", countryCode: ""
      )
    }
    guard
      let checkoutId = Self.firstString(in: result, keys: ["checkoutId", "checkoutID"]),
      let clientToken = result["clientToken"] as? String,
      let amountCents = result["amountCents"] as? Int,
      let currency = result["currency"] as? String
    else {
      logger.error("[PaymentReturn] createGooglePayCheckout missing fields result=\(result)")
      throw FunctionsError.decodingError(function: "createGooglePayCheckout", response: "\(result)")
    }
    return GooglePayCheckoutSession(
      checkoutId: checkoutId,
      clientToken: clientToken,
      amountCents: amountCents,
      currency: currency,
      label: result["label"] as? String ?? "TeacherMinute",
      environment: result["environment"] as? String ?? "TEST",
      merchantName: result["merchantName"] as? String ?? "TeacherMinute",
      countryCode: result["countryCode"] as? String ?? "US"
    )
  }

  func confirmGooglePayPayment(checkoutId: String, nonce: String) async throws {
    _ = try await call(function: "confirmGooglePayPayment", data: ["checkoutId": checkoutId, "nonce": nonce])
  }

  func createPaymentSettingsSession() async throws -> PaymentSettingsSessionResult {
    let result = try await call(function: "createPaymentSettingsSession", data: [:])
    guard
      let urlString = Self.firstString(in: result, keys: ["settingsUrl", "settingsURL", "portalUrl", "portalURL", "url"]),
      let settingsURL = URL(string: urlString)
    else { throw FunctionsError.decodingError() }
    return PaymentSettingsSessionResult(settingsURL: settingsURL)
  }

  // MARK: - Saved PayPal (Braintree vault)

  func createPayPalVaultClientToken() async throws -> PayPalVaultClientTokenResult {
    let result = try await call(function: "createPayPalVaultClientToken", data: [:])
    guard let clientToken = result["clientToken"] as? String else {
      throw FunctionsError.decodingError(function: "createPayPalVaultClientToken", response: "\(result)")
    }
    return PayPalVaultClientTokenResult(clientToken: clientToken)
  }

  /// Vaults the PayPal account behind `nonce` and returns its (masked) email
  /// for display.
  func savePayPalVault(nonce: String) async throws -> String {
    let result = try await call(function: "savePayPalVault", data: ["nonce": nonce])
    return result["email"] as? String ?? ""
  }

  func removeSavedPayPal() async throws {
    _ = try await call(function: "removeSavedPayPal", data: [:])
  }

  /// Charges the student's previously saved PayPal account directly — no
  /// PayPal login, no checkout URL.
  func chargeSavedPayPal(pricingOptionID: String) async throws {
    _ = try await call(function: "chargeSavedPayPal", data: ["pricingOptionId": pricingOptionID])
  }

  // MARK: - Teacher ratings

  /// Star average and review count for the given teachers. Teacher documents
  /// are not readable cross-user, so this is the only way a student can see a
  /// teacher's rating.
  func teacherRatingSummaries(teacherIds: [String]) async throws -> [TeacherRatingSummary] {
    var data: [String: Any] = [:]
    if !teacherIds.isEmpty {
      data["teacherIds"] = teacherIds
    }
    let result = try await call(function: "teacherRatingSummary", data: data)
    let rows = result["ratings"] as? [[String: Any]] ?? []
    return rows.compactMap { row in
      guard let teacherId = row["teacherId"] as? String else { return nil }
      return TeacherRatingSummary(
        teacherId: teacherId,
        averageRating: Self.doubleValue(row["averageRating"]) ?? 0,
        ratingCount: Self.intValue(row["ratingCount"]) ?? 0
      )
    }
  }

  /// One teacher's rating, or the signed-in teacher's own when `teacherId` is
  /// `nil`. Returns an empty summary rather than throwing when nobody has rated
  /// them yet.
  func teacherRatingSummary(teacherId: String? = nil) async throws -> TeacherRatingSummary {
    let requested = teacherId.map { [$0] } ?? []
    let summaries = try await teacherRatingSummaries(teacherIds: requested)
    if let teacherId {
      return summaries.first(where: { $0.teacherId == teacherId }) ?? .empty(teacherId: teacherId)
    }
    return summaries.first ?? .empty(teacherId: "")
  }

  // MARK: - Teacher earnings

  /// Server-side aggregation of the teacher's completed lessons into monthly
  /// and weekly earnings, plus the pending payout. Replaces the client-side
  /// per-question fetch, which could not see months beyond its page limit.
  func teacherEarningsSummary() async throws -> TeacherEarningsSummaryResult {
    let result = try await call(function: "teacherEarningsSummary", data: [:])

    let monthRows = result["months"] as? [[String: Any]] ?? []
    let months: [EarningsMonth] = monthRows.compactMap { row in
      guard
        let id = row["id"] as? String,
        let year = Self.intValue(row["year"]),
        let month = Self.intValue(row["month"])
      else { return nil }

      let weekRows = row["weeks"] as? [[String: Any]] ?? []
      let weeks: [EarningsWeek] = weekRows.compactMap { weekRow in
        guard
          let index = Self.intValue(weekRow["index"]),
          let startDay = Self.intValue(weekRow["startDay"]),
          let endDay = Self.intValue(weekRow["endDay"])
        else { return nil }
        return EarningsWeek(
          index: index,
          startDay: startDay,
          endDay: endDay,
          earningsCents: Self.intValue(weekRow["earningsCents"]) ?? 0,
          minutesCount: Self.intValue(weekRow["minutesCount"]) ?? 0,
          lessonCount: Self.intValue(weekRow["lessonCount"]) ?? 0
        )
      }

      return EarningsMonth(
        id: id,
        year: year,
        month: month,
        earningsCents: Self.intValue(row["earningsCents"]) ?? 0,
        minutesCount: Self.intValue(row["minutesCount"]) ?? 0,
        lessonCount: Self.intValue(row["lessonCount"]) ?? 0,
        isCurrentMonth: row["isCurrentMonth"] as? Bool ?? false,
        weeks: weeks,
        paidDate: row["paidDate"] as? String ?? ""
      )
    }

    var nextPayment: EarningsNextPayment?
    if let payment = result["nextPayment"] as? [String: Any],
       let payoutDate = payment["payoutDate"] as? String {
      nextPayment = EarningsNextPayment(
        amountCents: Self.intValue(payment["amountCents"]) ?? 0,
        payoutDate: payoutDate,
        periodMonthId: payment["periodMonthId"] as? String ?? "",
        paidDate: payment["paidDate"] as? String ?? ""
      )
    }

    let payoutRows = result["payouts"] as? [[String: Any]] ?? []
    let payouts: [EarningsPayout] = payoutRows.compactMap { row in
      guard let id = row["id"] as? String, let paidDate = row["paidDate"] as? String, !paidDate.isEmpty
      else { return nil }
      var amounts: [String: Int] = [:]
      for (currency, value) in row["amounts"] as? [String: Any] ?? [:] {
        if let cents = Self.intValue(value), cents > 0 { amounts[currency] = cents }
      }
      return EarningsPayout(
        id: id,
        paidDate: paidDate,
        amounts: amounts,
        months: row["months"] as? [String] ?? [],
        paidVia: row["paidVia"] as? String ?? "",
        payoutMethodSummary: row["payoutMethodSummary"] as? String ?? ""
      )
    }

    var payoutMethod: TeacherPayoutMethod?
    if let methodRow = result["payoutMethod"] as? [String: Any] {
      payoutMethod = TeacherPayoutMethod(data: methodRow)
    }

    let bankRows = result["banks"] as? [[String: Any]] ?? []
    let banks: [PayoutBank] = bankRows.compactMap { row in
      guard let code = row["code"] as? String, let name = row["name"] as? String else { return nil }
      return PayoutBank(code: code, name: name, nameHe: row["nameHe"] as? String ?? name)
    }

    let summaryCurrency = result["currency"] as? String ?? LessonFormatting.defaultCurrencyCode
    let lessonRows = result["lessons"] as? [[String: Any]] ?? []
    let lessons: [HistoryLesson] = lessonRows.compactMap { row in
      guard let questionId = row["questionId"] as? String, !questionId.isEmpty else { return nil }
      let text = row["text"] as? String ?? ""
      let photoUrls = row["photoUrls"] as? [String] ?? []
      let studentName = row["studentName"] as? String ?? ""
      return HistoryLesson(
        id: questionId,
        questionId: questionId,
        title: HistoryModel.lessonTitle(
          questionText: text,
          photoUrls: photoUrls,
          topic: row["topic"] as? String ?? ""
        ),
        otherParticipantName: studentName.isEmpty ? LocalizationSupport.localized("Student") : studentName,
        otherParticipantImageURL: row["studentImageURL"] as? String ?? "",
        questionText: text,
        questionPhotoUrls: photoUrls,
        acceptedAt: Self.isoDate(row["acceptedAt"]) ?? Self.isoDate(row["endedAt"]) ?? Date.distantPast,
        // To the second; a lesson settled before that was kept, as billed.
        durationSeconds: Self.intValue(row["lessonSeconds"]) ?? Self.intValue(row["durationSeconds"]) ?? 0,
        costCents: Self.intValue(row["costCents"]) ?? 0,
        teacherEarningsCents: Self.intValue(row["earningsCents"]) ?? 0,
        // Older lessons predate the per-lesson currency field; the summary's
        // own currency is the same money, so it stands in rather than letting
        // the row fall back to a different default than the totals used.
        currencyCode: (row["currency"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? summaryCurrency,
        studentRating: Self.intValue(row["studentRating"]) ?? 0
      )
    }

    return TeacherEarningsSummaryResult(
      currency: summaryCurrency,
      totalEarningsCents: Self.intValue(result["totalEarningsCents"]) ?? 0,
      months: months,
      lessons: lessons,
      firstLessonAt: Self.isoDate(result["firstLessonAt"]),
      nextPayment: nextPayment,
      payouts: payouts,
      payoutMethod: payoutMethod,
      payoutMethodSummary: result["payoutMethodSummary"] as? String ?? "",
      banks: banks,
      profilePhone: result["profilePhone"] as? String ?? ""
    )
  }

  /// Confirms a PayPal payout account from a nonce produced by the teacher
  /// completing a PayPal login, and saves it. Returns the confirmed email and
  /// its masked summary — PayPal has no address-lookup API, so completing the
  /// login is the only way to know the account exists.
  func verifyPayPalPayoutAccount(nonce: String) async throws -> (email: String, summary: String) {
    let result = try await call(function: "verifyPayPalPayoutAccount", data: ["nonce": nonce])
    let method = result["payoutMethod"] as? [String: Any] ?? [:]
    return (
      email: method["email"] as? String ?? "",
      summary: result["payoutMethodSummary"] as? String ?? ""
    )
  }

  /// Saves where the teacher's payout is sent. The backend validates the fields
  /// the chosen type requires and throws `invalid-argument` with a message the
  /// teacher can act on. Returns the masked destination summary.
  /// Checks an address before it is submitted anywhere — the payout form
  /// today, email signup next. Stores nothing and needs no sign-in.
  ///
  /// `valid == false` carries a `message` explaining which check failed
  /// (malformed, or a domain that accepts no mail). Mailbox existence is only
  /// reported when the backend has a verification provider configured; when it
  /// does not, a well-formed address on a real mail domain reads as valid.
  func validateEmailAddress(_ email: String) async throws -> EmailValidationResult {
    let result = try await call(function: "validateEmailAddress", data: ["email": email])
    return EmailValidationResult(
      email: result["email"] as? String ?? email,
      isValid: result["valid"] as? Bool ?? false,
      message: result["message"] as? String
    )
  }

  func updateTeacherPayoutMethod(_ method: TeacherPayoutMethod) async throws -> String {
    let result = try await call(
      function: "updateTeacherPayoutMethod",
      data: ["payoutMethod": method.requestPayload]
    )
    return result["payoutMethodSummary"] as? String ?? ""
  }

  // MARK: - Teacher callables

  func acceptInvite(questionId: String) async throws -> AcceptInviteResult {
    let result = try await call(function: "acceptInvite", data: ["questionId": questionId, "inviteId": questionId])
	logger.info("acceptInvite result: \(result)")
    let suid = result["studentId"] as? String
      ?? result["studentUID"] as? String
      ?? result["studentId"] as? String
    let room = result["liveKitRoom"] as? String
    let token = result["liveKitToken"] as? String
    let questionId = Self.firstString(in: result, keys: ["questionId", "questionID", "id"])
    return AcceptInviteResult(liveKitRoom: room, liveKitToken: token, studentId: suid, questionId: questionId)
  }

  func declineInvite(questionId: String) async throws {
    _ = try await call(function: "declineInvite", data: ["questionId": questionId])
  }

  /// Tells the backend this participant is here: `ready: false` as its chat
  /// connects, `ready: true` once it has finished connecting. The lesson — and
  /// its billing — starts once both participants are ready.
  func startLesson(questionId: String, ready: Bool) async throws -> StartLessonResult {
    let result = try await call(function: "startLesson", data: ["questionId": questionId, "ready": ready])
    let lessonId = result["lessonId"] as? String ?? ""
    // A backend from before `ready` starts the lesson on the first call and
    // answers with its id alone.
    let started = (result["started"] as? Bool)
      ?? (result["started"] as? NSNumber)?.boolValue
      ?? !lessonId.isEmpty
    return StartLessonResult(lessonId: lessonId, started: started)
  }

  @discardableResult
  func endLesson(questionId: String) async throws -> EndLessonResult {
    let result = try await call(function: "endLesson", data: ["questionId": questionId])
    return EndLessonResult(
      lessonSeconds: Self.intValue(result["lessonSeconds"]),
      billedSeconds: Self.intValue(result["durationSeconds"])
    )
  }

  // MARK: - Core HTTP caller

  private func call(function name: String, data: [String: Any]) async throws -> [String: Any] {
    let responseData: Data
    let statusCode: Int?
    let baseURL = await functionsBaseURL()

#if os(Android)
    logger.info("TeacherMinute FunctionsService calling \(name) data=\(data)")
    let payloadData = try JSONSerialization.data(withJSONObject: ["data": data])
    guard let payload = String(data: payloadData, encoding: .utf8) else {
      throw FunctionsError.decodingError()
    }
    let responseString = try await Task.detached(priority: .userInitiated) {
      try AndroidFunctionsBridge.callFunction(
        baseURL: baseURL,
        name: name,
        payloadJSON: payload
      )
    }.value
    responseData = Data(responseString.utf8)
    statusCode = nil
    logger.info("TeacherMinute FunctionsService received \(name) bytes=\(responseData.count) response=\(responseString)")
#else
    guard let url = URL(string: "\(baseURL)/\(name)") else {
      throw FunctionsError.decodingError()
    }

    let idToken = try await currentUserIdToken()

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(idToken)", forHTTPHeaderField: "Authorization")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["data": data])

    let (data, httpResponse) = try await URLSession.shared.data(for: request)
    responseData = data
    statusCode = (httpResponse as? HTTPURLResponse)?.statusCode
#endif

    if let json = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any],
       let error = json["error"] as? [String: Any] {
      let message = error["message"] as? String ?? "Unknown error"
      let status  = error["status"]  as? String ?? "UNKNOWN"
      let details = ServerErrorDetails(error["details"] as? [String: Any])
      logger.error("[FunctionsService] \(name) server error status=\(status) message=\(message) reason=\(details?.reason ?? "none")")
      throw FunctionsError.serverError(message: message, status: status, details: details)
    }

    if let statusCode, statusCode != 200 {
      throw FunctionsError.httpError(statusCode: statusCode)
    }

    guard
      let json   = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any],
      let result = json["result"] as? [String: Any]
    else {
      let responseText = String(data: responseData, encoding: .utf8)
      logger.error("[FunctionsService] \(name) decode failed response=\(responseText ?? "<non-utf8>")")
      throw FunctionsError.decodingError(function: name, response: responseText)
    }

    logger.info("[FunctionsService] \(name) result=\(result)")
    return result
  }

  private func functionsBaseURL() async -> String {
    if let emulatorURL = FirebaseEmulator.functionsBaseURL {
      return emulatorURL
    }
    await RemoteConfigService.shared.ready()
    return RemoteConfigService.shared.getURL(baseURLKey)?.absoluteString ?? defaultBaseURL
  }

  /// Platform tag sent to the backend so it can validate platform-specific
  /// wallets (e.g. Apple Pay is rejected on Android).
  private static var platformIdentifier: String {
#if os(Android)
    "android"
#else
    "ios"
#endif
  }

  /// JSON numbers arrive as `Int`, `Double` or `NSNumber` depending on platform
  /// and magnitude, so every numeric field is read through this.
  private static func intValue(_ value: Any?) -> Int? {
    if let value = value as? Int { return value }
    if let value = value as? Double { return Int(value) }
    if let value = value as? String { return Int(value) }
    return nil
  }

  /// Same story as `intValue`, for fields that carry a fraction (a star
  /// average, for instance).
  private static func doubleValue(_ value: Any?) -> Double? {
    if let value = value as? Double { return value }
    if let value = value as? Int { return Double(value) }
    if let value = value as? String { return Double(value) }
    return nil
  }

  /// Callable results carry dates as ISO-8601 strings — the transport has no
  /// Timestamp — and the backend writes them with fractional seconds, which
  /// the plain formatter does not accept.
  private static func isoDate(_ value: Any?) -> Date? {
    guard let text = value as? String, !text.isEmpty else { return nil }
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = withFraction.date(from: text) { return date }
    return ISO8601DateFormatter().date(from: text)
  }

  private static func firstString(in dict: [String: Any], keys: [String]) -> String? {
    for key in keys {
      if let value = dict[key] as? String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
      }
    }
    return nil
  }

#if !os(Android)
  // MARK: - Auth token

  private func currentUserIdToken() async throws -> String {
    guard let user = Auth.auth().currentUser else { throw FunctionsError.notSignedIn }
    return try await withCheckedThrowingContinuation { cont in
      user.getIDToken { token, error in
        if let error { cont.resume(throwing: error); return }
        cont.resume(returning: token ?? "")
      }
    }
  }
#endif
}

#if os(Android)
private enum AndroidFunctionsBridge {
  private static let managerClass = try! JClass(name: "teacher/minute/AndroidFunctionsManager")
  private static let callFunctionMethod = managerClass.getStaticMethodID(
    name: "callFunction",
    sig: "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;"
  )!

  static func callFunction(baseURL: String, name: String, payloadJSON: String) throws -> String {
    try jniContext {
      try managerClass.callStatic(
        method: callFunctionMethod,
        options: [.kotlincompat],
        args: [
          baseURL.toJavaParameter(options: [.kotlincompat]),
          name.toJavaParameter(options: [.kotlincompat]),
          payloadJSON.toJavaParameter(options: [.kotlincompat]),
        ]
      )
    }
  }
}
#endif
