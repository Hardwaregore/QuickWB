import Foundation
import os

/// src/graph/scene.ts: what a graph element shows, computed from its curves, sliders and window: polylines for 2D,
/// height grids for 3D, the legend. Cached per content, so moving an element or panning the board never samples
/// again. May be called from any thread.
enum GraphScene {
    struct Series: Sendable {
        let color: Color
        let dashed: Bool
        /// Graph coordinates, clipped to the window.
        let lines: [[Point]]
        /// A parametric curve that does not move with t: one point.
        let dot: Point?
    }

    struct LegendEntry: Equatable, Sendable {
        let color: Color
        let dashed: Bool
        let text: String
        /// The line as LaTeX for the typeset legend; nil for a label or what does not read.
        let tex: String?
    }

    struct Box3D: Equatable, Sendable {
        /// The x and y ranges.
        var win: PlotWindow
        var zMin: Double
        var zMax: Double
    }

    struct Surface: Sendable {
        let color: Color
        /// (n + 1)^2 heights, row by row along y; NaN / infinity where undefined.
        let z: [Double]
    }

    /// What only a 3D graph has.
    struct Solid: Sendable {
        let box: Box3D
        /// Cells per side of the surface grids.
        let n: Int
        let surfaces: [Surface]
    }

    /// Immutable and shared: `===` tells whether the picture is the same.
    final class Scene: Sendable {
        /// The visible x and y ranges (of the box, in 3D).
        let win: PlotWindow
        /// Set for a 3D graph.
        let solid: Solid?
        let series: [Series]
        let points: [GraphPoint]
        let legend: [LegendEntry]
        /// "a = 1, b = 2", or ''.
        let paramText: String

        fileprivate init(win: PlotWindow, solid: Solid?, series: [Series], points: [GraphPoint], legend: [LegendEntry], paramText: String) {
            self.win = win; self.solid = solid; self.series = series; self.points = points; self.legend = legend
            self.paramText = paramText
        }

        var is3D: Bool { solid != nil }

        /// Rough size, for the cache.
        fileprivate var cost: Int {
            series.reduce(64) { $0 + $1.lines.reduce(8) { $0 + 2 * $1.count } } + (solid?.surfaces.reduce(0) { $0 + $1.z.count } ?? 0)
        }
    }

    static func is3D(_ curves: [GraphCurve]) -> Bool { curves.contains { $0.kind == .surface && !Expr.trim($0.expr).isEmpty } }

    static func scopeOf(_ params: [GraphParam]) -> PlotScope {
        var scope = PlotScope()
        for p in params { scope[p.name] = p.value }
        return scope
    }

    private static func constantPoint(_ curve: GraphCurve, _ scope: PlotScope, _ win: PlotWindow) -> Point? {
        guard curve.kind == .parametric else { return nil }
        let names = ["t"] + scope.names
        guard let x = try? Expr.compileExpr(Expr.stripAssignment(curve.expr, ["x", "x(t)"]), names),
            let y = try? Expr.compileExpr(Expr.stripAssignment(curve.expr2, ["y", "y(t)"]), names), !x.has("t"), !y.has("t")
        else { return nil }
        let p = Point(x.evaluate(scope), y.evaluate(scope))
        return p.x >= win.xMin && p.x <= win.xMax && p.y >= win.yMin && p.y <= win.yMax ? p : nil
    }

    private static func seriesOf(_ curves: [GraphCurve], _ scope: PlotScope, _ win: PlotWindow) -> [Series] {
        curves.filter { $0.kind != .surface && $0.color != "transparent" }.map {
            Series(color: $0.color, dashed: $0.dashed, lines: Plot.sampleCurve($0, win, scope), dot: constantPoint($0, scope, win))
        }
    }

    /// z = f(x, y) on a grid, or nil when the expression does not compile.
    private static func heights(_ curve: GraphCurve, _ scope: PlotScope, _ box: PlotWindow, _ n: Int) -> [Double]? {
        guard let expr = try? Expr.compileExpr(Expr.stripAssignment(curve.expr, ["z", "z(x,y)", "f(x,y)"]), ["x", "y"] + scope.names)
        else { return nil }
        let f = expr.function(of: "x", "y", scope)
        var out: [Double] = []
        out.reserveCapacity((n + 1) * (n + 1))
        for j in 0...n {
            let y = box.yMin + ((box.yMax - box.yMin) * Double(j)) / Double(n)
            for i in 0...n { out.append(f(box.xMin + ((box.xMax - box.xMin) * Double(i)) / Double(n), y)) }
        }
        return out
    }

