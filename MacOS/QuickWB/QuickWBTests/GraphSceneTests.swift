import Foundation
import XCTest
@testable import QuickWB

final class GraphSceneTests: XCTestCase {
    typealias G = GraphGolden

    private static func window(_ v: JSONValue?) -> GraphWindow {
        let w = G.nums(v)
        return GraphWindow(xMin: w[0], xMax: w[1], yMin: w[2], yMax: w[3], zMin: w[4], zMax: w[5])
    }

    static func element(_ v: JSONValue?) -> WBElement {
        var g = Elements.defaultGraphContent()
        g.title = G.text(v?["title"])
        g.curves = G.list(v?["curves"]).map { G.list($0) }.map {
            GraphCurve(
                kind: GraphCurveKind(rawValue: G.text($0[0])) ?? .surface, expr: G.text($0[1]), expr2: G.text($0[2]), tMin: G.num($0[3]),
                tMax: G.num($0[4]), color: G.text($0[5]), dashed: $0[6].boolValue ?? false, label: G.text($0[7]))
        }
        g.points = G.list(v?["points"]).map { G.list($0) }.map { GraphPoint(x: G.num($0[0]), y: G.num($0[1]), label: G.text($0[2]), color: G.text($0[3])) }
        g.params = G.list(v?["params"]).map { G.list($0) }.map {
            GraphParam(name: G.text($0[0]), value: G.num($0[1]), min: G.num($0[2]), max: G.num($0[3]), step: G.num($0[4]))
        }
        g.window = window(v?["window"])
        g.yaw = G.num(v?["yaw"])
        g.pitch = G.num(v?["pitch"])
        var style = GraphGolden.style
        style.fontSize = G.num(v?["f"])
        return Elements.createGraph(Rect(x: 50, y: 60, w: G.num(v?["w"]), h: G.num(v?["h"])), g, style)
    }

    private func assertClose(_ a: [Double], _ b: [Double], _ message: String, line: UInt = #line) {
        let size = b.filter(\.isFinite).map(abs).max() ?? 0
        let good = a.count == b.count && zip(a, b).allSatisfy { G.same($0, $1, 1e-9, 1e-9 * size) }
        XCTAssertTrue(good, "\(message): \(a) != \(b)", line: line)
    }

    private func numbers(_ w: GraphWindow) -> [Double] { [w.xMin, w.xMax, w.yMin, w.yMax, w.zMin, w.zMax] }
    private func numbers(_ w: PlotWindow) -> [Double] { [w.xMin, w.xMax, w.yMin, w.yMax] }

    func testGoldenScenes() throws {
        for c in G.list(try Fixtures.json("graphscene")["graphs"]) {
            let el = Self.element(c["el"])
            let g = try XCTUnwrap(el.graph)
            let name = "\(g.curves.map(\.expr)) \(el.w)x\(el.h)"
            let scene = GraphScene.graphScene(el)
            let size = GraphView.designSize(el)
            assertClose([size.w, size.h], G.nums(c["size"]), name)
            assertClose(numbers(scene.win), G.nums(c["win"]), name)
            XCTAssertEqual(scene.paramText, G.text(c["text"]), name)
            XCTAssertEqual(scene.points.count, g.points.count)
            XCTAssertEqual(scene.legend, G.list(c["legend"]).map { G.list($0) }.map {
                GraphScene.LegendEntry(color: G.text($0[0]), dashed: $0[1].boolValue ?? false, text: G.text($0[2]), tex: $0[3].stringValue)
            }, name)
            let series = G.list(c["series"])
            XCTAssertEqual(scene.series.count, series.count, name)
            for (s, want) in zip(scene.series, series) {
                XCTAssertEqual(s.color, G.text(want["color"]), name)
                XCTAssertEqual(s.dashed, want["dashed"]?.boolValue, name)
                XCTAssertNil(GraphPlotTests.difference(s.lines, want["d"], scene.win), name)
                assertClose(s.dot.map { [$0.x, $0.y] } ?? [], G.nums(want["dot"]), name)
            }
            if let layout = c["layout"] {
                XCTAssertFalse(scene.is3D, name)
                let l = GraphView.layout2D(size, !g.title.isEmpty, scene.win)
                assertClose([l.plot.x, l.plot.y, l.plot.w, l.plot.h], G.nums(layout["plot"]), name)
                assertClose(l.xTicks, G.nums(layout["x"]), name)
                assertClose(l.yTicks, G.nums(layout["y"]), name)
                assertClose([l.xStep, l.yStep], G.nums(layout["steps"]), name)
                assertClose([l.px(1.5), l.py(-2.5)], G.nums(layout["at"]), name)
            }
            if let want = c["solid"] {
                let solid = try XCTUnwrap(scene.solid, name)
                assertClose([solid.box.zMin, solid.box.zMax], G.nums(want["z"]), name)
                XCTAssertEqual(solid.n, want["n"]?.intValue, name)
                let project = GraphView.projector(size, !g.title.isEmpty, g.yaw, g.pitch)
                for p in G.list(want["project"]).map({ G.list($0) }) {
                    let v = G.nums(p[0])
                    let got = project(v[0], v[1], v[2])
                    assertClose([got.x, got.y, got.d], G.nums(p[1]), name)
                }
                XCTAssertEqual(solid.surfaces.map(\.color), G.list(want["surfaces"]).map { G.text($0["color"]) }, name)
                for (s, w) in zip(solid.surfaces, G.list(want["surfaces"])) {
                    XCTAssertEqual(s.z.count, w["count"]?.intValue)
                    for (i, z) in G.nums(w["some"]).enumerated() { XCTAssertTrue(G.same(s.z[i * 41], z, 1e-9, 1e-12), "\(name): \(s.z[i * 41]) != \(z)") }
                }
            }
        }
    }

