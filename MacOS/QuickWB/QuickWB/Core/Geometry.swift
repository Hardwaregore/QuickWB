import Foundation

/// src/core/geometry.ts: pure 2D math.
/// Remember: no absolute epsilons in world units (see types.ts).
enum Geometry {
    // ------------------------------------------------------------- JS number semantics

    /// Math.round: halves go up.
    static func jsRound(_ v: Double) -> Double {
        let down = v.rounded(.down)
        return v - down >= 0.5 ? down + 1 : down
    }

    /// Math.sign.
    private static func sign(_ v: Double) -> Double { v > 0 ? 1 : v < 0 ? -1 : v }

    // ------------------------------------------------------------- rects

    static func rectFromPoints(_ a: Point, _ b: Point) -> Rect {
        Rect(x: min(a.x, b.x), y: min(a.y, b.y), w: abs(b.x - a.x), h: abs(b.y - a.y))
    }

    /// Grows a box point by point, ignoring NaN as the comparisons of geometry.ts do.
    struct BoundsBuilder {
        private var minX = Double.infinity
        private var minY = Double.infinity
        private var maxX = -Double.infinity
        private var maxY = -Double.infinity

        @inline(__always) mutating func add(_ x: Double, _ y: Double) {
            if x < minX { minX = x }
            if y < minY { minY = y }
            if x > maxX { maxX = x }
            if y > maxY { maxY = y }
        }

        var rect: Rect { Rect(x: minX, y: minY, w: maxX - minX, h: maxY - minY) }
    }

    /// Smallest rect containing all points; nil for an empty list.
    static func boundsOfPoints(_ points: [Point]) -> Rect? {
        if points.isEmpty { return nil }
        var b = BoundsBuilder()
        for p in points { b.add(p.x, p.y) }
        return b.rect
    }

    /// Bounds of a flat [x0,y0,x1,y1,...] list; nil when empty.
    static func boundsOfFlat(_ points: [Double]) -> Rect? {
        if points.count < 2 { return nil }
        var b = BoundsBuilder()
        points.withUnsafeBufferPointer { p in
            var i = 0
            while i + 1 < p.count {
                b.add(p[i], p[i + 1])
                i += 2
            }
        }
        return b.rect
    }

    static func unionRects(_ a: Rect, _ b: Rect) -> Rect {
        let x = min(a.x, b.x)
        let y = min(a.y, b.y)
        return Rect(x: x, y: y, w: max(a.x + a.w, b.x + b.w) - x, h: max(a.y + a.h, b.y + b.h) - y)
    }

    /// Grow (or shrink, if negative) a rect on all sides. Never returns negative w/h.
    static func expandRect(_ r: Rect, _ amount: Double) -> Rect {
        let w = r.w + 2 * amount
        let h = r.h + 2 * amount
        return Rect(
            x: w >= 0 ? r.x - amount : r.x + r.w / 2, y: h >= 0 ? r.y - amount : r.y + r.h / 2,
            w: w < 0 ? 0 : w, h: h < 0 ? 0 : h)
    }

    /// True when the rects overlap or touch.
    static func rectsIntersect(_ a: Rect, _ b: Rect) -> Bool {
        a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h
    }

    /// True when `inner` lies entirely within `outer`.
    static func rectContainsRect(_ outer: Rect, _ inner: Rect) -> Bool {
        inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w
            && inner.y + inner.h <= outer.y + outer.h
    }

    static func rectContainsPoint(_ r: Rect, _ p: Point) -> Bool {
        p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
    }

    static func rectCenter(_ r: Rect) -> Point { Point(r.x + r.w / 2, r.y + r.h / 2) }

    // ------------------------------------------------------------- points and segments

    /// Rotate `p` around `pivot` by `angle` radians (clockwise in y-down screen space).
    static func rotatePoint(_ p: Point, _ pivot: Point, _ angle: Double) -> Point {
        if angle == 0 { return p }
        let c = cos(angle)
        let s = sin(angle)
        let dx = p.x - pivot.x
        let dy = p.y - pivot.y
        return Point(pivot.x + dx * c - dy * s, pivot.y + dx * s + dy * c)
    }

    static func distance(_ a: Point, _ b: Point) -> Double { hypot(b.x - a.x, b.y - a.y) }

    static func distanceToSegment(_ p: Point, _ a: Point, _ b: Point) -> Double {
        let dx = b.x - a.x
        let dy = b.y - a.y
        let len2 = dx * dx + dy * dy
        // Exact zero check: a degenerate segment is a point (scale-independent).
        if len2 == 0 || !len2.isFinite { return distance(p, a) }
        var t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2
        if t < 0 { t = 0 } else if t > 1 { t = 1 }
        return hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
    }

    private static func cross(_ o: Point, _ a: Point, _ b: Point) -> Double {
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
    }

    private static func onSegment(_ p: Point, _ a: Point, _ b: Point) -> Bool {
        p.x >= min(a.x, b.x) && p.x <= max(a.x, b.x) && p.y >= min(a.y, b.y) && p.y <= max(a.y, b.y)
    }

