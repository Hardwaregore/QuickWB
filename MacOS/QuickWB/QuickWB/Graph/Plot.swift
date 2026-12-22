import Foundation

/// src/solve/plot.ts: curves as polylines in GRAPH coordinates (y up), ticks, and fitting the window. An
/// expression that does not compile yields no polylines, silly windows are replaced by defaults, and work is
/// bounded. See plot.ts for how a mislabelled curve kind is read.
enum Plot {
    static let defaultWindow = PlotWindow(xMin: -10, xMax: 10, yMin: -10, yMax: 10)
    static let twoPi = Double.pi * 2

    // MARK: - Ticks

    /// "Nice" tick positions (multiples of 1, 2 or 5 x 10^k) covering [min, max], about `target` of them (never more
    /// than 2 * target + 2), ascending, free of float noise. [] when the range is not finite or empty.
    static func niceTicks(_ min: Double, _ max: Double, _ target: Double = 6) -> [Double] {
        guard min.isFinite, max.isFinite, max > min else { return [] }
        let want = target.isFinite ? Swift.min(Swift.max(GraphNumber.round(target), 1), 50) : 6
        let raw = (max - min) / want
        guard raw.isFinite, raw > 1e-300 else { return [] }
        let magnitude = Swift.max(abs(min), abs(max))

        // Candidates 1, 2, 5, 10 x 10^k around the ideal step: the one whose tick count comes closest to the target
        // wins (the coarser one on a tie). Built from decimal strings, which keeps them free of float noise.
        let base = Int(log10(raw).rounded(.down))
        var best: (mantissa: Double, exponent: Int, first: Double, last: Double)?
        var bestMiss = Double.infinity
        for (mantissa, shift) in [(1.0, 0), (2.0, 0), (5.0, 0), (1.0, 1)] {
            let exponent = base + shift
            let step = GraphNumber.scaled(mantissa, exponent)
            // Too fine for doubles to tell neighbouring ticks apart.
            if !(step > 0) || magnitude / step > 1e14 { continue }
            let first = (min / step - 1e-9).rounded(.up)
            let last = (max / step + 1e-9).rounded(.down)
            if last < first { continue }
            let miss = abs(last - first + 1 - want)
            if miss <= bestMiss {
                best = (mantissa, exponent, first, last)
                bestMiss = miss
            }
        }
        guard let best else { return [] }

        var ticks: [Double] = []
        var i = best.first
        while i <= best.last && Double(ticks.count) < 2 * want + 2 {
            ticks.append(i == 0 ? 0 : GraphNumber.scaled(i * best.mantissa, best.exponent))
            i += 1
        }
        return ticks
    }

    private static let powersOfTen: [Double] = (0...12).map { GraphNumber.parse("1e\($0)") }

    /// Decimals needed to write multiples of `step` exactly (0.5 -> 1, 0.25 -> 2, 20 -> 0), at most 12.
    private static func stepDecimals(_ step: Double) -> Int {
        for d in 0..<12 {
            let scaled = step * powersOfTen[d]
            if scaled >= 0.999999 && abs(scaled - GraphNumber.round(scaled)) < 1e-6 * scaled { return d }
        }
        return 12
    }

    /// "1.50" -> "1.5", "2.0" -> "2"; integers are left alone.
    private static func trimZeros(_ text: String) -> String {
        guard text.contains(".") else { return text }
        var out = Substring(text)
        while out.last == "0" { out.removeLast() }
        if out.last == "." { out.removeLast() }
        return String(out)
    }

    /// Tick label: as few decimals as the tick `step` needs, a real minus sign, "1.5e6" for magnitudes >= 1e6 or
    /// < 1e-4, and "0" for anything that rounds to zero at that step. A silly step falls back to 6 significant digits.
    static func formatTick(_ value: Double, _ step: Double) -> String {
        if value.isNaN { return "" }
        if value.isInfinite { return value > 0 ? "∞" : "−∞" }
        let magnitude = abs(value)
        let hasStep = step.isFinite && step > 0
        if magnitude == 0 || (hasStep && magnitude < step / 2) { return "0" }
        let sign = value < 0 ? "−" : ""

        if magnitude >= 1e6 || magnitude < 1e-4 {
            let order = log10(magnitude).rounded(.down)
            let digits = hasStep ? min(max(order - (log10(step) + 1e-9).rounded(.down), 0), 12) : 5
            let parts = GraphNumber.toExponential(magnitude, Int(digits)).split(separator: "e")
            let exponent = parts[1].replacingOccurrences(of: "+", with: "").replacingOccurrences(of: "-", with: "−")
            return "\(sign)\(trimZeros(String(parts[0])))e\(exponent)"
        }

        if hasStep {
            let text = trimZeros(GraphNumber.toFixed(magnitude, stepDecimals(step)))
            return text == "0" ? "0" : sign + text
        }
        return sign + GraphNumber.string(GraphNumber.rounded(magnitude, precision: 6))
    }