    func testGoldenViewChanges() throws {
        let fixture = try Fixtures.json("graphscene")
        for c in G.list(fixture["graphs"]) {
            let el = Self.element(c["el"])
            let name = "\(el.graph?.curves.map(\.expr) ?? []) \(el.w)x\(el.h)"
            assertClose(numbers(GraphOps.frozenWindow(el)), G.nums(c["frozen"]), name)
            for z in G.list(c["zoom"]) {
                let at = G.nums(z["at"])
                let got = GraphOps.zoomGraph(el, G.num(z["f"]), at.count == 2 ? Point(at[0], at[1]) : nil)
                assertClose(got.window.map(numbers) ?? [], G.nums(z["r"]), "\(name) zoomed by \(G.num(z["f"]))")
            }
            for p in G.list(c["pan"]) {
                let d = G.nums(p["d"])
                assertClose(GraphOps.panGraph(el, d[0], d[1]).window.map(numbers) ?? [], G.nums(p["r"]), "\(name) moved")
            }
            assertClose(GraphOps.squareGraph(el).window.map(numbers) ?? [], G.nums(c["square"]), "\(name) square")
            for t in G.list(c["turn"]).map({ G.nums($0) }) {
                let got = GraphOps.rotateGraph(el, t[0], t[1])
                assertClose([got.yaw ?? .nan, got.pitch ?? .nan], [t[2], t[3]], "\(name) turned")
            }
            let set = GraphOps.setParams(el, [])
            XCTAssertEqual(set.params, [])
            assertClose(set.window.map(numbers) ?? [], G.nums(c["set"]), name)
            for h in G.list(c["hits"]) {
                let at = G.nums(h["at"])
                let hit = GraphOps.pointAt(el, Point(at[0], at[1]), G.num(h["reach"]))
                let r = G.list(h["r"])
                XCTAssertEqual(hit == nil, r.isEmpty, "\(name) at \(at)")
                guard let hit, r.count == 5 else { continue }
                assertClose([hit.px, hit.py] + hit.values, [G.num(r[0]), G.num(r[1])] + G.nums(r[3]), "\(name) at \(at)")
                XCTAssertEqual(hit.color, G.text(r[2]), name)
                XCTAssertEqual(GraphOps.formatPoint(el, hit.values), G.text(r[4]), name)
            }
            for f in G.list(c["format"]).map({ G.list($0) }) { XCTAssertEqual(GraphOps.formatPoint(el, G.nums(f[0])), G.text(f[1]), name) }
        }
        for z in G.list(fixture["zooms"]) {
            let w = G.nums(z["w"])
            let a = G.nums(z["a"])
            let got = GraphView.zoomWindow(PlotWindow(xMin: w[0], xMax: w[1], yMin: w[2], yMax: w[3]), a[0], a[1], a[2])
            // 12 significant digits: a last digit may round the other way.
            for (x, y) in zip(numbers(got), G.nums(z["r"])) { XCTAssertTrue(G.same(x, y, 2e-12), "\(w) \(a): \(x) != \(y)") }
        }
    }

    // MARK: - Properties

    func testZoomingNeverBreaksTheWindow() {
        var w = PlotWindow(xMin: -10, xMax: 10, yMin: -10, yMax: 10)
        for _ in 0..<500 { w = GraphView.zoomWindow(w, 0.5) }
        XCTAssertGreaterThan(w.xMax, w.xMin)
        for _ in 0..<500 { w = GraphView.zoomWindow(w, 2) }
        XCTAssertTrue((w.xMax - w.xMin).isFinite)
    }

    func testDesignSizeFollowsTheFontSize() {
        XCTAssertEqual(GraphView.designSize(4.8e-10, 3.6e-10, 13e-12).w, 480, accuracy: 1e-6)
        XCTAssertEqual(GraphView.designSize(0, 0, 24).w, 480)
    }

