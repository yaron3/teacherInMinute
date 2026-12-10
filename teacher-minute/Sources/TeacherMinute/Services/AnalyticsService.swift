//
//  AnalyticsService.swift
//  teacher-minute
//
//  Thin wrapper around Firebase Analytics + Crashlytics so the rest of the
//  app can log events without sprinkling `#if os(Android)` everywhere.
//

import Foundation
import SwiftUI

#if !os(Android)
import FirebaseAnalytics
import FirebaseCrashlytics
#else
import SkipFirebaseAnalytics
import SkipFirebaseCrashlytics
#endif

/// Centralised event names used across the app. Keeping them here avoids
/// typos and makes it easier to audit what we're recording.
enum AnalyticsEvent {
    // Auth
    static let signUpStart       = "sign_up_start"
    static let signUpSuccess     = "sign_up_success"
    static let signUpFailure     = "sign_up_failure"
    static let loginStart        = "login_start"
    static let loginSuccess      = "login_success"
    static let loginFailure      = "login_failure"
    static let anonymousStartSuccess = "anonymous_start_success"
    static let anonymousStartFailure = "anonymous_start_failure"
    static let logout            = "logout"
    static let passwordResetSent = "password_reset_sent"
    static let emailVerificationSent = "email_verification_sent"
    static let emailVerifySkipped    = "email_verify_skipped"
    static let emailVerifyConfirmed  = "email_verify_confirmed"
    static let emailVerifyLinkOpened = "email_verify_link_opened"
    static let emailRewardGranted    = "email_reward_granted"
    static let emailRewardRejected   = "email_reward_rejected"
    static let phoneVerifySent   = "phone_verify_sent"
    static let phoneVerified     = "phone_verified"

    // Role / onboarding
    /// Someone signed in to one app with an account of the other role.
    static let otherAppAccountRefused  = "other_app_account_refused"
    /// They took the welcome screen's link to the store page of their app.
    static let otherAppDownloadOpened  = "other_app_download_opened"
    /// The Remote Config important message (`message_id`) was dismissed with OK.
    static let importantMessageDismissed = "important_message_dismissed"
    /// A forced important message's button opened its URL (`host`).
    static let importantMessageURLOpened = "important_message_url_opened"
    /// The side menu's Share handed a link to the share sheet: one of the two
    /// apps, or the website.
    static let appShareOpened          = "app_share_opened"
    static let profileCompleted        = "profile_completed"
    static let teacherSubjectsSaved    = "teacher_subjects_saved"
    static let teacherIdentityUploaded = "teacher_identity_uploaded"

    // Student flow
    static let askTeacherSubmitted = "ask_teacher_submitted"
    static let askTeacherCancelled = "ask_teacher_cancelled"
    static let askTeacherMatched   = "ask_teacher_matched"
    static let askTeacherNoMatch   = "ask_teacher_no_match"
    static let askTeacherFailed    = "ask_teacher_failed"
    /// A detail chosen while the question is offered: its subject, why the
    /// student is stuck, or how they would like to start.
    static let askTeacherDetailChosen = "ask_teacher_detail_chosen"
    static let questionPhotoAttached = "question_photo_attached"
    static let questionDraftRestored = "question_draft_restored"
    static let questionPhotoFailed   = "question_photo_failed"
    /// Settings → Notifications: a choice of which notifications to receive.
    static let notificationPreferencesChanged = "notification_preferences_changed"
    static let notEnoughMinutesShown = "not_enough_minutes_shown"
    static let notEnoughMinutesAction = "not_enough_minutes_action"
    static let purchaseScreenShown   = "purchase_screen_shown"
    static let purchaseStarted       = "purchase_started"
    static let purchaseSuccessShown  = "purchase_success_shown"
    static let lessonTapped        = "lesson_tapped"
    static let lessonTappedWithDetails = "lesson_tapped_with_details"
    static let permissionStateOnAskTeacher = "permission_state_on_ask_teacher"

