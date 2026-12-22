import Foundation
import XCTest
@testable import QuickWB

final class GraphPlotTests: XCTestCase {
    typealias G = GraphGolden

    func testGoldenNumbers() throws {
        for row in G.list(try Fixtures.json("graphplot")["numbers"]).map({ G.list($0) }) {
            let v = G.num(row[0])
            let decimals = row[2].intValue ?? 0
            let precision = row[4].intValue ?? 1
            XCTAssertEqual(GraphNumber.string(v), G.text(row[1]))
            XCTAssertEqual(GraphNumber.toFixed(v, decimals), G.text(row[3]), "\(v) fixed \(decimals)")
            XCTAssertEqual(GraphNumber.rounded(v, precision: precision), G.num(row[5]), "\(v) precision \(precision)")
            XCTAssertEqual(GraphNumber.toExponential(v, precision - 1), G.text(row[6]), "\(v) exponential \(precision - 1)")
            XCTAssertEqual(GraphNumber.round(v), G.num(row[7]), "\(v) rounded")
            XCTAssertEqual(GraphNumber.round(v).sign, G.num(row[7]).sign, "\(v) rounded")
        }
    }

    func testGoldenTicksAndLabels() throws {
        let fixture = try Fixtures.json("graphplot")
        for c in G.list(fixture["ticks"]) {
            let r = G.nums(c["r"])
            let ticks = Plot.niceTicks(r[0], r[1], r[2])
            XCTAssertEqual(ticks, G.nums(c["t"]), "\(r)")
            let step = ticks.count > 1 ? ticks[1] - ticks[0] : r[1] - r[0]
            XCTAssertEqual(ticks.map { Plot.formatTick($0, step) }, G.texts(c["l"]), "\(r)")
        }
        for row in G.list(fixture["labels"]).map({ G.list($0) }) {
            XCTAssertEqual(Plot.formatTick(G.num(row[0]), G.num(row[1])), G.text(row[2]), "\(row)")
        }
        for row in G.list(fixture["xRanges"]).map({ G.nums($0) }) {
            let got = Plot.resolveXRange(row[0], row[1])
            XCTAssertEqual([got.xMin, got.xMax], [row[2], row[3]])
        }
    }

    func testGoldenClipping() throws {
        for c in G.list(try Fixtures.json("graphplot")["clipped"]) {
            let flat = G.nums(c["p"])
            let line = stride(from: 0, to: flat.count, by: 2).map { Point(flat[$0], flat[$0 + 1]) }
            let got = Plot.clipPolyline(line, Plot.defaultWindow).map { $0.flatMap { [$0.x, $0.y] } }
            XCTAssertEqual(got, G.list(c["r"]).map { G.nums($0) }, "\(flat)")
        }
    }

    /// nil when `lines` are the ones `digest` describes: x and y within 1e-9 of the size of the window.
    static func difference(_ lines: [[Point]], _ digest: JSONValue?, _ win: PlotWindow) -> String? {
        let points = lines.reduce(0) { $0 + $1.count }
        if Double(lines.count) != digest?["lines"]?.doubleValue || Double(points) != digest?["points"]?.doubleValue {
            return "\(lines.count) lines, \(points) points instead of \(digest?["lines"] ?? .null), \(digest?["points"] ?? .null)"
        }
        let ex = 1e-9 * max(abs(win.xMin), abs(win.xMax), win.xMax - win.xMin)
        let ey = 1e-9 * max(abs(win.yMin), abs(win.yMax), win.yMax - win.yMin)
        for (k, (line, want)) in zip(lines, G.list(digest?["some"])).enumerated() {
            if Double(line.count) != want["n"]?.doubleValue { return "line \(k): \(line.count) points" }
            let picks = G.nums(want["at"])
            for i in stride(from: 0, to: picks.count, by: 3) {
                let p = line[Int(picks[i])]
                if abs(p.x - picks[i + 1]) > ex || abs(p.y - picks[i + 2]) > ey { return "line \(k), point \(Int(picks[i])): \(p) != \(picks[i + 1]), \(picks[i + 2])" }
            }
            let n = Double(line.count)
            if abs(line.reduce(0) { $0 + $1.x } - G.num(want["sx"])) > ex * n || abs(line.reduce(0) { $0 + $1.y } - G.num(want["sy"])) > ey * n {
                return "line \(k): other points"
            }
        }
        return nil
    }

