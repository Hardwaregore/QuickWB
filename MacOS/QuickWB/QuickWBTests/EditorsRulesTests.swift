import AppKit
import XCTest
@testable import QuickWB

/// What the text editor does to the board: src/ui/texteditor.ts.
@MainActor final class EditorsRulesTests: XCTestCase {
    private var bench: EditorsBench!
    private var store: Store { bench.store }
    override func tearDown() async throws {
        bench?.close()
        bench = nil
    }

    private static let style = Style(
        stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .left, arrowStart: .none, arrowEnd: .none)
    private func text(_ s: String, at p: Point = Point(100, 100), _ change: (inout Style) -> Void = { _ in }) -> WBElement {
        var style = Self.style
        change(&style)
        return Elements.createText(p, s, style)
    }
    private func shape(_ kind: ShapeKind, _ s: String, _ r: Rect = Rect(x: 100, y: 100, w: 220, h: 160)) -> WBElement {
        Elements.relayout(Elements.createShape(kind, r, Self.style).with { $0.text = s })
    }

    private func edit(_ el: WBElement, camera: Camera = Camera(x: 0, y: 0, z: 1)) throws -> EditorTextView {
        bench = EditorsBench([el], camera: camera)
        store.setEditing(el.id)
        return try XCTUnwrap(bench.input)
    }
    private func held(_ el: WBElement) -> String? { store.getElement(el.id)?.text }

    func testTypingIsOneStep() throws {
        let el = text("One")
        let input = try edit(el)
        XCTAssertTrue(bench.window.firstResponder === input)
        XCTAssertEqual(input.selectedRange(), NSRange(location: 3, length: 0), "the caret starts at the end")
        input.insertText(" two", replacementRange: NSRange(location: NSNotFound, length: 0))
        input.insertNewline(nil)
        input.insertText("three", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "One two\nthree")
        XCTAssertEqual(store.committedElements.first?.text, "One", "transient until the end")
        let size = TextMetrics.layoutText("One two\nthree", el.style, nil)
        XCTAssertEqual(store.getElement(el.id)?.w ?? 0, size.width, accuracy: 1e-9)
        XCTAssertEqual(store.getElement(el.id)?.h ?? 0, size.height, accuracy: 1e-9)
        bench.press("\u{1b}", code: 53)
        XCTAssertNil(store.editingId)
        XCTAssertFalse(bench.editor.isEditing)
        XCTAssertNil(bench.input)
        XCTAssertTrue(bench.window.firstResponder === bench.canvas, "the keyboard goes back to the board")
        XCTAssertEqual(held(el), "One two\nthree")
        store.undo()
        XCTAssertEqual(held(el), "One")
        store.redo()
        XCTAssertEqual(held(el), "One two\nthree")
        store.undo()
        store.undo()
        XCTAssertNil(store.getElement(el.id))
    }

    func testNothingChanged() throws {
        let el = text("Same")
        let input = try edit(el)
        input.insertText("!", replacementRange: NSRange(location: NSNotFound, length: 0))
        input.deleteBackward(nil)
        bench.editor.finish()
        XCTAssertTrue(store.canUndo)
        store.undo()
        XCTAssertNil(store.getElement(el.id), "only adding it was a step")
    }

    func testTrailingSpaceGoes() throws {
        let el = text("Tail")
        let input = try edit(el)
        input.insertText(" ends  \n \n", replacementRange: NSRange(location: NSNotFound, length: 0))
        bench.press("\r", code: 36, .command)
        XCTAssertEqual(held(el), "Tail ends")
        XCTAssertNil(store.editingId)
        store.undo()
        XCTAssertEqual(held(el), "Tail")
    }