    // Teacher flow
    static let teacherAcceptingToggled = "teacher_accepting_toggled"
    static let teacherInviteAccepted   = "teacher_invite_accepted"
    static let teacherInviteDeclined   = "teacher_invite_declined"
    static let teacherDemoQuestionSimulated = "teacher_demo_question_simulated"
    static let teacherCallAnswered     = "teacher_call_answered"
    static let teacherCallDenied       = "teacher_call_denied"
    static let studentQuestionResponseTime = "student_question_response_time"
    static let teacherCallResponseTime = "teacher_call_response_time"

    // Chat / session
    static let chatMessageSent  = "chat_message_sent"
    static let chatPhotoSent    = "chat_photo_sent"
    static let chatSessionEnded = "chat_session_ended"
    static let studentChatStarted = "student_chat_started"
    static let sessionTypeChanged = "session_type_changed"
    /// The teacher asked the student to turn on audio or video, and the answer.
    static let mediaRequestSent = "media_request_sent"
    static let mediaRequestAnswered = "media_request_answered"
    static let studentChatResponseTime = "student_chat_response_time"

    // Purchase
    static let beginCheckout          = "begin_checkout"  // also a GA4 standard event
    static let checkoutFailed         = "checkout_failed"
    static let checkoutOpened         = "checkout_opened"
    static let purchase               = "purchase"        // GA4 standard event
    static let purchaseCancelled      = "purchase_cancelled"
    static let purchaseFailed         = "purchase_failed"
    static let purchasePending        = "purchase_pending"

    // Settings / misc
    static let languageChanged        = "language_changed"
    static let deleteAccountFailed    = "delete_account_failed"
    static let permissionRequest      = "permission_request"
    static let permissionGranted      = "permission_granted"
    static let permissionDenied       = "permission_denied"
    static let notificationOpened     = "notification_opened"
    static let contactSupportOpened   = "contact_support_opened"
    static let contactSupportPreview  = "contact_support_preview"
    static let contactSupportCancelled = "contact_support_cancelled"
    static let contactSupportSubmitted = "contact_support_submitted"
    static let contactSupportFailed    = "contact_support_failed"
    static let contactSupportAttachmentAdded = "contact_support_attachment_added"

    // Student tutorial
    static let tutorialShown     = "tutorial_shown"
    static let tutorialSkipped   = "tutorial_skipped"
    static let tutorialCompleted = "tutorial_completed"
    static let tutorialHidden    = "tutorial_hidden"

    // Reporting and blocking teachers
    static let teacherReportOpened = "teacher_report_opened"
    static let teacherReported     = "teacher_reported"
    static let teacherBlocked      = "teacher_blocked"
    static let teacherUnblocked    = "teacher_unblocked"

    // Backend errors
    static let firestorePermissionDenied = "firestore_permission_denied"

    // Whiteboard
    /// A pen stroke held at its end turned into a clean shape. `kind` says
    /// which (`line`, `circle`, `triangle`…).
    static let boardShapeSnapped = "board_shape_snapped"

    // Every tap and every error, whatever else they log
    /// A button, toggle, picker or other control was tapped. `element` names
    /// it (`login_submit`), `screen` is the tracked screen on top, `role` the
    /// signed-in side, and the screens on view add their own context
    /// (`question_id`, `conversation_type`, `session_tab`…). See `logTap`.
    static let uiTap    = "ui_tap"
    /// An error was thrown or logged. `source` is where (`Type.function`),
    /// `message` what.
    static let appError = "app_error"
}

/// Names for `screen_view` tracking. Used as the `screen_name` parameter.
enum AnalyticsScreen {
    static let welcome           = "welcome"
    static let studentIntro      = "student_intro"
    static let login             = "login"
    static let createAccount     = "create_account"
    static let resetPassword     = "reset_password"
    static let verifyPhone       = "verify_phone"
    static let verifyEmail       = "verify_email"
    static let completeProfile   = "complete_profile"
    static let teacherIdentity   = "teacher_identity_verification"
    static let teacherSubjects   = "teacher_subjects"
    static let permissionsSetup  = "permissions_setup"