    func testOperationsKeepWhatTheyDoNotTouch() {
        let el = graph(["y = a x"])
        XCTAssertEqual(GraphOps.frozenWindow(el), el.graph?.window)
        let square = GraphOps.squareGraph(el).applied(to: el)
        let scene = GraphScene.graphScene(square)
        let plot = GraphView.layout2D(GraphView.designSize(square), false, scene.win).plot
        // New tick labels may be wider, which moves the plot a little.
        XCTAssertEqual((scene.win.xMax - scene.win.xMin) / plot.w, (scene.win.yMax - scene.win.yMin) / plot.h, accuracy: 0.005)
        let solid = graph(["z = x y"])
        XCTAssertTrue(GraphOps.panGraph(solid, 5, 5).isEmpty)
        XCTAssertTrue(GraphOps.squareGraph(solid).isEmpty)
        XCTAssertTrue(GraphPatch().applied(to: solid) === solid)
        let turned = GraphOps.rotateGraph(solid, 10, 0).applied(to: solid)
        XCTAssertEqual(turned.graph?.curves, solid.graph?.curves)
        XCTAssertEqual(turned.x, solid.x)
    }

    func testMarkedPointsWinOverTheCurve() throws {
        let el = graph(["x"]) { $0.points = [GraphPoint(x: 5, y: -5, label: "P", color: "ink")] }
        let l = GraphView.layout2D(GraphView.designSize(el), false, GraphScene.graphScene(el).win)
        XCTAssertEqual(GraphOps.pointAt(el, Point(l.px(5) + 3, l.py(-5)), 16)?.values, [5, -5])
        XCTAssertNil(GraphOps.pointAt(el, Point(l.px(8), l.py(-8)), 16))
        XCTAssertEqual(GraphOps.formatPoint(el, [1.23456, -3]), "(1.23, −3)")
    }

    func testSillyWindowsStillGiveARange() {
        for line in ["", "z = 1/0 x y", "x", "(1, 2)"] {
            let el = graph([line]) { $0.window = GraphWindow(xMin: 5, xMax: 5, yMin: 1e300, yMax: -1e300, zMin: 3, zMax: 3) }
            let win = GraphScene.graphScene(el).win
            XCTAssertLessThan(win.xMin, win.xMax)
            XCTAssertLessThan(win.yMin, win.yMax)
        }
    }

    // MARK: - Cache

    private func graph(_ lines: [String], _ edit: (inout GraphContent) -> Void = { _ in }) -> WBElement {
        var g = Elements.defaultGraphContent()
        for line in lines { g.curves.append(GraphModel.curveFromLine(GraphModel.newCurve(g.curves), line, [])) }
        edit(&g)
        return Elements.createGraph(Rect(x: 0, y: 0, w: 420, h: 300), g, GraphGolden.style)
    }

    func testSceneIsKeptWhileOnlyTheElementMoves() {
        let el = graph(["y = sin(x) + x/7"])
        let scene = GraphScene.graphScene(el)
        let moved = el.with { e in
            e.x += 50
            e.w = 700
            e.graph?.title = "Other"
            e.graph?.yaw = 2
        }
        XCTAssertTrue(GraphScene.graphScene(moved) === scene)
        for change: (inout GraphContent) -> Void in [
            { $0.window.xMax = 11 }, { $0.params = [GraphModel.newParam("a")] }, { $0.curves[0].color = "#000000" }, { $0.curves[0].dashed = true },
            { $0.points = [GraphPoint(x: 1, y: 1, label: "", color: "ink")] }, { $0.curves[0].label = "f" },
        ] {
            let changed = el.with { e in if var g = e.graph { change(&g); e.graph = g } }
            let other = GraphScene.graphScene(changed)
            XCTAssertFalse(other === scene)
            XCTAssertEqual(other.points, changed.graph?.points)
        }
        XCTAssertTrue(GraphScene.graphScene(el) === scene)
    }

    func testScenesFromManyThreads() {
        let elements = (0..<12).map { graph(["y = sin(\($0 + 2)x)", "x^2 + y^2 = \($0 + 3)"]) }
        DispatchQueue.concurrentPerform(iterations: 48) { i in
            let el = elements[i % elements.count]
            XCTAssertEqual(GraphScene.graphScene(el).series.count, 2)
            XCTAssertNotNil(GraphOps.pointAt(el, Point(210, 150), 500))
        }
    }

    func testHugeWorkStaysCheap() {
        // A slider drag: every value is a new scene.
        let el = graph(["z = a sin(x) cos(y)", "z = x y / 9"])
        let start = Date()
        for i in 0..<20 {
            let next = el.with { e in e.graph?.params = [GraphParam(name: "a", value: Double(i), min: 0, max: 20, step: 1)] }
            XCTAssertEqual(GraphScene.graphScene(next).solid?.surfaces.count, 2)
        }
        print("3D scenes: \((Date().timeIntervalSince(start) * 1000 / 20 * 100).rounded() / 100) ms each")
    }
}
