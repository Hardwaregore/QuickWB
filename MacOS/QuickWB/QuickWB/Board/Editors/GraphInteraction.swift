import AppKit
import SwiftUI

/// Interact mode (src/graph/interact.ts): a view over one graph that takes the pointer, wheel and keys itself. Drag pans
/// (2D) or turns (3D), scroll / pinch zooms the graph window, hovering shows the point on the nearest curve; arrows,
/// + and - work too. Escape, "Done" or a press outside leaves.
@MainActor final class GraphInteraction {
    /// A scroll is one undo step.
    static let wheelCommitMs = 300
    static let dragPx = 3.0
    static let hoverPx = 16.0

    struct Hooks {
        /// A transient change of the element.
        var apply: (String, GraphPatch) -> Void
        var commit: () -> Void
        /// Entered or left.
        var changed: () -> Void
        /// Whether a press at this point of the window leaves the mode alone (the graph panel).
        var keeps: (NSPoint) -> Bool
    }

    /// The board area: put it over the canvas, with the same frame, under all floating cards.
    let view = EditorLayerView()
    /// The graph being explored, or nil.
    private(set) var id: String?
    private(set) var box: GraphBox?
    private let app: BoardApp
    private let canvas: EditorsCanvas?
    private var stopFrames: (() -> Void)?
    private var store: Store { app.store }
    private let hooks: Hooks

    private struct Gesture {
        /// The element when the drag started: movement is applied to this.
        let el: WBElement
        let at: Point
        var moved = false
    }
    private var gesture: Gesture?
    /// Middle button drag: pans the board, as everywhere.
    private var boardPan: Point?
    private var wheelTimer: Timer?
    private var pinched = false
    private var monitor: Any?

    init(app: BoardApp, canvas: EditorsCanvas?, hooks: Hooks) {
        self.app = app
        self.canvas = canvas
        self.hooks = hooks
    }

    func element() -> WBElement? {
        guard let id, let el = store.getElement(id), el.graph != nil, !el.locked else { return nil }
        return el
    }

    private func apply(_ patch: GraphPatch) {
        if let id, !patch.isEmpty { hooks.apply(id, patch) }
    }

    private func flushWheel() {
        guard let wheelTimer else { return }
        wheelTimer.invalidate()
        self.wheelTimer = nil
        hooks.commit()
    }

    // MARK: Entering and leaving

