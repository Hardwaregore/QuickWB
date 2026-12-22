import Foundation

/// src/render/widths.ts: outline of a stroke whose width varies along it (pen pressure and tilt).
///
/// THE INK
///  Two steps: flattenWidths turns the input points into the flattened centre line with a half-width at each of its
///  points, widthsOutline turns that into polygons. The ink is the union of the discs at the flattened points and,
///  between two neighbours, everything between the outer tangent lines of their discs. All polygons wind the same way
///  and go into ONE path filled once with the nonzero rule, so opacity stays even where they overlap.
///
/// BAND between a disc (A, ra) and a disc (B, rb), with u the unit vector from A to B and len their distance:
///    s = (ra - rb) / len,  c = sqrt(1 - s * s)
///    left normal  L = u * s + perp(u) * c      perp(x, y) = (-y, x)
///    right normal R = u * s - perp(u) * c
///  The band is the polygon A + R * ra, B + R * rb, B, B + L * rb, A + L * ra, A. When |ra - rb| >= len the smaller
///  disc lies inside the larger one: no band, the larger disc is all the ink.
///
/// JOINTS. Bands that follow each other are joined into one polygon that goes forwards along their right sides and back
///  along their left sides. Where two bands meet at a disc (A, ra) the right normal turns by
///  angle(u, u') + asin(s') - asin(s) and the left one, counted the other way round, by -angle(u, u') + asin(s') - asin(s).
///  Above 0 there is a gap: the outline follows the disc. Below 0 the bands overlap: the outline turns where the tangent
///  lines cross, if that is at most half of either side, else it goes through the centre A.
///
/// ENDS. The first disc is followed around the back, the last around the front. A polygon also ends at a disc that holds
///  the next one (round) or lies in it (straight through the centre), and where the ink leaves the clip box.
enum WidthOutline {
    /// How far a drawn edge may be from the true one, points.
    static let widthTolerance = 0.125
    private static let maxDepth = 48
    /// Pieces a stroke is flattened into at most, unless it has more points than half of that: far more than any drawn
    /// stroke needs. Only one far larger than the view whose edge keeps passing by it gets there; the rest is straight.
    private static let maxPieces = 20_000
    /// Arcs up to this radius have even steps; larger ones are refined only where they show.
    private static let plainArc = 512.0

    /// A flattened centre line: flat points, and the half-width at each of them.
    struct WidthLine: Equatable {
        var pts: [Double] = []
        var half: [Double] = []

        fileprivate mutating func add(_ x: Double, _ y: Double, _ r: Double) {
            pts.append(x)
            pts.append(y)
            half.append(r)
        }
    }

    /// The centre line of a freehand stroke through (xs[i], ys[i]) with half-width half[i] there: the line an even stroke
    /// has (straight to the first midpoint, a quadratic from midpoint to midpoint, straight to the last point). The
    /// half-width is the mean of both neighbours at a midpoint, half[i] in the middle (t = 0.5) of the quadratic of point
    /// i, and linear in t between those. Quadratics are halved until neither the line nor the half-width is off by more
    /// than `tol`, but only where the ink can show in `view`, and into maxPieces at most.
    static func flattenWidths(_ xs: [Double], _ ys: [Double], _ half: [Double], _ view: Box, _ tol: Double = widthTolerance) -> WidthLine {
        let n = min(xs.count, ys.count, half.count)
        var out = WidthLine()
        if n == 0 { return out }
        out.pts.reserveCapacity(4 * n)
        out.half.reserveCapacity(2 * n)
        let limit = max(maxPieces, 2 * n)
        out.add(xs[0], ys[0], half[0])
        if n > 2 {
            var x = (xs[0] + xs[1]) / 2
            var y = (ys[0] + ys[1]) / 2
            var r = (half[0] + half[1]) / 2
            out.add(x, y, r)
            for i in 1..<n - 1 {
                let x1 = (xs[i] + xs[i + 1]) / 2
                let y1 = (ys[i] + ys[i + 1]) / 2
                let r1 = (half[i] + half[i + 1]) / 2
                quadPiece(&out, x, y, xs[i], ys[i], x1, y1, r, half[i], r1, view, tol, limit, 0)
                x = x1
                y = y1
                r = r1
            }
        }
        if n > 1 { out.add(xs[n - 1], ys[n - 1], half[n - 1]) }
        return out
    }

