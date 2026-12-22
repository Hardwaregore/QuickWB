import CoreGraphics
import XCTest
@testable import QuickWB

/// Tools/golden/math.gen.mjs: the web app's own answers.
final class MathTests: XCTestCase {
    override func setUp() {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        XCTAssertTrue(MathEngine.loadMathNow())
    }
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    /// Equal unit by unit: `==` ignores normalisation.
    private func same(_ a: String?, _ b: String?) -> Bool {
        guard let a, let b else { return a == nil && b == nil }
        return a.utf8.elementsEqual(b.utf8)
    }

    func testSegments() throws {
        let cases = try XCTUnwrap(Fixtures.json("math-segments")["cases"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 1500)
        for c in cases {
            let c = c.arrayValue!, text = c[0].stringValue!
            let segments = MathSegments.parseMath(text)
            let expected = c[1].arrayValue!.map { $0.arrayValue! }
            var ok = segments.count == expected.count
            for (s, e) in zip(segments, expected) {
                switch s {
                case .text(let src, let shown): ok = ok && e.count <= 2 && same(src, e[0].stringValue) && same(shown, (e.last ?? .null).stringValue)
                case .math(let src, let tex, let display):
                    ok = ok && e.count == 3 && same(src, e[0].stringValue) && same(tex, e[1].stringValue) && e[2].boolValue == display
                }
            }
            XCTAssertTrue(ok, "\(text.debugDescription.prefix(200)): \(segments) for \(expected)")
            XCTAssertTrue(same(segments.map(\.src).joined(), text), text)
            XCTAssertEqual(MathSegments.hasProse(text), c[2].boolValue, "prose: \(text.debugDescription.prefix(200))")
            if !MathSegments.hasMathMarkup(text) { XCTAssertFalse(segments.contains(where: \.isMath)) }
        }
    }

    func testEquationText() throws {
        let cases = try XCTUnwrap(Fixtures.json("math-equation")["cases"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 1000)
        for c in cases {
            let c = c.arrayValue!, s = c[0].stringValue!, name = s.debugDescription
            XCTAssertTrue(same(EquationText.typedTex(s), c[1].stringValue), "typedTex \(name): \(EquationText.typedTex(s))")
            XCTAssertTrue(same(EquationText.dropUnusedSlots(s), c[2].stringValue), "dropUnusedSlots \(name): \(EquationText.dropUnusedSlots(s))")
            XCTAssertTrue(same(EquationText.equationTex(s), c[3].stringValue), "equationTex \(name): \(EquationText.equationTex(s) ?? "nil")")
            XCTAssertTrue(same(EquationText.textToTex(s), c[4].stringValue), "textToTex \(name): \(EquationText.textToTex(s) ?? "nil")")
            XCTAssertTrue(same(EquationText.texToText(s), c[5].stringValue), "texToText \(name): \(EquationText.texToText(s))")
        }
    }

    // MARK: - Layout

    private func checkLayouts(_ cases: [JSONValue], _ typeset: @escaping (String, Bool) -> MathEngine.Typeset?) {
        for c in cases {
            let c = c.arrayValue!, text = c[0].stringValue!, maxRef = c[1].doubleValue, shrink = c[2].boolValue!
            let l = MathLayout.layoutMath(
                MathSegments.parseMath(text), { TestSupport.fixedMeasurer($0, .sans) }, maxRef, shrink, typeset: typeset)
            let name = "\(text.debugDescription.prefix(160)) at \(maxRef.map { "\($0)" } ?? "any width")"
            XCTAssertTrue(l.lines.elementsEqual(c[3].arrayValue!, by: { same($0, $1.stringValue) }), "\(name): \(l.lines)")
            XCTAssertTrue(TestSupport.close(l.width, c[4].doubleValue!), "\(name): width \(l.width)")
            XCTAssertTrue(TestSupport.close(l.height, c[5].doubleValue!), "\(name): height \(l.height)")
            XCTAssertEqual(l.errors, c[6].arrayValue!.map { $0.stringValue! }, name)
            let rows = c[7].arrayValue!.map { $0.arrayValue! }
            XCTAssertEqual(l.rows.count, rows.count, name)
            for (row, e) in zip(l.rows, rows) {
                for (a, b) in zip([row.y, row.height, row.width, row.above], e) { XCTAssertTrue(TestSupport.close(a, b.doubleValue!), "\(name): \(row)") }
                XCTAssertEqual(row.baseline == nil, e[4].isNull, name)
                if let baseline = row.baseline { XCTAssertTrue(TestSupport.close(baseline, e[4].doubleValue ?? .nan), name) }
                let parts = e[5].arrayValue!.map { $0.arrayValue! }
                XCTAssertEqual(row.parts.count, parts.count, name)
                for (part, p) in zip(row.parts, parts) {
                    XCTAssertTrue(TestSupport.close(part.x, p[0].doubleValue!) && TestSupport.close(part.width, p[1].doubleValue!), "\(name): \(part)")
                    switch part {
                    case .text(_, _, let text, let error):
                        XCTAssertTrue(same(text, p[2].stringValue) && error == p[3].boolValue, "\(name): \(part)")
                    case .graphic(_, _, _, let scale, let tex):
                        XCTAssertTrue(TestSupport.close(scale, p[2].doubleValue ?? .nan) && same(tex, p[3].stringValue), "\(name): \(part)")
                    }
                }
            }
        }
    }

    func testLayout() throws {
        let fixture = try Fixtures.json("math-layout")
        let loaded = try XCTUnwrap(fixture["loaded"]?.arrayValue), unloaded = try XCTUnwrap(fixture["unloaded"]?.arrayValue)
        XCTAssertGreaterThan(loaded.count, 500)
        XCTAssertGreaterThan(unloaded.count, 200)
        checkLayouts(loaded, MathEngine.typeset)
        checkLayouts(unloaded) { _, _ in nil }
    }

    // MARK: - Typesetting

    func testTypeset() throws {
        let fixture = try Fixtures.json("math-typeset")
        let outlines = try XCTUnwrap(fixture["outlines"]?.arrayValue).map { $0.stringValue! }
        let cases = try XCTUnwrap(fixture["cases"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 700)
        func numbers(_ m: CGAffineTransform) -> [Double] { [m.a, m.b, m.c, m.d, m.tx, m.ty].map(Double.init) }
        func close(_ a: [Double], _ b: JSONValue) -> Bool {
            let b = (b.arrayValue ?? []).map { $0.doubleValue ?? .nan }
            return a.count == b.count && zip(a, b).allSatisfy { TestSupport.close($0, $1) }
        }
        for c in cases {
            let c = c.arrayValue!, tex = c[0].stringValue!, name = String(tex.debugDescription.prefix(200))
            let result = MathEngine.typeset(tex, c[1].boolValue!)
            guard c.count > 3 else {
                // A slip inside MathJax is worded by the JavaScript engine that runs it.
                if c[2].stringValue!.hasPrefix("Cannot read properties") {
                    XCTAssertNotNil(result?.error, name)
                } else {
                    XCTAssertEqual(result?.error, c[2].stringValue, name)
                }
                continue
            }
            guard let g = result?.graphic else {
                XCTFail("\(name): \(result?.error ?? "not loaded")")
                continue
            }
            XCTAssertTrue(TestSupport.close(g.width, c[2].doubleValue!), "\(name): width \(g.width)")
            XCTAssertTrue(TestSupport.close(g.ascent, c[3].doubleValue!), "\(name): ascent \(g.ascent)")
            XCTAssertTrue(TestSupport.close(g.descent, c[4].doubleValue!), "\(name): descent \(g.descent)")
            XCTAssertEqual(Double(g.ops.count), c[5].doubleValue, name)
            guard g.ops.count <= 24 else {
                let sums = g.ops.reduce(into: [Double](repeating: 0, count: 6)) { s, op in for (i, v) in numbers(op.m).enumerated() { s[i] += v } }
                XCTAssertTrue(close(sums, c[6]), "\(name): \(sums)")
                continue
            }
            for (op, e) in zip(g.ops, c[6].arrayValue!) {
                let e = e.arrayValue!
                XCTAssertTrue(close(numbers(op.m), e[0]), "\(name): \(op.m)")
                let clips = e[1].arrayValue!
                XCTAssertEqual(op.clips.count, clips.count, name)
                for (clip, ec) in zip(op.clips, clips) {
                    let r = clip.rect
                    XCTAssertTrue(close(numbers(clip.m) + [r.minX, r.minY, r.width, r.height].map(Double.init), ec), "\(name): \(clip)")
                }
                XCTAssertEqual(op.fill, e[2].stringValue, name)
                switch op {
                case .text(let op):
                    XCTAssertTrue(same(op.text, e[3].stringValue), name)
                    XCTAssertEqual(op.font, e[4].stringValue, name)
                case .path(let op):
                    XCTAssertEqual(op.d, outlines[e[3].intValue!], name)
                    XCTAssertEqual(op.stroke, e[4].stringValue, name)
                    XCTAssertEqual(op.strokeWidth, e[5].doubleValue, name)
                    XCTAssertEqual(op.dash, e[6].arrayValue?.map { $0.doubleValue! }, name)
                    XCTAssertEqual(op.cap, ["butt": .butt, "round": .round, "square": .square][e[7].stringValue!]!, name)
                    XCTAssertFalse(op.path.isEmpty, name)
                }
            }
        }
    }

    func testEngineIsSafeFromEveryThread() {
        XCTAssertTrue(MathEngine.mathReady())
        XCTAssertGreaterThan(MathEngine.mathGeneration(), 0)
        // Same formula, same object.
        XCTAssertTrue(MathEngine.typeset("q^2", false)!.graphic === MathEngine.typeset("q^2", false)!.graphic)
        // "é" typed in two ways is two formulas.
        XCTAssertFalse(MathEngine.typeset("\\text{\u{e9}}", false)!.graphic === MathEngine.typeset("\\text{e\u{301}}", false)!.graphic)
        DispatchQueue.concurrentPerform(iterations: 200) { i in
            XCTAssertNotNil(MathEngine.typeset("x_{\(i % 40)}+\\frac{1}{\(i)}", i % 2 == 0)?.graphic)
        }
        // Absurd ones fail cleanly, also from a thread with little stack, and the engine goes on.
        let done = expectation(description: "small stack")
        let thread = Thread {
            for (open, close, k) in [("{", "}", 999), ("\\sqrt{", "}", 280), ("\\left(", "\\right)", 150), ("\\hat{", "}", 330)] {
                let tex = String(repeating: open, count: k) + "x" + String(repeating: close, count: k)
                XCTAssertNotNil(MathEngine.typeset(tex, true))
            }
            XCTAssertNotNil(MathEngine.typeset("y", false)?.graphic)
            done.fulfill()
        }
        thread.stackSize = 1 << 16
        thread.start()
        wait(for: [done], timeout: 60)
    }

    func testBrokenBundles() {
        XCTAssertNil(MathCompiler(source: "nonsense("))
        XCTAssertNil(MathCompiler(source: "1"))
        for body in ["throw new Error('x')", "return 1", "return 'x'", "return '{}'", "return '{\"graphic\":{\"width\":1}}'", "return arguments.callee()"] {
            let compiler = MathCompiler(source: "globalThis.quickwbTypeset = function () { \(body) }")
            XCTAssertNotNil(compiler?.typeset("x", true).error, body)
        }
    }

    @MainActor
    func testLoadingIsAnnouncedOnTheMainThreadOnce() async {
        // Already loaded: listeners added now are not called, and loadMath answers at once.
        var calls = 0
        let off = MathEngine.onMathReady { calls += 1 }
        let ok = await MathEngine.loadMath()
        XCTAssertTrue(ok)
        off()
        XCTAssertEqual(calls, 0)
        await MathSync.ensureMathReady([])
    }

    // MARK: - Path data

    func testPathData() {
        func describe(_ d: String) -> String {
            var out = ""
            SVGPathData.parse(d).applyWithBlock { e in
                let e = e.pointee
                let n = [CGPathElementType.moveToPoint: 1, .addLineToPoint: 1, .addQuadCurveToPoint: 2, .addCurveToPoint: 3][e.type] ?? 0
                out += [CGPathElementType.moveToPoint: "M", .addLineToPoint: "L", .addQuadCurveToPoint: "Q", .addCurveToPoint: "C"][e.type] ?? "Z"
                out += (0..<n).map { "\(Int(e.points[$0].x.rounded())),\(Int(e.points[$0].y.rounded()))" }.joined(separator: " ")
            }
            return out
        }
        XCTAssertEqual(describe("M1 2L3-4H5V6h-1v-2Z"), "M1,2L3,-4L5,-4L5,6L4,6L4,4Z")
        XCTAssertEqual(describe("M0 0 10 10 20 0z"), "M0,0L10,10L20,0Z")
        XCTAssertEqual(describe("m1 1 1 1m5 5l1 1"), "M1,1L2,2M7,7L8,8")
        XCTAssertEqual(describe("M0 0Q1 2 4 0T8 0t4 0"), "M0,0Q1,2 4,0Q7,-2 8,0Q9,2 12,0")
        XCTAssertEqual(describe("M0 0T4 0"), "M0,0Q0,0 4,0")
        XCTAssertEqual(describe("M0 0C1 1 2 1 3 0S5-1 6 0"), "M0,0C1,1 2,1 3,0C4,-1 5,-1 6,0")
        XCTAssertEqual(describe("M1 1h2zl5 5"), "M1,1L3,1ZM1,1L6,6")
        XCTAssertEqual(describe("M1.5e1.25.5"), "M15,0")
        XCTAssertEqual(describe("M0 0L10"), "M0,0")
        XCTAssertEqual(describe("L1 1"), "")
        XCTAssertEqual(describe("M0 0a10 10 0 0 1 10 10"), "M0,0C6,0 10,4 10,10")
        XCTAssertEqual(describe("M-10 0A10 10 0 1 0 10 0"), "M-10,0C-10,6 -6,10 0,10C6,10 10,6 10,0")
        XCTAssertEqual(describe("M0 0a5 5 0 1110 0"), "M0,0C0,-3 2,-5 5,-5C8,-5 10,-3 10,0")
    }

    func testColours() {
        func parts(_ s: String) -> [Int]? { MathDraw.cssColor(s)?.components?.map { Int(($0 * 255).rounded()) } }
        XCTAssertEqual(parts("red"), [255, 0, 0, 255])
        XCTAssertEqual(parts("RebeccaPurple"), [102, 51, 153, 255])
        XCTAssertEqual(parts("#1a2"), [17, 170, 34, 255])
        XCTAssertEqual(parts("#1a2b3c80"), [26, 43, 60, 128])
        for bad in ["", "#", "#12", "#12345", "#ggg", "nocolour", "url(#a)"] { XCTAssertNil(parts(bad), bad) }
    }

    // MARK: - Preview

    func testPreviewCard() throws {
        for c in try XCTUnwrap(Fixtures.json("math-preview")["cards"]?.arrayValue) {
            let c = c.arrayValue!, n = c.map { $0.doubleValue ?? 0 }, text = c[0].stringValue!, type = c[1].stringValue!
            let style = Style(
                stroke: "#ff0000", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 0.5, fontSize: 40, fontFamily: .sans,
                textAlign: .center, arrowStart: .none, arrowEnd: .none)
            let el = WBElement(ElementData(
                id: "e", x: 0, y: 0, w: 10, h: 10, style: style,
                content: type == "text" ? .text(text) : .shape(ShapeKind(rawValue: type)!, text: text)))
            let card = MathPreview.card(el, text, n[2])
            guard let e = c[7].arrayValue?.map({ $0.doubleValue! }) else {
                XCTAssertNil(card, text)
                continue
            }
            let made = try XCTUnwrap(card, text)
            XCTAssertEqual([made.size.w, made.size.h, Double(made.errors.count)], Array(e[0..<3]), text)
            XCTAssertEqual(made.element.style.stroke, type == "note" ? "ink" : "#ff0000")
            let size = Viewport(w: made.size.w + 22, h: made.size.h + 22 + 15 * Double(made.errors.count))
            let at = MathPreview.position(size, left: n[4], top: n[5], bottom: n[6], layer: Viewport(w: n[2], h: n[3]))
            XCTAssertEqual([at.x, at.y], [e[3], e[4]], text)
        }
    }
}
