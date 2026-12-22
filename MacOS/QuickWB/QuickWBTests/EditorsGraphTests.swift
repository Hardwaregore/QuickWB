import AppKit
import SwiftUI
import WebKit
import XCTest
@testable import QuickWB

/// src/graph/editor.ts and interact.ts on a real canvas.
@MainActor final class EditorsGraphTests: XCTestCase {
    private typealias Bench = EditorsGraphBench
    private var bench: EditorsGraphBench!
    private var store: Store { bench.store }
    private var g: GraphContent { store.getElement("g")!.graph! }
    private var interaction: GraphInteraction { bench.graph.interaction }

    override func tearDown() async throws {
        bench?.close()
        bench = nil
    }

    private func open(_ lines: [String], _ more: [WBElement] = [], rect: Rect = Rect(x: 420, y: 160, w: 480, h: 360), rotation: Double = 0, camera: Camera = Camera(x: 0, y: 0, z: 1)) async {
        bench = Bench([Bench.graph("g", lines, rect, rotation: rotation)] + more, camera: camera)
        await bench.select("g")
    }

    /// How many undo steps there are, and back to the last.
    private func steps() -> Int {
        var n = 0
        let selection = store.selection
        while store.canUndo { store.undo(); n += 1 }
        for _ in 0..<n { store.redo() }
        store.setSelection(selection)
        return n
    }

    // MARK: The panel

    func testShownForOneUnlockedGraphOnly() async {
        await open(["y = x"], [Bench.graph("h", ["y = 2"], Rect(x: 0, y: 500, w: 200, h: 150))])
        XCTAssertEqual(bench.graph.shown?.id, "g")
        XCTAssertGreaterThan(bench.graph.leading, 280)
        XCTAssertNotNil(bench.app.chrome.pieces["graph"])
        store.setSelection(["g", "h"])
        await bench.settle()
        XCTAssertNil(bench.graph.shown)
        XCTAssertNil(bench.app.chrome.pieces["graph"])
        XCTAssertEqual(bench.graph.leading, 0)
        await bench.select("h")
        XCTAssertEqual(bench.graph.shown?.id, "h")
        store.setTool(.pen)
        await bench.settle()
        XCTAssertNil(bench.graph.shown)
        store.setTool(.select)
        store.updateElements([bench.el("g").with { $0.locked = true }])
        await bench.select("g")
        XCTAssertNil(bench.graph.shown)
        store.updateElements([bench.el("g").with { $0.locked = false }])
        await bench.settle()
        XCTAssertEqual(bench.graph.shown?.id, "g")
    }

    func testDocksWhereItCoversLess() async {
        await open(["y = x"], rect: Rect(x: 20, y: 100, w: 480, h: 360))
        XCTAssertTrue(bench.graph.dockRight)
        XCTAssertEqual(bench.app.chrome.pieces["graph"]!.frame.x, 1000 - 12 - 288, accuracy: 0.5)
        store.setCamera(Camera(x: -480, y: 0, z: 1))
        await bench.settle()
        XCTAssertFalse(bench.graph.dockRight)
        XCTAssertEqual(bench.app.chrome.pieces["graph"]!.frame.x, 12, accuracy: 0.5)
    }

    func testTitle() async {
        await open([])
        let before = steps()
        let field = bench.field(.title)!
        bench.window.makeFirstResponder(field)
        bench.type("Speed over time")
        XCTAssertEqual(g.title, "", "not before it is entered")
        bench.press("\r", code: 36)
        XCTAssertEqual(g.title, "Speed over time")
        XCTAssertEqual(steps(), before + 1)
        bench.press("\r", code: 36)
        XCTAssertEqual(steps(), before + 1, "the same again is no step")
        await bench.settle()
        bench.type(" more")
        bench.press("\u{1b}", code: 53)
        await bench.settle()
        XCTAssertEqual(g.title, "Speed over time")
        XCTAssertEqual(field.stringValue, "Speed over time")
        XCTAssertIdentical(bench.window.firstResponder, bench.canvas)
        bench.window.makeFirstResponder(field)
        field.currentEditor()?.selectAll(nil)
        bench.type(String(repeating: "x", count: 300))
        bench.graph.focus.leave()
        XCTAssertEqual(g.title.utf16.count, Serialize.graphLimits.labelChars)
    }

