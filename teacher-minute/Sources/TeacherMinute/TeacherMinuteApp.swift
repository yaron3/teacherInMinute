import Foundation
import SkipFuse
import SwiftUI
#if canImport(FirebaseCore)
import FirebaseCore
#else
import SkipFirebaseCore
#endif
#if !os(Android)
import FirebaseAuth
#else
import SkipFirebaseAuth
#endif


/// A logger for the TeacherMinute module. Its `error`s also reach Analytics
/// and Crashlytics (`AppLogger`).
let logger = AppLogger(subsystem: "com.yaronj.tim", category: "TeacherMinute")

/// The shared top-level view for the app, loaded from the platform-specific App delegates below.
///
/// The default implementation merely loads the `ContentView` for the app and logs a message.
/* SKIP @bridge */public struct TeacherMinuteRootView : View {
  @State  var router = AppRouter()
  @State var isLaunching = true
  @State var emailLink = EmailVerificationLinkViewModel.shared
  @AppStorage(LocalizationSupport.languagePreferenceKey) var languagePreference = SettingsLanguageChoice.system.rawValue

  /* SKIP @bridge */public init() {
    TeacherMinuteAppDelegate.shared.onInit()
  }


      public var body: some View {
			@Bindable var router = router
			ZStack {
			Group {
			  switch router.rootScreen {
				case .mainTabs(let role):
				  MainTabView(userMode: AppUserMode(role: role))
				case .welcome:
				  NavigationStack(path: $router.path) {
					signedOutRoot
					  .navigationDestination(for: AppRoute.self) { route in
						switch route {
						  case .createAccount:
							createAccountScreen
						  case .login:
							loginScreen
						  case .teacherIdentityVerification:
							TeacherIdentityVerificationView()
							  .trackScreen(AnalyticsScreen.teacherIdentity)
						  case .teacherSubjects:
							TeacherSubjectsView()
						  case .completeProfile(let role):
							completeProfileScreen(role: role)
						  case .verifyEmail(let email):
							VerifyEmailView(email: email)
						  case .permissionsSetup(let role):
							PermissionsSetupView(role: role)
							  .trackScreen(AnalyticsScreen.permissionsSetup)
						  case .studentHome:
							StudentHomeView()
							  .trackScreen(AnalyticsScreen.studentHome)
						  case .teacherDashboard:
							TeacherDashboardView()
							  .trackScreen(AnalyticsScreen.teacherDashboard)
						}
					  }
				  }
			  }
				}

				// Over every screen, signed in or not, and under the splash so it
				// appears as the splash fades.
				ImportantMessageOverlay()

				if isLaunching {
				  LaunchSplashView()
					.transition(.opacity)
				}

#if DEBUG && !os(Android)
				if SessionTypeUITestHarness.isRequested {
				  SessionTypeUITestHarness()
				}
				if StudentTutorialUITestHarness.isRequested {
				  StudentTutorialUITestHarness()
				}
#endif
				}
				// The welcome branch owns a NavigationStack bound to the router's
				// path, and after a login that stack is displaying a pushed
				// `.login` route at the moment the root swaps to the tab bar.
				// Without an identity of its own the old subtree survived the
				// swap on Android and kept the login screen on screen, so a
				// successful sign-in looked like a failed one.
				.id(router.rootScreen)
				.environment(\.appRouter, router)
            .environment(\.locale, LocalizationSupport.locale(languagePreference: languagePreference))
            .environment(\.layoutDirection, LocalizationSupport.layoutDirection(languagePreference: languagePreference))
            // Both apps are drawn on the brand's dark ground throughout.
            .preferredColorScheme(.dark)
            .id(languagePreference)
            .onAppear {
              LocalizationSupport.applyPlatformLayoutDirection(languagePreference: languagePreference)
            }
            .onChange(of: languagePreference) { _, newValue in
              LocalizationSupport.applyPlatformLayoutDirection(languagePreference: newValue)
            }
            .onOpenURL { url in
              logger.info("[PaymentReturn] root onOpenURL received \(url.absoluteString)")
#if canImport(UIKit)
              // PayPal's native checkout coming back (Universal Link or the
              // scheme fallback): its SDK finishes the purchase in progress.
              if PayPalCheckoutService.shared.handleReturnURL(url) { return }
#endif
              // Both share the app's scheme; a verification result is not a
              // payment return.
              if !emailLink.handle(url: url) {
                PaymentReturnStore.shared.handle(url: url)
              }
            }
            // Over whatever screen is up: the link can be opened at any point,
            // with the app in the background on any tab.
            .appDialog(
              emailLink.dialog?.title ?? "",
              isPresented: Binding(
                get: { emailLink.dialog != nil },
                set: { if !$0 { emailLink.dismissDialog() } }
              ),
              message: emailLink.dialog?.message,
              actions: [AppDialogAction(emailLink.okLabel)]
            )
					.task {
				  logger.info("Skip app logs are viewable in the Xcode console for iOS; Android logs can be viewed in Studio or using adb logcat")
				  let splashShownAt = Date()
				  let remoteConfigReady = await RemoteConfigService.shared.readyForLaunch()
				  logger.info("[RemoteConfig] launch gate finished ready=\(remoteConfigReady)")
				  await performLaunchSessionResume()
				  await holdSplashForMinimumDuration(since: splashShownAt)
				  withAnimation(.easeOut(duration: 0.25)) {
				isLaunching = false
			  }
			}
  }

  /// The first screen of a signed-out session. A student starts from the intro,
  /// without an account, and logs in to an existing one from the home screen's
  /// menu; a teacher registers or signs in on the welcome screen.
  @ViewBuilder
  var signedOutRoot: some View {
	if AuthRole.appRole == .student {
	  StudentIntroView()
	} else {
	  WelcomeView()
		.trackScreen(AnalyticsScreen.welcome)
	}
  }

  var loginScreen: some View {
	LoginView()
  }

  var createAccountScreen: some View {
	CreateAccountView()
  }

  func completeProfileScreen(role: AuthRole) -> some View {
	CompleteProfileView(viewModel: CompleteProfileViewModel(role: role))
  }

  /// Keeps the splash up until it has been on screen for the Remote Config
  /// minimum. A launch that already took that long dismisses it at once.
  private func holdSplashForMinimumDuration(since shownAt: Date) async {
	let minimumSeconds = await SettingsRemoteConfigService.shared.fetchLaunchSplashMinimumSeconds()
	let remainingSeconds = minimumSeconds - Date().timeIntervalSince(shownAt)
	guard remainingSeconds > 0 else { return }
	try? await Task.sleep(nanoseconds: UInt64(remainingSeconds * 1_000_000_000))
  }

  private func performLaunchSessionResume() async {
	#if !targetEnvironment(preview)
	// From here on, a session that ends on its own returns the app to sign-in.
	router.followAuthState()
	guard router.path.isEmpty else { return }
	guard let uid = Auth.auth().currentUser?.uid else { return }
	// A session whose account is gone would otherwise go home and fail at
	// every call that needs a token.
	if await StoredSession.endIfDead() {
	  router.signOut()
	  return
	}
	do {
	  let resume = try await UserService.shared.resumeRoute(uid: uid)
	  if case .otherApp(let role) = resume {
		// Mostly a student whose app has just updated into Pro Teacher, still
		// signed in from before the apps split. Sign-in turns such an account
		// away too, but a session can outlive that check: resolving the route
		// can fail after Firebase has signed in, and a role can change after
		// the fact. Either way it ends here, and the welcome screen says which
		// app the account belongs to.
		UserService.shared.signOutOtherAppAccount(role: role)
		router.resume(resume)
		return
	  }
	  router.resume(resume)
	  logger.info("[Auth] auto-login restored session uid=\(uid)")
	} catch {
	  logger.error("[Auth] auto-login failed: \(error)")
	}
	#endif
  }
}

