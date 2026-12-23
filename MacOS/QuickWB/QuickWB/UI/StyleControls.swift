import AppKit
import SwiftUI

/// A stop of the Tab key in the style panel: a row of choices is one stop, a button is one.
enum StyleControl: Hashable, Sendable {
    case stroke, strokeCustom, fill, fillCustom, width, dash, radius, arrowStart, arrowEnd, fontSize, fontFamily, textAlign, equation, opacity
    case action(StyleAction)
}

/// The buttons of "Layers & actions", in order.
enum StyleAction: String, Hashable, Sendable, CaseIterable {
    case back, backward, forward, front, duplicate, group, ungroup, handwriting, lock, delete

    var icon: Icon {
        switch self {
        case .back: .back
        case .backward: .backward
        case .forward: .forward
        case .front: .front
        case .duplicate: .duplicate
        case .group: .group
        case .ungroup: .ungroup
        case .handwriting: .handwriting
        case .lock: .lock
        case .delete: .trash
        }
    }

    var label: String {
        switch self {
        case .back: "Send to back"
        case .backward: "Send backward"
        case .forward: "Bring forward"
        case .front: "Bring to front"
        case .duplicate: "Duplicate"
        case .group: "Group"
        case .ungroup: "Ungroup"
        case .handwriting: Handwriting.handwritingLabel
        case .lock: "Lock (right-click to unlock)"
        case .delete: "Delete"
        }
    }

    /// Set for the one that has no default binding.
    var command: CommandId? { self == .handwriting ? .handwritingToLatex : nil }

    /// The default binding; tooltips show what it is now.
    var keys: String? {
        switch self {
        case .back: "Shift+["
        case .backward: "["
        case .forward: "]"
        case .front: "Shift+]"
        case .duplicate: "Mod+D"
        case .group: "Mod+G"
        case .ungroup: "Mod+Shift+G"
        case .handwriting: nil
        case .lock: "Mod+Shift+L"
        case .delete: "Delete"
        }
    }

    static func shown(_ content: StyleContent) -> [StyleAction] {
        allCases.filter {
            switch $0 {
            case .group: content.offersGroup
            case .ungroup: content.offersUngroup
            case .handwriting: content.turnsHandwriting
            case .lock: !content.turnsHandwriting
            default: true
            }
        }
    }

    @MainActor func run(_ actions: Actions) {
        switch self {
        case .back: actions.reorder(.back)
        case .backward: actions.reorder(.backward)
        case .forward: actions.reorder(.forward)
        case .front: actions.reorder(.front)
        case .duplicate: actions.duplicateSelection()
        case .group: actions.groupSelection()
        case .ungroup: actions.ungroupSelection()
        case .handwriting: actions.handwritingToLatex()
        case .lock: actions.lockSelection()
        case .delete: actions.deleteSelection()
        }
    }
}

/// A title over a control, with something at its right end.
struct StyleSection<Content: View, Extra: View>: View {
    let label: String
    /// The selected elements differ in this.
    var mixed = false
    @ViewBuilder let content: Content
    @ViewBuilder let extra: Extra

    init(_ label: String, mixed: Bool = false, @ViewBuilder content: () -> Content, @ViewBuilder extra: () -> Extra = { EmptyView() }) {
        self.label = label
        self.mixed = mixed
        self.content = content()
        self.extra = extra()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text(label).foregroundStyle(Theme.ink2)
                if mixed { Text("Mixed").foregroundStyle(Theme.ink3).help("The selected elements have different values") }
                Spacer(minLength: 0)
                extra
            }
            .font(.system(size: 11))
            .frame(height: 14)
            content
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(mixed ? "\(label), mixed" : label)
    }
}

/// One option of a segmented row or a swatch grid.
struct StyleChoice<T: Hashable>: Identifiable {
    let value: T
    let label: String
    var id: T { value }
}

/// Choices side by side; the one in use is raised. Arrow keys pick the next one (Full Keyboard Access).
struct StyleSegments<T: Hashable, Sample: View>: View {
    let label: String
    let choices: [StyleChoice<T>]
    /// nil: none of them (another value, or a mixed selection).
    let value: T?
    let pick: (T) -> Void
    @ViewBuilder let sample: (T) -> Sample
    @FocusState private var focus: T?

