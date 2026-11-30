//
//  MockChatSessionViewModel.swift
//  teacher-minute
//
//  Created by Yaron Jackoby on 13/05/2026.
//

import Foundation
import Observation
import SkipFuse
#if !os(Android)
import LiveKit
#endif

@Observable
@MainActor
final class MockChatSessionViewModel: ChatSessionViewModeling {
  let questionId: String
  let role: String
  let teacherId: String
  var messages: [ChatMessage]
  var boardStrokes: [BoardStroke]
  var boardViewports: [String: BoardViewport] = [:]
  var chatPausedStates: [String: Bool] = [:]
  var mediaPendingStates: [String: Bool] = [:]
  var mediaDeviceStates: [String: MediaDeviceState] = [:]
  var errorMessage: String?
  var isConnecting: Bool
  private(set) var isInSetup: Bool
  let hasUnreadChat = false
  /// Settable so the UI test harness can have the mascot point at the board.
  var hasUnreadBoard = false
  let incomingFormulaCount = 0
  var isMicMuted = false
  var isCameraOff = false
  var isCameraPausedForChat = false
  var isListenOnly = false
  let participantName: String
  let participantImageURL: String
  let currentUserImageURL: String
  let originalQuestion: String
  let questionPhotoUrls: [String]
  let primaryAmountTitle: String
  let primaryAmountSubtitle: String
  let sessionNoticeText: String
  let sessionStartedAt: Double
  let pricePerMinuteCents: Int
  let teacherSharePercent: Double
  var onChatPausedUpdated: (([String: Bool]) -> Void)?
  var onMediaPendingUpdated: (([String: Bool]) -> Void)?
  var onConnectingUpdated: ((Bool) -> Void)?
  /// Announced as soon as a screen listens, the way the real session reports
  /// its first reading of the question node.
  var onSessionDetailsUpdated: (() -> Void)? {
    didSet {
      guard onSessionDetailsUpdated != nil else { return }
      Task { @MainActor in self.onSessionDetailsUpdated?() }
    }
  }
  var onSessionEnded: (() -> Void)?

  private let currentUid = "mock-current-user"

  /// The medium both sides see. Switched by this side through
  /// `publishConversationType`, and by the pretend other side through
  /// `simulatePeerConversationType`.
  private(set) var sharedConversationType: String
  var liveKitRoom = ""
  var liveKitToken = ""
  var lastSeenSharedConversationType = ""

  init(
    questionId: String = "mock-question",
    role: String = "student",
    teacherId: String = "mock-teacher",
    messages: [ChatMessage] = [],
    boardStrokes: [BoardStroke] = [],
    isConnecting: Bool = false,
    participantName: String = "Michael",
    participantImageURL: String = "",
    currentUserImageURL: String = "",
    originalQuestion: String = "How do I solve quadratic equations using the quadratic formula? I'm confused about the discriminant.",
    questionPhotoUrls: [String] = [],
    sessionNoticeText: String = "Session started - Billing active",
    sessionStartedAt: Double = Date().timeIntervalSince1970 * 1000.0 - 83_000.0,
    pricePerMinuteCents: Int = 60,
    teacherSharePercent: Double = 75,
    conversationType: String = "text"
  ) {
    self.questionId = questionId
    self.role = role
    self.teacherId = teacherId
    self.messages = messages.isEmpty ? Self.defaultMessages(currentRole: role) : messages
    self.boardStrokes = boardStrokes
    self.isConnecting = isConnecting
    self.isInSetup = isConnecting
    self.participantName = participantName
    self.participantImageURL = participantImageURL
    self.currentUserImageURL = currentUserImageURL
    self.originalQuestion = originalQuestion
    self.questionPhotoUrls = questionPhotoUrls
    let isTeacherRole = Self.isTeacherRole(role)
    self.primaryAmountTitle = isTeacherRole ? LocalizationSupport.localized("Live Earnings") : LocalizationSupport.localized("Session Cost")
    self.primaryAmountSubtitle = isTeacherRole ? "Your share (\(Int(teacherSharePercent))%)" : "Total so far"
    self.sessionNoticeText = sessionNoticeText
    self.sessionStartedAt = sessionStartedAt
    self.pricePerMinuteCents = pricePerMinuteCents
    self.teacherSharePercent = teacherSharePercent
    self.sharedConversationType = conversationType
  }

  func publishConversationType(_ conversationType: String) async -> String? {
    sharedConversationType = conversationType
    onSessionDetailsUpdated?()
    return nil
  }

  func finishSetup() {
    isInSetup = false
  }

  func reportConnected() {}

  /// No other side to wait for: a preview goes straight into the lesson.
  var hasLessonStarted = true

  func sessionTabChanged(showsChat: Bool, showsBoard: Bool) {}

  /// A room that is never reached: the mock has no backend to mint one.
  func fetchMediaCredentials() async -> MediaCredentials? {
    MediaCredentials(room: "mock-room", token: "mock-token")
  }

