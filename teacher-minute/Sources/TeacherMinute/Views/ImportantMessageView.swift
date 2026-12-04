//
//  ImportantMessageView.swift
//  teacher-minute
//
//  The Remote Config important message, over every screen of the app.
//

import SwiftUI

/// Laid over every screen, before and after sign-in, by the root view. Draws nothing until
/// `ImportantMessageViewModel` finds a message to show.
///
/// Not an `appDialog`: that dismisses itself before running a button's
/// handler, so a forced update would close the moment its button opened the
/// store, and the user would come back to an unlocked app.
struct ImportantMessageOverlay: View {
  @State var viewModel = ImportantMessageViewModel()
  @Environment(\.openURL) var openURL
  @Environment(\.scenePhase) var scenePhase

  var body: some View {
    ZStack {
      if let message = viewModel.message {
        ImportantMessageView(
          title: message.title,
          message: message.body,
          buttonLabel: viewModel.buttonLabel,
          action: buttonTapped
        )
        .trackScreen(AnalyticsScreen.importantMessage, context: viewModel.analyticsContext)
        .transition(.opacity)
      }
    }
    .animation(.easeOut(duration: 0.2), value: viewModel.message)
    .task {
      await viewModel.check()
    }
    .onChange(of: scenePhase) { _, phase in
      guard phase == .active else { return }
      Task { await viewModel.checkAfterForeground() }
    }
  }

  func buttonTapped() {
    if viewModel.message?.isForced == true {
      trackTap("important_message_update")
      if let url = viewModel.openURLTapped() {
        openURL(url)
      }
    } else {
      trackTap("important_message_ok")
      viewModel.dismiss()
    }
  }
}

/// The box itself: the brand modal, its title and text, and one button.
struct ImportantMessageView: View {
  let title: String
  let message: String
  let buttonLabel: String
  let action: () -> Void

  var body: some View {
    BrandModal {
      BrandModalText(title: title, message: message)
        .accessibilityIdentifier("important_message_text")

      BrandPrimaryButton(title: buttonLabel, action: action)
        .accessibilityIdentifier("important_message_button")
    }
  }
}
