import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// A walk through the screens and the main actions of the real app, with a picture of each (Tools/e2e.sh -o <folder>
/// AppE2EWalkTests). Never copies or cuts: the clipboard is the user's.
@MainActor final class AppE2EWalkTests: XCTestCase {
    private var run: AppDriver.Run!
    private var api: Api { AppModel.shared.api }

    override func setUp() async throws {
        continueAfterFailure = false
        run = try AppDriver.run()
        try await AppDriver.fresh()
    }

    override func tearDown() async throws { if run != nil { try await AppDriver.fresh() } }

    /// The Command keys do what the menu bar would do now, though no menu was opened since: SwiftUI updates it only then.
    func testMenuKeys() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        await d.key("cmd+d")
        XCTAssertEqual(d.store.elements.count, 2)
        await d.key("cmd+a")
        XCTAssertEqual(d.store.selection.count, 2)
        await d.key("cmd+g")
        XCTAssertTrue(d.app.state.selection.canUngroup)
        await d.key("shift+cmd+g")
        XCTAssertFalse(d.app.state.selection.canUngroup)
        await d.key("shift+cmd+l")
        XCTAssertTrue(d.app.state.anyLocked)
        await d.key("cmd+z")
        XCTAssertFalse(d.app.state.anyLocked)
        // While a name is typed they are the field's, or nobody's.
        Task { [model = d.app.chromeModel] in await model.askRename() }
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(200)
        await d.type("abc")
        await d.key("cmd+a")
        await d.type("x")
        await d.key("cmd+d")
        await d.key("cmd+g")
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.count, 2)
        XCTAssertFalse(d.app.state.selection.canUngroup)
        await d.key("Escape")
        try await d.until("closed") { !d.model.hasModal }
        await d.settle(100)
        await d.key("cmd+d")
        XCTAssertEqual(d.store.elements.count, 4)
        // On the home page there is no board to change.
        await d.model.go(.home)
        try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
        await d.key("cmd+d")
        let e = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 1, windowNumber: d.window.windowNumber, context: nil, characters: "d",
            charactersIgnoringModifiers: "d", isARepeat: false, keyCode: 2))
        let start = CACurrentMediaTime()
        MenuKeys.refresh(for: e)
        XCTAssertLessThan(CACurrentMediaTime() - start, 0.05, "not felt while typing")
    }

    /// While a program on this Mac uses accessibility (as `AppDriver` does), an outline over a control takes its clicks
    /// unless it says `.allowsHitTesting(false)`.
    func testOutlinesLetClicksThrough() async throws {
        final class Pressed { var names: [String] = [] }
        let pressed = Pressed()
        func button(_ name: String) -> some View { Button { pressed.names.append(name) } label: { SwiftUI.Color.gray.frame(height: 24) }.buttonStyle(.plain).frame(width: 260) }
        let pieces: [(String, AnyView)] = [
            ("panel", AnyView(button("panel").padding(6).panelCard())),
            ("card", AnyView(Kit.Card { button("card") }.frame(width: 300))),
            ("notice", AnyView(NoticeBar(text: "", actionLabel: "A long label to press", action: { pressed.names.append("notice") }, onDismiss: {}))),
        ]
        let driver = try await AppDriver.open(.home)
        for (name, view) in pieces {
            let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 600, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = NSHostingView(rootView: view.frame(width: 600, height: 400))
            window.orderBack(nil)
            await driver.settle(120)
            await driver.click(Point(300, 200), in: window)
            try await driver.until("the press on \(name)", 3) { pressed.names.last == name }
            window.close()
        }
    }

    // MARK: drawing

    /// Each tool with its key, by mouse and pen; undo and redo with the keys and from the menu bar.
    func testTools() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        func last() -> ElementList.Element? { d.store.elements.last }
        let shapes: [(String, ToolId, ElementType)] = [("r", .rect, .rect), ("o", .ellipse, .ellipse), ("d", .diamond, .diamond), ("l", .line, .line), ("a", .arrow, .line)]
        for (i, (key, tool, type)) in shapes.enumerated() {
            await d.key(key)
            XCTAssertEqual(d.app.state.tool, tool)
            let x = 300.0 + Double(i) * 170
            await d.drag(Point(x, 160), Point(x + 130, 250))
            XCTAssertEqual(d.store.elements.count, i + 1, "\(tool)")
            XCTAssertEqual(last()?.type, type)
            XCTAssertEqual(d.app.state.tool, .select, "back to Select after \(tool)")
        }
        await d.key("p")
        await d.drag(AppDriver.wave(300, 330, 260))
        await d.key("m")
        XCTAssertEqual(d.app.state.tool, .highlighter)
        await d.drag(AppDriver.wave(620, 330, 260))
        await d.key("p")
        try await d.pen(AppDriver.pressed(AppDriver.wave(940, 330, 200)))
        await d.settle(300)
        XCTAssertEqual(d.store.elements.count, 8)
        XCTAssertEqual(last()?.type, .path)
        try await d.shoot("tools-dark")

        // The eraser takes what it touches: the first wave.
        await d.key("e")
        await d.drag(Point(290, 290), Point(570, 380))
        XCTAssertEqual(d.store.elements.count, 7)
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.count, 8)
        await d.key("shift+cmd+z")
        XCTAssertEqual(d.store.elements.count, 7)
        try await d.menuBar("Edit > Undo")
        XCTAssertEqual(d.store.elements.count, 8)
        try await d.menuBar("Edit > Redo")
        XCTAssertEqual(d.store.elements.count, 7)

        // Selecting, moving, duplicating, grouping, order, deleting.
        await d.key("v")
        await d.click(Point(300, 205))
        XCTAssertEqual(d.store.selection.count, 1)
        let before = d.store.elements[0].data.x
        await d.drag(Point(335, 160), Point(335, 460))
        XCTAssertEqual(d.store.elements[0].data.x, before)
        XCTAssertNotEqual(d.store.elements[0].data.y, 160)
        await d.key("cmd+d")
        XCTAssertEqual(d.store.elements.count, 8)
        await d.key("cmd+a")
        XCTAssertEqual(d.store.selection.count, 8)
        await d.key("cmd+g")
        XCTAssertTrue(d.app.state.selection.canUngroup)
        try await d.menuBar("Edit > Ungroup")
        XCTAssertFalse(d.app.state.selection.canUngroup)
        await d.key("Escape")
        XCTAssertTrue(d.store.selection.isEmpty)

        // The view: the hand, the wheel's menu, zoom.
        let camera = d.store.camera
        await d.key("h")
        await d.drag(Point(700, 600), Point(760, 640))
        XCTAssertEqual(d.store.camera.x, camera.x - 60 / camera.z, accuracy: 1)
        await d.key("cmd+=")
        XCTAssertGreaterThan(d.store.camera.z, camera.z)
        await d.key("cmd+0")
        XCTAssertEqual(d.store.camera.z, 1, accuracy: 0.001)
        let unfit = d.store.camera
        await d.key("!")
        await d.settle(400)
        XCTAssertNotEqual(d.store.camera, unfit, "fits")
        try await d.menuBar("View > Theme > Light")
        XCTAssertEqual(d.model.theme, .light)
        try await d.shoot("tools-light")
        await d.key("cmd+a")
        await d.key("Backspace")
        XCTAssertTrue(d.store.elements.isEmpty)
    }

    /// Scrolling moves and zooms the board; the pointer shows what a press would do.
    func testScrollAndPointer() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(500, 300), Point(700, 420))
        let start = d.store.camera
        try await d.scroll(Point(800, 600), dx: 30, dy: 50)
        XCTAssertEqual([d.store.camera.x - start.x, d.store.camera.y - start.y], [-30, -50])
        try await d.scroll(Point(800, 600), dx: -30, dy: -50)
        XCTAssertEqual(d.store.camera, start)
        let under = CameraMath.screenToWorld(d.store.camera, Point(800, 600))
        try await d.scroll(Point(800, 600), dy: 120, .maskCommand)
        XCTAssertGreaterThan(d.store.camera.z, 1)
        XCTAssertEqual(CameraMath.screenToWorld(d.store.camera, Point(800, 600)).x, under.x, accuracy: 0.5, "zooms about the pointer")
        await d.key("cmd+0")
        d.store.setCamera(start)
        var shown: [CursorKind?] = []
        for p in [Point(600, 360), Point(700, 420), Point(700, 360), Point(1000, 700)] {
            await d.move(p)
            shown.append(d.canvas.tools?.cursor.kind)
        }
        XCTAssertEqual(shown, [.move, .nwseResize, .ewResize, .default])
        for (key, kind) in [("p", CursorKind.crosshair), ("h", .grab), ("t", .text), ("e", .eraser)] {
            await d.key(key)
            await d.move(Point(900, 600))
            XCTAssertEqual(d.canvas.tools?.cursor.kind, kind, key)
            await d.move(Point(910, 600))
        }
    }

    /// A stroke is there from the first moment after the pen or the mouse lets go, in a window that is on the screen.
    func testStrokeStays() async throws {
        try TestRun.needsTheScreen()
        AppDriver.onScreen = true
        defer { AppDriver.onScreen = false }
        let d = try await AppDriver.open(.board(id: nil), size: NSSize(width: 900, height: 600))
        try await d.untilBoard()
        await d.settle(400)
        func ink(_ p: Point) -> Double {
            var picture: NSBitmapImageRep?, scale = 1.0
            // (A busy window server may hand out a picture with nothing in it; the window itself is never see-through.)
            for _ in 0..<5 {
                guard let image = BoardShotTests.image(of: d.window) else { continue }
                scale = Double(image.width) / d.window.frame.width
                picture = NSBitmapImageRep(cgImage: image)
                if picture?.colorAt(x: Int(450 * scale), y: Int(500 * scale))?.alphaComponent == 1 { break }
            }
            guard let bitmap = picture else { return -1 }
            var most = 0.0
            for y in -3...3 { most = max(most, Double(bitmap.colorAt(x: Int(p.x * scale), y: Int((p.y + Double(y)) * scale))?.usingColorSpace(.deviceRGB)?.brightnessComponent ?? 0)) }
            return most
        }
        let empty = ink(Point(450, 200))
        var log = "empty \(empty)\n"
        for (n, y) in [200.0, 300, 400].enumerated() {
            let line = stride(from: 300.0, through: 600, by: 6).map { Point($0, y) }
            await d.key("p")
            try await d.until("the pen", 3) { d.store.tool == .pen }
            if n == 1 { try await d.pen(AppDriver.pressed(line)) } else { await d.drag(line) }
            try await d.until("stroke \(n)", 3) { d.store.elements.count == n + 1 }
            var seen: [Double] = []
            for wait in [0, 10, 20, 40, 80, 160, 300] {
                try await Task.sleep(for: .milliseconds(wait))
                seen.append(ink(Point(450, y)))
            }
            log += "stroke \(n) \(seen)\n"
            XCTAssertGreaterThan(seen.min() ?? 0, empty + 0.3, "stroke \(n): \(seen); strokes on the board: \(d.store.elements.count), tool \(d.store.tool), dialog \(d.model.hasModal)")
            await d.settle(300)
        }
        AppDriver.keep("stroke.txt", Data(log.utf8))
        try await d.shoot("stroke-onscreen")
    }

    /// Solve up to its question (nothing is sent), and the Settings window.
    func testSolveAndSettings() async throws {
        try await AppDriver.signIn(AppDriver.run().users[0])
        for theme in [ThemeName.dark, .light] {
            let board = try await AppModel.shared.api.createBoard("Homework")
            let d = try await AppDriver.open(.board(id: board.id), theme: theme)
            try await d.untilBoard()
            d.store.setTheme(theme)
            await d.key("t")
            await d.click(Point(520, 300))
            try await d.until("the editor") { d.app.textEditor?.isEditing == true }
            await d.type("2x + 3 = 11")
            await d.key("Escape")
            await d.key("Escape")
            await d.key("s")
            XCTAssertEqual(d.app.state.tool, .solve)
            await d.drag(Point(480, 270), Point(760, 380))
            try await d.shoot("solve-\(theme.rawValue)", 600)
            AppDriver.keep("solve-controls.txt", Data(d.dump().utf8))
            await d.type("why?")
            XCTAssertEqual(d.store.elements.count, 1)
            XCTAssertEqual(d.app.state.tool, .solve, "the question has the keys")
            try await d.shoot("solve-typed-\(theme.rawValue)", 300)
            await d.close()
        }
        let home = try await AppDriver.open(.home)
        // AppKit keeps the place of the Settings window in the settings of whoever runs this.
        let key = "NSWindow Frame com_apple_SwiftUI_Settings_window", place = UserDefaults.standard.object(forKey: key)
        defer { UserDefaults.standard.set(place, forKey: key) }
        let before = Set(NSApp.windows.map(ObjectIdentifier.init))
        try await home.menuBar("QuickWB > Settings…")
        try await Task.sleep(for: .milliseconds(800))
        let settings = try XCTUnwrap(NSApp.windows.first { !before.contains(ObjectIdentifier($0)) && $0.isVisible })
        for look in [NSAppearance.Name.darkAqua, .aqua] {
            settings.appearance = NSAppearance(named: look)
            try await Task.sleep(for: .milliseconds(300))
            let image = try XCTUnwrap(BoardShotTests.image(of: settings))
            try AppDriver.keep("settings-\(look == .aqua ? "light" : "dark").png", image, settings)
        }
        settings.close()
    }

    // MARK: typing

    /// What is typed never runs a shortcut, and the keys come back to the board after it.
    func testTyping() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("t")
        await d.click(Point(420, 200))
        try await d.until("the editor") { d.app.textEditor?.isEditing == true }
        await d.type("prove hope 1\nvote")
        XCTAssertEqual(d.app.state.tool, .select)
        XCTAssertEqual(d.store.elements.count, 1)
        // The menu bar's Undo is the text's while it is typed.
        XCTAssertEqual(AppDriver.item(NSApp.mainMenu!, "Edit > Undo")?.isEnabled, true)
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.first?.text, "prove hope 1\nvote")
        XCTAssertTrue(d.window.firstResponder === d.canvas, "\(String(describing: d.window.firstResponder))")
        // Enter edits it again, Backspace there takes a letter, not the element.
        await d.key("Return")
        try await d.until("the editor again") { d.app.textEditor?.isEditing == true }
        await d.key("cmd+Right")
        await d.key("Backspace")
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.count, 1)

        // A label in a shape and a note.
        await d.key("r")
        await d.drag(Point(420, 330), Point(640, 430))
        await d.click(Point(530, 380), count: 2)
        try await d.until("the label") { d.app.textEditor?.isEditing == true }
        await d.type("label")
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.last?.text, "label")
        await d.key("n")
        await d.click(Point(820, 380))
        try await d.until("the note") { d.app.textEditor?.isEditing == true }
        await d.type("note $x^2$")
        await d.key("Escape")
        XCTAssertEqual(d.store.elements.last?.text, "note $x^2$")

        // The fields of the bars: the colour's text field, the search of a dialog.
        await d.key("?")
        try await d.until("the shortcuts") { d.model.hasModal }
        await d.settle(250)
        try await d.shoot("shortcuts-dark")
        await d.type("pen")
        await d.settle(150)
        try await d.shoot("shortcuts-search")
        await d.key("Escape")
        if d.model.hasModal { await d.key("Escape") }
        try await d.until("closed") { !d.model.hasModal }
        XCTAssertNotEqual(d.app.state.tool, .pen)
        await d.settle(100)
        XCTAssertTrue(d.window.firstResponder === d.canvas)
        try await d.shoot("typed-dark")
    }

    /// The equation field: opened with its button, typed in, back to the board.
    func testEquation() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("t")
        await d.click(Point(500, 300))
        try await d.until("the editor") { d.app.textEditor?.isEditing == true }
        await d.settle(300)
        AppDriver.keep("equation-controls.txt", Data(d.dump().utf8))
        try await d.shoot("text-bar-dark")
        try await d.press("Equation mode", role: "AXCheckBox")
        await d.settle(1500)
        try await d.shoot("equation-open-dark")
        await d.type("x^2")
        await d.key("Right")
        await d.type("+pe")
        await d.settle(400)
        try await d.shoot("equation-dark")
        XCTAssertEqual(d.app.state.tool, .select, "letters stay in the field")
        await d.key("Escape")
        await d.settle(300)
        if d.store.editingId != nil { await d.key("Escape") }
        await d.settle(600)
        try await d.shoot("equation-done-dark")
        XCTAssertEqual(d.store.elements.first?.text, "$$x^2+pe$$")
        XCTAssertTrue(d.window.firstResponder === d.canvas, "\(String(describing: d.window.firstResponder))")
    }

    // MARK: menus

    private func lines(_ menu: NSMenu?, _ indent: String = "") -> String {
        guard let menu else { return "no menu" }
        menu.delegate?.menuNeedsUpdate?(menu)
        menu.update()
        return menu.items.map { item in
            if item.isSeparatorItem { return indent + "---" }
            let keys = item.keyEquivalent.isEmpty ? "" : "   [\(item.keyEquivalentModifierMask.rawValue >> 16) \(item.keyEquivalent.debugDescription)]"
            let line = indent + (item.isEnabled ? "" : "(off) ") + (item.state == .on ? "* " : "") + item.title + keys
            return item.submenu.map { line + "\n" + lines($0, indent + "    ") } ?? line
        }.joined(separator: "\n")
    }

    func testMenus() async throws {
        let bar = NSApp.mainMenu!
        func on(_ path: String) -> Bool? { AppDriver.item(bar, path)?.isEnabled }
        // No window.
        AppDriver.keep("menubar-none.txt", Data(lines(bar).utf8))
        XCTAssertEqual(on("File > New Board"), true)
        // The home page.
        let home = try await AppDriver.open(.home)
        try await home.until("the page") { HomeModel.on(home.model)?.phase == .ready }
        await home.settle(300)
        AppDriver.keep("menubar-home.txt", Data(lines(bar).utf8))
        XCTAssertEqual(on("Arrange > Bring to Front"), false)
        XCTAssertEqual(on("Tools > Pen"), false)
        XCTAssertEqual(on("Edit > Duplicate"), false)
        await home.close()
        // A board.
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.settle(200)
        AppDriver.keep("menubar-board.txt", Data(lines(bar).utf8))
        XCTAssertEqual(on("Edit > Undo"), false)
        XCTAssertEqual(on("Edit > Clear Board…"), false)
        XCTAssertEqual(on("Tools > Pen"), true)
        try await d.menuBar("Tools > Rectangle")
        XCTAssertEqual(d.app.state.tool, .rect)
        await d.drag(Point(400, 300), Point(600, 420))
        await d.settle(150)
        XCTAssertEqual(on("Edit > Undo"), true)
        XCTAssertEqual(on("Arrange > Bring to Front"), true)
        await d.rightClick(Point(400, 360))
        try await d.until("the context menu") { d.menu != nil }
        AppDriver.keep("context-selection.txt", Data(lines(d.menu).utf8))
        try await d.choose("Lock")
        XCTAssertTrue(d.app.state.anyLocked)
        try await d.menuBar("Edit > Unlock All")
        XCTAssertFalse(d.app.state.anyLocked)
        await d.key("Escape")
        await d.rightClick(Point(900, 600))
        try await d.until("the context menu") { d.menu != nil }
        AppDriver.keep("context-board.txt", Data(lines(d.menu).utf8))
        FakeFront.menu = nil
        // Typing: nothing that would change the board behind the text.
        await d.key("t")
        await d.click(Point(700, 600))
        try await d.until("the editor") { d.app.textEditor?.isEditing == true }
        await d.type("ab")
        await d.settle(150)
        AppDriver.keep("menubar-typing.txt", Data(lines(bar).utf8))
        await d.key("Escape")
        // A dialog: nothing behind it.
        await d.key("?")
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(200)
        AppDriver.keep("menubar-dialog.txt", Data(lines(bar).utf8))
        XCTAssertEqual(on("Tools > Pen"), false)
        XCTAssertEqual(on("Edit > Clear Board…"), false)
        await d.key("Escape")
    }

    // MARK: how it looks

    private func fill(_ d: AppDriver) async throws {
        await d.key("r")
        await d.drag(Point(420, 180), Point(640, 290))
        await d.key("Escape")
        await d.key("t")
        await d.click(Point(700, 200))
        await d.type("Energy: $E = mc^2$")
        await d.key("Escape")
        await d.key("Escape")
    }

    /// The bars of a board in every size of the window, and in full screen.
    func testBoardSizes() async throws {
        try await AppDriver.signIn(run.users[0])
        let board = try await api.createBoard("Physics notes")
        _ = try await api.sharing.invite(board.id, run.users[1].username, .editor)
        let d = try await AppDriver.openBoard(.board(id: board.id))
        try await fill(d)
        for theme in ["Dark", "Light"] {
            try await d.menuBar("View > Theme > \(theme)")
            for (w, h) in [(1440, 900), (1100, 700), (900, 600), (720, 480)] {
                d.window.setContentSize(NSSize(width: w, height: h))
                await d.settle(200)
                await d.key("cmd+a")
                try await d.shoot("board-\(theme.lowercased())-\(w)")
                await d.key("Escape")
            }
            d.window.setContentSize(NSSize(width: 1440, height: 900))
            d.model.isFullScreen = true
            try await d.shoot("board-\(theme.lowercased())-fullscreen")
            d.model.isFullScreen = false
        }
        XCTAssertEqual(d.window.contentMinSize, WindowMetrics.minSize)
    }

    /// Dialogs and modes of a board.
    func testBoardDialogs() async throws {
        try await AppDriver.signIn(run.users[0])
        let board = try await api.createBoard("Physics notes")
        for theme in [ThemeName.dark, .light] {
            let d = try await AppDriver.openBoard(.board(id: board.id))
            d.app.store.setTheme(theme)
            if theme == .dark { try await fill(d) }
            await d.settle(300)
            d.app.chromeModel.share?()
            try await d.until("the share dialog") { d.model.hasModal }
            await d.settle(500)
            try await d.shoot("share-\(theme.rawValue)")
            await d.key("Escape")
            try await d.until("closed") { !d.model.hasModal }
            await d.key("?")
            try await d.until("the shortcuts") { d.model.hasModal }
            try await d.shoot("keys-\(theme.rawValue)", 400)
            d.model.closeModals()
            await d.key("cmd+e")
            try await d.until("export") { d.app.state.mode == .export }
            try await d.shoot("export-\(theme.rawValue)", 400)
            await d.key("Escape")
            try await d.until("the board") { d.app.state.mode == .board }
            await d.key("g")
            await d.settle(500)
            try await d.shoot("graph-\(theme.rawValue)")
            await d.key("Escape")
            await d.key("Escape")
            await d.key("p")
            try await d.shoot("pen-\(theme.rawValue)")
            await d.close()
        }
    }

    func testHomeLooks() async throws {
        try await AppDriver.signIn(run.users[0])
        for theme in [ThemeName.dark, .light] {
            Route.rememberView(.home, theme)
            let d = try await AppDriver.open(.home, theme: theme)
            try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
            try await d.shoot("home-\(theme.rawValue)", 900)
            d.window.setContentSize(NSSize(width: 720, height: 480))
            try await d.shoot("home-\(theme.rawValue)-720", 300)
            await d.close()
        }
    }

    /// Every section of the account page (alice is the server's admin).
    func testAccountLooks() async throws {
        try await AppDriver.signIn(run.users[0])
        for theme in [ThemeName.dark, .light] {
            let d = try await AppDriver.open(.account(section: nil), theme: theme)
            for section in ["profile", "security", "ai", "organizations", "connections", "admin", "danger"] {
                await d.model.go(.account(section: section))
                await d.settle(700)
                try await d.shoot("account-\(section)-\(theme.rawValue)")
            }
            await d.close()
        }
    }
}
