import SwiftUI
#if canImport(UIKit) && !os(Android)
import UIKit
import Photos
#endif
#if !os(Android)
import LiveKit
#else
import SkipBridge
#endif

enum ChatComposerMode {
  case regular
  case algebra
}

enum EndSessionPrompt {
  case confirmEnd, saveBoard
  /// The student's minutes ran out: the session holds here until they buy more
  /// or end the call.
  case outOfMinutes
  /// Composing the short note that goes to the teacher as the call ends.
  case farewell
  /// The teacher's side of the same hold: wait for the student to buy more, or
  /// end the call.
  case studentOutOfMinutes
  /// The other side closed the lesson and left a note. Shown until it is
  /// acknowledged, so it is not swept away with the session.
  case peerFarewell
}

struct ChatSessionView: View {
  private static let chatInitialScrollID = "chatInitialScroll"
  private static let chatBottomScrollID = "chatBottomScroll"
  
  enum TAB_TYPE: String {
	case CHAT
	case BOARD
	case IMAGES
  }
  @State var viewModel: any ChatSessionViewModeling
  @State var composerMode: ChatComposerMode = .regular
  /// The unsent message. Lives on this screen so it survives the thread
  /// re-rendering when someone else's message arrives.
  @State var messageDraft = ""
  /// The formula being built on the math pad, kept here for the same reason.
  /// On Android the pad is a row of the thread's lazy list, keyed by its
  /// position, so every message that arrived rebuilt the editor and wiped a
  /// half-written formula with its own state.
  @State var mathDraft = MathEquationViewModel()
  /// Redraws the formula field after a key on the pinned math keys changed
  /// `mathDraft`; Skip's @Observable bridge doesn't on Android.
  @State var mathDraftTick = 0
  /// The math keys stay drawn under the system keyboard while it rises in
  /// their place, so it slides up over them instead of over the bare panel.
  @State var mathKeysLinger = false
  @State var mathKeysHandoff = 0
  @State var mathKeysHeight: CGFloat = 0
  /// Where the chat ends on screen now, and with no system keyboard up (the
  /// lowest it has reached at this width), and how far up into it the
  /// system keyboard last reached. With the top of the chat's content area,
  /// these place the math keys; see `mathKeysRegion`.
  @State var chatBottom: CGFloat = 0
  @State var restingChatBottom: CGFloat = 0
  @State var chatWidth: CGFloat = 0
  @State var systemKeyboardCover: CGFloat = 0
  @State var chatContentTop: CGFloat = 0
  @State var chatContentTopNow: CGFloat = 0
  @State var chatMeasureCount = 0
  @State var chatContentTopMeasureCount = 0
  /// Set for a moment while one keyboard hands over to the other; see
  /// `markKeyboardSwap`.
  @State var isSwappingKeyboards = false
  @State var keyboardSwapCount = 0
#if os(Android)
  /// Android takes its keyboard away the moment it is asked, and draws the
  /// math keys only a recomposition later, so the keyboard waits for the
  /// keys to be there; see `dismissKeyboardOnceMathKeysAreDrawn`.
  @State var keyboardWaitsForMathKeys = false
#endif
#if os(Android)
  /// Whether the system keyboard is on screen; see `followAndroidKeyboard`.
  @State var isAndroidKeyboardShown = false
#endif
  @State var selectedTab:TAB_TYPE = .CHAT
  @State var displayDate = Date()
  @State var isBoardMaximized = false
  /// What the media session is currently able to do, polled from
  /// the view model once a second. Both of these are conditions the lesson
  /// silently carried on through before — a camera that never published, a
  /// connection that is barely holding — and the header now says so.
  @State var didFallBackToAudioOnly = false
  @State var mediaQuality: SessionMediaQuality = .unknown
  /// Where this side's own connect stands, and whether the other side is in
  /// the lesson without audio. Both matter once a student starts by chat and
  /// audio carries on connecting behind the lesson.
  @State var mediaPhase: MediaConnectionPhase = .idle
  @State var peerAwaitingAudio = false
  /// The other side's microphone and camera, as they told the session.
  @State var peerMediaState: MediaDeviceState?
  @State var liveKitRevision = 0
  @State var peerChatPaused = false
  @State var teacherPreviewOffset: CGSize = .zero
  @State var teacherPreviewAccumOffset: CGSize = .zero
  @State var conversationType: String
  @State var isRatingPromptVisible = false
  /// The student reporting or blocking the teacher, over the lesson.
  @State var reportViewModel: ReportTeacherViewModel?
  @State var endSessionPrompt: EndSessionPrompt?
  @State var farewellText = ""
  /// The teacher chose to wait, so the notice stays down until the hold lifts
  /// and the student runs out again.
  @State var teacherIsWaitingForMinutes = false
  /// The note the other side left as they closed the lesson.
  @State var peerFarewellText = ""
  @State var isEndingSession = false
  @State var didRequestLessonEnd = false
  @State var saveBoardIsRemoteInitiated = false
  @State var sessionFrozenDate: Date?
  @State var isTransitioningToText = false
  /// The strip that lets either side switch the lesson between text, audio
  /// and video while it runs.
  @State var isSessionTypePickerVisible = false
  @State var isChangingSessionType = false
  /// Why the last switch did not happen, shown under the header until tapped.
  @State var sessionTypeNotice: String?
  /// The other side moved the lesson up to audio or video, waiting on this
  /// side's yes — a camera or microphone is never turned on without it.
  @State var pendingPeerConversationType: String?
  /// What the other side's setup asks of this one — wait out their permission
  /// prompt, or read that they left — and the permission they are still being
  /// asked for. Mirrored from the view model.
  @State var peerSetupPrompt: PeerSetupPrompt?
  @State var peerAwaitedPermission: CapturePermissionKind?
  @State var isPeerFinishingSetup = false
  @State var inputBarHeight: CGFloat = 0
  /// Whether the pill of microphone and camera buttons has grown from the
  /// media button at the bottom of the lesson.
  @State var isMediaPillExpanded = false
  @FocusState var isMessageFieldFocused: Bool
  let title: String
  /// Opens the minutes picker without leaving the session. Absent for the
  /// teacher, and for any caller that cannot present it — the hold panel then
  /// offers only ending the call, rather than a button that does nothing.
  let onBuyMinutes: (@MainActor @Sendable () -> Void)?
  let onClose: @MainActor @Sendable () -> Void

  var hasAudio: Bool { conversationType == "audio" || conversationType == "video" }
  var hasVideo: Bool { conversationType == "video" }
  var isStudent: Bool { viewModel.role == "student" }
  /// Audio was asked for but is not up yet: still connecting in the background,
  /// or given up after its retries.
  var isAudioPending: Bool { hasAudio && (mediaPhase == .connecting || mediaPhase == .failed) }
  var connectionModeText: String {
    if isAudioPending { return viewModel.connectedText }
    if hasVideo { return viewModel.connectedVideoText }
    if hasAudio { return viewModel.connectedAudioText }
    return viewModel.connectedText
  }
  @Environment(\.colorScheme) var colorScheme
  @Environment(\.horizontalSizeClass) var hSizeClass
  var isCompact: Bool { hSizeClass != .regular }
  var theme: AppTheme {
	AppTheme(colorScheme: colorScheme)
  }
  init(
    questionId: String,
    role: String,
    title: String,
    conversationType: String = "text",
    liveKitRoom: String = "",
    liveKitToken: String = "",
    initialDetails: ChatSessionDetails? = nil,
    finishesSetupInSettings: Bool = false,
    returnsFromSettings: Bool = false,
    onFinishingSetupInSettings: (@MainActor @Sendable () -> Void)? = nil,
    onBuyMinutes: (@MainActor @Sendable () -> Void)? = nil,
    onClose: @escaping @MainActor @Sendable () -> Void
  ) {
    let viewModel = ChatSessionViewModel(
      questionId: questionId,
      role: role,
      initialDetails: initialDetails,
      liveKitRoom: liveKitRoom,
      liveKitToken: liveKitToken,
      returnsFromSettings: returnsFromSettings
    )
    viewModel.finishesSetupInSettings = finishesSetupInSettings
    viewModel.onFinishingSetupInSettings = onFinishingSetupInSettings
    self._viewModel = State(initialValue: viewModel)
    self._conversationType = State(initialValue: conversationType)
	self._selectedTab = State(initialValue: conversationType == "video" ? .BOARD : .CHAT)
    self.title = title
    self.onBuyMinutes = onBuyMinutes
    self.onClose = onClose
  }

  init(viewModel: any ChatSessionViewModeling, title: String, conversationType: String = "text", liveKitRoom: String = "", liveKitToken: String = "", onBuyMinutes: (@MainActor @Sendable () -> Void)? = nil, onClose: @escaping @MainActor @Sendable () -> Void) {
    self._viewModel = State(initialValue: viewModel)
    self._conversationType = State(initialValue: conversationType)
    self._selectedTab = State(initialValue: conversationType == "video" ? .BOARD : .CHAT)
    if !liveKitRoom.isEmpty, !liveKitToken.isEmpty {
      viewModel.liveKitRoom = liveKitRoom
      viewModel.liveKitToken = liveKitToken
    }
    self.title = title
    self.onBuyMinutes = onBuyMinutes
    self.onClose = onClose
  }

