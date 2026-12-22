import Foundation

/// plot.ts traceCurve: traces (fx(t), fy(t)) for t in [t0, t1] into polylines (graph coordinates, not yet clipped).
///
/// `base` uniform intervals are refined level by level (so a busy curve is refined evenly until the budget runs
/// out) wherever the midpoint is off the chord or the step is long, but only where the curve can be visible. A step
/// that stays long at the finest level is bisected further: a continuous curve shrinks with the interval, a jump
/// (floor) keeps its size and a pole (tan) grows, and in the last two cases the polyline is broken there. Where the
/// curve leaves its domain (sqrt at 0, ln at 0) the edge is located by bisection so the curve reaches it.
struct CurveTracer {
    /// Budget of curve evaluations for the sampling and refinement of one curve.
    private static let maxEvals = 4000
    /// Extra evaluations that only discontinuity checks may use, so poles are still found when refinement used the budget.
    private static let checkReserve = 800
    /// Refinement levels below the base grid.
    private static let maxDepth = 8
    /// Flatness tolerance in window units (1 = the window's width / height): about a third of a pixel.
    private static let flatTol = 0.001
    /// A step longer than this (window units) is always refined, whatever its midpoint says.
    private static let steep = 0.125
    /// At the finest level, steps longer than this are checked for a jump / pole before being drawn.
    private static let jumpTol = 4 * flatTol
    private static let edgeIterations = 24
    private static let jumpIterations = 16
    /// A prime stride for visiting a refinement level out of order.
    private static let scatter = 7919

    static func trace(_ fx: Plot.Fn1, _ fy: Plot.Fn1, _ t0: Double, _ t1: Double, _ base: Int, _ win: PlotWindow) -> [[Point]] {
        withoutActuallyEscaping(fx) { fx in
            withoutActuallyEscaping(fy) { fy in
                var tracer = CurveTracer(fx: fx, fy: fy, win: win)
                return tracer.run(t0, t1, base)
            }
        }
    }

    private struct Sample {
        let t: Double
        let x: Double
        let y: Double
        /// No line from this sample to the next one (in t order).
        var breakAfter = false
        var finite: Bool { x.isFinite && y.isFinite }
    }
    /// Two samples, a before b in t.
    private struct Step {
        let a: Int
        let b: Int
        let depth: Int
    }

    private let fx: Plot.Fn1
    private let fy: Plot.Fn1
    private let win: PlotWindow
    private let w: Double
    private let h: Double
    private var samples: [Sample] = []
    private var queue: [Step] = []
    /// Left end of the bracket isJump() narrowed the discontinuity down to.
    private var jumpA = 0

    private init(fx: @escaping Plot.Fn1, fy: @escaping Plot.Fn1, win: PlotWindow) {
        self.fx = fx
        self.fy = fy
        self.win = win
        w = win.xMax - win.xMin
        h = win.yMax - win.yMin
    }

    private var evals: Int { samples.count }

    private mutating func sample(_ t: Double) -> Int {
        samples.append(Sample(t: t, x: fx(t), y: fy(t)))
        return samples.count - 1
    }

    /// Distance between two samples in window units.
    private func dist(_ i: Int, _ j: Int) -> Double {
        hypot((samples[j].x - samples[i].x) / w, (samples[j].y - samples[i].y) / h)
    }

    /// Bisect [a, b] towards its longer half; true when the step does not shrink (a jump or a pole).
    private mutating func isJump(_ ia: Int, _ ib: Int) -> Bool {
        let start = dist(ia, ib)
        var a = ia
        var b = ib
        var d = start
        for k in 0..<Self.jumpIterations {
            let tm = (samples[a].t + samples[b].t) / 2
            if tm == samples[a].t || tm == samples[b].t { break }
            let m = sample(tm)
            if !samples[m].finite { break }  // a pole hit exactly: the non-finite sample splits the polyline by itself
            let da = dist(a, m)
            let db = dist(m, b)
            if da >= db {
                b = m
                d = da
            } else {
                a = m
                d = db
            }
            // A smooth curve halves the step every time; no need to go on once that is clear.
            if k >= 3 && d < 0.2 * start { return false }
        }
        jumpA = a
        return d > 0.5 * start
    }