    /// The quadratic (x0, y0) -(cx, cy)- (x1, y1) without its start; its half-width is r0, rm, r1 at t = 0, 0.5, 1.
    private static func quadPiece(
        _ out: inout WidthLine, _ x0: Double, _ y0: Double, _ cx: Double, _ cy: Double, _ x1: Double, _ y1: Double,
        _ r0: Double, _ rm: Double, _ r1: Double, _ view: Box, _ tol: Double, _ limit: Int, _ depth: Int
    ) {
        // Distance of the curve from its chord, and of the half-width from a linear one, at t = 0.5.
        let err = max(Clip.length(x0 - 2 * cx + x1, y0 - 2 * cy + y1) / 4, abs(rm - (r0 + r1) / 2))
        if !(err > tol) || !err.isFinite || depth >= maxDepth || out.half.count >= limit
            || !shows(x0, y0, cx, cy, x1, y1, r0, rm, r1, view)
        {
            out.add(x1, y1, r1)
            return
        }
        let ax = (x0 + cx) / 2
        let ay = (y0 + cy) / 2
        let bx = (cx + x1) / 2
        let by = (cy + y1) / 2
        let mx = (ax + bx) / 2
        let my = (ay + by) / 2
        quadPiece(&out, x0, y0, ax, ay, mx, my, r0, (r0 + rm) / 2, rm, view, tol, limit, depth + 1)
        quadPiece(&out, mx, my, bx, by, x1, y1, rm, (rm + r1) / 2, r1, view, tol, limit, depth + 1)
    }

    /// Can the detail of this piece be seen: its ink reaches the view, and no end disc hides the view whole.
    private static func shows(
        _ x0: Double, _ y0: Double, _ cx: Double, _ cy: Double, _ x1: Double, _ y1: Double, _ r0: Double, _ rm: Double, _ r1: Double,
        _ view: Box
    ) -> Bool {
        let dx = max(0, view.x0 - max(x0, cx, x1), min(x0, cx, x1) - view.x1)
        let dy = max(0, view.y0 - max(y0, cy, y1), min(y0, cy, y1) - view.y1)
        if !(Clip.length(dx, dy) <= max(r0, rm, r1)) { return false }
        return !(Clip.discCoversBox(x0, y0, r0, view) || Clip.discCoversBox(x1, y1, r1, view))
    }

    /// The polygons of the ink (see above) along a flattened centre line, to be put in one path and filled once with the
    /// nonzero rule. What cannot show in `clip` is left out; polygons with coordinates too large for a context are cut to
    /// `clip`. When one disc covers all of `clip`, the result is just that rectangle.
    ///
    /// Degenerate input: points that are not finite or have no width are skipped, a point repeated with the same
    /// half-width counts once, a single point is a disc, and repeated points of different widths (or any disc inside its
    /// neighbour's) are the larger disc.
    static func widthsOutline(_ line: WidthLine, _ clip: Box, _ tol: Double = widthTolerance) -> [[Double]] {
        var x: [Double] = []
        var y: [Double] = []
        var r: [Double] = []
        x.reserveCapacity(line.half.count)
        y.reserveCapacity(line.half.count)
        r.reserveCapacity(line.half.count)
        for i in 0..<min(line.half.count, line.pts.count / 2) {
            let px = line.pts[2 * i]
            let py = line.pts[2 * i + 1]
            let pr = line.half[i]
            if !(pr > 0) || !px.isFinite || !py.isFinite || !pr.isFinite { continue }
            if let last = r.indices.last, x[last] == px, y[last] == py, r[last] == pr { continue }
            if Clip.discCoversBox(px, py, pr, clip) { return [[clip.x0, clip.y0, clip.x1, clip.y0, clip.x1, clip.y1, clip.x0, clip.y1]] }
            x.append(px)
            y.append(py)
            r.append(pr)
        }
        var out = Outliner(clip: clip, tol: tol)
        out.run(x, y, r)
        return out.polys
    }