    func testGoldenCurves() throws {
        let cases = G.list(try Fixtures.json("graphplot")["sampled"])
        var failures: [String] = []
        for c in cases {
            let t = G.nums(c["t"])
            let w = G.nums(c["w"])
            let win = PlotWindow(xMin: w[0], xMax: w[1], yMin: w[2], yMax: w[3])
            let curve = SolveCurve(
                kind: try XCTUnwrap(CurveKind(rawValue: G.text(c["k"]))), expr: G.text(c["e"]), expr2: G.text(c["e2"]), tMin: t[0], tMax: t[1])
            var scope = PlotScope()
            for (name, value) in (c["scope"]?.objectValue ?? [:]).sorted(by: { $0.key < $1.key }) { scope[name] = value.doubleValue }
            let name = "\(curve.kind) \(curve.expr) \(w)"
            if Plot.curveIsValid(curve, scope) != c["ok"]?.boolValue { failures.append("\(name): validity") }
            if let bad = Self.difference(Plot.sampleCurve(curve, win, scope), c["d"], win) { failures.append("\(name): \(bad)") }
            let fit = Plot.resolveWindow(SolveGraph(xMin: w[0], xMax: w[1], yMin: 0, yMax: 0, curves: [curve]), scope)
            for (a, b) in zip([fit.xMin, fit.xMax, fit.yMin, fit.yMax], G.nums(c["fit"])) where !G.same(a, b, 1e-9, 1e-12) {
                failures.append("\(name): fitted \(fit) instead of \(G.nums(c["fit"]))")
                break
            }
        }
        XCTAssertTrue(failures.isEmpty, "\(failures.count) of \(cases.count):\n" + failures.joined(separator: "\n"))
        print("curves: \(cases.count)")
    }

    func testGoldenWindows() throws {
        for c in G.list(try Fixtures.json("graphplot")["windows"]) {
            let x = G.nums(c["x"])
            let curves = G.list(c["c"]).map { G.list($0) }.map {
                SolveCurve(kind: CurveKind(rawValue: G.text($0[0])) ?? .surface, expr: G.text($0[1]), expr2: G.text($0[2]), tMin: G.num($0[3]), tMax: G.num($0[4]))
            }
            let points = G.list(c["p"]).map { G.nums($0) }.map { SolvePoint(x: $0[0], y: $0[1]) }
            let r = Plot.resolveWindow(SolveGraph(xMin: x[0], xMax: x[1], yMin: x[2], yMax: x[3], curves: curves, points: points))
            for (a, b) in zip([r.xMin, r.xMax, r.yMin, r.yMax], G.nums(c["r"])) { XCTAssertTrue(G.same(a, b, 1e-9, 1e-12), "\(curves): \(r)") }
        }
    }

    func testUnusableWindowsGiveNothing() {
        let line = SolveCurve(kind: .function, expr: "x")
        for w in [(0.0, 0.0, 0.0, 1.0), (0, 1, 1, 0), (.nan, 1, 0, 1), (-.infinity, .infinity, 0, 1)] {
            XCTAssertEqual(Plot.sampleCurve(line, PlotWindow(xMin: w.0, xMax: w.1, yMin: w.2, yMax: w.3)), [])
        }
        // Parameter ranges that overflow must not trap.
        for t in [(-1e308, 1e308), (0, 1e308), (-.infinity, 1), (.nan, .nan)] {
            _ = Plot.sampleCurve(SolveCurve(kind: .parametric, expr: "cos t", expr2: "sin t", tMin: t.0, tMax: t.1), Plot.defaultWindow)
        }
    }

    func testSamplingSpeed() {
        let curves = [
            SolveCurve(kind: .function, expr: "x^3 - 2x^2 + sin(3x)/x"), SolveCurve(kind: .function, expr: "sin(50x)"),
            SolveCurve(kind: .polar, expr: "1 + 2cos(5t)"), SolveCurve(kind: .implicit, expr: "x^2/9 + y^2/4 = 1"),
            SolveCurve(kind: .implicit, expr: "sin(x) + cos(y) = 0.5"), SolveCurve(kind: .implicit, expr: "sin(x y) = 0.3"),
        ]
        for c in curves {
            var best = Double.infinity
            for _ in 0..<3 {
                let start = Date()
                _ = Plot.sampleCurve(c, Plot.defaultWindow)
                best = min(best, Date().timeIntervalSince(start))
            }
            print("sample \(c.expr): \((best * 1e5).rounded() / 100) ms")
            #if !DEBUG
            XCTAssertLessThan(best, 0.03, c.expr)
            #endif
        }
    }
}
