import Foundation

/// src/solve/graphspec.ts: a solver graph as the content of an interactive graph element.
enum SolveGraphSpec {
    /// Widest y / z range that is taken from the model; anything else is fitted.
    private static let maxSpan = 1e12

    private static func usableRange(_ min: Double, _ max: Double) -> Bool { min.isFinite && max.isFinite && min < max && max - min <= maxSpan }

    /// Would the graph element draw this curve, with the sliders of `scope`?
    private static func drawable(_ curve: SolveCurve, _ scope: PlotScope) -> Bool {
        guard curve.kind == .surface else { return Plot.curveIsValid(curve, scope) }
        // As GraphScene compiles a surface.
        let height = Expr.stripAssignment(curve.expr, ["z", "z(x,y)", "f(x,y)"])
        return (try? Expr.compileExpr(height, ["x", "y"] + scope.names)) != nil
    }

    /// The element content for `graph`, and the curves left out because their expression does not read. Only the
    /// sliders the model declared count: a stray letter makes a curve unreadable rather than a product of unknowns.
    /// `colorOf` maps the model's colour names to board colours.
    static func graphContentOf(_ graph: SolveGraph, _ colorOf: (SolveColor) -> Color) -> (content: GraphContent, rejected: [SolveCurve]) {
        let declared = (graph.params ?? []).filter { GraphModel.isParamName($0.name) }
            .map { GraphParam(name: $0.name, value: $0.value, min: $0.min, max: $0.max, step: $0.step) }
        var scope = PlotScope()
        for p in declared { scope[p.name] = p.value }
        var curves: [GraphCurve] = []
        var rejected: [SolveCurve] = []
        for c in graph.curves {
            guard drawable(c, scope) else {
                rejected.append(c)
                continue
            }
            curves.append(GraphCurve(
                kind: c.kind, expr: c.expr, expr2: c.expr2, tMin: c.tMin, tMax: c.tMax, color: colorOf(c.color), dashed: c.dashed, label: c.label))
        }

        let threeD = curves.contains { $0.kind == .surface }
        let (xMin, xMax) = Plot.resolveXRange(graph.xMin, graph.xMax)
        var (yMin, yMax) = (graph.yMin, graph.yMax)
        // For a surface y is an input, so there is nothing to fit it to.
        if !usableRange(yMin, yMax) { (yMin, yMax) = threeD ? (xMin, xMax) : (0, 0) }
        let zMin = graph.zMin ?? 0
        let zMax = graph.zMax ?? 0
        let zGiven = threeD && usableRange(zMin, zMax)
        let content = GraphContent(
            title: graph.title, xLabel: graph.xLabel.isEmpty ? "x" : graph.xLabel, yLabel: graph.yLabel.isEmpty ? "y" : graph.yLabel, curves: curves,
            // A GraphPoint has no height, so a 3D graph takes none.
            points: threeD ? [] : graph.points.map { GraphPoint(x: $0.x, y: $0.y, label: $0.label, color: colorOf($0.color)) },
            // Sliders nothing uses are dropped.
            params: GraphModel.syncParams(curves, declared),
            window: GraphWindow(xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax, zMin: zGiven ? zMin : 0, zMax: zGiven ? zMax : 0),
            yaw: Elements.defaultGraphYaw, pitch: Elements.defaultGraphPitch)
        return (content, rejected)
    }
}