    var body: some View {
        HStack(spacing: 2) {
            ForEach(choices) { choice in
                let on = choice.value == value
                Button { pick(choice.value) } label: { sample(choice.value) }
                    .buttonStyle(StyleSegmentStyle(on: on))
                    .focused($focus, equals: choice.value)
                    .help(choice.label)
                    .accessibilityLabel(choice.label)
                    .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Theme.surface2, in: .rect(cornerRadius: Theme.radiusSmall + 1))
        .onMoveCommand { direction in
            guard let focus, let next = StyleSteps.next(choices.map(\.value), from: focus, direction == .left || direction == .up ? -1 : 1) else { return }
            self.focus = next
            pick(next)
        }
        .onHomeAndEnd { end in
            guard focus != nil, let next = StyleSteps.next(choices.map(\.value), from: focus, end ? StyleSteps.toTheEnd : -StyleSteps.toTheEnd) else { return }
            focus = next
            pick(next)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }
}

enum StyleSteps {
    /// More steps than there are of anything: to the first (minus) or the last one.
    static let toTheEnd = 1000

    /// The neighbour of `value`, round and round; the first one when `value` is none of them.
    static func next<T: Equatable>(_ all: [T], from value: T?, _ step: Int) -> T? {
        guard !all.isEmpty else { return nil }
        if abs(step) == toTheEnd { return step < 0 ? all.first : all.last }
        guard let value, let at = all.firstIndex(of: value) else { return step > 0 ? all.first : all.last }
        return all[(at + step + all.count) % all.count]
    }
}

extension View {
    /// Home and End while one of the controls in here has the keys ("Keyboard navigation" of the system settings).
    func onHomeAndEnd(_ go: @escaping (_ end: Bool) -> Void) -> some View {
        onKeyPress(keys: [.home, .end], phases: .down) { press in
            go(press.key == .end)
            return .handled
        }
    }
}

private struct StyleSegmentStyle: ButtonStyle {
    let on: Bool

    func makeBody(configuration: Configuration) -> some View { Look(on: on, configuration: configuration) }

    private struct Look: View {
        let on: Bool
        let configuration: Configuration
        @Environment(\.colorScheme) private var scheme
        @Environment(\.colorSchemeContrast) private var contrast
        @State private var hovered = false

        var body: some View {
            configuration.label
                .foregroundStyle(on || hovered ? Theme.ink : Theme.ink2)
                .frame(maxWidth: .infinity)
                .frame(height: 26)
                .background {
                    if on {
                        let shape = RoundedRectangle(cornerRadius: 6)
                        shape.fill(scheme == .dark ? Theme.surface3 : Theme.surface)
                            .shadow(color: .black.opacity(scheme == .dark ? 0 : 0.1), radius: 1, y: 1)
                        shape.strokeBorder(contrast == .increased ? Theme.ink : scheme == .dark ? .clear : Theme.border)
                    } else if configuration.isPressed {
                        RoundedRectangle(cornerRadius: 6).fill(Theme.surface3)
                    }
                }
                .contentShape(.rect)
                .onHover { hovered = $0 }
        }
    }
}

/// The preset colours, eight to a row.
struct StyleSwatches: View {
    let label: String
    let colors: [Color]
    /// nil: mixed.
    let value: Color?
    let theme: ThemeName
    let name: (Color) -> String
    let pick: (Color) -> Void
    @FocusState private var focus: Color?

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.fixed(22), spacing: 5), count: 8), alignment: .leading, spacing: 8) {
            ForEach(colors, id: \.self) { color in
                let on = value?.lowercased() == color.lowercased()
                Button { pick(color) } label: { Swatch(color: color, on: on, theme: theme) }
                    .buttonStyle(.plain)
                    .focused($focus, equals: color)
                    .help(name(color))
                    .accessibilityLabel(name(color))
                    .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .onMoveCommand { direction in
            let step = direction == .left ? -1 : direction == .right ? 1 : direction == .up ? -1 : 1
            guard let focus, let next = StyleSteps.next(colors, from: focus, step) else { return }
            self.focus = next
            pick(next)
        }
        .onHomeAndEnd { end in
            guard focus != nil, let next = StyleSteps.next(colors, from: focus, end ? StyleSteps.toTheEnd : -StyleSteps.toTheEnd) else { return }
            focus = next
            pick(next)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(label) colour")
    }
}

struct Swatch: View {
    let color: Color
    let on: Bool
    let theme: ThemeName
    @State private var hovered = false
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
        ZStack {
            if let shown = Theme.boardColor(color, theme) {
                Circle().fill(shown)
                Circle().strokeBorder(theme == .dark ? SwiftUI.Color.white.opacity(0.12) : SwiftUI.Color.black.opacity(0.1))
            } else {
                // No fill: a crossed-out circle.
                Circle().fill(Theme.surface)
                Circle().strokeBorder(Theme.fieldLine)
                Capsule().fill(Theme.danger).frame(width: 1.5, height: 17).rotationEffect(.degrees(45))
            }
        }
        .frame(width: 22, height: 22)
        .overlay { if on { SelectionRing() } }
        .scaleEffect(hovered && !still ? 1.08 : 1)
        .contentShape(.circle)
        .onHover { hovered = $0 }
    }
}

