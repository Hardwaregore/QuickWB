import SwiftUI

extension Kit {
    /// "Something is running": shared by the button that started it and by Return in a field of the same form
    /// (`.onSubmit { saving.run(save) }`). A second start meanwhile does nothing (whileBusy of kit.ts).
    @MainActor @Observable final class Work {
        private(set) var busy = false

        func run(_ body: @escaping @MainActor () async -> Void) {
            guard !busy else { return }
            busy = true
            // Runs at once up to its first wait: work that waits for nothing never shows as busy.
            Task.immediate {
                await body()
                busy = false
            }
        }
    }

    /// `quiet` has no fill until hovered (secondary actions); `quietDanger` is the same in the danger colour.
    enum ButtonKind: Sendable { case normal, primary, quiet, danger, quietDanger }

    /// A text button. One `primary` per card at most; `danger` only for the step that really destroys something.
    /// While its action waits, the button is busy: a spinner and `busyLabel`, and it cannot be pressed again.
    struct Button: View {
        let label: String
        var kind: ButtonKind
        var icon: Icon?
        var small: Bool
        var disabled: Bool
        var busyLabel: String?
        let action: @MainActor () async -> Void
        private let shared: Work?
        @State private var own = Work()

        init(
            _ label: String, kind: ButtonKind = .normal, icon: Icon? = nil, small: Bool = false, disabled: Bool = false, busyLabel: String? = nil,
            work: Work? = nil, action: @escaping @MainActor () async -> Void
        ) {
            self.label = label
            self.kind = kind
            self.icon = icon
            self.small = small
            self.disabled = disabled
            self.busyLabel = busyLabel
            shared = work
            self.action = action
        }

        private var work: Work { shared ?? own }

        var body: some View {
            SwiftUI.Button { work.run { await action() } } label: {
                HStack(spacing: small ? 5 : 6) {
                    if work.busy {
                        Spinner(size: small ? 10 : 12)
                    } else if let icon {
                        IconView(icon, size: small ? 11 : 12, weight: .medium)
                    }
                    Text(work.busy ? busyLabel ?? label : label)
                }
            }
            .buttonStyle(KitButtonStyle(kind: kind, small: small, busy: work.busy))
            .disabled(disabled || work.busy)
            .accessibilityValue(work.busy ? "Busy" : "")
        }
    }

    /// A button that is only an icon, with a tooltip that also says the shortcut.
    struct IconButton: View {
        let label: String
        let icon: Icon
        var command: CommandId?
        var keys: String?
        var size: CGFloat
        var active: Bool
        let action: () -> Void

        init(_ label: String, icon: Icon, command: CommandId? = nil, keys: String? = nil, size: CGFloat = 14, active: Bool = false, action: @escaping () -> Void) {
            self.label = label
            self.icon = icon
            self.command = command
            self.keys = keys
            self.size = size
            self.active = active
            self.action = action
        }

        var body: some View {
            SwiftUI.Button(action: action) { IconView(icon, size: size, weight: .medium) }
                .buttonStyle(KitIconButtonStyle(active: active, side: max(24, size * 2)))
                .help(KeyText.tip(label, command, keys: keys))
                .accessibilityLabel(label)
        }
    }

    /// A button that reads as a link inside a page or dialog ("Create an account").
    struct LinkButton: View {
        let label: String
        let action: () -> Void
        init(_ label: String, action: @escaping () -> Void) { self.label = label; self.action = action }
        var body: some View {
            SwiftUI.Button(label, action: action).buttonStyle(.plain).foregroundStyle(Theme.link).pointerStyle(.link)
        }
    }

    /// A small spinner in the colour of the text around it.
    struct Spinner: View {
        var size: CGFloat = 12
        @Environment(\.accessibilityReduceMotion) private var still
        @State private var turning = false

        var body: some View {
            Circle()
                .trim(from: 0, to: 0.72)
                .stroke(.foreground, style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
                .padding(0.8)
                .frame(width: size, height: size)
                .rotationEffect(.degrees(turning ? 360 : 0))
                .animation(.linear(duration: still ? 2.4 : 0.8).repeatForever(autoreverses: false), value: turning)
                .onAppear { turning = true }
                .accessibilityHidden(true)
        }
    }

    // MARK: switches and choices

    /// An on / off setting that applies at once. The whole row can be pressed. `reason` replaces the hint while the
    /// switch is disabled ("Turned off by your organization.").
    struct SwitchRow: View {
        let label: String
        var hint: (any KitText)?
        var disabled: Bool
        var reason: String?
        @Binding var checked: Bool

        /// `onChange` runs after the user flipped it. Without a binding of your own, use `.init(label, checked:onChange:)`.
        init(_ label: String, hint: (any KitText)? = nil, checked: Binding<Bool>, disabled: Bool = false, reason: String? = nil) {
            self.label = label
            self.hint = hint
            self.disabled = disabled
            self.reason = reason
            _checked = checked
        }

