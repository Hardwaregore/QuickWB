import Foundation

/// Export-mode crop interactions (src/tools/crop.ts): a crop handle resizes, a press inside moves, a drag outside makes
/// a new crop.
@MainActor final class CropGesture: Gesture {
    static let newCropMinPx = 8.0

    private enum Action {
        case resize(Rect, HandleId, off: Point)
        case move(Rect)
        case new
    }

    private let store: Store
    private let initial: Rect?
    private let start: PointerSample
    private let action: Action
    private var active = false
    let cursor: BoardCursor?

    private static func handleAt(_ store: Store, _ screen: Point) -> Handle? {
        store.crop.flatMap { Handles.hitHandle(Handles.cropHandles($0, store.camera), screen) }
    }

    static func cursorAt(_ store: Store, _ screen: Point, _ world: Point) -> BoardCursor {
        guard let crop = store.crop else { return .init(.crosshair) }
        if let h = handleAt(store, screen) { return BoardCursor(h, rotation: 0) }
        return .init(Geometry.rectContainsPoint(crop, world) ? .move : .crosshair)
    }

    init(_ ctx: ToolContext, _ p: PointerSample) {
        store = ctx.store
        initial = store.crop
        start = p
        cursor = Self.cursorAt(store, p.screen, p.world)
        if let initial, let h = Self.handleAt(store, p.screen) {
            let at = CameraMath.screenToWorld(store.camera, Point(h.x, h.y))
            action = .resize(initial, h.id, off: Point(at.x - p.world.x, at.y - p.world.y))
        } else if let initial, Geometry.rectContainsPoint(initial, p.world) {
            action = .move(initial)
        } else {
            action = .new
        }
    }

    func move(_ s: PointerSample) {
        switch action {
        case .resize(let from, let id, let off):
            store.setCrop(Handles.resizeCrop(from, id, Point(s.world.x + off.x, s.world.y + off.y)))
        case .move(let from):
            let dx = s.world.x - start.world.x
            let dy = s.world.y - start.world.y
            if dx.isFinite, dy.isFinite { store.setCrop(Rect(x: from.x + dx, y: from.y + dy, w: from.w, h: from.h)) }
        case .new:
            if !active, Geometry.distance(s.screen, start.screen) < Self.newCropMinPx { return }
            active = true
            store.setCrop(Geometry.rectFromPoints(start.world, s.world))
        }
    }

    func up(_ s: PointerSample) {
        guard case .new = action else { return }
        move(s)
        // A tiny crop is almost certainly a mis-click: keep the previous one.
        if abs(s.screen.x - start.screen.x) < Self.newCropMinPx || abs(s.screen.y - start.screen.y) < Self.newCropMinPx { cancel() }
    }

    func cancel() { store.setCrop(initial) }
}

@MainActor final class PanGesture: Gesture {
    private let store: Store
    private var last: Point

    init(_ ctx: ToolContext, _ p: PointerSample) {
        store = ctx.store
        last = p.screen
    }

    func move(_ s: PointerSample) {
        store.setCamera(CameraMath.panBy(store.camera, s.screen.x - last.x, s.screen.y - last.y))
        last = s.screen
    }

    func up(_ s: PointerSample) {}
    func cancel() {}
    var cursor: BoardCursor? { .init(.grabbing) }
}