    // MARK: - Window

    /// Finite, ascending, and neither absurdly wide nor too narrow for doubles to resolve.
    private static func saneRange(_ min: Double, _ max: Double) -> Bool {
        guard min.isFinite, max.isFinite, min < max else { return false }
        let span = max - min
        return span <= 1e12 && span >= 1e-9 && span >= 1e-9 * Swift.max(abs(min), abs(max))
    }

    /// The x-range of a graph: the default window's when it is not finite, not ascending, or of silly span.
    static func resolveXRange(_ xMin: Double, _ xMax: Double) -> (xMin: Double, xMax: Double) {
        saneRange(xMin, xMax) ? (xMin, xMax) : (defaultWindow.xMin, defaultWindow.xMax)
    }

    // MARK: - Curve compiling

    typealias Fn1 = (Double) -> Double
    typealias Fn2 = (Double, Double) -> Double

    /// A curve whose expressions compiled.
    private enum Prepared {
        /// y = f(x); `constant` when f does not depend on x.
        case function(Fn1, constant: Bool)
        /// x = f(y).
        case functionOfY(Fn1, constant: Bool)
        /// (fx(t), fy(t)) for t in [t0, t1].
        case param(Fn1, Fn1, t0: Double, t1: Double)
        /// F(x, y) = 0.
        case implicit(Fn2)
    }

    private static func targets(_ first: String, _ variable: String) -> [String] {
        [first] + (UInt8(ascii: "a")...UInt8(ascii: "z")).map { "\(Character(Unicode.Scalar($0)))(\(variable))" }
    }
    /// Left-hand sides that may precede a function of x ("y =", "f(x) =") or, as a fallback, of t ("v(t) =").
    private static let targetsX = targets("y", "x")
    private static let targetsT = targets("y", "t")
    private static let targetsY = targets("x", "y")

    /// Compile "…(name)" as a function of that one variable; nil when it does not compile.
    private static func compileFn(_ source: String, _ name: String, _ targets: [String], _ scope: PlotScope) -> (f: Fn1, constant: Bool)? {
        guard let compiled = try? Expr.compileExpr(Expr.stripAssignment(source, targets), [name] + scope.names) else { return nil }
        let run = compiled.function(of: name, nil, scope)
        return ({ run($0) }, !compiled.has(name))
    }

    private static func prepareImplicit(_ source: String, _ scope: PlotScope) -> Prepared? {
        let equation = Expr.splitEquation(source)
        let names = ["x", "y"] + scope.names
        guard let lhs = try? Expr.compileExpr(equation?.lhs ?? source, names) else { return nil }
        guard let equation else {
            let left = lhs.function(of: "x", "y", scope)
            return .implicit { left($0, $1) }
        }
        guard let rhs = try? Expr.compileExpr(equation.rhs, names) else { return nil }

        // Solved for one variable: sample it as a function, which is exact at poles and jumps.
        for (solved, other) in [(lhs, rhs), (rhs, lhs)] {
            let name = solved.source.lowercased()
            if (name == "y" || name == "x") && !other.has(name) {
                let free = name == "y" ? "x" : "y"
                let run = other.function(of: free, nil, scope)
                let constant = !other.has(free)
                return name == "y" ? .function({ run($0) }, constant: constant) : .functionOfY({ run($0) }, constant: constant)
            }
        }
        let left = lhs.function(of: "x", "y", scope)
        let right = rhs.function(of: "x", "y", scope)
        return .implicit { left($0, $1) - right($0, $1) }
    }