        init(_ label: String, hint: (any KitText)? = nil, checked: Bool, disabled: Bool = false, reason: String? = nil, onChange: @escaping (Bool) -> Void) {
            self.init(label, hint: hint, checked: Binding(get: { checked }, set: onChange), disabled: disabled, reason: reason)
        }

        @Environment(\.kitFlush) private var flush
        private var shownHint: (any KitText)? { disabled ? reason ?? hint : hint }

        var body: some View {
            HStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).foregroundStyle(disabled ? Theme.ink2 : Theme.ink)
                    if let shownHint { shownHint.kitText.font(.kitSmall).foregroundStyle(Theme.ink2).lineSpacing(1) }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, flush ? 10 : 0)
                .padding(.leading, flush ? Theme.pad : 0)
                .padding(.trailing, 16)
                .contentShape(.rect)
                // Only the text: the switch has its own click, and one on both would flip it twice.
                .onTapGesture { if !disabled { withAnimation { checked.toggle() } } }
                .accessibilityHidden(true)
                SwitchButton(label, checked: $checked, disabled: disabled)
                    .accessibilityHint(shownHint?.kitText ?? Text(""))
                    .padding(.trailing, flush ? Theme.pad : 0)
            }
        }
    }

    /// A switch alone, for the end of a Row that already says what it is about.
    struct SwitchButton: View {
        let label: String
        @Binding var checked: Bool
        var disabled: Bool

        init(_ label: String, checked: Binding<Bool>, disabled: Bool = false) {
            self.label = label
            _checked = checked
            self.disabled = disabled
        }

        init(_ label: String, checked: Bool, disabled: Bool = false, onChange: @escaping (Bool) -> Void) {
            self.init(label, checked: Binding(get: { checked }, set: onChange), disabled: disabled)
        }

        var body: some View {
            Toggle(label, isOn: $checked).toggleStyle(Knob()).disabled(disabled)
        }
    }

    /// The look of every switch: a track and its knob. The system's own switch shows a coloured track without a knob on
    /// some Macs once it is tinted, and then on and off are hard to tell apart.
    private struct Knob: ToggleStyle {
        @Environment(\.controlSize) private var size
        @Environment(\.isEnabled) private var enabled
        @Environment(\.accessibilityReduceMotion) private var still

        func makeBody(configuration: Configuration) -> some View {
            let height: CGFloat = size == .mini ? 15 : 19
            let on = configuration.isOn
            SwiftUI.Button {
                configuration.isOn.toggle()
            } label: {
                Capsule()
                    .fill(on ? Theme.accent : Theme.fieldLine)
                    .overlay(alignment: on ? .trailing : .leading) {
                        Circle().fill(.white).shadow(color: .black.opacity(0.25), radius: 1, y: 0.5).padding(2)
                    }
                    .frame(width: (height * 1.75).rounded(), height: height)
                    .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .opacity(enabled ? 1 : 0.45)
            .animation(still ? nil : .snappy(duration: 0.18), value: on)
            .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
    }

    struct Option<T: Hashable>: Identifiable {
        let value: T
        let label: String
        var icon: Icon?
        var id: T { value }
        init(_ value: T, _ label: String, icon: Icon? = nil) { self.value = value; self.label = label; self.icon = icon }
    }

    /// One choice out of two to four short ones, all visible (a role: viewer / editor). More than that: Select.
    struct Segmented<T: Hashable>: View {
        let label: String
        let options: [Option<T>]
        @Binding var value: T
        @Environment(\.kitField) private var field

        init(_ label: String, options: [Option<T>], value: Binding<T>) {
            self.label = label
            self.options = options
            _value = value
        }

        var body: some View {
            // A narrow window has no room for all of them side by side.
            ViewThatFits(in: .horizontal) {
                segments
                Select(options, value: $value, label: label).fixedSize()
            }
        }

        private var segments: some View {
            Picker(label, selection: $value) {
                ForEach(options) { option in
                    if let icon = option.icon, let symbol = icon.symbol { Label(option.label, systemImage: symbol).tag(option.value) }
                    else { Text(option.label).tag(option.value) }
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.large)
            .buttonBorderShape(.roundedRectangle(radius: Theme.radiusSmall))
            .fixedSize()
            .accessibilityHint(field?.hint ?? Text(""))
        }
    }

    /// Views of one section side by side (Members / Keys / Settings). A panel is built when first shown and kept.
    struct Tabs: View {
        let label: String
        let tabs: [Tab]
        @Binding var selected: String
        @State private var built: Set<String> = []

        init(_ label: String, selected: Binding<String>, tabs: [Tab]) {
            self.label = label
            _selected = selected
            self.tabs = tabs
        }

        private var current: String { tabs.contains { $0.id == selected } ? selected : tabs.first?.id ?? "" }

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Segmented(label, options: tabs.map { Option($0.id, $0.label) }, value: Binding(get: { current }, set: { selected = $0 }))
                ZStack(alignment: .top) {
                    ForEach(tabs.filter { $0.id == current || built.contains($0.id) }) { tab in
                        let shown = tab.id == current
                        tab.content()
                            .frame(maxWidth: .infinity, alignment: .topLeading)
                            .frame(height: shown ? nil : 0, alignment: .top)
                            .clipped()
                            .opacity(shown ? 1 : 0)
                            .disabled(!shown)
                            .accessibilityHidden(!shown)
                    }
                }
            }
            .onChange(of: current, initial: true) { built.insert(current) }
        }
    }

    struct Tab: Identifiable {
        let id: String
        let label: String
        let content: () -> AnyView
        init<V: View>(_ id: String, _ label: String, @ViewBuilder content: @escaping () -> V) {
            self.id = id
            self.label = label
            self.content = { AnyView(VStack(alignment: .leading, spacing: 16) { content() }) }
        }
    }
}