    static func segmentsIntersect(_ a1: Point, _ a2: Point, _ b1: Point, _ b2: Point) -> Bool {
        let d1 = sign(cross(b1, b2, a1))
        let d2 = sign(cross(b1, b2, a2))
        let d3 = sign(cross(a1, a2, b1))
        let d4 = sign(cross(a1, a2, b2))
        if d1 * d2 < 0 && d3 * d4 < 0 { return true }
        if d1 == 0 && onSegment(a1, b1, b2) { return true }
        if d2 == 0 && onSegment(a2, b1, b2) { return true }
        if d3 == 0 && onSegment(b1, a1, a2) { return true }
        if d4 == 0 && onSegment(b2, a1, a2) { return true }
        return false
    }

    /// True when segment a-b intersects or lies inside the rect.
    static func segmentIntersectsRect(_ a: Point, _ b: Point, _ r: Rect) -> Bool {
        if rectContainsPoint(r, a) || rectContainsPoint(r, b) { return true }
        // Quick reject on bounding boxes.
        if !rectsIntersect(rectFromPoints(a, b), r) { return false }
        let tl = Point(r.x, r.y)
        let tr = Point(r.x + r.w, r.y)
        let br = Point(r.x + r.w, r.y + r.h)
        let bl = Point(r.x, r.y + r.h)
        return segmentsIntersect(a, b, tl, tr) || segmentsIntersect(a, b, tr, br) || segmentsIntersect(a, b, br, bl)
            || segmentsIntersect(a, b, bl, tl)
    }

    /// Even-odd point-in-polygon test.
    static func pointInPolygon(_ p: Point, _ polygon: [Point]) -> Bool {
        var inside = false
        guard var b = polygon.last else { return false }
        for a in polygon {
            if (a.y > p.y) != (b.y > p.y) {
                let x = ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
                if p.x < x { inside.toggle() }
            }
            b = a
        }
        return inside
    }

    // ------------------------------------------------------------- ellipses
    // Exact (zoom-independent) ellipse queries for an axis-aligned ellipse centred
    // on the origin with semi-axes rx, ry > 0. Callers move points into that frame.
    // All math is relative (p / r), so it holds at any scale.

    /// (x/rx)^2 + (y/ry)^2: < 1 inside, 1 on the outline, > 1 outside.
    static func ellipseLevel(_ p: Point, _ rx: Double, _ ry: Double) -> Double {
        let u = p.x / rx
        let v = p.y / ry
        return u * u + v * v
    }

    /// Bisection for Eberly's root (robust; stops when the interval no longer shrinks).
    private static func ellipseRoot(_ r0: Double, _ z0: Double, _ z1: Double, _ g: Double) -> Double {
        let n0 = r0 * z0
        var s0 = z1 - 1
        var s1 = g < 0 ? 0 : hypot(n0, z1) - 1
        var s = 0.0
        for _ in 0..<1100 {
            s = (s0 + s1) / 2
            if s == s0 || s == s1 { break }
            let a = n0 / (s + r0)
            let b = z1 / (s + 1)
            let v = a * a + b * b - 1
            if v > 0 { s0 = s } else if v < 0 { s1 = s } else { break }
        }
        return s
    }

    /// Euclidean distance from `p` to the OUTLINE of the ellipse (from inside or
    /// outside). D. Eberly, "Distance from a Point to an Ellipse".
    static func distanceToEllipse(_ p: Point, _ rx: Double, _ ry: Double) -> Double {
        // Work in the first quadrant with e0 >= e1.
        var y0 = abs(p.x)
        var y1 = abs(p.y)
        var e0 = rx
        var e1 = ry
        if e1 > e0 {
            swap(&e0, &e1)
            swap(&y0, &y1)
        }
        if y1 > 0 {
            if y0 > 0 {
                let z0 = y0 / e0
                let z1 = y1 / e1
                let g = z0 * z0 + z1 * z1 - 1
                if g == 0 { return 0 }
                let r0 = (e0 / e1) * (e0 / e1)
                let sbar = ellipseRoot(r0, z0, z1, g)
                let x0 = (r0 * y0) / (sbar + r0)
                let x1 = y1 / (sbar + 1)
                return hypot(x0 - y0, x1 - y1)
            }
            return abs(y1 - e1)
        }
        let numer0 = e0 * y0
        let denom0 = e0 * e0 - e1 * e1
        if numer0 < denom0 {
            let xde0 = numer0 / denom0
            let x0 = e0 * xde0
            let x1 = e1 * max(0, 1 - xde0 * xde0).squareRoot()
            return hypot(x0 - y0, x1)
        }
        return abs(y0 - e0)
    }

