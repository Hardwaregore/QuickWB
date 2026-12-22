import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The shortcuts dialog (`rebinder` of src/ui/dialogs.ts, shortcutlist.ts) and the menu bar.
@MainActor final class ChromeKeysTests: XCTestCase {
    private typealias B = ChromeBench

    override func setUp() async throws {
        _ = B()
        Keymap.resetKeymap()
    }

    // MARK: rebinding

    private func key(_ key: String, _ code: String = "", meta: Bool = false, shift: Bool = false, repeat again: Bool = false) -> KeyLike {
        KeyLike(key: key, code: code, meta: meta, shift: shift, repeat: again)
    }

    func testRebinding() {
        let r = ShortcutRebinder()
        r.toggle(.toolPen)
        XCTAssertEqual(r.capturing, .toolPen)
        XCTAssertEqual(r.status, "Press the new shortcut for Pen. Escape cancels.")
        XCTAssertTrue(r.key(key("Shift", "ShiftLeft", shift: true)), "a modifier alone is waited on")
        XCTAssertEqual(r.capturing, .toolPen)
        XCTAssertTrue(r.key(key("j", "KeyJ", repeat: true)))
        XCTAssertEqual(r.capturing, .toolPen, "a key still held from before is not it")
        XCTAssertTrue(r.key(key("j", "KeyJ")))
        XCTAssertNil(r.capturing)
        XCTAssertEqual(Keymap.bindingsOf(.toolPen), ["J"])
        XCTAssertEqual(r.status, "Pen is now J.")
        r.reset(.toolPen)
        XCTAssertEqual(Keymap.bindingsOf(.toolPen), ["P"])
        XCTAssertEqual(r.status, "Pen is back to P.")
    }

    func testEscapeAndTab() {
        let r = ShortcutRebinder()
        XCTAssertFalse(r.key(key("Escape", "Escape")), "nothing to cancel: Escape closes the dialog")
        r.toggle(.undo)
        XCTAssertTrue(r.key(key("Escape", "Escape")))
        XCTAssertEqual(r.status, "Nothing changed.")
        r.toggle(.undo)
        XCTAssertFalse(r.key(key("Tab", "Tab")), "Tab moves on")
        XCTAssertNil(r.capturing)
        r.toggle(.undo)
        r.toggle(.undo)
        XCTAssertNil(r.capturing, "a second press gives up")
        XCTAssertFalse(Keymap.keymapChanged())
    }

    func testKeysInUse() {
        let r = ShortcutRebinder()
        r.toggle(.toolPen)
        XCTAssertTrue(r.key(key("h", "KeyH")))
        XCTAssertEqual(r.conflict, ShortcutRebinder.Conflict(id: .toolPen, binding: "H", other: .toolHand))
        XCTAssertEqual(r.status, "H is used by Pan. Reassign it to Pen?")
        XCTAssertEqual(Keymap.bindingsOf(.toolPen), ["P"])
        XCTAssertTrue(r.key(key("Escape", "Escape")))
        XCTAssertNil(r.conflict)
        r.toggle(.toolPen)
        _ = r.key(key("h", "KeyH"))
        r.reassign()
        XCTAssertEqual(Keymap.bindingsOf(.toolPen), ["H"])
        XCTAssertEqual(Keymap.bindingsOf(.toolHand), [])
        XCTAssertEqual(r.status, "Pen is now H. Pan now has no shortcut.")
        r.reset(.toolHand)
        XCTAssertEqual(r.status, "Pan is back to H. Taken back from Pen.")
        r.resetAll()
        XCTAssertFalse(Keymap.keymapChanged())
        // One of two keys is taken away.
        r.toggle(.toolPen)
        _ = r.key(key("z", "KeyZ", meta: true, shift: true))
        r.reassign()
        XCTAssertEqual(r.status, "Pen is now ⇧⌘Z. Redo keeps ⌘Y.")
        r.resetAll()
    }

    func testRefusedKeys() {
        let r = ShortcutRebinder()
        r.toggle(.toolPen)
        _ = r.key(key("c", "KeyC", meta: true))
        XCTAssertEqual(r.capturing, .toolPen)
        XCTAssertTrue(r.status.hasSuffix(" Press other keys, or Escape to cancel."), r.status)
        XCTAssertFalse(Keymap.keymapChanged())
    }

    func testHold() {
        let r = ShortcutRebinder()
        r.toggleHold(.toolEraser)
        XCTAssertTrue(Keymap.isHold(.toolEraser))
        XCTAssertEqual(r.status, "Eraser is active while its key is held. The tool from before returns on release.")
        r.toggleHold(.toolEraser)
        XCTAssertFalse(Keymap.isHold(.toolEraser))
        XCTAssertEqual(ShortcutRebinder.rowLabel(.handwritingToLatex, capturing: false), "Change shortcut for Turn handwriting into LaTeX, now not set")
    }