  // MARK: Media
  //
  // No room: a connect succeeds at once and nothing is published, so a preview
  // or a UI test never reaches the LiveKit server.

  private(set) var mediaConnectionPhase: MediaConnectionPhase = .idle
  let mediaDidFallBackToAudioOnly = false
  var onMediaTracksUpdated: (@MainActor @Sendable () -> Void)?

  func mediaQuality() -> SessionMediaQuality { .good }

  func connectMedia(enableVideo: Bool, publishMicrophone: Bool) {
    mediaConnectionPhase = .connected
  }

  func waitUntilMediaConnected() async -> Bool {
    mediaConnectionPhase == .connected
  }

  func disconnectMedia() async {
    mediaConnectionPhase = .idle
  }

  func setMicrophoneEnabled(_ enabled: Bool) async {}

  func setCameraEnabled(_ enabled: Bool) async {}

#if !os(Android)
  var localCameraVideoTrack: VideoTrack? { nil }
  var remoteCameraVideoTrack: VideoTrack? { nil }
#endif

  /// Plays the other participant switching the lesson.
  func simulatePeerConversationType(_ conversationType: String) {
    sharedConversationType = conversationType
    onSessionDetailsUpdated?()
  }

  // MARK: Asking for sound or video
  //
  // No other side: `simulateTeacherMediaRequest` and `simulateStudentAnswer`
  // play it.

  private(set) var outgoingMediaRequestType: String?
  private(set) var mediaRequestOutcome: LessonMediaRequestOutcome?
  private(set) var incomingMediaRequestType: String?

  func sendMediaRequest(_ conversationType: String) async -> String? {
    outgoingMediaRequestType = conversationType
    mediaRequestOutcome = nil
    return nil
  }

  func cancelMediaRequest() {
    outgoingMediaRequestType = nil
  }

  func answerMediaRequest(_ answer: LessonMediaAnswer) async -> String? {
    guard let type = incomingMediaRequestType else { return nil }
    incomingMediaRequestType = nil
    if answer != .decline {
      lastSeenSharedConversationType = type
      sharedConversationType = type
    }
    return nil
  }

  func acknowledgeMediaRequestOutcome() {
    mediaRequestOutcome = nil
  }

  /// Plays the teacher asking this student for audio or video. Nil takes it back.
  func simulateTeacherMediaRequest(_ conversationType: String?) {
    incomingMediaRequestType = conversationType
  }

  /// Plays the student answering this teacher's ask, switching the lesson on
  /// an approval as the real student does.
  func simulateStudentAnswer(_ answer: LessonMediaAnswer) {
    guard let type = outgoingMediaRequestType else { return }
    outgoingMediaRequestType = nil
    switch answer {
    case .full:
      mediaRequestOutcome = .approvedFull(type)
    case .teacherOnly:
      mediaRequestOutcome = .approvedTeacherOnly(type)
    case .decline:
      mediaRequestOutcome = .declined(type)
    }
  }

  /// Plays the other participant muting their microphone or turning off their
  /// camera.
  func simulatePeerMediaState(_ state: MediaDeviceState) {
    mediaDeviceStates["peer"] = state
  }

  // MARK: Connecting
  //
  // No other side to hear from: `simulatePeerSetupSignal` plays it.

  private(set) var peerSetup = PeerSetupTracker()
  var onPeerSetupUpdated: (() -> Void)?
  var peerSetupPrompt: PeerSetupPrompt? { peerSetup.prompt }
  var peerAwaitedPermission: CapturePermissionKind? { peerSetup.peerAwaitedPermission }
  var isPeerFinishingSetup: Bool { peerSetup.isPeerFinishingSetup }
  var finishesSetupInSettings = false
  var returnsFromSettings = false

  func startWatchingPeerSetup() {}

  func setSelfAwaitingPermission(_ kind: CapturePermissionKind?) {}

  func announceFinishingSetup() async {}

  func waitForPeerPermission() {
    peerSetup.waitForPeerPermission()
    onPeerSetupUpdated?()
  }

  func cancelSetup() {}

  func acknowledgePeerCancelled() {}

  /// Plays the other participant's setup: a permission prompt, or leaving.
  func simulatePeerSetupSignal(_ signal: ConnectionSetupSignal?) {
    peerSetup.receive(signal)
    onPeerSetupUpdated?()
  }

  func start() {
    onConnectingUpdated?(isConnecting)
    Task {
      if isConnecting {
        try? await Task.sleep(nanoseconds: 300_000_000)
        isConnecting = false
        onConnectingUpdated?(false)
      }
    }
  }

  func stop() {
    isConnecting = true
    onConnectingUpdated?(true)
  }

  func primaryAmountText(at date: Date) -> String {
    let elapsedMinutes = Double(sessionDurationSeconds(at: date)) / 60.0
    let grossCents = elapsedMinutes * Double(pricePerMinuteCents)
    let cents = Self.isTeacherRole(role) ? grossCents * (teacherSharePercent / 100.0) : grossCents
    return String(format: "$%.2f", max(0, cents) / 100.0)
  }

