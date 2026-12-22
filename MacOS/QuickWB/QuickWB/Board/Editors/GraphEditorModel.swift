import AppKit
import Observation

/// The controls of a selected graph (src/graph/editor.ts): expressions, sliders, view buttons and actions, shown by
/// GraphEditorPanel, plus the interact layer (GraphInteraction).
///
/// Shown for exactly one selected, unlocked graph with the select tool; the style panel stays away then. Edits go
/// through the store: one undo step per committed field, slider drag or animation run.
@MainActor @Observable final class GraphEditorModel {
    static let panelPx = 288.0
    static let gapPx = 12.0
    /// A slider takes this long to animate from one end to the other.
    static let sweepS = 4.0

    static let colorNames: [Color: String] = [
        "#1c7ed6": "Blue", "#e03131": "Red", "#2f9e44": "Green", "#9c36b5": "Violet", "#f08c00": "Orange", "#0c8599": "Teal", "#d6336c": "Pink", "ink": "Ink",
    ]

    /// What the panel shows of the graph it is for.
    struct Shown: Equatable {
        let id: String
        let title: String
        let curves: [GraphCurve]
        /// With a slider for every name in the expressions, and none that is not used.
        let params: [GraphParam]
        let threeD: Bool
        let theme: ThemeName
    }

    private struct View { let window: GraphWindow, yaw: Double, pitch: Double }
    private struct Run { var dir: Double, at: Double }

    /// nil: no panel.
    private(set) var shown: Shown?
    private(set) var dockRight = false
    private(set) var collapsed = false
    /// The sliders that are being animated.
    private(set) var playing: Set<String> = []
    private(set) var openRanges: Set<String> = []
    /// The graph shown in the panel is being explored.
    private(set) var exploring = false
    /// Points at the left edge of the board that the panel takes, from the window's edge (0: none): for the solve card.
    var leading: CGFloat { shown == nil || dockRight ? 0 : Self.gapPx + (collapsed ? 128 : Self.panelPx) }

    @ObservationIgnored let app: BoardApp
    @ObservationIgnored let focus: GraphFocus
    @ObservationIgnored private(set) var interaction: GraphInteraction!
    @ObservationIgnored private var store: Store { app.store }
    /// What "Reset view" returns to: the view a graph had when it was first selected.
    @ObservationIgnored private var homes: [String: View] = [:]
    @ObservationIgnored private var runs: [String: Run] = [:]
    /// The sliders the running animation last wrote: anything else (undo, somebody else) stops it.
    @ObservationIgnored private var written: [GraphParam]?
    @ObservationIgnored private var lastTick = 0.0
    @ObservationIgnored private var link: CADisplayLink?
    @ObservationIgnored private var queued = false
    @ObservationIgnored private var pressedInPanel = false
    @ObservationIgnored private var monitor: Any?
    @ObservationIgnored private var unsubscribe: (@MainActor () -> Void)?
    @ObservationIgnored private var disposed = false

    init(app: BoardApp, canvas: EditorsCanvas? = nil) {
        self.app = app
        focus = GraphFocus()
        focus.app = app
        interaction = GraphInteraction(app: app, canvas: canvas, hooks: .init(
            apply: { [weak self] in self?.apply($0, $1) }, commit: { [weak self] in self?.commit() }, changed: { [weak self] in self?.schedule() },
            keeps: { [weak self] in self?.onPanel($0) ?? false }))
        unsubscribe = store.subscribe { [weak self] changed in
            guard let self else { return }
            if changed.contains(.selection) { self.interaction.keepSelection() }
            if self.shown == nil && self.interaction.id == nil && self.store.selection.count != 1 { return }
            if !changed.isDisjoint(with: [.elements, .selection, .camera, .viewport, .tool, .mode, .editing, .theme, .history, .access]) { self.schedule() }
        }
        GraphBus.listen(self, in: app)
        render()
    }

    func dispose() {
        focus.commit()
        stopAll()
        interaction.leave()
        disposed = true
        unsubscribe?()
        unsubscribe = nil
        removeMonitor()
        GraphBus.stop(app)
        shown = nil
    }

    private func graph(_ id: String?) -> WBElement? {
        guard let id, let el = store.getElement(id), el.graph != nil else { return nil }
        return el
    }