    /// A z range for the surfaces: all of it, or the middle 96% when spikes would flatten the rest.
    private static func fitZ(_ surfaces: [Surface]) -> (Double, Double) {
        let sorted = Plot.sorted(surfaces.flatMap { $0.z.filter { abs($0) <= 1e12 } })
        if sorted.isEmpty { return (-1, 1) }
        let last = Double(sorted.count - 1)
        var lo = sorted[Int((0.02 * last).rounded(.down))]
        var hi = sorted[Int((0.98 * last).rounded(.up))]
        if sorted[sorted.count - 1] - sorted[0] <= 20 * (hi - lo) {
            lo = sorted[0]
            hi = sorted[sorted.count - 1]
        }
        // Flat (or flat as far as doubles can tell): give it some room.
        if !(hi - lo > 1e-9 * max(abs(lo), abs(hi))) {
            let pad = lo == 0 ? 1 : abs(lo) * 0.5
            return (lo - pad, hi + pad)
        }
        let pad = (hi - lo) * 0.05
        return (lo - pad, hi + pad)
    }

    private static func sane(_ min: Double, _ max: Double) -> Bool {
        let span = max - min
        return span.isFinite && span >= 1e-9 && span <= 1e12 && span >= 1e-9 * Swift.max(abs(min), abs(max))
    }

    private static func build(_ g: GraphContent) -> Scene {
        let curves = g.curves
        let window = g.window
        let params = GraphModel.syncParams(curves, g.params)
        let scope = scopeOf(params)
        let legend = curves.filter { $0.color != "transparent" }.map { c in
            let line = c.label.isEmpty ? GraphModel.curveToLine(c) : ""
            return LegendEntry(
                color: c.color, dashed: c.dashed, text: c.label.isEmpty ? line : c.label,
                tex: c.label.isEmpty ? GraphTex.lineToTex(line) : nil)
        }.filter { !$0.text.isEmpty }
        let paramText = params.map { "\($0.name) = \(GraphModel.formatNumber($0.value))" }.joined(separator: ",  ")

        if !is3D(curves) {
            let win = Plot.resolveWindow(
                xMin: window.xMin, xMax: window.xMax, yMin: window.yMin, yMax: window.yMax, curves: curves.filter { $0.kind != .surface },
                points: g.points, scope)
            return Scene(
                win: win, solid: nil, series: seriesOf(curves, scope, win), points: g.points, legend: legend, paramText: paramText)
        }

        let x = Plot.resolveXRange(window.xMin, window.xMax)
        let y = Plot.resolveXRange(window.yMin, window.yMax)
        let flat = PlotWindow(xMin: x.xMin, xMax: x.xMax, yMin: y.xMin, yMax: y.xMax)
        let wanted = curves.filter { $0.kind == .surface && $0.color != "transparent" }
        let n = wanted.count > 2 ? 28 : 44
        let surfaces = wanted.compactMap { curve in heights(curve, scope, flat, n).map { Surface(color: curve.color, z: $0) } }
        let z = sane(window.zMin, window.zMax) ? (window.zMin, window.zMax) : fitZ(surfaces)
        return Scene(
            win: flat, solid: Solid(box: Box3D(win: flat, zMin: z.0, zMax: z.1), n: n, surfaces: surfaces),
            series: seriesOf(curves, scope, flat), points: g.points, legend: legend, paramText: paramText)
    }

    // MARK: - Cache

    /// What a scene depends on (not the title, the axis names or the view angles).
    private struct Key: Hashable {
        let curves: [GraphCurve]
        let params: [GraphParam]
        let points: [GraphPoint]
        let window: GraphWindow

        init(_ g: GraphContent) {
            curves = g.curves
            params = g.params
            points = g.points
            window = g.window
        }