  var body: some View {
	
    ZStack {
      Group {
        if viewModel.isInSetup {
          if isTransitioningToText {
            textTransitionOverlay
          } else {
            ConnectionSetupView(
              participantName: participantName,
              // Only the student is waiting on a teacher; a teacher's own
              // rating is not shown back to them here.
              participantTeacherId: isStudent ? viewModel.teacherId : "",
              conversationType: conversationType,
              viewModel: viewModel,
              liveKitRoom: viewModel.liveKitRoom,
              liveKitToken: viewModel.liveKitToken,
              onCancel: { @MainActor @Sendable in
                cancelSetup()
              },
              onSessionStarted: { @MainActor @Sendable in
                // The other side left while this one connected, and the dialog
                // over this screen is saying so.
                guard viewModel.peerSetupPrompt != .cancelled else { return }
                logger.info("[ChatSessionView] setup complete qid=\(viewModel.questionId) role=\(viewModel.role) conversationType=\(conversationType)")
                viewModel.logSessionStarted(conversationType: conversationType)
                viewModel.finishSetup()
              },
              onContinueAsText: isStudent && hasAudio ? { @MainActor @Sendable in
                isTransitioningToText = true
                conversationType = "text"
              } : nil
            )
          }
        } else {
          sessionBody
        }
      }
      .onChange(of: viewModel.isInSetup) { _, isInSetup in
        if !isInSetup {
          isTransitioningToText = false
          refreshMediaCondition()
          followSharedConversationType()
        }
      }

      if let secondsLeft = viewModel.selfSecondsToReconnect(at: displayDate) {
        // This phone's own connection dropped (IT-36). The timer has stopped,
        // and the lesson ends here unless it is back in time.
        holdBanner(viewModel.selfReconnectingText(secondsLeft: secondsLeft), id: "session_banner_self_reconnecting")
      } else if let secondsLeft = viewModel.peerSecondsToReconnect(at: displayDate) {
        // The other side's connection dropped. Unless it is back in time, the
        // lesson ends as of that moment — see PeerPresenceTracker.
        holdBanner(viewModel.peerReconnectingText(secondsLeft: secondsLeft), id: "session_banner_peer_reconnecting")
      } else if isStudent, viewModel.minutesHoldState(at: displayDate) == .warning {
        holdBanner(viewModel.minutesRunningOutNotice, id: "session_banner_minutes_running_out")
      } else if !isStudent, viewModel.minutesHoldState(at: displayDate) == .held {
        // Stays up for a teacher who chose to wait, so the paused session
        // explains itself rather than just going quiet.
        holdBanner(viewModel.studentOutOfMinutesTitle, id: "session_banner_student_out_of_minutes")
      }

      if let endSessionPrompt {
        endSessionPromptOverlay(endSessionPrompt)
      }

      if isRatingPromptVisible {
        ratingPromptOverlay
      }

      if let reportViewModel {
        ReportTeacherView(viewModel: reportViewModel)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .zIndex(35)
      }
    }
    .screenGround()
    .task {
      viewModel.onChatPausedUpdated = { _ in
        let newValue = viewModel.peerChatPaused()
        if peerChatPaused != newValue {
          peerChatPaused = newValue
          applyVideoPauseState()
        }
      }
      viewModel.onSessionDetailsUpdated = {
        displayDate = Date()
        followSharedConversationType()
      }
      viewModel.onPeerSetupUpdated = {
        refreshPeerSetup()
      }
      // Before this side connects anything: the other side can leave, or be
      // held up by a permission prompt, while this one is still on its own.
      viewModel.startWatchingPeerSetup()
      viewModel.onSessionEnded = {
        if viewModel.peerSetupPrompt == .cancelled, !didRequestLessonEnd {
          // They left before the lesson started. The dialog says so, and
          // closes the screen once it has been read.
          refreshPeerSetup()
          return
        }
        if sessionFrozenDate == nil { sessionFrozenDate = Date() }
        if let note = viewModel.peerFarewellNote, !note.isEmpty,
           !didRequestLessonEnd, !isEndingSession {
          // They left a note on their way out. Hold the screen open until it
          // has been read — the chat it also lives in is going away with the
          // session, and closing straight away would take the note with it.
          peerFarewellText = note
          endSessionPrompt = .peerFarewell
        } else if !viewModel.boardStrokes.isEmpty && !didRequestLessonEnd && !isEndingSession {
          saveBoardIsRemoteInitiated = true
          endSessionPrompt = .saveBoard
        } else {
          closeWithOptionalRating()
        }
      }
#if !os(Android)
      viewModel.onMediaTracksUpdated = { @MainActor @Sendable in
        liveKitRevision &+= 1
      }
#endif
      viewModel.sessionTabChanged(showsChat: selectedTab == .CHAT, showsBoard: selectedTab == .BOARD)
      isMessageFieldFocused = selectedTab == .CHAT && composerMode == .regular
    }
    .task {
      guard ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1" else { return }
      while !Task.isCancelled {
        displayDate = Date()
        refreshMediaCondition()
        refreshMinutesHold()
        refreshPeerSetup()
        try? await Task.sleep(nanoseconds: 1_000_000_000)
      }
    }
    .onChange(of: conversationType) { _, _ in
      isMediaPillExpanded = false
    }
    // Not on Android: there the keyboard stays until the user puts it away.
    // The composer is the thread's last item, so the formula lands right above
    // it, and closing the keyboard (and the math pad) under someone mid-word
    // cost them a tap and a slow show to get it back.
#if !os(Android)
    .onChange(of: viewModel.incomingFormulaCount) { _, _ in
      // A formula from the other side needs the room the keyboard takes.
      dismissChatInput()
    }
#endif
    .onSystemBack { handleSystemBack() }
    .onDisappear {
      if !didRequestLessonEnd, !viewModel.isInSetup {
        didRequestLessonEnd = true
        Task {
          await viewModel.endLesson()
        }
      } else if viewModel.isInSetup {
        // Left from the setup screen. The connect it began belongs to
        // LiveKitService and would otherwise carry on with no lesson to join.
        Task {
          await viewModel.disconnectMedia()
        }
      }
      viewModel.stop()
    }
    .trackScreen(AnalyticsScreen.chatSession, context: [
      "question_id": viewModel.questionId,
      "conversation_type": conversationType,
      "session_tab": selectedTab.rawValue.lowercased(),
    ])
    .appDialog(
      viewModel.peerUpgradeTitle(for: pendingPeerConversationType ?? ""),
      isPresented: Binding(
        get: { pendingPeerConversationType != nil },
        set: { if !$0 { pendingPeerConversationType = nil } }
      ),
      message: viewModel.peerUpgradeMessage(for: pendingPeerConversationType ?? ""),
      actions: peerUpgradeActions
    )
    // The teacher asking this student to turn on audio or video. Like the
    // drawing request, only the actions answer it.
    .appDialog(
      viewModel.mediaRequestTitle(for: viewModel.incomingMediaRequestType ?? ""),
      isPresented: Binding(
        get: { isMediaRequestDialogVisible },
        set: { _ in }
      ),
      message: viewModel.mediaRequestMessage(for: viewModel.incomingMediaRequestType ?? ""),
      actions: mediaRequestActions
    )
    .onChange(of: viewModel.mediaRequestOutcome) { _, outcome in
      guard let outcome else { return }
      receiveMediaRequestOutcome(outcome)
    }
    .appDialog(
      viewModel.peerSetupTitle(for: peerSetupPrompt ?? .cancelled),
      isPresented: Binding(
        get: { peerSetupPrompt != nil },
        set: { if !$0 { peerSetupPrompt = nil } }
      ),
      message: viewModel.peerSetupMessage(for: peerSetupPrompt ?? .cancelled),
      actions: peerSetupActions
    )
    // The student's ask to draw, and the answer to it. Raised here rather than
    // on the board, so it reaches whichever tab is showing. The dialog drops
    // its binding before running the tapped action, so only the actions
    // answer: the request stays up until one of them is chosen.
    .appDialog(
      viewModel.drawRequestTitle,
      isPresented: Binding(
        get: { viewModel.hasPendingBoardDrawRequest },
        set: { _ in }
      ),
      message: viewModel.drawRequestMessage,
      actions: [
        AppDialogAction(viewModel.approveLabel) {
          viewModel.answerBoardDrawRequest(approve: true)
        },
        AppDialogAction(viewModel.declineLabel, kind: .cancel) {
          viewModel.answerBoardDrawRequest(approve: false)
        }
      ]
    )
    .appDialog(
      viewModel.drawDeclinedTitle,
      isPresented: Binding(
        get: { viewModel.isBoardDrawDeclined },
        set: { if !$0 { viewModel.acknowledgeBoardDrawDeclined() } }
      ),
      message: viewModel.drawDeclinedMessage,
      actions: [AppDialogAction(viewModel.okLabel)]
    )
  }

  // MARK: Asking for sound or video

  /// The student has an ask from the teacher to answer, and is in a lesson
  /// that is running.
  var isMediaRequestDialogVisible: Bool {
    viewModel.incomingMediaRequestType != nil && !viewModel.isInSetup && !didRequestLessonEnd
  }

  /// Built from the ask as it stands, like `peerUpgradeActions`.
  var mediaRequestActions: [AppDialogAction] {
    let type = viewModel.incomingMediaRequestType ?? ""
    return [
      AppDialogAction(viewModel.mediaRequestFullLabel(for: type), identifier: "media_request_full") {
        answerMediaRequest(.full, type: type)
      },
      AppDialogAction(viewModel.mediaRequestTeacherOnlyLabel(for: type), identifier: "media_request_teacher_only") {
        answerMediaRequest(.teacherOnly, type: type)
      },
      AppDialogAction(viewModel.mediaRequestDeclineLabel, kind: .cancel, identifier: "media_request_decline") {
        answerMediaRequest(.decline, type: type)
      }
    ]
  }

  /// Student: answers the teacher, then moves this side's media to match.
  func answerMediaRequest(_ answer: LessonMediaAnswer, type: String) {
    Task {
      if let error = await viewModel.answerMediaRequest(answer) {
        sessionTypeNotice = error
        return
      }
      guard answer != .decline else { return }
      pendingPeerConversationType = nil
      await applyConversationType(type, listenOnly: answer == .teacherOnly)
    }
  }

  /// Teacher: asks the student instead of switching. The line under the header
  /// says it is waiting, and the answer arrives as `mediaRequestOutcome`.
  func askStudentForMedia(_ type: String) {
    guard viewModel.outgoingMediaRequestType == nil else {
      isSessionTypePickerVisible = false
      return
    }
    isChangingSessionType = true
    sessionTypeNotice = nil
    Task {
      defer { isChangingSessionType = false }
      if let error = await viewModel.sendMediaRequest(type) {
        sessionTypeNotice = error
        return
      }
      isSessionTypePickerVisible = false
      isMediaPillExpanded = false
    }
  }

  /// Teacher: the student answered. On a yes this side turns its own
  /// microphone, and for video its camera, on — whichever way the student
  /// chose, the teacher sends. The line saying so goes by itself after a while.
  func receiveMediaRequestOutcome(_ outcome: LessonMediaRequestOutcome) {
    Task {
      try? await Task.sleep(nanoseconds: Self.mediaRequestOutcomeSeconds * 1_000_000_000)
      if viewModel.mediaRequestOutcome == outcome {
        viewModel.acknowledgeMediaRequestOutcome()
      }
    }
    guard outcome.isApproved, !didRequestLessonEnd else { return }
    // The student's switch of the lesson's medium is this side's own: it must
    // not come back as a question to follow it.
    viewModel.lastSeenSharedConversationType = outcome.conversationType
    Task { await applyConversationType(outcome.conversationType) }
  }

  static let mediaRequestOutcomeSeconds: UInt64 = 8

