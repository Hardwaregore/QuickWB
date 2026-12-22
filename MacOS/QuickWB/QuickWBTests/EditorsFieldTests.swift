import AppKit
import WebKit
import XCTest
@testable import QuickWB

/// Equation mode with the real page (Resources/mathfield.html) in a web view.
@MainActor final class EditorsFieldTests: XCTestCase {
    private var bench: EditorsBench!
    private var field: EquationField { bench.app.equationField }
    private var store: Store { bench.store }
    override func tearDown() async throws {
        bench?.close()
        bench = nil
    }

    private static let style = Style(
        stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .left, arrowStart: .none, arrowEnd: .none)
    private static let codes: [Character: UInt16] = ["\r": 36, "\t": 48, "\u{1b}": 53, "\u{7f}": 51, " ": 49, "\u{F700}": 126, "\u{F701}": 125, "\u{F702}": 123, "\u{F703}": 124, "z": 6, "a": 0, "l": 37, "p": 35, "h": 4, "x": 7, "y": 16, "^": 22, "_": 27, "/": 44, "\\": 42]

    /// Keys as the window would hand them to the web view.
    private func type(_ s: String, _ flags: NSEvent.ModifierFlags = []) {
        for c in s {
            var flags = flags
            if "^_{}+()".contains(c) || c.isUppercase { flags.insert(.shift) }
            if ("\u{F700}"..."\u{F703}").contains(c) { flags.formUnion([.function, .numericPad]) }
            let down = EditorsBench.key(String(c), code: Self.codes[c] ?? 0, flags)
            let up = NSEvent.keyEvent(
                with: .keyUp, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil, characters: String(c),
                charactersIgnoringModifiers: String(c), isARepeat: false, keyCode: Self.codes[c] ?? 0)!
            if flags.contains(.command), bench.window.performKeyEquivalent(with: down) { continue }
            bench.window.firstResponder?.keyDown(with: down)
            bench.window.firstResponder?.keyUp(with: up)
        }
    }

    private func start(_ text: String, camera: Camera = Camera(x: 0, y: 0, z: 1), _ change: (inout ElementData) -> Void = { _ in }) async throws -> WBElement {
        bench = EditorsBench(camera: camera)
        let loads = expectation(description: "the page")
        field.load { ok in
            XCTAssertTrue(ok)
            loads.fulfill()
        }
        await fulfillment(of: [loads], timeout: 20)
        AppPrefs.setEquationMode(true)
        let el = Elements.createText(Point(200, 200), text, Self.style).with(change)
        store.addElements([el])
        if !text.isEmpty { store.commit() }
        store.setEditing(el.id)
        await bench.wait(10, "for the field") { self.field.hasFocus && !self.field.box.isEmpty }
        return el
    }
    private func held(_ el: WBElement) -> String? { store.getElement(el.id)?.text }
    private func waitFor(_ el: WBElement, _ text: String?, line: UInt = #line) async {
        for _ in 0..<600 where held(el) != text { await bench.turn() }
        XCTAssertEqual(held(el), text, line: line)
    }

    func testTyping() async throws {
        let el = try await start("")
        type("x^2")
        await waitFor(el, "$$x^2$$")
        type("\u{F703}+1/2")
        await waitFor(el, "$$x^2+\\frac12$$")
        type("\r")
        await bench.wait(5, "Return") { !self.bench.editor.isEditing }
        XCTAssertEqual(held(el), "$$x^2+\\frac12$$")
        XCTAssertTrue(bench.window.firstResponder === bench.canvas)
        store.undo()
        XCTAssertNil(store.getElement(el.id), "one step")
    }

    func testShortcutsBracesAndLimits() async throws {
        let el = try await start("")
        type("int")
        await bench.wait(5, "a template") { self.held(el)?.contains("\\int") == true }
        await waitFor(el, "$$\\int_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}$$")
        // The lower limit first; the arrow key goes to the upper one.
        type("0\u{F700}1")
        await waitFor(el, "$$\\int_0^1\\placeholder{}\\,d\\placeholder{}$$")
        type("\u{F703}x^2\u{F703}\u{F703}")
        await waitFor(el, "$$\\int_0^1x^2\\,d\\placeholder{}$$")
        type("x")
        await waitFor(el, "$$\\int_0^1x^2\\,dx$$")
        EditorsBench.save(await bench.fullScreenshot(), "field-limits")
        type("\u{1b}")
        await bench.wait(5, "Escape") { !self.bench.editor.isEditing }
        XCTAssertEqual(held(el), "$$\\int_0^1x^2\\,dx$$")
    }

    func testHalfTypedCommand() async throws {
        let el = try await start("")
        type("\\alpha")
        await bench.wait(5, "latex mode") { self.field.latex }
        await bench.wait(5, "the list") { self.field.popover != nil && self.field.final == "\\alpha" }
        XCTAssertEqual(held(el), "", "not in the text yet")
        EditorsBench.save(await bench.fullScreenshot(), "field-command")
        store.setEditing(nil)
        XCTAssertEqual(held(el), "$$\\alpha$$")
    }