    func testListAndCaps() {
        XCTAssertEqual(ShortcutList.shortcuts.count, Keymap.commands.count + 7)
        XCTAssertEqual(Set(ShortcutList.shortcuts.map(\.id)).count, ShortcutList.shortcuts.count)
        XCTAssertEqual(ShortcutList.label(.lock), "Lock selection")
        XCTAssertEqual(ShortcutList.caps("Mod+Shift+Z / Mod+Y"), [["⇧", "⌘", "Z"], ["⌘", "Y"]])
        XCTAssertEqual(ShortcutList.caps("Mod++"), [["⌘", "+"]])
        XCTAssertEqual(ShortcutList.caps("+"), [["+"]])
        XCTAssertEqual(ShortcutList.caps("Arrow keys"), [["Arrow keys"]])
        XCTAssertEqual(ShortcutList.caps(""), [])
        XCTAssertEqual(ShortcutList.caps("Delete / Backspace / Mod+Enter"), [["⌦"], ["⌫"], ["⌘", "Return"]], "as the keys of a Mac are named")
        XCTAssertTrue(ShortcutsView.navigationText(.auto).hasPrefix("A mouse wheel zooms, a trackpad scroll pans"))
    }

    /// The dialog stays inside its window, also in the smallest one.
    func testTheDialogFitsItsWindow() {
        XCTAssertEqual(ShortcutsView.size(in: WindowMetrics.minSize), NSSize(width: 680, height: 408))
        XCTAssertEqual(ShortcutsView.size(in: NSSize(width: 1440, height: 900)), NSSize(width: 760, height: 720))
    }

    func testTheDialogOpensOnce() {
        let b = B()
        ShortcutsView.show(in: b.window)
        ShortcutsView.show(in: b.window)
        XCTAssertEqual(b.window.modals.count, 1)
        b.window.closeModals()
    }

    // MARK: menu bar

    private func bar(_ b: B, text: Bool = false) -> MenuBar { MenuBar(window: b.window, app: b.window.hasModal ? nil : b.app, text: text) }

    func testEditWhileTextIsRead() throws {
        let text = NSTextView(), watch = ChromeWatch.shared
        defer { watch.focused(nil) }
        watch.focused(text)
        XCTAssertTrue(watch.textFocused && !watch.textRead)
        text.isEditable = false
        watch.focused(text)
        XCTAssertTrue(!watch.textFocused && watch.textRead)
        // Undo and Delete are the board's, Copy the text's: it is enabled with nothing selected on the board.
        let b = B([B.shape("a")])
        b.store.removeElements(["a"])
        b.store.commit()
        var bar = self.bar(b)
        XCTAssertFalse(try XCTUnwrap(all(bar).first { $0.id == "copy" }).enabled)
        bar.reading = true
        XCTAssertTrue(try XCTUnwrap(all(bar).first { $0.id == "copy" }).enabled)
        try XCTUnwrap(all(bar).first { $0.id == "undo" }).run()
        XCTAssertEqual(b.store.elements.count, 1)
    }

    private func all(_ bar: MenuBar) -> [BarItem] {
        func flat(_ items: [BarItem]) -> [BarItem] { items.flatMap { item in if case .submenu(let more) = item.kind { [item] + flat(more) } else { [item] } } }
        return flat(bar.file().flatMap { $0 } + bar.edit().flatMap { $0 } + bar.insert() + bar.arrange() + bar.tools() + bar.view() + bar.help {} + bar.account())
    }

    private func enabled(_ items: [BarItem]) -> [String] {
        items.filter { if case .separator = $0.kind { false } else { $0.enabled } }.map(\.title)
    }

    private func run(_ items: [BarItem], _ title: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let item = items.first(where: { $0.title == title }) else { return XCTFail("no \(title)", file: file, line: line) }
        XCTAssertTrue(item.enabled, title, file: file, line: line)
        item.run()
    }

    func testEveryCommandIsInTheMenuBar() {
        let ids = Set(all(bar(B())).map(\.id))
        for command in CommandId.allCases { XCTAssertTrue(ids.contains(command.rawValue), "\(command)") }
    }

    func testNoPlainKeysAndNoKeyTwice() {
        let b = B([B.shape("a")])
        for text in [false, true] {
            let keys = all(bar(b, text: text)).compactMap(\.binding)
            XCTAssertTrue(keys.allSatisfy { $0.hasPrefix("Mod+") }, "\(keys)")
            XCTAssertEqual(Set(keys).count, keys.count, "\(keys.sorted())")
        }
    }