    private mutating func refine(_ step: Step) {
        let ia = step.a
        let ib = step.b
        let a = samples[ia]
        let b = samples[ib]
        let fa = a.finite
        let fb = b.finite
        if !fa && !fb { return }

        if fa != fb {
            // Domain edge (or a pole hit exactly): walk the finite end towards it.
            if evals + Self.edgeIterations > Self.maxEvals { return }
            let start = fa ? ia : ib
            var good = start
            var badT = fa ? b.t : a.t
            for _ in 0..<Self.edgeIterations {
                let tm = (samples[good].t + badT) / 2
                if tm == samples[good].t || tm == badT { break }
                let m = sample(tm)
                if samples[m].finite { good = m } else { badT = tm }
            }
            if good != start && step.depth < Self.maxDepth {
                queue.append(fa ? Step(a: start, b: good, depth: step.depth + 1) : Step(a: good, b: start, depth: step.depth + 1))
            }
            return
        }

        let ua = (a.x - win.xMin) / w
        let ub = (b.x - win.xMin) / w
        let va = (a.y - win.yMin) / h
        let vb = (b.y - win.yMin) / h
        // Both ends beyond the same edge of the window: nothing of this step can be seen.
        if (ua < 0 && ub < 0) || (ua > 1 && ub > 1) || (va < 0 && vb < 0) || (va > 1 && vb > 1) { return }
        let length = hypot(ub - ua, vb - va)
        let tm = (a.t + b.t) / 2

        if step.depth >= Self.maxDepth || evals >= Self.maxEvals || tm == a.t || tm == b.t {
            if length <= Self.jumpTol { return }
            if evals + Self.jumpIterations <= Self.maxEvals + Self.checkReserve {
                if isJump(ia, ib) { samples[jumpA].breakAfter = true }
            } else if (va < 0 && vb > 1) || (va > 1 && vb < 0) || (ua < 0 && ub > 1) || (ua > 1 && ub < 0) {
                // Out of budget: at least never draw a line right across the window.
                samples[ia].breakAfter = true
            }
            return
        }

        let im = sample(tm)
        let m = samples[im]
        if m.finite {
            let um = (m.x - win.xMin) / w
            let vm = (m.y - win.yMin) / h
            let off = hypot(um - (ua + ub) / 2, vm - (va + vb) / 2)
            if off <= Self.flatTol && length <= Self.steep { return }
        }
        queue.append(Step(a: ia, b: im, depth: step.depth + 1))
        queue.append(Step(a: im, b: ib, depth: step.depth + 1))
    }

    private mutating func run(_ t0: Double, _ t1: Double, _ base: Int) -> [[Point]] {
        samples.reserveCapacity(Self.maxEvals + Self.checkReserve + 32)
        var last = sample(t0)
        for i in 1...base {
            let next = sample(i == base ? t1 : t0 + ((t1 - t0) * Double(i)) / Double(base))
            queue.append(Step(a: last, b: next, depth: 0))
            last = next
        }

        // One refinement level at a time, each in a scattered order: when the budget runs out in the
        // middle of a level, the detail it bought is spread over the whole curve instead of its start.
        var levelStart = 0
        while levelStart < queue.count {
            let levelEnd = queue.count
            let count = levelEnd - levelStart
            let stride = count % Self.scatter == 0 ? 1 : Self.scatter
            for k in 0..<count { refine(queue[levelStart + (k * stride) % count]) }
            levelStart = levelEnd
        }

        let order = samples.indices.sorted { samples[$0].t != samples[$1].t ? samples[$0].t < samples[$1].t : $0 < $1 }
        var pieces: [[Point]] = []
        var piece: [Point] = []
        func flush() {
            if piece.count >= 2 { pieces.append(piece) }
            piece.removeAll(keepingCapacity: true)
        }
        for i in order {
            let s = samples[i]
            if !s.finite {
                flush()
                continue
            }
            piece.append(Point(s.x, s.y))
            if s.breakAfter { flush() }
        }
        flush()
        return pieces
    }
}