    func testOthersChangeTheGraphMeanwhile() async {
        await open(["y = x", "y = 2"])
        let field = bench.field(.title)!
        bench.window.makeFirstResponder(field)
        bench.type("Mine")
        // Somebody else: a title, a curve before, and a move.
        let el = bench.el("g")
        store.applyRemote([.put(el.with {
            $0.x += 30
            $0.graph!.title = "Theirs"
            $0.graph!.curves.insert(Bench.curve("y = 7", 5), at: 0)
        })])
        await bench.settle()
        XCTAssertEqual(field.stringValue, "Mine", "what is being typed stays")
        XCTAssertEqual(bench.graph.shown?.curves.count, 3)
        bench.graph.focus.leave()
        XCTAssertEqual(g.title, "Mine")
        XCTAssertEqual(g.curves.count, 3)
        // Typing in the second curve when the first one goes.
        let ref = bench.graph.curveRef(1)!
        store.applyRemote([.put(bench.el("g").with { $0.graph!.curves.remove(at: 0) })])
        bench.graph.setLine(ref, "y = x^3")
        XCTAssertEqual(g.curves.map(GraphModel.curveToLine), ["y = x^3", "y = 2"])
        // The element is gone while its panel is open.
        store.applyRemote([.del("g")])
        await bench.settle()
        XCTAssertNil(bench.graph.shown)
        bench.graph.setLine(ref, "y = 1")
        bench.graph.setTitle("g", "late")
    }

    func testExpressions() async {
        await open([])
        let start = steps()
        bench.graph.addCurve()
        XCTAssertEqual(g.curves.count, 1)
        XCTAssertEqual(steps(), start + 1)
        await bench.settle(60)
        XCTAssertEqual(bench.graph.focus.active?.stop, .expr(0), "the new one has the keyboard")
        bench.graph.setLine(bench.graph.curveRef(0)!, "y = a sin(b x)")
        XCTAssertEqual(g.curves[0].kind, .function)
        XCTAssertEqual(g.params.map(\.name), ["a", "b"], "a slider for every name")
        XCTAssertEqual(steps(), start + 2)
        bench.graph.setLine(bench.graph.curveRef(0)!, GraphModel.curveToLine(g.curves[0]))
        XCTAssertEqual(steps(), start + 2)
        bench.graph.nextColor(0)
        XCTAssertEqual(g.curves[0].color, GraphModel.curveColors[1])
        for _ in 0..<10 { bench.graph.addCurve() }
        XCTAssertEqual(g.curves.count, Serialize.graphLimits.curves)
        XCTAssertFalse(bench.graph.canAdd)
        XCTAssertEqual(Set(g.curves.map(\.color)).count, 8)
        bench.graph.removeCurve(0)
        XCTAssertEqual(g.curves.count, Serialize.graphLimits.curves - 1)
        XCTAssertEqual(g.params, [], "its sliders go with it")
        store.undo()
        XCTAssertEqual(g.params.map(\.name), ["a", "b"])
        await bench.settle()
    }

    func testNewRowScrollsIntoView() async throws {
        bench = Bench([Bench.graph("g", ["y = a x", "y = b", "r = 2", "(t, t^2)", "x = c"], Rect(x: 330, y: 80, w: 360, h: 270))], size: Viewport(w: 720, h: 480))
        await bench.select("g")
        await bench.settle(200)
        let card = try XCTUnwrap(bench.app.chrome.pieces["graph"]).frame
        XCTAssertLessThanOrEqual(card.y + card.h, 480 - 36 - 8)
        bench.graph.addCurve()
        await bench.settle(200)
        let row = try XCTUnwrap(bench.expression(5)), frame = row.convert(row.bounds, to: bench.root)
        XCTAssertGreaterThan(frame.minY, card.y + 36)
        XCTAssertLessThanOrEqual(frame.maxY, card.y + card.h)
    }

    func testParameterRange() async {
        await open(["(cos(t), sin(t))"])
        XCTAssertEqual(g.curves[0].kind, .parametric)
        XCTAssertEqual(bench.field(.tMin(0))?.stringValue, "0")
        XCTAssertEqual(bench.field(.tMax(0))?.stringValue, "2π")
        bench.window.makeFirstResponder(bench.field(.tMax(0)))
        bench.field(.tMax(0))?.currentEditor()?.selectAll(nil)
        bench.type("pi")
        bench.press("\r", code: 36)
        XCTAssertEqual(g.curves[0].tMax, .pi, accuracy: 1e-12)
        bench.graph.setBound(bench.graph.curveRef(0)!, .tMin, "nonsense")
        XCTAssertEqual(g.curves[0].tMin, 0)
        await bench.settle()
        XCTAssertEqual(bench.field(.tMin(0))?.stringValue, "0")
    }