    func testExistingFormulaUnchanged() async throws {
        let el = try await start("$$\\frac{a}{b}$$")
        XCTAssertEqual(field.value, "\\frac{a}{b}")
        type("\u{1b}")
        await bench.wait(5, "Escape") { !self.bench.editor.isEditing }
        XCTAssertEqual(held(el), "$$\\frac{a}{b}$$")
        store.undo()
        XCTAssertNil(store.getElement(el.id), "nothing changed: no step")
    }

    func testModeSwitchedWhileTyping() async throws {
        let el = try await start("$x$")
        type("+1")
        await waitFor(el, "$$x+1$$")
        AppPrefs.setEquationMode(false)
        XCTAssertNotNil(bench.input)
        XCTAssertTrue(bench.window.firstResponder === bench.input)
        XCTAssertEqual(bench.input?.string, held(el))
        bench.input?.setText("some prose")
        bench.input?.insertText("!", replacementRange: NSRange(location: NSNotFound, length: 0))
        AppPrefs.setEquationMode(true)
        await bench.wait(5, "the field") { self.field.hasFocus }
        XCTAssertEqual(held(el), "$$\\text{some prose!}$$")
        AppPrefs.setEquationMode(false)
        bench.input?.insertText("\nmore", replacementRange: NSRange(location: NSNotFound, length: 0))
        AppPrefs.setEquationMode(true)
        XCTAssertEqual(bench.toasts, ["Equation mode edits a single equation, not lines of text"])
        XCTAssertFalse(field.isOpen)
    }

    func testUndoTabAndPlaces() async throws {
        let el = try await start("$$\\int_0^1 x\\,dx$$", camera: Camera(x: 20, y: 30, z: 1.5)) { $0.rotation = 0.2 }
        type("+y")
        await bench.wait(5, "y") { self.held(el)?.contains("y") == true }
        EditorsBench.save(await bench.fullScreenshot(), "field-turned")
        type("z", .command)
        await bench.wait(5, "undo") { self.held(el)?.contains("y") == false }
        XCTAssertTrue(bench.editor.isEditing)
        XCTAssertEqual(store.getElement(el.id)?.rotation, 0.2)
        var asked: [Bool] = []
        bench.editor.focusPanel = { asked.append($0); return true }
        type("\t")
        await bench.wait(5, "Tab") { asked == [false] }
    }

    /// MathLive's list of commands is hung where there is room for it, whatever edge of the window the text is at.
    func testListStaysInTheWindow() async throws {
        for (i, at) in [Point(8, 60), Point(760, 300), Point(300, 560)].enumerated() {
            let el = try await start("", camera: Camera(x: 200 - at.x, y: 200 - at.y, z: 1))
            type("\\a")
            await bench.wait(5, "the list") { self.field.popover != nil }
            await bench.turn(150)
            let list = try XCTUnwrap(field.popover)
            await bench.turn(100)
            XCTAssertEqual(field.popover, list, "it has come to rest")
            let web = field.view.web, shown = web.convert(list, to: bench.editor.view)
            XCTAssertGreaterThanOrEqual(shown.minX, -1)
            XCTAssertLessThanOrEqual(shown.maxX, 801)
            XCTAssertGreaterThanOrEqual(shown.minY, -1)
            XCTAssertLessThanOrEqual(shown.maxY, 601)
            XCTAssertFalse(shown.intersects(CGRect(x: at.x, y: at.y + 5, width: 20, height: 20)), "not over what is typed")
            XCTAssertGreaterThan(list.height, 100)
            EditorsBench.save(await bench.fullScreenshot(), "field-list-\(i)")
            store.setEditing(nil)
            XCTAssertNotNil(held(el))
            bench.close()
            bench = nil
        }
    }

    func testStaysOnTheBoardWhenItMoves() async throws {
        _ = try await start("$$x$$")
        for step in 1...12 {
            store.setCamera(Camera(x: Double(step) * 60, y: 0, z: 1))
            let web = field.view.web
            // Page point of the element + where the page is: always the element.
            await bench.turn(20)
            let state = try await web.evaluateJavaScript("[parseFloat(document.querySelector('.text-editor').style.left), parseFloat(document.querySelector('.text-editor').style.top)]") as? [Double]
            let at = web.convert(NSPoint(x: try XCTUnwrap(state?.first), y: try XCTUnwrap(state?.last)), to: bench.editor.view)
            XCTAssertEqual(at.x, 200 - Double(step) * 60, accuracy: 0.01)
            XCTAssertEqual(at.y, 200, accuracy: 0.01)
            XCTAssertTrue(web.convert(web.bounds, to: bench.editor.view).contains(bench.editor.view.bounds))
        }
    }
}
