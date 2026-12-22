import Foundation
import XCTest
@testable import QuickWB

/// What the golden data does not hold: identity, limits, broken input that only exists here, the question field, the
/// thinking log.
final class SolveCoreTests: XCTestCase {
    private typealias G = SolveCoreGolden

    override func setUp() {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        XCTAssertTrue(MathEngine.loadMathNow())
    }
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    // MARK: Schema and sanitising

    private func many(_ n: Int, _ make: (Int) -> JSONValue) -> JSONValue { .array((0..<n).map(make)) }

    func testEveryListIsCutToItsLimitKeepingTheFirst() {
        let answer: JSONValue = [
            "problem": "p",
            "graphs": many(50) { i in
                [
                    "title": .string("g\(i)"), "xMin": 0, "xMax": 1, "yMin": 0, "yMax": 1,
                    "curves": many(100) { ["kind": "function", "expr": "x", "label": .string("c\($0)")] },
                    "points": many(500) { ["x": 1, "y": 2, "label": .string("p\($0)")] },
                ]
            },
            "diagrams": many(50) { i in
                ["title": .string("d\(i)"), "width": 100, "height": 100, "items": many(1000) { ["kind": "dot", "x1": 1, "y1": 1, "text": .string("i\($0)")] }]
            },
            "steps": many(100) { ["title": .string("s\($0)")] },
            "annotations": many(100) { ["kind": "note", "text": .string("a\($0)"), "left": 1, "top": 1, "right": 2, "bottom": 2] },
            "edits": many(100) { ["action": "delete", "element": .string("e\($0 + 1)")] },
        ]
        let r = SolveSchema.sanitizeSolveResult(answer)
        XCTAssertEqual(r.graphs.map(\.title), ["g0", "g1", "g2", "g3"])
        XCTAssertEqual(r.diagrams.map(\.title), ["d0", "d1", "d2"])
        for g in r.graphs {
            XCTAssertEqual(g.curves.map(\.label), (0..<SolveLimits.curvesPerGraph).map { "c\($0)" })
            XCTAssertEqual(g.points.count, SolveLimits.pointsPerGraph)
            XCTAssertEqual(g.points.last?.label, "p23")
        }
        for d in r.diagrams {
            XCTAssertEqual(d.items.count, SolveLimits.itemsPerDiagram)
            XCTAssertEqual(d.items.last?.text, "i79")
        }
        XCTAssertEqual(r.steps.count, SolveLimits.steps)
        XCTAssertEqual(r.annotations.count, SolveLimits.annotations)
        XCTAssertEqual(r.edits.count, SolveLimits.edits)
    }

    func testASanitisedAnswerIsAFixedPoint() throws {
        // The colour "keep", ids and texts survive a second pass; the web app relies on it when an answer is stored.
        let fixture = try G("solve-sanitize")
        var checked = 0
        for record in fixture.records {
            let clean = G.result(fixture.plain(record.arrayValue![2].arrayValue![0]))
            XCTAssertEqual(G.result(G.json(clean)), clean)
            checked += 1
        }
        XCTAssertGreaterThan(checked, 300)
    }

    func testHostileTextNeverTraps() {
        let deep = String(repeating: "[", count: 200_000)
        XCTAssertNil(SolveJSON.parseModelJson(deep))
        XCTAssertNil(SolveJSON.parseModelJson("{\"a\":" + deep))
        XCTAssertNil(SolveJSON.parseModelJson(""))
        XCTAssertNil(SolveJSON.parseModelJson("{"))
        XCTAssertNil(SolveJSON.parseModelJson("}{"))
        XCTAssertNil(SolveJSON.parseModelJson("{\"a\":\"\\"))
        XCTAssertEqual(SolveJSON.parseModelJson("{\"a\":\"\\ud83d!\"}"), ["a": "!"])
        XCTAssertEqual(SolveJSON.parseModelJson("{\"a\":\"\\uD83D\\uDE00\"}"), ["a": "😀"])
        let long = String(repeating: "$x$ ", count: 50_000)
        XCTAssertEqual(SolveLatex.spaceBeforeMath(long), long)
        XCTAssertLessThanOrEqual(SolveLatex.mathSafeCut(long, 1000), 1000)
        for junk: JSONValue in [.number(.nan), .number(.infinity), .bool(true), "x", [], [[[]]]] {
            XCTAssertTrue(SolveSchema.isEmptyResult(SolveSchema.sanitizeSolveResult(junk)))
        }
        XCTAssertEqual(SolveSchema.sanitizeSolveResult(nil), SolveSchema.emptySolveResult)
    }