    private struct Outliner {
        let clip: Box
        let tol: Double
        var polys: [[Double]] = []

        // The polygon being built: the points along its right side (from the start, which may be a round end, on), and
        // along its left side, both forwards.
        private var right: [Double] = []
        private var left: [Double] = []

        init(clip: Box, tol: Double) { self.clip = clip; self.tol = tol }

        private mutating func emit(_ poly: [Double]) {
            let cut = Clip.exceedsLimit(poly) ? Clip.clipPolygon(poly, clip) : poly
            if cut.count >= 6 { polys.append(cut) }
        }

        private mutating func close() {
            if right.isEmpty { return }
            right.reserveCapacity(right.count + left.count)
            for k in stride(from: left.count - 2, through: 0, by: -2) {
                right.append(left[k])
                right.append(left[k + 1])
            }
            emit(right)
            right.removeAll(keepingCapacity: true)
            left.removeAll(keepingCapacity: true)
        }

        mutating func run(_ x: [Double], _ y: [Double], _ r: [Double]) {
            let n = r.count
            // The band before the current point: does it exist, its direction, s and normals, and the length of its sides.
            var before = false
            var pux = 0.0, puy = 0.0, ps = 0.0
            var pLx = 0.0, pLy = 0.0, pRx = 0.0, pRy = 0.0
            var pSide = 0.0
            /// The current point's disc lies inside the previous point's.
            var inside = false
            for i in 0..<n {
                let last = i == n - 1
                var ax = x[i]
                var ay = y[i]
                var ra = r[i]
                var bx = last ? ax : x[i + 1]
                var by = last ? ay : y[i + 1]
                var rb = last ? ra : r[i + 1]
                let dx = bx - ax
                let dy = by - ay
                let dr = ra - rb
                let len = Clip.length(dx, dy)
                if !(len > abs(dr)) {
                    // No band after this point: it is the last one, or one of this disc and the next holds the other.
                    if dr < 0 {
                        if !right.isEmpty { right.append(contentsOf: [ax, ay]) }
                    } else if !right.isEmpty {
                        arc(&right, ax, ay, ra, pRx, pRy, Double.pi - 2 * asin(ps), clip, tol)
                    } else if !inside && Clip.boxIntersects(clip, ax - ra, ay - ra, ax + ra, ay + ra) {
                        var disc: [Double] = []
                        arc(&disc, ax, ay, ra, 1, 0, 2 * Double.pi, clip, tol)
                        emit(disc)
                    }
                    close()
                    inside = !last && dr >= 0
                    before = false
                    continue
                }
                let s = dr / len
                let c = (1 - s * s).squareRoot()
                let ux = dx / len
                let uy = dy / len
                let Lx = ux * s - uy * c
                let Ly = uy * s + ux * c
                let Rx = ux * s + uy * c
                let Ry = uy * s - ux * c
                var side = len * c

                let g = max(ra, rb)
                var shown = Clip.boxIntersects(clip, min(ax, bx) - g, min(ay, by) - g, max(ax, bx) + g, max(ay, by) + g)
                var cutStart = false
                var cutEnd = false
                let limit = Clip.clipLimit
                if shown && (abs(ax) > limit || abs(ay) > limit || abs(bx) > limit || abs(by) > limit) {
                    // Far-reaching: only the part whose ink can show, for precision. (An end cut off is out of reach, its joint too.)
                    let m = g + 2
                    if let (t0, t1) = Clip.clipSegment(
                        ax, ay, bx, by, Box(x0: clip.x0 - m, y0: clip.y0 - m, x1: clip.x1 + m, y1: clip.y1 + m))
                    {
                        if t1 < 1 {
                            bx = ax + dx * t1
                            by = ay + dy * t1
                            rb = ra - dr * t1
                            cutEnd = true
                        }
                        if t0 > 0 {
                            ax += dx * t0
                            ay += dy * t0
                            ra -= dr * t0
                            cutStart = true
                        }
                        side *= t1 - t0
                    } else {
                        shown = false
                    }
                }
                if !right.isEmpty && (!shown || cutStart) {
                    right.append(contentsOf: [x[i], y[i]])
                    close()
                }
                if shown {
                    if !right.isEmpty {
                        let turn = pux * ux + puy * uy
                        let cosine = min(1, pLx * Lx + pLy * Ly, pRx * Rx + pRy * Ry)
                        let onRight: Double
                        let onLeft: Double
                        if turn > 0 && ra * (1 - ((1 + cosine) / 2).squareRoot()) <= tol / 2 {
                            // Almost straight, as nearly all of them are: only the signs matter, and the sines have them.
                            onRight = pRx * Ry - pRy * Rx
                            onLeft = pLy * Lx - pLx * Ly
                        } else {
                            let angle = atan2(pux * uy - puy * ux, turn)
                            let lean = asin(s) - asin(ps)
                            onRight = lean + angle
                            onLeft = lean - angle
                        }
                        let least = min(pSide, side) / 2
                        if onRight >= 0 {
                            arc(&right, ax, ay, ra, pRx, pRy, onRight, clip, tol)
                        } else {
                            overlap(&right, ax, ay, ra, pRx, pRy, Rx, Ry, onRight, least)
                        }
                        if onLeft >= 0 {
                            arc(&left, ax, ay, ra, pLx, pLy, -onLeft, clip, tol)
                        } else {
                            overlap(&left, ax, ay, ra, pLx, pLy, Lx, Ly, onLeft, least)
                        }
                    } else if !before && !inside {
                        right.append(ax + Lx * ra)
                        right.append(ay + Ly * ra)
                        arc(&right, ax, ay, ra, Lx, Ly, Double.pi + 2 * asin(s), clip, tol)
                    } else {
                        right.append(contentsOf: [ax + Lx * ra, ay + Ly * ra, ax, ay, ax + Rx * ra, ay + Ry * ra])
                    }
                    right.append(bx + Rx * rb)
                    right.append(by + Ry * rb)
                    left.append(bx + Lx * rb)
                    left.append(by + Ly * rb)
                    if cutEnd {
                        right.append(contentsOf: [bx, by])
                        close()
                    }
                }
                before = true
                inside = false
                pux = ux
                puy = uy
                ps = s
                pLx = Lx
                pLy = Ly
                pRx = Rx
                pRy = Ry
                pSide = side
            }
        }
    }

