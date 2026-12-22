import AppKit
import XCTest
@testable import QuickWB

/// src/ui/shortcuts.ts, and the standard Edit commands.
@MainActor final class BoardShortcutTests: XCTestCase {
    private var b: BoardToolBench!
    private var keys: ShortcutHandler!
    private var s: Store { b.store }
    private var asked: [String] = []

    override func setUp() async throws {
        ShellTestSupport.prepare()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        b = BoardToolBench([Build.rect("a", 0, 0, 100, 80), Build.rect("b", 300, 0, 100, 80)], canvas: true)
        keys = ShortcutHandler(app: b.app, listens: false)
        asked = []
        let actions = b.app.actions!
        actions.showShortcuts = { [unowned self] in asked.append("help") }
        actions.saveBoardFile = { [unowned self] in asked.append("save") }
        actions.openBoardDialog = { [unowned self] in asked.append("open") }
        actions.insertFilesDialog = { [unowned self] in asked.append("files") }
        actions.beginExport = { [unowned self] in
            asked.append("export")
            s.setMode(.export)
        }
        actions.endExport = { [unowned self] in s.setMode(.board) }
        actions.copySelection = { [unowned self] in asked.append("copy") }
        actions.cutSelection = { [unowned self] in asked.append("cut") }
        actions.pasteFromMenu = { [unowned self] in asked.append("paste") }
        actions.leaveTo = { [unowned self] _ in asked.append("leave") }
    }

    override func tearDown() async throws {
        keys.dispose()
        b.destroy()
        b = nil
        keys = nil
        TextMetrics.setMeasurer(nil)
        Keymap.resetKeymap()
    }

    /// "Mod+Shift+z"
    @discardableResult private func press(_ combo: String, code: String = "", focus: ShortcutHandler.Focus = .board, repeat: Bool = false) -> Bool {
        keys.keyDown(like(combo, code, `repeat`), focus: focus)
    }

    private func like(_ combo: String, _ code: String = "", _ repeats: Bool = false) -> KeyLike {
        var parts = combo.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        if combo == "+" { parts = ["+"] }
        let key = parts.removeLast()
        return KeyLike(key: key, code: code, meta: parts.contains("Mod"), ctrl: parts.contains("Ctrl"), alt: parts.contains("Alt"), shift: parts.contains("Shift"), repeat: repeats)
    }

    func testToolsAndCommands() {
        for (key, tool) in [("p", ToolId.pen), ("h", .hand), ("e", .eraser), ("r", .rect), ("v", .select)] {
            XCTAssertTrue(press(key))
            XCTAssertEqual(s.tool, tool, key)
        }
        XCTAssertTrue(press("Mod+a"))
        XCTAssertEqual(s.selection.count, 2)
        XCTAssertTrue(press("Mod+g"))
        XCTAssertNotNil(s.elements[0].group)
        XCTAssertTrue(press("Mod+Shift+g"))
        XCTAssertNil(s.elements[0].group)
        XCTAssertTrue(press("Mod+d"))
        XCTAssertEqual(s.elements.count, 4)
        XCTAssertTrue(press("Backspace"))
        XCTAssertEqual(s.elements.count, 2)
        XCTAssertTrue(press("Mod+z"))
        XCTAssertEqual(s.elements.count, 4)
        XCTAssertTrue(press("Mod+Shift+z"))
        XCTAssertEqual(s.elements.count, 2)
        s.setSelection(["a"])
        XCTAssertTrue(press("Mod+]") || press("]"))
        XCTAssertEqual(s.elements.last?.id, "a")
        XCTAssertTrue(press("?") || press("Shift+?"))
        XCTAssertEqual(asked, ["help"])
        XCTAssertFalse(press("Ctrl+p"), "Ctrl combinations are not ours")
        XCTAssertFalse(press("j"))
    }

    func testArrowsNudge() {
        XCTAssertFalse(press("ArrowLeft"))
        s.setSelection(["a"])
        XCTAssertTrue(press("ArrowRight"))
        XCTAssertTrue(press("Shift+ArrowDown"))
        XCTAssertEqual(s.getElement("a")?.x, 1)
        XCTAssertEqual(s.getElement("a")?.y, 10)
        XCTAssertFalse(press("Alt+ArrowDown"))
        XCTAssertFalse(press("ArrowDown", focus: .control), "a slider moves")
        XCTAssertEqual(s.getElement("a")?.y, 10)
    }