    func testSliders() async throws {
        await open(["y = a x"])
        let start = steps()
        let slider = try XCTUnwrap(bench.slider("a"))
        XCTAssertEqual([slider.minValue, slider.maxValue, slider.doubleValue], [-5, 5, 1])
        // A drag: many changes, one step.
        for v in [1.13, 1.58, 2.04] {
            slider.doubleValue = v
            slider.sendAction(slider.action, to: slider.target)
        }
        slider.onEnd()
        XCTAssertEqual(g.params[0].value, 2, "whole steps of 0.1")
        XCTAssertEqual(steps(), start + 1)
        slider.keyDown(with: EditorsBench.key("\u{F703}", code: 124))
        XCTAssertEqual(g.params[0].value, 2.1)
        XCTAssertEqual(steps(), start + 2)
        slider.keyDown(with: EditorsBench.key("\u{F72B}", code: 119))
        XCTAssertEqual(g.params[0].value, 5, "End")
        slider.keyDown(with: EditorsBench.key("\u{F729}", code: 115))
        XCTAssertEqual(g.params[0].value, -5, "Home")
        // Typed: a value beyond the end widens the range; a new end moves the value.
        bench.graph.enter("g", "a", .value, "12")
        XCTAssertEqual([g.params[0].value, g.params[0].max], [12, 12])
        bench.graph.enter("g", "a", .max, "4")
        XCTAssertEqual([g.params[0].value, g.params[0].max], [4, 4])
        bench.graph.enter("g", "a", .min, "6")
        XCTAssertEqual([g.params[0].min, g.params[0].value, g.params[0].max], [6, 6, 16])
        bench.graph.enter("g", "a", .step, "-1")
        XCTAssertEqual(g.params[0].step, 0.1)
        bench.graph.enter("g", "a", .step, "0")
        XCTAssertEqual(g.params[0].step, 0)
        let count = steps()
        bench.graph.enter("g", "a", .value, "what")
        bench.graph.enter("g", "a", .step, "0")
        XCTAssertEqual(steps(), count)
        XCTAssertNil(bench.field(.min("a")))
        bench.graph.toggleRange("a")
        await bench.settle()
        XCTAssertEqual(bench.field(.min("a"))?.stringValue, "6")
        // Somebody else moves it.
        store.applyRemote([.put(bench.el("g").with { $0.graph!.params[0].value = 9 })])
        await bench.settle()
        XCTAssertEqual(slider.doubleValue, 9)
        XCTAssertEqual(bench.field(.value("a"))?.stringValue, "9")
    }

    func testAnimation() async {
        await open(["y = a x", "y = b"])
        let start = steps()
        bench.graph.togglePlay("a")
        XCTAssertEqual(bench.graph.playing, ["a"])
        var now = CACurrentMediaTime()
        // To the end and back: 10 units in 4 seconds.
        var most = 0.0
        for _ in 0..<40 { now += 0.05; bench.graph.tick(now); most = max(most, g.params[0].value) }
        XCTAssertEqual(most, 5)
        XCTAssertLessThan(g.params[0].value, 5)
        XCTAssertEqual(g.params[1].value, 1)
        bench.graph.togglePlay("b")
        bench.graph.togglePlay("a")
        XCTAssertEqual(bench.graph.playing, ["b"])
        bench.graph.togglePlay("b")
        XCTAssertEqual(bench.graph.playing, [])
        XCTAssertEqual(steps(), start + 1, "a whole run is one step")
        // Undo, or somebody else, stops it.
        bench.graph.togglePlay("a")
        store.applyRemote([.put(bench.el("g").with { $0.graph!.params[0].value = -3 })])
        bench.graph.tick(now + 1)
        XCTAssertEqual(bench.graph.playing, [])
        XCTAssertEqual(g.params[0].value, -3)
        bench.graph.togglePlay("a")
        await bench.select(nil)
        XCTAssertEqual(bench.graph.playing, [])
    }

    func testViewButtons() async {
        await open(["y = x"])
        let home = g.window
        bench.graph.zoom(0.8)
        XCTAssertLessThan(g.window.xMax - g.window.xMin, home.xMax - home.xMin)
        bench.graph.square()
        let el = bench.el("g"), size = GraphView.designSize(el)
        XCTAssertNotNil(el.graph!.window.yMin)
        XCTAssertGreaterThan(size.w, size.h)
        bench.graph.resetView()
        XCTAssertEqual(g.window, home)
        let count = steps()
        bench.graph.resetView()
        XCTAssertEqual(steps(), count)
    }

    func testActions() async {
        await open(["y = x"], [Bench.graph("h", ["y = 2"], Rect(x: 0, y: 500, w: 200, h: 150))])
        bench.graph.perform { $0.reorder(.front) }
        XCTAssertEqual(store.elements.last?.id, "g")
        bench.graph.perform { $0.reorder(.back) }
        XCTAssertEqual(store.elements.first?.id, "g")
        bench.graph.perform { $0.duplicateSelection() }
        XCTAssertEqual(store.elements.count, 3)
        await bench.select("g")
        bench.graph.perform { $0.lockSelection() }
        await bench.settle()
        XCTAssertNil(bench.graph.shown)
        await bench.select("h")
        bench.graph.perform { $0.deleteSelection() }
        XCTAssertNil(store.getElement("h"))
    }