        /// All that == compares: a board may be full of graphs that differ in one of these.
        func hash(into hasher: inout Hasher) {
            hasher.combine(curves.count)
            for c in curves {
                hasher.combine(c.kind)
                hasher.combine(c.expr)
                hasher.combine(c.expr2)
                hasher.combine(c.tMin)
                hasher.combine(c.tMax)
                hasher.combine(c.color)
                hasher.combine(c.dashed)
                hasher.combine(c.label)
            }
            hasher.combine(params.count)
            for p in params {
                hasher.combine(p.name)
                hasher.combine(p.value)
                hasher.combine(p.min)
                hasher.combine(p.max)
                hasher.combine(p.step)
            }
            hasher.combine(points.count)
            for p in points {
                hasher.combine(p.x)
                hasher.combine(p.y)
                hasher.combine(p.label)
                hasher.combine(p.color)
            }
            for v in [window.xMin, window.xMax, window.yMin, window.yMax, window.zMin, window.zMax] { hasher.combine(v) }
        }
    }

    private struct Cache {
        var scenes: [Key: (scene: Scene, used: Int)] = [:]
        var clock = 0
        var cost = 0
    }
    private static let cache = OSAllocatedUnfairLock(initialState: Cache())
    /// In numbers kept: about 64 MB.
    private static let maxCost = 8_000_000

    static func graphScene(_ el: WBElement) -> Scene { graphScene(el.graph ?? Elements.defaultGraphContent()) }

    static func graphScene(_ content: GraphContent) -> Scene {
        let key = Key(content)
        // A key with NaN in it is never found again.
        guard key.window == key.window else { return build(content) }
        let hit = cache.withLock { c -> Scene? in
            guard let entry = c.scenes[key] else { return nil }
            c.clock += 1
            c.scenes[key]?.used = c.clock
            return entry.scene
        }
        if let hit { return hit }
        return building.with(key.hashValue) { made(content, key) }
    }

    private static let building = OneByOne()

    private static func made(_ content: GraphContent, _ key: Key) -> Scene {
        // Another thread was faster: one scene per content.
        if let known = cache.withLock({ $0.scenes[key]?.scene }) { return known }
        let scene = build(content)
        return cache.withLock { c in
            c.clock += 1
            c.cost += scene.cost
            c.scenes[key] = (scene, c.clock)
            if c.cost > maxCost {
                // Drop the longest unused half in one go.
                for (old, entry) in c.scenes.sorted(by: { $0.value.used < $1.value.used }) {
                    if c.cost <= maxCost / 2 || c.scenes.count <= 1 { break }
                    c.cost -= entry.scene.cost
                    c.scenes[old] = nil
                }
            }
            return scene
        }
    }

    // MARK: - Hits

    struct Hit: Equatable, Sendable {
        /// Where to mark it, design units.
        let px: Double
        let py: Double
        /// Graph coordinates.
        let values: [Double]
        let color: Color
    }

    /// The point of a curve (or marked point) nearest to (x, y) design units, within `reach` (2D).
    static func nearest2D(_ scene: Scene, _ layout: GraphView.Layout2D, _ x: Double, _ y: Double, _ reach: Double) -> Hit? {
        var best: Hit?
        var distance = reach
        func consider(_ gx: Double, _ gy: Double, _ color: Color, _ bias: Double = 0) {
            let hx = layout.px(gx)
            let hy = layout.py(gy)
            let d = hypot(hx - x, hy - y) - bias
            if d <= distance {
                distance = d
                best = Hit(px: hx, py: hy, values: [gx, gy], color: color)
            }
        }
        for s in scene.series {
            for line in s.lines {
                for (a, b) in zip(line, line.dropFirst()) {
                    let ax = layout.px(a.x)
                    let ay = layout.py(a.y)
                    let dx = layout.px(b.x) - ax
                    let dy = layout.py(b.y) - ay
                    let length = dx * dx + dy * dy
                    let t = length > 0 ? max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0
                    consider(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, s.color)
                }
            }
            if let dot = s.dot { consider(dot.x, dot.y, s.color, reach / 2) }
        }
        // Marked points win over the curve they sit on.
        for p in scene.points { consider(p.x, p.y, p.color, reach / 2) }
        return best
    }
}
