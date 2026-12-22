import Foundation

/// Pure helpers for the tools (src/tools/math.ts).
enum ToolMath {
    /// 15 degrees.
    static let angleStep = Double.pi / 12

    /// Rect dragged from `start` to `cur`. square: equal sides (sign of each axis kept); fromCenter: `start` is the centre.
    static func dragRect(_ start: Point, _ cur: Point, square: Bool, fromCenter: Bool) -> Rect {
        var dx = cur.x - start.x
        var dy = cur.y - start.y
        if square {
            let s = max(abs(dx), abs(dy))
            dx = (dx < 0 ? -1 : 1) * s
            dy = (dy < 0 ? -1 : 1) * s
        }
        let a = fromCenter ? Point(start.x - dx, start.y - dy) : start
        return Geometry.rectFromPoints(a, Point(start.x + dx, start.y + dy))
    }

    /// `p` rotated around `anchor` so the direction anchor->p is a multiple of 15 degrees (length kept).
    static func snapToAngle(_ anchor: Point, _ p: Point) -> Point {
        let len = Geometry.distance(anchor, p)
        guard len > 0 else { return p }
        let a = Geometry.snapAngle(atan2(p.y - anchor.y, p.x - anchor.x), angleStep)
        return Point(anchor.x + cos(a) * len, anchor.y + sin(a) * len)
    }

    /// Keep only the dominant axis of a delta (Shift-drag).
    static func constrainAxis(_ dx: Double, _ dy: Double) -> (dx: Double, dy: Double) {
        abs(dx) >= abs(dy) ? (dx, 0) : (0, dy)
    }

    /// A wheel scroll of a document stops at its ends: past them the pointer would be over empty board and the next
    /// notch would zoom instead of scrolling back. `top` / `bottom` = screen y of the document's ends before the
    /// scroll; the result keeps the pointer within them and never scrolls the other way.
    static func clampDocumentScroll(_ dy: Double, _ pointerY: Double, _ top: Double, _ bottom: Double) -> Double {
        if dy > 0 { return max(0, min(dy, bottom - 1 - pointerY)) }
        if dy < 0 { return min(0, max(dy, top + 1 - pointerY)) }
        return 0
    }

    /// Most a single wheel event zooms, in units of 0.01 ln(z): exp(-0.18) = ~16.5 % per mouse notch.
    private static let wheelZoomCap = 18.0

    /// Zoom multiplier for a wheel delta in points: exp(-c * tanh(d / c) / 100). Small deltas map to ~exp(-d / 100);
    /// larger ones saturate smoothly so a mouse notch is ~15-16.5 %. Monotonic in d, < 1 for d > 0.
    static func wheelZoomFactor(_ delta: Double) -> Double {
        if !delta.isFinite || delta == 0 { return 1 }
        return exp((-wheelZoomCap * tanh(delta / wheelZoomCap)) / 100)
    }
}

enum WheelDevice: Sendable { case mouse, trackpad }

/// One scroll event. The deltas are in points with the sign of the web's: positive scrolls down and to the right.
struct WheelInput: Sendable {
    var dx: Double
    var dy: Double
    /// Known on a Mac: only fingers (a trackpad, a Magic Mouse) give a scroll phases.
    var device: WheelDevice
    /// A clicking wheel: the smallest step of one zooms as much as a notch should.
    var notched = false
    /// Seconds.
    var time: Double
    /// Pointer position, points.
    var x: Double
    var y: Double
    var shift = false
    /// Cmd or Ctrl held.
    var zoomKey = false
    /// The scroll runs on by itself after the fingers left: it goes on doing what it did.
    var momentum = false
}

enum WheelPlan: Equatable, Sendable {
    case zoom(delta: Double)
    case pan(dx: Double, dy: Double)
}

/// Turns scroll events into "zoom by this delta" or "pan by this scroll". It remembers the scroll in progress: its
/// device, and whether it started over a document, in which case it scrolls the document to its end, also across the
/// gaps between pages.
struct WheelRouter {
    /// Events closer together than this belong to one scroll and keep its reading.
    static let streamTime = 0.2
    /// A document scroll with a resting pointer stays one across slow wheel notches this far apart.
    static let documentCarry = 1.0
    private static let restingPx = 4.0
    /// Least zoom step of one mouse notch (macOS reports a slow notch as only a tenth of a line).
    static let notchPx = 40.0

    private var document = false
    private var last = -Double.infinity
    private var px = 0.0
    private var py = 0.0
    /// What the fingers did: zoom, or pan sideways because of Shift.
    private var glideZooms = false
    private var glideShift = false
    /// The last route() was a mouse wheel scrolling a document instead of zooming: see clampDocumentScroll.
    private(set) var wheelScrollsDocument = false

    mutating func route(_ e: WheelInput, _ mode: WheelMode, overDocument: () -> Bool) -> WheelPlan {
        let dx = e.dx.isFinite ? e.dx : 0
        let dy = e.dy.isFinite ? e.dy : 0
        wheelScrollsDocument = false
        if !e.momentum {
            glideZooms = e.zoomKey
            glideShift = e.shift
        }
        if glideZooms {
            // Zooming changes what is under the pointer: the next scroll is read afresh.
            last = -.infinity
            document = false
            return .zoom(delta: dy)
        }
        let gap = e.time - last
        if !(gap >= 0 && gap < Self.streamTime) {
            let resting = hypot(e.x - px, e.y - py) < Self.restingPx
            document = (document && resting && gap >= 0 && gap < Self.documentCarry) || overDocument()
        }
        last = e.time
        px = e.x
        py = e.y

        // Shift + vertical wheel scrolls sideways (for mice without a horizontal wheel).
        if glideShift { return dx == 0 ? .pan(dx: dy, dy: 0) : .pan(dx: dx, dy: dy) }

        let zooms = mode == .zoom || (mode == .auto && e.device == .mouse)
        wheelScrollsDocument = document && e.device == .mouse && mode != .pan
        if document || !zooms || !(abs(dy) > abs(dx)) { return .pan(dx: dx, dy: dy) }
        return .zoom(delta: e.notched ? (dy < 0 ? -1 : 1) * max(Self.notchPx, abs(dy)) : dy)
    }
}
