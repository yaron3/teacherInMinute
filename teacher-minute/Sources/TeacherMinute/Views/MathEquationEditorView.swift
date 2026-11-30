//
//  MathEquationEditorView.swift
//  teacher-minute
//
//  Chat-style math composer: a compact capsule that mirrors the regular
//  chat input, plus a math keyboard sitting above it. The only difference
//  from the regular input is the keyboard.
//
//  Used by the chat session, where the equation is sent as a message, and by
//  the ask-a-teacher sheet, where it is appended to the question being typed.
//

import SwiftUI

struct MathEquationEditorView: View {
    /// Callers whose editor can be rebuilt under the user — the lesson chat,
    /// where it is a row of a lazy list — pass a model they own, so the
    /// formula outlives the rebuild.
    @State var model = MathEquationViewModel()
    // Skip's @Observable bridge doesn't recompose when class properties
    // mutate on Android. Bumping this counter from every mutation forces
    // SwiftUI to re-evaluate body and pick up the new model state.
    @State var modelTick: Int = 0
    /// Icon on the commit button. The chat composer sends the equation as a
    /// message; the ask-a-teacher sheet appends it to the question being
    /// written, so the same editor needs to promise two different things.
    var actionSystemImage: String = "paperplane.fill"
    /// Corner radius for the formula field. `nil` keeps the capsule the chat
    /// composer wants; a radius lets a caller match a neighbouring text field,
    /// which is what the ask-a-teacher sheet does so the formula field reads as
    /// the bottom of the question field rather than a second kind of input.
    var fieldCornerRadius: CGFloat? = nil
    /// False when the caller draws the keys itself, apart from the field —
    /// the lesson chat pins them to the bottom of the screen, where the system
    /// keyboard sits, and keeps its formula field in the composer's place. It
    /// applies the keys to `model` and bumps `externalTick` so the field
    /// redraws.
    var showsKeys: Bool = true
    var externalTick: Int = 0
    var onDraftChange: (String) -> Void = { _ in }
    /// Called with the finished LaTeX. The editor clears itself first, so the
    /// handler is free to rebuild the view that owns it.
    let onSend: (String) -> Void
    @Environment(\.colorScheme) var colorScheme

    var theme: AppTheme { AppTheme(colorScheme: colorScheme) }

    var inputCapsuleHeight: CGFloat {
#if os(Android)
        52
#else
        42
#endif
    }

    var body: some View {
        // Reading modelTick is what actually subscribes this body to
        // recomposition — Skip's @Observable bridge on Android does not
        // recompose on class property mutations, so we drive it with an Int.
        _ = modelTick
        _ = externalTick
        let latex = model.currentLatex
        let cursor = model.cursorIndex
        let preview = model.latexWithCursorMarker()
        let exported = model.exportLatex()
        let canSend = !exported.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        logger.info("[MathEditor] body eval tick=\(modelTick) latex='\(latex)' cursor=\(cursor) preview='\(preview)'")

        return VStack(spacing: 8) {

            HStack(spacing: 10) {
                formulaField(preview: preview)

                Button {
                    trackTap("math_editor_send")
                    sendCurrent(exported: exported)
                    modelTick &+= 1
                } label: {
                    PlatformIcon(systemName: actionSystemImage, size: 15, weight: .bold, color: theme.onDarkFill)
                        .frame(width: 42, height: 42)
                        .background(
                            LinearGradient(
                                colors: canSend ? [theme.accent, theme.accentStrong] : [theme.controlDisabled, theme.controlDisabled],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityIdentifier("math_editor_send")
            }
            if showsKeys {
                MathKeyboardView(onAction: handleKeyboardAction)
            }
        }
        .padding(.top, 10)
        .environment(\.layoutDirection, .leftToRight)
    }

    @ViewBuilder func formulaField(preview: String) -> some View {
        let field = MathFormulaView(latex: preview, displayMode: false)
            .frame(maxWidth: .infinity)
            .frame(height: inputCapsuleHeight)
            .padding(.horizontal, 6)
            .background(theme.fieldBackground)

        if let fieldCornerRadius {
            field.clipShape(RoundedRectangle(cornerRadius: fieldCornerRadius, style: .continuous))
        } else {
            field.clipShape(Capsule())
        }
    }

    func sendCurrent(exported: String) {
        let trimmed = exported.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        // Clear before handing off. `onSend` appends to the parent's message
        // list, which rebuilds this view — in the chat session it sits inside a
        // `safeAreaInset`, so the rebuild can hand us a fresh `model` and a
        // clear afterwards lands on the discarded one. The equation then stays
        // in the field, which reads as "the send button did nothing".
        model.clear()
        onDraftChange("")
        onSend(trimmed)
    }

    func handleKeyboardAction(_ action: MathKeyboardAction) {
        logger.info("[MathEditor] handleKeyboardAction received action, before latex='\(model.currentLatex)' cursor=\(model.cursorIndex)")
        model.apply(action)
        onDraftChange(model.exportLatex())
        modelTick &+= 1
        logger.info("[MathEditor] after action tick=\(modelTick) latex='\(model.currentLatex)' cursor=\(model.cursorIndex)")
    }
}

#if os(iOS)
#Preview {
    MathEquationEditorView(onSend: { _ in })
}
#endif
