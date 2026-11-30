//
//  AppDialog.swift
//  teacher-minute
//
//  In-app replacement for SwiftUI's `.alert`.
//
//  `.alert` and `.confirmationDialog` are UIKit-backed, and UIKit decides their
//  layout direction from the process's `AppleLanguages` — which iOS reads once
//  at launch. The in-app language switch writes `AppleLanguages`, but it cannot
//  retroactively flip the running process, so a user reading Hebrew on an
//  English device gets left-aligned dialogs until the app is relaunched. The
//  root view's `layoutDirection` environment does not reach them either,
//  because they are presented outside that hierarchy.
//
//  Drawing the dialog inside the view tree keeps it in the app's own
//  environment, so direction follows the in-app language with no relaunch.
//

import SwiftUI

/// One button in an `appDialog`.
struct AppDialogAction {
    /// Shown only when a caller passes no actions at all, so the dialog can
    /// still be dismissed. No call site relies on it today; it exists so an
    /// empty array can never trap the user in an undismissable dialog.
    static var dismissFallback: AppDialogAction {
        AppDialogAction(LocalizationSupport.localized("OK"), kind: .primary)
    }

    /// Drives the button's appearance, and nothing else — dismissal is handled
    /// by the dialog for every kind, so `handler` only carries side effects.
    enum Kind {
        /// Filled cyan button. The action the dialog is steering toward.
        case primary
        /// Outlined button for backing out.
        case cancel
        /// Filled danger button for irreversible actions.
        case destructive
    }

    let title: String
    let kind: Kind
    /// An image from the module's asset catalog drawn before the title, such
    /// as an app's icon on Share's choices.
    let icon: String?
    /// Names the button for UI tests when a dialog has more than one action of
    /// a kind, which would otherwise share `dialog_confirm_button`.
    let identifier: String?
    let handler: () -> Void
    /// Where the action was declared (`ProfileView.swift:212`), which names
    /// its taps in Analytics without depending on the language of `title`.
    let source: String

    init(
        _ title: String,
        kind: Kind = .primary,
        icon: String? = nil,
        identifier: String? = nil,
        handler: @escaping () -> Void = {},
        file: String = #fileID,
        line: Int = #line
    ) {
        self.title = title
        self.kind = kind
        self.icon = icon
        self.identifier = identifier
        self.handler = handler
        let fileName = file.split(separator: "/").last.map(String.init) ?? file
        self.source = "\(fileName):\(line)"
    }
}

/// A password field in an `appDialog`, drawn under the message, for a prompt
/// that must ask for one.
struct AppDialogSecureField {
    let placeholder: String
    let text: Binding<String>
}

struct AppDialogView: View {
    let title: String
    let message: String?
    let actions: [AppDialogAction]
    let onDismiss: () -> Void
    var secureField: AppDialogSecureField? = nil

    @Environment(\.colorScheme) var colorScheme

    var theme: AppTheme { AppTheme(colorScheme: colorScheme) }

    /// Read from the in-app language rather than `@Environment`. A dialog shown
    /// through `fullScreenCover` is a separate presentation context and does not
    /// inherit `layoutDirection` from the presenting view, so an inherited value
    /// would silently fall back to LTR and left-align Hebrew.
    var layoutDirection: LayoutDirection {
        LocalizationSupport.layoutDirection
    }

    var body: some View {
        dialog
            // Pushed down so nested text and controls flip too.
            .environment(\.layoutDirection, layoutDirection)
            .environment(\.locale, LocalizationSupport.currentLocale)
    }

    /// The brand's modal style: a dark card over the dimmed screen, its text
    /// centred, its choices the brand's buttons — as the "not enough minutes"
    /// prompt draws them.
    var dialog: some View {
        BrandModal {
            BrandModalText(title: title, message: message)

            if let secureField {
                BrandTextField(
                    title: "",
                    placeholder: secureField.placeholder,
                    text: secureField.text,
                    icon: "brand-lock",
                    isSecure: true,
                    textContentType: .password,
                    autocapitalization: .never
                )
                .accessibilityIdentifier("dialog_secure_input")
            }

            VStack(spacing: 10) {
                ForEach(0..<actions.count, id: \.self) { index in
                    actionButton(actions[index])
                }
            }
        }
    }