/// plot.ts traceImplicit / marchSquares: marching squares for F(x, y) = 0.
struct ImplicitTracer {
    /// Cells per axis of the marching-squares grid.
    private static let grid = 160
    /// Iterations that pin a pole / jump down once a sign change turned out not to be a root.
    private static let pinIterations = 30
    /// How many of the poles / jumps found in one grid column (or row) are pinned down, and in total.
    private static let pinsPerLine = 6
    private static let maxPins = 600
    /// At most this many singular lines per axis get extra grid lines (more: the grid is left alone).
    private static let maxSingularLines = 12

    /// Trace F(x, y) = 0 inside the window (not yet clipped). Where F has poles or jumps along vertical / horizontal
    /// lines (1/x, tan x, floor y), the curve usually runs off to infinity right beside them, inside a single grid
    /// cell; a second pass with grid lines closing in on those lines follows it there.
    static func trace(_ F: Plot.Fn2, _ win: PlotWindow) -> [[Point]] {
        let hx = (win.xMax - win.xMin) / Double(grid)
        let hy = (win.yMax - win.yMin) / Double(grid)
        let gx = gridAxis(win.xMin, win.xMax, 0.37)
        let gy = gridAxis(win.yMin, win.yMax, 0.41)
        return withoutActuallyEscaping(F) { F in
            var first = ImplicitTracer(F: F, gx: gx, gy: gy, findsSingular: true)
            let chains = first.march()
            let linesX = singularLines(first.singularX, hx)
            let linesY = singularLines(first.singularY, hy)
            if linesX.isEmpty && linesY.isEmpty { return chains }
            var second = ImplicitTracer(F: F, gx: refineAxis(gx, linesX, hx), gy: refineAxis(gy, linesY, hy), findsSingular: false)
            return second.march()
        }
    }

    /// Grid coordinates along one axis: slightly more than [min, max] and deliberately not aligned with it, so grid
    /// lines do not sit on round coordinates (where equations tend to be exactly zero or undefined).
    private static func gridAxis(_ min: Double, _ max: Double, _ offset: Double) -> [Double] {
        let h = (max - min) / Double(grid)
        return (0..<(grid + 2)).map { min + (Double($0) - offset) * h }
    }

    /// Where sign changes that are no roots line up: the positions (along one axis) of poles / jumps that run
    /// parallel to the other axis, like x = 0 for 1/x. Positions shared by a few grid lines only do not count.
    private static func singularLines(_ found: [Double], _ h: Double) -> [Double] {
        let positions = found.sorted()
        var lines: [Double] = []
        var start = 0
        while start < positions.count {
            var end = start + 1
            while end < positions.count && positions[end] - positions[end - 1] <= h / 32 { end += 1 }
            if end - start >= 4 { lines.append(positions[(start + end) >> 1]) }
            start = end
        }
        return lines.count <= maxSingularLines ? lines : []
    }

    /// The axis with extra grid lines closing in on each singular line from both sides.
    private static func refineAxis(_ axis: [Double], _ lines: [Double], _ h: Double) -> [Double] {
        if lines.isEmpty { return axis }
        var values = axis
        for line in lines {
            var d = h / 4
            // h / 4 to h / 256 (counted: in a window of denormal size that is 0).
            for _ in 0..<4 {
                values.append(line - d)
                values.append(line + d)
                d /= 4
            }
        }
        values.sort()
        let first = axis[0]
        let last = axis[axis.count - 1]
        // Keep lines apart by more than rounding noise, and inside the original extent.
        let minGap = h / 4096
        var out: [Double] = []
        for v in values where v >= first && v <= last {
            if let prev = out.last, !(v - prev > minGap) { continue }
            out.append(v)
        }
        return out
    }

    private let F: Plot.Fn2
    private let gx: [Double]
    private let gy: [Double]
    private let findsSingular: Bool
    /// x of the poles / jumps found along horizontal edges, y of those along vertical edges.
    private(set) var singularX: [Double] = []
    private(set) var singularY: [Double] = []

    private var crossings: [Point] = []
    private var iterations = 0
    /// Per grid column (horizontal edges) and row (vertical edges): poles / jumps pinned so far, and the first position.
    private var pinCount: [Int] = []
    private var pinFirst: [Double] = []
    private var pinsLeft = maxPins

