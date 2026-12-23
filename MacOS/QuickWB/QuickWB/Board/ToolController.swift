import AppKit

/// What a held pen button, or the other end of the pen, does instead of the tool.
enum PenOverride: Equatable, Sendable {
    case erase
    /// Pans at once, also in the air.
    case pan
    /// The hand tool: the tip pans, as while Space is held.
    case hand

    var pans: Bool { self != .erase }
}

/// A press, move or release as the canvas passes it on: positions in canvas points, oldest first.
struct PointerInput: Sendable {
    /// Which pointer: another one than the one that started the gesture has no part in it.
    enum Source: Equatable, Sendable { case mouse, middle, pen }
    var source = Source.mouse
    var points: [PointerPoint]
    var shift = false
    var alt = false
    /// Pen only.
    var override: PenOverride?
}

/// All pointer and wheel input on the board, and the tool state machines (src/tools/controller.ts). BoardInput.swift
/// turns NSEvents into the calls here, so tests can drive the tools without a window.
///
/// GENERAL
///  - Every tolerance is screen points converted with `/ camera.z`.
///  - A gesture mutates the store transiently and calls store.commit() exactly once at the end; cancelling (Escape via
///    cancelGesture(), a tool change) calls store.rollback() and clears the overlay.
///  - In-progress creations (pen stroke, shape, line) live in overlay.draft and are only added to the store on release.
///  - The right button belongs to the context menu; the middle one pans.
///  - If store.editingId is set when a pointer goes down on the canvas: store.setEditing(nil) (the text editor commits
///    itself), and that press does nothing else.
///
/// NAVIGATION (works in every tool and in export mode)
///  - Mouse wheel: zooms around the pointer. Two-finger scroll: pans. The "Scroll wheel" setting can force either. With
///    Cmd or Ctrl always zoom; Shift pans sideways. A scroll that starts over a PDF page (also a locked or annotated one)
///    scrolls the document, and with a mouse wheel stops at its ends.
///  - Pinch: zooms around the pointer. Two-finger double tap: to the element under the pointer and back.
///  - Middle-button drag, Space + drag, or the hand tool: pan.
///
/// SELECT TOOL
///  - Press on a handle of the selection: resize (Shift = keep aspect, Alt = from centre; text and images keep aspect by
///    default and Shift frees images), rotate (Shift snaps to 15 degrees), or move a line end / bend point. See
///    SelectTool.pressTarget for small selections.
///  - LOCKED elements are invisible to the pointer: never hit, hovered, marquee-selected, edited or erased.
///  - Press on an element: select it (Shift toggles membership). Dragging past 3 points moves the whole selection (Shift
///    constrains to one axis, Alt drags a duplicate instead). Pressing inside the selection frame drags it too.
///  - Press on empty board: clear the selection (unless Shift) and drag a marquee; what it touches is selected live.
///  - Double click (two presses < 350 ms and < 6 points apart; a pen has a little more room): edits text, saves a file,
///    works a graph, or starts a new text on empty board.
///
/// CREATION TOOLS: DrawGestures.swift. SOLVE: SolveGesture.swift.
///
/// EXPORT MODE: tools are disabled; a press resizes, moves or draws the crop. Navigation still works.
@MainActor final class ToolController: ToolsApi {
    private static let doubleTime = 0.35
    private static let doublePx = 6.0
    /// Two taps of a pen on a display: it comes down a millimetre or two from where it was, and later.
    private static let penDoubleTime = 0.5
    private static let penDoublePx = 14.0

    let app: BoardApp
    let hooks = ToolHooks()
    private let ctx: ToolContext
    private var store: Store { app.store }
    private weak var canvas: BoardCanvas?

    private var gesture: Gesture?
    private var gestureSource: PointerInput.Source?
    private var lastSample: PointerSample?
    /// Last pointer position over the canvas (points), for pointerWorld() and hover refreshes.
    private(set) var lastScreen: Point?
    private var wheel = WheelRouter()
    /// Asset of the PDF page the current wheel scroll started on.
    private var scrolledAsset: String?
    private(set) var spaceDown = false
    /// The pen over the board would erase or pan if it came down now.
    private(set) var penOverride: PenOverride?
    private var running: PenOverride?
    private var lastPress: (t: Double, screen: Point)?
    private(set) var cursor = BoardCursor(.default)
    private var lastTool: ToolId
    private var lastMode: AppMode
    private var smartZoom: (from: Camera, to: Camera)?
    private var unsubscribe: (() -> Void)?