    private static func prepareCurve(_ curve: some PlotCurve, _ scope: PlotScope) -> Prepared? {
        let expr = curve.expr
        switch curve.kind {
        // A surface is not a curve in the plane: GraphScene draws it.
        case .surface:
            return nil
        case .function:
            if let fn = compileFn(expr, "x", targetsX, scope) ?? compileFn(expr, "t", targetsT, scope) {
                return .function(fn.f, constant: fn.constant)
            }
            return Expr.splitEquation(expr) != nil ? prepareImplicit(expr, scope) : nil
        case .functionOfY:
            if let fn = compileFn(expr, "y", targetsY, scope) { return .functionOfY(fn.f, constant: fn.constant) }
            return Expr.splitEquation(expr) != nil ? prepareImplicit(expr, scope) : nil
        case .parametric, .polar:
            let finite = curve.tMin.isFinite && curve.tMax.isFinite && curve.tMin != curve.tMax
            let t0 = finite ? min(curve.tMin, curve.tMax) : 0
            let t1 = finite ? max(curve.tMin, curve.tMax) : twoPi
            if curve.kind == .polar {
                guard let r = compileFn(expr, "t", ["r", "r(t)"], scope)?.f else { return nil }
                return .param({ r($0) * cos($0) }, { r($0) * sin($0) }, t0: t0, t1: t1)
            }
            guard let fx = compileFn(expr, "t", ["x", "x(t)"], scope), let fy = compileFn(curve.expr2, "t", ["y", "y(t)"], scope)
            else { return nil }
            return .param(fx.f, fy.f, t0: t0, t1: t1)
        case .implicit:
            return prepareImplicit(expr, scope)
        }
    }

    /// True when the curve's expression(s) compile for its kind (used to tell the user about skipped curves).
    static func curveIsValid(_ curve: some PlotCurve, _ scope: PlotScope = PlotScope()) -> Bool {
        prepareCurve(curve, scope) != nil
    }

    // MARK: - Clipping

    /// Clip a polyline to the window (Liang-Barsky per segment), splitting it where it leaves the window or has a
    /// non-finite point. Pieces with fewer than 2 points are dropped.
    static func clipPolyline(_ points: [Point], _ win: PlotWindow) -> [[Point]] {
        var out: [[Point]] = []
        var piece: [Point] = []
        func flush() {
            if piece.count >= 2 { out.append(piece) }
            piece.removeAll(keepingCapacity: true)
        }
        func add(_ p: Point) { if piece.last != p { piece.append(p) } }
        func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { v < lo ? lo : v > hi ? hi : v }

        var prev: Point?
        for p in points {
            if !p.x.isFinite || !p.y.isFinite {
                flush()
                prev = nil
                continue
            }
            guard let a = prev else {
                prev = p
                if p.x >= win.xMin && p.x <= win.xMax && p.y >= win.yMin && p.y <= win.yMax { add(p) }
                continue
            }
            prev = p
            let dx = p.x - a.x
            let dy = p.y - a.y
            var t0 = 0.0
            var t1 = 1.0
            var visible = dx.isFinite && dy.isFinite
            // Liang-Barsky: the segment a + t * d against one half-plane.
            func edge(_ pk: Double, _ qk: Double) {
                guard visible else { return }
                if pk == 0 {
                    if qk < 0 { visible = false }
                    return
                }
                let r = qk / pk
                if pk < 0 {
                    if r > t1 { visible = false } else if r > t0 { t0 = r }
                } else if r < t0 {
                    visible = false
                } else if r < t1 {
                    t1 = r
                }
            }
            edge(-dx, a.x - win.xMin)
            edge(dx, win.xMax - a.x)
            edge(-dy, a.y - win.yMin)
            edge(dy, win.yMax - a.y)
            if !visible || (t1 - t0 <= 1e-12 && (dx != 0 || dy != 0)) {
                flush()
                continue
            }
            if t0 > 0 {
                flush()
                add(Point(clamp(a.x + t0 * dx, win.xMin, win.xMax), clamp(a.y + t0 * dy, win.yMin, win.yMax)))
            } else {
                add(a)
            }
            if t1 < 1 {
                add(Point(clamp(a.x + t1 * dx, win.xMin, win.xMax), clamp(a.y + t1 * dy, win.yMin, win.yMax)))
                flush()
            } else {
                add(p)
            }
        }
        flush()
        return out
    }

    private static func clipAll(_ pieces: [[Point]], _ win: PlotWindow) -> [[Point]] { pieces.flatMap { clipPolyline($0, win) } }

    // MARK: - Sampling

