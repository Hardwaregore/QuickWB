import Foundation
import XCTest
@testable import QuickWB

/// Helpers of the graph fixtures (Tools/golden/graphlib.mjs).
enum GraphGolden {
    /// JSON has no NaN, infinities or -0: those are written as text.
    static func num(_ v: JSONValue?) -> Double {
        switch v {
        case .number(let n): return n
        case .string("Infinity"): return .infinity
        case .string("-Infinity"): return -.infinity
        case .string("-0"): return -0.0
        default: return .nan
        }
    }
    static func nums(_ v: JSONValue?) -> [Double] { (v?.arrayValue ?? []).map { num($0) } }
    static func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    static func texts(_ v: JSONValue?) -> [String] { (v?.arrayValue ?? []).map { text($0) } }
    static func list(_ v: JSONValue?) -> [JSONValue] { v?.arrayValue ?? [] }

    static let style = Style(
        stroke: "ink", fill: "transparent", strokeWidth: 3, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .center,
        arrowStart: .none, arrowEnd: .none, cornerRadius: nil)

    static func same(_ a: Double, _ b: Double, _ relative: Double, _ absolute: Double = 0) -> Bool {
        a == b || (a.isNaN && b.isNaN) || abs(a - b) <= max(relative * max(abs(a), abs(b)), absolute)
    }
}

final class GraphExprTests: XCTestCase {
    typealias G = GraphGolden

    func testGoldenExpressions() throws {
        let fixture = try Fixtures.json("graphexpr")
        let names = G.texts(fixture["names"])
        let inputs = G.list(fixture["inputs"]).map { G.nums($0) }
        var failures: [String] = []
        var values = 0
        var errors = 0
        for c in G.list(fixture["cases"]) {
            let s = G.text(c["s"])
            let shown = s.prefix(60)
            if let norm = c["norm"]?.stringValue, Expr.normalizeExpr(s) != norm {
                failures.append("normalize \(shown): \(Expr.normalizeExpr(s)) != \(norm)")
            }
            do {
                let compiled = try Expr.compileExpr(s, names)
                if let error = c["error"]?.stringValue {
                    failures.append("\(shown): should fail with \(error)")
                    continue
                }
                if compiled.variables != G.texts(c["vars"]) { failures.append("\(shown): variables \(compiled.variables)") }
                for (row, want) in zip(inputs, G.nums(c["v"])) {
                    let got = compiled.evaluate(Dictionary(uniqueKeysWithValues: zip(names, row)))
                    values += 1
                    if !G.same(got, want, 1e-12) { failures.append("\(shown) at \(row): \(got) != \(want)") }
                    // The bound form gives the same bits.
                    var scope = PlotScope()
                    for (n, v) in zip(names, row) { scope[n] = v }
                    let f = compiled.function(of: "x", "y", scope)
                    if !G.same(f(row[0], row[1]), got, 0) { failures.append("\(shown): bound value differs") }
                }
                if !G.same(compiled.evaluate(["x": 1.5]), G.num(c["missing"]), 1e-12) { failures.append("\(shown): missing variables") }
            } catch let error as ExprError {
                errors += 1
                if error.message != c["error"]?.stringValue || Double(error.position) != c["at"]?.doubleValue {
                    failures.append("\(shown): \(error.message) @\(error.position) != \(c["error"] ?? .null) @\(c["at"] ?? .null)")
                }
            }
        }
        XCTAssertTrue(failures.isEmpty, "\(failures.count) of \(values) values:\n" + failures.prefix(30).joined(separator: "\n"))
        XCTAssertGreaterThan(values, 3000)
        XCTAssertGreaterThan(errors, 200)
        print("expressions: \(values) values, \(errors) errors")
    }

    func testGoldenAllowedNamesAndEquations() throws {
        let fixture = try Fixtures.json("graphexpr")
        for c in G.list(fixture["allowed"]) {
            let s = G.text(c["s"])
            let allowed = G.texts(c["a"])
            do {
                let compiled = try Expr.compileExpr(s, allowed)
                XCTAssertEqual(compiled.variables, G.texts(c["vars"]), s)
                let vars = Dictionary(allowed.enumerated().map { ($1, Double($0 + 2)) }, uniquingKeysWith: { _, b in b })
                XCTAssertTrue(G.same(compiled.evaluate(vars), G.num(c["v"]), 1e-12), s)
            } catch let error as ExprError {
                XCTAssertEqual(error, ExprError(c["error"]?.stringValue ?? "none expected", c["at"]?.intValue ?? -1), s)
            }
        }
        for c in G.list(fixture["split"]) {
            let got = Expr.splitEquation(G.text(c["s"]))
            XCTAssertEqual(got?.lhs, c["r"]?["lhs"]?.stringValue, G.text(c["s"]))
            XCTAssertEqual(got?.rhs, c["r"]?["rhs"]?.stringValue, G.text(c["s"]))
        }
        for c in G.list(fixture["strip"]) {
            XCTAssertEqual(Expr.stripAssignment(G.text(c["s"]), G.texts(c["t"])), G.text(c["r"]), G.text(c["s"]))
        }
    }

    /// Rendering runs on threads with a 512 KB stack.
    func testDeepNestingFitsASmallStack() {
        let done = expectation(description: "done")
        let thread = Thread {
            func nested(_ n: Int) -> String { String(repeating: "(", count: n) + "x" + String(repeating: ")", count: n) }
            XCTAssertEqual(try? Expr.compileExpr(nested(100)).evaluate(["x": 3]), 3)
            XCTAssertNil(try? Expr.compileExpr(nested(101)))
            for word in ["sin ", "-", "2^", "|", "x(", "sin(", "|x|(", "max(1,"] {
                _ = try? Expr.compileExpr(String(repeating: word, count: 499 / word.count))
            }
            for word in ["(", "|", "-", "ln ", "sin(", "x(", "x^(", "+("] {
                XCTAssertNil(GraphTex.lineToTex(String(repeating: word, count: 300 / word.count)))
            }
            XCTAssertNotNil(GraphTex.lineToTex(nested(149)))
            done.fulfill()
        }
        thread.stackSize = 512 * 1024
        thread.start()
        wait(for: [done], timeout: 20)
    }

    func testEvaluationSpeed() throws {
        let f = try Expr.compileExpr("x^3 - 2x^2 + sin(3x)/x + a*y", ["x", "y", "a"]).function(of: "x", "y", ["a": 2])
        var sum = 0.0
        let start = Date()
        for i in 0..<1_000_000 { sum += f(Double(i) * 1e-3, 1) }
        let ns = Date().timeIntervalSince(start) * 1000
        print("evaluate: \(ns) ns each, \(sum.isNaN)")
    }
}