    /// What pressure and tilt do to a stroke.
    var penModel: () -> PenModel = { PenSettings.shared.model }
    /// The cursor changed (the canvas shows it).
    var onCursor: ((BoardCursor) -> Void)?
    /// Around the handling of a release or cancel (HoldTool).
    var pointerEnding: (() -> Void)?
    var pointerEnded: (() -> Void)?

    private var pointerListeners: [(id: Int, call: (Point?) -> Void)] = []
    private var nextListener = 0

    /// A double click on a graph works it. Goes to GraphBus unless set to something else.
    var onGraphInteract: ((String) -> Void)? {
        get { hooks.graphInteract }
        set { hooks.graphInteract = newValue }
    }

    /// Connects itself to `canvas`. Set `app.tools` to it afterwards.
    init(canvas: BoardCanvas?, app: BoardApp) {
        self.app = app
        self.canvas = canvas
        ctx = ToolContext(app: app, hooks: hooks)
        lastTool = app.store.tool
        lastMode = app.store.mode
        hooks.frames = { [weak canvas] call in canvas?.onTick(call) ?? {} }
        unsubscribe = store.subscribe { [weak self] changed in self?.storeChanged(changed) }
        canvas?.tools = self
        canvas?.app = app
        hooks.graphInteract = { [weak app] id in if let app { GraphBus.requestGraphInteract(id, in: app) } }
        refreshCursor()
    }

    private func storeChanged(_ changed: Set<ChangeKind>) {
        guard changed.contains(.tool) || changed.contains(.mode), store.tool != lastTool || store.mode != lastMode else { return }
        lastTool = store.tool
        lastMode = store.mode
        _ = cancelGesture()
        if store.overlay.hoverId != nil { store.setOverlay { $0.hoverId = nil } }
        refreshCursor()
    }

    func isBusy() -> Bool { gesture != nil }

    @discardableResult func cancelGesture() -> Bool {
        guard let g = gesture else { return false }
        endGesture()
        g.cancel()
        refreshCursor()
        return true
    }

    func pointerWorld() -> Point? { lastScreen.map { CameraMath.screenToWorld(store.camera, $0) } }

    /// The world point under the mouse or pen as it moves (hovering or pressed), nil when it left the board. Returns stop.
    func onPointerMove(_ call: @escaping (Point?) -> Void) -> () -> Void {
        nextListener += 1
        let id = nextListener
        pointerListeners.append((id, call))
        return { [weak self] in self?.pointerListeners.removeAll { $0.id == id } }
    }

    private func moved(to screen: Point?) {
        lastScreen = screen
        if pointerListeners.isEmpty { return }
        let world = pointerWorld()
        for l in pointerListeners { l.call(world) }
    }

    func destroy() {
        cancelGesture()
        unsubscribe?()
        unsubscribe = nil
        pointerListeners = []
        if canvas?.tools === self { canvas?.tools = nil }
    }

    // MARK: pointer

    private func sample(_ e: PointerInput) -> PointerSample? {
        let points = e.points.filter { $0.screen.x.isFinite && $0.screen.y.isFinite }
        guard let screen = points.last?.screen else { return nil }
        return PointerSample(
            screen: screen, world: CameraMath.screenToWorld(store.camera, screen), shift: e.shift, alt: e.alt, coalesced: points)
    }

    private func begin(_ source: PointerInput.Source, _ g: Gesture, _ s: PointerSample, _ override: PenOverride?) {
        gesture = g
        gestureSource = source
        lastSample = s
        running = override
        if store.overlay.hoverId != nil { store.setOverlay { $0.hoverId = nil } }
        refreshCursor()
    }

    /// Detach the gesture (before calling its up/cancel, which may change the tool).
    private func endGesture() {
        gesture = nil
        gestureSource = nil
        running = nil
    }

    private func finish(_ s: PointerSample) {
        guard let g = gesture else { return }
        endGesture()
        g.up(s)
        refreshCursor()
    }