    func testTabGoesRound() async {
        await open(["(cos(t), a sin(t))"])
        bench.graph.toggleRange("a")
        await bench.settle()
        var seen: [GraphFocus.Stop] = []
        bench.window.makeFirstResponder(bench.field(.title))
        let focus = bench.graph.focus
        var at = GraphFocus.Stop.title
        // (The expression itself takes the keyboard with its page: see the test below.)
        let order: [GraphFocus.Stop] = [.title, .expr(0), .tMin(0), .tMax(0), .value("a"), .slider("a"), .min("a"), .max("a"), .step("a")]
        for next in order.dropFirst() + [.title] {
            XCTAssertTrue(focus.next(after: at, backwards: false))
            seen.append(at)
            at = next
            if case .slider = next { XCTAssertIdentical(bench.window.firstResponder, bench.slider("a")) } else { XCTAssertEqual(focus.active?.stop, next) }
        }
        XCTAssertEqual(seen, order)
        XCTAssertTrue(focus.next(after: .title, backwards: true))
        XCTAssertEqual(focus.active?.stop, .step("a"))
        // A press on the board takes what was typed and gives the keyboard back.
        bench.field(.step("a"))?.currentEditor()?.selectAll(nil)
        bench.type("0.5")
        bench.graph.pressed(bench.mouse(.leftMouseDown, Point(980, 700)))
        XCTAssertEqual(g.params[0].step, 0.5)
        XCTAssertIdentical(bench.window.firstResponder, bench.canvas)
    }

    /// Presses reach what is seen: the layer for the math field lies over the card and below it.
    func testPressesReachTheControls() async throws {
        await open(["y = a x"])
        await bench.settle(200)
        func hit(_ v: NSView) -> NSView? {
            let r = v.convert(v.bounds, to: nil)
            return bench.root.hitTest(bench.root.superview?.convert(NSPoint(x: r.midX, y: r.midY), from: nil) ?? .zero)
        }
        let title = try XCTUnwrap(bench.field(.title)), row = try XCTUnwrap(bench.expression(0)), slider = try XCTUnwrap(bench.slider("a"))
        for v in [title, row, slider] as [NSView] { XCTAssertEqual(hit(v)?.isDescendant(of: v), true, "\(v) got \(String(describing: hit(v)))") }
        let card = try XCTUnwrap(bench.app.chrome.pieces["graph"]).frame
        func at(_ p: Point) -> NSView? { bench.root.hitTest(bench.root.superview?.convert(NSPoint(x: p.x, y: bench.size.h - p.y), from: nil) ?? .zero) }
        XCTAssertIdentical(at(Point(card.x + 100, card.y + card.h + 60)), bench.canvas, "below the card")
        XCTAssertIdentical(at(Point(card.x + card.w + 40, card.y + 60)), bench.canvas, "beside the card")
        XCTAssertIdentical(at(Point(660, 340)), bench.canvas, "the graph itself")
        try bench.orderIn()
        // The × of the row, then "Add expression", which goes up to where the row was.
        await bench.click(Point(card.x + card.w - 24, card.y + 38 + 2 + 28 + 10 + 17))
        XCTAssertEqual(g.curves.count, 0)
        await bench.click(Point(card.x + 60, card.y + 38 + 2 + 28 + 10 + 14))
        XCTAssertEqual(g.curves.count, 1)
        // The fold.
        await bench.click(Point(card.x + 100, card.y + 18))
        XCTAssertTrue(bench.graph.collapsed)
    }

    /// While exploring, presses on the graph are its own, and those beside it the board's.
    func testExploreTakesPresses() async throws {
        await open(["y = x"], rotation: 0.5)
        _ = bench.graph.explore("g")
        await bench.settle(60)
        let box = try XCTUnwrap(interaction.box)
        func at(_ p: Point) -> NSView? { bench.root.hitTest(bench.root.superview?.convert(NSPoint(x: p.x, y: bench.size.h - p.y), from: nil) ?? .zero) }
        XCTAssertIdentical(at(Point(660, 340)), box)
        XCTAssertIdentical(at(Point(425, 165)), bench.canvas, "outside the turned graph")
        try bench.orderIn()
        bench.window.sendEvent(bench.mouse(.leftMouseDown, Point(660, 340)))
        bench.window.sendEvent(bench.mouse(.leftMouseDragged, Point(700, 340)))
        bench.window.sendEvent(bench.mouse(.leftMouseUp, Point(700, 340)))
        XCTAssertNotEqual(g.window.xMin, -10)
        // "Done", turned with the graph.
        let done = box.subviews.first { $0.frame.minY < 0 }!, r = done.convert(NSPoint(x: done.bounds.midX, y: done.bounds.midY), to: nil)
        XCTAssertEqual(at(Point(r.x, bench.size.h - r.y))?.isDescendant(of: done), true)
    }

    func testCollapse() async {
        await open(["y = x"])
        bench.graph.toggleCollapsed()
        await bench.settle(200)
        XCTAssertNil(bench.field(.title))
        XCTAssertLessThan(bench.app.chrome.pieces["graph"]!.frame.w, 160)
        XCTAssertLessThan(bench.app.chrome.pieces["graph"]!.frame.h, 50)
        XCTAssertEqual(bench.graph.leading, 12 + bench.app.chrome.pieces["graph"]!.frame.w, accuracy: 24)
        bench.graph.toggleCollapsed()
        await bench.settle(200)
        XCTAssertNotNil(bench.field(.title))
    }

