import CoreText
import XCTest
@testable import QuickWB

final class TextMetricsTests: XCTestCase {
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    private func style(_ fontSize: Double, _ family: FontFamily = .sans) -> Style {
        var s = Elements.defaultPrefs()
        s.fontSize = fontSize
        s.fontFamily = family
        return s
    }

    /// Fixture order: text, maxWidth, fontSize, family, shrink, lines, width, height, lineHeight, errors, rows.
    func testLayoutGolden() throws {
        // The fixture was made without the math engine: formulas are laid out as their source.
        MathEngine.unload()
        typealias G = GeometryGolden
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        let cases = G.list(try Fixtures.json("textlayout")).map(G.list)
        XCTAssertGreaterThan(cases.count, 400)
        var rich = 0
        for c in cases {
            let l = TextMetrics.layoutText(
                G.text(c[0]), style(G.num(c[2]), FontFamily(rawValue: G.text(c[3]))!), G.optional(c[1]), shrink: G.bool(c[4]))
            let where_ = c[0].jsonString() + " in \(c[1].jsonString())"
            XCTAssertEqual(l.lines.map { Array($0.utf16) }, G.list(c[5]).map { Array(G.text($0).utf16) }, where_)
            XCTAssertTrue(TestSupport.close(l.width, G.num(c[6])), where_)
            XCTAssertTrue(TestSupport.close(l.height, G.num(c[7])), where_)
            XCTAssertTrue(TestSupport.close(l.lineHeight, G.num(c[8])), where_)
            XCTAssertEqual(l.errors, c[9] == .null ? nil : G.list(c[9]).map(G.text), where_)
            XCTAssertEqual(l.rows == nil, c[10] == .null, where_)
            for (row, want) in zip(l.rows ?? [], G.list(c[10]).map(G.list)) {
                rich += 1
                for (a, b) in zip([row.y, row.height, row.width, row.above], want) { XCTAssertTrue(TestSupport.close(a, G.num(b)), where_) }
                XCTAssertEqual(row.baseline == nil, want[4] == .null, where_)
                XCTAssertEqual(row.parts.count, G.list(want[5]).count, where_)
            }
        }
        XCTAssertGreaterThan(rich, 50)
        print("golden textlayout: \(cases.count) texts, \(rich) rows with formulas")
    }

    func testFormulasAreTypesetOnceTheEngineIsThere() {
        MathEngine.unload()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        let el = Elements.createText(Point(0, 0), "$\\frac{a}{b}$", style(24))
        let before = TextMetrics.layoutGeneration()
        XCTAssertTrue(MathEngine.loadMathNow())
        XCTAssertNotEqual(TextMetrics.layoutGeneration(), before)
        let typeset = Elements.relayout(el)
        XCTAssertLessThan(typeset.w, el.w)
        XCTAssertGreaterThan(typeset.h, el.h)
        XCTAssertEqual(TextMetrics.layoutText("$x$ and $\\oops{$", style(24), nil).lines.count, 1)
        MathEngine.unload()
    }

    /// The widths of real browsers at 100 px. Where the two disagree (fallback fonts, some kerning) anything between
    /// them is as good as either.
    func testWidthsAgreeWithBrowsers() throws {
        typealias G = GeometryGolden
        let data = try Fixtures.json("textwidths")
        let texts = G.list(data["texts"]).map(G.text)
        let browsers = ["chromium", "webkit"].compactMap { data["browsers"]?[$0] }.map { G.list($0).map(G.nums) }
        XCTAssertGreaterThanOrEqual(browsers.count, 1)
        XCTAssertGreaterThan(texts.count, 40)
        for (f, family) in [FontFamily.sans, .serif, .mono].enumerated() {
            for (i, text) in texts.enumerated() {
                let widths = browsers.map { $0[f][i] }
                let got = TextMetrics.measureLine(text, family)
                let (lo, hi) = (widths.min()!, widths.max()!)
                XCTAssertTrue(got >= lo * 0.995 && got <= hi * 1.005, "\(family) \(text.debugDescription): \(got), browsers \(widths)")
                // Fallback fonts for Chinese and Japanese are the browsers' own choice; everything else is WebKit's to the unit.
                if browsers.count == 2, !text.unicodeScalars.contains(where: { (0x3000...0x9FFF).contains($0.value) }) {
                    XCTAssertEqual(got, widths[1], accuracy: widths[1] * 0.005, "\(family) \(text.debugDescription)")
                }
            }
        }
    }

    func testLineIsMeasuredAsItIsDrawn() {
        for family in FontFamily.allCases {
            let text = "Office AVATAR 12"
            let line = TextMetrics.line(text, family)
            XCTAssertEqual(CTLineGetTypographicBounds(line, nil, nil, nil), TextMetrics.measureLine(text, family), accuracy: 1e-9)
            XCTAssertEqual(CTFontGetSize(TextMetrics.font(family)), 100)
            XCTAssertEqual(CTFontGetSize(TextMetrics.font(family, 13)), 13)
        }
    }

    func testMeasurementsAreCachedPerFamilyAndText() {
        let calls = CallCounter()
        TextMetrics.setMeasurer { text, _ in
            calls.add()
            return Double(text.utf16.count)
        }
        _ = TextMetrics.layoutText("hello", style(10), nil)
        _ = TextMetrics.layoutText("hello", style(99), nil)
        XCTAssertEqual(calls.value, 1)
        _ = TextMetrics.layoutText("hello", style(10, .serif), nil)
        XCTAssertEqual(calls.value, 2)
        // Two spellings of one letter are two texts, as in JavaScript.
        XCTAssertEqual(TextMetrics.measureLine("\u{e9}", .sans), 1)
        XCTAssertEqual(TextMetrics.measureLine("e\u{301}", .sans), 2)
        TextMetrics.setMeasurer { _, _ in 7 }
        XCTAssertEqual(TextMetrics.measureLine("hello", .sans), 7)
    }

    func testBadInput() {
        TextMetrics.setMeasurer { _, _ in .nan }
        for size in [Double.nan, 0, -4, .infinity] {
            let l = TextMetrics.layoutText("abc", style(size), 10)
            XCTAssertEqual(l.lines, ["abc"])
            XCTAssertTrue(l.width == 0 && l.height == 0)
        }
        XCTAssertEqual(TextMetrics.labelPadding(style(24)), 12)
        XCTAssertEqual(TextMetrics.labelPadding(style(.nan)), 0)
    }

    func testCacheForgetsTheOldest() {
        let cache = BoundedCache<Int, Int>(limit: 3)
        for i in 0..<5 { cache[i] = i * 10 }
        cache[4] = 41
        XCTAssertEqual((0..<5).map { cache[$0] }, [nil, nil, 20, 30, 41])
        XCTAssertEqual(cache.count, 3)
        cache.removeAll()
        cache[9] = 9
        XCTAssertEqual(cache.count, 1)
    }

    func testLayoutFromManyThreads() {
        TextMetrics.setMeasurer(nil)
        let style = style(24)
        DispatchQueue.concurrentPerform(iterations: 400) { i in
            let text = "Some words number \(i % 37) to be wrapped, with $x_\(i % 5)$ in it"
            let a = TextMetrics.layoutText(text, style, 120)
            let b = TextMetrics.layoutText(text, style, 120)
            XCTAssertEqual(a.lines, b.lines)
            XCTAssertEqual(a.width, b.width)
        }
    }
}

private final class CallCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    func add() { lock.withLock { n += 1 } }
    var value: Int { lock.withLock { n } }
}
