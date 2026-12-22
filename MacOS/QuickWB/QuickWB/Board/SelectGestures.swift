import Foundation

/// Select tool (src/tools/select.ts): what a press or the pointer over the board acts on. Shared by the gesture and the
/// hover cursor so both always agree.
@MainActor enum SelectTool {
    static let lineStraightenPx = 6.0

    enum PressTarget {
        case handle(Handle)
        case element(WBElement)
        case frame
        case none
    }

    /// Handles of the current selection (line handles for a single line), or none.
    static func selectionHandles(_ store: Store) -> [Handle] {
        if store.editingId != nil || store.mode == .export { return [] }
        let sel = store.selectedElements()
        if sel.count == 1, sel[0].type == .line { return Handles.lineHandles(sel[0], store.camera) }
        return Handles.selectionFrame(sel).map { Handles.frameHandles($0, store.camera) } ?? []
    }

    /// Topmost unlocked element under a world point (6 point tolerance), or nil.
    static func hitElement(_ store: Store, _ world: Point) -> WBElement? {
        Elements.hitTestAll(store.elements, world, GestureLimits.hitPx / store.camera.z)
    }

    /// Frame of the selection when pressing inside it drags it (any selection except a single line, whose box is mostly
    /// empty).
    private static func draggableFrame(_ sel: [WBElement]) -> SelectionFrame? {
        sel.count > 1 || (sel.count == 1 && sel[0].type != .line) ? Handles.selectionFrame(sel) : nil
    }

    /// Handles win, except on a selection that is small on screen (isSmallFrame): there the resize handles cover much of
    /// it, so a press inside the frame, or on a selected element under an edge handle, moves the selection instead.
    /// Corner handles stay grabbable from outside the frame. A single line short on screen has no bend handle and smaller
    /// end handles (lineHandles / lineHandleRadius), so pressing its middle drags it.
    static func pressTarget(_ store: Store, _ screen: Point, _ world: Point) -> PressTarget {
        let sel = store.selectedElements()
        let line = sel.count == 1 && sel[0].type == .line ? sel[0] : nil
        let radius = line.map { Handles.lineHandleRadius($0, store.camera) } ?? Handles.handleHitRadius
        let handle = Handles.hitHandle(selectionHandles(store), screen, radius)
        let hit = hitElement(store, world)
        let frame = draggableFrame(sel)
        let inFrame = frame.map { Geometry.pointInPolygon(world, Handles.frameCorners($0)) } ?? false
        if let handle {
            var bodyWins = false
            if let dir = Elements.handleDirection(handle.id), let frame, Handles.isSmallFrame(frame, store.camera) {
                let onSelected = hit.map { store.selection.contains($0.id) } ?? false
                bodyWins = inFrame || ((dir.x == 0 || dir.y == 0) && onSelected)
            }
            if !bodyWins { return .handle(handle) }
        }
        if let hit { return .element(hit) }
        return inFrame ? .frame : .none
    }

    /// Hover cursor for the select tool.
    static func cursor(_ store: Store, _ screen: Point, _ world: Point) -> (cursor: BoardCursor, hoverId: String?) {
        switch pressTarget(store, screen, world) {
        case .handle(let h): (BoardCursor(h, rotation: rotation(store)), nil)
        case .element(let el): (.init(.move), el.id)
        case .frame: (.init(.move), nil)
        case .none: (.init(.default), nil)
        }
    }

    static func rotation(_ store: Store) -> Double { Handles.selectionFrame(store.selectedElements())?.rotation ?? 0 }