    /// The graph the panel is for, or nil.
    func target() -> WBElement? {
        // Not on a view-only board (store.readOnly): every change would be refused.
        if store.readOnly || store.mode == .export || store.tool != .select || store.editingId != nil || store.selection.count != 1 { return nil }
        guard let el = graph(store.selection.first), !el.locked else { return nil }
        return el
    }

    // MARK: Changing the graph

    func apply(_ id: String, _ patch: GraphPatch) {
        guard let el = graph(id), !el.locked else { return }
        // Entering the same thing again must not become an undo step.
        let next = patch.applied(to: el)
        guard next.graph != el.graph else { return }
        if let params = patch.params, written != nil, el.graph?.params == written { written = params }
        store.updateElements([next])
    }

    func commit() {
        // Never in the middle of a gesture on the board: that one commits itself.
        if app.tools?.isBusy() != true { store.commit() }
    }

    /// Apply and record as one undo step.
    private func change(_ id: String, _ patch: GraphPatch) {
        apply(id, patch)
        commit()
    }

    /// Runs with the graph of the panel, after what is being typed was taken.
    private func act(_ body: (WBElement, GraphContent) -> Void) {
        focus.commit()
        if let el = graph(shown?.id), let g = el.graph { body(el, g) }
        render()
    }

    /// Replace the curves, adding and dropping sliders to match.
    private func setCurves(_ el: WBElement, _ curves: [GraphCurve]) {
        change(el.id, GraphPatch(params: GraphModel.syncParams(curves, el.graph?.params ?? []), curves: curves))
    }

    func setTitle(_ id: String, _ text: String) {
        guard let g = graph(id)?.graph, text != g.title else { return }
        change(id, GraphPatch(title: Self.cut(text, Serialize.graphLimits.labelChars)))
        schedule()
    }

    /// The first `max` UTF-16 units, never half a character.
    static func cut(_ text: String, _ max: Int) -> String {
        if text.utf16.count <= max { return text }
        var out = ""
        for c in text { if out.utf16.count + String(c).utf16.count > max { break } else { out.append(c) } }
        return out
    }

    /// Which curve somebody is typing in, whatever others add and remove around it meanwhile.
    struct CurveRef: Equatable {
        let id: String
        let index: Int
        let count: Int
        let curve: GraphCurve
    }

    func curveRef(_ index: Int) -> CurveRef? {
        guard let id = shown?.id, let curves = graph(id)?.graph?.curves, curves.indices.contains(index) else { return nil }
        return CurveRef(id: id, index: index, count: curves.count, curve: curves[index])
    }

    private func find(_ ref: CurveRef) -> Int? {
        guard let curves = graph(ref.id)?.graph?.curves else { return nil }
        if curves.indices.contains(ref.index), curves[ref.index] == ref.curve || curves.count == ref.count { return ref.index }
        return curves.firstIndex(of: ref.curve) ?? curves.firstIndex { $0.color == ref.curve.color && $0.kind == ref.curve.kind }
    }

    /// A committed expression.
    func setLine(_ ref: CurveRef, _ text: String) {
        defer { schedule() }
        guard let el = graph(ref.id), let g = el.graph, let index = find(ref), text != GraphModel.curveToLine(g.curves[index]) else { return }
        var curves = g.curves
        curves[index] = GraphModel.curveFromLine(g.curves[index], text, g.params.map(\.name))
        setCurves(el, curves)
    }

    enum Bound { case tMin, tMax }

    static func boundText(_ c: GraphCurve, _ bound: Bound) -> String {
        let v = c.tMin == c.tMax ? (bound == .tMin ? 0 : GraphModel.twoPi) : bound == .tMin ? c.tMin : c.tMax
        return abs(v - GraphModel.twoPi) < 1e-9 ? "2π" : GraphModel.formatNumber(v)
    }

    func setBound(_ ref: CurveRef, _ bound: Bound, _ text: String) {
        defer { schedule() }
        guard let el = graph(ref.id), let g = el.graph, let index = find(ref), let value = GraphModel.parseNumber(text) else { return }
        var curves = g.curves
        if curves[index].tMin == curves[index].tMax { (curves[index].tMin, curves[index].tMax) = (0, GraphModel.twoPi) }
        if bound == .tMin { curves[index].tMin = value } else { curves[index].tMax = value }
        setCurves(el, curves)
    }

