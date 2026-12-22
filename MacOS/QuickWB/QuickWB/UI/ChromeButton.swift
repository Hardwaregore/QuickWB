import SwiftUI

/// An icon button of the cards over the board: 28 points, a tooltip with the current shortcut, filled with the ink
/// when it is the active tool.
struct ChromeButton: View {
    /// How a button that is switched on looks.
    enum On { case ink, accent }

    let label: String
    let icon: Icon
    var command: CommandId?
    var keys: String?
    /// Instead of the label and its shortcut (why it cannot be used).
    var tip: String?
    var on: On?
    var size: CGFloat
    var side: CGFloat
    /// Looks unavailable but can be pressed: pressing it says why.
    var dimmed: Bool
    var danger: Bool
    let action: () -> Void

    init(
        _ label: String, icon: Icon, command: CommandId? = nil, keys: String? = nil, tip: String? = nil, on: On? = nil, size: CGFloat = 15,
        side: CGFloat = 28, dimmed: Bool = false, danger: Bool = false, action: @escaping () -> Void
    ) {
        self.label = label
        self.icon = icon
        self.command = command
        self.keys = keys
        self.tip = tip
        self.on = on
        self.size = size
        self.side = side
        self.dimmed = dimmed
        self.danger = danger
        self.action = action
    }

    var body: some View {
        Button(action: action) { IconView(icon, size: size, weight: .medium) }
            .buttonStyle(ChromeButtonStyle(on: on, width: side, dimmed: dimmed, danger: danger))
            .help(tip ?? KeyText.liveTip(label, command, keys: keys))
            .accessibilityLabel(label)
            .accessibilityHint(tip ?? "")
            .accessibilityAddTraits(on == nil ? [] : .isSelected)
    }
}

struct ChromeButtonStyle: ButtonStyle {
    var on: ChromeButton.On?
    var width: CGFloat? = 28
    var height: CGFloat = 28
    var dimmed = false
    var danger = false

    func makeBody(configuration: Configuration) -> some View { Look(style: self, configuration: configuration) }

    private struct Look: View {
        let style: ChromeButtonStyle
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @State private var hovered = false

        private var live: Bool { enabled && !style.dimmed }

        var body: some View {
            configuration.label
                .foregroundStyle(ink)
                .frame(width: style.width)
                .frame(height: style.height)
                .background(fill, in: .rect(cornerRadius: Theme.radiusSmall + 1))
                .contentShape(.rect)
                .opacity(live ? 1 : 0.4)
                .onHover { hovered = $0 }
        }

        private var ink: SwiftUI.Color {
            switch style.on {
            case .ink: Theme.surface
            case .accent: Theme.link
            case nil: style.danger && hovered && live ? Theme.dangerText : hovered && live ? Theme.ink : Theme.ink2
            }
        }

        private var fill: SwiftUI.Color {
            if style.on == .ink { return Theme.ink }
            if style.on == .accent { return Theme.ink.opacity(hovered ? 0.11 : 0.07) }
            guard live else { return .clear }
            if style.danger { return Theme.danger.opacity(configuration.isPressed ? 0.18 : hovered ? 0.1 : 0) }
            return Theme.ink.opacity(configuration.isPressed ? 0.14 : hovered ? 0.07 : 0)
        }
    }
}

/// The hairline between groups of buttons in a bar.
struct ChromeSeparator: View {
    var height: CGFloat = 18
    var margin: CGFloat = 4
    var body: some View { Rectangle().fill(Theme.ink.opacity(0.14)).frame(width: 1, height: height).padding(.horizontal, margin).accessibilityHidden(true) }
}
