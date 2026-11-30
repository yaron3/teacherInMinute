//
//  MathKeyboardView.swift
//  teacher-minute
//
//  Custom math keyboard. Each button emits either a LaTeX token to insert
//  or a control action (delete / clear).
//

import SwiftUI

enum MathKeyboardAction {
    case insert(String)
    case delete
    case clear
    case moveLeft
    case moveRight
    // Take the atom just typed before the cursor as the numerator, then drop
    // the cursor into the empty denominator slot. Lets the user type
    // `3` → tap a⁄b → `2` to build a real stacked 3/2 fraction.
    case fraction
}

struct MathKey: Identifiable {
    let label: String
    let action: MathKeyboardAction
    let style: KeyStyle

    // Stable id so Skip / Compose doesn't rebuild the rows on every render.
    // Labels are unique across the entire keyboard.
    var id: String { label }

    enum KeyStyle {
        case standard
        case operatorKey
        case command
        case destructive
    }
}

struct MathKeyboardView: View {
    let onAction: (MathKeyboardAction) -> Void
    /// False for a copy that is only measured, never touched: its keys are
    /// drawn as plain labels, with nothing in them to take a tap from the
    /// controls the copy lies over. `allowsHitTesting(false)` is not enough
    /// for that on Android, where SkipUI still catches the touch.
    var isInteractive = true
    /// The card is at least this tall, its keys at the top: the lesson chat
    /// makes it as tall as the system keyboard it stands in for.
    var minHeight: CGFloat = 0
    @Environment(\.colorScheme) var colorScheme

    var theme: AppTheme { AppTheme(colorScheme: colorScheme) }

    var rows: [[MathKey]] {
        [
            [
                MathKey(label: "7", action: .insert("7"), style: .standard),
                MathKey(label: "8", action: .insert("8"), style: .standard),
                MathKey(label: "9", action: .insert("9"), style: .standard),
                MathKey(label: "÷", action: .insert("\\div "), style: .operatorKey),
                MathKey(label: "×", action: .insert("\\times "), style: .operatorKey),
            ],
            [
                MathKey(label: "4", action: .insert("4"), style: .standard),
                MathKey(label: "5", action: .insert("5"), style: .standard),
                MathKey(label: "6", action: .insert("6"), style: .standard),
                MathKey(label: "+", action: .insert("+"), style: .operatorKey),
                MathKey(label: "−", action: .insert("-"), style: .operatorKey),
            ],
            [
                MathKey(label: "1", action: .insert("1"), style: .standard),
                MathKey(label: "2", action: .insert("2"), style: .standard),
                MathKey(label: "3", action: .insert("3"), style: .standard),
                MathKey(label: "(", action: .insert("("), style: .operatorKey),
                MathKey(label: ")", action: .insert(")"), style: .operatorKey),
            ],
            [
                MathKey(label: "0", action: .insert("0"), style: .standard),
                MathKey(label: ".", action: .insert("."), style: .standard),
                MathKey(label: "x", action: .insert("x"), style: .standard),
                MathKey(label: "y", action: .insert("y"), style: .standard),
                MathKey(label: "=", action: .insert("="), style: .operatorKey),
            ],
            [
                MathKey(label: "x²", action: .insert("^{2}"), style: .command),
                MathKey(label: "xʸ", action: .insert("^{}"), style: .command),
                MathKey(label: "a⁄b", action: .fraction, style: .command),
                MathKey(label: "√", action: .insert("\\sqrt{}"), style: .command),
                MathKey(label: "∫", action: .insert("\\int "), style: .command),
            ],
            [
                MathKey(label: "π", action: .insert("\\pi "), style: .command),
                MathKey(label: "◀", action: .moveLeft, style: .operatorKey),
                MathKey(label: "▶", action: .moveRight, style: .operatorKey),
                MathKey(label: "Clear", action: .clear, style: .destructive),
                MathKey(label: "⌫", action: .delete, style: .destructive),
            ],
        ]
    }

    var body: some View {
        VStack(spacing: 6) {
            ForEach(0..<rows.count, id: \.self) { rowIndex in
                HStack(spacing: 6) {
                    ForEach(rows[rowIndex]) { key in
                        keyButton(key)
                    }
                }
            }
        }
        .padding(8)
        .frame(minHeight: minHeight, alignment: .top)
        .background(theme.cardBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    func keyButton(_ key: MathKey) -> some View {
        if isInteractive {
            Button {
                trackTap("math_key", detail: key.label)
                onAction(key.action)
            } label: {
                keyLabel(key)
            }
            .buttonStyle(.plain)
        } else {
            keyLabel(key)
        }
    }

    func keyLabel(_ key: MathKey) -> some View {
        Text(key.label)
            .font(font(for: key.style))
            .foregroundStyle(foreground(for: key.style))
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background(background(for: key.style))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    func font(for style: MathKey.KeyStyle) -> Font {
        switch style {
        case .standard:    return .system(size: 18, weight: .semibold)
        case .operatorKey: return .system(size: 18, weight: .bold)
        case .command:     return .system(size: 15, weight: .semibold)
        case .destructive: return .system(size: 14, weight: .bold)
        }
    }

    func background(for style: MathKey.KeyStyle) -> Color {
        switch style {
        case .standard:    return theme.cardBackground
        case .operatorKey: return theme.accentBackground
        case .command:     return theme.accentBackground
        case .destructive: return theme.dangerBackground
        }
    }

    func foreground(for style: MathKey.KeyStyle) -> Color {
        switch style {
        case .standard:    return theme.primaryText
        case .operatorKey: return theme.accent
        case .command:     return theme.accent
        case .destructive: return theme.danger
        }
    }
}
