import SwiftUI

/// Tools that share one button of the toolbar.
enum ToolGroup: String, CaseIterable, Sendable {
    case pens = "Pens", shapes = "Shapes", lines = "Lines"

    var tools: [ToolId] {
        switch self {
        case .pens: [.pen, .pencil]
        case .shapes: [.rect, .ellipse, .diamond]
        case .lines: [.arrow, .line]
        }
    }
    var label: String { rawValue }
}

extension ChromeModel {
    /// The tool a group shows and picks: the last one used.
    func last(_ group: ToolGroup) -> ToolId {
        switch group {
        case .pens: lastPen
        case .shapes: lastShape
        case .lines: lastLine
        }
    }

    /// Follows the tool in use, also when it was picked with a key or in the menu bar.
    func follow(_ tool: ToolId) {
        if ToolGroup.pens.tools.contains(tool) { lastPen = tool }
        if ToolGroup.shapes.tools.contains(tool) { lastShape = tool }
        if ToolGroup.lines.tools.contains(tool) { lastLine = tool }
    }

    /// A click on a group's button: picks its last tool and shows them all; another click hides them.
    func press(_ group: ToolGroup) {
        if openGroup == group { return openGroup = nil }
        if !group.tools.contains(app.store.tool) { app.actions.setTool(last(group)) }
        openGroup = group
    }
}

/// The tools, top centre (src/ui/toolbar.ts): select, pan | pens, highlighter, eraser | shapes, lines, text, note, image,
/// graph | solve | keep the tool active. Not shown while exporting; a view-only board has select and pan.
struct ToolbarView: View {
    let app: BoardApp
    @State private var anchor = ViewAnchor()
    @State private var flyoutAnchor = ViewAnchor()
    /// The flyout was opened with an arrow key: its tool gets the focus.
    @State private var byKeyboard = false
    @FocusState private var focus: Item?

    /// The buttons, in order.
    enum Item: Hashable {
        case tool(ToolId), group(ToolGroup), insertFiles, insertGraph, keepActive
    }

    static func items(readOnly: Bool) -> [[Item]] {
        readOnly ? [[.tool(.select), .tool(.hand)]] : [
            [.tool(.select), .tool(.hand)],
            [.group(.pens), .tool(.highlighter), .tool(.eraser)],
            [.group(.shapes), .group(.lines), .tool(.text), .tool(.note), .insertFiles, .insertGraph],
            [.tool(.solve)],
            [.keepActive],
        ]
    }

    @Environment(\.accessibilityReduceMotion) private var still
    private var model: ChromeModel { app.chromeModel }
    private var state: StoreState { app.state }

    var body: some View {
        if state.mode != .export {
            // The web lets its buttons shrink and drops the lines between them in a narrow window.
            ViewThatFits(in: .horizontal) {
                row(side: 28, gap: 2, separators: true)
                row(side: 28, gap: 0, separators: false)
                row(side: 25, gap: 0, separators: false)
                ScrollView(.horizontal) { row(side: 25, gap: 0, separators: false) }.scrollIndicators(.never)
            }
            .padding(.horizontal, 4)
            .frame(height: WindowMetrics.barHeight)
            .background(ViewAnchorSetter(anchor: anchor))
            .chromeCard()
            .reportsChrome("toolbar", in: app.chrome)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Tools")
            // (Read here, not in the closure: a state that no body reads arrives there as it was.)
            .overlayPreferenceValue(GroupBounds.self) { [byKeyboard] bounds in flyout(bounds, byKeyboard) }
            .onChange(of: state.tool, initial: true) { _, tool in model.follow(tool) }
            .onChange(of: model.openGroup) { if byKeyboard, let group = $0, $1 == nil { focus = .group(group) } }
            .onChange(of: state.readOnly) { model.openGroup = nil }
            .onDisappear { model.openGroup = nil }
        }
    }

    private func row(side: CGFloat, gap: CGFloat, separators: Bool) -> some View {
        let groups = Self.items(readOnly: state.readOnly)
        return HStack(spacing: gap) {
            ForEach(groups.indices, id: \.self) { i in
                if i > 0, separators { ChromeSeparator(margin: 3) }
                ForEach(groups[i], id: \.self) { item in button(item, side).focused($focus, equals: item) }
            }
        }
        .onMoveCommand { move($0) }
        .onHomeAndEnd { end in
            let all = groups.flatMap { $0 }
            if focus != nil { focus = end ? all.last : all.first }
        }
    }

    /// Left and right go from button to button (Full Keyboard Access).
    private func move(_ direction: MoveCommandDirection) {
        let all = Self.items(readOnly: state.readOnly).flatMap { $0 }
        guard let focus, let at = all.firstIndex(of: focus) else { return }
        switch direction {
        case .left: self.focus = all[(at - 1 + all.count) % all.count]
        case .right: self.focus = all[(at + 1) % all.count]
        case .down, .up:
            guard case .group(let group) = focus else { return }
            byKeyboard = true
            model.openGroup = group
        @unknown default: break
        }
    }

