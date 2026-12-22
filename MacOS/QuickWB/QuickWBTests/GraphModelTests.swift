import Foundation
import XCTest
@testable import QuickWB

final class GraphModelTests: XCTestCase {
    typealias G = GraphGolden

    private func curve(_ expr: String, _ kind: GraphCurveKind = .function, _ expr2: String = "") -> GraphCurve {
        var c = GraphModel.newCurve([])
        c.kind = kind
        c.expr = expr
        c.expr2 = expr2
        return c
    }

    private func kind(_ v: JSONValue?) -> GraphCurveKind { GraphCurveKind(rawValue: G.text(v)) ?? .surface }

    func testGoldenLines() throws {
        let fixture = try Fixtures.json("graphmodel")
        let known = G.list(fixture["known"]).map { G.texts($0) }
        for c in G.list(fixture["lines"]) {
            let s = G.text(c["s"])
            let names = known[c["k"]?.intValue ?? 0]
            let parsed = GraphModel.parseLine(s, names)
            if let p = c["p"]?.arrayValue {
                XCTAssertEqual(parsed, .ok(CurveBody(kind: kind(p[0]), expr: G.text(p[1]), expr2: G.text(p[2])), names: G.texts(p[3])), s)
            } else {
                XCTAssertEqual(parsed, .failed(G.text(c["p"])), s)
            }
            XCTAssertEqual(GraphModel.plainMath(s), G.text(c["plain"]), s)
            XCTAssertEqual(GraphTex.lineToTex(s), c["tex"]?.stringValue, s)

            let o = G.list(c["old"])
            let old = GraphCurve(
                kind: kind(o[0]), expr: "x", expr2: "", tMin: G.num(o[1]), tMax: G.num(o[2]), color: "#123456", dashed: true, label: "L")
            let made = GraphModel.curveFromLine(old, s, names)
            let want = G.list(c["c"])
            XCTAssertEqual(made, GraphCurve(
                kind: kind(want[0]), expr: G.text(want[1]), expr2: G.text(want[2]), tMin: G.num(want[3]), tMax: G.num(want[4]), color: "#123456",
                dashed: true, label: G.text(want[5])), s)
            let line = GraphModel.curveToLine(made)
            XCTAssertEqual(line, G.text(c["line"]), s)
            XCTAssertEqual(GraphTex.lineToTex(line), c["ltex"]?.stringValue, s)
            XCTAssertEqual(GraphModel.curveError(made, []), c["err"]?.stringValue, s)
        }
        for c in G.list(fixture["stored"]) {
            let stored = curve(G.text(c["expr"]), kind(c["kind"]), G.text(c["expr2"]))
            let line = GraphModel.curveToLine(stored)
            XCTAssertEqual(line, G.text(c["line"]), "\(stored)")
            XCTAssertEqual(GraphTex.lineToTex(line), c["tex"]?.stringValue, "\(stored)")
            XCTAssertEqual(GraphModel.curveError(stored, [GraphModel.newParam("a")]), c["err"]?.stringValue, "\(stored)")
        }
    }

    func testGoldenSliders() throws {
        let fixture = try Fixtures.json("graphmodel")
        for row in G.list(fixture["names"]).map({ G.list($0) }) {
            XCTAssertEqual(GraphModel.isParamName(G.text(row[0])), row[1].boolValue, G.text(row[0]))
        }
        for c in G.list(fixture["syncs"]) {
            let curves = G.list(c["c"]).map { G.list($0) }.map { curve(G.text($0[1]), kind($0[0])) }
            let params = G.list(c["p"]).map { G.list($0) }.map { row in
                var p = GraphModel.newParam(G.text(row[0]))
                p.value = G.num(row[1])
                return p
            }
            let want = G.list(c["r"]).map { G.list($0) }.map {
                GraphParam(name: G.text($0[0]), value: G.num($0[1]), min: G.num($0[2]), max: G.num($0[3]), step: G.num($0[4]))
            }
            let got = GraphModel.syncParams(curves, params)
            XCTAssertEqual(got, want, "\(curves.map(\.expr))")
            XCTAssertEqual(curves.map { GraphModel.curveError($0, got) }, G.list(c["err"]).map(\.stringValue))
        }
        for c in G.list(fixture["cleans"]) {
            let p = G.nums(c["p"])
            let r = GraphModel.cleanParam(GraphParam(name: "a", value: p[0], min: p[1], max: p[2], step: p[3]))
            XCTAssertEqual([r.value, r.min, r.max, r.step], G.nums(c["r"]), "\(p)")
        }
        for row in G.list(fixture["numbers"]).map({ G.list($0) }) {
            let got = GraphModel.parseNumber(G.text(row[0]))
            XCTAssertEqual(got == nil, row[1].isNull, G.text(row[0]))
            if let got { XCTAssertTrue(G.same(got, G.num(row[1]), 1e-14), G.text(row[0])) }
        }
        for row in G.list(fixture["formats"]).map({ G.list($0) }) { XCTAssertEqual(GraphModel.formatNumber(G.num(row[0])), G.text(row[1])) }
        var curves: [GraphCurve] = []
        for color in G.texts(fixture["colors"]) {
            XCTAssertEqual(GraphModel.newCurve(curves).color, color)
            var next = GraphModel.newCurve([])
            next.color = GraphModel.curveColors[curves.count % 8]
            curves.append(next)
        }
    }

    func testGoldenTexts() throws {
        for c in G.list(try Fixtures.json("graphmodel")["texts"]) {
            let s = G.text(c["s"])
            let got = GraphFromText.graphFromText(s)
            guard let r = c["r"], !r.isNull else {
                XCTAssertNil(got, s)
                continue
            }
            let want = G.list(r["c"]).map { G.list($0) }.map {
                GraphCurve(
                    kind: kind($0[0]), expr: G.text($0[1]), expr2: G.text($0[2]), tMin: G.num($0[3]), tMax: G.num($0[4]), color: G.text($0[5]),
                    dashed: false, label: "")
            }
            XCTAssertEqual(got?.curves, want, s)
            XCTAssertEqual(got?.params, G.texts(r["p"]).map(GraphModel.newParam), s)
            XCTAssertEqual(got?.window.xMin, r["w"]?["xMin"]?.doubleValue)
            XCTAssertEqual(got?.window.zMax, r["w"]?["zMax"]?.doubleValue)
            XCTAssertEqual(got?.yaw, r["yaw"]?.doubleValue)
            XCTAssertEqual(got?.title, "")
        }
    }

    func testRoundTripsThroughTex() {
        for line in ["y = x^2", "y = (x+1)/(x-1)", "y = sqrt(x)", "x^2 + y^2 = 9", "r = 1 + cos(t)", "y = a x^2 + b", "y = e^(-x^2)"] {
            let back = GraphModel.parseLine(GraphModel.plainMath(GraphTex.lineToTex(line) ?? ""))
            XCTAssertNotNil(back.body, line)
            XCTAssertEqual(back.body?.kind, GraphModel.parseLine(line).body?.kind, line)
        }
    }
}