  /// The teacher's line about an ask: still waiting (tap to take it back), or
  /// what the student answered (tap to dismiss). Nil when there is neither.
  @ViewBuilder var mediaRequestNotice: some View {
    if let outcome = viewModel.mediaRequestOutcome {
      Button {
        trackTap("chat_media_request_outcome_dismiss")
        viewModel.acknowledgeMediaRequestOutcome()
      } label: {
        conditionLine(
          icon: mediaRequestIcon(outcome.isApproved ? outcome.conversationType : nil),
          text: viewModel.mediaRequestOutcomeNotice(for: outcome),
          color: theme.warning
        )
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("chat_media_request_outcome")
    } else if let pending = viewModel.outgoingMediaRequestType {
      Button {
        trackTap("chat_media_request_cancel")
        viewModel.cancelMediaRequest()
      } label: {
        conditionLine(
          icon: mediaRequestIcon(pending),
          text: viewModel.mediaRequestPendingNotice(for: pending),
          color: theme.warning
        )
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("chat_media_request_pending")
    }
  }

  var hasMediaRequestNotice: Bool {
    viewModel.mediaRequestOutcome != nil || viewModel.outgoingMediaRequestType != nil
  }

  /// The medium's icon, or the chat's for a lesson that stays in it.
  func mediaRequestIcon(_ conversationType: String?) -> String {
    switch conversationType {
    case ConversationType.video.rawValue?: return "video.fill"
    case ConversationType.audio.rawValue?: return "mic.fill"
    default: return "bubble.left.and.bubble.right.fill"
    }
  }

  /// Built from the prompt as it stands, like `peerUpgradeActions`: the dialog
  /// clears `peerSetupPrompt` before it runs a handler.
  var peerSetupActions: [AppDialogAction] {
    switch peerSetupPrompt {
    case .awaitingPermission, .finishingSetup:
      return [
        AppDialogAction(viewModel.waitForPeerLabel) {
          viewModel.waitForPeerPermission()
        },
        AppDialogAction(viewModel.cancelSessionLabel, kind: .cancel) {
          cancelSetup()
        }
      ]
    case .cancelled, nil:
      return [
        AppDialogAction(viewModel.okLabel) {
          acknowledgePeerCancelled()
        }
      ]
    }
  }

  /// Mirrors what the session says about the other side's setup. Nothing moves
  /// once this side is on its way out, so a dialog just answered does not come
  /// back on the way.
  func refreshPeerSetup() {
    guard !didRequestLessonEnd else { return }
    let prompt = viewModel.peerSetupPrompt
    if prompt != peerSetupPrompt {
      if prompt != nil { dismissChatInput() }
      peerSetupPrompt = prompt
    }
    let awaited = viewModel.peerAwaitedPermission
    if awaited != peerAwaitedPermission {
      peerAwaitedPermission = awaited
    }
    let finishing = viewModel.isPeerFinishingSetup
    if finishing != isPeerFinishingSetup {
      isPeerFinishingSetup = finishing
    }
  }

  /// Leaves a lesson that is still connecting — from the setup screen, or from
  /// the question about the other side's permission prompt. The other side is
  /// told why; no rating is asked for a lesson that never happened.
  func cancelSetup() {
    guard !didRequestLessonEnd else { return }
    didRequestLessonEnd = true
    viewModel.cancelSetup()
    onClose()
  }

  /// The other side left before the lesson started, and the user has read it.
  func acknowledgePeerCancelled() {
    guard !didRequestLessonEnd else { return }
    didRequestLessonEnd = true
    viewModel.acknowledgePeerCancelled()
    onClose()
  }

  /// The dialog clears `pendingPeerConversationType` before it runs a
  /// handler, so the type is captured here, as the buttons are built.
  var peerUpgradeActions: [AppDialogAction] {
    let type = pendingPeerConversationType ?? ""
    return [
      AppDialogAction(viewModel.switchSessionTypeLabel) {
        acceptPeerConversationType(type)
      },
      AppDialogAction(viewModel.notNowLabel, kind: .cancel) {
        declinePeerConversationType()
      }
    ]
  }

  func endSessionPromptOverlay(_ prompt: EndSessionPrompt) -> some View {
    ZStack {
      theme.scrim.opacity(0.35)
        .ignoresSafeArea()

      VStack(spacing: 14) {
        Text(endSessionPromptTitle(prompt))
          .font(.system(size: 18, weight: .bold))
          .foregroundStyle(theme.primaryText)
          .multilineTextAlignment(.center)

        Text(endSessionPromptMessage(prompt))
          .font(.system(size: 13))
          .foregroundStyle(theme.secondaryText)
          .multilineTextAlignment(.center)

        if prompt == .farewell {
          VStack(alignment: .leading, spacing: 6) {
            TextField(viewModel.farewellPlaceholder, text: $farewellText)
              .font(.system(size: 14))
              .foregroundStyle(theme.primaryText)
              .padding(10)
              .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                  .stroke(theme.secondaryText.opacity(0.3), lineWidth: 1)
              )
              .onChange(of: farewellText) { _, newValue in
                // Hard-capped rather than validated on send: the student should
                // not compose a note they are then told to shorten.
                if newValue.count > viewModel.farewellMessageMaxLength {
                  farewellText = String(newValue.prefix(viewModel.farewellMessageMaxLength))
                }
              }

            Text(
              viewModel.farewellCharactersLeftText(
                max(0, viewModel.farewellMessageMaxLength - farewellText.count)
              )
            )
            .font(.system(size: 11))
            .foregroundStyle(theme.secondaryText)
          }
        }

        VStack(spacing: 10) {
          Button {
            trackTap("chat_end_prompt_primary", detail: "\(prompt)")
            handleEndSessionPrimaryAction(prompt)
          } label: {
            HStack {
              Spacer()
              if isEndingSession {
                ProgressView()
              } else {
                Text(endSessionPromptPrimaryTitle(prompt))
                  .font(.system(size: 15, weight: .bold))
              }
              Spacer()
            }
            .frame(height: 46)
            // `onAccentText` is white in both schemes, so this fill has to be
            // the solid accent — `accentBackground` is a pale tint meant for
            // surfaces, and left the label unreadable in light mode.
            .foregroundStyle(theme.onAccentText)
            .background(theme.accent)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
          }
          .buttonStyle(.plain)
          .disabled(isEndingSession)
          .accessibilityIdentifier("chat_end_prompt_primary")

          if prompt == .saveBoard {
            // "Save to chat only" is only meaningful for the local flow; when the
            // peer already ended the session the chat copy is saved separately.
            if !saveBoardIsRemoteInitiated {
              Button {
                trackTap("chat_end_save_to_chat_only")
                endSessionAfterSnapshot(saveToChat: true, saveToGallery: false)
              } label: {
                Text(viewModel.saveToChatOnlyLabel)
                  .font(.system(size: 14, weight: .semibold))
                  .foregroundStyle(theme.primaryText)
                  .frame(maxWidth: .infinity)
                  .frame(height: 42)
                  .background(theme.cardBackground)
                  .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
              }
              .buttonStyle(.plain)
              .disabled(isEndingSession)
            }

            // End without saving the board anywhere.
            Button {
              trackTap("chat_end_dont_save")
              finalizeEndSession()
            } label: {
              Text(viewModel.dontSaveLabel)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(theme.secondaryText)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(isEndingSession)
          } else if prompt == .studentOutOfMinutes {
            Button {
              trackTap("chat_end_call_out_of_minutes")
              endSessionPrompt = nil
              requestEndSession()
            } label: {
              Text(viewModel.endTheCallLabel)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(theme.secondaryText)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(isEndingSession)
          } else if prompt == .outOfMinutes {
            // Deliberately no way to dismiss this one: the session is held
            // until the student either buys more minutes or ends the call.
            // Where buying is the primary action, ending is offered here.
            if onBuyMinutes != nil {
              Button {
                trackTap("chat_end_call_farewell")
                endSessionPrompt = .farewell
              } label: {
                Text(viewModel.endTheCallLabel)
                  .font(.system(size: 14, weight: .semibold))
                  .foregroundStyle(theme.secondaryText)
                  .frame(maxWidth: .infinity)
                  .frame(height: 38)
              }
              .buttonStyle(.plain)
              .disabled(isEndingSession)
              .accessibilityIdentifier("chat_end_call_farewell")
            }
          } else if prompt == .peerFarewell {
            // Nothing but OK: there is no decision here, only a note to read.
            EmptyView()
          } else if prompt == .farewell {
            Button {
              trackTap("chat_end_farewell_cancel")
              endSessionPrompt = .outOfMinutes
            } label: {
              Text(viewModel.cancelLabel)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(theme.secondaryText)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(isEndingSession)
          } else {
            Button {
              trackTap("chat_end_cancel")
              endSessionPrompt = nil
            } label: {
              Text(viewModel.cancelLabel)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(theme.secondaryText)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
            }
            .buttonStyle(.plain)
            .disabled(isEndingSession)
          }
        }
      }
      .padding(18)
      .frame(maxWidth: 340)
      .background(theme.cardBackground)
      .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
      .padding(.horizontal, 24)
    }
    .zIndex(25)
  }

  var textTransitionOverlay: some View {
    VStack(spacing: 16) {
      ProgressView()
        .progressViewStyle(.circular)
        .tint(theme.accentBackground)
      Text(viewModel.switchingToTextChatText)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(theme.secondaryText)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(theme.cardBackground)
  }

  var ratingPromptOverlay: some View {
    RateSessionView(
      viewModel: viewModel,
      teacherName: viewModel.participantName,
      teacherImageURL: viewModel.participantImageURL,
      subject: viewModel.originalQuestion,
      teacherId: viewModel.teacherId,
      questionId: viewModel.questionId,
      prepareForRating: {
        didRequestLessonEnd = true
        await viewModel.endLesson()
      },
      onReport: { presentReport() },
      onFinish: {
        isRatingPromptVisible = false
        onClose()
      }
    )
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .screenGround()
    .zIndex(30)
  }

  @MainActor
  private func closeWithOptionalRating() {
    endSessionPrompt = nil
    isEndingSession = false
    let durationSeconds = viewModel.sessionDurationSeconds(at: sessionFrozenDate ?? Date())
    if isStudent && durationSeconds >= 30 {
      // The student has completed a real lesson — make them eligible for the
      // post-first-lesson notification permission explanation.
      NotificationPromptStore.markLessonCompleted()
    }
    if !isStudent && durationSeconds >= TeacherDocumentsPromptStore.minimumLessonSeconds {
      // The teacher has completed a lesson longer than a minute — make them
      // eligible for the one-time "finish your verification documents"
      // suggestion (bug #24).
      TeacherDocumentsPromptStore.markLessonCompleted()
    }
    if isStudent && durationSeconds >= 30 && !viewModel.teacherId.isEmpty {
      isRatingPromptVisible = true
    } else {
      onClose()
    }
  }

  func endSessionPromptTitle(_ prompt: EndSessionPrompt) -> String {
    switch prompt {
    case .confirmEnd:
      return viewModel.endSessionTitleLabel
    case .saveBoard:
      return viewModel.saveBoardTitleLabel
    case .outOfMinutes:
      return viewModel.outOfMinutesTitle
    case .farewell:
      return viewModel.endTheCallLabel
    case .studentOutOfMinutes:
      return viewModel.studentOutOfMinutesTitle
    case .peerFarewell:
      return viewModel.peerEndedLessonTitle
    }
  }

  func endSessionPromptMessage(_ prompt: EndSessionPrompt) -> String {
    switch prompt {
    case .confirmEnd:
      return viewModel.endSessionConfirmMessage
    case .saveBoard:
      if saveBoardIsRemoteInitiated {
        return viewModel.saveBoardRemoteMessage
      }
      return viewModel.saveBoardLocalMessage
    case .outOfMinutes:
      return viewModel.outOfMinutesMessage
    case .farewell:
      return viewModel.farewellPromptMessage
    case .studentOutOfMinutes:
      return viewModel.studentOutOfMinutesMessage
    case .peerFarewell:
      // Their own words, not copy of ours.
      return peerFarewellText
    }
  }

  func endSessionPromptPrimaryTitle(_ prompt: EndSessionPrompt) -> String {
    switch prompt {
    case .confirmEnd:
      return viewModel.endSessionActionLabel
    case .saveBoard:
      return viewModel.saveToGalleryLabel
    case .outOfMinutes:
      // Buying is the offer worth leading with; where this caller cannot
      // present the picker, ending the call is the only thing left to do.
      return onBuyMinutes != nil
        ? viewModel.buyMoreMinutesLabel
        : viewModel.endTheCallLabel
    case .farewell:
      return viewModel.sendAndEndLabel
    case .studentOutOfMinutes:
      return viewModel.waitForStudentLabel
    case .peerFarewell:
      return viewModel.okLabel
    }
  }

  func handleEndSessionPrimaryAction(_ prompt: EndSessionPrompt) {
    switch prompt {
    case .confirmEnd:
      // The user confirmed "Are you sure?" — end immediately: freeze the timer
      // now so time stops counting right away, even if a save-board prompt follows.
      if sessionFrozenDate == nil { sessionFrozenDate = Date() }
      if viewModel.boardStrokes.isEmpty {
        finalizeEndSession()
      } else {
        saveBoardIsRemoteInitiated = false
        endSessionPrompt = .saveBoard
      }
    case .saveBoard:
      endSessionAfterSnapshot(saveToChat: !saveBoardIsRemoteInitiated, saveToGallery: true)
    case .outOfMinutes:
      if let onBuyMinutes {
        onBuyMinutes()
      } else {
        endSessionPrompt = .farewell
      }
    case .farewell:
      sendFarewellAndEnd()
    case .studentOutOfMinutes:
      // Waiting: the notice comes down and stays down until the student runs
      // out again. The session is paused for both sides until minutes arrive.
      teacherIsWaitingForMinutes = true
      endSessionPrompt = nil
    case .peerFarewell:
      // Read. Carry on with the ordinary close, board prompt included.
      endSessionPrompt = nil
      if !viewModel.boardStrokes.isEmpty && !isEndingSession {
        saveBoardIsRemoteInitiated = true
        endSessionPrompt = .saveBoard
      } else {
        closeWithOptionalRating()
      }
    }
  }

  /// Raises the hold the moment the student's credit runs out. Driven by the
  /// same once-a-second tick that moves the session timer, so it costs nothing
  /// extra, and it never replaces a prompt the student is already dealing with.
  func refreshMinutesHold() {
    guard !isEndingSession else { return }

    guard viewModel.minutesHoldState(at: displayDate) == .held else {
      // Minutes arrived. Take the hold panels down — but never a farewell the
      // student is in the middle of writing — and let the notice appear again
      // if they run out a second time.
      if endSessionPrompt == .outOfMinutes || endSessionPrompt == .studentOutOfMinutes {
        endSessionPrompt = nil
      }
      teacherIsWaitingForMinutes = false
      return
    }

    guard endSessionPrompt == nil else { return }

    if isStudent {
      dismissChatInput()
      endSessionPrompt = .outOfMinutes
    } else if !teacherIsWaitingForMinutes {
      dismissChatInput()
      endSessionPrompt = .studentOutOfMinutes
    }
  }

  func holdBanner(_ text: String, id: String) -> some View {
    VStack {
      Text(text)
        .accessibilityIdentifier(id)
        .font(.system(size: 12, weight: .semibold))
        .multilineTextAlignment(.center)
        .foregroundStyle(theme.onAccentText)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(theme.accent)
        .clipShape(Capsule())
        // Clear of the screen's edges when a longer notice wraps.
        .padding(.horizontal, 16)
        .padding(.top, 8)
      Spacer()
    }
    .allowsHitTesting(false)
    .zIndex(20)
  }

  /// Sends the parting note and closes the call. Mirrors finalizeEndSession,
  /// which the ordinary End button uses.
  func sendFarewellAndEnd() {
    guard !isEndingSession else { return }
    let note = farewellText
    endSessionPrompt = nil
    isEndingSession = true
    didRequestLessonEnd = true
    if sessionFrozenDate == nil { sessionFrozenDate = Date() }
    Task {
      await viewModel.endLessonWithFarewell(note)
      closeWithOptionalRating()
    }
  }

  /// Opens the report over the lesson, or over the rating that follows it.
  /// A block ends a running lesson, or closes the rating of an ended one.
  func presentReport() {
    dismissChatInput()
    reportViewModel = ReportTeacherViewModel(
      questionId: viewModel.questionId,
      teacherName: viewModel.participantName
    ) { blocked in
      reportViewModel = nil
      guard blocked else { return }
      if isRatingPromptVisible {
        isRatingPromptVisible = false
        onClose()
      } else {
        endLessonAfterBlocking()
      }
    }
  }

  /// Ends the lesson at once, with no rating: the student has just blocked
  /// this teacher.
  func endLessonAfterBlocking() {
    guard !isEndingSession else { return }
    endSessionPrompt = nil
    isEndingSession = true
    didRequestLessonEnd = true
    if sessionFrozenDate == nil { sessionFrozenDate = Date() }
    Task {
      await viewModel.endLesson()
      onClose()
    }
  }

  /// Android's system Back during a lesson (IT-41) asks what the End control
  /// asks. Back again closes that question, as its Cancel does. While
  /// connecting, on the rating prompt, and on the holds and notes that have no
  /// Cancel, Back does nothing: it never leaves the lesson silently.
  func handleSystemBack() {
    trackTap("chat_system_back")
    guard !viewModel.isInSetup, !isRatingPromptVisible, !isEndingSession else { return }
    switch endSessionPrompt {
    case nil:
      requestEndSession()
    case .confirmEnd:
      endSessionPrompt = nil
    default:
      break
    }
  }

  func requestEndSession() {
    guard !isEndingSession else { return }
    dismissChatInput()
    endSessionPrompt = .confirmEnd
  }

  func finalizeEndSession() {
    guard !isEndingSession else { return }
    endSessionPrompt = nil
    isEndingSession = true
    didRequestLessonEnd = true
    if sessionFrozenDate == nil { sessionFrozenDate = Date() }
    Task {
      await viewModel.endLesson()
      closeWithOptionalRating()
    }
  }

  @MainActor
  func endSessionAfterSnapshot(saveToChat: Bool, saveToGallery: Bool) {
    guard !isEndingSession else { return }
    isEndingSession = true
    endSessionPrompt = nil
    didRequestLessonEnd = true
    if sessionFrozenDate == nil { sessionFrozenDate = Date() }
    Task {
      await saveBoardSnapshotAndShare(saveToChat: saveToChat, saveToGallery: saveToGallery)
      await viewModel.endLesson()
      closeWithOptionalRating()
    }
  }

  @MainActor
  func saveBoardSnapshotAndShare(saveToChat: Bool, saveToGallery: Bool) async {
    let strokesSnapshot = viewModel.boardStrokes
    guard !strokesSnapshot.isEmpty else { return }

    let questionId = viewModel.questionId
    let senderRole = viewModel.role

#if canImport(UIKit) && !os(Android)
    let renderSize = CGSize(width: 500, height: 500)
    let logical = WhiteboardView.logicalSize
    let background = theme.cardBackground
    let snapshotTheme = theme
    let mine = boardAuthor(isMine: true)
    let theirs = boardAuthor(isMine: false)

    let snapshot = ZStack {
      background
      ForEach(strokesSnapshot.indices, id: \.self) { index in
        let strokeColor = (strokesSnapshot[index].isMine ? mine : theirs).color(theme: snapshotTheme)
        Path { path in
          let points = strokesSnapshot[index].points.map { point in
            CGPoint(
              x: point.x * renderSize.width / logical.width,
              y: point.y * renderSize.height / logical.height
            )
          }
          guard let first = points.first else { return }
          path.move(to: first)
          for point in points.dropFirst() {
            path.addLine(to: point)
          }
        }
        .stroke(strokeColor, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
      }
    }
    .frame(width: renderSize.width, height: renderSize.height)

    let renderer = ImageRenderer(content: snapshot)
    renderer.scale = 1
    guard let image = renderer.uiImage,
          let data = image.jpegData(compressionQuality: 0.88) else { return }
    logger.info("[BoardSnapshot] jpeg ready bytes=\(data.count) pixelSize=\(Int(image.size.width))x\(Int(image.size.height))")

    if saveToChat {
      do {
        logger.info("[BoardSnapshot] uploading to chat bytes=\(data.count) qid=\(questionId)")
        try await viewModel.sendBoardSnapshot(data, senderRole: senderRole)
      } catch {
        logger.error("Board snapshot save failed: \(error.localizedDescription)")
      }
    }

    if saveToGallery {
      logger.info("[BoardSnapshot] saving to gallery bytes=\(data.count)")
      PHPhotoLibrary.shared().performChanges {
        let request = PHAssetCreationRequest.forAsset()
        request.addResource(with: .photo, data: data, options: nil)
      } completionHandler: { _, error in
        if let error {
          logger.error("Failed to save board snapshot to photo library: \(error.localizedDescription)")
        }
      }
    }
#elseif os(Android)
    let strokesJson = Self.boardStrokesJson(
      strokesSnapshot,
      myAuthor: boardAuthor(isMine: true),
      peerAuthor: boardAuthor(isMine: false)
    )
    let logical = WhiteboardView.logicalSize
    let logicalWidth = Double(logical.width)
    let logicalHeight = Double(logical.height)
    let strokeColorArgb = Int32(bitPattern: 0xFF111827 as UInt32)
    let backgroundColorArgb = Int32(bitPattern: 0xFFFFFFFF as UInt32)

    do {
      _ = try await Task.detached(priority: .userInitiated) {
        try AndroidBoardImageBridge.saveBoardSnapshotToChat(
          questionId: questionId,
          senderRole: senderRole,
          strokesJson: strokesJson,
          width: 500,
          height: 500,
          logicalWidth: logicalWidth,
          logicalHeight: logicalHeight,
          strokeColorArgb: strokeColorArgb,
          backgroundColorArgb: backgroundColorArgb,
          saveToChat: saveToChat,
          saveToGallery: saveToGallery
        )
      }.value
    } catch {
      logger.error("Board snapshot save failed: \(error.localizedDescription)")
    }
#endif
  }

  /// The author of a stroke, seen from this device: the board only ever holds
  /// two people, so "mine or not" plus this side's own role names both.
  func boardAuthor(isMine: Bool) -> BoardAuthor {
    let mine = BoardAuthor.own(role: viewModel.role)
    return isMine ? mine : mine.peer
  }

  /// The Android renderer draws on a fixed white sheet, so the saved image uses
  /// the light-appearance inks whatever the phone is set to.
  static func snapshotArgb(for author: BoardAuthor) -> Int {
    switch author {
    case .teacher: return Int(Int32(bitPattern: 0xFF2563EB as UInt32))
    case .student: return Int(Int32(bitPattern: 0xFF111827 as UInt32))
    }
  }

  static func boardStrokesJson(
    _ strokes: [BoardStroke],
    myAuthor: BoardAuthor,
    peerAuthor: BoardAuthor
  ) -> String {
    let rows: [[String: Any]] = strokes.map { stroke in
      [
        "points": stroke.points.map { ["x": $0.x, "y": $0.y] },
        "color": snapshotArgb(for: stroke.isMine ? myAuthor : peerAuthor)
      ]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: rows),
          let json = String(data: data, encoding: .utf8) else { return "[]" }
    return json
  }

  @ViewBuilder var sessionBody: some View {
    if isBoardMaximized {
      // The board takes the whole screen, frame and all.
      whiteboard
        .background(theme.cardBackground)
    } else {
      switch selectedTab {
      case .CHAT:
        scrollingChatLayout
      case .BOARD:
        boardLayout
      case .IMAGES:
        imagesLayout
      }
    }
  }

  /// The chat as one scrolling column inside the lesson's frame.
  ///
  /// The question and the thread scroll together, with the composer pinned
  /// below them where it can always be tapped. The frame's bottom bar (media,
  /// people, session time) sits right under the composer, keyboard or not:
  /// with the system keyboard up it rides above it, so the lesson's controls
  /// stay in reach from the moment the lesson opens with the field focused.
  /// Only the math keys, which take the system keyboard's place under the
  /// composer, send the bar away (IT-22).
  ///
  /// The keys are pinned where the system keyboard sits, and drawn under it:
  /// switching to them only takes the system keyboard away, and switching
  /// back slides it up over them, so the panel never shows in between.
  ///
  /// While the math keys are up, the composer and the keys are placed from
  /// the top of the chat, by heights taken with no keyboard up, rather than
  /// from its bottom. The bottom moves whenever the system keyboard comes or
  /// goes — on Android a recomposition after the keyboard itself, long enough
  /// on a slow phone to show the keys above the keyboard or the panel where
  /// they should be — and nothing placed from the top has to follow it: the
  /// keyboard simply covers the keys, or uncovers them.
  var scrollingChatLayout: some View {
    let keysRegion = mathKeysRegion
    return sessionFrame(showsBottomBar: !areMathKeysUp && !barGivesWayToKeyboard) {
      ZStack(alignment: .topLeading) {
        VStack(spacing: 0) {
          ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: false) {
              // One lazy stack for the whole tab, messages included. It has to be
              // the scroll view's direct content and the bubbles have to be its
              // direct items: on Android the lazy stack is the scrolling
              // LazyColumn, and only it registers the ids that `scrollTo` resolves
              // against — inside a plain stack the scroll-to-newest call is a
              // silent no-op, which is why chat did not follow new messages there.
              LazyVStack(spacing: 0) {
                Color.clear
                  .frame(height: 0)
                  .id(Self.chatInitialScrollID)

                originalQuestionCard

                if viewModel.messages.count == 0 {
                  sessionNotice

                  ChatThreadEmptyNotice(viewModel: viewModel)
                }

                ForEach(viewModel.messages) { message in
                  ChatThreadRow(message: message, now: displayDate, viewModel: viewModel)
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                    .id(message.id)
                }

                // The composer is pinned below the list, never a row of it: on
                // Android an unkeyed row of the lazy stack is keyed by its
                // position, so with the field in here every message that arrived
                // rebuilt it, took its focus and closed the keyboard under the
                // user.

                Color.clear
                  .frame(height: 0)
                  .id(Self.chatBottomScrollID)
              }
              .padding(.bottom, 10)
            }
            // Claims the space the composer does not take, so the composer is
            // never the thing that overflows.
            .frame(maxHeight: .infinity)
  #if !os(Android)
            // The thread takes its new height at once while one keyboard hands
            // over to the other. Eased along with the keyboard's slide, the
            // lazy stack drew nothing for the first frames and the thread
            // flashed empty.
            .transaction { transaction in
              if isSwappingKeyboards, !transaction.isThreadScroll {
                transaction.animation = nil
              }
            }
  #endif
            .onChange(of: viewModel.messages.count) { _, _ in
              scrollToNewestMessage(proxy: proxy)
            }
            .onChange(of: composerMode) { _, mode in
              scrollChatForKeyboardMode(mode, proxy: proxy)
            }
            .onChange(of: mathKeysLinger) { _, lingers in
              // The bar is back under the composer and the thread is shorter
              // for it, so the end of the thread is followed again.
              if !lingers {
                scrollChatForKeyboardMode(composerMode, proxy: proxy)
              }
            }
            .onChange(of: isMessageFieldFocused) { _, focused in
  #if os(Android)
              // Where the keyboard can be seen, its arrival (isChatKeyboardUp,
              // below) moves the thread once it is really there. Scrolling on
              // focus too ran a second pair of animated scrolls against a
              // viewport the keyboard had not yet shrunk.
              if focused && !SoftKeyboard.isVisibilityObservable {
                scrollChatForKeyboardMode(.regular, proxy: proxy)
              }
  #else
              if focused {
                scrollChatForKeyboardMode(.regular, proxy: proxy)
              }
  #endif
            }
  #if os(Android)
            // When the keyboard or the math pad comes or goes the viewport
            // changes height, so follow the end of the thread.
            .onChange(of: isChatKeyboardUp) { _, _ in
              scrollChatForKeyboardMode(composerMode, proxy: proxy)
            }
  #endif
          }

          inputBar()
        }
        // With the keys up, the thread and the composer end where the keys
        // begin. A cap rather than a height, so that it can never overflow:
        // Compose would centre an overflowing frame and shift the whole chat.
        .frame(maxHeight: areMathKeysUp ? keysRegion?.top ?? .infinity : .infinity)

        pinnedMathKeys(in: keysRegion)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(alignment: .bottom) {
        mathKeysMeasure
      }
      .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { top in
        measureChatContentTop(top)
      }
      .overlay(alignment: .bottomTrailing) {
        // Your own camera, while the chat is open in a video lesson.
        if hasVideo && !peerChatPaused {
          draggableSelfPreview
            .padding(12)
        }
      }
    }
    .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { frame in
      measureChat(frame)
    }
#if os(Android)
    .task(id: isMessageFieldFocused) {
      await followAndroidKeyboard()
    }
#endif
  }

  /// The math keys, or the system keyboard still rising over them.
  var areMathKeysUp: Bool {
    composerMode == .algebra || mathKeysLinger
  }

  /// Where the math keys go, from the top of the chat's content area, and
  /// how tall their place is: the bottom of the content area at rest, less
  /// the taller of the keys and the system keyboard, so that the keyboard,
  /// when it is up, covers exactly the keys' place and nothing above it.
  ///
  /// Until the sizes have held long enough to be learned, the latest ones
  /// stand in. On a screen too short for all of the keys under the composer
  /// (a phone on its side) the place is kept smaller and the keys scroll in
  /// it; see `pinnedMathKeys`.
  var mathKeysRegion: (top: CGFloat, height: CGFloat)? {
    let top = chatContentTop > 0 ? chatContentTop : chatContentTopNow
    let bottom = restingChatBottom > 0 ? restingChatBottom : chatBottom
    guard top > 0, bottom > top else { return nil }
    let contentHeight = bottom - top
    let height = max(
      min(max(mathKeysHeight, systemKeyboardCover), contentHeight - Self.chatKeptAboveMathKeys),
      // However short the chat, some of the keys.
      min(Self.leastMathKeysHeight, contentHeight)
    )
    guard height > 0 else { return nil }
    return (contentHeight - height, height)
  }

  /// Room for the composer and a strip of the thread, kept above the keys.
  static let chatKeptAboveMathKeys: CGFloat = 160
  static let leastMathKeysHeight: CGFloat = 60

  /// On Android, learns from a size only once it has held for a moment:
  /// while its keyboard comes and goes it passes through sizes that are
  /// briefly wrong — a moment into a close it reports the chat ending lower
  /// than it does at rest — and the lowest bottom is the one kept. The very
  /// first size is taken at once: the chat is laid out before the keyboard
  /// its field asks for arrives, sooner than a size could hold. iOS reports
  /// no such sizes, and every one is taken as it comes.
  func measureChat(_ frame: CGRect) {
    chatBottom = frame.maxY
#if os(Android)
    if restingChatBottom == 0 {
      learnChatFrame(frame)
    }
    chatMeasureCount &+= 1
    let count = chatMeasureCount
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 400_000_000)
      guard count == chatMeasureCount else { return }
      learnChatFrame(frame)
    }
#else
    learnChatFrame(frame)
#endif
  }

  func learnChatFrame(_ frame: CGRect) {
    if abs(frame.width - chatWidth) > 1 {
      // Turned: the chat ends somewhere else at rest now.
      chatWidth = frame.width
      restingChatBottom = 0
      systemKeyboardCover = 0
    }
    restingChatBottom = max(restingChatBottom, frame.maxY)
    // Only a keyboard takes this much of the chat away.
    let cover = restingChatBottom - frame.maxY
    if cover > 80 {
      systemKeyboardCover = cover
    }
  }

  /// Taken like the chat's bottom: on Android once it has held.
  func measureChatContentTop(_ top: CGFloat) {
    chatContentTopNow = top
#if os(Android)
    if chatContentTop == 0 {
      chatContentTop = top
    }
    chatContentTopMeasureCount &+= 1
    let count = chatContentTopMeasureCount
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 400_000_000)
      guard count == chatContentTopMeasureCount else { return }
      chatContentTop = top
    }
#else
    chatContentTop = top
#endif
  }

  /// Whether the chat has made room for the system keyboard yet.
  var isSystemKeyboardCoveringChat: Bool {
    restingChatBottom - chatBottom > 80
  }

  /// The math keys in their place at the bottom of the chat at rest, where
  /// the system keyboard covers them when it is up.
  @ViewBuilder
  func pinnedMathKeys(in region: (top: CGFloat, height: CGFloat)?) -> some View {
    if areMathKeysUp, let region {
      fittedMathKeys(in: region)
      .offset(y: region.top)
      // Only drawn, under the keyboard, while it rises over them.
      .allowsHitTesting(composerMode == .algebra)
      // In and out with no fade: a fade is the panel showing through.
      .transition(.identity)
#if os(Android)
      // Built here, not kept built and folded away between uses: kept, they
      // were drawn later than this, after the keyboard had already gone, and
      // the panel showed black in between.
      .onAppear {
        releaseKeyboardForMathKeys()
      }
#endif
    }
  }

  /// The math keys sized to their place: scrolling in it when it is shorter
  /// than they are, otherwise stretched to fill it.
  @ViewBuilder
  func fittedMathKeys(in region: (top: CGFloat, height: CGFloat)) -> some View {
    if region.height < mathKeysHeight {
      ScrollView(.vertical) {
        mathKeys()
      }
      .frame(height: region.height)
    } else {
      mathKeys(minHeight: region.height)
    }
  }

  /// Sends the system keyboard away for the math keys. On Android, only once
  /// the keys are drawn: asked at once, the keyboard was gone a few frames
  /// before them and the panel showed in between.
  func dismissKeyboardForMathKeys(keysAlreadyDrawn: Bool) {
#if os(Android)
    if keysAlreadyDrawn {
      SoftKeyboard.dismiss()
      return
    }
    keyboardWaitsForMathKeys = true
    Task { @MainActor in
      // Should the keys not appear, the keyboard goes anyway.
      try? await Task.sleep(nanoseconds: 400_000_000)
      releaseKeyboardForMathKeys()
    }
#else
    SoftKeyboard.dismiss()
#endif
  }

#if os(Android)
  func releaseKeyboardForMathKeys() {
    guard keyboardWaitsForMathKeys else { return }
    keyboardWaitsForMathKeys = false
    guard composerMode == .algebra else { return }
    SoftKeyboard.dismiss()
  }
#endif

  /// Marks a hand-over between the system keyboard and the math keys, for
  /// as long as the system keyboard takes to slide.
  func markKeyboardSwap() {
    isSwappingKeyboards = true
    keyboardSwapCount &+= 1
    let swap = keyboardSwapCount
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 700_000_000)
      guard swap == keyboardSwapCount else { return }
      isSwappingKeyboards = false
    }
  }

  /// `minHeight` stretches the keys' card to fill their place when the
  /// system keyboard is taller than they are.
  func mathKeys(isInteractive: Bool = true, minHeight: CGFloat = 0) -> some View {
    MathKeyboardView(
      onAction: { action in
        mathDraft.apply(action)
        mathDraftTick &+= 1
      },
      isInteractive: isInteractive,
      minHeight: max(0, minHeight - Self.mathKeysBottomPadding)
    )
    .environment(\.layoutDirection, .leftToRight)
    .padding(.horizontal, 12)
    .padding(.bottom, Self.mathKeysBottomPadding)
  }

  static let mathKeysBottomPadding: CGFloat = 10

  /// An unseen copy of the math keys, there from the start so their height is
  /// known before they are first shown: the keys' place is then right in the
  /// very layout that brings them up.
  var mathKeysMeasure: some View {
    // Lies under the composer: nothing in it may take a tap.
    mathKeys(isInteractive: false)
      .opacity(0)
      .accessibilityHidden(true)
      .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height in
        mathKeysHeight = height
      }
  }

  /// Hands the keyboard back to the system one, keeping the math keys drawn
  /// under it until it has finished rising over them.
  func holdMathKeysUntilKeyboardIsUp() {
    guard composerMode == .algebra else { return }
    mathKeysLinger = true
    composerMode = .regular
    mathKeysHandoff &+= 1
    let handoff = mathKeysHandoff
    Task { @MainActor in
      await SoftKeyboard.waitUntilShown()
#if os(Android)
      // Android reports the keyboard shown well before it draws it; the keys
      // stay until the chat has made room for it.
      let deadline = Date().addingTimeInterval(1)
      while Date() < deadline, !isSystemKeyboardCoveringChat, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 50_000_000)
      }
