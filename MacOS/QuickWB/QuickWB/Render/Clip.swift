import Foundation

/// Screen-space clip window.
struct Box: Equatable, Hashable, Sendable {
    var x0: Double
    var y0: Double
    var x1: Double
    var y1: Double
    init(x0: Double, y0: Double, x1: Double, y1: Double) { self.x0 = x0; self.y0 = y0; self.x1 = x1; self.y1 = y1 }

    static let everywhere = Box(x0: -.infinity, y0: -.infinity, x1: .infinity, y1: .infinity)
}

/// src/render/clip.ts: screen-space geometry for the renderer: adaptive curve flattening that only refines what is
/// visible, and clipping of huge polylines / polygons (CoreGraphics rasterises with limited precision, so
/// astronomically large coordinates must never reach it).
///
/// All coordinates here are SCREEN points (float64). Flat point lists are [x0, y0, x1, y1, ...].
enum Clip {
    /// Coordinates beyond this many points are clipped before reaching the context.
    static let clipLimit = 1e5
    /// Maximum chord error of flattened curves, screen points.
    static let flattenTolerance = 0.25
    /// Recursion guard for flattening (2^-48 of a quarter turn is far below float64 needs).
    private static let maxDepth = 48

    @inline(__always) static func length(_ x: Double, _ y: Double) -> Double { (x * x + y * y).squareRoot() }

    @inline(__always)
    static func boxIntersects(_ b: Box, _ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) -> Bool {
        x0 <= b.x1 && x1 >= b.x0 && y0 <= b.y1 && y1 >= b.y0
    }

    /// True when any coordinate of the flat list is beyond +-limit (or not finite).
    static func exceedsLimit(_ pts: some Sequence<Double>, _ limit: Double = clipLimit) -> Bool {
        for v in pts where !(v <= limit && v >= -limit) { return true }
        return false
    }

    // JavaScript's Math.min / Math.max: NaN wins.
    @inline(__always) private static func max0(_ a: Double, _ b: Double) -> Double {
        a.isNaN || b.isNaN ? .nan : max(0, a, b)
    }

    /// Distance-aware "does this piece matter" test for flattening. With reach 0 it is the plain hull-vs-view overlap
    /// test. With reach r > 0 (the curve is the centre line of a stroke of half-width r) a piece matters when its hull
    /// comes within r of the view, unless one of its end points (a curve point) is within r of every view corner: the
    /// stroke then covers the whole view and the piece's detail is invisible.
    @inline(__always)
    private static func matters(
        _ view: Box, _ reach: Double, _ hx0: Double, _ hy0: Double, _ hx1: Double, _ hy1: Double,
        _ ax: Double, _ ay: Double, _ bx: Double, _ by: Double
    ) -> Bool {
        if !(reach > 0) { return boxIntersects(view, hx0, hy0, hx1, hy1) }
        let dx = max0(view.x0 - hx1, hx0 - view.x1)
        let dy = max0(view.y0 - hy1, hy0 - view.y1)
        if !(length(dx, dy) <= reach) { return false }
        return !(discCoversBox(ax, ay, reach, view) || discCoversBox(bx, by, reach, view))
    }

    /// True when the disc (x, y, r) contains the whole box.
    static func discCoversBox(_ x: Double, _ y: Double, _ r: Double, _ b: Box) -> Bool {
        let fx = max(abs(x - b.x0), abs(x - b.x1))
        let fy = max(abs(y - b.y0), abs(y - b.y1))
        return length(fx, fy) <= r
    }

    // MARK: Curves

    /// Flatten the quadratic Bezier (x0,y0) -(cx,cy)- (x1,y1), appending points (excluding the start point) to `out`.
    /// Pieces whose control hull misses `view` are emitted as a single chord: the chord lies inside the hull, so it
    /// stays outside the view and neither strokes nor fills change visibly. `reach` > 0: the curve is the centre line
    /// of a stroke of that half-width; refinement then follows the stroke edges instead (see `matters`).
    /// `lens` (optional) receives, per appended point, the TRUE arc length of the curve piece ending there (not its
    /// chord), so dash phases computed from it do not depend on how the view happened to subdivide the curve.
    /// False: stopped halfway, because `out` would hold more than `cap` numbers.
    @discardableResult
    static func flattenQuad(
        _ out: inout [Double], _ x0: Double, _ y0: Double, _ cx: Double, _ cy: Double, _ x1: Double, _ y1: Double,
        _ view: Box, _ tol: Double = flattenTolerance, _ reach: Double = 0, _ lens: UnsafeMutablePointer<[Double]>? = nil, cap: Int = .max
    ) -> Bool {
        quadPiece(&out, x0, y0, cx, cy, x1, y1, view, tol, reach, 0, lens, cap)
        return out.count <= cap
    }