/// Global application delegate functions.
///
/// These functions can update a shared observable object to communicate app state changes to interested views.
/* SKIP @bridge */public final class TeacherMinuteAppDelegate : Sendable {
  /* SKIP @bridge */public static let shared = TeacherMinuteAppDelegate()
  
  nonisolated(unsafe) private(set) var isInForeground = true
  
  private init() {
  }
  /* SKIP @bridge */@MainActor public func onInit() {
			logger.debug("onInit")
			if FirebaseApp.app() == nil {
			  // Debug builds launched with `-firebaseEmulatorHost` run against
			  // the local emulators, with Analytics and Crashlytics off.
			  if !FirebaseEmulator.configureIfRequested() {
				FirebaseApp.configure()
				logger.info("Firebase configured")
				AnalyticsService.shared.start()
			  }
			}
			RemoteConfigService.shared.start()
			PushNotificationService.shared.configureDelegates()
		  }
  
  /* SKIP @bridge */public func onLaunch() {
		logger.debug("onLaunch")
  }
  
  /* SKIP @bridge */public func onResume() {
			logger.debug("onResume")
    isInForeground = true
    Task { @MainActor in
      LocalNotificationService.shared.resetDeliveredCache()
#if !os(Android)
      PushNotificationService.shared.clearInviteNotifications()
#endif
    }
  }
  
  /* SKIP @bridge */public func onPause() {
			logger.debug("onPause")
    isInForeground = false
  }
  
  /* SKIP @bridge */public func onStop() {
			logger.debug("onStop")
    isInForeground = false
  }
  
  /* SKIP @bridge */public func onDestroy() {
		logger.debug("onDestroy")
  }
  
  /* SKIP @bridge */public func onLowMemory() {
		logger.debug("onLowMemory")
  }
}