#endif
      // Back to the math keys meanwhile, or handed off again since.
      guard handoff == mathKeysHandoff, composerMode == .regular else { return }
#if os(Android)
      // At once: Android fades the bar in, and the composer, already up, left
      // the panel showing where the bar was still coming.
      mathKeysLinger = false
#else
      // The bar comes back under the composer: eased, rather than pushing the
      // composer up in one jump.
      withAnimation(.easeOut(duration: 0.2)) {
        mathKeysLinger = false
      }
#endif
    }
  }

  /// Whether the bottom bar steps aside while the system keyboard is up,
  /// because the screen is too short for the bar and the message field both
  /// above it (a phone on its side): kept, the bar pushed the field off the
  /// screen. Judged from where the chat's frame ends above the keyboard and
  /// where its content begins under the toggle, neither of which the bar's
  /// own coming and going moves.
  var barGivesWayToKeyboard: Bool {
#if os(Android)
    guard isChatKeyboardUp, composerMode == .regular,
          chatContentTopNow > 0, chatBottom > chatContentTopNow else { return false }
    return chatBottom - chatContentTopNow < Self.roomForBarWhileTyping
#else
    // Not checked on iOS yet.
    return false
#endif
  }

  /// The bar (72pt), the message field and a strip of the thread.
  static let roomForBarWhileTyping: CGFloat = 200

  /// Whether a keyboard is up over the chat: the math pad, or the system
  /// keyboard while the message field has focus. On Android the end of the
  /// thread is followed again when this changes, so the composer settles just
  /// above the bar once the keyboard is in place (IT-22).
  var isChatKeyboardUp: Bool {
#if os(Android)
    // On Android, Back puts the keyboard away but leaves the field focused, so
    // focus alone would keep the bar hidden with no keyboard in its place.
    composerMode == .algebra || (isMessageFieldFocused && isAndroidKeyboardShown)
#else
    composerMode == .algebra || isMessageFieldFocused
#endif
  }