    func testEmptyTextIsRemoved() throws {
        let el = text("Bye")
        let input = try edit(el)
        input.selectAll(nil)
        input.deleteBackward(nil)
        XCTAssertEqual(held(el), "")
        bench.editor.finish()
        XCTAssertNil(store.getElement(el.id))
        store.undo()
        XCTAssertEqual(held(el), "Bye")
        // A shape stays, without its label.
        let box = shape(.rect, "Label")
        store.addElements([box])
        store.commit()
        store.setEditing(box.id)
        bench.input?.selectAll(nil)
        bench.input?.deleteBackward(nil)
        store.setEditing(nil)
        XCTAssertEqual(held(box), "")
        store.undo()
        XCTAssertEqual(held(box), "Label")
    }

    /// A new text element, as the text tool makes it, that nothing was typed into: never there.
    func testNewTextLeftEmpty() throws {
        bench = EditorsBench()
        let el = text("")
        store.addElements([el])
        store.setEditing(el.id)
        XCTAssertNotNil(bench.input)
        store.setEditing(nil)
        XCTAssertNil(store.getElement(el.id))
        XCTAssertFalse(store.canUndo)
        XCTAssertNil(bench.input)
    }

    func testAnotherElementAndEditingNothing() throws {
        let a = text("A"), b = text("B", at: Point(300, 100))
        bench = EditorsBench([a, b])
        store.setEditing(a.id)
        bench.input?.insertText("1", replacementRange: NSRange(location: NSNotFound, length: 0))
        store.setEditing(b.id)
        XCTAssertEqual(held(a), "A1")
        XCTAssertEqual(bench.input?.string, "B")
        XCTAssertEqual(store.editingId, b.id)
        let line = Elements.createLine(Point(0, 0), Point(9, 9), Self.style)
        store.addElements([line])
        store.setEditing(line.id)
        XCTAssertNil(store.editingId, "a line has no text")
        XCTAssertFalse(bench.editor.isEditing)
    }

    /// Undo of the board while typing (from a menu of another part): the store's business, nothing is written after it.
    func testBoardUndoEndsEditing() throws {
        let el = text("Board")
        let input = try edit(el)
        input.insertText(" typed", replacementRange: NSRange(location: NSNotFound, length: 0))
        store.commit()
        store.setEditing(el.id)
        input.insertText(" more", replacementRange: NSRange(location: NSNotFound, length: 0))
        store.undo()
        XCTAssertFalse(bench.editor.isEditing)
        XCTAssertNil(store.editingId)
    }

    func testUndoWhileTyping() throws {
        let el = text("Undo")
        let input = try edit(el)
        XCTAssertFalse(input.history.canUndo)
        input.insertText(" me", replacementRange: NSRange(location: NSNotFound, length: 0))
        bench.press("z", code: 6, .command)
        XCTAssertEqual(held(el), "Undo")
        XCTAssertTrue(bench.editor.isEditing)
        bench.press("Z", code: 6, [.command, .shift])
        XCTAssertEqual(held(el), "Undo me")
        XCTAssertTrue(bench.editor.undo())
        XCTAssertEqual(held(el), "Undo")
        XCTAssertTrue(bench.editor.undo(), "nothing left, but the board does not undo behind the text")
        XCTAssertEqual(held(el), "Undo")
        bench.editor.finish()
        XCTAssertFalse(bench.editor.undo())
    }

    func testBoardShortcutsStayOut() throws {
        let el = text("Keys")
        let input = try edit(el)
        input.setSelectedRange(NSRange(location: 1, length: 2))
        bench.press("d", code: 2, .command)
        bench.press("g", code: 5, .command)
        XCTAssertEqual(store.elements.count, 1)
        XCTAssertTrue(bench.editor.isEditing)
        bench.press("a", code: 0, .command)
        XCTAssertEqual(input.selectedRange(), NSRange(location: 0, length: 4))
    }