    private static func samplePrepared(_ prepared: Prepared, _ win: PlotWindow) -> [[Point]] {
        switch prepared {
        case .function(let f, _):
            return clipAll(CurveTracer.trace({ $0 }, f, win.xMin, win.xMax, 400, win), win)
        case .functionOfY(let f, _):
            return clipAll(CurveTracer.trace(f, { $0 }, win.yMin, win.yMax, 400, win), win)
        case .param(let fx, let fy, let t0, let t1):
            return clipAll(CurveTracer.trace(fx, fy, t0, t1, 600, win), win)
        case .implicit(let F):
            return clipAll(ImplicitTracer.trace(F, win), win)
        }
    }

    /// Polylines (graph coordinates, clipped to `win`) for one curve; [] when an expression does not compile or
    /// nothing is visible. See plot.ts sampleCurve for what is guaranteed per kind.
    static func sampleCurve(_ curve: some PlotCurve, _ win: PlotWindow, _ scope: PlotScope = PlotScope()) -> [[Point]] {
        guard saneWindow(win), let prepared = prepareCurve(curve, scope) else { return [] }
        return samplePrepared(prepared, win)
    }

    private static func saneWindow(_ win: PlotWindow) -> Bool {
        win.xMin.isFinite && win.xMax.isFinite && win.yMin.isFinite && win.yMax.isFinite && win.xMin < win.xMax && win.yMin < win.yMax
            && (win.xMax - win.xMin).isFinite && (win.yMax - win.yMin).isFinite
    }

    // MARK: - Fitting y

    /// Values beyond this are treated like infinities when fitting (keeps the window arithmetic finite).
    private static let huge = 1e150
    private static let fitSamples = 500

    /// Number order with -0 before 0, as Float64Array.sort has it.
    static func sorted(_ values: [Double]) -> [Double] { values.sorted { $0 < $1 || ($0 == $1 && $0.sign == .minus && $1.sign == .plus) } }

    /// [lo, hi] of the samples, or their 2nd..98th percentile when the full range is more than 20x that (or
    /// `trim`: the curve is known to have a pole).
    private static func robustRange(_ values: [Double], _ trim: Bool) -> (Double, Double)? {
        if values.isEmpty { return nil }
        let sorted = sorted(values)
        let n = sorted.count
        let lo = sorted[Int((0.02 * Double(n - 1)).rounded(.down))]
        let hi = sorted[Int((0.98 * Double(n - 1)).rounded(.up))]
        return trim || sorted[n - 1] - sorted[0] > 20 * (hi - lo) ? (lo, hi) : (sorted[0], sorted[n - 1])
    }

    /// y-range of y = f(x) over the x-range.
    private static func fitFunction(_ f: Fn1, _ xMin: Double, _ xMax: Double) -> (Double, Double)? {
        var xs: [Double] = []
        var ys: [Double] = []
        var values: [Double] = []
        var pole = false
        for i in 0...fitSamples {
            let x = xMin + ((xMax - xMin) * Double(i)) / Double(fitSamples)
            let y = f(x)
            xs.append(x)
            ys.append(y)
            if abs(y) <= huge { values.append(y) } else if !y.isNaN { pole = true }
        }
        if !pole {
            // Samples rarely land near a pole, so look into the steepest steps: towards a pole the step keeps growing.
            var steps: [(index: Int, rise: Double)] = []
            for i in 0..<fitSamples where abs(ys[i]) <= huge && abs(ys[i + 1]) <= huge { steps.append((i, abs(ys[i + 1] - ys[i]))) }
            steps.sort { $0.rise != $1.rise ? $0.rise > $1.rise : $0.index < $1.index }
            for (i, start) in steps.prefix(8) {
                var a = xs[i]
                var b = xs[i + 1]
                var ya = ys[i]
                var yb = ys[i + 1]
                if !(start > 0) { break }
                var k = 0
                while k < 20 && !pole {
                    let m = (a + b) / 2
                    let ym = f(m)
                    if !(abs(ym) <= huge) {
                        pole = !ym.isNaN
                        break
                    }
                    if abs(ym - ya) >= abs(yb - ym) {
                        b = m
                        yb = ym
                    } else {
                        a = m
                        ya = ym
                    }
                    if abs(yb - ya) > 8 * start { pole = true }
                    k += 1
                }
                if pole { break }
            }
        }
        return robustRange(values, pole)
    }

