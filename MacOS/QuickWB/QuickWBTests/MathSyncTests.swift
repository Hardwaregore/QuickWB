import XCTest
@testable import QuickWB

/// The parts of tests/math.test.ts about the board and the state before the engine is loaded.
@MainActor
final class MathSyncTests: XCTestCase {
    private let ref = Constants.refFontPx
    private var strut: Double { ref * Constants.lineHeight }
    private var style: Style {
        var s = Style(
            stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .left,
            arrowStart: .none, arrowEnd: .none)
        s.fontSize = ref
        return s
    }

    override func setUp() async throws { TextMetrics.setMeasurer { text, _ in Double(text.utf16.count) * 10 } }
    override func tearDown() async throws {
        TextMetrics.setMeasurer(nil)
        MathEngine.loadMathNow()
    }

    func testBoardIsRemeasuredOnceTheEngineIsLoaded() async throws {
        MathEngine.unload()
        XCTAssertFalse(MathEngine.mathReady())
        XCTAssertNil(MathEngine.typeset("x", false))
        let source = TextMetrics.layoutText("aa $b + c$ dd", style, 40)
        XCTAssertEqual(source.lines, ["aa", "$b + c$", "dd"])
        guard case .text(_, _, "$b + c$", false)? = source.rows?[1].parts[0] else { return XCTFail("\(source)") }

        let tex = "$$\\frac{a}{b}$$"
        let text = Elements.createText(Point(0, 0), tex, style)
        XCTAssertEqual(text.w, Double(tex.utf16.count) * 10)
        let store = Store()
        store.addElements([text])
        store.commit()
        store.addElements([Elements.createShape(.rect, Rect(x: 0, y: 0, w: 10, h: 10), style)])
        store.commit()

        var kinds: [Set<ChangeKind>] = []
        var redraws = 0
        store.subscribe { kinds.append($0) }
        let generation = MathEngine.mathGeneration()
        let stop = MathSync.watchMath(store) { redraws += 1 }
        let loaded = await MathEngine.loadMath()
        XCTAssertTrue(loaded)
        XCTAssertEqual(MathEngine.mathGeneration(), generation + 1)
        XCTAssertEqual(redraws, 1)
        let sized = try XCTUnwrap(store.getElement(text.id))
        XCTAssertNotEqual(sized.w, text.w)
        XCTAssertGreaterThan(sized.h, strut)
        XCTAssertEqual(kinds, [[.measure]])
        XCTAssertFalse(store.hasUncommitted)
        store.undo()
        XCTAssertEqual(store.elements.count, 1)
        XCTAssertEqual(store.elements[0].h, sized.h)
        store.redo()
        XCTAssertFalse(store.canRedo)

        // A board opened later, measured from the source by someone without the engine.
        store.loadDocument(DocumentData(elements: [text], camera: nil))
        XCTAssertEqual(store.elements[0].h, sized.h)
        XCTAssertEqual(redraws, 2)
        stop()
        store.loadDocument(DocumentData(elements: [text], camera: nil))
        XCTAssertEqual(store.elements[0].h, text.h)
        XCTAssertEqual(redraws, 2)
    }

    func testAListenerThatLeftIsNotCalled() async {
        MathEngine.unload()
        var calls: [String] = []
        let off = MathEngine.onMathReady { calls.append("gone") }
        MathEngine.onMathReady { calls.append("stays") }
        off()
        let note = Elements.createShape(.note, Rect(x: 0, y: 0, w: 2000, h: 10), style)
        await MathSync.ensureMathReady([note])
        XCTAssertFalse(MathEngine.mathReady(), "nothing with math: not loaded for it")
        await MathSync.ensureMathReady([note.with { $0.text = "$x$" }])
        XCTAssertTrue(MathEngine.mathReady())
        XCTAssertEqual(calls, ["stays"])
    }

    func testLayoutThroughTextMetrics() {
        MathEngine.loadMathNow()
        func layout(_ text: String, _ width: Double? = nil, shrink: Bool = false) -> TextLayout {
            TextMetrics.layoutText(text, style, width, shrink: shrink)
        }
        XCTAssertNil(layout("$5 and $10").rows)
        XCTAssertEqual(layout("$5 and $10").width, 100)
        guard case .text(_, _, "costs $5", _)? = layout("costs \\$5").rows?[0].parts[0] else { return XCTFail() }
        XCTAssertEqual(layout("costs \\$5").lines, ["costs \\$5"])
        XCTAssertEqual(layout("a $x$ b").height, strut, accuracy: 1e-9)
        XCTAssertGreaterThan(layout("a $\\dfrac{\\dfrac{1}{2}}{3}$ b").height, strut * 1.5)
        let bad = layout("see $\\nope$")
        XCTAssertTrue(bad.errors?.first?.contains("nope") == true)
        guard case .text(_, _, "$\\nope$", true)? = bad.rows?[0].parts[1] else { return XCTFail() }
        let wide = "$a+b+c+d+e+f+g+h$"
        XCTAssertEqual(layout("xx \(wide) yy", 100).lines, ["xx", wide, "yy"])
        XCTAssertGreaterThan(layout("xx \(wide) yy", 100).width, 100)
        XCTAssertEqual(layout(wide, 100, shrink: true).width, 100, accuracy: 1e-6)
        var tiny = style
        tiny.fontSize = 1e-9
        XCTAssertEqual(TextMetrics.layoutText(wide, tiny, 1e-9, shrink: true).width / 1e-9, 1, accuracy: 1e-6)
    }

    func testNotesGrowAndElementsWithMathAreKnown() {
        MathEngine.loadMathNow()
        let note = Elements.createShape(.note, Rect(x: 0, y: 0, w: 2000, h: 10), style)
        let tall = Elements.relayout(note.with { $0.text = "$$\\sum_{i=0}^{n} \\frac{1}{i}$$" })
        XCTAssertGreaterThan(tall.h, ref * 2)
        XCTAssertTrue(MathSync.elementHasMath(tall))
        XCTAssertFalse(MathSync.elementHasMath(note.with { $0.text = "$5" }))
        XCTAssertFalse(MathSync.elementHasMath(Elements.createShape(.rect, Rect(x: 0, y: 0, w: 1, h: 1), style)))
        XCTAssertTrue(MathSync.remeasure(note) === note)
    }
}
