import CoreGraphics
import Foundation

/// src/render/path.ts: builds a path in screen points and hands it to a context. Curves are flattened in float64
/// (refined only where visible) and huge coordinates are clipped before they reach CoreGraphics.
///
/// The free functions of path.ts are static here. A CGContext cannot be asked for its dash pattern, so strokePath
/// takes it as arguments.
final class PathBuilder {
    /// Points `start..<end` of `pts`.
    struct SubPath {
        var start: Int
        var end: Int
        var closed: Bool
    }

    /// All subpaths one after the other: [x0, y0, x1, y1, ...].
    private(set) var pts: [Double] = []
    /// True length of the segment that ENDS at each point (curve arc length for flattened curves), for dash phases;
    /// 0 at the first point of a subpath. Empty unless `measured`.
    private(set) var lens: [Double] = []
    private(set) var subs: [SubPath] = []
    private var open = false

    /// The region that must look right (viewport grown by stroke / shadow margins).
    private(set) var view: Box
    /// > 0: this path is the centre line of a stroke of that half-width that will be outlined with `fillStrokeOutline`
    /// (curves are then refined where the stroke EDGES are near the view, see Clip.flattenQuad).
    private(set) var reach: Double
    /// Keeps `lens`: only dashed strokes need it.
    private(set) var measured: Bool

    /// Curve pieces that a path with `reach` may have before it is drawn more coarsely: when the centre of a curve is in
    /// view and `reach` is its radius, all of it matters, however large it is.
    private static let maxPieces = 4096
    private var tolerance = Clip.flattenTolerance
    private var pieces = 0

    init(_ view: Box, _ reach: Double = 0, measured: Bool = true) {
        self.view = view
        self.reach = reach
        self.measured = measured
    }

    /// Empties the path and keeps its memory.
    func reset(_ view: Box, _ reach: Double = 0, measured: Bool = true) {
        self.view = view
        self.reach = reach
        self.measured = measured
        tolerance = Clip.flattenTolerance
        pieces = 0
        pts.removeAll(keepingCapacity: true)
        lens.removeAll(keepingCapacity: true)
        subs.removeAll(keepingCapacity: true)
        open = false
    }

    var isEmpty: Bool { subs.isEmpty }

    @discardableResult
    func moveTo(_ x: Double, _ y: Double) -> PathBuilder {
        subs.append(SubPath(start: pts.count / 2, end: pts.count / 2 + 1, closed: false))
        pts.append(x)
        pts.append(y)
        if measured { lens.append(0) }
        open = true
        return self
    }

    @discardableResult
    func lineTo(_ x: Double, _ y: Double) -> PathBuilder {
        if !open { return moveTo(x, y) }
        if measured { lens.append(Clip.length(x - pts[pts.count - 2], y - pts[pts.count - 1])) }
        pts.append(x)
        pts.append(y)
        subs[subs.count - 1].end += 1
        return self
    }

    @discardableResult
    func quadTo(_ cx: Double, _ cy: Double, _ x: Double, _ y: Double) -> PathBuilder {
        if !open { return moveTo(x, y) }
        let x0 = pts[pts.count - 2]
        let y0 = pts[pts.count - 1]
        return curve { tol, cap in
            measured
                ? Clip.flattenQuad(&pts, x0, y0, cx, cy, x, y, view, tol, reach, &lens, cap: cap)
                : Clip.flattenQuad(&pts, x0, y0, cx, cy, x, y, view, tol, reach, cap: cap)
        }
    }

    /// Adds the pieces of a curve; `flatten` gets the tolerance and how long `pts` may become, and says if that was enough.
    private func curve(_ flatten: (Double, Int) -> Bool) -> PathBuilder {
        let (start, lengths) = (pts.count, lens.count)
        while !flatten(tolerance, reach > 0 ? start + 2 * (Self.maxPieces - pieces) : .max), tolerance.isFinite {
            pts.removeSubrange(start...)
            lens.removeSubrange(lengths...)
            tolerance *= 16
            pieces = 0
        }
        // One piece is the least a curve can have.
        pieces += (pts.count - start) / 2 - 1
        subs[subs.count - 1].end = pts.count / 2
        return self
    }

    /// Arc p(t) = c + a cos t + b sin t; connects from the current point (or starts a subpath).
    @discardableResult
    func arc(
        _ cx: Double, _ cy: Double, _ ax: Double, _ ay: Double, _ bx: Double, _ by: Double, _ t0: Double, _ t1: Double
    ) -> PathBuilder {
        let c = cos(t0)
        let s = sin(t0)
        lineTo(cx + ax * c + bx * s, cy + ay * c + by * s)
        return curve { tol, cap in
            measured
                ? Clip.flattenArc(&pts, cx, cy, ax, ay, bx, by, t0, t1, view, tol, reach, &lens, cap: cap)
                : Clip.flattenArc(&pts, cx, cy, ax, ay, bx, by, t0, t1, view, tol, reach, cap: cap)
        }
    }