    private init(F: @escaping Plot.Fn2, gx: [Double], gy: [Double], findsSingular: Bool) {
        self.F = F
        self.gx = gx
        self.gy = gy
        self.findsSingular = findsSingular
    }

    private static func changes(_ a: Double, _ b: Double) -> Bool { a.isFinite && b.isFinite && (a < 0) != (b < 0) }

    /// Refines one sign change by bisection, which both places the crossing accurately and tells a root (the step in F
    /// across the bracket shrinks) from a pole or jump (it does not): those are not crossings.
    private mutating func locate(
        _ id: Int, _ line: Int, _ ax: Double, _ ay: Double, _ fa: Double, _ bx: Double, _ by: Double, _ fb: Double
    ) {
        // The largest step in F met on the way: towards a root the bracket's step falls well below it,
        // towards a pole or across a jump it does not.
        var scale = abs(fa) + abs(fb)
        var lo = 0.0
        var hi = 1.0
        var flo = fa
        var fhi = fb
        var defined = true
        var k = 0
        while k < iterations && defined {
            let tm = (lo + hi) / 2
            let fm = F(ax + (bx - ax) * tm, ay + (by - ay) * tm)
            if !fm.isFinite {
                lo = tm
                hi = tm
                defined = false
            } else if (fm < 0) == (flo < 0) {
                lo = tm
                flo = fm
                scale = max(scale, abs(fm))
            } else {
                hi = tm
                fhi = fm
                scale = max(scale, abs(fm))
            }
            k += 1
        }
        let left = abs(flo)
        let right = abs(fhi)
        if defined && left + right < 0.5 * scale {
            let t = left + right > 0 ? lo + ((hi - lo) * left) / (left + right) : lo
            crossings[id] = Point(ax + (bx - ax) * t, ay + (by - ay) * t)
            return
        }
        // A pole or a jump, not a root. Follow the sign change down to where exactly it is; a few
        // per column / row are enough to tell a line parallel to the axis from one that only passes through.
        if !findsSingular || pinCount[line] >= Self.pinsPerLine || pinsLeft <= 0 { return }
        pinsLeft -= 1
        k = iterations
        while k < Self.pinIterations && defined {
            let tm = (lo + hi) / 2
            let fm = F(ax + (bx - ax) * tm, ay + (by - ay) * tm)
            if !fm.isFinite {
                lo = tm
                hi = tm
                defined = false
            } else if (fm < 0) == (flo < 0) {
                lo = tm
                flo = fm
            } else {
                hi = tm
            }
            k += 1
        }
        let t = (lo + hi) / 2
        let horizontal = ay == by
        let at = horizontal ? ax + (bx - ax) * t : ay + (by - ay) * t
        if pinCount[line] == 0 { pinFirst[line] = at }
        // Not the same place as in the previous row / column: it is slanted, stop looking here.
        if abs(at - pinFirst[line]) > abs(horizontal ? bx - ax : by - ay) / 32 {
            pinCount[line] = Self.pinsPerLine
            return
        }
        pinCount[line] += 1
        if horizontal { singularX.append(at) } else { singularY.append(at) }
    }

