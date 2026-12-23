import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The cards around the board and what is in them: src/ui/*.ts and the layout rules of src/styles.css.
@MainActor final class ChromeTests: XCTestCase {
    private typealias B = ChromeBench

    // MARK: layout (tests/ui.test.ts "layout helpers", placeCard of stylepanel.ts)

    func testFreeRects() {
        XCTAssertTrue(ScreenLayout.rectsOverlap(Rect(x: 0, y: 0, w: 10, h: 10), Rect(x: 5, y: 5, w: 10, h: 10)))
        XCTAssertFalse(ScreenLayout.rectsOverlap(Rect(x: 0, y: 0, w: 10, h: 10), Rect(x: 10, y: 0, w: 10, h: 10)))
        let vp = Viewport(w: 844, h: 390)
        XCTAssertEqual(ScreenLayout.largestFreeRect(vp, Rect(x: 596, y: 12, w: 236, h: 256), 16), Rect(x: 0, y: 0, w: 580, h: 390))
        XCTAssertEqual(ScreenLayout.largestFreeRect(Viewport(w: 390, h: 844), Rect(x: 12, y: 640, w: 366, h: 192), 16), Rect(x: 0, y: 0, w: 390, h: 624))
        XCTAssertEqual(ScreenLayout.largestFreeRect(Viewport(w: 1024, h: 700), Rect(x: 266, y: 12, w: 492, h: 124), 16), Rect(x: 0, y: 152, w: 1024, h: 548))
        XCTAssertEqual(ScreenLayout.largestFreeRect(vp, nil), Rect(x: 0, y: 0, w: 844, h: 390))
        XCTAssertEqual(ScreenLayout.largestFreeRect(vp, Rect(x: 900, y: 0, w: 10, h: 10)), Rect(x: 0, y: 0, w: 844, h: 390))
    }

    func testCameraFitsTheRectBesideTheBar() {
        let area = Rect(x: 0, y: 152, w: 1024, h: 548)
        for scale in [1e-9, 1, 1e9] {
            let rect = Rect(x: 5 * scale, y: -3 * scale, w: 40 * scale, h: 20 * scale)
            let s = CameraMath.worldRectToScreen(ScreenLayout.cameraFittingRect(rect, area, 40), rect)
            XCTAssertGreaterThanOrEqual(s.y, area.y + 40 - 1e-6)
            XCTAssertLessThanOrEqual(s.y + s.h, area.y + area.h - 40 + 1e-6)
            XCTAssertEqual(s.x + s.w / 2, area.x + area.w / 2, accuracy: 1e-6)
            XCTAssertEqual(s.y + s.h / 2, area.y + area.h / 2, accuracy: 1e-6)
        }
    }

    func testStylePanelKeepsClearOfTheText() {
        func place(_ text: Rect?, h: Double = 400) -> ScreenLayout.CardPlace {
            ScreenLayout.placeCard(Viewport(w: 1200, h: 800), card: Viewport(w: 236, h: h), text: text, gap: 12, top: 52, bottomLeft: 744, bottomRight: 788)
        }
        let left = ScreenLayout.CardPlace(x: 12, y: 52, maxHeight: 692)
        XCTAssertEqual(place(nil), left)
        XCTAssertEqual(place(Rect(x: 400, y: 200, w: 300, h: 40)), left, "text beside it")
        XCTAssertEqual(place(Rect(x: 100, y: 600, w: 300, h: 40)), left, "text under it")
        XCTAssertEqual(place(Rect(x: 100, y: 100, w: 300, h: 40)), ScreenLayout.CardPlace(x: 952, y: 52, maxHeight: 736), "to the right")
        XCTAssertEqual(place(Rect(x: 100, y: 100, w: 1000, h: 40)), ScreenLayout.CardPlace(x: 12, y: 148, maxHeight: 596), "below text across the window")
        XCTAssertEqual(place(Rect(x: 60, y: 100, w: 1000, h: 640)).x, 952, "covers less at the right")
        XCTAssertEqual(ScreenLayout.placeCard(Viewport(w: 720, h: 200), card: Viewport(w: 236, h: 400), text: nil, gap: 12, top: 52, bottomLeft: 144, bottomRight: 188).maxHeight, 120)
    }

    func testWhatShowsAtEachWidth() {
        let wide = ChromeRules(width: 1440, height: 900, leading: 90), small = ChromeRules(width: 720, height: 480, leading: 90)
        XCTAssertTrue(wide.showsName && wide.showsShareLabel && wide.showsPeople)
        XCTAssertEqual(wide.nameWidth, 200)
        XCTAssertEqual(wide.exportBar, .row)
        XCTAssertFalse(small.showsName || small.showsShareLabel || small.showsPeople)
        XCTAssertEqual(small.exportBar, .column)
        XCTAssertEqual(ChromeRules(width: 1200, height: 700, leading: 90).exportBar, .rows)
        XCTAssertEqual(ChromeRules(width: 1210, height: 700, leading: 90).exportBar, .row)
        XCTAssertFalse(ChromeRules(width: 1050, height: 700, leading: 90).showsName)
        XCTAssertTrue(ChromeRules(width: 1050, height: 700, leading: 12).showsName, "full screen: no traffic lights")
    }

    func testToolbarIsCentredUntilSomethingIsInTheWay() {
        XCTAssertEqual(TopRow.middle(width: 1440, from: 300, to: 1300, ideal: 500).x, 470)
        XCTAssertEqual(TopRow.middle(width: 1000, from: 300, to: 900, ideal: 500).x, 300, "pushed by the name")
        XCTAssertEqual(TopRow.middle(width: 1000, from: 150, to: 720, ideal: 500).x, 220, "pushed by Share")
        let tight = TopRow.middle(width: 720, from: 200, to: 600, ideal: 500)
        XCTAssertEqual(tight.x, 200)
        XCTAssertEqual(tight.width, 400)
    }

    // MARK: toolbar

    func testToolbarItems() {
        XCTAssertEqual(ToolbarView.items(readOnly: true), [[.tool(.select), .tool(.hand)]])
        let all = ToolbarView.items(readOnly: false).flatMap { $0 }
        XCTAssertEqual(all.count, 13)
        // Every tool is there, by itself or in a group.
        let tools = all.flatMap { item -> [ToolId] in
            switch item {
            case .tool(let tool): [tool]
            case .group(let group): group.tools
            default: []
            }
        }
        XCTAssertEqual(Set(tools), Set(ToolId.allCases))
        XCTAssertEqual(tools.count, ToolId.allCases.count)
    }

    func testToolGroups() {
        let b = B()
        b.model.press(.shapes)
        XCTAssertEqual(b.store.tool, .rect)
        XCTAssertEqual(b.model.openGroup, .shapes)
        b.actions.setTool(.diamond)
        b.model.follow(.diamond)
        b.model.press(.shapes)
        XCTAssertNil(b.model.openGroup, "a second click hides them")
        b.model.press(.lines)
        XCTAssertEqual(b.store.tool, .arrow)
        b.model.press(.shapes)
        XCTAssertEqual(b.store.tool, .diamond, "the shape used last")
        XCTAssertEqual(b.model.openGroup, .shapes)
        b.model.press(.pens)
        XCTAssertEqual(b.store.tool, .pen)
        XCTAssertEqual(ToolGroup.pens.tools, [.pen, .pencil])
        b.actions.setTool(.pencil)
        b.model.follow(.pencil)
        b.model.press(.lines)
        b.model.press(.pens)
        XCTAssertEqual(b.store.tool, .pencil, "the pen used last")
    }

    func testTooltipsFollowTheBindings() {
        _ = B()
        XCTAssertEqual(KeyText.liveTip("Pen", .toolPen), "Pen (P)")
        let before = ChromeWatch.shared.keys
        Keymap.saveOverrides(Keymap.assignBinding([:], .toolPen, "Mod+K"))
        XCTAssertGreaterThan(ChromeWatch.shared.keys, before)
        XCTAssertEqual(KeyText.liveTip("Pen", .toolPen), "Pen (⌘K)")
        Keymap.resetKeymap()
        // A view that reads the tooltip is told.
        let told = expectation(description: "told")
        withObservationTracking { _ = KeyText.liveTip("Pen", .toolPen) } onChange: { told.fulfill() }
        Keymap.saveOverrides([.toolPen: []])
        wait(for: [told], timeout: 0)
        XCTAssertEqual(KeyText.liveTip("Pen", .toolPen), "Pen")
        Keymap.resetKeymap()
    }

    // MARK: main menu

    func testMainMenu() {
        let b = B()
        XCTAssertEqual(MainMenu.entries(b.app).chromeText, [
            "Home — all boards", "-", "Open…", "Save to file", "Export PNG / PDF…", "Insert file…", "Insert graph", "Keep tool active", "-", "Select all!",
            "Unlock all!", "Zoom to fit!", "Clear board!", "-", "Dark theme", "Scroll wheel: Automatic >", "Solve settings…", "Keyboard shortcuts",
        ])
        b.store.setTheme(.dark)
        b.store.setToolLocked(true)
        var locked = B.shape("a")
        locked = ChromeLock.locked(locked)
        b.store.addElements([locked])
        b.app.accountMenu = { [.item("Sign out") {}] }
        let text = MainMenu.entries(b.app).chromeText
        XCTAssertTrue(text.contains("Light theme"))
        XCTAssertTrue(text.contains("x Keep tool active"))
        XCTAssertTrue(text.contains("Unlock all") && text.contains("Clear board") && text.contains("Zoom to fit"))
        XCTAssertEqual(text.suffix(2), ["-", "Sign out"])
        MainMenu.entries(b.app).chromeRun("Light theme")
        XCTAssertEqual(b.store.theme, .light)
    }

    func testMainMenuOfViewersAndGuests() {
        let b = B([B.shape("a")], linkGuest: true)
        b.store.setAccess(.view)
        XCTAssertEqual(MainMenu.entries(b.app).chromeText, [
            "Save to file", "Export PNG / PDF…", "-", "Select all", "Zoom to fit", "-", "Dark theme", "Scroll wheel: Automatic >", "Solve settings…", "Keyboard shortcuts",
        ])
    }

    func testScrollWheelSetting() {
        _ = B()
        XCTAssertEqual(MainMenu.wheelEntries().chromeText.first, "# Scroll wheel")
        let labels = AppPrefs.wheelModes.map(\.label)
        MainMenu.wheelEntries().chromeRun(labels[1])
        XCTAssertEqual(AppPrefs.wheelMode(), AppPrefs.wheelModes[1].mode)
        XCTAssertEqual(ChromeWatch.shared.wheelMode, AppPrefs.wheelModes[1].mode)
        XCTAssertEqual(MainMenu.wheelEntries().chromeText[2], "x \(labels[1])")
        ChromeWatch.shared.setWheelMode(.auto)
    }

    func testZoomMenu() {
        let b = B([B.shape("a", w: 400, h: 300)])
        let entries = ZoomControlsView.menu(b.app)
        entries.chromeRun("200%")
        XCTAssertEqual(b.store.camera.z, 2, accuracy: 1e-9)
        // Around the middle of the window.
        XCTAssertEqual(CameraMath.screenToWorld(b.store.camera, Point(600, 400)).x, 600, accuracy: 1e-9)
        ZoomControlsView.menu(b.app).chromeRun("Zoom to fit")
        XCTAssertNotEqual(b.store.camera.z, 2)
    }

    // MARK: context menu (src/ui/contextmenu.ts)

    func testContextMenuOverTheEmptyBoard() {
        let b = B([B.shape("a")])
        b.store.setSelection(["a"])
        let entries = ContextMenu.entries(b.app, at: Point(700, 500))
        XCTAssertEqual(entries.chromeText, ["Paste", "-", "Select all"])
        XCTAssertTrue(b.store.selection.isEmpty, "a click beside the selection drops it")
    }

    func testContextMenuOverAnElement() {
        let b = B([B.shape("a") { $0.fill = "#ffc9c9" }, B.shape("b", x: 300) { $0.fill = "#ffc9c9" }])
        b.actions.setTool(.pen)
        let entries = ContextMenu.entries(b.app, at: Point(50, 30))
        XCTAssertEqual(b.store.selection, ["a"])
        XCTAssertEqual(b.store.tool, .select)
        XCTAssertEqual(entries.chromeText, [
            "Cut", "Copy", "Paste", "Duplicate", "Lock", "Solve selection", "-", "Bring to front", "Bring forward", "Send backward", "Send to back", "-", "Select all", "Delete",
        ])
        entries.chromeRun("Bring to front")
        XCTAssertEqual(b.store.elements.map(\.id), ["b", "a"])
        entries.chromeRun("Lock")
        XCTAssertTrue(b.store.getElement("a")!.locked)
        // Now only the lock can be taken off it.
        let locked = ContextMenu.entries(b.app, at: Point(50, 30))
        XCTAssertEqual(locked.chromeText, ["Unlock", "-", "Paste", "Select all"])
        locked.chromeRun("Unlock")
        XCTAssertFalse(b.store.getElement("a")!.locked)
    }

    func testContextMenuOfAGroupAndHandwriting() throws {
        let b = B([try B.path("p1"), try B.path("p2", x: 100), B.shape("a", x: 300)])
        b.store.setSelection(["p1", "p2"])
        // Between the two strokes, inside the frame of the selection.
        var entries = ContextMenu.entries(b.app, at: Point(70, 10))
        XCTAssertEqual(b.store.selection.count, 2, "still selected")
        XCTAssertTrue(entries.chromeText.contains("Group"))
        XCTAssertFalse(entries.chromeText.contains("Ungroup"))
        XCTAssertTrue(entries.chromeText.contains(Handwriting.handwritingLabel))
        b.actions.handwritingUnavailableReason = { "Sign in first." }
        entries = ContextMenu.entries(b.app, at: Point(70, 10))
        XCTAssertTrue(entries.chromeText.contains(Handwriting.handwritingLabel + "!"))
        XCTAssertTrue(entries.chromeText.contains("(Sign in first.)"))
        entries.chromeRun("Group")
        entries = ContextMenu.entries(b.app, at: Point(70, 10))
        XCTAssertTrue(entries.chromeText.contains("Ungroup"))
    }

    func testContextMenuOfPdfPages() throws {
        let b = B([try B.page("page", locked: true), B.shape("on", x: 20, y: 20) { $0.fill = "#ffc9c9" }])
        var exported: [String] = []
        b.actions.exportAnnotatedPdf = { exported.append($0) }
        XCTAssertEqual(ContextMenu.entries(b.app, at: Point(150, 250)).chromeText, ["Unlock", "Export annotated PDF", "-", "Paste", "Select all"])
        let over = ContextMenu.entries(b.app, at: Point(60, 50))
        XCTAssertEqual(b.store.selection, ["on"])
        XCTAssertTrue(over.chromeText.contains("Export annotated PDF"), "the page under a drawing")
        XCTAssertTrue(over.chromeText.contains("Unlock all"))
        over.chromeRun("Export annotated PDF")
        XCTAssertEqual(exported, ["pdf1"])
    }

    func testContextMenuOfViewersAndModes() {
        let b = B([B.shape("a") { $0.fill = "#ffc9c9" }])
        b.store.setAccess(.view)
        XCTAssertEqual(ContextMenu.entries(b.app, at: Point(50, 30)).chromeText, ["Copy", "-", "Select all"])
        XCTAssertEqual(ContextMenu.entries(b.app, at: Point(700, 500)).chromeText, ["Select all"])
        b.store.setAccess(.edit)
        b.store.setMode(.export)
        XCTAssertTrue(ContextMenu.entries(b.app, at: Point(50, 30)).isEmpty)
    }

    // MARK: name and status

    func testRename() async throws {
        let b = B()
        b.model.setName("Physics")
        XCTAssertEqual(b.window.title, "Physics")
        b.model.status = .local("saved")
        var asked: [String] = []
        b.model.rename = { asked.append($0) }
        b.model.pressStatus()
        for _ in 0..<200 where b.window.modals.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(b.window.modals.count, 1, "the status renames, too")
        b.window.closeModals()
        // A problem keeps its own action.
        var pressed = 0
        b.model.onStatus = { pressed += 1 }
        b.model.status = .local("failed")
        b.model.pressStatus()
        XCTAssertEqual(pressed, 1)
        XCTAssertTrue(asked.isEmpty)
    }

    func testStatusTexts() {
        XCTAssertEqual(StatusView.local("saving").text, "Saving…")
        XCTAssertEqual(StatusView.local("saved").tone, .ok)
        XCTAssertEqual(StatusView.local("failed").tone, .problem)
        XCTAssertTrue(StatusView.local("off", otherWindow: true).message.contains("another window"))
        XCTAssertFalse(StatusView.local("off").message.contains("another window"))
    }

    // MARK: export bar

    func testExportBar() async {
        let b = B([B.shape("a", x: 100, y: 0, w: 1000, h: 500)])
        b.actions.beginExport = { ExportIO.beginExport(b.store) }
        b.actions.startExport()
        let model = b.model.export
        XCTAssertEqual(model.size(of: Rect(x: 0, y: 0, w: 1000, h: 500)).text, "1,000 × 500 px")
        model.scale = 4
        XCTAssertEqual(model.size(of: Rect(x: 0, y: 0, w: 1000, h: 500)).text, "4,000 × 2,000 px")
        XCTAssertTrue(model.size(of: Rect(x: 0, y: 0, w: 1e6, h: 1e6)).limited)
        XCTAssertEqual(model.size(of: nil).text, "Select an area")
        XCTAssertEqual(model.size(of: Rect(x: 0, y: 0, w: 0, h: 10)).text, "Select an area")
        XCTAssertTrue(model.paintsBackground)
        model.background = false
        XCTAssertFalse(model.paintsBackground)
        model.format = .pdf
        XCTAssertTrue(model.paintsBackground)
        var ran: [ExportIO.ExportSettings] = []
        model.run = { _, settings in ran.append(settings); return true }
        await model.export()
        XCTAssertEqual(ran, [ExportIO.ExportSettings(format: .pdf, multiplier: 4, background: true)])
        b.store.setCrop(nil)
        await model.export()
        XCTAssertEqual(ran.count, 1, "nothing to export")
    }

    func testCropIsMovedOutFromUnderTheBar() {
        let b = B([B.shape("a", x: 100, y: 0, w: 1000, h: 700)])
        let model = b.model.export, bar = Rect(x: 200, y: 6, w: 800, h: 40)
        b.store.setMode(.export)
        b.store.setCrop(ExportIO.autoCrop(b.store.elements))
        XCTAssertLessThan(CameraMath.worldRectToScreen(b.store.camera, b.store.crop!).y, 46)
        model.opened()
        model.frame = bar // placed a moment later
        let shown = CameraMath.worldRectToScreen(b.store.camera, b.store.crop!)
        XCTAssertGreaterThanOrEqual(shown.y, 62)
        XCTAssertLessThanOrEqual(shown.y + shown.h, 800)
        // A crop that is clear of it stays where it is; Auto crop always fits.
        b.store.setCamera(Camera(x: -100, y: -600, z: 0.2))
        model.fitCropBesideBar(force: false)
        XCTAssertEqual(b.store.camera.z, 0.2)
        model.autoCrop()
        XCTAssertGreaterThan(b.store.camera.z, 0.5)
    }

    // MARK: settings

    func testThemeOfNewWindows() {
        _ = B()
        Route.rememberView(.board(id: nil), .light)
        Route.rememberTheme(.dark)
        XCTAssertEqual(Route.recall(), Route.ViewMemory(route: .board(id: nil), theme: .dark))
        XCTAssertEqual(WindowModel(route: .home).theme, .dark)
    }

    func testServerCheck() async {
        _ = B()
        let choice = ServerChoice()
        XCTAssertEqual(choice.address, AppModel.shared.serverURL.absoluteString)
        var asked: [URL] = []
        var answer = Api.SessionProbe.notServer
        choice.probe = { asked.append($0); return answer }
        choice.address = "ftp://x"
        await choice.check()
        XCTAssertTrue(asked.isEmpty)
        XCTAssertNil(choice.next)
        XCTAssertNotNil(choice.message)
        choice.address = "board.example"
        XCTAssertNil(choice.message, "a changed address is not checked yet")
        await choice.check()
        XCTAssertEqual(asked, [URL(string: "https://board.example/")!])
        XCTAssertEqual(choice.message, "board.example answers, but it is not a QuickWB server.")
        XCTAssertNil(choice.next)
        answer = .unreachable
        await choice.check()
        XCTAssertNil(choice.next)
        answer = .server(SessionInfo(user: nil, signupAllowed: true, signup: .open, features: ServerFeatures(latex: false)))
        await choice.check()
        XCTAssertEqual(choice.next, URL(string: "https://board.example/")!)
        choice.address = AppModel.shared.serverURL.absoluteString
        await choice.check()
        XCTAssertNil(choice.next, "the one in use")
        XCTAssertEqual(choice.message, "Connected. This is the server in use.")
        answer = .unreachable
        choice.address = "localhost:8787"
        await choice.check()
        XCTAssertEqual(choice.message, "localhost:8787 does not answer with https. For a server without it, start the address with http://.")

        let defaults = TestSupport.settings("chrome")
        ServerChoice.store(URL(string: "https://board.example/")!, defaults)
        XCTAssertEqual(defaults.string(forKey: AppModel.serverKey), "https://board.example/")
        ServerChoice.store(AppModel.parseServer(AppModel.defaultServer)!, defaults)
        XCTAssertNil(defaults.string(forKey: AppModel.serverKey))
    }

    /// Without https only this Mac and its own network, as macOS has it too (NSAllowsLocalNetworking).
    func testPlainHttpStaysInTheNetwork() async {
        _ = B()
        for host in ["localhost", "LOCALHOST", "127.0.0.1", "127.9.9.9", "::1", "[::1]", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.50.7", "169.254.7.7", "fe80::1%en0", "fd12:3456::1", "nas.local", "a.b.Local", "nas.local."] {
            XCTAssertTrue(ServerChoice.isLocal(host), host)
        }
        for host in ["", "board.example", "nas", "local", "notlocal", "mylocalhost", "localhost.example", "192.168.1.1.example", "10.example", "11.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "169.253.0.1", "100.64.0.1", "8.8.8.8", "0.0.0.0", "1.127", "2001:db8::1", "::2", "::", "fec0::1"] {
            XCTAssertFalse(ServerChoice.isLocal(host), host)
        }
        let choice = ServerChoice()
        var asked: [String] = []
        choice.probe = { asked.append($0.absoluteString); return .unreachable }
        for address in ["http://board.example", "HTTP://8.8.8.8:80", "http://localhost.example/x"] {
            choice.address = address
            await choice.check()
            XCTAssertTrue(choice.message?.hasPrefix("Without https the server has to be this Mac") == true, address)
            XCTAssertNil(choice.next)
        }
        XCTAssertEqual(asked, [])
        for address in ["http://localhost:8787", "http://192.168.1.20", "http://[::1]:8787/sub", "http://nas.local"] {
            choice.address = address
            await choice.check()
        }
        XCTAssertEqual(asked, ["http://localhost:8787/", "http://192.168.1.20/", "http://[::1]:8787/sub/", "http://nas.local/"])
    }

    func testChangingTheServer() async throws {
        let b = B()
        let app = AppModel.shared, new = URL(string: "https://board.example/")!
        let defaults = TestSupport.settings("chrome")
        defaults.set(app.serverURL.absoluteString, forKey: AppModel.serverKey)
        let open = WindowModel(route: .board(id: "b1")), local = WindowModel(route: .board(id: nil))
        app.didOpen(open)
        app.didOpen(local)
        defer {
            app.didClose(open)
            app.didClose(local)
        }
        _ = b
        open.title = "Plan"
        var mayGo = false, localAsked = false
        open.leaveHandler = { _ in mayGo }
        local.leaveHandler = { _ in localAsked = true; return true }
        Pointers.writePointer(AccountPointer(username: "alice"))
        ThumbnailCache.shared.keep(.init(image: nil, stamp: 1), "u1", "b1")

        let choice = ServerChoice(defaults, fixed: false)
        choice.probe = { _ in .server(SessionInfo(user: nil, signupAllowed: true, signup: .open, features: ServerFeatures(latex: false))) }
        XCTAssertNil(choice.chosen)
        await choice.use(new)
        XCTAssertEqual(choice.held, "The server was not changed: “Plan” has work that is not finished.")
        XCTAssertNil(choice.chosen)
        XCTAssertNotNil(Pointers.readPointer())
        XCTAssertEqual(open.route, .board(id: "b1"))

        // One is closed while the others are asked.
        let closed = WindowModel(route: .board(id: "b2"))
        app.didOpen(closed)
        closed.leaveHandler = { _ in
            app.didClose(closed)
            return true
        }
        mayGo = true
        var done = false
        let using = Task {
            await choice.use(new)
            done = true
        }
        // Telling the old server takes as long as it likes. What is drawn meanwhile would be lost, so nobody can.
        while !open.hasModal, !done { await Task.yield() }
        XCTAssertEqual(open.modals.map(\.name), ["busy"])
        XCTAssertEqual(open.modals.map(\.dismissible), [false])
        XCTAssertFalse(local.hasModal)
        XCTAssertFalse(closed.hasModal)
        await using.value
        XCTAssertFalse(open.hasModal)
        XCTAssertEqual(choice.held, "")
        XCTAssertEqual(choice.chosen, new)
        XCTAssertEqual(defaults.string(forKey: AppModel.serverKey), new.absoluteString)
        XCTAssertNil(Pointers.readPointer())
        XCTAssertNil(ThumbnailCache.shared.picture("u1", "b1"))
        XCTAssertEqual(open.route, .home)
        XCTAssertEqual(local.route, .board(id: nil))
        XCTAssertFalse(localAsked, "a board of this Mac stays")
        XCTAssertNotEqual(app.serverURL, new, "used after opening the app again")

        // The Settings window opened again still says so, and there is a way back.
        let again = ServerChoice(defaults, fixed: false)
        again.probe = choice.probe
        XCTAssertEqual(again.chosen, new)
        again.address = new.absoluteString
        await again.check()
        XCTAssertNil(again.next)
        again.address = app.serverURL.absoluteString
        await again.check()
        XCTAssertEqual(again.next, app.serverURL)
        await again.use(app.serverURL)
        XCTAssertNil(again.chosen)
        XCTAssertNil(again.next)
        XCTAssertEqual(open.route, .home)
    }
}

@MainActor enum ChromeLock {
    static func locked(_ el: WBElement) -> WBElement {
        let s = Store()
        s.addElements([el], select: true)
        BoardActions.lockSelection(s)
        return s.elements.first!
    }
}