    func pointerDown(_ e: PointerInput) {
        guard let s = sample(e) else { return }
        moved(to: s.screen)
        if gesture != nil { return }
        if e.source == .middle { return begin(.middle, PanGesture(ctx, s), s, nil) }
        if store.editingId != nil { return store.setEditing(nil) }

        let erases = e.override == .erase && !store.readOnly
        let g: Gesture?
        let pans = e.override?.pans == true
        if spaceDown || store.tool == .hand || pans {
            g = PanGesture(ctx, s)
        } else if store.mode == .export {
            g = CropGesture(ctx, s)
        } else if erases {
            g = EraserGesture(ctx, s)
        } else if store.tool == .select {
            g = SelectTool.gesture(ctx, s, isDouble: isDoublePress(s))
        } else if store.tool == .solve {
            g = SolveGesture(ctx, s)
        } else {
            g = DrawTools.creationGesture(ctx, s, store.tool, model: e.source == .pen ? penModel() : nil)
        }
        if let g { begin(e.source, g, s, pans || erases ? e.override : nil) }
    }

    private func isDoublePress(_ s: PointerSample) -> Bool {
        let now = s.coalesced.last?.time ?? hooks.now()
        let time = s.isPen ? Self.penDoubleTime : Self.doubleTime
        let px = s.isPen ? Self.penDoublePx : Self.doublePx
        let isDouble = lastPress.map { now - $0.t < time && Geometry.distance($0.screen, s.screen) < px } ?? false
        // A third press starts a new pair rather than counting as another double.
        lastPress = isDouble ? nil : (now, s.screen)
        return isDouble
    }

    /// `pressed`: a button is down (dragging something that did not begin here).
    func pointerMove(_ e: PointerInput, pressed: Bool = false) {
        guard let s = sample(e) else { return }
        moved(to: s.screen)
        if let gesture {
            if e.source != gestureSource { return }
            lastSample = s
            gesture.move(s)
            return refreshCursor()
        }
        penOverride = e.override
        if !pressed { hover(s.screen) }
    }

    func pointerUp(_ e: PointerInput) {
        ending {
            guard gesture != nil, e.source == gestureSource else { return }
            if let s = sample(e) ?? lastSample { finish(s) } else { cancelGesture() }
        }
    }

    /// The release will not be seen (the pen left the tablet, the window is gone): keep the work done so far.
    func pointerLost() {
        ending { if let lastSample { finish(lastSample) } else { cancelGesture() } }
    }

    private func ending(_ body: () -> Void) {
        pointerEnding?()
        body()
        pointerEnded?()
    }

    /// The pointer is no longer over the board, or something lies between.
    func pointerLeft() {
        if gesture != nil { return }
        penOverride = nil
        if lastScreen != nil { moved(to: nil) }
        if store.overlay.hoverId != nil { store.setOverlay { $0.hoverId = nil } }
    }

    // MARK: wheel, pinch

    func scroll(_ e: WheelInput) {
        let cam = store.camera
        let at = Point(e.x, e.y)
        switch wheel.route(e, AppPrefs.wheelMode(), overDocument: { overDocument(at) }) {
        case .zoom(let delta):
            store.setCamera(CameraMath.zoomAt(cam, at, cam.z * ToolMath.wheelZoomFactor(delta)))
        case .pan(let dx, var dy):
            if wheel.wheelScrollsDocument, let ends = documentEnds() {
                dy = ToolMath.clampDocumentScroll(dy, at.y, (ends.top - cam.y) * cam.z, (ends.bottom - cam.y) * cam.z)
            }
            store.setCamera(CameraMath.panBy(cam, -dx, -dy))
        }
    }

    /// Is the point on a PDF page, whether or not it is locked or drawn over?
    private func overDocument(_ screen: Point) -> Bool {
        let world = CameraMath.screenToWorld(store.camera, screen)
        let page = store.elements.first { $0.page != nil && Elements.hitTest($0, world, 0) }
        scrolledAsset = page?.assetId
        return page != nil
    }

    /// World y of the top and bottom of the PDF being scrolled.
    private func documentEnds() -> (top: Double, bottom: Double)? {
        var top = Double.infinity
        var bottom = -Double.infinity
        for el in store.elements where el.page != nil && el.assetId == scrolledAsset {
            let box = Elements.elementAABB(el)
            top = min(top, box.y)
            bottom = max(bottom, box.y + box.h)
        }
        return bottom > top ? (top, bottom) : nil
    }

    /// One step of a trackpad pinch.
    func magnify(by magnification: Double, at: Point) {
        guard magnification.isFinite, 1 + magnification > 0, at.x.isFinite, at.y.isFinite else { return }
        store.setCamera(CameraMath.zoomAt(store.camera, at, store.camera.z * (1 + magnification)))
    }

