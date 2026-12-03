//
//  UserService.swift
//  teacher-minute
//
//  Created by Yaron Jackoby on 07/05/2026.
//

import Foundation

#if !os(Android)
import FirebaseFirestore
import FirebaseAuth
#else
import SkipFirebaseFirestore
import SkipFirebaseAuth
#endif

// MARK: - Completion state returned after login

enum OnboardingResume: Equatable {
  case teacherIdentityVerification    // teacher: docs not uploaded
  case teacherSubjects                // teacher: subjects not chosen
  case completeProfile(role: AuthRole)// profile fields missing
  case home(role: AuthRole)           // fully complete
  case otherApp(role: AuthRole)       // the account's role is the other app's
}

@MainActor
final class UserService {
  static let shared = UserService()
  private init() {}
  
  // MARK: - Save
  
  func saveProfile(_ profile: UserProfile) async throws {
	let db = Firestore.firestore()
	try await db.collection("users")
	  .document(profile.uid)
	  .setData(profile.firestoreData, merge: true)
	logger.info("Saved profile for uid: \(profile.uid)")
  }
  
  /// The profile of a student who started without an account: the role, so
  /// the app and backend treat them as a student, and nothing else. There is
  /// no name, email or phone to save until they register.
  func saveAnonymousStudentProfile(uid: String) async throws {
	try await Firestore.firestore().collection("users").document(uid).setData([
	  "uid": uid,
	  "role": AuthRole.student.rawValue,
	  "isAnonymous": true,
	  "createdAt": ISO8601DateFormatter().string(from: Date()),
	  "currency": LessonFormatting.defaultCurrencyCode,
	], merge: true)
	logger.info("Saved anonymous student profile for uid: \(uid)")
  }

  /// Stamps a new account with the role of the app it was made in.
  ///
  /// The installed app decides the role, so it is written the moment the
  /// account exists rather than at the end of onboarding: an account whose
  /// owner stops halfway is still a student or a teacher, never neither.
  /// Only for an account that has no role yet — an existing role is never
  /// overwritten, since an account of the other app is refused, not converted.
  func saveAppRole(uid: String) async throws {
	try await Firestore.firestore().collection("users").document(uid).setData([
	  "uid": uid,
	  "role": AuthRole.appRole.rawValue,
	], merge: true)
	logger.info("[UserService] saved app role \(AuthRole.appRole.rawValue) for uid: \(uid)")
  }

  /// An anonymous student's account now has an email or a provider linked
  /// to it: the same uid, no longer anonymous.
  func markAnonymousProfileRegistered(uid: String) async throws {
	try await Firestore.firestore().collection("users").document(uid).setData([
	  "isAnonymous": false,
	], merge: true)
	logger.info("Marked anonymous student profile registered for uid: \(uid)")
  }

  // MARK: - Fetch raw Firestore document
  
  func fetchRaw(uid: String) async throws -> [String: Any]? {
	let db = Firestore.firestore()
	let snap = try await db.collection("users").document(uid).getDocument()
	guard snap.exists else { return nil }
	return snap.data()
  }
  
  func fetchProfileSummary(uid: String) async throws -> UserProfileSummary? {
			guard let data = try await fetchRaw(uid: uid) else { return nil }
			return UserProfileSummary(uid: uid, data: data)
  }

  /// The email of the student's vaulted PayPal account (see FunctionsService's
  /// savePayPalVault/chargeSavedPayPal), or `nil` if none is saved.
  func fetchSavedPayPalEmail(uid: String) async throws -> String? {
    guard let data = try await fetchRaw(uid: uid),
          let savedPayPal = data["savedPayPal"] as? [String: Any],
          let email = savedPayPal["email"] as? String,
          !email.isEmpty
    else { return nil }
    return email
  }