    func testEscapeGoesOutOneStepAtATime() {
        s.setTool(.pen)
        b.down(500, 500)
        b.move(560, 540)
        XCTAssertTrue(press("Alt+Escape"))
        XCTAssertNil(s.overlay.draft)
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.tool, .pen)
        XCTAssertTrue(press("Escape"))
        XCTAssertEqual(s.tool, .select)
        s.setSelection(["a"])
        XCTAssertTrue(press("Escape"))
        XCTAssertTrue(s.selection.isEmpty)
        s.setMode(.export)
        XCTAssertTrue(press("Escape"))
        XCTAssertEqual(s.mode, .board)
    }

    func testExportModeOnlyNavigates() {
        s.setSelection(["a"])
        s.setMode(.export)
        let before = s.elements
        XCTAssertFalse(press("p"))
        XCTAssertFalse(press("Backspace"))
        XCTAssertFalse(press("Mod+z"))
        XCTAssertFalse(press("ArrowLeft"))
        XCTAssertEqual(s.elements.map(\.id), before.map(\.id))
        XCTAssertEqual(s.getElement("a")?.x, 0)
        XCTAssertTrue(press("Mod+s"), "swallowed")
        XCTAssertTrue(press("Mod+o"))
        XCTAssertEqual(asked, [])
        let z = s.camera.z
        XCTAssertTrue(press("+") || press("Mod+=") || press("="))
        XCTAssertGreaterThan(s.camera.z, z)
    }

    func testEnterEditsText() {
        XCTAssertFalse(press("Enter"))
        s.setSelection(["a", "b"])
        XCTAssertFalse(press("Enter"))
        s.setSelection(["a"])
        XCTAssertFalse(press("Enter", focus: .control))
        XCTAssertTrue(press("Enter"))
        XCTAssertEqual(s.editingId, "a")
        for key in ["p", "Escape", "Backspace", "Mod+z", " "] { XCTAssertFalse(press(key), "typing: \(key)") }
        XCTAssertEqual(s.elements.count, 2)
    }

    func testTextFieldsKeepEveryKey() {
        s.setSelection(["a"])
        for key in ["p", "Escape", "Backspace", "Mod+a", "Mod+z", " ", "ArrowLeft"] { XCTAssertFalse(press(key, focus: .text)) }
        XCTAssertFalse(press(" ", focus: .control), "presses the button")
        // Delete works from a button, but not from a slider: that is about its value.
        for key in ["Backspace", "Delete"] {
            XCTAssertTrue(press(key, focus: .slider))
            XCTAssertEqual(s.elements.count, 2, key)
        }
        for key in ["ArrowLeft", "Home", " "] { XCTAssertFalse(press(key, focus: .slider)) }
        XCTAssertTrue(press("Backspace", focus: .control))
        XCTAssertEqual(s.elements.count, 1)
        XCTAssertTrue(press("p", focus: .control))
    }

    func testSpacePans() {
        XCTAssertTrue(press(" "))
        XCTAssertTrue(b.tools.spaceDown)
        XCTAssertEqual(b.tools.cursor.kind, .grab)
        keys.keyUp(like(" "))
        XCTAssertFalse(b.tools.spaceDown)
        press(" ")
        keys.windowLeft()
        XCTAssertFalse(b.tools.spaceDown)
    }

    func testHoldingATool() {
        s.setTool(.pen)
        Keymap.setHold(.toolEraser, true)
        XCTAssertTrue(press("e", code: "KeyE"))
        XCTAssertEqual(s.tool, .eraser)
        // Rubs something out while the key is down.
        b.down(-20, 40)
        b.move(150, 40)
        keys.keyUp(like("e", "KeyE"))
        XCTAssertEqual(s.tool, .eraser, "the stroke is finished first")
        b.up(150, 40)
        XCTAssertEqual(s.tool, .pen)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        // Picked for good meanwhile.
        press("e", code: "KeyE")
        press("r", code: "KeyR")
        keys.keyUp(like("e", "KeyE"))
        XCTAssertEqual(s.tool, .rect)
        press("e", code: "KeyE")
        keys.windowLeft()
        XCTAssertEqual(s.tool, .rect)
    }

    // MARK: Events

    private func event(_ type: NSEvent.EventType, _ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(
            with: type, location: .zero, modifierFlags: flags, timestamp: 1, windowNumber: b.nsWindow!.windowNumber, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
    }

    func testEventsOfTheWindow() throws {
        let window = try XCTUnwrap(b.nsWindow), canvas = try XCTUnwrap(b.canvas)
        window.makeFirstResponder(canvas)
        let p = try event(.keyDown, "p", 35)
        try XCTSkipIf(p.window !== window, "no window server")
        XCTAssertTrue(keys.take(p))
        XCTAssertEqual(s.tool, .pen)
        XCTAssertTrue(keys.take(try event(.keyDown, " ", 49)))
        XCTAssertTrue(b.tools.spaceDown)
        XCTAssertTrue(keys.take(try event(.keyUp, " ", 49)))
        XCTAssertFalse(b.tools.spaceDown)

        // A field in the same window has its keys.
        let field = NSTextField(frame: NSRect(x: 10, y: 10, width: 100, height: 22))
        canvas.addSubview(field)
        window.makeFirstResponder(field)
        XCTAssertEqual(ShortcutHandler.focus(window, canvas), .text)
        XCTAssertFalse(keys.take(try event(.keyDown, "e", 14)))
        XCTAssertEqual(s.tool, .pen)
        field.removeFromSuperview()

        // So has a slider reached with Tab, whichever one it is.
        s.setSelection(["a"])
        let slider = GraphSliderView(GraphFocus(), .slider("a"))
        canvas.addSubview(slider)
        window.makeFirstResponder(slider)
        XCTAssertEqual(ShortcutHandler.focus(window, canvas), .slider)
        XCTAssertTrue(keys.take(try event(.keyDown, "\u{7f}", 51)))
        XCTAssertEqual(s.elements.count, 2)
        slider.removeFromSuperview()

        // Text that is only read (the thinking summary) keeps the keys that scroll it, and Escape.
        let summary = NSTextView(frame: NSRect(x: 10, y: 10, width: 100, height: 60))
        canvas.addSubview(summary)
        window.makeFirstResponder(summary)
        XCTAssertEqual(ShortcutHandler.focus(window, canvas), .text)
        summary.isEditable = false
        XCTAssertEqual(ShortcutHandler.focus(window, canvas), .reading)
        s.setTool(.select)
        s.setSelection(["a"])
        let before = s.elements.map { Point($0.x, $0.y) }
        for (key, code) in [("\u{f700}", UInt16(126)), ("\u{f72c}", 116), (" ", 49), ("\u{1b}", 53)] { XCTAssertFalse(keys.take(try event(.keyDown, key, code))) }
        XCTAssertEqual(s.elements.map { Point($0.x, $0.y) }, before)
        XCTAssertEqual(s.selection, ["a"])
        XCTAssertTrue(keys.take(try event(.keyDown, "p", 35)))
        XCTAssertEqual(s.tool, .pen)
        summary.removeFromSuperview()

        // The board has the keys again when nobody has them.
        window.makeFirstResponder(nil)
        XCTAssertEqual(ShortcutHandler.focus(window, canvas), .board)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertTrue(window.firstResponder === canvas)

        // Shift works on a gesture without a move of the pointer.
        s.setTool(.rect)
        b.down(500, 300)
        b.move(600, 340)
        XCTAssertFalse(keys.take(try XCTUnwrap(NSEvent.keyEvent(
            with: .flagsChanged, location: .zero, modifierFlags: .shift, timestamp: 1, windowNumber: window.windowNumber, context: nil, characters: "",
            charactersIgnoringModifiers: "", isARepeat: false, keyCode: 56))))
        XCTAssertEqual(s.overlay.draft?.h, 100)
        b.up(600, 340)
    }

    func testADialogHasItsKeys() async throws {
        let window = try XCTUnwrap(b.nsWindow)
        window.makeFirstResponder(b.canvas)
        let answer = Task { await b.window.confirm(title: "Sure?", message: "", confirmLabel: "Yes", danger: false) }
        for _ in 0..<50 where !b.window.hasModal { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(b.window.hasModal)
        XCTAssertFalse(keys.take(try event(.keyDown, "p", 35)))
        XCTAssertEqual(s.tool, .select)
        answer.cancel()
        b.window.modals.last?.cancel()
        _ = await answer.value
    }

    private final class Item: NSObject, NSValidatedUserInterfaceItem {
        let action: Selector?
        let tag = 0
        init(action: Selector) { self.action = action }
    }

    func testEditMenu() throws {
        let canvas = try XCTUnwrap(b.canvas)
        func can(_ selector: Selector) -> Bool { canvas.validateUserInterfaceItem(Item(action: selector)) }
        func menu() -> [Bool] {
            [#selector(BoardCanvas.undo(_:)), #selector(BoardCanvas.redo(_:)), #selector(BoardCanvas.cut(_:)), #selector(BoardCanvas.copy(_:)), #selector(BoardCanvas.paste(_:)),
                #selector(BoardCanvas.delete(_:)), #selector(NSResponder.selectAll(_:))].map(can)
        }
        XCTAssertEqual(menu(), [false, false, false, false, true, false, true])
        canvas.selectAll(nil)
        XCTAssertEqual(menu(), [false, false, true, true, true, true, true])
        canvas.copy(nil)
        canvas.cut(nil)
        canvas.paste(nil)
        XCTAssertEqual(asked, ["copy", "cut", "paste"])
        canvas.delete(nil)
        XCTAssertTrue(s.elements.isEmpty)
        XCTAssertEqual(menu(), [true, false, false, false, true, false, false])
        canvas.undo(nil)
        XCTAssertEqual(s.elements.count, 2)
        XCTAssertTrue(can(#selector(BoardCanvas.redo(_:))))
        canvas.redo(nil)
        XCTAssertTrue(s.elements.isEmpty)
        canvas.undo(nil)
        canvas.selectAll(nil)
        s.setAccess(.view)
        XCTAssertEqual(menu(), [false, false, false, true, false, false, true])
        s.setAccess(.edit)
        s.setMode(.export)
        XCTAssertEqual(menu(), [false, false, false, false, false, false, false])
        // An action of another view is not ours.
        XCTAssertFalse(can(#selector(NSText.alignLeft(_:))))
    }

    func testMenusReachTheCanvas() throws {
        let window = try XCTUnwrap(b.nsWindow)
        window.makeFirstResponder(b.canvas)
        s.setSelection(["a"])
        XCTAssertTrue(window.firstResponder?.tryToPerform(#selector(BoardCanvas.delete(_:)), with: nil) ?? false)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
    }
}