    func testViewOnlyBoard() async {
        await open(["y = x"])
        store.setAccess(.view)
        await bench.settle()
        XCTAssertNil(bench.graph.shown)
        XCTAssertFalse(GraphBus.requestGraphInteract("g", in: bench.app))
    }

    // MARK: The math field of a row

    private func loadField() async {
        bench.app.equationField.load()
        await bench.wait(20, "for the page") { bench.app.equationField.loaded }
    }

    func testMathFieldInARow() async throws {
        await open(["y = x^2", "y = 3"])
        await loadField()
        let field = bench.app.equationField
        let start = steps()
        let first = try XCTUnwrap(bench.expression(0)), second = try XCTUnwrap(bench.expression(1))
        XCTAssertEqual(first.tex, "y=x^{2}")
        first.takeKeys()
        XCTAssertTrue(field.hasFocus)
        // Typed at once: held until the page has the keyboard.
        for c in "+4x" { bench.press(String(c)) }
        await bench.wait(5, "typed") { GraphModel.plainMath(field.final).hasSuffix("+4x") }
        XCTAssertEqual(steps(), start, "not before it is entered")
        XCTAssertIdentical(field.view.superview, bench.all(GraphFieldStage.self).first)
        // On to the next row, which takes the field over.
        second.takeKeys()
        XCTAssertEqual(GraphModel.curveToLine(g.curves[0]), "y = x^2+4x")
        XCTAssertEqual(steps(), start + 1)
        XCTAssertTrue(field.hasFocus)
        XCTAssertEqual(bench.graph.focus.active?.stop, .expr(1))
        await bench.settle(60)
        XCTAssertEqual(first.tex, "y=x^2+4x", "as it was typed")
        // Coming and going changes nothing.
        bench.press("\t", code: 48)
        await bench.wait(5, "tab") { bench.graph.focus.active?.stop == .title }
        await bench.settle(60)
        XCTAssertEqual(steps(), start + 1)
        XCTAssertFalse(field.isOpen)
        // Escape takes it back.
        second.takeKeys()
        bench.press("7")
        await bench.wait(5, "7") { field.final.contains("7") }
        bench.press("\u{1b}", code: 53)
        await bench.wait(5, "escape") { !field.isOpen }
        XCTAssertEqual(GraphModel.curveToLine(g.curves[1]), "y = 3")
        XCTAssertEqual(second.tex, "y=3")
        XCTAssertEqual(steps(), start + 1)
        XCTAssertIdentical(bench.window.firstResponder, bench.canvas)
        // Return enters it and stays; a name makes a slider, somebody else's change shows afterwards.
        second.takeKeys()
        for c in "k" { bench.press(String(c)) }
        await bench.wait(5, "k") { field.final.contains("k") }
        bench.press("\r", code: 36)
        await bench.wait(5, "return") { g.params.map(\.name) == ["k"] }
        XCTAssertTrue(field.hasFocus)
        store.applyRemote([.put(bench.el("g").with { $0.graph!.curves[1] = Bench.curve("y = 5", 1) })])
        await bench.settle()
        XCTAssertTrue(field.hasFocus)
        bench.graph.focus.leave()
        await bench.wait(5, "leave") { !field.isOpen }
        XCTAssertEqual(GraphModel.curveToLine(g.curves[1]), "y = 5")
        await bench.settle()
        XCTAssertEqual(second.tex, "y=5")
    }

    func testTypedIsTakenWhenTheBoardIsLeft() async throws {
        await open(["y = x^2"])
        await loadField()
        let field = bench.app.equationField
        try XCTUnwrap(bench.expression(0)).takeKeys()
        bench.press("5")
        await bench.wait(5, "5") { field.final.contains("5") }
        bench.editors.dispose()
        XCTAssertTrue(GraphModel.curveToLine(g.curves[0]).contains("5"))
        await bench.settle()
        XCTAssertFalse(bench.app.hasEquationField, "no page is made again")
    }