    func enter(_ next: String) {
        if id == next {
            if let box { box.window?.makeFirstResponder(box) }
            return
        }
        leave()
        id = next
        guard let el = element() else {
            id = nil
            return
        }
        let threeD = GraphScene.graphScene(el).is3D
        let box = GraphBox(self, hint: "Drag to \(threeD ? "turn" : "pan"), scroll to zoom")
        self.box = box
        view.addSubview(box)
        guard place(el) else { return leave() }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak self] event in
            guard let self, let window = self.view.window, event.window === window else { return event }
            if event.type == .keyDown { return self.escape(event) ? nil : event }
            self.pressed(event)
            return event
        }
        // In step with the board.
        stopFrames = canvas?.onFrame { [weak self] _ in self?.sync() }
        view.window?.makeFirstResponder(box)
        hooks.changed()
    }

    func leave() {
        guard let old = box else { return }
        stopFrames?()
        stopFrames = nil
        let hadFocus = view.window?.firstResponder === old
        flushWheel()
        if gesture?.moved == true || pinched { hooks.commit() }
        gesture = nil
        pinched = false
        boardPan = nil
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        box = nil
        id = nil
        if hadFocus, let canvas = app.canvasView { view.window?.makeFirstResponder(canvas) }
        old.removeFromSuperview()
        hooks.changed()
    }

    /// Keep the box over its graph; leaves when the graph is no longer the one to explore.
    func sync() {
        guard box != nil else { return }
        guard let el = element(), store.mode != .export, !store.readOnly, store.editingId == nil, store.selection == [el.id], place(el) else { return leave() }
    }

    private func place(_ el: WBElement) -> Bool {
        guard let box else { return false }
        let cam = canvas?.camera() ?? store.camera
        let w = el.w * cam.z, h = el.h * cam.z
        let x = (el.x - cam.x) * cam.z, y = (el.y - cam.y) * cam.z
        guard w >= 24, h >= 24, w < 1e6, h < 1e6, abs(x) < 1e7, abs(y) < 1e7 else { return false }
        if box.place(el, NSRect(x: x, y: y, width: w, height: h)) { box.hideHover() }
        return true
    }

    /// A press outside.
    func pressed(_ event: NSEvent) {
        guard let box, let content = view.window?.contentView, let frame = content.superview,
            let hit = frame.hitTest(frame.convert(event.locationInWindow, from: nil)), hit.isDescendant(of: content)
        else { return }
        if hit.isDescendant(of: box) || hooks.keeps(event.locationInWindow) { return }
        leave()
    }

    /// Escape, wherever the keyboard is (the graph panel).
    func escape(_ event: NSEvent) -> Bool {
        guard event.keyCode == 53, box != nil, let window = view.window, window.attachedSheet == nil, !app.window.hasModal else { return false }
        // A field's own Escape.
        if window.firstResponder is NSText || (app.hasEquationField && app.equationField.hasFocus) { return false }
        leave()
        return true
    }

    /// Escape again, when the board's own shortcuts got to it first and cleared the selection: which of the key monitors
    /// of an app comes first is not defined.
    func keepSelection() {
        guard let id, store.selection.isEmpty, element() != nil, let event = NSApp?.currentEvent, event.type == .keyDown, event.keyCode == 53 else { return }
        leave()
        store.setSelection([id])
    }

    // MARK: Pointer

    /// Points per design unit.
    private func scale(_ el: WBElement) -> Double { el.w * store.camera.z / GraphView.designSize(el).w }

    /// A point of the board area in the element's own points (rotation undone), from its top left.
    func local(_ el: WBElement, _ p: Point) -> Point {
        let cam = store.camera
        let w = el.w * cam.z, h = el.h * cam.z
        let dx = p.x - ((el.x - cam.x) * cam.z + w / 2), dy = p.y - ((el.y - cam.y) * cam.z + h / 2)
        let (c, s) = (cos(el.rotation), sin(el.rotation))
        return Point(dx * c + dy * s + w / 2, -dx * s + dy * c + h / 2)
    }

    private func design(_ el: WBElement, _ p: Point) -> Point {
        let s = scale(el)
        return Point(p.x / s, p.y / s)
    }

    func hover(_ p: Point) {
        guard let el = element(), let box else { return }
        let s = scale(el)
        guard let hit = GraphOps.pointAt(el, design(el, local(el, p)), Self.hoverPx / s) else { return box.hideHover() }
        box.showHover(
            at: Point(hit.px * s, hit.py * s), color: Renderer.resolveColor(hit.color, store.theme), text: GraphOps.formatPoint(el, hit.values),
            left: hit.px * s > el.w * store.camera.z / 2)
    }

    func down(_ p: Point) {
        guard let el = element() else { return }
        flushWheel()
        gesture = Gesture(el: el, at: local(el, p))
        box?.hideHover()
    }

    func drag(_ p: Point) {
        guard let el = element(), var g = gesture else { return }
        let now = local(el, p)
        let s = scale(g.el)
        let dx = now.x - g.at.x, dy = now.y - g.at.y
        if !g.moved && hypot(dx, dy) < Self.dragPx { return }
        g.moved = true
        gesture = g
        box?.dragging = true
        apply(GraphScene.graphScene(g.el).is3D ? GraphOps.rotateGraph(g.el, dx, dy) : GraphOps.panGraph(g.el, dx / s, dy / s))
    }

    func up(_ p: Point) {
        guard let g = gesture else { return }
        gesture = nil
        box?.dragging = false
        hooks.commit()
        if !g.moved { hover(p) }
    }

    func panBoard(from p: Point) { boardPan = p }
    func panBoard(to p: Point) {
        guard let from = boardPan else { return }
        store.setCamera(CameraMath.panBy(store.camera, p.x - from.x, p.y - from.y))
        boardPan = p
    }
    func endBoardPan() { boardPan = nil }

    private func zoom(_ factor: Double, _ p: Point) {
        guard let el = element() else { return }
        box?.hideHover()
        apply(GraphOps.zoomGraph(el, factor, design(el, local(el, p))))
    }

    /// Deltas in points, positive down and to the right as on the web.
    func wheel(_ dx: Double, _ dy: Double, ctrl: Bool, _ p: Point) {
        // Shift turns a mouse wheel into a horizontal one.
        let delta = dy != 0 ? dy : dx
        guard delta != 0, delta.isFinite else { return }
        zoom(min(1.6, max(0.625, exp(delta * (ctrl ? 0.01 : 0.0015)))), p)
        wheelTimer?.invalidate()
        let timer = Timer(timeInterval: Double(Self.wheelCommitMs) / 1000, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.flushWheel() } }
        wheelTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func pinch(_ magnification: Double, ended: Bool, _ p: Point) {
        if gesture == nil, magnification != 0, 1 + magnification > 0 {
            pinched = true
            zoom(1 / (1 + magnification), p)
        }
        guard ended, pinched else { return }
        pinched = false
        hooks.commit()
    }

    /// True: used.
    func key(_ e: KeyLike) -> Bool {
        if e.ctrl || e.meta || e.alt { return false }
        guard let el = element() else { return false }
        let arrows: [String: (Double, Double)] = ["ArrowLeft": (-1, 0), "ArrowRight": (1, 0), "ArrowUp": (0, -1), "ArrowDown": (0, 1)]
        let patch: GraphPatch
        if let (x, y) = arrows[e.key] {
            let step = e.shift ? 3.0 : 1
            // 2D: the view moves the way the arrow points. 3D: the near side does.
            patch = GraphScene.graphScene(el).is3D ? GraphOps.rotateGraph(el, x * 10 * step, y * 10 * step) : GraphOps.panGraph(el, -x * 40 * step, -y * 40 * step)
        } else if e.key == "+" || e.key == "=" {
            patch = GraphOps.zoomGraph(el, 0.8)
        } else if e.key == "-" || e.key == "_" {
            patch = GraphOps.zoomGraph(el, 1.25)
        } else {
            return false
        }
        flushWheel()
        box?.hideHover()
        apply(patch)
        hooks.commit()
        return true
    }
}

