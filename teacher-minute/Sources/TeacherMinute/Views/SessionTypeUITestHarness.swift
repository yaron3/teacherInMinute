//
//  SessionTypeUITestHarness.swift
//  teacher-minute
//
//  A lesson screen with no lesson behind it, for the UI test of switching the
//  session type. A real lesson needs a teacher to accept a real question, and
//  a test must never send one — dispatch reaches real teachers.
//
//  Opened by launching with `-uiTestSessionTypeSwitch`. Debug iOS builds only.
//

#if DEBUG && !os(Android)
import SwiftUI

struct SessionTypeUITestHarness: View {
  static let launchArgument = "-uiTestSessionTypeSwitch"

  static var isRequested: Bool {
    ProcessInfo.processInfo.arguments.contains(launchArgument)
  }

  /// With `-uiTestBoardTeacher` this side is the teacher, who may rub out the
  /// other side's strokes too.
  static let teacherArgument = "-uiTestBoardTeacher"

  @State var viewModel = MockChatSessionViewModel(
    role: ProcessInfo.processInfo.arguments.contains(teacherArgument) ? "teacher" : "student",
    conversationType: "text"
  )
  @Environment(\.colorScheme) var colorScheme

  var body: some View {
    VStack(spacing: 0) {
      ChatSessionView(
        viewModel: viewModel,
        title: "UI test",
        conversationType: "text"
      ) {}

      // Test-only controls standing in for the other participant. The copy is
      // never shown to a user, so it is not localized.
      HStack(spacing: 8) {
        peerButton("text")
        peerButton("audio")
        peerButton("video")
        Button {
          viewModel.simulatePeerMediaState(MediaDeviceState(micMuted: true, cameraOff: true))
        } label: {
          Text(verbatim: "Peer: off")
            .font(.system(size: 11, weight: .semibold))
            .frame(maxWidth: .infinity)
            .frame(height: 32)
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("uitest_peer_media_off")
        Button {
          viewModel.hasUnreadBoard = true
        } label: {
          Text(verbatim: "Board")
            .font(.system(size: 11, weight: .semibold))
            .frame(maxWidth: .infinity)
            .frame(height: 32)
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("uitest_peer_board")
        Button {
          viewModel.boardStrokes.append(Self.peerStroke(id: "peer-\(viewModel.boardStrokes.count)"))
        } label: {
          Text(verbatim: "Draw")
            .font(.system(size: 11, weight: .semibold))
            .frame(maxWidth: .infinity)
            .frame(height: 32)
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("uitest_peer_draw")
        Button {
          viewModel.messages.append(Self.peerMessage(
            id: "peer-msg-\(viewModel.messages.count)",
            role: viewModel.role == "teacher" ? "student" : "teacher"
          ))
        } label: {
          Text(verbatim: "Message")
            .font(.system(size: 11, weight: .semibold))
            .frame(maxWidth: .infinity)
            .frame(height: 32)
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("uitest_peer_message")
      }
      .padding(8)
      .overlay(alignment: .topLeading) {
        // How many strokes the board holds, for the eraser's test to read.
        Text(verbatim: "\(viewModel.boardStrokes.count)")
          .font(.system(size: 1))
          .opacity(0.01)
          .accessibilityIdentifier("uitest_board_stroke_count")
      }
      .background(AppTheme(colorScheme: colorScheme).cardBackground)

      if Self.isMediaRequestRequested {
        mediaRequestControls
          .background(AppTheme(colorScheme: colorScheme).cardBackground)
      }
    }
  }

  /// With `-uiTestMediaRequest`, a second row plays the other side's part in
  /// asking for audio or video. Kept off otherwise, so the screen the other
  /// tests measure stays the size they expect.
  static let mediaRequestArgument = "-uiTestMediaRequest"

  static var isMediaRequestRequested: Bool {
    ProcessInfo.processInfo.arguments.contains(mediaRequestArgument)
  }

  /// The teacher's ask to this student, or the student's answer to this teacher.
  var mediaRequestControls: some View {
    HStack(spacing: 8) {
      if viewModel.role == "teacher" {
        harnessButton("Ans: both", id: "uitest_student_answer_full") {
          viewModel.simulateStudentAnswer(.full)
        }
        harnessButton("Ans: teacher", id: "uitest_student_answer_teacher_only") {
          viewModel.simulateStudentAnswer(.teacherOnly)
        }
        harnessButton("Ans: no", id: "uitest_student_answer_decline") {
          viewModel.simulateStudentAnswer(.decline)
        }
      } else {
        harnessButton("Ask: audio", id: "uitest_teacher_requests_audio") {
          viewModel.simulateTeacherMediaRequest("audio")
        }
        harnessButton("Ask: video", id: "uitest_teacher_requests_video") {
          viewModel.simulateTeacherMediaRequest("video")
        }
        harnessButton("Ask: none", id: "uitest_teacher_request_cancel") {
          viewModel.simulateTeacherMediaRequest(nil)
        }
      }
    }
    .padding(.horizontal, 8)
    .padding(.bottom, 8)
  }

  /// A message from the other side, as it arrives in the thread.
  static func peerMessage(id: String, role: String) -> ChatMessage {
    ChatMessage(
      id: id,
      text: "Peer message \(id)",
      senderUid: "uitest-peer",
      senderRole: role,
      createdAt: Date().timeIntervalSince1970 * 1000,
      isMine: false
    )
  }

  /// A line by the other side straight across the whole board, a sixth of the
  /// way down the phone's opening view of it, so a vertical sweep there
  /// crosses it wherever the board is scrolled sideways.
  static func peerStroke(id: String) -> BoardStroke {
    BoardStroke(
      id: id,
      points: stride(from: 0.0, through: 2000.0, by: 100.0).map { BoardPoint(x: $0, y: 150) },
      createdAt: Date().timeIntervalSince1970 * 1000,
      isMine: false
    )
  }

  func harnessButton(_ title: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(verbatim: title)
        .font(.system(size: 11, weight: .semibold))
        .frame(maxWidth: .infinity)
        .frame(height: 32)
    }
    .buttonStyle(.bordered)
    .accessibilityIdentifier(id)
  }

  func peerButton(_ conversationType: String) -> some View {
    Button {
      viewModel.simulatePeerConversationType(conversationType)
    } label: {
      Text(verbatim: "Peer: \(conversationType)")
        .font(.system(size: 11, weight: .semibold))
        .frame(maxWidth: .infinity)
        .frame(height: 32)
    }
    .buttonStyle(.bordered)
    .accessibilityIdentifier("uitest_peer_switch_\(conversationType)")
  }
}
#endif