    func testLayoutOfNumbersNoAnswerShouldHold() {
        let nan = Double.nan
        var r = SolveResult(problem: "p", answer: "4")
        r.graphs = [SolveGraph(xMin: nan, xMax: .infinity, yMin: 1e300, yMax: -1e300, curves: [SolveCurve(kind: .function, expr: "x")])]
        r.diagrams = [
            SolveDiagram(width: nan, height: 0, items: [DiagramItem(kind: .rect, x1: nan, y1: 0, x2: 1, y2: 1), DiagramItem(kind: .line, x1: 0, y1: 0, x2: .infinity, y2: 1)]),
            SolveDiagram(width: 1e-300, height: 1e300, items: [DiagramItem(kind: .dot, x1: 1, y1: 1, x2: 0, y2: 0)]),
        ]
        r.drawings = [SolveDrawing(kind: .pen, points: [nan, 1, 2]), SolveDrawing(kind: .rect, frame: .figure, points: []), SolveDrawing(kind: .text, points: [1], text: "x")]
        r.annotations = [SolveAnnotation(text: "n", left: nan, top: nan, right: nan, bottom: nan), SolveAnnotation(kind: .correct, text: "", left: 1e9, top: -1e9, right: nan, bottom: 0)]
        for zoom in [1, 0, -1, nan, .infinity, 1e-300, 1e300] {
            for picture in [nil, SolvePicture(width: 10, height: 10, rect: Rect(x: 0, y: 0, w: 1e-9, h: 1e9))] {
                let context = SolveLayoutContext(picture: picture, figures: [SolveFigureImage(assetId: "a", width: nan, height: 1), SolveFigureImage(assetId: "a", width: 0, height: 0)])
                let block = SolveLayout.layoutSolveResult(r, Rect(x: nan, y: 0, w: .infinity, h: -1), [WBElement](), zoom, context)
                XCTAssertFalse(block.elements.isEmpty)
                _ = SolveLayout.layoutSolveResultInView(r, Rect(x: 0, y: 0, w: 10, h: 10), zoom, block.elements, context)
            }
        }
    }

    // MARK: Edits

    func testEditsKeepWhatTheyDoNotChange() {
        let style = Elements.styleForTool(Elements.defaultPrefs(), 1, .text)
        let one = Elements.createText(Point(10, 10), "one", style)
        let two = Elements.createText(Point(10, 60), "two", style)
        let picture = SolvePicture(width: 100, height: 100, rect: Rect(x: 0, y: 0, w: 100, h: 100))
        let targets = SolveEdits.editablesOf([one, two], picture)
        XCTAssertEqual(targets.ids, ["e1": one.id, "e2": two.id])
        // The same text, the same colour, no move: nothing changed.
        XCTAssertTrue(SolveEdits.applyEdits([SolveEdit(action: .update, element: "E1", text: "one", color: .ink)], [one, two], picture, targets).isEmpty)
        XCTAssertTrue(SolveEdits.applyEdits([SolveEdit(action: .delete, element: "e1")], [one, two], nil, targets).isEmpty)
        let out = SolveEdits.applyEdits([SolveEdit(action: .update, element: "e2", dx: 5)], [one, two], picture, targets)
        XCTAssertEqual(out.updated.map(\.id), [two.id])
        XCTAssertEqual(out.updated[0].x, 15)
        let after = SolveEdits.afterEdits([one, two], out)
        XCTAssertTrue(after[0] === one)
        XCTAssertTrue(after[1] === out.updated[0])
        // Letters that only look the same are another text.
        let accent = Elements.createText(Point(10, 10), "\u{E9}", style)
        let ids = SolveEdits.editablesOf([accent], picture)
        let respelt = SolveEdits.applyEdits([SolveEdit(action: .update, element: "e1", text: "e\u{301}")], [accent], picture, ids)
        XCTAssertEqual(respelt.updated.first?.text?.utf16.count, 2)
    }

    // MARK: Options

    func testSettingsWithoutOptionsGiveTheDefaults() {
        XCTAssertEqual(SolveTypes.solveOptions(SolveSettings()), SolveTypes.defaultSolveOptions)
        let o = SolveTypes.solveOptions(SolveSettings(effort: .low, showWork: false, visuals: false, instructions: "i", showThinking: false, annotate: false))
        XCTAssertEqual(o, SolveOptions(effort: .low, showWork: false, visuals: false, instructions: "i", showThinking: false, annotate: false))
        XCTAssertEqual(KeySourceSetting(rawValue: "org:abc"), .org("abc"))
        XCTAssertEqual(KeySourceSetting(rawValue: "own"), .own)
        XCTAssertNil(KeySourceSetting(rawValue: "x"))
        XCTAssertEqual(KeySourceSetting.org("abc").rawValue, "org:abc")
    }

    // MARK: The question field