    private static func quadPiece(
        _ out: inout [Double], _ x0: Double, _ y0: Double, _ cx: Double, _ cy: Double, _ x1: Double, _ y1: Double,
        _ view: Box, _ tol: Double, _ reach: Double, _ depth: Int, _ lens: UnsafeMutablePointer<[Double]>?, _ cap: Int
    ) {
        if out.count > cap { return }
        // Max distance of the curve from its chord is |p0 - 2c + p1| / 4.
        let err = length(x0 - 2 * cx + x1, y0 - 2 * cy + y1) / 4
        if !(err > tol) || !err.isFinite || depth >= maxDepth
            || !matters(
                view, reach, min(x0, cx, x1), min(y0, cy, y1), max(x0, cx, x1), max(y0, cy, y1), x0, y0, x1, y1)
        {
            out.append(x1)
            out.append(y1)
            lens?.pointee.append(quadLength(x0, y0, cx, cy, x1, y1))
            return
        }
        let ax = (x0 + cx) / 2
        let ay = (y0 + cy) / 2
        let bx = (cx + x1) / 2
        let by = (cy + y1) / 2
        let mx = (ax + bx) / 2
        let my = (ay + by) / 2
        quadPiece(&out, x0, y0, ax, ay, mx, my, view, tol, reach, depth + 1, lens, cap)
        quadPiece(&out, mx, my, bx, by, x1, y1, view, tol, reach, depth + 1, lens, cap)
    }

    /// Gauss-Legendre nodes / weights on [-1, 1] (5 points).
    private static let gauss: [(x: Double, w: Double)] = [
        (0, 0.5688888888888889), (-0.5384693101056831, 0.47862867049936647), (0.5384693101056831, 0.47862867049936647),
        (-0.906179845938664, 0.23692688505618908), (0.906179845938664, 0.23692688505618908),
    ]

    /// Integral of f over [t0, t1] with `n` equal Gauss-Legendre panels.
    private static func integrate(_ t0: Double, _ t1: Double, _ n: Int, _ f: (Double) -> Double) -> Double {
        let hw = (t1 - t0) / Double(2 * n)
        var sum = 0.0
        for i in 0..<n {
            let mid = t0 + Double(2 * i + 1) * hw
            for g in gauss { sum += g.w * f(mid + g.x * hw) }
        }
        return sum * hw
    }

    /// Arc length of the quadratic Bezier (closed form; numeric where that is ill-conditioned).
    static func quadLength(_ x0: Double, _ y0: Double, _ cx: Double, _ cy: Double, _ x1: Double, _ y1: Double) -> Double {
        let ax = x0 - 2 * cx + x1
        let ay = y0 - 2 * cy + y1
        let bx = 2 * (cx - x0)
        let by = 2 * (cy - y0)
        let A = 4 * (ax * ax + ay * ay)
        let B = 4 * (ax * bx + ay * by)
        let C = bx * bx + by * by
        let chord = length(x1 - x0, y1 - y0)
        if !(A > 1e-12 * C) || !(C > 0) {
            // (Nearly) straight, or starting at the control point.
            if !(A > 0) { return chord }
        } else {
            let sabc = 2 * (A + B + C).squareRoot()
            let a2 = A.squareRoot()
            let a32 = 2 * A * a2
            let c2 = 2 * C.squareRoot()
            let ba = B / a2
            let num = 2 * a2 + ba + sabc
            let den = ba + c2
            if num > 0 && den > 0 {
                let len = (a32 * sabc + a2 * B * (sabc - c2) + (4 * C * A - B * B) * log(num / den)) / (4 * a32)
                if len.isFinite && len >= chord * (1 - 1e-9) { return len }
            }
        }
        // Numeric, split where the speed is smallest (a cusp when the curve turns back on itself).
        let speed = { (t: Double) -> Double in length(2 * ax * t + bx, 2 * ay * t + by) }
        let tm = A > 0 ? min(1, max(0, -B / (2 * A))) : 0
        let len = (tm > 0 ? integrate(0, tm, 16, speed) : 0) + (tm < 1 ? integrate(tm, 1, 16, speed) : 0)
        return len.isFinite ? max(len, chord) : chord
    }