    func testNothingStaysWhenTheBoardIsLeft() async throws {
        await open(["y = x^2"])
        await loadField()
        try XCTUnwrap(bench.expression(0)).takeKeys()
        await bench.settle(100)
        _ = bench.graph.explore("g")
        await bench.settle()
        weak let app = bench.app
        weak let text = bench.editors.text
        weak let graph = bench.graph
        weak let web = bench.app.equationField.view.web
        weak let field = bench.app.equationField
        bench.close()
        bench = nil
        for _ in 0..<200 where app != nil || text != nil || graph != nil || web != nil || field != nil { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNil(text, "text editor")
        XCTAssertNil(graph, "graph editor")
        XCTAssertNil(field, "equation field")
        XCTAssertNil(web, "its page")
        XCTAssertNil(app, "board")
    }

    func testRowRemovedWhileTyping() async throws {
        await open(["y = x^2", "y = 3"])
        await loadField()
        let field = bench.app.equationField
        try XCTUnwrap(bench.expression(1)).takeKeys()
        bench.press("5")
        await bench.wait(5, "5") { field.final.contains("5") }
        store.applyRemote([.put(bench.el("g").with { $0.graph!.curves.remove(at: 1) })])
        await bench.settle(80)
        XCTAssertFalse(field.isOpen)
        XCTAssertEqual(g.curves.map(GraphModel.curveToLine), ["y = x^2"])
        XCTAssertNil(bench.expression(1))
    }

    func testPlainFieldUntilThePageIsThere() async throws {
        await open(["y = x^2"])
        let first = try XCTUnwrap(bench.expression(0))
        XCTAssertFalse(bench.app.equationField.loaded, "nothing was waited for")
        first.takeKeys()
        XCTAssertTrue(bench.window.firstResponder is NSTextView)
        bench.type(" + 1")
        bench.press("\r", code: 36)
        XCTAssertEqual(GraphModel.curveToLine(g.curves[0]), "y = x^2 + 1")
        await loadField()
        bench.graph.focus.leave()
        await bench.settle()
        XCTAssertEqual(first.subviews.count, 0)
        first.takeKeys()
        XCTAssertTrue(bench.app.equationField.hasFocus)
    }

    // MARK: Exploring

    func testExplore() async throws {
        await open(["y = x"])
        XCTAssertTrue(GraphBus.requestGraphInteract("g", in: bench.app))
        await bench.settle()
        let box = try XCTUnwrap(interaction.box)
        XCTAssertTrue(bench.graph.exploring)
        XCTAssertIdentical(bench.window.firstResponder, box)
        XCTAssertEqual(box.frame, NSRect(x: 420, y: 160, width: 480, height: 360))
        let start = steps(), home = g.window
        // Dragging pans by what the pointer moved.
        box.mouseDown(with: bench.mouse(.leftMouseDown, Point(600, 300)))
        box.mouseDragged(with: bench.mouse(.leftMouseDragged, Point(602, 300)))
        XCTAssertEqual(g.window, home, "not a drag yet")
        box.mouseDragged(with: bench.mouse(.leftMouseDragged, Point(660, 340)))
        box.mouseDragged(with: bench.mouse(.leftMouseDragged, Point(680, 330)))
        box.mouseUp(with: bench.mouse(.leftMouseUp, Point(680, 330)))
        XCTAssertLessThan(g.window.xMin, home.xMin)
        XCTAssertEqual(g.window.xMax - g.window.xMin, home.xMax - home.xMin, accuracy: 1e-9)
        XCTAssertEqual(steps(), start + 1)
        // Keys.
        let x = g.window.xMin
        bench.press("\u{F703}", code: 124)
        XCTAssertGreaterThan(g.window.xMin, x)
        bench.press("+", code: 24, .shift)
        XCTAssertEqual(g.window.xMax - g.window.xMin, (home.xMax - home.xMin) * 0.8, accuracy: 1e-9)
        XCTAssertEqual(steps(), start + 3)
        // A scroll is one step, after it has rested.
        for _ in 0..<5 { interaction.wheel(0, -30, ctrl: false, Point(660, 340)) }
        XCTAssertLessThan(g.window.xMax - g.window.xMin, (home.xMax - home.xMin) * 0.8)
        await bench.settle(350)
        XCTAssertEqual(steps(), start + 4)
        interaction.pinch(0.2, ended: false, Point(660, 340))
        interaction.pinch(0.1, ended: true, Point(660, 340))
        XCTAssertEqual(steps(), start + 5)
        // Escape: only the exploring ends.
        bench.press("\u{1b}", code: 53)
        XCTAssertNil(interaction.id)
        XCTAssertEqual(store.selection, ["g"])
        XCTAssertIdentical(bench.window.firstResponder, bench.canvas)
        await bench.settle()
        XCTAssertFalse(bench.graph.exploring)
    }

    func testZoomKeepsThePointUnderThePointer() async throws {
        await open(["y = x"], rotation: 0.4, camera: Camera(x: 40, y: -20, z: 1.3))
        _ = bench.graph.explore("g")
        let p = Point(700, 420)
        func at() -> [Double] {
            let el = bench.el("g"), local = interaction.local(el, p), s = el.w * store.camera.z / GraphView.designSize(el).w
            let layout = GraphView.layout2D(GraphView.designSize(el), false, GraphScene.graphScene(el).win), w = layout.win, area = layout.plot
            return [
                w.xMin + (local.x / s - area.x) / area.w * (w.xMax - w.xMin),
                w.yMax - (local.y / s - area.y) / area.h * (w.yMax - w.yMin),
            ]
        }
        let before = at()
        interaction.wheel(0, -300, ctrl: false, p)
        for (a, b) in zip(before, at()) { XCTAssertEqual(a, b, accuracy: 0.5) }
    }

    func testValueUnderThePointer() async throws {
        await open(["y = x"])
        _ = bench.graph.explore("g")
        let box = try XCTUnwrap(interaction.box)
        let size = GraphView.designSize(bench.el("g"))
        XCTAssertGreaterThan(size.w, 0)
        interaction.hover(Point(660, 340))
        let text = try XCTUnwrap(box.hoverText)
        XCTAssertTrue(text.hasPrefix("("), text)
        interaction.hover(Point(500, 200))
        XCTAssertNil(box.hoverText, "nothing near")
        interaction.hover(Point(660, 340))
        // A press without a move keeps showing it; the board moving hides it.
        interaction.down(Point(660, 340))
        XCTAssertNil(box.hoverText)
        interaction.up(Point(660, 340))
        XCTAssertNotNil(box.hoverText)
        store.setCamera(Camera(x: 5, y: 0, z: 1))
        await bench.settle()
        XCTAssertNil(box.hoverText)
        XCTAssertEqual(box.frame.minX, 415)
    }

    func testTurnsASurface() async throws {
        await open(["z = x^2 - y^2"])
        XCTAssertEqual(bench.graph.shown?.threeD, true)
        _ = bench.graph.explore("g")
        let (yaw, pitch) = (g.yaw, g.pitch), start = steps()
        interaction.down(Point(660, 340))
        interaction.drag(Point(700, 360))
        interaction.up(Point(700, 360))
        XCTAssertNotEqual(g.yaw, yaw)
        XCTAssertNotEqual(g.pitch, pitch)
        XCTAssertEqual(steps(), start + 1)
        let turned = g.yaw
        bench.press("\u{F702}", code: 123)
        XCTAssertNotEqual(g.yaw, turned)
        bench.graph.resetView()
        XCTAssertEqual([g.yaw, g.pitch], [yaw, pitch])
    }

    func testLeavingExplore() async throws {
        await open(["y = x"], [Bench.graph("h", ["y = 2"], Rect(x: 40, y: 560, w: 200, h: 150))])
        // A press in the panel keeps it, one beside the graph does not.
        _ = bench.graph.explore("g")
        await bench.settle()
        let piece = try XCTUnwrap(bench.app.chrome.pieces["graph"]).frame
        interaction.pressed(bench.mouse(.leftMouseDown, Point(piece.x + 20, piece.y + 20)))
        XCTAssertEqual(interaction.id, "g")
        interaction.pressed(bench.mouse(.leftMouseDown, Point(600, 300)))
        XCTAssertEqual(interaction.id, "g")
        interaction.pressed(bench.mouse(.leftMouseDown, Point(980, 740)))
        XCTAssertNil(interaction.id)
        for change in [{ self.store.setSelection(["h"]) }, { self.store.setTool(.pen) }, { self.store.removeElements(["g"]) }] {
            store.setTool(.select)
            await bench.select("g")
            XCTAssertTrue(bench.graph.explore("g"))
            change()
            await bench.settle()
            XCTAssertNil(interaction.id)
            XCTAssertNil(interaction.box)
        }
    }

    /// Through the app's event loop, with the shortcuts of the board listening too.
    func testKeysWithTheBoardsShortcuts() async throws {
        await open(["y = x"])
        /// `on`: the monitors should leave it alone, and the window gets it (an app in the background gives its windows no keys).
        func send(_ characters: String, _ code: UInt16, on: Bool = false) {
            let event = NSEvent.keyEvent(
                with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: bench.window.windowNumber, context: nil,
                characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
            NSApp.postEvent(event, atStart: true)
            if let next = NSApp.nextEvent(matching: .keyDown, until: Date(timeIntervalSinceNow: 1), inMode: .default, dequeue: true) {
                NSApp.sendEvent(next)
                if on { bench.window.sendEvent(next) }
            }
        }
        // The monitors are asked in any order: more than one try.
        for _ in 0..<12 {
            let shortcuts = ShortcutHandler(app: bench.app)
            bench.window.makeFirstResponder(bench.canvas)
            send("\r", 36)
            XCTAssertEqual(interaction.id, "g")
            let x = g.window.xMin
            send("\u{F703}", 124, on: true)
            XCTAssertGreaterThan(g.window.xMin, x, "the graph's arrow")
            XCTAssertEqual(bench.el("g").x, 420, "not the board's")
            send("\u{1b}", 53)
            XCTAssertNil(interaction.id)
            XCTAssertEqual(store.selection, ["g"])
            XCTAssertIdentical(bench.window.firstResponder, bench.canvas)
            // Letters typed into the panel are not tools.
            bench.window.makeFirstResponder(bench.field(.title))
            send("p", 35, on: true)
            XCTAssertEqual(store.tool, .select)
            XCTAssertEqual(bench.field(.title)?.currentEditor()?.string.hasSuffix("p"), true)
            bench.graph.focus.leave()
            shortcuts.dispose()
        }
        await loadField()
        let shortcuts = ShortcutHandler(app: bench.app)
        defer { shortcuts.dispose() }
        bench.expression(0)?.takeKeys()
        send("p", 35, on: true)
        await bench.wait(5, "p") { bench.app.equationField.final.contains("p") }
        XCTAssertEqual(store.tool, .select)
        store.setSelection([])
        await bench.settle()
        store.setTool(.pen)
        send("\u{1b}", 53)
        XCTAssertEqual(store.tool, .select, "the board has the keys again")
    }

    func testReturnExplores() async {
        await open(["y = x"])
        bench.window.makeFirstResponder(bench.canvas)
        XCTAssertTrue(bench.graph.key(EditorsBench.key("\r", code: 36)))
        XCTAssertEqual(interaction.id, "g")
        XCTAssertFalse(bench.graph.key(EditorsBench.key("\r", code: 36)), "not from inside")
        interaction.leave()
        bench.window.makeFirstResponder(bench.field(.title))
        XCTAssertFalse(bench.graph.key(EditorsBench.key("\r", code: 36)))
    }

    func testMiddleButtonPansTheBoard() async {
        await open(["y = x"])
        _ = bench.graph.explore("g")
        interaction.panBoard(from: Point(600, 300))
        interaction.panBoard(to: Point(620, 310))
        interaction.endBoardPan()
        XCTAssertEqual(store.camera, Camera(x: -20, y: -10, z: 1))
        interaction.panBoard(to: Point(700, 310))
        XCTAssertEqual(store.camera.x, -20)
        XCTAssertEqual(interaction.id, "g")
    }
}

/// Pictures of the panel and of exploring, with RENDER_DIR.
@MainActor final class EditorsGraphLookTests: XCTestCase {
    private typealias Bench = EditorsGraphBench

    func testPictures() async throws {
        guard ProcessInfo.processInfo.environment["RENDER_DIR"] != nil else { throw XCTSkip("RENDER_DIR is not set") }
        for theme in [ThemeName.light, .dark] {
            let name = theme == .dark ? "dark" : "light"
            let bench = Bench([
                Bench.graph("empty", []),
                Bench.graph("full", ["y = a sin(b x)", "(3cos(t), 2sin(t))", "y = foo(", "x^2/4 + y^2 = 9"], title: "Waves"),
                Bench.graph("solid", ["z = sin(x) cos(y)"]),
                Bench.graph("turned", ["y = x^3 - 3x"], rotation: 0.3),
            ], theme: theme)
            func only(_ id: String) async {
                for el in bench.store.elements { bench.store.updateElements([el.with { $0.x = el.id == id ? 420 : 5000 }]) }
                await bench.select(id)
                await bench.settle(250)
            }
            bench.app.equationField.load()
            await bench.wait(20, "for the page") { bench.app.equationField.loaded }
            await only("empty")
            await bench.picture("graph-empty-\(name)")
            await only("full")
            bench.graph.toggleRange("a")
            bench.graph.togglePlay("b")
            await bench.settle(150)
            await bench.picture("graph-full-\(name)")
            bench.graph.togglePlay("b")
            bench.expression(0)?.takeKeys()
            await bench.settle(250)
            bench.press("+")
            bench.press("\\", code: 42)
            bench.press("a")
            await bench.settle(500)
            await bench.picture("graph-typing-\(name)")
            bench.window.makeFirstResponder(bench.canvas)
            await only("solid")
            _ = bench.graph.explore("solid")
            await bench.settle(150)
            bench.graph.interaction.hover(Point(660, 330))
            await bench.picture("graph-solid-\(name)")
            await only("turned")
            _ = bench.graph.explore("turned")
            await bench.settle(150)
            bench.graph.interaction.hover(Point(652, 345))
            await bench.picture("graph-turned-\(name)")
            bench.graph.interaction.leave()
            bench.graph.toggleCollapsed()
            await bench.settle(300)
            await bench.picture("graph-closed-\(name)")
            bench.close()

            // The smallest window, a long list, and a row at its end.
            let small = Bench([Bench.graph("g", ["y = a x", "y = b", "r = 2", "(t, t^2)", "x = c"], Rect(x: 330, y: 80, w: 360, h: 270))], theme: theme, size: Viewport(w: 720, h: 480))
            small.app.equationField.load()
            await small.wait(20, "for the page") { small.app.equationField.loaded }
            await small.select("g")
            await small.settle(250)
            await small.picture("graph-small-\(name)")
            small.graph.focus.take(.expr(4))
            await small.settle(400)
            small.press("+")
            small.press("1")
            await small.settle(250)
            await small.picture("graph-small-end-\(name)")
            small.close()
        }
    }
}
