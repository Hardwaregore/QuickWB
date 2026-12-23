import Foundation

/// Pen, pencil and highlighter: points collect in overlay.draft; the release simplifies them, adds the stroke and commits.
/// A tap leaves a dot. The tool stays active and nothing gets selected. Only the pencil has a `model`: its strokes follow
/// the pressure and tilt of a tablet's pen.
@MainActor final class PenGesture: Gesture {
    private static let simplifyPx = 0.4
    /// Off for the tests that compare each step with the web app, which takes a mouse's points as they are.
    static var smoothsMouse = true

    private let store: Store
    private let z: Double
    private let style: Style
    private let highlighter: Bool
    private var points: [Point]
    private var last: Point
    /// Records pressure and tilt: a tablet's pen with the pencil.
    private var stroke: PenStroke?
    /// Takes the steps out of what a mouse reports.
    private var mouse: MouseStroke?

    init(_ ctx: ToolContext, _ p: PointerSample, _ tool: ToolId, model: PenModel?) {
        store = ctx.store
        highlighter = tool == .highlighter
        z = store.camera.z
        style = Elements.styleForTool(store.prefs, z, tool)
        points = [p.world]
        last = p.screen
        if style.dash == .solid, let model, model.pressure || model.tilt, let first = p.coalesced.last, let pen = first.pen {
            var s = PenStroke(model, strokePx: store.prefs.strokeWidth)
            s.add(p.screen, pen, first.time)
            stroke = s
        } else if !p.isPen, Self.smoothsMouse {
            var s = MouseStroke(zoom: z)
            s.add(p.world, screen: p.screen)
            mouse = s
        }
        show()
    }

    private func show() {
        let widths = stroke.flatMap { $0.varies ? $0.drafted : nil }
        store.setOverlay { $0.draft = Elements.createPath(points, style, highlighter, widths: widths) }
    }

    /// True when the picture changed.
    private func take(_ s: PointerSample) -> Bool {
        let cam = store.camera
        var changed = false
        for p in s.coalesced {
            let at = p.screen
            guard at.x.isFinite, at.y.isFinite else { continue }
            if stroke != nil {
                // (No pen: the mouse finishes a stroke whose pen is gone.)
                guard let pen = p.pen else { continue }
                changed = true
                if stroke?.add(at, pen, p.time) != true { continue }
            } else if Geometry.distance(at, last) < PenStroke.minStep {
                continue
            }
            let world = CameraMath.screenToWorld(cam, at)
            points.append(world)
            mouse?.add(world, screen: at)
            last = at
            changed = true
        }
        if changed, let mouse { points = mouse.points }
        return changed
    }

    func move(_ s: PointerSample) {
        if take(s) { show() }
    }

    func up(_ s: PointerSample) {
        // The web takes the points of moves only. A pen's last report before it lifts is part of the stroke.
        if stroke != nil { _ = take(s) }
        let el: WBElement
        if let stroke, stroke.varies {
            let kept = stroke.stored(points, zoom: z, strokeWidth: style.strokeWidth)
            el = Elements.createPath(kept.points, style, highlighter, widths: kept.widths)
        } else {
            if mouse != nil {
                mouse?.finish()
                points = mouse?.points ?? points
            }
            el = Elements.createPath(Geometry.simplifyPoints(points, Self.simplifyPx / z), style, highlighter)
        }
        store.setOverlay { $0.draft = nil }
        store.addElements([el])
        store.commit()
    }

    func cancel() { store.setOverlay { $0.draft = nil } }
}

/// Removes DRAWN content only: every erasable element touched by the swept segment joins overlay.erasing, with a short
/// fading trail. The release removes them and commits.
@MainActor final class EraserGesture: Gesture {
    private static let reachPx = 8.0
    private static let trailTime = 0.18

    private let store: Store
    private let now: () -> Double
    private var trail: [(p: Point, t: Double)] = []
    private var erasing = Set<String>()
    private var prev: Point
    private var stopTicking: (() -> Void)?

    init(_ ctx: ToolContext, _ p: PointerSample) {
        store = ctx.store
        now = ctx.hooks.now
        prev = p.world
        trail.append((p.world, now()))
        sweep(p.world, p.world)
        showTrail()
        stopTicking = ctx.hooks.everyFrame { [weak self] in self?.showTrail() }
    }

    private func sweep(_ a: Point, _ b: Point) {
        let tol = Self.reachPx / store.camera.z
        for el in store.elements where !erasing.contains(el.id) && Elements.isErasable(el) && Elements.segmentHitsElement(el, a, b, tol) {
            erasing.insert(el.id)
        }
    }

    private func showTrail() {
        let t = now()
        // Always keep the newest point so the trail never fully vanishes under a resting pointer.
        let kept = trail.enumerated().filter { $0.offset == trail.count - 1 || t - $0.element.t < Self.trailTime }.map(\.element)
        let same = kept.count == trail.count && store.overlay.eraserTrail?.count == kept.count && store.overlay.erasing == erasing
        trail = kept
        if same { return }
        store.setOverlay {
            $0.eraserTrail = kept.map(\.p)
            $0.erasing = erasing
        }
    }

    private func stop() {
        stopTicking?()
        stopTicking = nil
        store.setOverlay {
            $0.eraserTrail = nil
            $0.erasing = []
        }
    }

    func move(_ s: PointerSample) {
        // Every position on the way, or a quick sweep would cut its corners.
        let cam = store.camera
        for p in s.coalesced.dropLast() { step(CameraMath.screenToWorld(cam, p.screen)) }
        step(s.world)
        showTrail()
    }