/// The ring around the colour in use.
private struct SelectionRing: View {
    var body: some View {
        Circle().strokeBorder(Theme.ink, lineWidth: 1.5).padding(-3.5).allowsHitTesting(false)
    }
}

/// Opens the colour panel: a ring of all colours, or the custom colour in use.
struct CustomColorChip: View {
    let label: String
    /// The current colour when it is none of the presets.
    let color: Color?
    let theme: ThemeName
    let action: () -> Void

    private static let wheel = [0xf03e3e, 0xf59f00, 0xfcc419, 0x37b24d, 0x1c7ed6, 0x7048e8, 0xd6336c, 0xf03e3e].map {
        SwiftUI.Color(nsColor: Theme.RGBA.hex($0).nsColor)
    }

    var body: some View {
        Button(action: action) {
            Group {
                if let shown = color.flatMap({ Theme.boardColor($0, theme) }) {
                    Circle().fill(shown).overlay { Circle().strokeBorder(Theme.ink, lineWidth: 1.5).padding(-3).allowsHitTesting(false) }.padding(2)
                } else {
                    Circle().strokeBorder(AngularGradient(colors: Self.wheel, center: .center), lineWidth: 4.5)
                }
            }
            .frame(width: 18, height: 18)
            .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .help("Custom colour")
        .accessibilityLabel("Custom \(label.lowercased()) colour")
        .accessibilityValue(color ?? "")
    }
}

/// A slider that says when a drag begins and ends, so that the whole drag is one undo step. Values are whole steps.
struct StyleSlider: NSViewRepresentable {
    let label: String
    let value: Int
    let range: ClosedRange<Int>
    let step: Int
    /// What VoiceOver reads: "8% of the shorter side".
    let spoken: String
    let onBegin: () -> Void
    let onChange: (Int) -> Void
    let onEnd: () -> Void

    func makeNSView(context: Context) -> DragSlider {
        let slider = DragSlider()
        slider.controlSize = .small
        slider.isContinuous = true
        slider.target = slider
        slider.action = #selector(DragSlider.moved)
        slider.setContentHuggingPriority(.defaultLow, for: .horizontal)
        return slider
    }

    func updateNSView(_ slider: DragSlider, context: Context) {
        slider.spec = self
        slider.minValue = Double(range.lowerBound)
        slider.maxValue = Double(range.upperBound)
        slider.trackFillColor = Theme.nsColor(\.ink2)
        slider.altIncrementValue = Double(step)
        // While it is dragged the knob is where the pointer is.
        if !slider.dragging, slider.integerValue != value { slider.integerValue = value }
        slider.setAccessibilityLabel(label)
        slider.setAccessibilityValueDescription(spoken)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: DragSlider, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 120, height: nsView.fittingSize.height)
    }

    final class DragSlider: NSSlider {
        var spec: StyleSlider?
        private(set) var dragging = false
        private var release: Any?
        /// The mouse button is down right now (tests have none).
        var pressed: () -> Bool = { NSEvent.pressedMouseButtons & 1 != 0 }

        /// AppKit may follow the mouse in here until it is released, or return at once and go on by itself.
        override func mouseDown(with event: NSEvent) {
            end()
            dragging = true
            spec?.onBegin()
            super.mouseDown(with: event)
            if !pressed() { return end() }
            release = NSEvent.addLocalMonitorForEvents(matching: .leftMouseUp) { [weak self] event in
                // After the slider had the event itself.
                DispatchQueue.main.async { self?.end() }
                return event
            }
        }

        private func end() {
            if let release { NSEvent.removeMonitor(release) }
            release = nil
            guard dragging else { return }
            dragging = false
            spec?.onEnd()
        }

        /// The panel changed under the mouse, such as another person deleting the selection.
        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if newWindow == nil { end() }
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        @objc func moved() {
            guard let spec else { return }
            let steps = (doubleValue / Double(spec.step)).rounded() * Double(spec.step)
            spec.onChange(max(spec.range.lowerBound, min(spec.range.upperBound, Int(steps))))
        }

        /// Arrow keys move it by whole steps (the system's own step is a tenth of the range).
        override func keyDown(with event: NSEvent) {
            guard let spec, let direction = [123: -1, 125: -1, 124: 1, 126: 1][event.keyCode] else { return super.keyDown(with: event) }
            nudge(direction * spec.step)
        }

        private func nudge(_ by: Int) {
            integerValue += by
            moved()
        }
        override func accessibilityPerformIncrement() -> Bool { nudge(spec?.step ?? 1); return true }
        override func accessibilityPerformDecrement() -> Bool { nudge(-(spec?.step ?? 1)); return true }
    }
}