#if os(Android)
  /// Follows the system keyboard while the message field has focus. Android
  /// has no SwiftUI signal for it, so it is polled, as AskTeacherSheet does.
  /// Where the keyboard cannot be observed (Android 10 and older) the thread
  /// is followed on focus alone.
  func followAndroidKeyboard() async {
    guard isMessageFieldFocused, SoftKeyboard.isVisibilityObservable else {
      isAndroidKeyboardShown = false
      return
    }
    while !Task.isCancelled {
      let shown = SoftKeyboard.isVisible
      if shown != isAndroidKeyboardShown {
        isAndroidKeyboardShown = shown
      }
      try? await Task.sleep(nanoseconds: 150_000_000)
    }
  }
#endif


  var whiteboard: some View {
    WhiteboardView(
      viewModel: viewModel,
      strokes: viewModel.boardStrokes,
      revision: boardRevision,
      onStrokeFinished: { points in
        let boardPoints = points.map { BoardPoint(x: Double($0.x), y: Double($0.y)) }
        viewModel.sendStroke(boardPoints)
      },
      onClear: {
        viewModel.clearBoard()
      },
      onEraseStrokes: { ids in
        viewModel.eraseBoardStrokes(ids)
      },
      onViewportChanged: { rect in
        // Don't emit viewport updates once the session is ending — the RTDB
        // question node is being finalized and a late write would be rejected.
        guard !isEndingSession, sessionFrozenDate == nil else { return }
        let viewport = BoardViewport(
          x: Double(rect.origin.x),
          y: Double(rect.origin.y),
          width: Double(rect.width),
          height: Double(rect.height),
          updatedAt: Date().timeIntervalSince1970 * 1000.0
        )
        viewModel.updateBoardViewport(viewport)
      },
      peerViewport: peerBoardViewport,
      isMaximized: $isBoardMaximized,
      role: viewModel.role
    )
  }

  var questionImagesGallery: some View {
    ScrollView(.vertical, showsIndicators: true) {
      VStack(spacing: 14) {
        ForEach(viewModel.questionPhotoUrls, id: \.self) { url in
          questionImageTile(url: url)
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 16)
      .frame(maxWidth: CGFloat.infinity)
    }
    .background(theme.cardBackground)
  }

  func questionImageTile(url: String) -> some View {
    let minSide: CGFloat = hSizeClass == .regular ? 700 : 500
    return RoundedRectangle(cornerRadius: 14, style: .continuous)
      .fill(theme.cardBackground)
      .frame(maxWidth: CGFloat.infinity)
      .frame(minHeight: minSide)
      .overlay {
        CachedRemoteImage(url: url, contentMode: .fit)
          .frame(maxWidth: CGFloat.infinity, maxHeight: CGFloat.infinity)
      }
      .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .stroke(theme.controlBorder, lineWidth: 1)
      }
  }

  @ViewBuilder
  var draggableSelfPreview: some View {
#if !os(Android)
    let localTrack = viewModel.localCameraVideoTrack
    localPreview(localTrack: localTrack)
      .offset(teacherPreviewOffset)
      .gesture(
        DragGesture()
          .onChanged { value in
            teacherPreviewOffset = CGSize(
              width: teacherPreviewAccumOffset.width + value.translation.width,
              height: teacherPreviewAccumOffset.height + value.translation.height
            )
          }
          .onEnded { _ in
            teacherPreviewAccumOffset = teacherPreviewOffset
          }
      )
      .id(liveKitRevision)
#else
    // Your own camera, not the whole feed: the feed carries the remote
    // participant, and shrinking it to preview size put them in the window.
    AndroidSelfVideoPreview(isCameraOff: viewModel.isCameraOff, theme: theme)
      .offset(teacherPreviewOffset)
      .gesture(
        DragGesture()
          .onChanged { value in
            teacherPreviewOffset = CGSize(
              width: teacherPreviewAccumOffset.width + value.translation.width,
              height: teacherPreviewAccumOffset.height + value.translation.height
            )
          }
          .onEnded { _ in
            teacherPreviewAccumOffset = teacherPreviewOffset
          }
      )
#endif
  }

  func videoPlaceholder(icon: String, text: String) -> some View {
    VStack(spacing: 10) {
      PlatformIcon(
        systemName: icon,
        size: 32,
        weight: .semibold,
        color: theme.secondaryText
      )
      Text(text)
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(theme.secondaryText)
    }
  }