  func isTeacherVerified(uid: String) async throws -> Bool {
    let db = Firestore.firestore()
    let snap = try await db.collection("teachers").document(uid).getDocument()
    guard snap.exists, let verifiedAt = snap.data()?["verifiedAt"] else { return false }

    if let value = verifiedAt as? String {
      return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    if verifiedAt is NSNull {
      return false
    }

    return true
  }

  func updateProfileFields(uid: String, fields: [String: String]) async throws {
    guard !fields.isEmpty else { return }
    let db = Firestore.firestore()
    try await db.collection("users").document(uid).setData(fields, merge: true)
    logger.info("Updated profile fields for uid: \(uid)")
  }

  /// Persists the "Show my profile image" privacy preference as a boolean so
  /// the backend can decide whether to share the user's photo with the other
  /// session participant.
  func updateShowProfileImage(uid: String, enabled: Bool) async throws {
    let db = Firestore.firestore()
    try await db.collection("users").document(uid).setData([
      "showProfileImage": enabled,
      "updatedAt": ISO8601DateFormatter().string(from: Date())
    ], merge: true)
    logger.info("Updated showProfileImage for uid: \(uid) enabled=\(enabled)")
  }

  func updateCurrency(uid: String, currency: String) async throws {
    let normalized = currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    guard normalized.count == 3 else { return }
    let db = Firestore.firestore()
    try await db.collection("users").document(uid).setData(["currency": normalized], merge: true)
    logger.info("Updated currency for uid: \(uid) currency=\(normalized)")
  }
  
  func deleteUserData(uid: String) async throws {
	let db = Firestore.firestore()
	try await db.collection("users").document(uid).delete()
	logger.info("Deleted user profile for uid: \(uid)")
  }
  
  // MARK: - Unread messages

  func hasUnreadMessages(uid: String) async -> Bool {
    do {
      let messages = try await NotificationMessageService.shared.fetchMessages(uid: uid)
      return messages.contains { !$0.isRead }
    } catch {
      logger.error("[UserService] failed checking unread messages: \(error.localizedDescription)")
      AnalyticsService.shared.recordPermissionIfNeeded(error, context: "UserService.hasUnreadMessages")
      return false
    }
  }

  // MARK: - Determine where to resume onboarding

  /// Where a new account starts. The app decides the role now, not the user,
  /// so this is what the old role screen's Continue did for this app's role:
  /// a teacher verifies their identity first while `teacher_identity_onboarding`
  /// is on, and otherwise goes straight to the profile, as a student does.
  var onboardingStart: OnboardingResume {
	let role = AuthRole.appRole
	let verifiesIdentityFirst = role == .teacher
	  && RemoteConfigService.shared.getBool("teacher_identity_onboarding", default: false)
	return verifiesIdentityFirst ? .teacherIdentityVerification : .completeProfile(role: role)
  }

  func resumeRoute(uid: String) async throws -> OnboardingResume {
	// A student who started without an account has nothing to complete: they
	// go home, where they can ask a question straight away. Only the student
	// app offers that start, but an anonymous session is the student's either
	// way. The profile is written again if the one written at the start was lost.
	if Auth.auth().currentUser?.isAnonymous == true {
	  if (await attempt({ try await fetchRaw(uid: uid) }))?["role"] == nil {
		await attempt({ try await saveAnonymousStudentProfile(uid: uid) })
	  }
	  return .home(role: .student)
	}

	// An account with no role yet — new, or made before the role was written
	// at sign-up — takes this app's role now and starts onboarding.
	let fetched = try await fetchRaw(uid: uid)
	let roleString = fetched?["role"] as? String ?? ""
	guard let data = fetched, !roleString.isEmpty else {
	  await attempt({ try await saveAppRole(uid: uid) })
	  return onboardingStart
	}
	let role: AuthRole = roleString == "teacher" ? .teacher : .student
	guard role == AuthRole.appRole else { return .otherApp(role: role) }

			let hasName  = !(data["fullName"] as? String ?? "").isEmpty
			let hasPhone = !(data["phoneNumber"] as? String ?? "").isEmpty

		if role == .teacher {
	  let docs = data["uploadedDocuments"] as? [String] ?? []
	  // Only the front of the government ID is mandatory to finish onboarding;
	  // the back / credentials / selfie stay optional (bug #24).
	  let hasIdentityDocs = docs.contains { $0.contains("_front") }

	  let subjectSelections = data["subjectSelections"] as? [String: [String]] ?? [:]
	  let hasSubjects = subjectSelections.values.contains { !$0.isEmpty }

	  // Whether a teacher who is already signed in, but never uploaded an ID,
	  // is sent to verification on launch.
	  //
	  // Its own flag rather than the `teacher_identity_onboarding` one the
	  // sign-up path reads: the two catch different people — that one only
	  // ever sees a teacher creating an account, this one every teacher who
	  // signed up while it was off — so turning the step on for new teachers
	  // should not, on its own, round up the existing ones at next launch.
	  let verifiesIdentityOnLaunch = RemoteConfigService.shared.getBool(
		"teacher_identity_on_launch", default: false
	  )
	  // A teacher who has not finished onboarding (no name yet) resumes it
	  // where the sign-up flow left them. The role is written at sign-up now,
	  // so having one no longer means onboarding is done. With
	  // `teacher_identity_onboarding` on, sign-up runs identity → subjects →
	  // profile; with it off, it goes straight to the profile.
	  if !hasName {
		if RemoteConfigService.shared.getBool("teacher_identity_onboarding", default: false) {
		  if !hasIdentityDocs { return .teacherIdentityVerification }
		  if !hasSubjects { return .teacherSubjects }
		}
		return .completeProfile(role: .teacher)
	  }
	  if verifiesIdentityOnLaunch, !hasIdentityDocs { return .teacherIdentityVerification }
	  if !hasSubjects      { return .teacherSubjects }
			  if !(hasName && hasPhone) { return .completeProfile(role: .teacher) }
		  return .home(role: .teacher)
	} else {
	  // Phone is optional for students in CompleteProfileViewModel; date of
	  // birth is collected later from Profile, so it no longer gates onboarding.
		  let hasProfile = hasName
	  if !hasProfile { return .completeProfile(role: .student) }
	  return .home(role: .student)
	}
  }

  /// Ends the session of an account that belongs to the other app.
  ///
  /// Only Firebase's session ends. `AuthService.signOut` would also mark the
  /// account's teacher presence offline, and a teacher who opens the student
  /// app by mistake may well be online in Pro Teacher at that moment.
  func signOutOtherAppAccount(role: AuthRole) {
	AnalyticsService.shared.logEvent(AnalyticsEvent.otherAppAccountRefused, parameters: [
	  "account_role": role.rawValue,
	  "app_role": AuthRole.appRole.rawValue,
	])
	do {
	  try Auth.auth().signOut()
	  logger.info("[Auth] signed out a \(role.rawValue) account, which belongs to \(role.appName)")
	} catch {
	  logger.error("[Auth] could not sign out a \(role.rawValue) account: \(error)")
	}
  }
}
