//
//  LessonPresence.swift
//  teacher-minute
//
//  Whether each side of a running lesson is still in it. Once the lesson has
//  started, each side's app keeps its own entry under
//  `lessonPresence/{qid}/{role}`: a connection entry that the database server
//  removes when that connection drops, `lostAt` that the server stamps then,
//  `beatAt` that the app restamps every few seconds while it is there, and
//  `leftAt` stamped as the side leaves on purpose.
//
//  The server can take minutes to notice a connection that died without
//  closing — an app killed, a phone off the network. Until then the side
//  still reads as connected, so its beat going quiet is what gives it away.
//
//  The lesson ends with the first side to go — the moment it left, or lost its
//  connection and did not come back within the grace period — and the backend
//  bills it to that moment (see migrateQuestionToFirestore in
//  functions/src/lessons.ts). While a side that dropped still has time, the
//  other side is shown that it is reconnecting.
//

import Foundation

/// One side's presence, as read from `lessonPresence/{qid}/{role}`.
struct LessonPresenceReading: Equatable {
  /// At least one of its connections is live.
  var isConnected: Bool
  /// When its connection last dropped, in epoch milliseconds on the server's
  /// clock. Only meaningful while no connection is live.
  var lostAt: Double?
  /// When it left on purpose, in epoch milliseconds on the server's clock.
  var leftAt: Double?
  /// When its app last said it is still there, in epoch milliseconds on the
  /// server's clock. Nil for an app from before beats existed.
  var beatAt: Double?

  init(isConnected: Bool = false, lostAt: Double? = nil, leftAt: Double? = nil, beatAt: Double? = nil) {
    self.isConnected = isConnected
    self.lostAt = lostAt
    self.leftAt = leftAt
    self.beatAt = beatAt
  }

  /// Reads one side's node. Nil for a side that has published nothing: one not
  /// in the lesson yet, or an app from before presence existed.
  init?(value: Any?) {
    guard let row = value as? [String: Any] else { return nil }
    let connections = row["connections"] as? [String: Any] ?? [:]
    self.init(
      isConnected: !connections.isEmpty,
      lostAt: Self.milliseconds(row["lostAt"]),
      leftAt: Self.milliseconds(row["leftAt"]),
      beatAt: Self.milliseconds(row["beatAt"])
    )
  }

  /// Reads the whole lesson's node, keyed by role.
  static func sides(from value: Any?) -> [String: LessonPresenceReading] {
    guard let row = value as? [String: Any] else { return [:] }
    var sides: [String: LessonPresenceReading] = [:]
    for (role, side) in row {
      if let reading = LessonPresenceReading(value: side) {
        sides[role] = reading
      }
    }
    return sides
  }

  /// Left the lesson on purpose.
  var hasLeft: Bool { leftAt != nil }

  /// Cut off: its connection dropped and none has come back. A dropped
  /// connection's handler can fire after the app has already reconnected, so
  /// `lostAt` alone does not make a side lost while it has a live connection.
  var isLost: Bool { !hasLeft && !isConnected && lostAt != nil }

  /// Server timestamps arrive as whichever number type the platform decodes.
  private static func milliseconds(_ value: Any?) -> Double? {
    let number: Double?
    if let value = value as? Double {
      number = value
    } else if let value = value as? Int {
      number = Double(value)
    } else if let value = value as? Int64 {
      number = Double(value)
    } else if let value = value as? NSNumber {
      number = value.doubleValue
    } else {
      number = nil
    }
    guard let number, number > 0 else { return nil }
    return number
  }
}

/// What this side makes of the other one while the lesson runs, fed each
/// reading of the other side's presence. A side that dropped is given
/// `graceSeconds` to come back, counted on this device's clock from when this
/// side first saw it cut off.
///
/// A side is cut off either way: the server says its connection dropped, or
/// its beat has not moved for `silenceSeconds`. A silent side is counted cut
/// off from the last beat seen, since that is the last this side knew of it,
/// so the lesson ends about as long after it went quiet as it would after a
/// drop the server saw at once.
struct PeerPresenceTracker: Equatable {
  /// Matches LESSON_RECONNECT_GRACE_SECONDS in functions/src/types.ts.
  static let graceSeconds: TimeInterval = 30
  /// How often each side restamps its `beatAt`.
  static let beatSeconds: TimeInterval = 5
  /// A beat that has not moved for this long — three missed in a row — means
  /// the side is gone quiet.
  static let silenceSeconds: TimeInterval = 15

  /// When this side first saw the server report the other one's connection
  /// dropped, while it still does.
  private var droppedSince: Date?
  /// When the other side was last heard beating, once its beat has gone quiet.
  private(set) var silentSince: Date?
  /// The last beat read, and when this side read it, on this device's clock:
  /// the two clocks are never compared.
  private var lastBeat: Double?
  private var lastBeatSeenAt: Date?
  /// The other side left the lesson on purpose. Final.
  private(set) var hasLeft = false

  /// When this side first saw the other one cut off, while it still is.
  var lostSince: Date? {
    switch (droppedSince, silentSince) {
    case let (dropped?, silent?): return min(dropped, silent)
    case let (dropped?, nil): return dropped
    case let (nil, silent?): return silent
    case (nil, nil): return nil
    }
  }

  mutating func receive(_ reading: LessonPresenceReading?, at now: Date) {
    guard !hasLeft else { return }
    guard let reading else {
      // Nothing published: not in the lesson yet, or its presence was
      // removed with the lesson.
      droppedSince = nil
      silentSince = nil
      lastBeat = nil
      lastBeatSeenAt = nil
      return
    }
    if let beat = reading.beatAt, beat != lastBeat {
      lastBeat = beat
      lastBeatSeenAt = now
      silentSince = nil
    }
    if reading.hasLeft {
      hasLeft = true
      droppedSince = nil
      silentSince = nil
    } else if reading.isLost {
      if droppedSince == nil { droppedSince = now }
    } else {
      droppedSince = nil
    }
  }

  /// Takes the other side as gone quiet once its beat has not moved for
  /// `silenceSeconds`. Called on a timer, since a beat that stops brings no
  /// reading of its own. A side that never beat — an older app — never is.
  mutating func checkSilence(at now: Date) {
    guard !hasLeft, silentSince == nil, let seen = lastBeatSeenAt else { return }
    if now.timeIntervalSince(seen) >= Self.silenceSeconds {
      silentSince = seen
    }
  }

  /// Counts the other side's beat as just heard, while this side could not
  /// have heard it anyway: offline itself, or still connecting, when the other
  /// side may be away in Settings. Without it, the moment this side could
  /// listen again, a beat it simply missed would read as the other side gone.
  mutating func holdSilence(at now: Date) {
    guard silentSince == nil, lastBeatSeenAt != nil else { return }
    lastBeatSeenAt = now
  }

  /// Whole seconds the other side still has to come back, while it is cut off.
  func secondsToReconnect(at now: Date) -> Int? {
    guard !hasLeft, let lostSince else { return nil }
    let remaining = Self.graceSeconds - now.timeIntervalSince(lostSince)
    return max(0, Int(remaining.rounded(.up)))
  }

  /// The other side is gone for good: it left, or stayed cut off for the whole
  /// grace period.
  func isGone(at now: Date) -> Bool {
    if hasLeft { return true }
    guard let lostSince else { return false }
    return now.timeIntervalSince(lostSince) >= Self.graceSeconds
  }
}