    @discardableResult
    func close() -> PathBuilder {
        if open { subs[subs.count - 1].closed = true }
        open = false
        return self
    }

    /// Closed polygon from a flat point list.
    @discardableResult
    func polygon(_ p: [Double]) -> PathBuilder {
        if p.count < 2 { return self }
        moveTo(p[0], p[1])
        var i = 2
        while i + 1 < p.count {
            lineTo(p[i], p[i + 1])
            i += 2
        }
        return close()
    }

    /// Adds the subpaths of another path.
    func append(_ other: PathBuilder) {
        let shift = pts.count / 2
        pts.append(contentsOf: other.pts)
        if measured {
            if other.measured { lens.append(contentsOf: other.lens) } else { lens.append(contentsOf: repeatElement(0, count: other.pts.count / 2)) }
        }
        for sub in other.subs { subs.append(SubPath(start: sub.start + shift, end: sub.end + shift, closed: sub.closed)) }
        open = false
    }

    /// Flat points of a subpath.
    func points(_ sub: SubPath) -> ArraySlice<Double> { pts[2 * sub.start..<2 * sub.end] }
    /// Length of each of its segments (chords where unknown).
    func lengths(_ sub: SubPath) -> ArraySlice<Double>? { measured ? lens[sub.start + 1..<max(sub.start + 1, sub.end)] : nil }

    // MARK: Drawing

    /// Fill all closed subpaths (open ones are treated as closed) with the context's fill colour.
    static func fillPath(_ ctx: CGContext, _ path: PathBuilder) {
        var any = false
        for sub in path.subs {
            let pts = path.points(sub)
            if Clip.exceedsLimit(pts) {
                let cut = Clip.clipPolygon(pts, path.view)
                if cut.count >= 6 {
                    addPolyline(ctx, cut[...], true)
                    any = true
                }
            } else if pts.count >= 6 {
                addPolyline(ctx, pts, true)
                any = true
            }
        }
        if any { ctx.fillPath(using: .winding) }
    }

    /// Stroke all subpaths with the context's current stroke colour, width, caps and joins; `dash` = the pattern (nil:
    /// solid), starting at `phase`. The context has no dash pattern afterwards.
    ///
    /// Clipped pieces of dashed strokes are stroked one by one with a phase that keeps the pattern in step with the
    /// unclipped path. Dashed subpaths that leave the view are always clipped to it: off-view curve pieces are flattened
    /// to single chords (shorter than the curve, and which pieces those are depends on the view), so measuring the
    /// pattern along them would make dashes slide along curves while panning. The offset of each visible piece comes
    /// from the TRUE lengths (`lens`) instead.
    static func strokePath(_ ctx: CGContext, _ path: PathBuilder, dash: [Double]? = nil, phase: Double = 0) {
        var separate: [Clip.PolylinePiece] = []
        var long: [SubPath] = []
        var any = false
        for sub in path.subs {
            let pts = path.points(sub)
            if dash != nil ? insideBox(pts, path.view) : !Clip.exceedsLimit(pts) {
                if let dash, ctx.width > 0, isLong(pts, sub.closed, dash) {
                    long.append(sub)
                } else {
                    addPolyline(ctx, pts, sub.closed)
                    any = true
                }
                continue
            }
            let pieces = Clip.clipPolyline(pts, sub.closed, path.view, path.lengths(sub))
            if dash != nil {
                separate.append(contentsOf: pieces)
            } else {
                for (i, piece) in pieces.enumerated() {
                    // Thousands that cross each other take the context a time that grows with the square of their number. (Not where a
                    // see-through line has no layer: SeeThrough.line.)
                    if i > 0, i % 32 == 0, pts.count > 512, ctx.width > 0 { ctx.strokePath() }
                    addPolyline(ctx, piece.pts[...], false)
                    any = true
                }
            }
        }
        guard let dash else {
            if any { ctx.strokePath() }
            return
        }
        let lengths = dash.map { CGFloat($0) }
        if any {
            ctx.setLineDash(phase: phase, lengths: lengths)
            ctx.strokePath()
        }
        for sub in long { strokeDashes(ctx, path.points(sub), sub.closed, dash, phase) }
        // An odd pattern repeats after twice its length.
        let period = dash.reduce(0, +) * (dash.count % 2 == 0 ? 1 : 2)
        for piece in separate {
            let phase = phase + (period > 0 ? piece.offset.truncatingRemainder(dividingBy: period) : 0)
            if ctx.width > 0, isLong(piece.pts[...], false, dash) {
                strokeDashes(ctx, piece.pts[...], false, dash, phase)
                continue
            }
            addPolyline(ctx, piece.pts[...], false)
            ctx.setLineDash(phase: phase, lengths: lengths)
            ctx.strokePath()
        }
        ctx.setLineDash(phase: 0, lengths: [])
    }