#if !os(Android)
  @ViewBuilder
  func localPreview(localTrack: VideoTrack?) -> some View {
    Group {
      if let localTrack, !viewModel.isCameraOff {
        SwiftUIVideoView(localTrack, layoutMode: .fill, mirrorMode: .mirror)
          .id(ObjectIdentifier(localTrack))
      } else {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(theme.videoBackground.opacity(0.6))
          .overlay {
            PlatformIcon(
              systemName: viewModel.isCameraOff ? "video.slash.fill" : "video.fill",
              size: 18,
              weight: .semibold,
              color: theme.onDarkFill
            )
          }
      }
    }
    .frame(width: isCompact ? 72 : 96, height: isCompact ? 99 : 132)
    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(theme.onDarkFill.opacity(0.4), lineWidth: 1)
    }
  }
#endif

  func inputBar(scrollProxy: ScrollViewProxy? = nil) -> some View {
    VStack(spacing: 8) {
      if composerMode == .algebra {
        composerModeToggle(scrollProxy: scrollProxy)
          .padding(.horizontal, 16)
          .padding(.top, 8)

        MathEquationEditorView(
          model: mathDraft,
          showsKeys: false,
          externalTick: mathDraftTick
        ) { latex in
          sendFormula(latex)
        }
        .environment(\.layoutDirection, .leftToRight)
        .padding(.horizontal, 12)
      } else {
        SessionMessageComposer(
          placeholder: viewModel.messagePlaceholder,
          draft: $messageDraft,
          isFocused: $isMessageFieldFocused,
          onSend: { text in sendComposed(text) },
          onMath: {
            markKeyboardSwap()
            let keysAlreadyDrawn = areMathKeysUp
            mathKeysLinger = false
            composerMode = .algebra
            // The math keys are the keyboard in this mode. Dropping the focus
            // state is not enough to send the system one away on Android —
            // SkipUI's `.focused(_:)` only ever requests focus — so the pad
            // would sit on top of a keyboard that never left.
            isMessageFieldFocused = false
            dismissKeyboardForMathKeys(keysAlreadyDrawn: keysAlreadyDrawn)
            if let scrollProxy {
              scrollChatForKeyboardMode(.algebra, proxy: scrollProxy)
            }
          }
        )
      }
    }
    .padding(.bottom, composerMode == .algebra ? 8 : 0)
  }

  func composerModeToggle(scrollProxy: ScrollViewProxy? = nil) -> some View {
    HStack(spacing: 6) {
      composerModePill(title: viewModel.regularModeLabel, isSelected: composerMode == .regular) {
        trackTap("chat_keyboard_regular")
        markKeyboardSwap()
        holdMathKeysUntilKeyboardIsUp()
        isMessageFieldFocused = true
        if let scrollProxy {
          scrollChatForKeyboardMode(.regular, proxy: scrollProxy)
        }
      }
      composerModePill(title: viewModel.algebraModeLabel, isSelected: composerMode == .algebra) {
        trackTap("chat_keyboard_algebra")
        markKeyboardSwap()
        let keysAlreadyDrawn = areMathKeysUp
        mathKeysLinger = false
        composerMode = .algebra
        // The math keys are the keyboard in this mode. Dropping the focus state
        // is not enough to send the system one away on Android — SkipUI's
        // `.focused(_:)` only ever requests focus — so the pad would sit on top
        // of a keyboard that never left. Same fix as the ask-a-teacher sheet.
        isMessageFieldFocused = false
        dismissKeyboardForMathKeys(keysAlreadyDrawn: keysAlreadyDrawn)
        if let scrollProxy {
          scrollChatForKeyboardMode(.algebra, proxy: scrollProxy)
        }
      }
      Spacer()
    }
  }

  func composerModePill(title: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
    Button {
      action()
    } label: {
      Text(title)
        .font(.system(size: 12, weight: .bold))
        .foregroundStyle(isSelected ? theme.onDarkFill : theme.primaryText)
        .padding(.horizontal, 14)
        .frame(height: 28)
        .background(isSelected ? theme.accentStrong : theme.cardBackground)
        .clipShape(Capsule())
    }
    .buttonStyle(.plain)
  }

  /// Brings a message that just arrived into view.
  ///
  /// On Android the end of the thread is the target: a lazy list only lands
  /// a bottom anchor reliably as a scroll to its last row, clamped.
  func scrollToNewestMessage(proxy: ScrollViewProxy) {
#if os(Android)
    guard !viewModel.messages.isEmpty else { return }
    withAnimation(.easeOut(duration: 0.2)) {
      proxy.scrollTo(Self.chatBottomScrollID, anchor: .top)
    }
#else
    guard let last = viewModel.messages.last else { return }
    withThreadScrollAnimation(.easeOut(duration: 0.2)) {
      proxy.scrollTo(last.id, anchor: .bottom)
    }
#endif
  }

  func scrollChatForKeyboardMode(_ mode: ChatComposerMode, proxy: ScrollViewProxy) {
#if os(Android)
    // The end of the thread is the target: a scroll to the end marker is
    // clamped, so the last message sits right above the composer (IT-22).
    // The math keys sit in the keyboard's place, so they ask the same.
    let target = Self.chatBottomScrollID
    let anchor: UnitPoint = .top
    // Once now, and again after the keyboard has finished sliding in and the
    // bottom bar has stepped aside: the first scroll lands against the taller
    // viewport and leaves the composer half under the keyboard.
    let delays: [UInt64] = [80_000_000, 450_000_000]
#else
    let target = Self.chatBottomScrollID
    let anchor: UnitPoint = .bottom
    let delays: [UInt64] = [80_000_000]
#endif
    Task { @MainActor in
      var waited: UInt64 = 0
      for delay in delays {
        try? await Task.sleep(nanoseconds: delay - waited)
        waited = delay
        withThreadScrollAnimation(.easeInOut(duration: 0.25)) {
          proxy.scrollTo(target, anchor: anchor)
        }
      }
    }
  }

  /// Animates a scroll of the thread. On iOS it is marked as one, so it keeps
  /// its animation while the thread's resizing is held still during a
  /// keyboard hand-over — jumped instead, a scroll to the end lands short,
  /// before the lazy stack has measured the rows it brings in.
  func withThreadScrollAnimation(_ animation: Animation, _ body: () -> Void) {
#if os(Android)
    withAnimation(animation, body)
#else
    var transaction = Transaction(animation: animation)
    transaction.isThreadScroll = true
    withTransaction(transaction, body)
#endif
  }

  func sendComposed(_ text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    viewModel.send(trimmed)
  }

  func sendFormula(_ latex: String) {
    let trimmed = latex.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let formulaText = "$$\(trimmed)$$"
    viewModel.sendQuestionFormula(formulaText)
  }

  var boardRevision: String {
    viewModel.boardStrokes.map { "\($0.id):\($0.points.count)" }.joined(separator: "|")
  }

  var peerBoardViewport: CGRect? {
    let localRole = viewModel.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard let viewport = viewModel.boardViewports
      .filter({ $0.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != localRole })
      .map(\.value)
      .sorted(by: { $0.updatedAt > $1.updatedAt })
      .first else {
      return nil
    }
    return CGRect(x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height)
  }

  var participantName: String {
    let name = viewModel.participantName.trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty ? title : name
  }

  /// A line under the header for a session that is running, but not in the way
  /// it was asked for. This side's own audio comes first — not connected at all
  /// outranks connected badly — then the other side's, and a camera that never
  /// started, a settled fact of the lesson, comes last.
  @ViewBuilder var sessionConditionNotice: some View {
    if let sessionTypeNotice {
      Button {
        trackTap("chat_session_type_notice_dismiss")
        self.sessionTypeNotice = nil
      } label: {
        conditionLine(icon: "exclamationmark.triangle.fill", text: sessionTypeNotice, color: theme.danger)
      }
      .buttonStyle(.plain)
    } else if hasMediaRequestNotice {
      mediaRequestNotice
    } else if hasAudio, mediaPhase == .failed {
      audioFailedNoticeButton
    } else if hasAudio, mediaPhase == .connecting {
      conditionLine(icon: "mic.fill", text: viewModel.audioConnectingNotice, color: theme.warning)
    } else if hasAudio, mediaQuality == .lost {
      conditionLine(icon: "exclamationmark.triangle.fill", text: viewModel.lostConnectionNotice, color: theme.danger)
    } else if hasAudio, mediaQuality == .poor {
      conditionLine(icon: "exclamationmark.triangle.fill", text: viewModel.weakConnectionNotice, color: theme.warning)
    } else if let peerAwaitedPermission {
      // The other side is still answering a permission prompt, and this one
      // chose to wait: nothing reaches them until they are through it.
      conditionLine(
        icon: peerAwaitedPermission == .camera ? "video.fill" : "mic.fill",
        text: viewModel.waitingForPeerText,
        color: theme.warning
      )
    } else if isPeerFinishingSetup {
      // The same, while they turn a permission on in Settings.
      conditionLine(icon: "gearshape.fill", text: viewModel.waitingForPeerText, color: theme.warning)
    } else if hasAudio, peerAwaitingAudio {
      conditionLine(icon: "bubble.left.and.bubble.right.fill", text: viewModel.peerAudioPendingNotice, color: theme.warning)
    } else if hasVideo, didFallBackToAudioOnly {
      conditionLine(icon: "video.slash.fill", text: viewModel.cameraUnavailableNotice, color: theme.warning)
    }
  }

  func conditionLine(icon: String, text: String, color: Color) -> some View {
    HStack(spacing: 8) {
      PlatformIcon(systemName: icon, size: 12, weight: .bold, color: color)

      Text(text)
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(color)
        .multilineTextAlignment(.leading)

      Spacer(minLength: 0)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(theme.warningBackground)
  }

  /// Background audio gave up after its retries; tapping the line starts it again.
  var audioFailedNoticeButton: some View {
    Button {
      trackTap("chat_audio_retry")
      retryMediaConnection()
    } label: {
      conditionLine(icon: "arrow.clockwise", text: viewModel.audioFailedNotice, color: theme.danger)
    }
    .buttonStyle(.plain)
  }

  func refreshMediaCondition() {
    guard hasAudio else { return }
    didFallBackToAudioOnly = viewModel.mediaDidFallBackToAudioOnly
    mediaQuality = viewModel.mediaQuality()
    peerAwaitingAudio = viewModel.peerMediaPending()
    peerMediaState = viewModel.peerMediaState()

    let phase = viewModel.mediaConnectionPhase
    if phase != mediaPhase {
      if phase == .connected {
        viewModel.applyMediaTogglesOnConnect()
      }
      mediaPhase = phase
    }
    // Only a running lesson reports it: the setup screen is still waiting on
    // the answer, and a lesson on its way out has nothing left to say.
    if !viewModel.isInSetup, !didRequestLessonEnd {
      viewModel.setSelfMediaPending(isAudioPending)
    }
  }

  // MARK: Session type

  /// Text, audio and video, for either side to move the running lesson between.
  @ViewBuilder var sessionTypePicker: some View {
    if isSessionTypePickerVisible {
      VStack(alignment: .leading, spacing: 8) {
        Text(viewModel.sessionTypeTitle)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.primaryText)

        HStack(spacing: 10) {
          ConversationTypeChip(
            title: viewModel.textSessionTypeLabel,
            isSelected: conversationType == ConversationType.text.rawValue,
            systemIcons: ["bubble.left.fill"],
            accent: .teal
          ) {
            requestConversationType(ConversationType.text.rawValue)
          }
          .accessibilitySelected(conversationType == ConversationType.text.rawValue)
          .accessibilityIdentifier("session_type_text")
          ConversationTypeChip(
            title: viewModel.audioSessionTypeLabel,
            isSelected: conversationType == ConversationType.audio.rawValue,
            systemIcons: ["mic.fill"],
            accent: .teal
          ) {
            requestConversationType(ConversationType.audio.rawValue)
          }
          .accessibilitySelected(conversationType == ConversationType.audio.rawValue)
          .accessibilityIdentifier("session_type_audio")
          ConversationTypeChip(
            title: viewModel.videoSessionTypeLabel,
            isSelected: conversationType == ConversationType.video.rawValue,
            systemIcons: ["video.fill"],
            accent: .teal
          ) {
            requestConversationType(ConversationType.video.rawValue)
          }
          .accessibilitySelected(conversationType == ConversationType.video.rawValue)
          .accessibilityIdentifier("session_type_video")
        }
        .disabled(isChangingSessionType || viewModel.outgoingMediaRequestType != nil)
        .opacity(isChangingSessionType || viewModel.outgoingMediaRequestType != nil ? 0.5 : 1)
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(theme.cardBackground)
      .overlay(alignment: .bottom) {
        Rectangle().fill(theme.controlBorder).frame(height: 1)
      }
    }
  }

  /// This side picked a new medium: make sure the device allows it, tell the
  /// other side, then switch.
  func requestConversationType(_ type: String) {
    guard type != conversationType, !isChangingSessionType else {
      isSessionTypePickerVisible = false
      return
    }
    // A teacher turns nothing on without the student's leave.
    if viewModel.needsStudentApproval(to: type, from: conversationType) {
      askStudentForMedia(type)
      return
    }
    isChangingSessionType = true
    sessionTypeNotice = nil
    Task {
      defer { isChangingSessionType = false }
      if let error = await viewModel.requestConversationType(type) {
        sessionTypeNotice = error
        return
      }
      isSessionTypePickerVisible = false
      await applyConversationType(type)
    }
  }

  /// Follows a switch the other side made. Dropping media happens straight
  /// away; picking it up waits for this side to agree.
  func followSharedConversationType() {
    let change = viewModel.sharedConversationTypeChange(
      current: conversationType,
      canFollow: !viewModel.isInSetup && !didRequestLessonEnd
    )
    switch change {
    case .none:
      break
    case .apply(let type):
      pendingPeerConversationType = nil
      Task { await applyConversationType(type) }
    case .askToFollow(let type):
      pendingPeerConversationType = type
    }
  }

  func acceptPeerConversationType(_ type: String) {
    pendingPeerConversationType = nil
    Task {
      if let error = await viewModel.prepareMedia(for: type) {
        sessionTypeNotice = error
        declinePeerConversationType()
        return
      }
      await applyConversationType(type)
    }
  }

  /// Stays on the current medium. Without audio of its own, this side says so,
  /// and the other side is told to use the chat.
  func declinePeerConversationType() {
    pendingPeerConversationType = nil
    if !hasAudio {
      viewModel.setSelfMediaPending(true)
    }
  }

  /// Moves this side's media to `type`: joins the room, turns the camera on or
  /// off, or leaves the room for a text-only lesson. `listenOnly` joins
  /// without this side's own microphone and camera — a student who let only
  /// the teacher turn them on.
  func applyConversationType(_ type: String, listenOnly: Bool = false) async {
    guard let target = ConversationType(rawValue: type), type != conversationType else { return }

    if target.requiresMic, !(await viewModel.ensureMediaCredentials()) {
      sessionTypeNotice = viewModel.mediaCredentialsFailedNotice
      viewModel.setSelfMediaPending(true)
      return
    }
    guard !didRequestLessonEnd else { return }

    logger.info("[ChatSessionView] applying conversation type qid=\(viewModel.questionId) role=\(viewModel.role) from=\(conversationType) to=\(type)")
    conversationType = type
    viewModel.resetMediaToggles(listenOnly: listenOnly && target.requiresMic)

    guard target.requiresMic else {
      mediaPhase = .idle
      mediaQuality = .unknown
      didFallBackToAudioOnly = false
      peerAwaitingAudio = false
      viewModel.setSelfMediaPending(false)
      applyVideoPauseState()
      await viewModel.switchMedia(to: target)
      return
    }

    let wasJoining = viewModel.mediaConnectionPhase == .connecting || viewModel.mediaConnectionPhase == .connected
    Task { await viewModel.switchMedia(to: target) }
    if !wasJoining {
      mediaPhase = .connecting
    }

    if target.requiresCamera {
      // The cameras float over the board.
      selectSessionTab(.BOARD)
    } else {
      applyVideoPauseState()
    }
  }

  func retryMediaConnection() {
    let listenOnly = viewModel.isListenOnly
    viewModel.connectMedia(enableVideo: hasVideo && !listenOnly, publishMicrophone: !listenOnly)
    mediaPhase = .connecting
  }

  func selectSessionTab(_ tab: TAB_TYPE) {
    selectedTab = tab
    viewModel.sessionTabChanged(showsChat: tab == .CHAT, showsBoard: tab == .BOARD)

    switch tab {
    case .CHAT:
      isMessageFieldFocused = composerMode == .regular
    case .BOARD:
      dismissChatInput()
    case .IMAGES:
      dismissChatInput()
    }

    applyVideoPauseState()
  }

  var selfChatPaused: Bool {
    hasVideo && selectedTab == .CHAT
  }

  func applyVideoPauseState() {
    guard hasVideo else {
      viewModel.setSelfChatPaused(false)
      return
    }
    viewModel.setSelfChatPaused(selfChatPaused)

    viewModel.setCameraPaused(selfChatPaused && peerChatPaused)
  }

  func dismissChatInput() {
    isMessageFieldFocused = false
    composerMode = .regular
    mathKeysLinger = false
    // Was iOS-only, which left the keyboard up on Android whenever the session
    // wanted the composer out of the way.
    SoftKeyboard.dismiss()
  }

  var sessionNotice: some View {
    Text(viewModel.sessionNoticeText)
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(theme.warning)
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .background(theme.warningBackground)
      .clipShape(Capsule())
      .overlay {
        Capsule().stroke(theme.warningBorder, lineWidth: 1)
      }
      .padding(.top, 12)
  }
}

