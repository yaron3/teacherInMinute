//
//  ConversationType.swift
//  teacher-minute
//
//  Wire format for the student's chosen session medium. Raw strings are kept
//  identical to the values produced by the backend so the same vocabulary
//  flows through Firestore / RTDB invites without translation.
//

import Foundation

enum ConversationType: String, CaseIterable {
    case text
    case audio
    case video

    var requiresMic: Bool { self == .audio || self == .video }
    var requiresCamera: Bool { self == .video }

    /// How much media the type carries. A switch to a higher rank turns
    /// something on; to a lower one, only off.
    var mediaRank: Int {
        switch self {
        case .text: return 0
        case .audio: return 1
        case .video: return 2
        }
    }

    /// Localized label shown to students when picking a session medium.
    var displayName: String {
        switch self {
        case .text: return LocalizationSupport.localized("Text")
        case .audio: return LocalizationSupport.localized("Audio + Text")
        case .video: return LocalizationSupport.localized("Video + Audio + Text")
        }
    }
}

/// Keys and defaults for student session preferences that are configurable in
/// Settings and read where a session is initiated.
enum SessionPreferences {
    /// `@AppStorage` / `UserDefaults` key for the student's preferred default
    /// session type. Absent value means "audio call".
    static let defaultQuestionTypeKey = "defaultQuestionType"
    /// `@AppStorage` / `UserDefaults` key: true when every pen stroke on the
    /// lesson board is straightened as the finger lifts, not only one the
    /// finger rests on. Absent value means off.
    static let boardAlwaysStraightenKey = "boardAlwaysStraighten"
}