  func sessionTimeText(at date: Date) -> String {
    let seconds = sessionDurationSeconds(at: date)
    return String(format: "%02d:%02d", seconds / 60, seconds % 60)
  }

  func messageTimeText(createdAt: Double, at date: Date) -> String {
    let elapsed = max(0, Int(date.timeIntervalSince1970 - createdAt / 1000.0))
    if elapsed < 60 { return "Just now" }
    let minutes = elapsed / 60
    if minutes < 60 { return minutes == 1 ? "1 min ago" : "\(minutes) min ago" }
    let hours = minutes / 60
    return hours == 1 ? "1 hr ago" : "\(hours) hrs ago"
  }

  func localMessage(text: String) -> ChatMessage {
    ChatMessage(
      id: "mock-local-\(Date().timeIntervalSince1970)",
      text: text,
      senderUid: currentUid,
      senderRole: role,
      createdAt: Date().timeIntervalSince1970 * 1000.0,
      isMine: true
    )
  }

  func localStroke(points: [BoardPoint]) -> BoardStroke {
    BoardStroke(
      id: "mock-local-\(Date().timeIntervalSince1970)",
      points: points,
      createdAt: Date().timeIntervalSince1970 * 1000.0,
      isMine: true
    )
  }

  func send(_ messageText: String) {
    let text = messageText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let message = localMessage(text: text)
    messages.append(message)
  }

  func sendQuestionFormula(_ formulaText: String) {
    send(formulaText)
  }

  func sendStroke(_ points: [BoardPoint]) {
    guard !points.isEmpty else { return }
    let stroke = localStroke(points: points)
    boardStrokes.append(stroke)
  }

  func clearBoard() {
    boardStrokes.removeAll()
  }

  func eraseBoardStrokes(_ ids: [String]) {
    let erased = Set(ids)
    boardStrokes.removeAll { erased.contains($0.id) }
  }

  func updateBoardViewport(_ viewport: BoardViewport) {
    boardViewports[role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = viewport
  }

  func setSelfChatPaused(_ paused: Bool) {
    let key = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    chatPausedStates[key.isEmpty ? "participant" : key] = paused
    onChatPausedUpdated?(chatPausedStates)
  }

  func peerChatPaused() -> Bool {
    let selfKey = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    for (key, value) in chatPausedStates where key != selfKey && value {
      return true
    }
    return false
  }

  func setSelfMediaPending(_ pending: Bool) {
    let key = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    mediaPendingStates[key.isEmpty ? "participant" : key] = pending
    onMediaPendingUpdated?(mediaPendingStates)
  }

  func peerMediaPending() -> Bool {
    let selfKey = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    for (key, value) in mediaPendingStates where key != selfKey && value {
      return true
    }
    return false
  }

  func setSelfMediaState(_ state: MediaDeviceState) {
    let key = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    mediaDeviceStates[key.isEmpty ? "participant" : key] = state
  }

  func peerMediaState() -> MediaDeviceState? {
    let selfKey = role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    for (key, value) in mediaDeviceStates where key != selfKey {
      return value
    }
    return nil
  }

  func endLesson() async {
  }

  private static func defaultMessages(currentRole: String) -> [ChatMessage] {
    [
      ChatMessage(
        id: "mock-1",
        text: "Hi! Let me help you with the quadratic formula. First, can you show me the specific problem you're working on?",
        senderUid: currentRole == "teacher" ? "mock-current-user" : "mock-other-user",
        senderRole: "teacher",
        createdAt: Date().timeIntervalSince1970 * 1000.0 - 120_000.0,
        isMine: currentRole == "teacher"
      ),
      ChatMessage(
        id: "mock-2",
        text: "Sure! It's x^2 - 5x + 6 = 0",
        senderUid: currentRole == "student" ? "mock-current-user" : "mock-other-user",
        senderRole: "student",
        createdAt: Date().timeIntervalSince1970 * 1000.0 - 60_000.0,
        isMine: currentRole == "student"
      ),
	  ChatMessage(
		id: "mock-3",
		text: "Do you know the quadratic formula? It's -b ± √(b^2 - 4ac) / 2a. Let's try it out with x^2 - 5x + 6 = 0",
		senderUid: currentRole == "student" ? "mock-current-user" : "mock-other-user",
		senderRole: "teacher",
		createdAt: Date().timeIntervalSince1970 * 1000.0 - 30_000.0,
		isMine: currentRole == "teacher"
	  )
    ]
  }

  private static func isTeacherRole(_ role: String) -> Bool {
    role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "teacher"
  }

  func sessionDurationSeconds(at date: Date) -> Int {
    max(0, Int(date.timeIntervalSince1970 - sessionStartedAt / 1000.0))
  }
}