#if os(Android)
private enum AndroidBoardImageBridge {
  private static let saverClass = try! JClass(name: "teacher/minute/AndroidBoardImageSaver")
  private static let saveMethod = saverClass.getStaticMethodID(
    name: "saveBoardSnapshotToChat",
    sig: "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;IIDDIIZZ)Ljava/lang/String;"
  )!

  static func saveBoardSnapshotToChat(
    questionId: String,
    senderRole: String,
    strokesJson: String,
    width: Int32,
    height: Int32,
    logicalWidth: Double,
    logicalHeight: Double,
    strokeColorArgb: Int32,
    backgroundColorArgb: Int32,
    saveToChat: Bool,
    saveToGallery: Bool
  ) throws -> String {
    try jniContext {
      try saverClass.callStatic(
        method: saveMethod,
        options: [.kotlincompat],
        args: [
          questionId.toJavaParameter(options: [.kotlincompat]),
          senderRole.toJavaParameter(options: [.kotlincompat]),
          strokesJson.toJavaParameter(options: [.kotlincompat]),
          width.toJavaParameter(options: [.kotlincompat]),
          height.toJavaParameter(options: [.kotlincompat]),
          logicalWidth.toJavaParameter(options: [.kotlincompat]),
          logicalHeight.toJavaParameter(options: [.kotlincompat]),
          strokeColorArgb.toJavaParameter(options: [.kotlincompat]),
          backgroundColorArgb.toJavaParameter(options: [.kotlincompat]),
          saveToChat.toJavaParameter(options: [.kotlincompat]),
          saveToGallery.toJavaParameter(options: [.kotlincompat])
        ]
      )
    } as String
  }
}
#endif

#if os(iOS)
#Preview("teacher") {
  ChatSessionView(
	viewModel: MockChatSessionViewModel(questionId: "abc", role: "teacher"),
	title: "Student",
	onClose: {}
  )
}

#Preview ("student"){
    ChatSessionView(
      viewModel: MockChatSessionViewModel(questionId: "abc", role: "student", isConnecting: false),
      title: "Teacher",
      onClose: {}
    )
}

#Preview ("teacher - connecting"){
    ChatSessionView(
      viewModel: MockChatSessionViewModel(questionId: "abc", role: "teacher", isConnecting: true),
      title: "Student",
      onClose: {}
    )
}
#endif

#if !os(Android)
private struct ThreadScrollTransactionKey: TransactionKey {
  static let defaultValue = false
}

extension Transaction {
  /// Whether this transaction scrolls the lesson's chat thread.
  var isThreadScroll: Bool {
    get { self[ThreadScrollTransactionKey.self] }
    set { self[ThreadScrollTransactionKey.self] = newValue }
  }
}
#endif