    private func step(_ to: Point) {
        guard to.x.isFinite, to.y.isFinite else { return }
        sweep(prev, to)
        prev = to
        trail.append((to, now()))
    }

    func up(_ s: PointerSample) {
        let ids = erasing
        stop()
        if ids.isEmpty { return }
        store.removeElements(ids)
        store.commit()
    }

    func cancel() { stop() }
}

@MainActor final class ShapeGesture: Gesture {
    private static let noteDefaultPx = 200.0

    private let store: Store
    private let kind: ShapeKind
    private let z: Double
    private let start: PointerSample
    private let base: WBElement
    private var draft: WBElement?

    init(_ ctx: ToolContext, _ p: PointerSample, _ kind: ShapeKind, _ tool: ToolId) {
        store = ctx.store
        self.kind = kind
        z = store.camera.z
        start = p
        base = Elements.createShape(kind, Rect(x: p.world.x, y: p.world.y, w: 0, h: 0), Elements.styleForTool(store.prefs, z, tool))
    }

    private func placed(_ r: Rect) -> WBElement {
        base.with {
            $0.x = r.x
            $0.y = r.y
            $0.w = r.w
            $0.h = r.h
        }
    }

    func move(_ s: PointerSample) {
        let el = placed(ToolMath.dragRect(start.world, s.world, square: s.shift, fromCenter: s.alt))
        draft = el
        store.setOverlay { $0.draft = el }
    }

    func up(_ s: PointerSample) {
        move(s)
        store.setOverlay { $0.draft = nil }
        if !GestureLimits.isClick(start, s, GestureLimits.createMinPx), let draft, draft.w > 0, draft.h > 0 {
            Creation.finish(store, draft, edit: kind == .note)
        } else if kind == .note {
            let size = Self.noteDefaultPx / z
            Creation.finish(store, placed(Rect(x: start.world.x - size / 2, y: start.world.y - size / 2, w: size, h: size)), edit: true)
        }
    }

    func cancel() { store.setOverlay { $0.draft = nil } }
}

@MainActor final class LineGesture: Gesture {
    private let store: Store
    private let style: Style
    private let start: PointerSample
    private var draft: WBElement?

    init(_ ctx: ToolContext, _ p: PointerSample, _ tool: ToolId) {
        store = ctx.store
        style = Elements.styleForTool(store.prefs, store.camera.z, tool)
        start = p
    }

    func move(_ s: PointerSample) {
        let el = Elements.createLine(start.world, s.shift ? ToolMath.snapToAngle(start.world, s.world) : s.world, style)
        draft = el
        store.setOverlay { $0.draft = el }
    }

    func up(_ s: PointerSample) {
        move(s)
        store.setOverlay { $0.draft = nil }
        if let draft, !GestureLimits.isClick(start, s, GestureLimits.createMinPx) { Creation.finish(store, draft) }
    }

    func cancel() { store.setOverlay { $0.draft = nil } }
}

@MainActor enum DrawTools {
    /// Elements whose text the text tool / double click edits.
    static func isTextEditable(_ el: WBElement, labelledOnly: Bool) -> Bool {
        switch el.content {
        case .text, .shape(.note, _): return true
        case .shape(_, let text): return !labelledOnly || !text.isEmpty
        default: return false
        }
    }

    /// Topmost unlocked rect / ellipse / diamond whose interior contains `world`, even when unfilled (hit testing only
    /// finds the outline of those), so text typed "inside" a hollow shape becomes its label.
    static func labelTargetAt(_ store: Store, _ world: Point) -> WBElement? {
        store.elements.last { el in
            guard !el.locked, let kind = el.shapeKind, kind != .note else { return false }
            return Elements.elementContainsPoint(el, world)
        }
    }

    /// Add an empty text element (not committed: the text editor commits or removes it) roughly vertically centred on
    /// `world`, and start editing it.
    static func startNewText(_ store: Store, _ world: Point, _ style: Style? = nil) {
        let st = style ?? Elements.styleForTool(store.prefs, store.camera.z, .text)
        let el = Elements.createText(Point(world.x, world.y - (st.fontSize * Constants.lineHeight) / 2), "", st)
        store.addElements([el])
        if !store.toolLocked { store.setTool(.select) }
        store.setEditing(el.id)
    }

    /// Text tool. Acts on release.
    static func textGesture(_ ctx: ToolContext) -> Gesture {
        let store = ctx.store
        return TapGesture { s in
            let hit = Elements.hitTestAll(store.elements, s.world, GestureLimits.hitPx / store.camera.z) ?? labelTargetAt(store, s.world)
            if let hit, isTextEditable(hit, labelledOnly: false) {
                if !store.toolLocked { store.setTool(.select) }
                store.setEditing(hit.id)
                return
            }
            startNewText(store, s.world)
        }
    }

    /// `model`: what pressure and tilt do to the pencil; nil for a pointer without them.
    static func creationGesture(_ ctx: ToolContext, _ p: PointerSample, _ tool: ToolId, model: PenModel?) -> Gesture? {
        switch tool {
        case .pen, .highlighter: PenGesture(ctx, p, tool, model: nil)
        case .pencil: PenGesture(ctx, p, tool, model: model)
        case .eraser: EraserGesture(ctx, p)
        case .rect: ShapeGesture(ctx, p, .rect, tool)
        case .ellipse: ShapeGesture(ctx, p, .ellipse, tool)
        case .diamond: ShapeGesture(ctx, p, .diamond, tool)
        case .note: ShapeGesture(ctx, p, .note, tool)
        case .line, .arrow: LineGesture(ctx, p, tool)
        case .text: textGesture(ctx)
        case .select, .hand, .solve: nil
        }
    }
}