    /// Dashes and points that the context may get in one stroke. It takes more than the square of the dashes that share rows of
    /// pixels (0.15 s for a dotted line across the window), and begins the pattern of a single line anew every 256 points.
    private static let (wholeDashes, wholePoints) = (64.0, 256)

    /// Does strokePath paint the dashes of `path` in several strokes that may cover each other? (Those of a straight line never do.)
    static func dashesInParts(_ path: PathBuilder, _ dash: [Double]) -> Bool {
        path.subs.contains { sub in
            let pts = path.points(sub)
            if pts.count <= 4 { return false }
            if insideBox(pts, path.view) { return isLong(pts, sub.closed, dash) }
            return Clip.clipPolyline(pts, sub.closed, path.view, path.lengths(sub)).contains { isLong($0.pts[...], false, dash) }
        }
    }

    private static func isLong(_ pts: ArraySlice<Double>, _ closed: Bool, _ dash: [Double]) -> Bool {
        let most = wholeDashes * dash.reduce(0, +) * 2 / Double(dash.count)
        if pts.count / 2 > wholePoints { return true }
        var length = 0.0
        var (x, y) = closed ? (pts[pts.endIndex - 2], pts[pts.endIndex - 1]) : (pts[pts.startIndex], pts[pts.startIndex + 1])
        for i in stride(from: pts.startIndex, to: pts.endIndex - 1, by: 2) {
            length += Clip.length(pts[i] - x, pts[i + 1] - y)
            (x, y) = (pts[i], pts[i + 1])
        }
        return length > most
    }

    /// Strokes every dash as a line of its own, some at a time and only where they show. They are the same as the context's.
    private static func strokeDashes(_ ctx: CGContext, _ pts: ArraySlice<Double>, _ closed: Bool, _ dash: [Double], _ phase: Double) {
        let dash = dash.count % 2 == 0 ? dash : dash + dash
        let period = dash.reduce(0, +)
        guard period > 0, period.isFinite else { return }
        var k = 0
        var left = max(0, phase.truncatingRemainder(dividingBy: period))
        while k < dash.count - 1, left >= dash[k] {
            left -= dash[k]
            k += 1
        }
        left = max(0, dash[k] - left)

        let seen = ctx.boundingBoxOfClipPath
        var group: [Double] = []
        var ends: [Int] = []
        func paint() {
            var (x0, y0, x1, y1) = (Double.infinity, Double.infinity, -Double.infinity, -Double.infinity)
            for i in stride(from: 0, to: group.count, by: 2) {
                (x0, x1) = (min(x0, group[i]), max(x1, group[i]))
                (y0, y1) = (min(y0, group[i + 1]), max(y1, group[i + 1]))
            }
            // More than half of the line's width, whatever the pattern.
            let edge = period + 2
            if x0 - edge <= seen.maxX, x1 + edge >= seen.minX, y0 - edge <= seen.maxY, y1 + edge >= seen.minY {
                var from = 0
                for end in ends {
                    addPolyline(ctx, group[from..<end], false)
                    from = end
                }
                ctx.strokePath()
            }
            group.removeAll(keepingCapacity: true)
            ends.removeAll(keepingCapacity: true)
        }
        ctx.setLineDash(phase: 0, lengths: [])
        var (x, y) = (pts[pts.startIndex], pts[pts.startIndex + 1])
        if k % 2 == 0 { group += [x, y] }
        let n = pts.count / 2
        for j in 1..<(closed ? n + 1 : n) {
            let (bx, by) = (pts[pts.startIndex + 2 * (j % n)], pts[pts.startIndex + 2 * (j % n) + 1])
            let length = Clip.length(bx - x, by - y)
            var at = 0.0
            while length - at > left {
                at += left
                group += [x + (bx - x) * (at / length), y + (by - y) * (at / length)]
                if k % 2 == 0 {
                    ends.append(group.count)
                    // (The context cuts one line into parts of 256 points, but not several at once.)
                    if ends.count == 16 || group.count > 2 * wholePoints { paint() }
                }
                k = (k + 1) % dash.count
                left = dash[k]
            }
            left -= length - at
            if k % 2 == 0 { group += [bx, by] }
            (x, y) = (bx, by)
        }
        if k % 2 == 0 { ends.append(group.count) }
        paint()
    }

