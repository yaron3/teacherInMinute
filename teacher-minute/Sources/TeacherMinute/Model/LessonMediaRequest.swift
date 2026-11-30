//
//  LessonMediaRequest.swift
//  teacher-minute
//
//  The teacher's ask to bring sound, or sound and picture, into a lesson that
//  is running without them, and the student's answer. One node per lesson,
//  `questions/{qid}/mediaRequest`, written by both sides:
//
//    { requestId, conversationType: "audio" | "video", status, updatedAt }
//
//  The teacher writes `requested`, and `cancelled` to take it back. The
//  student answers under the same id: `approvedFull` (both sides send),
//  `approvedTeacherOnly` (only the teacher sends; the student listens, and
//  for video also watches) or `declined`. Video always carries audio.
//
//  On an approval the student also switches the lesson's `conversationType`,
//  before writing the answer, so the lesson's medium stays one value that
//  both sides, and the backend, read.
//

import Foundation

struct LessonMediaRequest: Equatable {
  enum Status: String {
    case requested, approvedFull, approvedTeacherOnly, declined, cancelled
  }

  var status: Status
  var requestId: String
  /// A `ConversationType` raw value: audio or video.
  var conversationType: String

  init(status: Status, requestId: String, conversationType: String) {
    self.status = status
    self.requestId = requestId
    self.conversationType = conversationType
  }

  /// Reads the node as written by any client; nil for anything incomplete.
  init?(dictionary: [String: Any]) {
    guard let rawStatus = dictionary["status"] as? String,
          let status = Status(rawValue: rawStatus),
          let requestId = dictionary["requestId"] as? String,
          !requestId.isEmpty,
          let conversationType = dictionary["conversationType"] as? String,
          let type = ConversationType(rawValue: conversationType),
          type.requiresMic else { return nil }
    self.status = status
    self.requestId = requestId
    self.conversationType = conversationType
  }
}

/// The student's three choices.
enum LessonMediaAnswer: String {
  /// Both sides turn their microphone, and for video their camera, on.
  case full
  /// Only the teacher sends. The student joins to listen (and watch), without
  /// a microphone or camera of their own.
  case teacherOnly
  case decline
}

/// What the teacher is told once the student has answered.
enum LessonMediaRequestOutcome: Equatable {
  case approvedFull(String)
  case approvedTeacherOnly(String)
  case declined(String)

  var conversationType: String {
    switch self {
    case .approvedFull(let type), .approvedTeacherOnly(let type), .declined(let type):
      return type
    }
  }

  var isApproved: Bool {
    if case .declined = self { return false }
    return true
  }
}