    static let studentHome           = "student_home"
    static let teacherDashboard      = "teacher_dashboard"
    static let studentLessonHistory  = "student_lesson_history"
    static let teacherLessonHistory  = "teacher_lesson_history"
    static let profile               = "profile"
    static let settings              = "settings"
    static let notificationMessages  = "notification_messages"
    static let chatSession           = "chat_session"
    static let askTeacherSheet       = "ask_teacher_sheet"
    static let about                 = "about_web"
    static let connectionSetup       = "connection_setup"
    static let whiteboard            = "whiteboard"
    static let teacherDocuments      = "teacher_documents"
    static let teacherEarnings       = "teacher_earnings"
    static let teacherPayoutMethod   = "teacher_payout_method"
    static let launchSplash          = "launch_splash"
    static let minutesPackage        = "minutes_package"
    static let rateSession           = "rate_session"
    static let studentTutorial       = "student_tutorial"
    static let reportTeacher         = "report_teacher"
    static let helpSupport           = "help_support"
    static let lessonDetail          = "lesson_detail"
    static let minutesPurchase       = "minutes_purchase"
    static let purchaseSuccess       = "purchase_success"
    static let paymentMethod         = "payment_method"
    static let hostedCheckout        = "hosted_checkout"
    static let searchingTeacher      = "searching_teacher"
    static let notificationExplainer = "notification_explainer"
    static let documentsSuggestion   = "documents_suggestion"
    static let contactSupportPreview = "contact_support_preview"
    static let importantMessage      = "important_message"
}

/// A screen on view, as `.trackScreen` recorded it. See
/// `AnalyticsService.screenStack`.
struct TrackedScreen {
    let name: String
    var context: [String: String]
}

@MainActor
final class AnalyticsService {
    static let shared = AnalyticsService()

    private init() {}

    /// The screen most recently logged. A tap reports it only when no tracked
    /// screen is on view.
    var currentScreen = ""
    /// The tracked screens on view, bottom first: pushed as each appears,
    /// removed as it disappears. The top one is the screen a tap reports, so a
    /// sheet or tab that closes hands taps back to the screen beneath it
    /// (`onAppear` alone does not fire again under a dismissed sheet). Their
    /// contexts merge, top winning, so a sheet over a lesson keeps the
    /// lesson's `question_id`.
    var screenStack: [TrackedScreen] = []
    /// The signed-in side, `student` or `teacher`, sent with every tap. Set
    /// by `AppRouter` as the tab bar comes and goes.
    var tapRole: String?
    /// When each error source last reached Analytics, so one failing in a
    /// loop does not flood it.
    var lastErrorReport: [String: Date] = [:]

    // MARK: - Setup

    /// Called after `FirebaseApp.configure()`. Currently Analytics and
    /// Crashlytics are enabled by default once the products are linked, but
    /// we expose this so we have one place to wire it up.
    func start() {
        Analytics.setAnalyticsCollectionEnabled(true)
        let crashlytics = Crashlytics.crashlytics()
        crashlytics.setCrashlyticsCollectionEnabled(true)
        crashlytics.sendUnsentReports()
        #if DEBUG
        logger.info("[Analytics] Crashlytics enabled=\(crashlytics.isCrashlyticsCollectionEnabled()) didCrashPrevious=\(crashlytics.didCrashDuringPreviousExecution())")
        #endif
        logger.info("[Analytics] started")
    }

    func setUser(uid: String?, role: String? = nil) {
        Analytics.setUserID(uid)
        Crashlytics.crashlytics().setUserID(uid ?? "")
        if let role {
            setRole(role)
        }
    }

    func setRole(_ role: String) {
        Analytics.setUserProperty(role, forName: "user_role")
        Crashlytics.crashlytics().setCustomValue(role, forKey: "user_role")
    }

    // MARK: - Events

    func logEvent(_ name: String, parameters: [String: Any]? = nil) {
        guard ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1" else { return }
        let sanitized = AnalyticsService.sanitize(parameters)
        Analytics.logEvent(name, parameters: sanitized)
        let breadcrumb = sanitized?.isEmpty == false ? "\(name) \(sanitized!)" : name
        Crashlytics.crashlytics().log(breadcrumb)
    }