    static func gesture(_ ctx: ToolContext, _ p: PointerSample, isDouble: Bool) -> Gesture? {
        let store = ctx.store
        if isDouble { return doubleClick(ctx) }
        switch pressTarget(store, p.screen, p.world) {
        case .handle(let handle):
            let sel = store.selectedElements()
            switch handle.id {
            case .rotate:
                return Handles.selectionFrame(sel).map { RotateGesture(store, p, sel, $0) }
            case .start, .end, .mid:
                guard sel.count == 1, sel[0].type == .line else { return nil }
                return LinePointGesture(store, p, sel[0], handle)
            default:
                return Handles.selectionFrame(sel).map { ResizeGesture(store, p, sel, $0, handle) }
            }
        case .element(let hit):
            let selected = store.selection.contains(hit.id)
            if p.shift {
                var next = store.selection
                if selected { next.remove(hit.id) } else { next.insert(hit.id) }
                store.setSelection(next)
                // Deselecting with Shift must not start dragging the rest.
                return selected ? TapGesture { _ in } : MoveGesture(store, p, clickSelect: nil)
            }
            if !selected { store.setSelection([hit.id]) }
            return MoveGesture(store, p, clickSelect: selected && store.selection.count > 1 ? hit.id : nil)
        case .frame:
            // Inside the frame of the selection (also a single hollow shape or stroke): drag it.
            return MoveGesture(store, p, clickSelect: nil)
        case .none:
            return MarqueeGesture(store, p)
        }
    }

    private static func doubleClick(_ ctx: ToolContext) -> Gesture {
        let store = ctx.store
        return TapGesture { s in
            guard let hit = hitElement(store, s.world) ?? DrawTools.labelTargetAt(store, s.world) else {
                return DrawTools.startNewText(store, s.world)
            }
            if hit.type == .file {
                ctx.app.actions.downloadFile(hit.id)
            } else if hit.type == .graph {
                store.setSelection([hit.id])
                ctx.hooks.graphInteract?(hit.id)
            } else if DrawTools.isTextEditable(hit, labelledOnly: false) {
                store.setEditing(hit.id)
            }
        }
    }
}

/// Pointer offset so a grabbed handle does not jump to the pointer.
@MainActor private func handleOffset(_ store: Store, _ handle: Handle, _ world: Point) -> Point {
    let hw = CameraMath.screenToWorld(store.camera, Point(handle.x, handle.y))
    return Point(hw.x - world.x, hw.y - world.y)
}

@MainActor private final class ResizeGesture: Gesture {
    private let store: Store
    private let originals: [WBElement]
    private let frame: SelectionFrame
    private let handle: Handle
    private let off: Point
    let cursor: BoardCursor?

    init(_ store: Store, _ p: PointerSample, _ originals: [WBElement], _ frame: SelectionFrame, _ handle: Handle) {
        self.store = store
        self.originals = originals
        self.frame = frame
        self.handle = handle
        off = handleOffset(store, handle, p.world)
        cursor = BoardCursor(handle, rotation: frame.rotation)
    }

    func move(_ s: PointerSample) {
        // Images keep their aspect unless Shift; text is always uniform (resizeElements); multi forces it.
        let keepAspect = originals.count == 1 && originals[0].type == .image ? !s.shift : s.shift
        let target = Point(s.world.x + off.x, s.world.y + off.y)
        store.updateElements(Elements.resizeElements(originals, frame, handle.id, target, keepAspect: keepAspect, fromCenter: s.alt).elements)
    }

    func up(_ s: PointerSample) { store.commit() }
    func cancel() { store.rollback() }
}

@MainActor private final class RotateGesture: Gesture {
    private let store: Store
    private let originals: [WBElement]
    private let frame: SelectionFrame
    private let center: Point
    private let start: Double
    private var turned = 0.0

    init(_ store: Store, _ p: PointerSample, _ originals: [WBElement], _ frame: SelectionFrame) {
        self.store = store
        self.originals = originals
        self.frame = frame
        center = Point(frame.cx, frame.cy)
        start = atan2(p.world.y - frame.cy, p.world.x - frame.cx)
    }

    func move(_ s: PointerSample) {
        var delta = atan2(s.world.y - center.y, s.world.x - center.x) - start
        guard delta.isFinite else { return }
        if s.shift { delta = Geometry.snapAngle(frame.rotation + delta, ToolMath.angleStep) - frame.rotation }
        turned = delta
        store.updateElements(Elements.rotateElements(originals, center, delta))
    }