    func nextColor(_ index: Int) {
        act { el, g in
            guard g.curves.indices.contains(index) else { return }
            var curves = g.curves
            let at = GraphModel.curveColors.firstIndex(of: curves[index].color) ?? -1
            curves[index].color = GraphModel.curveColors[(at + 1) % GraphModel.curveColors.count]
            setCurves(el, curves)
        }
    }

    func removeCurve(_ index: Int) {
        act { el, g in
            guard g.curves.indices.contains(index) else { return }
            var curves = g.curves
            curves.remove(at: index)
            setCurves(el, curves)
            let next = min(index, curves.count - 1)
            if next >= 0 { focus.take(.expr(next)) }
        }
    }

    var canAdd: Bool { (shown?.curves.count ?? 0) < Serialize.graphLimits.curves }

    func addCurve() {
        act { el, g in
            guard g.curves.count < Serialize.graphLimits.curves else { return }
            change(el.id, GraphPatch(curves: g.curves + [GraphModel.newCurve(g.curves)]))
            focus.take(.expr(g.curves.count))
        }
    }

    // MARK: Sliders

    enum ParamField: String { case value, min, max, step }

    /// Change one slider; the value stays inside its range. A new bound moves the value (not the other way round); a new
    /// value widens the range.
    func setParam(_ id: String, _ name: String, _ field: ParamField, _ v: Double) {
        guard let el = graph(id), let g = el.graph else { return }
        let next = GraphModel.syncParams(g.curves, g.params).map { p in
            if p.name != name { return p }
            var m = GraphModel.cleanParam(p)
            switch field {
            case .value: m.value = v
            case .min:
                m.min = v
                if m.max <= m.min { m.max = m.min + 10 }
            case .max:
                m.max = v
                if m.min >= m.max { m.min = m.max - 10 }
            case .step: m.step = v
            }
            if field != .value { m.value = min(m.max, max(m.min, m.value)) }
            return GraphModel.cleanParam(m)
        }
        // Nothing changed: do not even write the fitted axes down.
        if next == g.params { return }
        if field == .value { runs[name]?.at = v }
        apply(id, GraphOps.setParams(el, next))
    }

    /// A number typed into a field of a slider.
    func enter(_ id: String, _ name: String, _ field: ParamField, _ text: String) {
        defer { schedule() }
        guard let v = GraphModel.parseNumber(text), field != .step || v >= 0 else { return }
        setParam(id, name, field, v)
        commit()
    }

    func toggleRange(_ name: String) {
        if openRanges.remove(name) == nil { openRanges.insert(name) }
    }

    // MARK: Animation

    func togglePlay(_ name: String) {
        focus.commit()
        if playing.contains(name) { stop(name) } else { play(name) }
    }