    /// Fill the true outline of a round-capped / round-joined stroke of width `lw` along the path (for widths beyond
    /// what the context may stroke): some dozens of its pieces at a time go into ONE path filled with the nonzero rule. Up to
    /// `wholeOutline` points are one fill, so opacity and blend modes stay uniform; longer lines and dashes need a layer for
    /// that (SeeThrough.line). Uses the context's current fill colour. Returns true if that covers the whole view.
    @discardableResult static func fillStrokeOutline(_ ctx: CGContext, _ path: PathBuilder, _ lw: Double, _ dash: [Double]?) -> Bool {
        let lines = path.subs.map { Clip.Polyline(pts: path.points($0), closed: $0.closed, lens: path.lengths($0)) }
        return Clip.strokeOutline(lines, lw / 2, dash, path.view, part: 64) { fillPolygons(ctx, $0) }
    }
    /// Each point makes three polygons at most.
    static let wholeOutline = 20

    /// Fill the union of polygons that all wind the same way, as one path, with the context's current fill colour.
    static func fillPolygons(_ ctx: CGContext, _ polys: [[Double]]) {
        if polys.isEmpty { return }
        for poly in polys { addPolyline(ctx, poly[...], true) }
        ctx.fillPath(using: .winding)
    }

    /// What `fillPolygons` costs, some 5 ns each on an M4: it grows with the square of the edges that a row of pixels meets.
    /// Counted for each 64th of the view, as a few tall edges say nothing of a flat scribble beside them.
    static func fillEffort(_ polys: [[Double]], _ view: Box) -> Double {
        let count = 64, high = (view.y1 - view.y0) / Double(count)
        guard high > 0 else { return 0 }
        // Height of the edges in each strip: those that end in it, and by differences those that go all through it.
        var (tall, through) = ([Double](repeating: 0, count: count), [Double](repeating: 0, count: count + 1))
        var (low, top) = ([Double](repeating: .infinity, count: count), [Double](repeating: -.infinity, count: count))
        for poly in polys where poly.count >= 2 {
            var from = min(max(poly[poly.count - 1], view.y0), view.y1) - view.y0
            for i in stride(from: 1, to: poly.count, by: 2) {
                let y = min(max(poly[i], view.y0), view.y1) - view.y0
                let (a, b) = (min(from, y), max(from, y))
                from = y
                guard b > a else { continue }
                let (first, last) = (min(count - 1, Int(a / high)), min(count - 1, Int(b / high)))
                low[first] = min(low[first], a)
                top[last] = max(top[last], b)
                if first == last {
                    tall[first] += b - a
                    continue
                }
                tall[first] += Double(first + 1) * high - a
                top[first] = Double(first + 1) * high
                tall[last] += b - Double(last) * high
                low[last] = Double(last) * high
                through[first + 1] += 1
                through[last] -= 1
            }
        }
        var (sum, now) = (0.0, 0.0)
        for i in 0..<count {
            now += through[i]
            let all = tall[i] + now * high
            if all > 0 { sum += all * all / max(1, now > 0 ? high : min(high, top[i] - low[i])) }
        }
        return sum
    }

    /// Viewport box grown by `margin` points on every side.
    static func viewBox(_ w: Double, _ h: Double, _ margin: Double) -> Box {
        let m = margin.isFinite ? min(max(0, margin), Clip.clipLimit) : 0
        return Box(x0: -m, y0: -m, x1: w + m, y1: h + m)
    }

    private static func addPolyline(_ ctx: CGContext, _ pts: ArraySlice<Double>, _ closed: Bool) {
        pts.withUnsafeBufferPointer { flat in
            guard let base = flat.baseAddress, flat.count >= 2 else { return }
            // A CGPoint is two doubles.
            base.withMemoryRebound(to: CGPoint.self, capacity: flat.count / 2) { points in
                if flat.count < 4 {
                    // A single point: zero-length segment so round caps draw a dot.
                    ctx.move(to: points[0])
                    ctx.addLine(to: points[0])
                    return
                }
                ctx.__addLines(between: points, count: flat.count / 2)
                if closed { ctx.closePath() }
            }
        }
    }

    private static func insideBox(_ pts: ArraySlice<Double>, _ b: Box) -> Bool {
        var i = pts.startIndex
        while i + 1 < pts.endIndex {
            let x = pts[i]
            let y = pts[i + 1]
            if !(x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) { return false }
            i += 2
        }
        return true
    }
}