    /// Two-finger double tap: show the element under the pointer as large as fits; again: back. On empty board: 100 %,
    /// or everything.
    func smartMagnify(at: Point) {
        let cam = store.camera
        if let z = smartZoom, Self.isNear(z.to, cam) {
            smartZoom = nil
            return show(z.from)
        }
        let world = CameraMath.screenToWorld(cam, at)
        let to: Camera
        // An unfilled shape counts from its inside too.
        let around = { (el: WBElement) in Geometry.rectContainsPoint(Elements.elementAABB(el), world) }
        if let el = store.elements.last(where: { Elements.hitTest($0, world, GestureLimits.hitPx / cam.z) }) ?? store.elements.last(where: around) {
            let area = app.actions.freeArea
            let fit = CameraMath.fitRect(Elements.elementAABB(el), Viewport(w: area.w, h: area.h), 24)
            // A dot is not worth a screen of its own.
            let z = min(fit.z, max(cam.z * 4, 1))
            let box = Elements.elementAABB(el)
            let target = Camera(
                x: box.x + box.w / 2 - (area.x + area.w / 2) / z, y: box.y + box.h / 2 - (area.y + area.h / 2) / z, z: z)
            if Self.isNear(target, cam) { return }
            to = target
        } else if abs(cam.z - 1) > 0.001 {
            to = CameraMath.zoomAt(cam, at, 1)
        } else {
            return app.actions.zoomToFit()
        }
        smartZoom = (cam, to)
        show(to)
    }

    private static func isNear(_ a: Camera, _ b: Camera) -> Bool {
        abs(a.z / b.z - 1) < 0.01 && hypot((a.x - b.x) * b.z, (a.y - b.y) * b.z) < 2
    }

    private func show(_ camera: Camera) {
        if let canvas { canvas.animate(to: camera) } else { store.setCamera(camera) }
    }

    // MARK: keys

    /// Space is down: a drag pans.
    func space(_ down: Bool) {
        if spaceDown == down { return }
        spaceDown = down
        refreshCursor()
    }

    /// Re-apply the gesture so Shift / Alt take effect without moving the pointer.
    func modifiersChanged(shift: Bool, alt: Bool) {
        guard let gesture, var s = lastSample, s.shift != shift || s.alt != alt else { return }
        s.world = CameraMath.screenToWorld(store.camera, s.screen)
        s.shift = shift
        s.alt = alt
        s.coalesced = []
        lastSample = s
        gesture.move(s)
    }

    // MARK: hover, cursor

    private static func cursor(for tool: ToolId) -> BoardCursor {
        switch tool {
        case .select: .init(.default)
        case .hand: .init(.grab)
        case .text: .init(.text)
        case .eraser: .init(.eraser)
        default: .init(.crosshair)
        }
    }

    private var idleCursor: BoardCursor {
        if spaceDown || penOverride?.pans == true { return .init(.grab) }
        if penOverride == .erase, !store.readOnly, store.mode != .export { return .init(.eraser) }
        return Self.cursor(for: store.tool)
    }

    private func hover(_ screen: Point) {
        let world = CameraMath.screenToWorld(store.camera, screen)
        var next = idleCursor
        var hoverId: String?
        if spaceDown || store.tool == .hand || penOverride?.pans == true {
            next = .init(.grab)
        } else if store.mode == .export {
            next = CropGesture.cursorAt(store, screen, world)
        } else if store.tool == .select, penOverride == nil {
            (next, hoverId) = SelectTool.cursor(store, screen, world)
            // View only: nothing to move or resize, so no cursor that offers it.
            if store.readOnly { next = .init(.default) }
        }
        if store.overlay.hoverId != hoverId { store.setOverlay { $0.hoverId = hoverId } }
        setCursor(next)
    }

    private func refreshCursor() {
        if let gesture {
            setCursor(gesture.cursor ?? (running == .erase ? .init(.eraser) : spaceDown ? .init(.grab) : Self.cursor(for: store.tool)))
        } else if let lastScreen {
            hover(lastScreen)
        } else {
            setCursor(idleCursor)
        }
    }

    private func setCursor(_ next: BoardCursor) {
        if cursor == next { return }
        cursor = next
        onCursor?(next)
    }
}