    func logScreen(_ screen: String, screenClass: String? = nil) {
        guard ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1" else { return }
        // Without an explicit class Firebase fills `screen_class` with the
        // native container (`MainActivity`, `_TtGC7SwiftUI19UIHosting…`),
        // which is what the console's "screen class" reports group by.
        let params: [String: Any] = [
            AnalyticsParameterScreenName: screen,
            AnalyticsParameterScreenClass: screenClass ?? AnalyticsService.screenTitle(for: screen)
        ]
        currentScreen = screen
        Analytics.logEvent(AnalyticsEventScreenView, parameters: params)
        // The Events list shows every screen_view as one row; a per-screen
        // event (`screen_student_home`) makes each screen its own row there.
        Analytics.logEvent("screen_\(screen)", parameters: nil)
        Crashlytics.crashlytics().log("screen_view \(screen)")
    }

    // MARK: - Screens on view

    /// A tracked screen appeared: it goes on top, or moves there if it is
    /// already on view (iOS fires `onAppear` again when a pushed screen pops
    /// back to it). Context it already had is kept unless replaced.
    func screenAppeared(_ screen: String, context: [String: String]) {
        var entry = TrackedScreen(name: screen, context: [:])
        if let index = screenStack.lastIndex(where: { $0.name == screen }) {
            entry = screenStack.remove(at: index)
        }
        entry.context.merge(context) { _, new in new }
        screenStack.append(entry)
        // A screen whose `onDisappear` never came must not grow this forever.
        if screenStack.count > AnalyticsService.maxScreenStack {
            screenStack.removeFirst(screenStack.count - AnalyticsService.maxScreenStack)
        }
    }

    /// A tracked screen disappeared. Removed by name, so the order in which
    /// the next screen's appear and this one's disappear arrive does not
    /// matter, nor does a screen tracked both by its caller and inside.
    func screenDisappeared(_ screen: String) {
        if let index = screenStack.lastIndex(where: { $0.name == screen }) {
            screenStack.remove(at: index)
        }
    }

    /// Context a screen on view learned after it appeared — the lesson's tab
    /// or conversation type changing. An empty value removes the key.
    func updateScreenContext(_ screen: String, context: [String: String]) {
        guard let index = screenStack.lastIndex(where: { $0.name == screen }) else { return }
        screenStack[index].context.merge(context) { _, new in new }
    }

    func setTapRole(_ role: String?) {
        tapRole = role
    }

    // MARK: - Taps

    /// Counts a tap as one `ui_tap` event. `element` is a stable snake_case
    /// name for the control, prefixed by its screen (`login_submit`);
    /// `detail` tells apart the items of a list (`subject` id, star count…),
    /// never personal data. The event also carries `screen` — the tracked
    /// screen on top, so a shared component reports the screen it is drawn
    /// on — `role`, and the context of the screens on view.
    func logTap(_ element: String, detail: String? = nil) {
        logEvent(AnalyticsEvent.uiTap, parameters: tapParameters(element, detail: detail))
    }

    func tapParameters(_ element: String, detail: String?) -> [String: Any] {
        var context: [String: String] = [:]
        for screen in screenStack {
            context.merge(screen.context) { _, new in new }
        }
        if let tapRole {
            context["role"] = tapRole
        }
        if let detail {
            context["detail"] = detail
        }
        context["screen"] = screenStack.last?.name ?? currentScreen
        context["element"] = element
        return AnalyticsService.limitedParameters(context)
    }

    /// Fits a tap's parameters to what Firebase Analytics keeps: names of at
    /// most 40 characters, string values of at most 100, and 25 parameters
    /// an event. Empty values are dropped; the core keys are kept first.
    static func limitedParameters(_ values: [String: String]) -> [String: Any] {
        let coreKeys = ["element", "screen", "detail", "role"]
        let otherKeys = values.keys.filter { !coreKeys.contains($0) }.sorted()
        var result: [String: Any] = [:]
        for key in coreKeys + otherKeys {
            guard result.count < maxEventParameters else { break }
            guard let value = values[key], !value.isEmpty,
                  !key.isEmpty, key.count <= maxParameterNameLength else { continue }
            result[key] = String(value.prefix(maxParameterValueLength))
        }
        return result
    }