    /// Arc length of p(t) = c + a cos t + b sin t over [t0, t1] (panels of at most pi / 32).
    static func arcLength(_ ax: Double, _ ay: Double, _ bx: Double, _ by: Double, _ t0: Double, _ t1: Double) -> Double {
        let panels = (abs(t1 - t0) / (Double.pi / 32)).rounded(.up)
        let n = panels.isFinite ? max(1, Int(min(panels, 1e6))) : 1
        let len = abs(
            integrate(t0, t1, n) { t in
                let s = sin(t)
                let c = cos(t)
                return length(bx * c - ax * s, by * c - ay * s)
            })
        return len.isFinite ? len : .infinity
    }

    /// Flatten the elliptical arc p(t) = c + a*cos(t) + b*sin(t), t from t0 to t1 (a, b are the screen-space semi-axis
    /// vectors; any affine image of a circle works). Appends points for t in (t0, t1] to `out`. Only pieces whose hull
    /// intersects `view` are refined until the chord error is below `tol` (`reach`, `lens`, `cap`: see flattenQuad).
    @discardableResult
    static func flattenArc(
        _ out: inout [Double], _ cx: Double, _ cy: Double, _ ax: Double, _ ay: Double, _ bx: Double, _ by: Double,
        _ t0: Double, _ t1: Double, _ view: Box, _ tol: Double = flattenTolerance, _ reach: Double = 0,
        _ lens: UnsafeMutablePointer<[Double]>? = nil, cap: Int = .max
    ) -> Bool {
        let span = t1 - t0
        let arc = Arc(cx: cx, cy: cy, ax: ax, ay: ay, bx: bx, by: by, radius: affineRadius(ax, ay, bx, by))
        if !span.isFinite || span == 0 {
            let p = arc.at(cos(t1), sin(t1))
            out.append(p.x)
            out.append(p.y)
            lens?.pointee.append(0)
            return true
        }
        // Hull reasoning needs pieces of at most a quarter turn.
        let quarters = (abs(span) / (Double.pi / 2) - 1e-9).rounded(.up)
        let n = max(1, Int(min(quarters, 1e6)))
        var c0 = cos(t0)
        var s0 = sin(t0)
        for i in 0..<n {
            let a = t0 + (span * Double(i)) / Double(n)
            let b = t0 + (span * Double(i + 1)) / Double(n)
            let c1 = cos(b)
            let s1 = sin(b)
            arcPiece(&out, arc, a, b, c0, s0, c1, s1, view, tol, reach, 0, lens, cap)
            c0 = c1
            s0 = s1
        }
        return out.count <= cap
    }

    /// Largest radius of the affine circle image (operator norm of [a b]).
    private static func affineRadius(_ ax: Double, _ ay: Double, _ bx: Double, _ by: Double) -> Double {
        let p = ax * ax + ay * ay
        let q = bx * bx + by * by
        let r = ax * bx + ay * by
        let d = (p - q) / 2
        return ((p + q) / 2 + (d * d + r * r).squareRoot()).squareRoot()
    }

    private struct Arc {
        let cx: Double
        let cy: Double
        let ax: Double
        let ay: Double
        let bx: Double
        let by: Double
        let radius: Double
        @inline(__always) func at(_ c: Double, _ s: Double) -> (x: Double, y: Double) {
            (cx + ax * c + bx * s, cy + ay * c + by * s)
        }
    }