// MARK: styles

struct KitButtonStyle: ButtonStyle {
    var kind = Kit.ButtonKind.normal
    var small = false
    var busy = false

    func makeBody(configuration: Configuration) -> some View { Look(style: self, configuration: configuration) }

    private struct Look: View {
        let style: KitButtonStyle
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @Environment(\.colorScheme) private var scheme
        @State private var hovered = false

        private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: style.small ? 6 : Theme.radiusSmall, style: .continuous) }
        private var active: Bool { enabled && (hovered || configuration.isPressed) }

        var body: some View {
            configuration.label
                .font(.system(size: style.small ? 12 : 13, weight: .medium))
                .lineLimit(1)
                .foregroundStyle(ink)
                .padding(.horizontal, style.small ? 9 : 12)
                .frame(height: style.small ? 22 : Kit.control)
                .background { background }
                .contentShape(shape)
                .opacity(enabled || style.busy ? 1 : 0.45)
                .onHover { hovered = $0 }
                .animation(.easeOut(duration: 0.12), value: hovered)
        }

        private var ink: SwiftUI.Color {
            switch style.kind {
            case .normal: Theme.ink
            case .primary: Theme.accentInk
            case .danger: Theme.dangerInk
            case .quiet: active ? Theme.ink : Theme.ink2
            case .quietDanger: Theme.dangerText
            }
        }

        @ViewBuilder private var background: some View {
            let pressed = configuration.isPressed
            switch style.kind {
            case .normal:
                shape.fill(pressed ? Theme.surface3 : hovered && enabled ? Theme.surface2 : scheme == .dark ? Theme.surface2 : Theme.surface)
                    .shadow(color: .black.opacity(scheme == .dark ? 0.25 : 0.07), radius: 0.5, y: 0.5)
                shape.strokeBorder(Theme.fieldLine)
            case .primary, .danger:
                let fill = style.kind == .primary ? Theme.accent : Theme.danger
                shape.fill(fill).shadow(color: .black.opacity(0.12), radius: 0.5, y: 0.5)
                shape.fill(pressed ? SwiftUI.Color.black.opacity(0.14) : hovered && enabled ? SwiftUI.Color.white.opacity(scheme == .dark ? 0.12 : 0.1) : .clear)
            case .quiet:
                shape.fill(pressed ? Theme.surface3 : active ? Theme.surface2 : .clear)
            case .quietDanger:
                shape.fill(Theme.danger.opacity(pressed ? 0.18 : active ? 0.1 : 0))
            }
        }
    }
}

struct KitIconButtonStyle: ButtonStyle {
    var active = false
    var side: CGFloat = 28

    func makeBody(configuration: Configuration) -> some View { Look(style: self, configuration: configuration) }

    private struct Look: View {
        let style: KitIconButtonStyle
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @State private var hovered = false

        var body: some View {
            configuration.label
                .foregroundStyle(style.active ? Theme.surface : hovered && enabled ? Theme.ink : Theme.ink2)
                .frame(width: style.side, height: style.side)
                .background(fill, in: .rect(cornerRadius: Theme.radiusSmall))
                .contentShape(.rect)
                .opacity(enabled ? 1 : 0.4)
                .onHover { hovered = $0 }
        }

        private var fill: SwiftUI.Color {
            if style.active { return Theme.ink }
            return enabled ? Theme.ink.opacity(configuration.isPressed ? 0.14 : hovered ? 0.07 : 0) : .clear
        }
    }
}

extension ButtonStyle where Self == KitButtonStyle {
    static func kit(_ kind: Kit.ButtonKind = .normal, small: Bool = false) -> KitButtonStyle { KitButtonStyle(kind: kind, small: small) }
    static func kitQuiet(small: Bool = false) -> KitButtonStyle { KitButtonStyle(kind: .quiet, small: small) }
}