    static let maxEventParameters = 25
    static let maxParameterNameLength = 40
    static let maxParameterValueLength = 100
    static let maxScreenStack = 20

    // MARK: - Purchase helpers

    /// Logs `begin_checkout` with the pricing option metadata.
    func logBeginCheckout(option: PricingOption) {
        let value = Double(option.priceCents) / 100.0
        let params: [String: Any] = [
            AnalyticsParameterItemID: option.id,
            AnalyticsParameterItemName: option.name,
            AnalyticsParameterItemCategory: option.type.rawValue,
            AnalyticsParameterPrice: value,
            AnalyticsParameterValue: value,
            AnalyticsParameterCurrency: option.currency,
            "minutes_granted": option.minutesGranted ?? 0,
            "purchase_sku": option.purchaseSKU ?? ""
        ]
        logEvent(AnalyticsEvent.beginCheckout, parameters: params)
    }

    /// Logs the GA4 `purchase` event after a successful payment. `option`
    /// describes what was bought; `transactionID` is the Stripe / PayPal
    /// session or order id we got back from the return URL.
    func logPurchase(option: PricingOption?, transactionID: String?) {
        var params: [String: Any] = [:]
        if let option {
            let value = Double(option.priceCents) / 100.0
            params[AnalyticsParameterItemID] = option.id
            params[AnalyticsParameterItemName] = option.name
            params[AnalyticsParameterItemCategory] = option.type.rawValue
            params[AnalyticsParameterPrice] = value
            params[AnalyticsParameterValue] = value
            params[AnalyticsParameterCurrency] = option.currency
            params["minutes_granted"] = option.minutesGranted ?? 0
            params["purchase_sku"] = option.purchaseSKU ?? ""
        }
        if let transactionID, !transactionID.isEmpty {
            params[AnalyticsParameterTransactionID] = transactionID
        }
        logEvent(AnalyticsEvent.purchase, parameters: params)
    }

    func logPurchaseOutcome(_ event: String, option: PricingOption?, transactionID: String?, reason: String? = nil) {
        var params: [String: Any] = [:]
        if let option {
            params[AnalyticsParameterItemID] = option.id
            params[AnalyticsParameterItemName] = option.name
            params[AnalyticsParameterPrice] = Double(option.priceCents) / 100.0
            params[AnalyticsParameterCurrency] = option.currency
        }
        if let transactionID, !transactionID.isEmpty {
            params[AnalyticsParameterTransactionID] = transactionID
        }
        if let reason, !reason.isEmpty {
            params["reason"] = reason
        }
        logEvent(event, parameters: params)
    }

    // MARK: - Crashlytics

    /// Reports `error` to Analytics (`app_error`) and Crashlytics (a log line
    /// and a non-fatal). `context` names where it happened.
    func recordError(_ error: Error, context: String? = nil) {
        reportError(source: context ?? "unknown", message: error.localizedDescription, error: error)
    }