    private static func arcPiece(
        _ out: inout [Double], _ arc: Arc, _ t0: Double, _ t1: Double, _ c0: Double, _ s0: Double, _ c1: Double, _ s1: Double,
        _ view: Box, _ tol: Double, _ reach: Double, _ depth: Int, _ lens: UnsafeMutablePointer<[Double]>?, _ cap: Int
    ) {
        if out.count > cap { return }
        let p1 = arc.at(c1, s1)
        let h = abs(t1 - t0) / 2
        let ch = cos(h)
        let err = arc.radius * (1 - ch)
        var chord = !(err > tol) || depth >= maxDepth || !arc.radius.isFinite
        let m = (t0 + t1) / 2
        let cm = chord ? 0 : cos(m)
        let sm = chord ? 0 : sin(m)
        if !chord {
            let p0 = arc.at(c0, s0)
            // A circular arc of <= 90 deg lies in the triangle (start, end, tangent intersection).
            let k = 1 / ch
            let t = arc.at(cm * k, sm * k)
            chord = !matters(
                view, reach, min(p0.x, p1.x, t.x), min(p0.y, p1.y, t.y), max(p0.x, p1.x, t.x), max(p0.y, p1.y, t.y),
                p0.x, p0.y, p1.x, p1.y)
        }
        if chord {
            out.append(p1.x)
            out.append(p1.y)
            lens?.pointee.append(arcLength(arc.ax, arc.ay, arc.bx, arc.by, t0, t1))
            return
        }
        arcPiece(&out, arc, t0, m, c0, s0, cm, sm, view, tol, reach, depth + 1, lens, cap)
        arcPiece(&out, arc, m, t1, cm, sm, c1, s1, view, tol, reach, depth + 1, lens, cap)
    }

    // MARK: Clipping

    /// Liang-Barsky: parametric range [t0, t1] of the segment inside the box, or nil when the segment misses it.
    static func clipSegment(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double, _ box: Box) -> (Double, Double)? {
        let dx = x1 - x0
        let dy = y1 - y0
        var t0 = 0.0
        var t1 = 1.0
        @inline(__always) func edge(_ p: Double, _ q: Double) -> Bool {
            if p == 0 { return !(q < 0) }
            let t = q / p
            if p < 0 {
                if t > t1 { return false }
                if t > t0 { t0 = t }
            } else {
                if t < t0 { return false }
                if t < t1 { t1 = t }
            }
            return true
        }
        guard edge(-dx, x0 - box.x0), edge(dx, box.x1 - x0), edge(-dy, y0 - box.y0), edge(dy, box.y1 - y0), t0 <= t1 else { return nil }
        return (t0, t1)
    }

    /// A visible piece of a clipped polyline and its distance from the polyline start (for dash phase).
    struct PolylinePiece: Equatable {
        var pts: [Double]
        let offset: Double
    }

    /// Clip an open (or closed) polyline against the box. Consecutive visible segments are chained into one piece.
    /// `offset` is the arc length from the original start to the piece start, so dash patterns stay in phase.
    /// `lens[i]` (optional) is the true length of segment i (the curve piece it flattens, see flattenQuad); the chord
    /// length is used where it is missing.
    static func clipPolyline(_ pts: ArraySlice<Double>, _ closed: Bool, _ box: Box, _ lens: ArraySlice<Double>? = nil) -> [PolylinePiece] {
        let base = pts.startIndex
        let n = pts.count / 2
        var pieces: [PolylinePiece] = []
        if n == 0 { return pieces }
        if n == 1 {
            let x = pts[base]
            let y = pts[base + 1]
            if x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1 { pieces.append(PolylinePiece(pts: [x, y], offset: 0)) }
            return pieces
        }
        let segs = closed ? n : n - 1
        var acc = 0.0
        /// The last piece may still grow.
        var open = false
        for i in 0..<segs {
            let j = i + 1 == n ? 0 : i + 1
            let ax = pts[base + 2 * i]
            let ay = pts[base + 2 * i + 1]
            let bx = pts[base + 2 * j]
            let by = pts[base + 2 * j + 1]
            let len = segmentLength(lens, i, ax, ay, bx, by)
            if let (t0, t1) = clipSegment(ax, ay, bx, by, box) {
                // Between ends as far apart as 1e30 all digits of the cut are lost: it may come out at the other end, far outside.
                func inside(_ x: Double, _ y: Double) -> (Double, Double) { (min(box.x1, max(box.x0, x)), min(box.y1, max(box.y0, y))) }
                let (ex, ey) = t1 == 1 ? inside(bx, by) : inside(ax + (bx - ax) * t1, ay + (by - ay) * t1)
                if open && t0 == 0 {
                    pieces[pieces.count - 1].pts.append(ex)
                    pieces[pieces.count - 1].pts.append(ey)
                } else {
                    let (sx, sy) = t0 == 0 ? inside(ax, ay) : inside(ax + (bx - ax) * t0, ay + (by - ay) * t0)
                    pieces.append(PolylinePiece(pts: [sx, sy, ex, ey], offset: acc + len * t0))
                }
                open = !(t1 < 1)
            } else {
                open = false
            }
            if len.isFinite { acc += len }
        }
        // Closed: a piece running through the start point continues the last one (no cap pair at the seam).
        if closed, open, pieces.count >= 2, pieces[0].offset == 0, pieces[0].pts[0] == pts[base], pieces[0].pts[1] == pts[base + 1] {
            let first = pieces.removeFirst()
            pieces[pieces.count - 1].pts.append(contentsOf: first.pts.dropFirst(2))
        }
        return pieces
    }