    /// Text an input method is still working on is on the board as it is typed; ending the editing keeps it.
    func testComposition() throws {
        let el = text("")
        bench = EditorsBench()
        store.addElements([el])
        store.setEditing(el.id)
        let input = try XCTUnwrap(bench.input)
        input.setMarkedText("にほ", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "にほ")
        XCTAssertTrue(input.hasMarkedText())
        let box = input.firstRect(forCharacterRange: NSRange(location: 1, length: 1), actualRange: nil)
        let at = bench.root.convert(bench.window.convertPoint(fromScreen: box.origin), from: nil)
        XCTAssertEqual(at.x, 100 + TextMetrics.measureLine("に", .sans) * 0.24, accuracy: 1, "the list of candidates goes to the text")
        XCTAssertEqual(bench.root.bounds.height - at.y, 100 + 24 * 1.3, accuracy: 1.5)
        input.insertText("日本", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "日本")
        input.setMarkedText("ご", selectedRange: NSRange(location: 1, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        bench.press("\r", code: 36, .command)
        XCTAssertTrue(bench.editor.isEditing, "Return belongs to the input method")
        store.setEditing(nil)
        XCTAssertEqual(held(el), "日本ご")
    }

    func testPasteIsPlain() throws {
        let el = text("P")
        let input = try edit(el)
        input.insertText("a\r\nb\rc\u{2028}d", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "Pa\nb\nc\nd")
        XCTAssertEqual(input.string, "Pa\nb\nc\nd")
        XCTAssertFalse(input.isContinuousSpellCheckingEnabled)
        XCTAssertFalse(input.isAutomaticQuoteSubstitutionEnabled)
    }

    func testNoteGrows() throws {
        let el = shape(.note, "Note")
        let input = try edit(el)
        let h = store.getElement(el.id)?.h ?? 0
        input.insertText(String(repeating: "\nline", count: 9), replacementRange: NSRange(location: NSNotFound, length: 0))
        let grown = store.getElement(el.id)?.h ?? 0
        XCTAssertGreaterThan(grown, h)
        XCTAssertEqual(grown, Elements.relayout(el.with { $0.text = input.string }).h)
        bench.press("z", code: 6, .command)
        bench.editor.finish()
        XCTAssertEqual(store.getElement(el.id)?.h, h)
    }

    func testCameraComesToSmallText() throws {
        let el = text("tiny") { $0.fontSize = 2 }
        _ = try edit(el)
        XCTAssertGreaterThanOrEqual(2 * store.camera.z, 10)
        let c = CameraMath.worldToScreen(store.camera, Elements.elementCenter(el))
        XCTAssertEqual(c.x, 400, accuracy: 1e-6)
        XCTAssertEqual(c.y, 300, accuracy: 1e-6)
        bench.close()
        let huge = text("huge") { $0.fontSize = 900 }
        _ = try edit(huge)
        XCTAssertLessThanOrEqual(900 * store.camera.z, 150 + 1e-9)
    }

    // MARK: Other people

    func testOthersChangeTheElement() throws {
        let el = text("Mine")
        let input = try edit(el)
        input.insertText(" now", replacementRange: NSRange(location: NSNotFound, length: 0))
        input.setSelectedRange(NSRange(location: 2, length: 0))
        let before = try XCTUnwrap(bench.editor.textFrame)
        store.applyRemote([.set(id: el.id, fields: ["x", "style"], from: try XCTUnwrap(store.getElement(el.id)).with { $0.x = 180; $0.style.stroke = "#e03131"; $0.style.fontSize = 36 })])
        let after = try XCTUnwrap(bench.editor.textFrame)
        XCTAssertEqual(after.minX, before.minX + 80, accuracy: 1e-6)
        XCTAssertEqual(after.height, before.height * 1.5, accuracy: 1e-6)
        XCTAssertEqual(input.string, "Mine now")
        XCTAssertEqual(input.selectedRange().location, 2, "the caret stays")
        input.insertText("X", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "MiXne now")
        XCTAssertEqual(store.getElement(el.id)?.x, 180)
        bench.editor.finish()
        XCTAssertEqual(held(el), "MiXne now")
    }

    func testOthersDeleteTheElement() throws {
        let el = text("Mine")
        let input = try edit(el)
        input.insertText(" now", replacementRange: NSRange(location: NSNotFound, length: 0))
        store.applyRemote([.del(el.id)])
        XCTAssertFalse(bench.editor.isEditing)
        XCTAssertNil(store.getElement(el.id))
        XCTAssertNil(bench.input)
    }

    // MARK: Caret and pointer

    /// Every place in the text: where the caret is drawn, where the pointer finds it, where the arrow keys go.
    func testCaretPlaces() throws {
        for el in [text("fi AVAVA\n\nwide 日本 x") { $0.textAlign = .center }, shape(.note, "Words that wrap around in here and averyveryverylongone"), text("turned text") { $0.fontFamily = .serif }.with { $0.rotation = 0.5 }] {
            let input = try edit(el, camera: Camera(x: 3, y: 5, z: 1.3))
            let layout = input.current()
            let scale = el.style.fontSize * 1.3 / 100
            for i in 0...input.string.utf16.count {
                input.setSelectedRange(NSRange(location: i, length: 0), affinity: .downstream, stillSelecting: false)
                let p = layout.caret(i)
                let rect = input.firstRect(forCharacterRange: NSRange(location: i, length: 0), actualRange: nil)
                let line = layout.lines[layout.lineIndex(i)]
                if i < NSMaxRange(line.range) || i == input.string.utf16.count, el.rotation == 0 {
                    let q = input.convert(NSPoint(x: p.x, y: p.y + 130), to: nil)
                    let screen = bench.window.convertPoint(toScreen: q)
                    XCTAssertEqual(rect.minX, screen.x, accuracy: 0.6, "\(i) of \(input.string)")
                    XCTAssertEqual(rect.minY, screen.y, accuracy: 0.6, "\(i) of \(input.string)")
                }
                // A press just right of the caret, in the middle of the line. (A composed character has one place.)
                if i < NSMaxRange(line.range), (input.string as NSString).rangeOfComposedCharacterSequence(at: i).location == i {
                    let hit = input.characterIndexForInsertion(at: NSPoint(x: p.x + 1 / scale, y: p.y + 65))
                    XCTAssertEqual(hit, i, "\(i) of \(input.string)")
                }
            }
            bench.close()
        }
        bench = nil
    }

    func testArrowKeys() throws {
        let el = shape(.note, "aaa bbb ccc ddd eee fff ggg hhh iii jjj kkk lll mmm nnn ooo ppp")
        let input = try edit(el)
        let layout = input.current()
        XCTAssertGreaterThan(layout.lines.count, 3)
        input.setSelectedRange(NSRange(location: 1, length: 0))
        input.moveDown(nil)
        XCTAssertEqual(layout.lineIndex(input.selectedRange().location), 1)
        input.moveDown(nil)
        XCTAssertEqual(layout.lineIndex(input.selectedRange().location), 2)
        input.moveToBeginningOfLine(nil)
        XCTAssertEqual(input.selectedRange().location, layout.lines[2].range.location)
        input.moveUp(nil)
        XCTAssertEqual(input.selectedRange().location, layout.lines[1].range.location)
        input.moveToEndOfLine(nil)
        XCTAssertEqual(layout.lineIndex(input.selectedRange().location, upstream: input.upstream), 1)
        input.moveToEndOfDocument(nil)
        XCTAssertEqual(input.selectedRange().location, input.string.utf16.count)
        for i in stride(from: input.string.utf16.count - 1, through: 0, by: -1) {
            input.moveLeft(nil)
            XCTAssertEqual(input.selectedRange().location, i)
        }
    }

    // MARK: The editing area

    private func mouse(_ type: NSEvent.EventType, at p: Point) -> NSEvent {
        NSEvent.mouseEvent(
            with: type, location: NSPoint(x: p.x, y: EditorsBench.size.h - p.y), modifierFlags: [], timestamp: 0, windowNumber: bench.window.windowNumber,
            context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
    }

    func testPanelKeepsEditing() async throws {
        let el = text("Panel", at: Point(400, 200))
        let input = try edit(el)
        let field = NSTextField(frame: NSRect(x: 20, y: 40, width: 100, height: 22)), button = NSButton(frame: NSRect(x: 20, y: 5, width: 50, height: 22))
        let panel = NSView(frame: NSRect(x: 0, y: 100, width: 200, height: 100))
        panel.addSubview(field)
        panel.addSubview(button)
        bench.root.addSubview(panel)
        bench.app.chrome.report("style", .panel, Rect(x: 0, y: 400, w: 200, h: 100))
        bench.editor.pressed(mouse(.leftMouseDown, at: Point(30, 440)))
        XCTAssertTrue(bench.editor.isEditing, "a press on the panel")
        bench.window.makeFirstResponder(field)
        bench.editor.released()
        await bench.turn(30)
        XCTAssertTrue(bench.editor.isEditing)
        XCTAssertFalse(bench.window.firstResponder === input, "its field keeps the keyboard")
        // Escape goes back to the text; typing on a button too, and is typed.
        XCTAssertTrue(bench.editor.keyElsewhere(EditorsBench.key("\u{1b}", code: 53)))
        XCTAssertTrue(bench.window.firstResponder === input)
        var asked: [Bool] = []
        bench.editor.focusPanel = { asked.append($0); return true }
        bench.press("\t", code: 48)
        bench.press("\u{19}", code: 48, .shift)
        XCTAssertEqual(asked, [false, true])
        XCTAssertEqual(held(el), "Panel", "Tab is not typed")
        // A press beside everything ends it.
        bench.editor.pressed(mouse(.leftMouseDown, at: Point(700, 550)))
        XCTAssertTrue(bench.editor.isEditing, "the canvas: the tools end it")
        let other = NSView(frame: NSRect(x: 600, y: 0, width: 200, height: 100))
        bench.root.addSubview(other)
        bench.editor.pressed(mouse(.leftMouseDown, at: Point(700, 550)))
        XCTAssertFalse(bench.editor.isEditing)
    }

    func testFocusElsewhereFinishes() async throws {
        let el = text("Focus", at: Point(400, 200))
        let input = try edit(el)
        input.insertText("!", replacementRange: NSRange(location: NSNotFound, length: 0))
        bench.window.makeFirstResponder(bench.canvas)
        await bench.turn(30)
        XCTAssertFalse(bench.editor.isEditing)
        XCTAssertEqual(held(el), "Focus!")
        store.setEditing(el.id)
        bench.window.makeFirstResponder(nil)
        await bench.turn(30)
        XCTAssertTrue(bench.editor.isEditing)
        XCTAssertTrue(bench.window.firstResponder === bench.input, "nothing else took it")
    }

    func testWheelMovesTheBoard() throws {
        let el = text("Wheel")
        let input = try edit(el)
        let event = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: 10, wheel2: 0, wheel3: 0).flatMap(NSEvent.init(cgEvent:)))
        input.scrollWheel(with: event)
        XCTAssertEqual(bench.canvas.scrolls, 1)
    }

    func testViewOnly() throws {
        let el = text("Read")
        bench = EditorsBench([el])
        store.setAccess(.view)
        store.setEditing(el.id)
        bench.input?.insertText("x", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(held(el), "Read")
    }

    func testDisposeCommits() throws {
        let el = text("Leave")
        let input = try edit(el)
        input.insertText(" it", replacementRange: NSRange(location: NSNotFound, length: 0))
        bench.editor.dispose()
        XCTAssertEqual(store.committedElements.first?.text, "Leave it")
        XCTAssertNil(bench.app.textEditor)
    }
}