    func testMenuOfAnEmptyBoard() {
        let b = B()
        let bar = bar(b)
        XCTAssertEqual(enabled(bar.edit().flatMap { $0 }), ["Paste"])
        XCTAssertEqual(enabled(bar.insert()), ["Image, PDF or File…", "Graph"])
        XCTAssertEqual(enabled(bar.arrange()), [])
        XCTAssertEqual(enabled(bar.file().flatMap { $0 }), ["New Board", "New Window", "Home", "Open Board File…", "Open Link…", "Close", "Save Board File…", "Import Boards…", "Export PNG / PDF…"])
        b.model.rename = { _ in }
        b.model.share = {}
        XCTAssertTrue(enabled(bar.file().flatMap { $0 }).contains("Share…"))
    }

    func testMenuOfASelection() throws {
        let b = B([B.shape("a"), B.shape("b", x: 200), try B.path("p", x: 400)])
        XCTAssertEqual(enabled(bar(b).edit().flatMap { $0 }), ["Paste", "Select All", "Clear Board…"])
        run(bar(b).edit().flatMap { $0 }, "Select All")
        XCTAssertEqual(b.store.selection.count, 3)
        run(bar(b).edit().flatMap { $0 }, "Group")
        XCTAssertEqual(Set(b.store.elements.map(\.group)).count, 1)
        run(bar(b).edit().flatMap { $0 }, "Ungroup")
        b.store.setSelection(["a"])
        XCTAssertFalse(enabled(bar(b).edit().flatMap { $0 }).contains("Group"))
        run(bar(b).arrange(), "Bring to Front")
        XCTAssertEqual(b.store.elements.map(\.id), ["b", "p", "a"])
        run(bar(b).edit().flatMap { $0 }, "Undo")
        XCTAssertEqual(b.store.elements.map(\.id), ["a", "b", "p"])
        b.store.setSelection(["a"])
        run(bar(b).edit().flatMap { $0 }, "Edit Text")
        XCTAssertEqual(b.store.editingId, "a")
        // A command finishes the text first.
        run(bar(b, text: true).insert(), "Graph")
        XCTAssertNil(b.store.editingId)
        XCTAssertEqual(b.store.elements.map(\.type).last, .graph)
        b.store.setSelection(["p"])
        XCTAssertTrue(enabled(bar(b).edit().flatMap { $0 }).contains("Turn Handwriting into LaTeX"))
        run(bar(b).edit().flatMap { $0 }, "Lock")
        run(bar(b).edit().flatMap { $0 }, "Unlock All")
        XCTAssertFalse(b.store.elements.contains { $0.locked })
    }

    func testMenuWhileTypingBelongsToTheText() {
        let b = B([B.shape("a", text: "x")])
        Keymap.saveOverrides(Keymap.assignBinding([:], .undo, "Mod+U"))
        XCTAssertEqual(bar(b).edit().flatMap { $0 }.first { $0.title == "Undo" }?.binding, "Mod+U")
        let edit = bar(b, text: true).edit().flatMap { $0 }
        for (title, keys) in [("Undo", "Mod+Z"), ("Redo", "Mod+Shift+Z"), ("Cut", "Mod+X"), ("Copy", "Mod+C"), ("Paste", "Mod+V"), ("Select All", "Mod+A")] {
            let item = edit.first { $0.title == title }
            XCTAssertEqual(item?.binding, keys)
            XCTAssertEqual(item?.enabled, true, title)
        }
        XCTAssertNil(edit.first { $0.title == "Duplicate" }?.binding, "not while typing")
        XCTAssertNotNil(bar(b, text: true).file().flatMap { $0 }.first { $0.title == "Save Board File…" }?.binding)
        Keymap.resetKeymap()
    }

    func testMenuOfViewersExportsAndDialogs() {
        let b = B([B.shape("a")])
        b.store.setSelection(["a"])
        b.store.setAccess(.view)
        XCTAssertEqual(enabled(bar(b).edit().flatMap { $0 }), ["Copy", "Select All"])
        XCTAssertEqual(enabled(bar(b).tools()), ["Select", "Pan"])
        XCTAssertEqual(enabled(bar(b).insert() + bar(b).arrange()), [])
        b.store.setAccess(.edit)
        b.store.setMode(.export)
        XCTAssertEqual(enabled(bar(b).edit().flatMap { $0 } + bar(b).tools() + bar(b).insert()), [])
        XCTAssertTrue(enabled(bar(b).view()).contains("Zoom In"))
        XCTAssertFalse(enabled(bar(b).file().flatMap { $0 }).contains("Export PNG / PDF…"))
        b.store.setMode(.board)
        ShortcutsView.show(in: b.window)
        XCTAssertFalse(enabled(bar(b).tools()).contains("Pen"))
        XCTAssertFalse(enabled(bar(b).file().flatMap { $0 }).contains("New Board"))
        XCTAssertEqual(enabled(bar(b).file().flatMap { $0 }), ["New Window", "Close"])
        b.window.closeModals()
    }

