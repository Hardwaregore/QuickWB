import Foundation

/// Changes to a graph element's content; only the set fields apply.
struct GraphPatch: Equatable, Sendable {
    var window: GraphWindow?
    var yaw: Double?
    var pitch: Double?
    var params: [GraphParam]?
    var curves: [GraphCurve]?
    var title: String?

    var isEmpty: Bool { self == GraphPatch() }

    func applied(to g: GraphContent) -> GraphContent {
        var g = g
        if let window { g.window = window }
        if let yaw { g.yaw = yaw }
        if let pitch { g.pitch = pitch }
        if let params { g.params = params }
        if let curves { g.curves = curves }
        if let title { g.title = title }
        return g
    }

    /// `{ ...el, ...patch }`
    func applied(to el: WBElement) -> WBElement {
        guard let g = el.graph, !isEmpty else { return el }
        return el.with { $0.graph = applied(to: g) }
    }
}

/// src/graph/ops.ts: changes to what a graph element shows (pan, zoom, rotate, reset, slider values) as patches of
/// the element, and finding the point under the pointer.
enum GraphOps {
    private static func content(_ el: WBElement) -> GraphContent { el.graph ?? Elements.defaultGraphContent() }

    private static func layoutOf(_ el: WBElement, _ scene: GraphScene.Scene) -> GraphView.Layout2D {
        GraphView.layout2D(GraphView.designSize(el), !content(el).title.isEmpty, scene.win)
    }

    /// The window with whatever was fitted to the curves written down (so it holds still).
    static func frozenWindow(_ el: WBElement) -> GraphWindow {
        let scene = GraphScene.graphScene(el)
        var next = GraphView.withWindow(content(el).window, scene.win)
        if let box = scene.solid?.box {
            next.zMin = box.zMin
            next.zMax = box.zMax
        }
        return next
    }

    /// Zoom by `factor` (> 1 shows more), keeping the graph point under `at` (2D, design units).
    static func zoomGraph(_ el: WBElement, _ factor: Double, _ at: Point? = nil) -> GraphPatch {
        let scene = GraphScene.graphScene(el)
        let stored = content(el).window
        if !scene.is3D {
            let plot = layoutOf(el, scene).plot
            func unit(_ v: Double) -> Double { min(1, max(0, v)) }
            let ax = at.map { unit(($0.x - plot.x) / plot.w) } ?? 0.5
            let ay = at.map { unit(1 - ($0.y - plot.y) / plot.h) } ?? 0.5
            return GraphPatch(window: GraphView.withWindow(stored, GraphView.zoomWindow(scene.win, factor, ax, ay)))
        }
        var window = GraphView.withWindow(stored, GraphView.zoomWindow(scene.win, factor))
        // A z range fitted to the surface stays fitted.
        if stored.zMin < stored.zMax {
            let z = GraphView.zoomWindow(PlotWindow(xMin: stored.zMin, xMax: stored.zMax, yMin: 0, yMax: 1), factor)
            window.zMin = z.xMin
            window.zMax = z.xMax
        }
        return GraphPatch(window: window)
    }

    /// Drag the view by (dx, dy) design units (2D).
    static func panGraph(_ el: WBElement, _ dx: Double, _ dy: Double) -> GraphPatch {
        let scene = GraphScene.graphScene(el)
        if scene.is3D { return GraphPatch() }
        let plot = layoutOf(el, scene).plot
        return GraphPatch(window: GraphView.withWindow(content(el).window, GraphView.panWindow(scene.win, dx / plot.w, dy / plot.h)))
    }

    /// Turn a 3D graph as if dragged by (dx, dy) screen points.
    static func rotateGraph(_ el: WBElement, _ dx: Double, _ dy: Double) -> GraphPatch {
        let g = content(el)
        let view = GraphView.rotateView(g.yaw, g.pitch, dx, dy)
        return GraphPatch(yaw: view.yaw, pitch: view.pitch)
    }

    /// Equal unit lengths on both axes (2D).
    static func squareGraph(_ el: WBElement) -> GraphPatch {
        let scene = GraphScene.graphScene(el)
        if scene.is3D { return GraphPatch() }
        return GraphPatch(window: GraphView.withWindow(content(el).window, GraphView.squareWindow(scene.win, layoutOf(el, scene).plot)))
    }

    static func setParams(_ el: WBElement, _ params: [GraphParam]) -> GraphPatch {
        // The axes hold still while a value changes.
        GraphPatch(window: frozenWindow(el), params: params)
    }

    private static func nearest3D(_ el: WBElement, _ solid: GraphScene.Solid, _ at: Point, _ reach: Double) -> GraphScene.Hit? {
        let g = content(el)
        let project = GraphView.projector(GraphView.designSize(el), !g.title.isEmpty, g.yaw, g.pitch)
        let box = solid.box
        let n = solid.n
        let boxZ = GraphView.boxZ
        var best: GraphScene.Hit?
        var distance = reach
        var depth = -Double.infinity
        func consider(_ i: Int, _ j: Int, _ z: Double, _ color: Color) {
            let level = ((2 * (z - box.zMin)) / (box.zMax - box.zMin) - 1) * boxZ
            if !(abs(level) <= boxZ) { return }
            let p = project((2 * Double(i)) / Double(n) - 1, (2 * Double(j)) / Double(n) - 1, level)
            let d = hypot(p.x - at.x, p.y - at.y)
            // Of the vertices about as close, the one in front.
            if d > distance + reach / 4 || (d > distance - reach / 4 && p.d <= depth) { return }
            distance = min(distance, d)
            depth = p.d
            let x = box.win.xMin + ((box.win.xMax - box.win.xMin) * Double(i)) / Double(n)
            let y = box.win.yMin + ((box.win.yMax - box.win.yMin) * Double(j)) / Double(n)
            best = GraphScene.Hit(px: p.x, py: p.y, values: [x, y, z], color: color)
        }
        for surface in solid.surfaces {
            for j in 0...n { for i in 0...n { consider(i, j, surface.z[j * (n + 1) + i], surface.color) } }
        }
        return best
    }

    /// The curve or surface point under `at`, within `reach` design units.
    static func pointAt(_ el: WBElement, _ at: Point, _ reach: Double) -> GraphScene.Hit? {
        let scene = GraphScene.graphScene(el)
        if let solid = scene.solid { return nearest3D(el, solid, at, reach) }
        return GraphScene.nearest2D(scene, layoutOf(el, scene), at.x, at.y, reach)
    }

    /// "(1.25, −3)": as many decimals as the current view can tell apart.
    static func formatPoint(_ el: WBElement, _ values: [Double]) -> String {
        let scene = GraphScene.graphScene(el)
        let win = scene.win
        let spans = [win.xMax - win.xMin, win.yMax - win.yMin, scene.solid.map { $0.box.zMax - $0.box.zMin } ?? 1]
        let parts = values.enumerated().map { i, v in
            let order = i < spans.count ? log10(spans[i] / 10).rounded(.down) : .nan
            let decimals = order.isNaN ? 3 : Int(min(12, max(0, 2 - order)))
            let text = abs(v) >= 1e9 ? GraphNumber.toExponential(v, 3) : GraphNumber.string(GraphNumber.rounded(v, decimals: decimals))
            return text.replacingOccurrences(of: "-", with: "−")
        }
        return "(\(parts.joined(separator: ", ")))"
    }
}