    func up(_ s: PointerSample) { store.commit() }
    func cancel() { store.rollback() }
    var cursor: BoardCursor? { .rotate(frame.rotation + turned, active: true) }
}

@MainActor private final class LinePointGesture: Gesture {
    private let store: Store
    private let line: WBElement
    private let which: HandleId
    private let off: Point
    private let ends: (start: Point, end: Point, mid: Point?)

    init(_ store: Store, _ p: PointerSample, _ line: WBElement, _ handle: Handle) {
        self.store = store
        self.line = line
        which = handle.id
        off = handleOffset(store, handle, p.world)
        ends = Elements.lineEnds(line)
    }

    func move(_ s: PointerSample) {
        var target = Point(s.world.x + off.x, s.world.y + off.y)
        if s.shift, which != .mid { target = ToolMath.snapToAngle(which == .start ? ends.end : ends.start, target) }
        store.updateElements([Elements.moveLinePoint(line, which, target, SelectTool.lineStraightenPx / store.camera.z)])
    }

    func up(_ s: PointerSample) { store.commit() }
    func cancel() { store.rollback() }
    var cursor: BoardCursor? { .init(.move) }
}

/// Drag the current selection once the pointer moves past clickPx. With Alt the drag moves fresh clones instead.
/// `clickSelect`: id to reduce the selection to on a plain click (no drag).
@MainActor private final class MoveGesture: Gesture {
    private let store: Store
    private let start: PointerSample
    private let clickSelect: String?
    private let initialSelection: Set<String>
    private var originals: [WBElement]?

    init(_ store: Store, _ p: PointerSample, clickSelect: String?) {
        self.store = store
        start = p
        self.clickSelect = clickSelect
        initialSelection = store.selection
    }

    func move(_ s: PointerSample) {
        if originals == nil {
            if GestureLimits.isClick(start, s) { return }
            var els = store.selectedElements()
            if s.alt, !els.isEmpty {
                els = Elements.cloneElements(els, 0, 0)
                store.addElements(els, select: true)
            }
            originals = els
        }
        guard let originals else { return }
        var dx = s.world.x - start.world.x
        var dy = s.world.y - start.world.y
        if s.shift { (dx, dy) = ToolMath.constrainAxis(dx, dy) }
        guard dx.isFinite, dy.isFinite else { return }
        store.updateElements(originals.map { Elements.translateElement($0, dx, dy) })
    }

    func up(_ s: PointerSample) {
        if originals != nil { store.commit() } else if let clickSelect, !s.shift { store.setSelection([clickSelect]) }
    }

    func cancel() {
        store.rollback()
        store.setSelection(initialSelection.filter { store.getElement($0) != nil })
    }

    var cursor: BoardCursor? { originals == nil ? nil : .init(.move) }
}

@MainActor private final class MarqueeGesture: Gesture {
    private let store: Store
    private let start: PointerSample
    private let before: Set<String>
    private let base: Set<String>
    private var active = false

    init(_ store: Store, _ p: PointerSample) {
        self.store = store
        start = p
        before = store.selection
        base = p.shift ? before : []
        if !p.shift { store.setSelection([]) }
    }

    func move(_ s: PointerSample) {
        if !active, GestureLimits.isClick(start, s) { return }
        active = true
        let rect = Geometry.rectFromPoints(start.world, s.world)
        store.setOverlay { $0.marquee = rect }
        var next = base
        for el in store.elements where !el.locked && Elements.elementIntersectsRect(el, rect) { next.insert(el.id) }
        store.setSelection(next)
    }

    func up(_ s: PointerSample) { store.setOverlay { $0.marquee = nil } }

    func cancel() {
        store.setOverlay { $0.marquee = nil }
        store.setSelection(before)
    }
}