    /// The one place errors are reported, from `recordError` and from every
    /// `logger.error`. Crashlytics always gets the log line; the Analytics
    /// event and the non-fatal are sent at most once a minute per source and
    /// message.
    func reportError(source: String, message: String, error: Error?) {
        guard ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1" else { return }
        let crashlytics = Crashlytics.crashlytics()
        crashlytics.log("error in \(source): \(message)")

        let key = "\(source)|\(message)"
        let now = Date()
        if let last = lastErrorReport[key], now.timeIntervalSince(last) < 60 {
            return
        }
        lastErrorReport[key] = now

        var params: [String: Any] = [
            "source": String(source.prefix(100)),
            "message": String(message.prefix(100))
        ]
        if let error {
            let nsError = error as NSError
            params["error_domain"] = String(nsError.domain.prefix(100))
            params["error_code"] = nsError.code
        }
        Analytics.logEvent(AnalyticsEvent.appError, parameters: params)

        // A logged message has no Error of its own; its source is the domain,
        // so Crashlytics groups each call site as one issue.
        crashlytics.record(error: error ?? NSError(
            domain: source,
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: message]
        ), userInfo: ["source": source])
    }

    /// Emits a `firestore_permission_denied` analytics event when `error`
    /// looks like a Firestore permission failure. Safe to call on any
    /// error — non-matching errors are ignored. Cross-platform: matches
    /// both the iOS NSError domain/code and the message string used on
    /// Android (Skip) builds.
    func recordPermissionIfNeeded(_ error: Error, context: String) {
        let nsError = error as NSError
        let isFirestoreDomain = nsError.domain == "FIRFirestoreErrorDomain" && nsError.code == 7
        let message = error.localizedDescription.lowercased()
        let messageMatches = message.contains("permission_denied")
            || message.contains("missing or insufficient permissions")
            || message.contains("insufficient permissions")
        guard isFirestoreDomain || messageMatches else { return }
        logEvent(AnalyticsEvent.firestorePermissionDenied, parameters: [
            "context": context,
            "message": error.localizedDescription
        ])
    }

    func log(_ message: String) {
        Crashlytics.crashlytics().log(message)
    }

    #if DEBUG
    func triggerCrashlyticsTestCrash() {
        Crashlytics.crashlytics().log("debug_crashlytics_test_crash")
        #if os(Android)
        AndroidCrashlyticsBridge.triggerTestCrash()
        #else
        fatalError("Debug Crashlytics test crash")
        #endif
    }
    #endif

    // MARK: - Helpers

    /// `student_home` → `Student Home`.
    static func screenTitle(for screen: String) -> String {
        screen.replacingOccurrences(of: "_", with: " ").capitalized
    }

    /// Firebase Analytics on iOS only accepts `NSNumber` / `NSString` /
    /// boxed Swift primitives in the parameters dict. We do a defensive
    /// pass to coerce values into safe types and drop nil entries.
    private static func sanitize(_ parameters: [String: Any]?) -> [String: Any]? {
        guard let parameters else { return nil }
        var result: [String: Any] = [:]
        for (key, value) in parameters {
            switch value {
            case let v as String:
                result[key] = v
            case let v as Bool:
                result[key] = v ? 1 : 0
            case let v as Int:
                result[key] = v
            case let v as Int64:
                result[key] = v
            case let v as Double:
                result[key] = v
            case let v as Float:
                result[key] = Double(v)
            default:
                result[key] = "\(value)"
            }
        }
        return result
    }
}

// MARK: - SwiftUI helpers

 struct TrackScreenModifier: ViewModifier {
    let screen: String
    let context: [String: String]

    func body(content: Content) -> some View {
        content
            .onAppear {
                AnalyticsService.shared.screenAppeared(screen, context: context)
                AnalyticsService.shared.logScreen(screen)
            }
            .onDisappear {
                AnalyticsService.shared.screenDisappeared(screen)
            }
            .onChange(of: context) { _, newContext in
                AnalyticsService.shared.updateScreenContext(screen, context: newContext)
            }
    }
}

/// Counts a tap on a control: call it first thing in the control's action.
/// Like `trackScreen`, it is instrumentation rather than view logic, so views
/// call it directly. See `AnalyticsService.logTap`.
@MainActor
func trackTap(_ element: String, detail: String? = nil) {
    AnalyticsService.shared.logTap(element, detail: detail)
}

extension View {
    /// Records a `screen_view` Analytics event when the view appears, and
    /// makes it the screen every tap reports while it is on top. `context`
    /// is sent with each of those taps — ids and enum cases (`question_id`,
    /// `session_tab`), never localized text or personal data — and follows
    /// the values it is built from. Use one of the `AnalyticsScreen`
    /// constants for the name.
    func trackScreen(_ screen: String, context: [String: String] = [:]) -> some View {
        modifier(TrackScreenModifier(screen: screen, context: context))
    }
}