    static func clipPolyline(_ pts: [Double], _ closed: Bool, _ box: Box, _ lens: [Double]? = nil) -> [PolylinePiece] {
        clipPolyline(pts[...], closed, box, lens.map { $0[...] })
    }

    /// True length of segment i: lens[i] when given and finite, else the chord.
    @inline(__always)
    private static func segmentLength(_ lens: ArraySlice<Double>?, _ i: Int, _ ax: Double, _ ay: Double, _ bx: Double, _ by: Double) -> Double {
        if let lens, i < lens.count {
            let l = lens[lens.startIndex + i]
            if l.isFinite && l > 0 { return l }
        }
        return length(bx - ax, by - ay)
    }

    /// Sutherland-Hodgman: clip a closed polygon against the box. Returns [] when nothing remains.
    static func clipPolygon(_ pts: ArraySlice<Double>, _ box: Box) -> [Double] {
        var poly = Array(pts.prefix(pts.count / 2 * 2))
        var next: [Double] = []
        for k in 0..<4 {
            let n = poly.count / 2
            if n == 0 { break }
            next.removeAll(keepingCapacity: true)
            next.reserveCapacity(poly.count + 8)
            // The vertical edges look at x, the horizontal ones at y.
            let axis = k < 2 ? 0 : 1
            let edge = k == 0 ? box.x0 : k == 1 ? box.x1 : k == 2 ? box.y0 : box.y1
            let sign = k % 2 == 0 ? 1.0 : -1.0
            var da = sign * (poly[axis] - edge)
            for i in 0..<n {
                let j = i + 1 == n ? 0 : i + 1
                let ax = poly[2 * i]
                let ay = poly[2 * i + 1]
                let db = sign * (poly[2 * j + axis] - edge)
                if da >= 0 {
                    next.append(ax)
                    next.append(ay)
                }
                if (da >= 0) != (db >= 0) {
                    let t = da / (da - db)
                    // Snap onto the plane exactly so clipped edges are perfectly straight.
                    let x = axis == 0 ? edge : ax + (poly[2 * j] - ax) * t
                    let y = axis == 1 ? edge : ay + (poly[2 * j + 1] - ay) * t
                    if x.isFinite && y.isFinite {
                        next.append(x)
                        next.append(y)
                    }
                }
                da = db
            }
            swap(&poly, &next)
        }
        return poly.count >= 6 ? poly : []
    }

    static func clipPolygon(_ pts: [Double], _ box: Box) -> [Double] { clipPolygon(pts[...], box) }

    // MARK: Outlines of strokes too wide for the context

    /// Shoelace orientation fix: every polygon of a stroke outline winds the same way (so nonzero = union).
    private static func orient(_ poly: [Double]) -> [Double] {
        if area(poly) >= 0 { return poly }
        let n = poly.count / 2
        var out: [Double] = []
        out.reserveCapacity(poly.count)
        for i in stride(from: n - 1, through: 0, by: -1) {
            out.append(poly[2 * i])
            out.append(poly[2 * i + 1])
        }
        return out
    }

    private static func area(_ poly: [Double]) -> Double {
        var a = 0.0
        let n = poly.count / 2
        for i in 0..<n {
            let j = i + 1 == n ? 0 : i + 1
            a += poly[2 * i] * poly[2 * j + 1] - poly[2 * j] * poly[2 * i + 1]
        }
        return a / 2
    }