    private func play(_ name: String) {
        guard var el = graph(shown?.id), var g = el.graph else { return }
        let params = GraphModel.syncParams(g.curves, g.params)
        if params != g.params {
            apply(el.id, GraphPatch(params: params))
            guard let now = graph(el.id), let content = now.graph else { return }
            (el, g) = (now, content)
        }
        guard let p = g.params.first(where: { $0.name == name }) else { return }
        written = g.params
        runs[name] = Run(dir: p.value >= GraphModel.cleanParam(p).max ? -1 : 1, at: p.value)
        playing = Set(runs.keys)
        if link == nil {
            lastTick = CACurrentMediaTime()
            link = (app.canvasView?.window ?? NSApp?.mainWindow)?.displayLink(target: TickTarget(self), selector: #selector(TickTarget.tick(_:)))
            link?.add(to: .main, forMode: .common)
        }
    }

    @MainActor private final class TickTarget: NSObject {
        weak var model: GraphEditorModel?
        init(_ model: GraphEditorModel) { self.model = model }
        @objc func tick(_ link: CADisplayLink) { model?.tick(link.targetTimestamp) }
    }

    private func stop(_ name: String) {
        if runs.count == 1, runs[name] != nil { return stopAll() }
        runs[name] = nil
        playing = Set(runs.keys)
    }

    private func stopAll() {
        if runs.isEmpty { return }
        runs = [:]
        playing = []
        link?.invalidate()
        link = nil
        written = nil
        commit()
        schedule()
    }

    /// One picture of the animation. `now`: seconds.
    func tick(_ now: Double) {
        guard !runs.isEmpty else { return }
        guard let el = graph(shown?.id), let g = el.graph, g.params == written else { return stopAll() }
        let dt = min(0.1, max(0, now - lastTick))
        lastTick = now
        if app.tools?.isBusy() == true { return }
        var moved = false
        let next = g.params.map { p -> GraphParam in
            guard var run = runs[p.name] else { return p }
            var c = GraphModel.cleanParam(p)
            run.at += run.dir * ((c.max - c.min) / Self.sweepS) * dt
            if run.at >= c.max {
                run = Run(dir: -1, at: c.max)
            } else if run.at <= c.min {
                run = Run(dir: 1, at: c.min)
            }
            runs[p.name] = run
            let snapped = c.step > 0 ? min(c.max, c.min + ((run.at - c.min) / c.step + 0.5).rounded(.down) * c.step) : run.at
            let value = GraphNumber.rounded(snapped, precision: 12)
            if value == p.value { return p }
            moved = true
            c.value = value
            return c
        }
        if moved { apply(el.id, GraphOps.setParams(el, next)) }
    }

    // MARK: The view

    func zoom(_ factor: Double) { act { el, _ in change(el.id, GraphOps.zoomGraph(el, factor)) } }
    func square() { act { el, _ in change(el.id, GraphOps.squareGraph(el)) } }
    func resetView() {
        act { el, _ in
            let plain = Elements.defaultGraphContent()
            let home = homes[el.id] ?? View(window: plain.window, yaw: plain.yaw, pitch: plain.pitch)
            change(el.id, GraphPatch(window: home.window, yaw: home.yaw, pitch: home.pitch))
        }
    }

    func toggleExplore() {
        focus.commit()
        if interaction.id != nil { interaction.leave() } else if let id = shown?.id { interaction.enter(id) }
    }

    /// For the tools: a double click on a graph, or Return with one selected.
    func explore(_ id: String) -> Bool {
        // Exploring moves the graph's window, which is a change of the board.
        guard let el = graph(id), !el.locked, !store.readOnly else { return false }
        render()
        interaction.enter(id)
        return interaction.id == id
    }

    func toggleCollapsed() {
        focus.commit()
        collapsed.toggle()
        schedule()
    }

    /// One of the buttons at the bottom: reorder, duplicate, lock, delete.
    func perform(_ body: (Actions) -> Void) {
        focus.commit()
        body(app.actions)
    }

    // MARK: Keeping up

    func schedule() {
        if queued { return }
        queued = true
        DispatchQueue.main.async { [weak self] in
            guard let self, self.queued else { return }
            self.render()
        }
    }

    /// Brings the panel and the interact layer up to date with the store.
    func render() {
        queued = false
        let el = disposed ? nil : target()
        interaction.sync()
        if exploring != (interaction.id != nil) { exploring = interaction.id != nil }
        guard let el, let g = el.graph else {
            stopAll()
            if shown != nil {
                // What is being typed is taken, as when the field loses the focus.
                focus.commit()
                shown = nil
            }
            removeMonitor()
            return
        }
        if let shown, shown.id != el.id {
            focus.commit()
            stopAll()
        }
        if homes[el.id] == nil { homes[el.id] = View(window: g.window, yaw: g.yaw, pitch: g.pitch) }
        let next = Shown(
            id: el.id, title: g.title, curves: g.curves, params: GraphModel.syncParams(g.curves, g.params), threeD: GraphScene.is3D(g.curves), theme: store.theme)
        if next != shown { shown = next }
        addMonitor()
        place(el)
        // Its page takes a moment.
        app.equationField.load()
    }

    /// Dock the panel on the side of the window where it covers less of the graph.
    private func place(_ el: WBElement) {
        if pressedInPanel { return }
        let xs = Elements.elementCorners(el).map { ($0.x - store.camera.x) * store.camera.z }
        guard let lo = xs.min(), let hi = xs.max() else { return }
        func covered(_ from: Double) -> Double { max(0, min(hi, from + Self.panelPx) - max(lo, from)) }
        let left = covered(Self.gapPx)
        let right = covered(store.viewport.w - Self.gapPx - Self.panelPx)
        let dock = left > 0 && right < left
        if dock != dockRight { dockRight = dock }
    }

    // MARK: Presses

    private func onPanel(_ windowPoint: NSPoint) -> Bool {
        guard let piece = app.chrome.pieces[GraphEditorPanel.chromeId], let canvas = app.canvasView else { return false }
        return piece.frame.cg.contains(canvas.convert(windowPoint, from: nil))
    }

    private func addMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .leftMouseUp, .rightMouseUp, .keyDown]) { [weak self] event in
            guard let self, let window = self.app.canvasView?.window, event.window === window else { return event }
            switch event.type {
            case .keyDown: return self.key(event) ? nil : event
            case .leftMouseDown, .rightMouseDown: self.pressed(event)
            default: self.released()
            }
            return event
        }
    }

    private func removeMonitor() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        pressedInPanel = false
    }

    func pressed(_ event: NSEvent) {
        pressedInPanel = onPanel(event.locationInWindow)
        // A press elsewhere: what is being typed is taken first.
        if !pressedInPanel { focus.leave() }
    }

    /// The "edit text" key (Return) on a selected graph explores it.
    func key(_ event: NSEvent) -> Bool {
        guard let canvas = app.canvasView, let window = canvas.window, [canvas, window, window.contentView].contains(where: { $0 === window.firstResponder }),
            !app.window.hasModal, Keymap.matchBinding(KeyLike(event), Keymap.currentBindings())?.id == .editText, let el = target()
        else { return false }
        interaction.enter(el.id)
        return true
    }

    func released() {
        guard pressedInPanel else { return }
        pressedInPanel = false
        schedule()
    }
}