    /// y-values where F(x, y) = 0 on a set of vertical lines, found by scanning y and bisecting sign changes.
    private static func fitImplicit(_ F: Fn2, _ xMin: Double, _ xMax: Double) -> (Double, Double)? {
        let columns = 96
        let rows = 240
        // The curve may lie anywhere; look in a band a few times taller than the x-range is wide.
        let reach = 4 * max(abs(xMin), abs(xMax), xMax - xMin)
        var values: [Double] = []
        for i in 0..<columns {
            let x = xMin + ((xMax - xMin) * (Double(i) + 0.5)) / Double(columns)
            var y1 = -reach
            var f1 = F(x, y1)
            for j in 1...rows {
                let y0 = y1
                let f0 = f1
                y1 = -reach + (2 * reach * Double(j)) / Double(rows)
                f1 = F(x, y1)
                if !f0.isFinite || !f1.isFinite || (f0 < 0) == (f1 < 0) { continue }
                var lo = y0
                var hi = y1
                var flo = f0
                var fhi = f1
                var scale = abs(f0) + abs(f1)
                for _ in 0..<12 {
                    let m = (lo + hi) / 2
                    let fm = F(x, m)
                    if !fm.isFinite { break }
                    scale = max(scale, abs(fm))
                    if (fm < 0) == (flo < 0) {
                        lo = m
                        flo = fm
                    } else {
                        hi = m
                        fhi = fm
                    }
                }
                if abs(flo) + abs(fhi) < 0.5 * scale { values.append((lo + hi) / 2) }
            }
        }
        return robustRange(values, false)
    }

    private static func fitCurve(_ prepared: Prepared, _ xMin: Double, _ xMax: Double) -> (Double, Double)? {
        switch prepared {
        case .function(let f, _):
            return fitFunction(f, xMin, xMax)
        case .functionOfY(let f, let constant):
            // A vertical line says nothing about y. Otherwise: the y for which the curve is inside the x-range.
            if constant { return nil }
            let reach = max(abs(xMin), abs(xMax), xMax - xMin)
            var values: [Double] = []
            for i in 0...fitSamples {
                let y = -reach + (2 * reach * Double(i)) / Double(fitSamples)
                let x = f(y)
                if x >= xMin && x <= xMax { values.append(y) }
            }
            return robustRange(values, false)
        case .param(let fx, let fy, let t0, let t1):
            var values: [Double] = []
            let n = fitSamples * 2
            for i in 0...n {
                let t = t0 + ((t1 - t0) * Double(i)) / Double(n)
                let x = fx(t)
                let y = fy(t)
                if x >= xMin && x <= xMax && abs(y) <= huge { values.append(y) }
            }
            return robustRange(values, false)
        case .implicit(let F):
            return fitImplicit(F, xMin, xMax)
        }
    }

    /// The full window for a graph: x as resolveXRange; y as given when of sane span, otherwise fitted to the curves
    /// (robustly: a pole does not blow it up) and the marked points, padded by 8%. See plot.ts resolveWindow.
    static func resolveWindow(
        xMin givenMin: Double, xMax givenMax: Double, yMin: Double, yMax: Double, curves: [some PlotCurve], points: [some PlotPoint],
        _ scope: PlotScope = PlotScope()
    ) -> PlotWindow {
        let (xMin, xMax) = resolveXRange(givenMin, givenMax)
        if saneRange(yMin, yMax) { return PlotWindow(xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax) }

        var lo = Double.infinity
        var hi = -Double.infinity
        for curve in curves {
            if let prepared = prepareCurve(curve, scope), let range = fitCurve(prepared, xMin, xMax) {
                lo = min(lo, range.0)
                hi = max(hi, range.1)
            }
        }
        for p in points where p.x >= xMin && p.x <= xMax && abs(p.y) <= huge {
            lo = min(lo, p.y)
            hi = max(hi, p.y)
        }
        if !(lo <= hi) { return PlotWindow(xMin: xMin, xMax: xMax, yMin: defaultWindow.yMin, yMax: defaultWindow.yMax) }

        var pad = (hi - lo) * 0.08
        // Flat data (a constant, a single point), or flat as far as doubles can tell.
        if !(hi - lo > 1e-9 * max(abs(lo), abs(hi), 1e-300)) { pad = lo == 0 ? 1 : abs(lo) * 0.5 }
        return PlotWindow(xMin: xMin, xMax: xMax, yMin: lo - pad, yMax: hi + pad)
    }

    static func resolveWindow(_ graph: SolveGraph, _ scope: PlotScope = PlotScope()) -> PlotWindow {
        resolveWindow(xMin: graph.xMin, xMax: graph.xMax, yMin: graph.yMin, yMax: graph.yMax, curves: graph.curves, points: graph.points, scope)
    }
}
