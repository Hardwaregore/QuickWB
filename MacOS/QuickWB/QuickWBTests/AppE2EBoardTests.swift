import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// What a person does on a board with the panels, menus and dialogs around it, in the real app (Tools/e2e.sh
/// AppE2EBoardTests). Copies and cuts only to a clipboard of its own (`ioInstead`): the other one is the user's.
@MainActor final class AppE2EBoardTests: XCTestCase {
    private var run: AppDriver.Run!

    override func setUp() async throws {
        continueAfterFailure = true
        run = try AppDriver.run()
        try await AppDriver.fresh()
    }

    override func tearDown() async throws { if run != nil { try await AppDriver.fresh() } }

    private func only(_ d: AppDriver, _ line: UInt = #line) throws -> WBElement { try XCTUnwrap(d.store.elements.items.last, line: line) }

    // MARK: graphs

    /// Formulas typed into the panel, a slider under the mouse, the plot in 3D, moved and turned; every change is an undo step.
    func testGraph() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("g")
        try await d.until("the graph") { d.store.elements.count == 1 }
        await d.settle(300)
        let el = try only(d), id = el.id
        func g() -> GraphContent { d.store.getElement(id)!.graph! }
        XCTAssertEqual(d.store.selection, [id])
        XCTAssertEqual(g().curves.count, 0)
        // Explore with Return, move with the arrows, zoom, leave.
        await d.key("Return")
        try await d.until("exploring") { d.app.graphEditor?.exploring == true }
        let w = g().window
        await d.key("Right")
        XCTAssertNotEqual(g().window.xMin, w.xMin)
        await d.key("+")
        await d.key("-")
        await d.key("Escape")
        await d.settle(100)
        XCTAssertEqual(d.app.graphEditor?.exploring, false)
        XCTAssertEqual(d.store.selection, [id])
        for _ in 0..<3 { await d.key("cmd+z") }
        XCTAssertEqual(g().window, w)
        // A line with a slider.
        func typing() async throws { try await d.until("the formula's field") { d.app.equationField.hasFocus } }
        try await d.press("Add expression")
        try await typing()
        await d.settle(400)
        await d.type("y=a*x^2")
        await d.key("Return")
        try await d.until("the formula") { g().curves.first?.kind == .function && g().params.first?.name == "a" }
        await d.settle(300)
        let slider = try XCTUnwrap(d.controls().first { $0.role == "AXSlider" }, d.dump())
        var seen: Set<Double> = []
        let stop = d.store.subscribe { _ in if let v = g().params.first?.value { seen.insert(v) } }
        await d.drag(Point(slider.frame.minX + 0.6 * slider.frame.width, slider.center.y), Point(slider.frame.minX + 0.2 * slider.frame.width, slider.center.y))
        stop()
        XCTAssertGreaterThan(seen.count, 3, "it follows the mouse: \(seen)")
        XCTAssertLessThan(g().params[0].value, -2)
        let value = g().params[0].value
        try await d.press("Undo", role: "AXButton")
        XCTAssertEqual(g().params[0].value, 1)
        try await d.press("Redo", role: "AXButton")
        XCTAssertEqual(g().params[0].value, value)
        // The same line as a surface.
        await d.settle(200)
        if d.store.selection != [id] { d.store.setSelection([id]) }
        await d.settle(300)
        let line = try XCTUnwrap(d.controls().first { $0.label.hasPrefix("Expression 1") && $0.frame.width > 40 }, d.dump())
        await d.click(line.center)
        try await typing()
        await d.settle(400)
        await d.key("cmd+a")
        await d.type("z=a*x*y")
        await d.key("Return")
        try await d.until("the surface") { g().curves.first?.kind == .surface }
        XCTAssertTrue(GraphScene.graphScene(g()).is3D)
        await d.settle(200)
        // Turned with the mouse after a double click.
        let e = d.store.getElement(id)!, c = CameraMath.worldToScreen(d.store.camera, Point(e.x + e.w / 2, e.y + e.h / 2)), was = g()
        await d.settle(500)
        await d.click(c, count: 2)
        try await d.until("exploring") { d.app.graphEditor?.exploring == true }
        await d.drag(c, Point(c.x + 60, c.y + 30))
        XCTAssertNotEqual(g().yaw, was.yaw)
        XCTAssertNotEqual(g().pitch, was.pitch)
        XCTAssertEqual([d.store.getElement(id)!.x, d.store.getElement(id)!.y], [e.x, e.y], "the graph itself stays")
        await d.key("cmd+z")
        XCTAssertEqual(g().yaw, was.yaw)
        await d.key("Escape")
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.count, 1)
    }

    /// The rest of the graph's panel: title, colour, 1:1, reset, the range and the play button of a slider, remove, fold.
    func testGraphPanel() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("g")
        await d.settle(300)
        let id = try only(d).id
        func g() -> GraphContent { d.store.getElement(id)!.graph! }
        let home = g().window
        func field(_ label: String) async throws {
            let c = try XCTUnwrap(d.controls().first { $0.label == label && $0.role == "AXTextField" }, "\(label) in \(d.dump())")
            await d.click(c.center)
            await d.settle(80)
            await d.key("cmd+a")
        }
        try await field("Graph title")
        await d.type("Two lines")
        await d.key("Return")
        XCTAssertEqual(g().title, "Two lines")
        for (n, line) in ["y=b*x", "y=2"].enumerated() {
            try await d.press("Add expression")
            try await d.until("the formula's field") { d.app.equationField.hasFocus }
            await d.settle(400)
            await d.type(line)
            await d.key("Return")
            try await d.until("formula \(n)") { g().curves.count == n + 1 && g().curves[n].kind == .function }
            await d.settle(200)
        }
        XCTAssertNotEqual(g().curves[0].color, g().curves[1].color)
        // A press gives the next colour.
        let colour = g().curves[0].color
        let swatch = try XCTUnwrap(d.controls().first { $0.label.hasPrefix("Colour of expression 1") }, d.dump())
        await d.click(swatch.center)
        XCTAssertNotEqual(g().curves[0].color, colour)
        // The range, typed in; the value stays inside it.
        try await d.press("Range of b")
        await d.settle(150)
        try await field("Maximum of b")
        await d.type("3")
        await d.key("Return")
        try await field("Minimum of b")
        await d.type("2")
        await d.key("Return")
        XCTAssertEqual([g().params[0].min, g().params[0].max, g().params[0].value], [2, 3, 2])
        try await field("Value of b")
        await d.type("2.5")
        await d.key("Return")
        XCTAssertEqual(g().params[0].value, 2.5)
        // Played: it moves on its own until the next press, and is one step to undo.
        var seen: Set<Double> = []
        let stop = d.store.subscribe { _ in if let v = g().params.first?.value { seen.insert(v) } }
        try await d.press("Animate b")
        // (While the screen is locked no display asks for pictures.)
        let model = try XCTUnwrap(d.app.graphEditor)
        for i in 1...40 { model.tick(CACurrentMediaTime() + 0.05 * Double(i)) }
        XCTAssertGreaterThan(seen.count, 3, "it plays")
        try await d.press("Animate b")
        stop()
        let rest = g().params[0].value
        await d.settle(300)
        XCTAssertEqual(g().params[0].value, rest, "stopped")
        XCTAssertTrue(seen.allSatisfy { (2...3).contains($0) }, "\(seen)")
        try await d.press("Undo", role: "AXButton")
        XCTAssertEqual(g().params[0].value, 2.5)
        // The view: closer, both axes at one scale after the graph got flatter, and back.
        try await d.press("Zoom graph in")
        XCTAssertLessThan(g().window.xMax - g().window.xMin, home.xMax - home.xMin)
        let el = d.store.getElement(id)!
        let low = CameraMath.worldToScreen(d.store.camera, Point(el.x + el.w / 2, el.y + el.h))
        await d.drag(low, Point(low.x, low.y - 150))
        try await d.press("Equal axis scales")
        let v = g().window, now = d.store.getElement(id)!
        let layout = GraphView.layout2D(GraphView.designSize(now), true, GraphScene.graphScene(now).win)
        XCTAssertEqual((v.xMax - v.xMin) / layout.plot.w, (v.yMax - v.yMin) / layout.plot.h, accuracy: 1e-6)
        try await d.press("Reset view")
        XCTAssertEqual(g().window, home)
        // Folded and open again; an expression removed; the graph deleted.
        try await d.press("Graph", role: "AXButton")
        await d.settle(300)
        XCTAssertNil(d.find("Graph title"))
        try await d.press("Edit graph", role: "AXButton")
        await d.settle(300)
        try await d.press("Remove expression 1")
        XCTAssertEqual(g().curves.map(\.expr), ["2"])
        XCTAssertEqual(g().params.count, 0, "a slider of no expression")
        await d.settle(200)
        try await d.press("Delete", role: "AXButton")
        XCTAssertEqual(d.store.elements.count, 0)
    }

    // MARK: the live preview of formulas, the crop

    /// LaTeX typed into a text: a card with the typeset text below it, and the message of a mistake.
    func testMathPreview() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func card() -> NSView? {
            func find(_ v: NSView) -> NSView? { v.accessibilityLabel() == "Math preview" ? v : v.subviews.lazy.compactMap(find).first }
            return find(d.window.contentView!).flatMap { $0.isHidden ? nil : $0 }
        }
        await d.key("t")
        await d.click(Point(500, 300))
        await d.type("area ")
        XCTAssertNil(card())
        await d.type("$\\frac{a}{2}$")
        try await d.until("the card") { card() != nil }
        let small = try XCTUnwrap(card()).frame, input = try editor(d), box = input.convert(input.bounds, to: card()!.superview)
        XCTAssertFalse(small.intersects(box), "beside the text \(small) \(box)")
        XCTAssertLessThan(abs(small.minX - box.minX), 40)
        await d.type(" and $\\frac{a}{2} + \\sqrt{x}$")
        try await d.until("it grows") { (card()?.frame.width ?? 0) > small.width + 20 }
        await d.type(" $\\nosuch$")
        try await d.until("the mistake") { d.controls().contains { $0.label.contains("nosuch") || $0.value.contains("nosuch") } || says(card()!, "nosuch") }
        await d.key("Escape")
        XCTAssertNil(card())
        XCTAssertEqual(try only(d).text, "area $\\frac{a}{2}$ and $\\frac{a}{2} + \\sqrt{x}$ $\\nosuch$")
        // A press on the card goes to the board below: it ends the typing.
        await d.key("Return")
        XCTAssertNotNil(d.store.editingId)
        try await d.until("the card again") { card() != nil }
        let c = card()!, middle = c.convert(NSPoint(x: c.bounds.midX, y: c.bounds.midY), to: nil)
        await d.click(Point(middle.x, d.window.contentView!.bounds.height - middle.y))
        XCTAssertNil(d.store.editingId)
        // Text without a formula has none.
        await d.key("t")
        await d.click(Point(500, 600))
        await d.type("costs 5$")
        await d.settle(150)
        XCTAssertNil(card())
    }

    private func says(_ view: NSObject, _ text: String, _ depth: Int = 0) -> Bool {
        func get(_ name: String, _ getter: String) -> Any? { view.responds(to: Selector(getter)) ? view.value(forKey: name) : nil }
        for (n, g) in [("accessibilityLabel", "accessibilityLabel"), ("accessibilityValue", "accessibilityValue")] where (get(n, g) as? String)?.contains(text) == true { return true }
        guard depth < 12, let kids = get("accessibilityChildren", "accessibilityChildren") as? [NSObject] else { return false }
        return kids.contains { says($0, text, depth + 1) }
    }

    /// Export's frame: drawn anew, moved, pulled at a corner; Escape leaves, and the board is as it was.
    func testCrop() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(500, 300), Point(800, 500))
        let was = d.store.elements.items.map(\.data)
        await d.key("cmd+e")
        try await d.until("export") { d.store.mode == .export }
        await d.settle(500)
        let auto = try XCTUnwrap(d.store.crop), z = d.store.camera.z
        func screen(_ r: Rect, _ fx: Double, _ fy: Double) -> Point { CameraMath.worldToScreen(d.store.camera, Point(r.x + fx * r.w, r.y + fy * r.h)) }
        let el = try only(d)
        XCTAssertTrue(auto.x <= el.x && auto.y <= el.y && auto.x + auto.w >= el.x + el.w && auto.y + auto.h >= el.y + el.h, "around everything")
        await d.drag(screen(auto, 0.5, 0.5), Point(screen(auto, 0.5, 0.5).x + 40, screen(auto, 0.5, 0.5).y + 25))
        var crop = try XCTUnwrap(d.store.crop)
        XCTAssertEqual([crop.x - auto.x, crop.y - auto.y, crop.w, crop.h].map { ($0 * 1000).rounded() }, [40 / z, 25 / z, auto.w, auto.h].map { ($0 * 1000).rounded() })
        let corner = screen(crop, 1, 1), before = crop
        await d.drag(corner, Point(corner.x - 60, corner.y - 30))
        crop = try XCTUnwrap(d.store.crop)
        XCTAssertEqual([crop.x, crop.y, crop.w, crop.h].map { ($0 * 1000).rounded() }, [before.x, before.y, before.w - 60 / z, before.h - 30 / z].map { ($0 * 1000).rounded() })
        // Beside it: a new one, but not by a press alone.
        let free = Point(screen(crop, 1, 1).x + 60, screen(crop, 1, 1).y + 20)
        await d.click(free)
        XCTAssertEqual(d.store.crop, crop)
        await d.drag(free, Point(free.x + 90, free.y + 50))
        XCTAssertEqual(d.store.crop.map { [($0.w * z).rounded(), ($0.h * z).rounded()] }, [90, 50])
        // No tool, no undo here.
        await d.key("p")
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.items.map(\.data), was)
        try await d.press("Auto crop")
        XCTAssertEqual(d.store.crop.map { [$0.w, $0.h] }, [auto.w, auto.h])
        await d.key("Escape")
        XCTAssertEqual(d.store.mode, .board)
        XCTAssertNil(d.store.crop)
        XCTAssertEqual(d.store.elements.items.map(\.data), was)
        XCTAssertEqual(d.store.tool, .select)
    }

    // MARK: shortcuts

    func testRebinding() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("?")
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(300)
        try await d.press("Change shortcut for Pen, now P")
        await d.key("b")
        await d.settle(100)
        XCTAssertEqual(Keymap.keysFor(.toolPen), "B")
        try await d.press("Change shortcut for Eraser, now E")
        await d.key("r")
        await d.settle(200)
        try await d.press("Reassign")
        XCTAssertEqual(Keymap.keysFor(.toolEraser), "R")
        XCTAssertEqual(Keymap.keysFor(.toolRect), "")
        try await d.press("Hold Eraser")
        XCTAssertTrue(Keymap.isHold(.toolEraser))
        await d.key("Escape")
        try await d.until("closed") { !d.model.hasModal }
        await d.settle(150)
        await d.key("p")
        XCTAssertEqual(d.store.tool, .select)
        await d.key("b")
        XCTAssertEqual(d.store.tool, .pen)
        await d.key("r", up: false)
        XCTAssertEqual(d.store.tool, .eraser)
        await d.key("r")
        XCTAssertEqual(d.store.tool, .pen)
        // Let go in the middle of its stroke: that is finished first.
        await d.drag(Point(500, 300), Point(700, 300))
        XCTAssertEqual(d.store.elements.count, 1)
        await d.key("r", up: false)
        let mouse = { (t: NSEvent.EventType, y: Double) in NSEvent.mouseEvent(with: t, location: NSPoint(x: 600, y: 900 - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: d.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)! }
        d.canvas.mouseDown(with: mouse(.leftMouseDown, 250))
        d.canvas.mouseDragged(with: mouse(.leftMouseDragged, 270))
        await d.key("r")
        d.canvas.mouseDragged(with: mouse(.leftMouseDragged, 340))
        d.canvas.mouseUp(with: mouse(.leftMouseUp, 340))
        await d.settle()
        XCTAssertEqual(d.store.elements.count, 0, "erased")
        XCTAssertEqual(d.store.tool, .pen)
        await d.key("?")
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(300)
        try await d.press("Reset all")
        XCTAssertEqual(Keymap.keysFor(.toolPen), "P")
        await d.key("Escape")
    }

    // MARK: typing

    private func editor(_ d: AppDriver, _ line: UInt = #line) throws -> EditorTextView { try XCTUnwrap(d.window.firstResponder as? EditorTextView, "\(String(describing: d.window.firstResponder))", line: line) }

    /// The second press of a double click goes to the view that had the first: the text that one opened stays open.
    func testClicksInAText() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        // The text tool, and a third press on what a double click began.
        for (key, x) in [("t", 400.0), ("v", 1000)] {
            await d.key(key)
            await d.click(Point(x, 300), count: key == "v" ? 3 : 2)
            XCTAssertNotNil(d.store.editingId, key)
            await d.type("one two")
            XCTAssertEqual(d.store.elements.last?.text, "one two", key)
            await d.key("cmd+Return")
            XCTAssertNil(d.store.editingId, "Command and Return ends it")
            await d.key("Escape")
        }
        XCTAssertEqual(d.store.elements.items.map(\.type), [.text, .text])
        // One press more than the double click that opens a text takes all of it, two take a word, one puts the caret.
        await d.settle(600)
        let at = Point(415, 300)
        await d.click(at, count: 3)
        let input = try editor(d)
        XCTAssertEqual(input.selectedRange(), NSRange(location: 0, length: 7))
        await d.settle(600)
        await d.click(at, count: 2)
        XCTAssertEqual(input.selectedRange(), NSRange(location: 0, length: 3))
        await d.settle(600)
        await d.click(Point(401, 300))
        XCTAssertEqual(input.selectedRange(), NSRange(location: 0, length: 0))
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.count, 2)
        // An empty text of any alignment lies under the pointer, on both sides of the caret.
        for (n, label) in ["Align right", "Align center", "Align left"].enumerated() {
            await d.key("t")
            try await d.press(label, role: "AXButton")
            let p = Point(500 + 200 * Double(n), 600)
            await d.click(p, count: 2)
            XCTAssertNotNil(d.store.editingId, label)
            await d.settle(600)
            await d.click(Point(p.x + (n == 0 ? -4 : n == 1 ? -2 : 4), p.y))
            XCTAssertNotNil(d.store.editingId, label)
            await d.type("abc def")
            let box = try XCTUnwrap(d.store.elements.last)
            await d.click(Point(box.x + box.w * 0.97, p.y))
            XCTAssertEqual(try editor(d).selectedRange().location, 7, label)
            await d.click(Point(box.x + 1, p.y))
            XCTAssertEqual(try editor(d).selectedRange().location, 0, label)
            await d.key("Escape")
        }
        XCTAssertEqual(d.store.elements.count, 5)
        // Where the text begins a hair right of the pointer, because the way to the board and back is not exact.
        d.store.setCamera(Camera(x: 107.20000000000012, y: 323.60000000000014, z: 1.25))
        await d.settle(100)
        let beside = stride(from: 500.0, to: 1100, by: 1).filter { x in
            CameraMath.worldToScreen(d.store.camera, CameraMath.screenToWorld(d.store.camera, Point(x, 200))).x > x
        }
        XCTAssertGreaterThan(beside.count, 3)
        for (i, x) in beside.prefix(3).enumerated() {
            await d.key("t")
            await d.click(Point(x, 200 + 100 * Double(i)), count: 2)
            XCTAssertNotNil(d.store.editingId, "at \(x)")
            await d.type("\(i)")
            await d.key("Escape")
        }
        XCTAssertEqual(d.store.elements.items.suffix(3).map(\.text), ["0", "1", "2"])
    }

    /// The panel restyles what is typed and leaves the caret alone; all of it is one undo step.
    func testStyleWhileTyping() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("t")
        await d.click(Point(600, 300))
        await d.type("Hello world")
        for _ in 0..<5 { await d.key("Left") }
        await d.key("shift+Right")
        await d.key("shift+Right")
        let id = try XCTUnwrap(d.store.editingId), input = try editor(d)
        func same(_ what: String, _ line: UInt = #line) {
            XCTAssertEqual(d.store.editingId, id, what, line: line)
            XCTAssertTrue(d.window.firstResponder === input, what, line: line)
            XCTAssertEqual(input.selectedRange(), NSRange(location: 6, length: 2), what, line: line)
        }
        func style() -> Style { d.store.getElement(id)!.style }
        for (label, done) in [("Red", { style().stroke == "#e03131" }), ("Font size extra large", { style().fontSize == 56 }), ("Monospace", { style().fontFamily == .mono }), ("Align center", { style().textAlign == .center })] as [(String, () -> Bool)] {
            try await d.press(label, role: "AXButton")
            XCTAssertTrue(done(), label)
            same(label)
        }
        // A slider, live while the button is down.
        let slider = try XCTUnwrap(d.controls().last { $0.role == "AXSlider" })
        var seen: Set<Double> = []
        let stop = d.store.subscribe { _ in seen.insert(style().opacity) }
        await d.drag(Point(slider.frame.maxX - 10, slider.center.y), Point(slider.frame.minX + slider.frame.width * 0.3, slider.center.y))
        stop()
        XCTAssertGreaterThan(seen.count, 3, "live: \(seen)")
        XCTAssertEqual(style().opacity, 0.3, accuracy: 0.11)
        await d.settle(80)
        same("the slider")
        await d.type("big ")
        XCTAssertEqual(d.store.getElement(id)?.text, "Hello big rld")
        await d.key("Escape")
        XCTAssertNil(d.store.editingId)
        let opacity = style().opacity
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.count, 0)
        XCTAssertFalse(d.store.canUndo)
        await d.key("shift+cmd+z")
        XCTAssertEqual(style().stroke, "#e03131")
        XCTAssertEqual(style().opacity, opacity)
        // Style alone, without a letter: kept, one step.
        await d.key("Escape")
        await d.key("r")
        await d.drag(Point(500, 500), Point(750, 640))
        let rect = try only(d).id
        await d.settle(400)
        await d.click(Point(625, 570), count: 2)
        XCTAssertEqual(d.store.editingId, rect)
        try await d.press("Light blue", role: "AXButton")
        try await d.press("Dashed", role: "AXButton")
        await d.key("Escape")
        XCTAssertNil(d.store.editingId)
        XCTAssertEqual(d.store.getElement(rect)?.style.fill, "#a5d8ff")
        XCTAssertEqual(d.store.getElement(rect)?.style.dash, .dashed)
        await d.key("cmd+z")
        XCTAssertEqual(d.store.getElement(rect)?.style.fill, "transparent")
        XCTAssertEqual(d.store.getElement(rect)?.style.dash, .solid)
    }

    /// Tab goes into the panel and on, Escape and typing back into the text; a press elsewhere ends the typing.
    func testPanelKeysWhileTyping() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func start(_ p: Point, _ text: String) async {
            await d.key("t")
            await d.click(p)
            await d.type(text)
        }
        await start(Point(600, 300), "abc")
        let id = try XCTUnwrap(d.store.editingId), input = try editor(d), panel = d.app.chromeModel.style
        await d.key("Left")
        await d.key("Tab")
        XCTAssertEqual(panel.keyControl, .strokeCustom)
        await d.key("Tab")
        XCTAssertEqual(panel.keyControl, .stroke)
        await d.key("Right")
        XCTAssertNotEqual(d.store.getElement(id)?.style.stroke, "ink")
        XCTAssertEqual(d.store.editingId, id)
        await d.key("Escape")
        XCTAssertTrue(d.window.firstResponder === input)
        XCTAssertEqual(input.selectedRange().location, 2)
        await d.key("shift+Tab")
        XCTAssertEqual(panel.keyControl, .opacity)
        await d.key("Left")
        XCTAssertEqual(d.store.getElement(id)?.style.opacity, 0.95)
        await d.key("Home")
        XCTAssertEqual(d.store.getElement(id)?.style.opacity, 0)
        await d.key("End")
        XCTAssertEqual(d.store.getElement(id)?.style.opacity, 1)
        await d.key("Tab")
        XCTAssertTrue(d.window.firstResponder === input)
        // Backspace is typing too.
        await d.key("Tab")
        await d.key("Backspace")
        XCTAssertEqual(d.store.getElement(id)?.text, "ac")
        await d.key("Tab")
        await d.type("XY")
        XCTAssertEqual(d.store.getElement(id)?.text, "aXYc")
        XCTAssertTrue(d.window.firstResponder === input)
        await d.key("Tab")
        await d.key("cmd+Return")
        XCTAssertNil(d.store.editingId)
        // A press elsewhere finishes, and does nothing else on the board.
        var n = 1
        for (what, removed) in [("board", 0), ("Undo", 1), ("Select", 0)] {
            await start(Point(900, 200 + 80 * Double(n)), "more")
            await d.key("Tab")
            XCTAssertNotNil(d.store.editingId)
            if what == "board" { await d.click(Point(1100, 700)) } else { try await d.press(what, role: "AXButton") }
            XCTAssertNil(d.store.editingId, what)
            n += 1 - removed
            XCTAssertEqual(d.store.elements.count, n, what)
        }
    }

    /// Equation mode: words become their signs with slots, empty limits go, LaTeX can be typed, and an empty box vanishes.
    func testEquations() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("t")
        await d.settle(100)
        try await d.press("Equation mode", role: "AXCheckBox")
        func open(_ y: Double) async throws {
            await d.key("t")
            await d.click(Point(500, y))
            try await d.until("the field") { d.app.equationField.hasFocus }
            await d.settle(500)
        }
        func off() async {
            await d.click(Point(1100, 700))
            await d.settle(200)
        }
        for (y, typed, now, after) in [
            (200.0, "int", "$$\\int_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}$$", "$$\\int \\placeholder{}\\,d\\placeholder{}$$"),
            (350, "\\int_{0}^{1}{x^2}dx", nil, "$$\\int_0^1{x^2}dx$$"),
            (500, "x^{2}+1", nil, "$$x^2+1$$"),
        ] as [(Double, String, String?, String)] {
            try await open(y)
            await d.type(typed)
            if let now { try await d.until("\(now), not \(d.store.elements.last?.text ?? "")", 3) { d.store.elements.last?.text == now } }
            await off()
            XCTAssertNil(d.store.editingId)
            XCTAssertEqual(d.store.elements.last?.text, after)
        }
        try await open(650)
        await off()
        XCTAssertEqual(d.store.elements.count, 3)
        // All of the formula, with the keys and from the menu bar.
        for (all, typed) in [("cmd+a", "y"), ("Edit > Select All", "z")] {
            try await d.until("nothing is edited") { d.store.editingId == nil }
            await d.settle(500)
            await d.click(Point(510, 515), count: 2)
            try await d.until("the field") { d.app.equationField.hasFocus }
            await d.settle(400)
            if all.contains(">") { try await d.menuBar(all) } else { await d.key(all) }
            await d.settle(200)
            await d.type(typed)
            await off()
            XCTAssertEqual(d.store.elements.last?.text, "$$\(typed)$$", all)
        }
        // In text, LaTeX is typeset on the board and its source is what is edited.
        await d.key("t")
        await d.settle(100)
        try await d.press("Equation mode", role: "AXCheckBox")
        for (y, text) in [(200.0, "$\\frac{1111}{2222}$"), (400, "1111")] {
            await d.key("t")
            await d.click(Point(900, y))
            await d.type(text)
            await d.key("Escape")
        }
        let (typeset, plain) = (d.store.elements[3], d.store.elements[4])
        XCTAssertLessThan(typeset.w, plain.w * 1.6)
        XCTAssertGreaterThan(typeset.h, plain.h * 1.05)
        await d.settle(500)
        await d.click(Point(900 + typeset.w / 2, typeset.y + typeset.h / 2 - d.store.camera.y), count: 2)
        XCTAssertEqual(try editor(d).text, "$\\frac{1111}{2222}$")
        await d.key("Escape")
        XCTAssertEqual(d.store.getElement(typeset.id)?.text, typeset.text)
    }

    /// The panel goes to the other side when the text is typed where it stands, or under a line that takes both.
    func testPanelMovesOutOfTheWay() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func boxes(_ what: String) async throws -> (panel: CGRect, text: CGRect) {
            await d.settle(400)
            let input = try editor(d), t = input.convert(input.bounds, to: nil), text = CGRect(x: t.minX, y: 900 - t.maxY, width: t.width, height: t.height)
            let panel = try XCTUnwrap(d.app.chrome.pieces.values.first { $0.kind == .panel }?.frame.cg, what)
            XCTAssertFalse(panel.intersects(text), "\(what): \(panel) \(text)")
            XCTAssertTrue(CGRect(x: 0, y: 0, width: 1440, height: 900).contains(panel), "\(what): \(panel)")
            let hit = d.window.contentView!.hitTest(d.window.contentView!.superview!.convert(NSPoint(x: text.minX + 3, y: 900 - text.midY), from: nil))
            XCTAssertTrue(hit === input, "\(what): \(String(describing: hit))")
            return (panel, text)
        }
        await d.click(Point(120, 300), count: 2)
        await d.type("Under the panel")
        var at = try await boxes("at the left")
        XCTAssertGreaterThan(at.panel.minX, 720)
        try await d.press("Red", role: "AXButton")
        _ = try await boxes("after a swatch")
        await d.key("Escape")
        await d.key("Escape")
        await d.settle(400)
        await d.click(Point(700, 500), count: 2)
        await d.type("Out in the open")
        at = try await boxes("in the middle")
        XCTAssertLessThan(at.panel.minX, 100)
        await d.key("Escape")
        await d.key("Escape")
        await d.settle(400)
        await d.click(Point(120, 180), count: 2)
        await d.type(String(repeating: "wide ", count: 60))
        at = try await boxes("across the window")
    }

    // MARK: the style panel and the bars

    /// The tools of the bar with the mouse, the shapes and lines from their lists.
    func testToolbar() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        let tools: [(ToolId, String, String?)] = [
            (.hand, "Pan", nil), (.pencil, "Pencil", "Pens"), (.pen, "Pen", "Pens"), (.highlighter, "Highlighter", nil), (.eraser, "Eraser", nil), (.ellipse, "Ellipse", "Shapes"), (.diamond, "Diamond", "Shapes"),
            (.rect, "Rectangle", "Shapes"), (.line, "Line", "Lines"), (.arrow, "Arrow", "Lines"), (.text, "Text", nil), (.note, "Sticky note", nil), (.select, "Select", nil),
        ]
        for (tool, label, group) in tools {
            if let group { try await d.press(group, role: "AXButton"); await d.settle(250) }
            try await d.press(label, role: "AXButton")
            XCTAssertEqual(d.store.tool, tool, label)
            await d.settle(150)
        }
        // Space pans after a press on a button, and nothing is pressed twice.
        for label in ["Highlighter", "Zoom in"] {
            try await d.press(label, role: "AXButton")
            let c = d.store.camera
            await d.key("Space", up: false)
            await d.drag(Point(600, 500), Point(700, 550))
            await d.key("Space")
            XCTAssertEqual((c.x - d.store.camera.x) * c.z, 100, accuracy: 1, label)
            XCTAssertEqual((c.y - d.store.camera.y) * c.z, 50, accuracy: 1, label)
            XCTAssertEqual(d.store.elements.count, 0, label)
        }
        await d.key("cmd+0")
        // Kept active: two boxes with one press of R.
        await d.key("r")
        try await d.press("Keep tool active", role: "AXButton")
        await d.drag(Point(400, 300), Point(500, 400))
        await d.drag(Point(600, 300), Point(700, 400))
        await d.drag(Point(800, 300), Point(802, 301))
        XCTAssertEqual(d.store.elements.count, 2)
        XCTAssertEqual(d.store.tool, .rect)
        try await d.press("Tool stays active", role: "AXButton")
        XCTAssertFalse(d.store.toolLocked)
        // Undo in the middle of a drag takes only the drag back.
        await d.key("v")
        await d.click(Point(600, 350))
        let y = try only(d).y
        let e = { (t: NSEvent.EventType, y: Double) in NSEvent.mouseEvent(with: t, location: NSPoint(x: 600, y: 900 - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: d.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)! }
        await d.settle(600)
        d.canvas.mouseDown(with: e(.leftMouseDown, 325))
        d.canvas.mouseDragged(with: e(.leftMouseDragged, 425))
        XCTAssertNotEqual(try only(d).y, y)
        await d.key("cmd+z")
        d.canvas.mouseUp(with: e(.leftMouseUp, 425))
        XCTAssertEqual(try only(d).y, y)
        XCTAssertEqual(d.store.elements.count, 2)
    }

    /// The panel on a selection: colours, sliders with one undo step each, arrows afterwards move the selection.
    func testStylePanel() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(600, 300), Point(900, 500))
        let id = try only(d).id
        func el() -> WBElement { d.store.getElement(id)! }
        for label in ["Red", "Light blue", "Bold", "Dashed"] { try await d.press(label, role: "AXButton") }
        XCTAssertEqual([el().style.stroke, el().style.fill], ["#e03131", "#a5d8ff"])
        XCTAssertEqual(el().style.strokeWidth, 8, accuracy: 0.01)
        XCTAssertEqual(el().style.dash, .dashed)
        await d.key("Right")
        await d.key("shift+Down")
        XCTAssertEqual([el().x, el().y], [601, 310], "the keys are the board's after a press on the panel")
        for (n, name) in ["Corner radius", "Opacity"].enumerated() {
            let slider = try XCTUnwrap(d.controls().filter { $0.role == "AXSlider" }.dropFirst(n).first, name)
            let was = el().style
            await d.drag(Point(slider.frame.minX + (n == 0 ? 0.16 : 0.97) * slider.frame.width, slider.center.y), Point(slider.frame.minX + 0.5 * slider.frame.width, slider.center.y))
            XCTAssertFalse(d.store.hasUncommitted, name)
            XCTAssertNotEqual(el().style, was, name)
            let now = el().style
            await d.key("cmd+z")
            XCTAssertEqual(el().style, was, "\(name): one step")
            await d.key("shift+cmd+z")
            XCTAssertEqual(el().style, now, name)
        }
        XCTAssertEqual(el().style.cornerRadius ?? 0, 0.25, accuracy: 0.05)
        XCTAssertEqual(el().style.opacity, 0.5, accuracy: 0.1)
        // New ones take it over; an ellipse has no corners.
        await d.key("Escape")
        await d.key("d")
        await d.drag(Point(300, 600), Point(420, 700))
        XCTAssertEqual(try only(d).style.cornerRadius, el().style.cornerRadius)
        XCTAssertEqual(try only(d).style.stroke, "#e03131")
        await d.key("o")
        await d.settle(80)
        XCTAssertEqual(d.controls().filter { $0.role == "AXSlider" }.count, 1)
        // Arrows: a new one with the heads that were picked for the tool.
        await d.key("a")
        try await d.press("End: Triangle", role: "AXButton")
        try await d.press("Start: Dot", role: "AXButton")
        await d.drag(Point(600, 650), Point(900, 700))
        XCTAssertEqual(try only(d).style.arrowEnd, .triangle)
        XCTAssertEqual(try only(d).style.arrowStart, .dot)
        await d.key("cmd+z")
        // Several with different colours at once.
        await d.key("cmd+a")
        try await d.press("Green", role: "AXButton")
        XCTAssertEqual(Set(d.store.elements.items.map(\.style.stroke)), ["#2f9e44"])
        for (label, order) in [("Send to back", [1, 0]), ("Bring to front", [0, 1])] {
            await d.key("Escape")
            await d.click(Point(300, 650))
            XCTAssertEqual(d.store.selection.count, 1)
            try await d.press(label, role: "AXButton")
            XCTAssertEqual(d.store.elements.items.map { $0.id == id ? 0 : 1 }, order, label)
            await d.settle(500)
        }
        try await d.press("Duplicate", role: "AXButton")
        XCTAssertEqual(d.store.elements.count, 3)
        try await d.press("Lock", role: "AXButton")
        XCTAssertTrue(d.store.selection.isEmpty)
        XCTAssertEqual(try only(d).locked, true)
        await d.key("cmd+a")
        XCTAssertEqual(d.store.selection.count, 2)
        try await d.press("Delete", role: "AXButton")
        XCTAssertEqual(d.store.elements.count, 1)
    }

    /// Copy, cut and paste of elements and of text, with the keys and the menus.
    func testCopyAndPaste() async throws {
        let clipboard = NSPasteboard.ioInstead()
        ClipboardIO.pasteboard = clipboard
        clipboard.clearContents()
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(400, 300), Point(500, 360))
        let first = try only(d)
        await d.key("cmd+c")
        XCTAssertTrue(NSPasteboard.ioRealIsUntouched())
        // Under the pointer, 16 points further each time.
        await d.move(Point(800, 500))
        await d.key("cmd+v")
        await d.key("cmd+v")
        XCTAssertEqual(d.store.elements.count, 3)
        let (one, two) = (d.store.elements[1], d.store.elements[2])
        XCTAssertEqual([one.x + one.w / 2, one.y + one.h / 2], [800, 500])
        XCTAssertEqual([two.x - one.x, two.y - one.y], [16, 16])
        XCTAssertEqual(d.store.selection, [two.id])
        XCTAssertNotEqual(one.id, first.id)
        XCTAssertEqual(one.style, first.style)
        await d.key("cmd+x")
        XCTAssertEqual(d.store.elements.count, 2)
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.count, 3)
        // By the context menu, over an element and beside all.
        await d.rightClick(Point(400, 330))
        try await d.choose("Copy")
        await d.move(Point(1100, 300))
        await d.rightClick(Point(1100, 300))
        try await d.choose("Paste")
        XCTAssertEqual(d.store.elements.count, 4)
        XCTAssertEqual(try only(d).x + 50, 1100, accuracy: 1)
        // Text on the clipboard becomes a text; while typing it goes where the caret is.
        clipboard.clearContents()
        clipboard.setString("from elsewhere\r\nline two\n", forType: .string)
        await d.key("Escape")
        await d.move(Point(600, 700))
        await d.key("cmd+v")
        XCTAssertEqual(try only(d).type, .text)
        XCTAssertEqual(try only(d).text, "from elsewhere\nline two")
        await d.key("t")
        await d.click(Point(900, 650))
        await d.type("ab")
        await d.key("Left")
        clipboard.clearContents()
        clipboard.setString("1\n2", forType: .string)
        await d.key("cmd+v")
        XCTAssertEqual(try only(d).text, "a1\n2b")
        await d.key("cmd+a")
        await d.key("cmd+x")
        XCTAssertEqual(try only(d).text, "")
        XCTAssertEqual(clipboard.string(forType: .string), "a1\n2b")
        await d.key("cmd+v")
        await d.key("Escape")
        XCTAssertEqual(try only(d).text, "a1\n2b")
        // In a formula too.
        await d.key("t")
        await d.settle(100)
        try await d.press("Equation mode", role: "AXCheckBox")
        await d.click(Point(1100, 600))
        try await d.until("the field") { d.app.equationField.hasFocus }
        await d.settle(500)
        await d.type("x+1")
        await d.key("cmd+a")
        await d.key("cmd+c")
        try await d.until("the formula on the clipboard, not \(clipboard.string(forType: .string) ?? "")", 3) { clipboard.string(forType: .string)?.contains("x+1") == true }
        await d.key("Right")
        await d.type("+")
        await d.key("cmd+v")
        try await d.until("pasted, not \(d.app.equationField.value)", 3) { d.app.equationField.value == "x+1+x+1" }
        await d.key("Escape")
        XCTAssertTrue(NSPasteboard.ioRealIsUntouched())
    }

    // MARK: menus, groups and locks

    func testGroupsAndLocks() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        for x in [300.0, 600, 900] {
            await d.key("r")
            await d.drag(Point(x, 300), Point(x + 120, 380))
        }
        let ids = d.store.elements.items.map(\.id), first = Set(ids.prefix(2))
        await d.key("Escape")
        await d.drag(Point(270, 250), Point(780, 450))
        XCTAssertEqual(d.store.selection, first)
        await d.key("cmd+g")
        await d.key("Escape")
        await d.click(Point(330, 300))
        XCTAssertEqual(d.store.selection, first, "one press takes the group")
        await d.drag(Point(390, 300), Point(390, 500))
        XCTAssertEqual(d.store.elements.items.map(\.y), [500, 500, 300])
        await d.settle(400)
        await d.rightClick(Point(390, 500))
        try await d.choose("Ungroup")
        await d.key("Escape")
        await d.click(Point(330, 500))
        XCTAssertEqual(d.store.selection, [ids[0]])
        // Locked by the menu: no press takes it, the eraser neither; unlocked it is selected.
        await d.settle(400)
        await d.rightClick(Point(330, 500))
        try await d.choose("Lock")
        XCTAssertTrue(d.store.selection.isEmpty)
        await d.settle(400)
        await d.click(Point(330, 500))
        XCTAssertTrue(d.store.selection.isEmpty)
        await d.key("e")
        await d.drag(Point(280, 500), Point(440, 500))
        XCTAssertEqual(d.store.elements.count, 3)
        await d.key("v")
        await d.key("cmd+a")
        XCTAssertEqual(d.store.selection.count, 2)
        await d.rightClick(Point(330, 500))
        try await d.choose("Unlock")
        XCTAssertEqual(d.store.selection, [ids[0]])
        XCTAssertFalse(d.store.elements[0].locked)
        // By the keyboard alone.
        await d.key("shift+cmd+l")
        XCTAssertTrue(d.store.elements[0].locked)
        FakeFront.menu = nil
        NSApp.postEvent(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.shift, .function], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: d.window.windowNumber, context: nil, characters: "\u{f70d}", charactersIgnoringModifiers: "\u{f70d}", isARepeat: false, keyCode: 109)!, atStart: false)
        await d.settle(120)
        try await d.choose("Unlock all")
        XCTAssertFalse(d.store.elements[0].locked)
        // Between two selected things, inside their frame, the menu is about both.
        await d.key("cmd+a")
        await d.rightClick(Point(500, 450))
        XCTAssertEqual(d.store.selection.count, 3)
        XCTAssertNotNil(d.menu?.items.first { $0.title == "Duplicate" })
        FakeFront.menu = nil
        await d.rightClick(Point(1200, 700))
        XCTAssertTrue(d.store.selection.isEmpty)
        XCTAssertNil(d.menu?.items.first { $0.title == "Duplicate" })
        FakeFront.menu = nil
    }

    /// The line on an empty board, the themes, and zooming with the buttons and the keys.
    func testHintThemesAndZoom() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func hint() -> Bool { d.app.state.showsEmptyHint }
        XCTAssertTrue(hint())
        for (theme, name) in [("Dark", ThemeName.dark), ("Light", .light)] {
            try await d.menuBar("View > Theme > \(theme)")
            XCTAssertEqual(d.store.theme, name)
        }
        await d.key("r")
        await d.drag(Point(900, 600), Point(1000, 700))
        XCTAssertFalse(hint())
        await d.key("cmd+z")
        XCTAssertTrue(hint())
        await d.key("shift+cmd+z")
        await d.key("Escape")
        try await d.press("Zoom in", role: "AXButton")
        await d.settle(300)
        let z = d.store.camera.z
        XCTAssertGreaterThan(z, 1)
        await d.key("cmd+=")
        await d.settle(300)
        XCTAssertGreaterThan(d.store.camera.z, z)
        await d.key("cmd+-")
        await d.key("cmd+0")
        await d.settle(300)
        XCTAssertEqual(d.store.camera.z, 1)
        for key in ["button", "!"] {
            if key == "button" { try await d.press("Zoom to fit", role: "AXButton") } else { await d.key("!") }
            await d.settle(500)
            let e = try only(d), c = CameraMath.worldToScreen(d.store.camera, Point(e.x + e.w / 2, e.y + e.h / 2))
            XCTAssertEqual(c.x, 720, accuracy: 30, key)
            XCTAssertEqual(c.y, 450, accuracy: 30, key)
            await d.key("cmd+0")
            await d.settle(300)
        }
    }

    /// A mouse wheel zooms at the pointer, with Shift goes sideways, or pans when the setting says so.
    func testMouseWheel() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func wheel(_ dy: Double, _ flags: CGEventFlags = []) async throws {
            var events = BoardEvents(window: d.window, canvas: d.canvas)
            events.clock = ProcessInfo.processInfo.systemUptime
            d.canvas.scrollWheel(with: try events.scroll(0, dy, at: Point(900, 600), wheel: true, flags: flags))
            await d.settle(300)
        }
        func under() -> Point { CameraMath.screenToWorld(d.store.camera, Point(900, 600)) }
        let before = under()
        try await wheel(1)
        XCTAssertGreaterThan(d.store.camera.z, 1)
        XCTAssertEqual(under().x, before.x, accuracy: 0.5)
        XCTAssertEqual(under().y, before.y, accuracy: 0.5)
        try await wheel(-1)
        XCTAssertEqual(d.store.camera.z, 1, accuracy: 0.01)
        let flat = d.store.camera
        try await wheel(-1, .maskShift)
        XCTAssertGreaterThan(d.store.camera.x, flat.x)
        XCTAssertEqual(d.store.camera.z, flat.z)
        try await d.menuBar("View > Scroll Wheel > Always pans")
        try await wheel(-1)
        XCTAssertGreaterThan(d.store.camera.y, flat.y)
        XCTAssertEqual(d.store.camera.z, flat.z)
    }

    // MARK: a monkey

    private struct Dice: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    /// Random use of everything on the board: nothing may be left of a gesture, and undo leads back to the beginning, redo to
    /// the end. (MONKEY=<seeds>, MONKEYSTEPS=<number>.)
    func testMonkey() async throws {
        let seeds = (ProcessInfo.processInfo.environment["MONKEY"] ?? "1").split(separator: ",").compactMap { UInt64($0) }
        for seed in seeds { try await monkey(seed) }
    }

    private func same(_ got: [ElementData], _ want: [ElementData], _ what: String) {
        if got == want { return }
        var out = ["\(got.count) and \(want.count) elements"]
        for (a, b) in zip(got, want) where a != b { out.append("\(a)\n   was \(b)") }
        XCTFail("\(what): \(out.prefix(3).joined(separator: "\n"))")
    }

    private func monkey(_ seed: UInt64) async throws {
        var dice = Dice(state: seed)
        let d = try await AppDriver.openBoard(.board(id: nil))
        let start = d.store.elements.items.map(\.data)
        var log: [String] = []
        defer { AppDriver.keep("monkey-\(seed).txt", Data(log.joined(separator: "\n").utf8)) }
        func point() -> Point { Point(Double.random(in: 20...1420, using: &dice), Double.random(in: 60...840, using: &dice)) }
        func near() -> Point {
            guard let el = d.store.elements.items.randomElement(using: &dice), Int.random(in: 0..<4, using: &dice) > 0 else { return point() }
            let b = Elements.renderBounds(el), c = d.store.camera
            let p = Point((b.x + Double.random(in: 0...1, using: &dice) * b.w - c.x) * c.z, (b.y + Double.random(in: 0...1, using: &dice) * b.h - c.y) * c.z)
            return p.x > 10 && p.x < 1430 && p.y > 50 && p.y < 850 ? p : point()
        }
        let keys = ["v", "h", "p", "m", "e", "r", "o", "d", "a", "l", "t", "n", "s", "g", "q", "cmd+z", "cmd+z", "shift+cmd+z", "cmd+y", "cmd+d", "Backspace", "cmd+a", "shift+cmd+l", "cmd+g", "shift+cmd+g", "Return", "]", "[", "shift+]", "shift+[", "cmd+=", "cmd+-", "cmd+0", "!", "Escape", "Left", "shift+Up", "Down", "Right", "Tab", "Space"]
        let avoid = ["Insert image", "Share", "Sign in", "All boards", "Menu", "Saved", "Custom", "close", "zoom", "minimize", "Shapes", "Lines", "Not saved", "Zoom menu", "Saving", "Board", "Zoom 1"]
        let texts = ["hi", "caf\u{e9}", "$x^2$", "a\nb", "$$\\frac{1}{2}$$ ok", " ", "\u{1F600}", "2x+1="]
        var log2 = 0
        for step in 0..<(Int(ProcessInfo.processInfo.environment["MONKEYSTEPS"] ?? "") ?? 120) {
            let what = Int.random(in: 0..<100, using: &dice)
            var line = "\(step) "
            if what < 40 {
                let k = keys.randomElement(using: &dice)!
                line += "key \(k)"
                await d.key(k)
            } else if what < 62 {
                let a = near(), b = near()
                let flags: NSEvent.ModifierFlags = [[], [], [], .shift, .option, .command].randomElement(using: &dice)!
                line += "drag \(a) \(b) \(flags.rawValue >> 16)"
                await d.drag(a, b, flags)
            } else if what < 74 {
                let a = near(), n = Int.random(in: 1...2, using: &dice)
                line += "click \(a) \(n)"
                await d.click(a, [[], [], .shift].randomElement(using: &dice)!, count: n)
            } else if what < 78 {
                line += "rightclick"
                FakeFront.menu = nil
                await d.rightClick(near())
                if let menu = d.menu {
                    let items = menu.items.filter { item in item.isEnabled && !item.isSeparatorItem && item.submenu == nil && item.action != nil && !["Copy", "Cut", "Paste", "Export", "Download", "Open", "Print", "Save"].contains { item.title.contains($0) } }
                    if let item = items.randomElement(using: &dice) {
                        line += " > \(item.title)"
                        item.menu!.performActionForItem(at: item.menu!.index(of: item))
                        await d.settle(60)
                    }
                    FakeFront.menu = nil
                }
            } else if what < 84 {
                line += "scroll"
                try await d.scroll(point(), dx: Double.random(in: -60...60, using: &dice), dy: Double.random(in: -60...60, using: &dice), Bool.random(using: &dice) ? .maskCommand : [])
            } else if what < 90 {
                if d.store.editingId != nil {
                    let t = texts.randomElement(using: &dice)!
                    line += "type \(t)"
                    await d.type(t)
                }
            } else {
                let c = d.controls().filter { c in (c.role == "AXButton" || c.role == "AXSlider" || c.role == "AXCheckBox") && c.enabled && c.frame.width > 0 && c.frame.midY < 895 && !avoid.contains { c.label.lowercased().hasPrefix($0.lowercased()) } && !(c.label.isEmpty && c.role == "AXButton") }
                if let c = c.randomElement(using: &dice) {
                    line += "press \(c.label) \(c.role)"
                    await d.click(c.center)
                }
            }
            log.append(line + "   -> \(d.store.elements.count) tool \(d.store.tool) sel \(d.store.selection.count) edit \(d.store.editingId != nil) z \(d.store.camera.z)")
            if d.model.hasModal { log.append("  dialog"); await d.key("Escape"); await d.settle(200) }
            // What must hold after every step.
            func check(_ ok: Bool, _ what: String) {
                if ok { return }
                log2 += 1
                if log2 < 12 { XCTFail("seed \(seed) step \(step) \(line): \(what)") }
            }
            check(d.app.tools?.isBusy() == false, "still busy")
            check(d.store.overlay.draft == nil && d.store.overlay.marquee == nil && d.store.overlay.eraserTrail == nil && d.store.overlay.erasing.isEmpty, "something is left of a gesture")
            check(d.store.tool == .select || d.store.selection.isEmpty || d.store.editingId != nil, "selection without the tool")
            check(d.store.editingId == nil || d.app.textEditor?.isEditing == true, "editing without the editor")
            check(d.store.editingId != nil || d.app.textEditor?.isEditing != true, "an editor without editing")
            check(d.store.editingId != nil || !d.store.hasUncommitted, "not committed")
            let sel = d.store.selectedElements()
            check(sel.count == d.store.selection.count, "selected but gone")
        }
        await d.key("Escape")
        await d.key("Escape")
        let end = d.store.elements.items.map(\.data)
        var n = 0
        while d.store.canUndo, n < 400 { d.app.actions.undo(); n += 1 }
        if n < 200 { same(d.store.elements.items.map(\.data), start, "seed \(seed): undo goes back to where it began") }
        for _ in 0..<n { d.app.actions.redo() }
        same(d.store.elements.items.map(\.data), end, "seed \(seed): redo comes back")
        log.append("undo steps \(n), elements \(end.count)")
        await d.close()
    }
}