/// The view exactly over the graph, turned with it: a frame, the marker with its value, the hint and "Done".
final class GraphBox: NSView {
    private unowned let owner: GraphInteraction
    private let ring = CAShapeLayer()
    private let marker = NSHostingView(rootView: GraphMarker(color: .clear))
    private let tip = NSHostingView(rootView: GraphTip(text: ""))
    private let hint: NSHostingView<GraphHint>
    private let done: NSHostingView<GraphDone>
    private let hintText: String
    private var placed: (WBElement, NSRect)?
    var dragging = false { didSet { if dragging != oldValue { (dragging ? NSCursor.closedHand : .openHand).set() } } }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    init(_ owner: GraphInteraction, hint text: String) {
        self.owner = owner
        hintText = text
        hint = NSHostingView(rootView: GraphHint(text: text))
        done = NSHostingView(rootView: GraphDone { [weak owner] in owner?.leave() })
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = false
        ring.fillColor = nil
        ring.lineWidth = 2
        ring.actions = ["path": NSNull(), "strokeColor": NSNull()]
        layer?.addSublayer(ring)
        for part in [hint, done, marker, tip] as [NSView] { addSubview(part) }
        marker.isHidden = true
        tip.isHidden = true
        hint.setAccessibilityElement(false)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .cursorUpdate, .activeInKeyWindow, .inVisibleRect], owner: self))
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel("Exploring graph. \(text). Arrow keys and plus or minus work too; Escape leaves.")
        setAccessibilityIdentifier("graph-interact")
        setAccessibilityCustomActions([
            ("Zoom graph in", "+"), ("Zoom graph out", "-"), ("Move left", "ArrowLeft"), ("Move right", "ArrowRight"), ("Move up", "ArrowUp"), ("Move down", "ArrowDown"),
        ].map { name, key in NSAccessibilityCustomAction(name: name) { [weak owner] in owner?.key(KeyLike(key: key)) ?? false } }
            + [NSAccessibilityCustomAction(name: "Done") { [weak owner] in owner?.leave(); return true }])
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// True when anything about the graph or its place is new.
    func place(_ el: WBElement, _ rect: NSRect) -> Bool {
        if let placed, placed.0 === el, placed.1 == rect { return false }
        placed = (el, rect)
        let r = el.rotation.isFinite ? el.rotation : 0
        frameRotation = 0
        // Turned about the centre: the corner it is turned about here goes where that takes it.
        let c = CGPoint(x: rect.midX, y: rect.midY), dx = -rect.width / 2, dy = -rect.height / 2
        frame = NSRect(x: c.x + dx * cos(r) - dy * sin(r), y: c.y + dx * sin(r) + dy * cos(r), width: rect.width, height: rect.height)
        if r != 0 { frameRotation = r * 180 / .pi }
        ring.path = CGPath(roundedRect: bounds.insetBy(dx: -2, dy: -2), cornerWidth: 8, cornerHeight: 8, transform: nil)
        let size = hint.fittingSize
        hint.frame = NSRect(x: (bounds.width - size.width) / 2, y: bounds.height + 28 - size.height, width: size.width, height: size.height)
        let button = done.fittingSize
        done.frame = NSRect(x: bounds.width - button.width, y: -38, width: button.width, height: button.height)
        paint()
        return true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        paint()
    }
    private func paint() { effectiveAppearance.performAsCurrentDrawingAppearance { ring.strokeColor = Theme.nsColor(\.accent).cgColor } }

    func hideHover() {
        marker.isHidden = true
        tip.isHidden = true
    }

    func showHover(at p: Point, color: Color, text: String, left: Bool) {
        marker.rootView = GraphMarker(color: MathDraw.cssColor(color).map { SwiftUI.Color(cgColor: $0) } ?? .clear)
        marker.frame = NSRect(x: p.x - 5, y: p.y - 5, width: 10, height: 10)
        tip.rootView = GraphTip(text: text)
        let size = tip.fittingSize
        tip.frame = NSRect(x: left ? p.x - 10 - size.width : p.x + 10, y: p.y - size.height * 1.15, width: size.width, height: size.height)
        marker.isHidden = false
        tip.isHidden = false
    }
    /// The value that is shown, for tests and VoiceOver.
    var hoverText: String? { tip.isHidden ? nil : tip.rootView.text }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = convert(point, from: superview)
        if done.frame.contains(p) { return done.hitTest(p) ?? done }
        return bounds.contains(p) ? self : nil
    }

    // MARK: Events

    private func point(_ event: NSEvent) -> Point { Point(owner.view.convert(event.locationInWindow, from: nil)) }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        // Control-click asks for a menu, and there is none here.
        if event.modifierFlags.contains(.control) { return }
        owner.down(point(event))
    }
    override func mouseDragged(with event: NSEvent) { owner.drag(point(event)) }
    override func mouseUp(with event: NSEvent) { owner.up(point(event)) }
    override func rightMouseDown(with event: NSEvent) { window?.makeFirstResponder(self) }
    override func menu(for event: NSEvent) -> NSMenu? { nil }
    override func otherMouseDown(with event: NSEvent) { if event.buttonNumber == 2 { owner.panBoard(from: point(event)) } }
    override func otherMouseDragged(with event: NSEvent) { owner.panBoard(to: point(event)) }
    override func otherMouseUp(with event: NSEvent) { if event.buttonNumber == 2 { owner.endBoardPan() } }
    override func mouseMoved(with event: NSEvent) { if NSEvent.pressedMouseButtons == 0 { owner.hover(point(event)) } }
    override func mouseExited(with event: NSEvent) { hideHover() }
    override func cursorUpdate(with event: NSEvent) { (dragging ? NSCursor.closedHand : .openHand).set() }

    override func scrollWheel(with event: NSEvent) {
        // A clicking wheel counts lines: browsers take one for 40 points.
        let unit = event.hasPreciseScrollingDeltas ? 1.0 : 40
        owner.wheel(-event.scrollingDeltaX * unit, -event.scrollingDeltaY * unit, ctrl: event.modifierFlags.contains(.control), point(event))
    }
    override func magnify(with event: NSEvent) {
        owner.pinch(event.magnification, ended: event.phase.contains(.ended) || event.phase.contains(.cancelled), point(event))
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { return owner.leave() }
        if !owner.key(KeyLike(event)) { super.keyDown(with: event) }
    }
}