    /// Distance between segment a-b and the ellipse OUTLINE (0 when the segment
    /// crosses or touches it). `filled`: the interior counts too, so a segment
    /// inside the ellipse is at distance 0.
    static func segmentEllipseDistance(_ a: Point, _ b: Point, _ rx: Double, _ ry: Double, _ filled: Bool) -> Double {
        let ux = a.x / rx
        let uy = a.y / ry
        let du = (b.x - a.x) / rx
        let dv = (b.y - a.y) / ry
        // level(t) - 1 along the segment is the convex quadratic A t^2 + B t + C.
        let A = du * du + dv * dv
        let B = 2 * (ux * du + uy * dv)
        let C = ux * ux + uy * uy - 1
        func at(_ t: Double) -> Double { (A * t + B) * t + C }
        let tMin = A > 0 ? max(0, min(1, -B / (2 * A))) : 0
        let minF = min(at(0), at(1), at(tMin))
        let maxF = max(at(0), at(1))
        if minF <= 0 && (filled || maxF >= 0) { return 0 }
        if maxF < 0 {
            // Fully inside: distance to the boundary is concave there, so an end is closest.
            return min(distanceToEllipse(a, rx, ry), distanceToEllipse(b, rx, ry))
        }
        // Fully outside a convex region: the distance is convex along the segment.
        func d(_ t: Double) -> Double {
            distanceToEllipse(Point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t), rx, ry)
        }
        var lo = 0.0
        var hi = 1.0
        var i = 0
        while i < 80 && hi - lo > 1e-15 {
            let m1 = lo + (hi - lo) / 3
            let m2 = hi - (hi - lo) / 3
            if d(m1) <= d(m2) { hi = m2 } else { lo = m1 }
            i += 1
        }
        return min(d(0), d(1), d((lo + hi) / 2))
    }

    // ------------------------------------------------------------- strokes, angles, curves

    /// Ramer-Douglas-Peucker simplification. `tolerance` is in the same units as the points.
    static func simplifyPoints(_ points: [Point], _ tolerance: Double) -> [Point] {
        if points.count <= 2 || !(tolerance > 0) { return points }
        let keep = simplifyMask(points.count, tolerance) { i, first, last in
            distanceToSegment(points[i], points[first], points[last])
        }
        return zip(points, keep).compactMap { $1 ? $0 : nil }
    }

    /// The Douglas-Peucker loop: which of `count` items stay, given the error item i
    /// would have if everything between `first` and `last` were dropped.
    static func simplifyMask(_ count: Int, _ tolerance: Double, _ error: (_ i: Int, _ first: Int, _ last: Int) -> Double) -> [Bool] {
        var keep = [Bool](repeating: false, count: count)
        if count == 0 { return keep }
        keep[0] = true
        keep[count - 1] = true
        // Iterative to avoid deep recursion on long strokes.
        var stack: [(Int, Int)] = [(0, count - 1)]
        while let (first, last) = stack.popLast() {
            if last - first < 2 { continue }
            var maxD = -1.0
            var idx = -1
            for i in (first + 1)..<last {
                let d = error(i, first, last)
                if d > maxD {
                    maxD = d
                    idx = i
                }
            }
            if idx != -1 && maxD > tolerance {
                keep[idx] = true
                stack.append((first, idx))
                stack.append((idx, last))
            }
        }
        return keep
    }

    /// Normalize an angle to (-PI, PI].
    static func normalizeAngle(_ a: Double) -> Double {
        if !a.isFinite { return 0 }
        let twoPi = Double.pi * 2
        var r = a.truncatingRemainder(dividingBy: twoPi)
        if r <= -Double.pi { r += twoPi } else if r > Double.pi { r -= twoPi }
        return r
    }

    /// Snap an angle to the nearest multiple of `step` radians.
    static func snapAngle(_ a: Double, _ step: Double) -> Double {
        if !(step > 0) { return a }
        return jsRound(a / step) * step
    }

    /// Point on the quadratic curve start -> end that passes through `mid` at t=0.5, at parameter t.
    static func curveThroughPoint(_ start: Point, _ mid: Point, _ end: Point, _ t: Double) -> Point {
        let c = curveControlPoint(start, mid, end)
        let u = 1 - t
        return Point(
            u * u * start.x + 2 * u * t * c.x + t * t * end.x,
            u * u * start.y + 2 * u * t * c.y + t * t * end.y)
    }

    /// Bezier control point for the curve above: 2*mid - (start+end)/2.
    static func curveControlPoint(_ start: Point, _ mid: Point, _ end: Point) -> Point {
        Point(2 * mid.x - (start.x + end.x) / 2, 2 * mid.y - (start.y + end.y) / 2)
    }

    static func flatToPoints(_ flat: [Double]) -> [Point] {
        var out: [Point] = []
        out.reserveCapacity(flat.count / 2)
        var i = 0
        while i + 1 < flat.count {
            out.append(Point(flat[i], flat[i + 1]))
            i += 2
        }
        return out
    }

    static func pointsToFlat(_ points: [Point]) -> [Double] {
        var out: [Double] = []
        out.reserveCapacity(points.count * 2)
        for p in points {
            out.append(p.x)
            out.append(p.y)
        }
        return out
    }
}