    func testToolsMenu() {
        let b = B()
        XCTAssertEqual(bar(b).tools().filter { if case .separator = $0.kind { false } else { true } }.count, ToolId.allCases.count + 1)
        XCTAssertNotNil(bar(b).tools().first { $0.title == "Solve" }?.help, "why it cannot be used")
        run(bar(b).tools(), "Eraser")
        XCTAssertEqual(b.store.tool, .eraser)
        guard case .toggle(true)? = bar(b).tools().first(where: { $0.title == "Eraser" })?.kind else { return XCTFail() }
        run(bar(b).tools(), "Keep Tool Active")
        XCTAssertTrue(b.store.toolLocked)
        // A tool that is held needs its key itself.
        Keymap.saveOverrides(Keymap.assignBinding([:], .toolEraser, "Mod+J"))
        XCTAssertEqual(MenuBar.binding(.toolEraser), "Mod+J")
        Keymap.setHold(.toolEraser, true)
        XCTAssertNil(MenuBar.binding(.toolEraser))
        Keymap.resetKeymap()
    }

    func testMenuWithoutABoard() {
        _ = B()
        let none = MenuBar(window: nil, app: nil, text: false)
        XCTAssertEqual(enabled(none.tools() + none.insert() + none.arrange()), [])
        XCTAssertEqual(none.edit().flatMap { $0 }.first { $0.title == "Paste" }?.enabled, true, "for the page in front")
        XCTAssertEqual(enabled(none.view()), ["Theme", "Scroll Wheel"])
        let home = WindowModel(route: .home)
        let bar = MenuBar(window: home, app: nil, text: false)
        XCTAssertFalse(enabled(bar.file().flatMap { $0 }).contains("Home"))
        guard case .submenu(let themes)? = bar.view().first(where: { $0.title == "Theme" })?.kind else { return XCTFail() }
        run(themes, "Dark")
        XCTAssertEqual(home.theme, .dark)
        run(themes, "Light")
        XCTAssertEqual(home.theme, .light)
    }

    func testBindingsBecomeKeyEquivalents() {
        func shown(_ binding: String?) -> KeyboardShortcut? { BarItem(id: "", binding: binding).shortcut }
        XCTAssertEqual(shown("Mod+Shift+Z")?.key, KeyEquivalent("z"))
        XCTAssertEqual(shown("Mod+Shift+Z")?.modifiers, [.command, .shift])
        XCTAssertEqual(shown("Mod+=")?.key, KeyEquivalent("="))
        XCTAssertEqual(shown("Mod+Delete")?.modifiers, .command)
        XCTAssertNil(shown("P"))
        XCTAssertNil(shown("Shift+1"))
        XCTAssertNil(shown(nil))
    }

    /// The same content as AppKit shows it.
    func testAsAnAppKitMenu() throws {
        let b = B([B.shape("a")])
        b.store.setSelection(["a"])
        b.store.setTool(.select)
        let bar = bar(b)
        let menu = NSHostingMenu(rootView: BarItems(items: bar.edit().flatMap { $0 } + bar.tools() + bar.view()))
        menu.update()
        func item(_ title: String) throws -> NSMenuItem { try XCTUnwrap(menu.items.first { $0.title == title }, title) }
        XCTAssertEqual(try item("Duplicate").keyEquivalent, "d")
        XCTAssertEqual(try item("Duplicate").keyEquivalentModifierMask, .command)
        XCTAssertEqual(try item("Redo").keyEquivalentModifierMask, [.command, .shift])
        XCTAssertEqual(try item("Pen").keyEquivalent, "", "P stays the board's")
        XCTAssertEqual(try item("Select").state, .on)
        XCTAssertEqual(try item("Pen").state, .off)
        XCTAssertTrue(try item("Lock").isEnabled)
        XCTAssertFalse(try item("Group").isEnabled)
        XCTAssertEqual(try item("Theme").submenu?.items.map(\.title), ["Light", "Dark"])
        XCTAssertEqual(try item("Zoom In").keyEquivalent, "=")
        XCTAssertTrue(menu.items.contains(\.isSeparatorItem, true))
    }
}

private extension [NSMenuItem] {
    func contains(_ key: KeyPath<NSMenuItem, Bool>, _ value: Bool) -> Bool { contains { $0[keyPath: key] == value } }
}
