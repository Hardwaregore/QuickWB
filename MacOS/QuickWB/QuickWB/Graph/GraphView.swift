import Foundation

/// src/graph/view.ts: the geometry of a graph on the board: its drawing size, where the plot sits in it, the 3D
/// projection, and pan / zoom / rotate of the view.
///
/// A graph is drawn in "design units" in which its text is baseFontPx tall (style.fontSize in world units), so
/// zooming the board scales it like a picture while resizing the box gives the plot more room.
enum GraphView {
    static let baseFontPx = 13.0
    /// Half height of the 3D box (its x and y run from -1 to 1).
    static let boxZ = 0.75

    private static func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { min(hi, max(lo, v)) }

    struct Size: Equatable, Sendable {
        var w: Double
        var h: Double
    }

    /// The design size of an element; always finite and positive.
    static func designSize(_ el: WBElement) -> Size { designSize(el.w, el.h, el.style.fontSize) }

    static func designSize(_ boxW: Double, _ boxH: Double, _ fontSize: Double) -> Size {
        var w = (baseFontPx * boxW) / fontSize
        w = w.isFinite && w > 0 ? clamp(w, 120, 2400) : 480
        var h = (w * boxH) / boxW
        h = h.isFinite && h > 0 ? clamp(h, 1, 4800) : w * 0.75
        return Size(w: w, h: h)
    }

    struct Layout2D: Sendable {
        let plot: Rect
        let xTicks: [Double]
        let yTicks: [Double]
        let xStep: Double
        let yStep: Double
        let win: PlotWindow
        /// Graph -> design units.
        func px(_ x: Double) -> Double { plot.x + ((x - win.xMin) / (win.xMax - win.xMin)) * plot.w }
        func py(_ y: Double) -> Double { plot.y + plot.h - ((y - win.yMin) / (win.yMax - win.yMin)) * plot.h }
    }

    private static func stepOf(_ ticks: [Double], _ span: Double) -> Double { ticks.count > 1 ? ticks[1] - ticks[0] : span }

    static func layout2D(_ size: Size, _ hasTitle: Bool, _ win: PlotWindow) -> Layout2D {
        let top: Double = hasTitle ? 30 : 12
        let bottom = 24.0
        let plotH = max(1, size.h - top - bottom)
        let yTicks = Plot.niceTicks(win.yMin, win.yMax, clamp(GraphNumber.round(plotH / 45), 2, 10))
        let yStep = stepOf(yTicks, win.yMax - win.yMin)
        var chars = 1
        for t in yTicks { chars = max(chars, Plot.formatTick(t, yStep).utf16.count) }
        let left = min(Double(chars) * 6.4 + 12, size.w * 0.3)
        let plot = Rect(x: left, y: top, w: max(1, size.w - left - 14), h: plotH)
        let xTicks = Plot.niceTicks(win.xMin, win.xMax, clamp(GraphNumber.round(plot.w / 70), 2, 12))
        return Layout2D(plot: plot, xTicks: xTicks, yTicks: yTicks, xStep: stepOf(xTicks, win.xMax - win.xMin), yStep: yStep, win: win)
    }

    struct Projected: Equatable, Sendable {
        let x: Double
        let y: Double
        /// Larger is nearer to the viewer.
        let d: Double
    }

    /// Orthographic view of the box: turn by `yaw` about the z axis, then tilt the viewer `pitch` above the xy plane.
    /// Input is in box coordinates (x, y in [-1, 1], z in [-boxZ, boxZ]).
    struct Projector: Sendable {
        private let cx: Double
        private let cy: Double
        private let scale: Double
        private let ca: Double
        private let sa: Double
        private let cb: Double
        private let sb: Double

        fileprivate init(_ size: Size, _ hasTitle: Bool, _ yaw: Double, _ pitch: Double) {
            let top: Double = hasTitle ? 30 : 6
            let height = max(1, size.h - top)
            cx = size.w / 2
            cy = top + height / 2
            // Fixed scale: the box keeps its size while it turns.
            scale = max(1, min(size.w, height) / 3.3)
            let a = yaw.isFinite ? yaw : 0
            let b = pitch.isFinite ? clamp(pitch, -Double.pi / 2, Double.pi / 2) : 0
            ca = cos(a)
            sa = sin(a)
            cb = cos(b)
            sb = sin(b)
        }

