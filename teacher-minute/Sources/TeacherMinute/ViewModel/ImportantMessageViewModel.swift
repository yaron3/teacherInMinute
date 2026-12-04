//
//  ImportantMessageViewModel.swift
//  teacher-minute
//
//  The important message every user sees over the whole app, set in
//  Remote Config without a release.
//

import Foundation
import Observation

/// What the box shows. `url` set makes it a forced update: its one button
/// opens the URL and nothing dismisses it.
struct ImportantMessage: Equatable {
  /// `important_message_id`: what "already shown" is recorded against. The
  /// same in every language, so a message dismissed in English is not shown
  /// again after switching to Hebrew.
  let id: String
  let title: String
  let body: String
  let url: URL?

  var isForced: Bool { url != nil }
}

/// Reads the five `important_*` Remote Config keys and decides whether the
/// box is on view:
///
/// - `important_show_box_message` off, or title and body both empty: nothing.
/// - `important_message_url` empty: an OK button. Tapping it records the
///   message's `important_message_id` as shown on this device, and a message
///   with that id is not shown here again. A new message needs a new id.
/// - `important_message_url` set: a forced update. The button opens the URL
///   (the store, or the site's `/student` and `/teacher` links, which send each
///   phone to its own store), and the box stays until Remote Config stops
///   asking for it — which an `app.version` condition does for the updated app.
///
/// Checked as the app appears and each time it returns to the
/// foreground, so a message published while the app is open turns up without
/// a relaunch (within Remote Config's fetch interval).
@Observable
@MainActor
final class ImportantMessageViewModel {
  private(set) var message: ImportantMessage?

  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
  }

  /// Reads the keys already active, without a fetch: for the first look, which
  /// the launch's own fetch has just completed.
  func check() async {
    await RemoteConfigService.shared.ready()
    message = Self.currentMessage(dismissedIDs: dismissedIDs)
  }

  /// Fetches newer values first if the cache has aged, as the app comes back
  /// to the foreground.
  func checkAfterForeground() async {
    await RemoteConfigService.shared.fetchIfStale()
    message = Self.currentMessage(dismissedIDs: dismissedIDs)
  }

  /// OK on a message that can be dismissed: record its id, and take it off.
  func dismiss() {
    guard let message, !message.isForced else { return }
    var ids = dismissedIDs
    if !ids.contains(message.id) {
      ids.append(message.id)
    }
    // Every id ever dismissed, so bringing back an older message does not show
    // it to those who closed it; the oldest go first past the cap.
    saveDismissedIDs(Array(ids.suffix(Self.maxRememberedIDs)))
    AnalyticsService.shared.logEvent(AnalyticsEvent.importantMessageDismissed, parameters: [
      "message_id": message.id,
    ])
    self.message = nil
  }

  /// The forced message's button. The view opens the URL; the box stays.
  func openURLTapped() -> URL? {
    guard let message, let url = message.url else { return nil }
    AnalyticsService.shared.logEvent(AnalyticsEvent.importantMessageURLOpened, parameters: [
      "message_id": message.id,
      "host": url.host ?? "",
    ])
    return url
  }

  /// For `.trackScreen`: which message is up, and which kind.
  var analyticsContext: [String: String] {
    [
      "message_id": message?.id ?? "",
      "mode": message?.isForced == true ? "forced" : "dismissable",
    ]
  }

  // MARK: - Reading Remote Config

  private static func currentMessage(dismissedIDs: [String]) -> ImportantMessage? {
    let config = RemoteConfigService.shared
    let showKey = RemoteConfigKey.importantShowBoxMessage.rawValue
    guard config.getBool(showKey, default: false) else { return nil }

    let title = string(.importantMessageTitle)
    let body = string(.importantMessageBody)
    guard !title.isEmpty || !body.isEmpty else { return nil }

    let urlText = string(.importantMessageURL)
    let url = urlText.isEmpty ? nil : URL(string: urlText).flatMap { $0.scheme == nil ? nil : $0 }
    if !urlText.isEmpty && url == nil {
      // A forced update the app cannot follow would lock the user out with a
      // button that does nothing; show it as an ordinary message instead.
      logger.error("[ImportantMessage] important_message_url is not a URL: \(urlText)")
    }

    var id = string(.importantMessageID)
    if id.isEmpty {
      // Published without an id: fall back to the text, so the message can
      // still be dismissed rather than coming back on every launch.
      logger.warning("[ImportantMessage] important_message_id is empty; using the title and body as its id")
      id = "\(title)\n\(body)"
    }

    let message = ImportantMessage(id: id, title: title, body: body, url: url)
    if !message.isForced && dismissedIDs.contains(message.id) { return nil }
    return message
  }

  private static func string(_ key: RemoteConfigKey) -> String {
    if let override = RemoteConfigService.debugStringOverride(key.rawValue) { return override }
    return RemoteConfigService.shared.getString(key.rawValue)
  }

  /// Per device, not per account: the box shows before sign-in too, so a
  /// message dismissed on the welcome screen stays dismissed after logging in.
  private static let dismissedIDsKey = "importantMessage.dismissedIDs"
  private static let maxRememberedIDs = 100

  /// Kept as one JSON string: Android's `UserDefaults` has no string-array
  /// accessors.
  private var dismissedIDs: [String] {
    guard let json = defaults.string(forKey: Self.dismissedIDsKey),
          let data = json.data(using: .utf8),
          let ids = try? JSONDecoder().decode([String].self, from: data) else { return [] }
    return ids
  }

  private func saveDismissedIDs(_ ids: [String]) {
    do {
      let data = try JSONEncoder().encode(ids)
      defaults.set(String(decoding: data, as: UTF8.self), forKey: Self.dismissedIDsKey)
    } catch {
      logger.error("[ImportantMessage] could not save dismissed ids: \(error)")
    }
  }
}