    private static func distToSegment(_ px: Double, _ py: Double, _ ax: Double, _ ay: Double, _ bx: Double, _ by: Double) -> Double {
        let dx = bx - ax
        let dy = by - ay
        let l2 = dx * dx + dy * dy
        let t = l2 > 0 ? min(1, max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0
        return length(px - (ax + dx * t), py - (ay + dy * t))
    }

    /// An open or closed screen-space polyline (flat point list).
    struct Polyline {
        let pts: ArraySlice<Double>
        let closed: Bool
        /// True length per segment (see clipPolyline); chords where missing.
        var lens: ArraySlice<Double>?
        init(pts: ArraySlice<Double>, closed: Bool, lens: ArraySlice<Double>? = nil) {
            self.pts = pts; self.closed = closed; self.lens = lens
        }
        init(pts: [Double], closed: Bool, lens: [Double]? = nil) {
            self.init(pts: pts[...], closed: closed, lens: lens.map { $0[...] })
        }
    }

    /// Upper bound on dash intervals per segment (the visible part of a segment spans about one period).
    private static let maxDashes = 4096

    /// Outline of a round-capped, round-joined stroke of half-width `r` along `lines`, for strokes too wide to hand to
    /// the context (a clamped width would move the stroke edges). Returns polygons (float64 screen points, each clipped
    /// to `clip`, all wound the same way) whose nonzero union is the stroke: one quad per centre-line segment plus a
    /// disc per cap / join (only the visible arc is refined). Segments are first clipped to `clip` grown by r, so
    /// far-away geometry costs nothing. When the stroke covers the whole of `clip`, returns just that rectangle.
    /// `dash` = [on, off, ...] lengths along the centre line (true width based), or nil for a solid stroke.
    static func strokeOutline(_ lines: [Polyline], _ r: Double, _ dash: [Double]?, _ clip: Box, _ tol: Double = flattenTolerance) -> [[Double]] {
        var all: [[Double]] = []
        strokeOutline(lines, r, dash, clip, tol, part: .max) { all = $0 }
        return all
    }

    /// The same, but `paint` gets the polygons in groups of not many more than `part`, to be filled one after the other: a path of
    /// them all takes the context a time that grows with the square of the edges that cross, and there may be millions.
    /// Returns true if the stroke covers all of `clip`.
    @discardableResult static func strokeOutline(
        _ lines: [Polyline], _ r: Double, _ dash: [Double]?, _ clip: Box, _ tol: Double = flattenTolerance, part: Int, _ paint: ([[Double]]) -> Void
    ) -> Bool {
        if !(r > 0) || !r.isFinite { return false }
        var outliner = StrokeOutliner(r: r, dash: dash, clip: clip, tol: tol)
        for line in lines {
            if outliner.covered { break }
            outliner.add(line, part, paint)
        }
        paint(outliner.covered ? [orient(outliner.full)] : outliner.polys)
        return outliner.covered
    }

    private struct StrokeOutliner {
        let r: Double
        let clip: Box
        let tol: Double
        let full: [Double]
        let reachBox: Box
        let period: Double
        let pattern: [Double]?
        var covered = false
        var polys: [[Double]] = []

        init(r: Double, dash: [Double]?, clip: Box, tol: Double) {
            self.r = r; self.clip = clip; self.tol = tol
            full = [clip.x0, clip.y0, clip.x1, clip.y0, clip.x1, clip.y1, clip.x0, clip.y1]
            let g = r + 2
            reachBox = Box(x0: clip.x0 - g, y0: clip.y0 - g, x1: clip.x1 + g, y1: clip.y1 + g)
            period = dash?.reduce(0, +) ?? 0
            pattern = period > 0 && period.isFinite && dash?.allSatisfy({ $0 >= 0 }) == true ? dash : nil
        }

        private mutating func keep(_ poly: [Double]) { if poly.count >= 6 { polys.append(orient(poly)) } }

        private mutating func disc(_ x: Double, _ y: Double) {
            if covered || !x.isFinite || !y.isFinite { return }
            if discCoversBox(x, y, r, clip) {
                covered = true
                return
            }
            let dx = max(0, clip.x0 - x, x - clip.x1)
            let dy = max(0, clip.y0 - y, y - clip.y1)
            if !(length(dx, dy) < r) { return }
            var out = [x + r, y]
            flattenArc(&out, x, y, r, 0, 0, r, 0, Double.pi * 2, clip, tol)
            keep(clipPolygon(out, clip))
        }

        private mutating func quad(_ ax: Double, _ ay: Double, _ bx: Double, _ by: Double) {
            if covered { return }
            let len = length(bx - ax, by - ay)
            if !(len > 0) || !len.isFinite { return }
            if stride(from: 0, to: 8, by: 2).allSatisfy({ distToSegment(full[$0], full[$0 + 1], ax, ay, bx, by) <= r }) {
                covered = true
                return
            }
            let nx = (-(by - ay) / len) * r
            let ny = ((bx - ax) / len) * r
            keep(clipPolygon([ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny], clip))
        }

        /// Nearly collinear joins (flattened curves): the triangles between the two quads' end edges, within tolerance of the disc.
        private mutating func wedge(_ x: Double, _ y: Double, _ d0: (x: Double, y: Double), _ d1: (x: Double, y: Double)) {
            if covered { return }
            for k in [r, -r] {
                keep(clipPolygon([x, y, x - d0.y * k, y + d0.x * k, x - d1.y * k, y + d1.x * k], clip))
            }
        }

        /// Sag of the round join beyond those triangles.
        private func joinGap(_ d0: (x: Double, y: Double), _ d1: (x: Double, y: Double)) -> Double {
            let c = min(1, max(-1, d0.x * d1.x + d0.y * d1.y))
            return r * (1 - ((1 + c) / 2).squareRoot())
        }

        mutating func add(_ line: Polyline, _ part: Int, _ paint: ([[Double]]) -> Void) {
            let pts = line.pts
            let base = pts.startIndex
            let n = pts.count / 2
            if n == 0 { return }
            if n == 1 {
                disc(pts[base], pts[base + 1])
                return
            }
            let segs = line.closed ? n : n - 1
            var acc = 0.0
            // Ink that reached the end vertex of the previous segment: position and unit direction.
            var pending: (x: Double, y: Double, d: (x: Double, y: Double))?
            for i in 0..<segs {
                if covered { break }
                if polys.count >= part {
                    paint(polys)
                    polys.removeAll(keepingCapacity: true)
                }
                let j = i + 1 == n ? 0 : i + 1
                let ax = pts[base + 2 * i]
                let ay = pts[base + 2 * i + 1]
                let bx = pts[base + 2 * j]
                let by = pts[base + 2 * j + 1]
                let len = length(bx - ax, by - ay)
                if !(len > 0) || !len.isFinite {
                    if !len.isFinite, let p = pending {
                        disc(p.x, p.y)
                        pending = nil
                    }
                    continue
                }
                let range = clipSegment(ax, ay, bx, by, reachBox)
                var ranges: [(Double, Double)] = []
                // Dash positions run along the true length (view-independent phase), mapped linearly onto the chord.
                let tl = segmentLength(line.lens, i, ax, ay, bx, by)
                if let (t0, t1) = range {
                    if let pattern {
                        let s0 = acc + tl * t0
                        let s1 = acc + tl * t1
                        var s = (s0 / period).rounded(.down) * period
                        var k = 0
                        var guardCount = 0
                        while s < s1 && guardCount < maxDashes {
                            let e = s + pattern[k]
                            if k % 2 == 0 {
                                let u0 = max(s, s0)
                                let u1 = min(e, s1)
                                if u1 >= u0 { ranges.append((u0 <= s0 ? t0 : (u0 - acc) / tl, u1 >= s1 ? t1 : (u1 - acc) / tl)) }
                            }
                            s = e
                            k = (k + 1) % pattern.count
                            guardCount += 1
                        }
                    } else {
                        ranges.append((t0, t1))
                    }
                }
                let u = (x: (bx - ax) / len, y: (by - ay) / len)
                // Ends cut off by the clip get no cap.
                let cutStart = range.flatMap { $0.0 > 0 ? $0.0 : nil }
                let cutEnd = range.flatMap { $0.1 < 1 ? $0.1 : nil }
                if let p = pending, ranges.first?.0 != 0 {
                    disc(p.x, p.y)
                    pending = nil
                }
                for (u0, u1) in ranges {
                    let x0 = u0 == 0 ? ax : ax + (bx - ax) * u0
                    let y0 = u0 == 0 ? ay : ay + (by - ay) * u0
                    let x1 = u1 == 1 ? bx : ax + (bx - ax) * u1
                    let y1 = u1 == 1 ? by : ay + (by - ay) * u1
                    if u0 == 0, let p = pending {
                        if joinGap(p.d, u) > tol * 0.2 { disc(ax, ay) } else { wedge(ax, ay, p.d, u) }
                    } else if u0 != cutStart {
                        disc(x0, y0)
                    }
                    pending = nil
                    quad(x0, y0, x1, y1)
                    if u1 == 1 { pending = (bx, by, u) } else if u1 != cutEnd { disc(x1, y1) }
                }
                acc += tl
            }
            if let p = pending { disc(p.x, p.y) }
        }
    }
}