/// Which field of the panel has the keyboard, and where Tab goes. The fields are AppKit views; each says which stop it is.
@MainActor final class GraphFocus {
    enum Stop: Hashable {
        case title, expr(Int), tMin(Int), tMax(Int), value(String), slider(String), min(String), max(String), step(String)
    }

    @MainActor protocol Field: NSView {
        var stop: Stop { get }
        /// Take what was typed so far; it goes on having the keyboard.
        func take()
        func takeKeys()
    }

    weak var app: BoardApp?
    private struct Weak { weak var view: (any Field)? }
    private var fields: [Stop: Weak] = [:]
    private var wanted: Stop?
    /// The field being typed in (it, or a view inside it, is the first responder).
    weak var active: (any Field)?

    func add(_ field: any Field) {
        fields[field.stop] = Weak(view: field)
        if wanted == field.stop { DispatchQueue.main.async { [weak self] in self?.settle() } }
    }

    func remove(_ field: any Field) {
        if fields[field.stop]?.view === field { fields[field.stop] = nil }
        if active === field { active = nil }
    }

    /// Focus this stop, as soon as its field is there.
    func take(_ stop: Stop) {
        wanted = stop
        DispatchQueue.main.async { [weak self] in self?.settle() }
    }

    private func settle() {
        guard let stop = wanted, let view = fields[stop]?.view, view.window != nil else { return }
        wanted = nil
        view.takeKeys()
        view.scrollToVisible(view.bounds)
    }

    /// Take what is being typed; the keyboard stays.
    func commit() { active?.take() }

    /// Take what is being typed and give the keyboard to the board.
    func leave() {
        guard let active, let window = active.window else { return }
        active.take()
        window.makeFirstResponder(app?.canvasView)
    }

    /// Tab from one field to the next, round and round. False: the system's own order goes (Full Keyboard Access).
    func next(after stop: Stop, backwards: Bool) -> Bool {
        if NSApp?.isFullKeyboardAccessEnabled == true { return false }
        let order = fields.values.compactMap(\.view).filter { $0.window != nil && !$0.isHiddenOrHasHiddenAncestor }.sorted {
            let a = $0.convert($0.bounds, to: nil), b = $1.convert($1.bounds, to: nil)
            return abs(a.midY - b.midY) > 4 ? a.midY > b.midY : a.minX < b.minX
        }
        guard let i = order.firstIndex(where: { $0.stop == stop }), order.count > 1 else { return false }
        let next = order[(i + (backwards ? order.count - 1 : 1)) % order.count]
        next.takeKeys()
        next.scrollToVisible(next.bounds)
        return true
    }
}

extension GraphFocus.Field {
    func takeKeys() { window?.makeFirstResponder(self) }
}