    @MainActor func testAQuestionIsArmedOnceAndTheFieldEmptiesWhenItIsAnswered() {
        let board = NSObject()
        let q = SolveQuestion.of(board)
        XCTAssertTrue(SolveQuestion.of(board) === q)
        XCTAssertFalse(SolveQuestion.of(NSObject()) === q)
        var told = 0
        let off = q.subscribeQuestion { told += 1 }
        q.setQuestionDraft("  What is the slope?  ")
        q.setQuestionDraft("  What is the slope?  ")
        XCTAssertEqual(told, 1)
        XCTAssertEqual(q.takeArmedQuestion(), "")
        q.armQuestion()
        XCTAssertEqual(q.takeArmedQuestion(), "What is the slope?")
        XCTAssertEqual(q.takeArmedQuestion(), "")
        q.settleQuestion("something else")
        XCTAssertNotEqual(q.questionDraft, "")
        q.settleQuestion("What is the slope?")
        XCTAssertEqual(q.questionDraft, "")
        q.setQuestionDraft(String(repeating: "y", count: 1999) + "😀")
        XCTAssertEqual(q.questionDraft.utf16.count, 1999)

        told = 0
        let area = Rect(x: 1, y: 2, w: 3, h: 4)
        q.setPendingSelection(area)
        q.setPendingSelection(area)
        XCTAssertEqual(told, 1)
        XCTAssertEqual(q.pendingSelection, area)
        off()
        q.setPendingSelection(nil)
        XCTAssertEqual(told, 1)

        var asked: [String] = []
        q.askQuestion("nobody listens")
        q.registerAsker { asked.append($0) }
        q.askQuestion("why?")
        XCTAssertEqual(asked, ["why?"])
    }

    // MARK: Thinking

    @MainActor func testTheThinkingLog() {
        let board = NSObject()
        let log = ThinkingLog.of(board)
        XCTAssertTrue(ThinkingLog.of(board) === log)
        var told = 0
        let off = log.subscribe { told += 1 }
        log.append("ignored")
        log.finish(Rect(x: 0, y: 0, w: 1, h: 1))
        log.clear()
        XCTAssertEqual(told, 0)
        XCTAssertEqual(log.status, .none)
        log.begin()
        XCTAssertEqual(log.status, .live)
        log.append("First, ")
        log.append("")
        log.append("subtract.")
        XCTAssertEqual(log.text, "First, subtract.")
        XCTAssertEqual(told, 3)
        log.finish(Rect(x: 1, y: 2, w: 3, h: 4))
        XCTAssertEqual(log.status, .done)
        XCTAssertEqual(log.anchor, Rect(x: 1, y: 2, w: 3, h: 4))
        log.append("late")
        XCTAssertEqual(log.text, "First, subtract.")
        log.begin()
        XCTAssertEqual(log.text, "")
        XCTAssertNil(log.anchor)
        log.append(String(repeating: "x", count: ThinkingLog.thinkingMaxChars - 1))
        log.append("😀 and more")
        XCTAssertEqual(log.text.utf16.count, ThinkingLog.thinkingMaxChars)
        XCTAssertTrue(log.text.hasSuffix("x…"))
        log.append("nothing more")
        XCTAssertTrue(log.text.hasSuffix("x…"))
        log.clear()
        XCTAssertEqual(log.status, .none)
        off()
        log.begin()
        XCTAssertEqual(told, 8)
    }

    @MainActor func testAddingTheThinkingToTheBoard() {
        let store = Store()
        store.setViewport(Viewport(w: 1000, h: 800))
        let log = ThinkingLog()
        var revealed: [Rect] = []
        func add(busy: Bool = false) -> Bool {
            ThinkingBoard.addThinkingToBoard(store, log, isBusy: busy, visibleArea: { _ in Rect(x: 0, y: 0, w: 1000, h: 800) }, revealBlock: { _, _, block in revealed.append(block) })
        }
        XCTAssertFalse(add())
        log.begin()
        log.append("## Plan\n**Subtract** 3 from both sides.")
        log.finish(Rect(x: 100, y: 50, w: 200, h: 40))
        XCTAssertFalse(add(busy: true))
        XCTAssertTrue(add())
        XCTAssertEqual(store.elements.map(\.text), [ThinkingBoard.heading, "Plan\nSubtract 3 from both sides."])
        XCTAssertEqual(store.selection, Set(store.elements.map(\.id)))
        XCTAssertEqual(revealed.count, 1)
        XCTAssertEqual(revealed[0].y, 50 + 40 + SolveLayout.regionGapPx, accuracy: 1e-9)
        store.undo()
        XCTAssertTrue(store.elements.isEmpty)
        // With another tool nothing is selected and the tool stays.
        store.setTool(.pen)
        XCTAssertTrue(add())
        XCTAssertEqual(store.tool, .pen)
        XCTAssertTrue(store.selection.isEmpty)
        // A solve tool that was not locked gives way to the select tool, as after an answer.
        store.setTool(.solve)
        XCTAssertTrue(add())
        XCTAssertEqual(store.tool, .select)
    }
}
