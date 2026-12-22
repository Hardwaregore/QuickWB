import Foundation

/// What pen pressure and tilt did to a stroke: one factor of style.strokeWidth per point (`widths` of a path).
enum StrokeWidths {
    static let minFactor = 0.02
    static let maxFactor = 4.0

    static func clamp(_ v: Double) -> Double { min(maxFactor, max(minFactor, v)) }

    /// Three decimals, as factors are stored.
    static func round3(_ v: Double) -> Double { Geometry.jsRound(v * 1000) / 1000 }

    /// Factors a recorder may store: clamped and rounded. A non-finite one counts as 1.
    static func stored(_ widths: [Double]) -> [Double] { widths.map { round3(clamp($0.isFinite ? $0 : 1)) } }

    /// Widths that fit a path of `pointCount` points, each clamped, else nil.
    static func sanitize(_ raw: [Double]?, _ pointCount: Int) -> [Double]? {
        guard let raw, pointCount > 0, raw.count == pointCount, raw.allSatisfy(\.isFinite) else { return nil }
        return raw.allSatisfy { $0 >= minFactor && $0 <= maxFactor } ? raw : raw.map(clamp)
    }

    /// The same from untrusted JSON.
    static func sanitize(_ raw: JSONValue?, _ pointCount: Int) -> [Double]? {
        guard case .array(let items)? = raw, items.count == pointCount else { return nil }
        var out: [Double] = []
        out.reserveCapacity(items.count)
        for item in items {
            guard case .number(let n) = item else { return nil }
            out.append(n)
        }
        return sanitize(out, pointCount)
    }

    /// The largest factor; 1 for an even stroke.
    static func maxFactor(_ widths: [Double]?) -> Double {
        guard let widths, let first = widths.first else { return 1 }
        return widths.withUnsafeBufferPointer { $0.reduce(first) { $1 > $0 ? $1 : $0 } }
    }

    /// The widths the element is drawn with: only solid pen strokes vary, everything else is an even stroke.
    static func drawn(_ el: WBElement) -> [Double]? {
        guard case .path(let points, false, let widths?) = el.content, el.style.dash == .solid,
            !widths.isEmpty, widths.count * 2 == points.count
        else { return nil }
        return widths
    }

    /// Ramer-Douglas-Peucker for a pressure stroke: a point stays when dropping it would move the edge of the ink
    /// (centre line plus half width) by more than `tolerance`, which is in the units of the points, as is `strokeWidth`.
    /// `corners`: keeps more points where the stroke turns sharply.
    static func simplify(
        points: [Point], widths: [Double], tolerance: Double, strokeWidth: Double, corners: Bool = false
    ) -> (points: [Point], widths: [Double]) {
        if points.count <= 2 || points.count != widths.count || !(tolerance > 0) { return (points, widths) }
        var keep = mask(points, widths, tolerance, strokeWidth)
        if corners { keepCorners(points, &keep, tolerance) }
        var outPoints: [Point] = []
        var outWidths: [Double] = []
        for i in points.indices where keep[i] {
            outPoints.append(points[i])
            outWidths.append(widths[i])
        }
        return (outPoints, outWidths)
    }

    private static func mask(_ points: [Point], _ widths: [Double], _ tolerance: Double, _ strokeWidth: Double) -> [Bool] {
        let half = strokeWidth.isFinite && strokeWidth > 0 ? strokeWidth / 2 : 0
        return Geometry.simplifyMask(points.count, tolerance) { i, first, last in
            let p = points[i]
            let a = points[first]
            let b = points[last]
            let dx = b.x - a.x
            let dy = b.y - a.y
            let len2 = dx * dx + dy * dy
            // Where the pen stood still there is no direction: the width changes with the points.
            let t = len2 > 0 && len2.isFinite
                ? max(0, min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
                : Double(i - first) / Double(last - first)
            let off = hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
            return off + abs(widths[i] - (widths[first] + t * (widths[last] - widths[first]))) * half
        }
    }

    /// A stroke is drawn as curves from middle to middle between its points: with only far neighbours left, the tip of a
    /// sharp turn (the top of an i) is cut off. There, points close to it stay too.
    private static func keepCorners(_ points: [Point], _ keep: inout [Bool], _ tolerance: Double) {
        let kept = points.indices.filter { keep[$0] }
        guard kept.count > 2 else { return }
        for k in 1..<kept.count - 1 {
            let i = kept[k]
            let p = points[i]
            var a = kept[k - 1]
            var b = kept[k + 1]
            // How far the curve passes from the point.
            while hypot(points[a].x - 2 * p.x + points[b].x, points[a].y - 2 * p.y + points[b].y) / 8 > 3 * tolerance {
                let before = i - a > 1 ? Geometry.distance(points[a], p) : -1
                let after = b - i > 1 ? Geometry.distance(points[b], p) : -1
                if before < 0, after < 0 { break }
                if before >= after { a = (a + i + 1) / 2 } else { b = (b + i) / 2 }
            }
            keep[a] = true
            keep[b] = true
        }
    }
}