private struct GraphMarker: View {
    let color: SwiftUI.Color
    var body: some View {
        Circle().fill(color).overlay { Circle().strokeBorder(Theme.surface, lineWidth: 2).allowsHitTesting(false) }
            .background { Circle().fill(Theme.ink2).padding(-1) }
            .frame(width: 10, height: 10)
    }
}

private struct GraphTip: View {
    let text: String
    var body: some View {
        Text(text).font(.system(size: 12)).monospacedDigit().foregroundStyle(Theme.ink).fixedSize()
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(Theme.surface, in: .rect(cornerRadius: 5))
            .overlay { RoundedRectangle(cornerRadius: 5).strokeBorder(Theme.border).allowsHitTesting(false) }
            .shadow(color: Theme.shadow, radius: 5, y: 2)
    }
}

private struct GraphHint: View {
    let text: String
    var body: some View {
        Text(text).font(.system(size: 11)).foregroundStyle(Theme.bg).fixedSize().padding(.horizontal, 8).padding(.vertical, 3).background(Theme.ink, in: .capsule)
    }
}

private struct GraphDone: View {
    let action: () -> Void
    var body: some View {
        Button("Done", action: action).buttonStyle(GraphTextButtonStyle(filled: true)).shadow(color: Theme.shadow, radius: 6, y: 2)
    }
}

/// The small outlined buttons of the graph panel (.graph-text-btn).
struct GraphTextButtonStyle: ButtonStyle {
    /// Over the board rather than in a card.
    var filled = false
    var on = false

    func makeBody(configuration: Configuration) -> some View { Look(style: self, configuration: configuration) }

    private struct Look: View {
        let style: GraphTextButtonStyle
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        @State private var hovered = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: Theme.radiusSmall)
            configuration.label
                .font(.system(size: 12, weight: style.filled ? .medium : .regular))
                .foregroundStyle(enabled ? Theme.ink : Theme.ink3)
                .padding(.horizontal, 9)
                .frame(minWidth: 28)
                .frame(height: 28)
                .background(fill, in: shape)
                .overlay { shape.strokeBorder(Theme.border).allowsHitTesting(false) }
                .contentShape(.rect)
                .onHover { hovered = $0 }
        }

        private var fill: SwiftUI.Color {
            if style.on || (configuration.isPressed && enabled) { return Theme.surface3 }
            if hovered && enabled { return Theme.surface2 }
            return style.filled ? Theme.surface : .clear
        }
    }
}