    @ViewBuilder private func button(_ item: Item, _ side: CGFloat) -> some View {
        switch item {
        case .tool(.solve):
            // Not disabled: pressing it says why, and a disabled button shows no tooltip.
            let reason = app.actions.solveUnavailable()
            ChromeButton(
                ShortcutList.toolLabel(.solve), icon: .solve, command: .toolSolve,
                tip: reason.map { SolveAvailability.solveBlockedTip(ShortcutList.toolLabel(.solve), $0) },
                on: state.tool == .solve ? .ink : nil, side: side, dimmed: reason != nil
            ) { app.actions.setTool(.solve) }
        case .tool(let tool):
            ChromeButton(ShortcutList.toolLabel(tool), icon: .tool(tool), command: .tool(tool), on: state.tool == tool ? .ink : nil, side: side) {
                app.actions.setTool(tool)
            }
        case .group(let group):
            GroupButton(app: app, group: group, side: side) { byKeyboard = false; model.press(group) }
        case .insertFiles:
            ChromeButton("Insert image or file", icon: .image, command: .insertFiles, side: side) { app.actions.insertFiles() }
        case .insertGraph:
            ChromeButton("Insert graph", icon: .graph, command: .insertGraph, side: side) { app.actions.insertGraph() }
        case .keepActive:
            ChromeButton(
                state.toolLocked ? "Tool stays active" : "Keep tool active", icon: .pin, command: .toggleToolLock,
                on: state.toolLocked ? .accent : nil, side: side
            ) { app.actions.toggleToolLock() }
        }
    }

    @ViewBuilder private func flyout(_ bounds: [ToolGroup: Anchor<CGRect>], _ byKeyboard: Bool) -> some View {
        GeometryReader { box in
            if let group = model.openGroup, let at = bounds[group].map({ box[$0] }), !state.readOnly {
                ToolFlyout(app: app, group: group, focusFirst: byKeyboard) { model.openGroup = nil }
                    .background(ViewAnchorSetter(anchor: flyoutAnchor))
                    .background(OutsideClicks(inside: [anchor, flyoutAnchor]) { self.byKeyboard = false; model.openGroup = nil })
                    .fixedSize()
                    .position(x: at.midX, y: box.size.height + 8 + 18)
                    .transition(.card(from: 0.96, still: still))
            }
        }
        .animation(.easeOut(duration: 0.14), value: model.openGroup)
    }
}

private struct GroupBounds: PreferenceKey {
    static let defaultValue: [ToolGroup: Anchor<CGRect>] = [:]
    static func reduce(value: inout [ToolGroup: Anchor<CGRect>], nextValue: () -> [ToolGroup: Anchor<CGRect>]) { value.merge(nextValue()) { $1 } }
}

/// "Pens", "Shapes" and "Lines": shows the tool used last, with a corner that says there are more.
private struct GroupButton: View {
    let app: BoardApp
    let group: ToolGroup
    let side: CGFloat
    let press: () -> Void

    var body: some View {
        let last = app.chromeModel.last(group)
        let on = group.tools.contains(app.state.tool)
        let label = "\(group.label) — \(ShortcutList.toolLabel(last))"
        Button(action: press) {
            IconView(.tool(last), size: 15, weight: .medium)
                .frame(width: side, height: 28)
                .overlay(alignment: .bottomTrailing) { Corner().fill(.foreground.opacity(0.75)).frame(width: 5, height: 5).padding(3.5) }
        }
        .buttonStyle(ChromeButtonStyle(on: on ? .ink : nil, width: side))
        .help(KeyText.liveTip(label, .tool(last)))
        .accessibilityLabel(label)
        .accessibilityHint("Shows the other \(group.label.lowercased())")
        .accessibilityAddTraits(on ? .isSelected : [])
        .anchorPreference(key: GroupBounds.self, value: .bounds) { [group: $0] }
    }

    private struct Corner: Shape {
        func path(in r: CGRect) -> Path {
            Path { $0.addLines([CGPoint(x: r.maxX, y: r.minY), CGPoint(x: r.maxX, y: r.maxY), CGPoint(x: r.minX, y: r.maxY)]); $0.closeSubpath() }
        }
    }
}

/// The tools of a group, under its button. A click picks one and closes it; so do Escape and a click elsewhere.
struct ToolFlyout: View {
    let app: BoardApp
    let group: ToolGroup
    var focusFirst = false
    let close: () -> Void
    @FocusState private var focus: ToolId?

    var body: some View {
        HStack(spacing: 2) {
            ForEach(group.tools, id: \.self) { tool in
                ChromeButton(ShortcutList.toolLabel(tool), icon: .tool(tool), command: .tool(tool), on: app.state.tool == tool ? .ink : nil) {
                    app.actions.setTool(tool)
                    close()
                }
                .focused($focus, equals: tool)
            }
        }
        .padding(4)
        .chromeCard()
        .onMoveCommand { direction in
            guard let focus, let at = group.tools.firstIndex(of: focus) else { return }
            let step = direction == .left || direction == .up ? -1 : 1
            self.focus = group.tools[(at + step + group.tools.count) % group.tools.count]
        }
        .onExitCommand(perform: close)
        .task {
            // (Not in onAppear: the focus would be forgotten.)
            if focusFirst { focus = group.tools.contains(app.state.tool) ? app.state.tool : group.tools[0] }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(group.label)
    }
}

/// Runs `action` when the mouse goes down in the window outside the given views; the click still does what it does.
struct OutsideClicks: NSViewRepresentable {
    let inside: [ViewAnchor]
    let action: () -> Void

    func makeNSView(context: Context) -> Watcher { Watcher() }
    func updateNSView(_ view: Watcher, context: Context) {
        view.inside = inside
        view.action = action
    }

    final class Watcher: NSView {
        var inside: [ViewAnchor] = []
        var action: () -> Void = {}
        private var monitor: Any?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            stop()
            guard window != nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
                MainActor.assumeIsolated { self?.see(event) }
                return event
            }
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if newWindow == nil { stop() }
        }

        private func stop() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
        }

        private func see(_ event: NSEvent) {
            guard event.window === window else { return }
            let hit = inside.contains { anchor in
                guard let view = anchor.view, view.window === window else { return false }
                return view.bounds.contains(view.convert(event.locationInWindow, from: nil))
            }
            if !hit { action() }
        }
    }
}