        func callAsFunction(_ x: Double, _ y: Double, _ z: Double) -> Projected {
            let rx = x * ca - y * sa
            let ry = x * sa + y * ca
            return Projected(x: cx + rx * scale, y: cy - (z * cb + ry * sb) * scale, d: z * sb - ry * cb)
        }
    }

    static func projector(_ size: Size, _ hasTitle: Bool, _ yaw: Double, _ pitch: Double) -> Projector {
        Projector(size, hasTitle, yaw, pitch)
    }

    // MARK: - View changes

    private static let minSpan = 1e-6
    private static let maxSpan = 1e8
    private static let maxCentre = 1e9

    private static func tidy(_ v: Double) -> Double { GraphNumber.rounded(v, precision: 12) }

    /// [min, max] moved and scaled within what doubles (and the tick labels) can resolve.
    private static func range(_ min: Double, _ span: Double) -> (Double, Double) {
        let s = clamp(span.isFinite ? span : 20, minSpan, maxSpan)
        let centre = min + span / 2
        let c = clamp(centre.isFinite ? centre : 0, -maxCentre, maxCentre)
        // Far from the origin a tiny span cannot be told apart.
        let usable = max(s, abs(c) * 1e-8)
        return (tidy(c - usable / 2), tidy(c + usable / 2))
    }

    /// Move the view by a fraction of the plot: positive (dx, dy) = the picture was dragged right / down.
    static func panWindow(_ win: PlotWindow, _ dx: Double, _ dy: Double) -> PlotWindow {
        let sx = win.xMax - win.xMin
        let sy = win.yMax - win.yMin
        let x = range(win.xMin - dx * sx, sx)
        let y = range(win.yMin + dy * sy, sy)
        return PlotWindow(xMin: x.0, xMax: x.1, yMin: y.0, yMax: y.1)
    }

    /// Scale the ranges by `factor` (> 1 shows more) keeping the graph point at (ax, ay) -- fractions from the left and
    /// from the bottom -- where it is.
    static func zoomWindow(_ win: PlotWindow, _ factor: Double, _ ax: Double = 0.5, _ ay: Double = 0.5) -> PlotWindow {
        let f = factor.isFinite && factor > 0 ? factor : 1
        func axis(_ min: Double, _ max: Double, _ at: Double) -> (Double, Double) {
            let span = max - min
            let next = clamp(span * f, minSpan, maxSpan)
            return range(min + at * (span - next), next)
        }
        let x = axis(win.xMin, win.xMax, ax)
        let y = axis(win.yMin, win.yMax, ay)
        return PlotWindow(xMin: x.0, xMax: x.1, yMin: y.0, yMax: y.1)
    }

    /// The y range that gives both axes the same unit length on a plot of this size.
    static func squareWindow(_ win: PlotWindow, _ plot: Rect) -> PlotWindow {
        let span = ((win.xMax - win.xMin) / plot.w) * plot.h
        let y = range((win.yMin + win.yMax - span) / 2, span)
        return PlotWindow(xMin: win.xMin, xMax: win.xMax, yMin: y.0, yMax: y.1)
    }

    /// New view angles after a drag of (dx, dy) screen points: like turning the object with the pointer.
    static func rotateView(_ yaw: Double, _ pitch: Double, _ dx: Double, _ dy: Double) -> (yaw: Double, pitch: Double) {
        let a = (yaw.isFinite ? yaw : 0) + dx * 0.01
        let b = (pitch.isFinite ? pitch : 0) + dy * 0.01
        return (atan2(sin(a), cos(a)), clamp(b, -Double.pi / 2, Double.pi / 2))
    }

    /// A GraphWindow from resolved ranges, keeping the z range.
    static func withWindow(_ window: GraphWindow, _ win: PlotWindow) -> GraphWindow {
        var out = window
        out.xMin = win.xMin
        out.xMax = win.xMax
        out.yMin = win.yMin
        out.yMax = win.yMax
        return out
    }
}
