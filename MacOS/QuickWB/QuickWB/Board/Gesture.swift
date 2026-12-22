import Foundation

/// What a pen says about itself at one moment.
struct PenReading: Equatable, Sendable {
    /// 0 ... 1.
    var pressure: Double
    /// Lean from upright, radians (0 ... a little under 90 degrees).
    var lean = 0.0
    /// The way the pen's upper end leans, radians in screen coordinates (0 = right, clockwise: y grows downwards).
    var azimuth = 0.0
}

/// One position on the way of the pointer.
struct PointerPoint: Equatable, Sendable {
    var screen: Point
    /// Seconds since the Mac started.
    var time = 0.0
    /// Nil for a mouse or trackpad.
    var pen: PenReading?
}

/// One pointer sample (src/tools/gesture.ts), already converted to canvas points and world units.
struct PointerSample: Sendable {
    var screen: Point
    var world: Point
    var shift = false
    var alt = false
    /// Everything since the last sample, oldest first, ending at `screen`. Empty when only a modifier changed.
    var coalesced: [PointerPoint]

    var isPen: Bool { coalesced.last?.pen != nil }
}

/// One interaction from the press to the release.
@MainActor protocol Gesture: AnyObject {
    func move(_ p: PointerSample)
    func up(_ p: PointerSample)
    /// Undo every transient change of this gesture.
    func cancel()
    /// Cursor while this gesture runs (nil = keep the tool's).
    var cursor: BoardCursor? { get }
}

extension Gesture {
    var cursor: BoardCursor? { nil }
}

@MainActor struct ToolContext {
    unowned let app: BoardApp
    var store: Store { app.store }
    let hooks: ToolHooks
}

/// What the tools ask of other parts of the board.
@MainActor final class ToolHooks {
    /// A double click on a graph: work it (src/graph/bus.ts requestGraphInteract).
    var graphInteract: ((String) -> Void)?
    var now: () -> Double = { ProcessInfo.processInfo.systemUptime }
    /// Calls back with every frame of the screen until the returned function is called (the canvas).
    var frames: ((@escaping () -> Void) -> () -> Void)?

    func everyFrame(_ call: @escaping () -> Void) -> () -> Void { frames?(call) ?? {} }
}

enum GestureLimits {
    static let clickPx = 3.0
    static let createMinPx = 4.0
    static let hitPx = 6.0

    /// A press that moved less than `px` is a click. The tip of a pen slides on the glass when it taps, and the points of a
    /// tablet's display are small.
    static func isClick(_ start: PointerSample, _ s: PointerSample, _ px: Double = clickPx) -> Bool {
        Geometry.distance(s.screen, start.screen) < (start.isPen ? 2 * px : px)
    }
}

/// A gesture that ignores movement and runs `onUp` on release (taps, double clicks).
@MainActor final class TapGesture: Gesture {
    private let onUp: (PointerSample) -> Void
    init(_ onUp: @escaping (PointerSample) -> Void) { self.onUp = onUp }
    func move(_ p: PointerSample) {}
    func up(_ p: PointerSample) { onUp(p) }
    func cancel() {}
}

@MainActor enum Creation {
    /// Add a freshly created element as one undo step; unless the tool is locked, return to the select tool and select
    /// it. The tool and selection are set BEFORE commit() so the history step records the new element as selected
    /// (undoing a later edit / redoing the creation selects it again). setTool first: switching to a non-select tool
    /// clears the selection. With a locked tool nothing gets selected, except while `edit` puts the element into text
    /// editing.
    static func finish(_ store: Store, _ el: WBElement, edit: Bool = false) {
        let select = !store.toolLocked
        if select { store.setTool(.select) }
        store.addElements([el], select: select)
        store.commit()
        if edit { store.setEditing(el.id) }
    }
}