    func actionButton(_ action: AppDialogAction) -> some View {
        Button {
            trackTap("dialog_\(action.kind)", detail: action.source)
            // Dismiss first so a handler that presents something else is not
            // fighting this dialog for the screen.
            onDismiss()
            action.handler()
        } label: {
            actionLabel(action)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity)
                .frame(height: 52)
                .background(fill(for: action.kind))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay {
                    RoundedRectangle(cornerRadius: 8)
                        .stroke(action.kind == .cancel ? theme.brandActionBackground : Color.clear, lineWidth: 1)
                }
                .tappableFrame()
        }
        .buttonStyle(.plain)
        // A dialog draws as an overlay on the screen that raised it, so its
        // buttons share the accessibility tree with the rows behind them — and
        // a confirmation reuses the wording of the row that opened it, which
        // leaves a UI test two identical "Log Out" buttons to choose between.
        // The identifier says which one belongs to the dialog.
        .accessibilityIdentifier(
            action.identifier ?? (action.kind == .cancel ? "dialog_cancel_button" : "dialog_confirm_button")
        )
    }

    /// The title, after the action's icon when it has one.
    func actionLabel(_ action: AppDialogAction) -> some View {
        HStack(spacing: 10) {
            if let icon = action.icon {
                Image(icon, bundle: .module)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 30, height: 30)
                    .clipShape(RoundedRectangle(cornerRadius: 7))
            }
            Text(action.title)
                .font(.system(size: 18, weight: .bold))
                .foregroundStyle(action.kind == .cancel ? theme.brandActionBackground : theme.brandBackgroundTop)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
    }

    func fill(for kind: AppDialogAction.Kind) -> Color {
        switch kind {
        case .primary: return theme.brandActionBackground
        case .destructive: return theme.danger
        case .cancel: return Color.clear
        }
    }
}

extension View {
    /// Presents an in-app dialog that honours the app's own layout direction.
    /// Drop-in stand-in for `.alert(_:isPresented:actions:message:)`.
    ///
    /// - Parameter coversScreen: pass `true` when attaching to a small view. An
    ///   overlay is laid out inside the bounds of the view it modifies, so a
    ///   dialog attached to, say, a 44pt button would be crushed into it; a
    ///   full-screen presentation escapes those bounds. Leave `false` when
    ///   attaching at a screen root, where the overlay already fills the screen
    ///   and avoids stacking another presentation onto the view.
    /// - Parameter secureField: a password field to draw under the message.
    func appDialog(
        _ title: String,
        isPresented: Binding<Bool>,
        message: String? = nil,
        secureField: AppDialogSecureField? = nil,
        actions: [AppDialogAction],
        coversScreen: Bool = false
    ) -> some View {
        let dialog = AppDialogView(
            title: title,
            message: message,
            actions: actions.isEmpty ? [AppDialogAction.dismissFallback] : actions,
            onDismiss: { isPresented.wrappedValue = false },
            secureField: secureField
        )
#if os(Android)
        // Skip marks `presentationBackground` unavailable, so a cover here could
        // not be made transparent. Every Android call site attaches at a screen
        // root, where the overlay already spans the screen.
        return overlay {
            if isPresented.wrappedValue {
                dialog
            }
        }
#else
        return overlay {
            if isPresented.wrappedValue && !coversScreen {
                dialog
            }
        }
        .fullScreenCover(isPresented: Binding(
            get: { coversScreen && isPresented.wrappedValue },
            set: { if !$0 { isPresented.wrappedValue = false } }
        )) {
            dialog.presentationBackground(.clear)
        }
#endif
    }
}