    /// The zero set on the rectilinear grid gx x gy, chained into polylines (a closed curve repeats its first point).
    private mutating func march() -> [[Point]] {
        let cols = gx.count
        let rows = gy.count
        let nx = cols - 1
        let ny = rows - 1

        var values = [Double](repeating: 0, count: cols * rows)
        for j in 0..<rows {
            let y = gy[j]
            for i in 0..<cols { values[j * cols + i] = F(gx[i], y) }
        }

        // Edge ids: horizontal edge (i, j)-(i+1, j) is j * nx + i; vertical edge (i, j)-(i, j+1) follows.
        let horizontal = nx * rows
        let edges = horizontal + cols * ny

        var found = 0
        for j in 0..<rows {
            for i in 0..<cols {
                let v = values[j * cols + i]
                if i < nx && Self.changes(v, values[j * cols + i + 1]) { found += 1 }
                if j < ny && Self.changes(v, values[(j + 1) * cols + i]) { found += 1 }
            }
        }
        if found == 0 { return [] }
        crossings = [Point](repeating: Point(.nan, .nan), count: edges)
        // Keep the total work bounded for very busy equations.
        iterations = found <= 4000 ? 6 : found <= 12000 ? 3 : 2
        pinCount = [Int](repeating: 0, count: findsSingular ? nx + ny : 0)
        pinFirst = [Double](repeating: 0, count: pinCount.count)

        for j in 0..<rows {
            for i in 0..<cols {
                let v = values[j * cols + i]
                if i < nx {
                    let right = values[j * cols + i + 1]
                    if Self.changes(v, right) { locate(j * nx + i, i, gx[i], gy[j], v, gx[i + 1], gy[j], right) }
                }
                if j < ny {
                    let up = values[(j + 1) * cols + i]
                    if Self.changes(v, up) { locate(horizontal + j * cols + i, nx + j, gx[i], gy[j], v, gx[i], gy[j + 1], up) }
                }
            }
        }

        // Segments join the crossings of a cell; every edge is shared by two cells, so each crossing has at most two neighbours.
        var linkA = [Int32](repeating: -1, count: edges)
        var linkB = [Int32](repeating: -1, count: edges)
        var usedEdges: [Int] = []
        func link(_ a: Int, _ b: Int) {
            if crossings[a].x.isNaN || crossings[b].x.isNaN { return }
            for (from, to) in [(a, b), (b, a)] {
                if linkA[from] == -1 {
                    linkA[from] = Int32(to)
                    usedEdges.append(from)
                } else if linkB[from] == -1 {
                    linkB[from] = Int32(to)
                }
            }
        }
        for j in 0..<ny {
            for i in 0..<nx {
                let c0 = values[j * cols + i]
                let c1 = values[j * cols + i + 1]
                let c2 = values[(j + 1) * cols + i + 1]
                let c3 = values[(j + 1) * cols + i]
                if !c0.isFinite || !c1.isFinite || !c2.isFinite || !c3.isFinite { continue }
                let n0 = c0 < 0
                let n1 = c1 < 0
                let n2 = c2 < 0
                let n3 = c3 < 0
                let bottom = j * nx + i
                let top = (j + 1) * nx + i
                let left = horizontal + j * cols + i
                let right = left + 1
                switch (n0 != n1, n1 != n2, n2 != n3, n3 != n0) {
                case (true, true, false, false): link(bottom, right)
                case (true, false, true, false): link(bottom, top)
                case (true, false, false, true): link(bottom, left)
                case (false, true, true, false): link(right, top)
                case (false, true, false, true): link(right, left)
                case (false, false, true, true): link(top, left)
                case (true, true, true, true):
                    // Saddle: the centre decides which pair of opposite corners is cut off.
                    let centre = F((gx[i] + gx[i + 1]) / 2, (gy[j] + gy[j + 1]) / 2)
                    let centreNeg = centre.isFinite ? centre < 0 : (c0 + c1 + c2 + c3) / 4 < 0
                    if centreNeg == n0 {
                        link(bottom, right)
                        link(top, left)
                    } else {
                        link(left, bottom)
                        link(right, top)
                    }
                default: break
                }
            }
        }

        var visited = [Bool](repeating: false, count: edges)
        var chains: [[Point]] = []
        func walk(_ start: Int, closed: Bool) {
            var chain: [Point] = []
            var prev: Int32 = -1
            var at = start
            while at != -1 && !visited[at] {
                visited[at] = true
                chain.append(crossings[at])
                let next = linkA[at] != prev && linkA[at] != -1 ? linkA[at] : linkB[at] != prev ? linkB[at] : -1
                prev = Int32(at)
                at = Int(next)
            }
            if closed && chain.count > 2 { chain.append(chain[0]) }
            if chain.count >= 2 { chains.append(chain) }
        }
        for id in usedEdges where !visited[id] && linkB[id] == -1 { walk(id, closed: false) }
        for id in usedEdges where !visited[id] { walk(id, closed: true) }
        return chains
    }
}