    /// Follows the circle (x, y, r) from its point at the unit vector (nx, ny) by `sweep` radians (either way round): the
    /// points after the first one, up to and including the last one.
    private static func arc(
        _ out: inout [Double], _ x: Double, _ y: Double, _ r: Double, _ nx: Double, _ ny: Double, _ sweep: Double, _ clip: Box, _ tol: Double
    ) {
        if r > plainArc {
            Clip.flattenArc(&out, x, y, nx * r, ny * r, -ny * r, nx * r, 0, sweep, clip, tol)
            return
        }
        let step = min(Double.pi / 4, 2 * acos(1 - min(1, tol / r)))
        let steps = (abs(sweep) / step).rounded(.up)
        let n = steps.isFinite ? max(1, Int(min(steps, 1e5))) : 1
        for k in 1...n {
            let c = cos((sweep * Double(k)) / Double(n)) * r
            let s = sin((sweep * Double(k)) / Double(n)) * r
            out.append(x + nx * c - ny * s)
            out.append(y + ny * c + nx * s)
        }
    }

    /// Continues a side of the outline, which has come to the previous band's tangent point on the disc (x, y, r), where
    /// the next band overlaps it by the angle -turn: P and N are the normals of the two there, `least` is half of the
    /// shorter band's side.
    private static func overlap(
        _ out: inout [Double], _ x: Double, _ y: Double, _ r: Double, _ Px: Double, _ Py: Double, _ Nx: Double, _ Ny: Double,
        _ turn: Double, _ least: Double
    ) {
        let cosine = Px * Nx + Py * Ny
        if turn > -Double.pi && r * (max(0, 1 - cosine) / (1 + cosine)).squareRoot() <= least {
            let k = r / (1 + cosine)
            out[out.count - 2] = x + (Px + Nx) * k
            out[out.count - 1] = y + (Py + Ny) * k
        } else {
            out.append(contentsOf: [x, y, x + Nx * r, y + Ny * r])
        }
    }
}
