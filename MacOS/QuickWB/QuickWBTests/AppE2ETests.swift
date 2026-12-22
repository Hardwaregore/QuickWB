import AppKit
import os
import XCTest
@testable import QuickWB

/// Every way a board opens and is left, in the app's own windows against a real server (Tools/e2e.sh).
@MainActor final class AppE2ETests: XCTestCase {
    private var run: AppDriver.Run!
    private var alice: AppDriver.User { run.users[0] }
    private var bob: AppDriver.User { run.users[1] }
    private var api: Api { AppModel.shared.api }

    override func setUp() async throws {
        run = try AppDriver.run()
        if !name.contains("testFreed2") { try await AppDriver.fresh() }
    }
    override func tearDown() async throws { if run != nil, !name.contains("testFreed1") { try await AppDriver.fresh() } }

    private func boardId(_ d: AppDriver) throws -> String {
        guard case .board(let id?) = d.model.route else { throw AppDriver.Stuck(what: "a board's route: \(d.model.route)") }
        return id
    }

    private static func elements(_ record: BoardRecord) -> [JSONValue] { record.data?.document["elements"]?.arrayValue ?? [] }

    // MARK: boards of this Mac

    /// The first start: the home page with the offer to sign in; signing in with the keyboard alone.
    func testFirstVisit() async throws {
        try await AppDriver.fresh(firstVisit: true)
        let d = try await AppDriver.open(.home)
        try await d.until("the offer") { d.model.hasModal }
        await d.settle(200)
        await d.type(alice.username)
        await d.key("Tab")
        await d.type(alice.password)
        await d.key("Return")
        try await d.until("signed in") { AppModel.shared.visit.startup.user?.username == self.alice.username && d.model.visit?.startup.user != nil && !d.model.hasModal }
        XCTAssertEqual(d.model.route, .home)
        try await d.until("the account's page") { HomeModel.on(d.model)?.phase == .ready }
        XCTAssertEqual(HomeModel.on(d.model)?.place, "Saved in your account (\(alice.username)).")
    }

    /// Files opened in Finder become boards of their own: with no window, with a board in front (which stays as it is),
    /// and with the home page in front.
    func testFilesFromFinder() async throws {
        let dir = try IOTest.folder("finder"), app = AppModel.shared
        defer { try? FileManager.default.removeItem(at: dir) }
        func file(_ name: String, _ count: Int) throws -> URL {
            let url = dir.appending(path: "\(name).qwb")
            try Serialize.writeBoard(DocumentData(elements: (0..<count).map { IOTest.rect("r\($0)", Double($0) * 120, 0) }), [], to: url)
            return url
        }
        // The app is running, and has been for a while: nothing of a window has to wait for the server.
        app.openFiles([try file("One", 1)])
        XCTAssertEqual(app.windows.count, 1)
        let first = try XCTUnwrap(app.windows.last)
        try await AppDriver.until("the board of the file") { first.board?.store.elements.count == 1 }
        XCTAssertEqual(first.title, "One")

        // The board in front is not touched.
        app.openFiles([try file("Two", 2)])
        XCTAssertEqual(app.windows.count, 2)
        let second = try XCTUnwrap(app.windows.last)
        XCTAssertFalse(second === first)
        try await AppDriver.until("the second board") { second.board?.store.elements.count == 2 }
        XCTAssertEqual(second.title, "Two")
        XCTAssertEqual(first.board?.store.elements.count, 1)
        XCTAssertFalse(first.hasModal || second.hasModal)

        // Several: they are on the home page.
        app.openFiles([try file("Three", 3), try file("Four", 4)])
        let third = try XCTUnwrap(app.windows.last)
        XCTAssertEqual(app.windows.count, 3)
        try await AppDriver.until("the four boards") { HomeModel.on(third)?.boards.count == 4 }
        XCTAssertEqual(third.route, .home)
        // One more goes to the window that shows the home page.
        app.openFiles([try file("Five", 5)])
        XCTAssertEqual(app.windows.count, 3)
        try await AppDriver.until("the fifth board") { third.board?.store.elements.count == 5 }

        // A dialog on the home page is not taken away.
        let d = try await AppDriver.open(.home)
        AppCommandHooks.openLink(d.model)
        try await d.until("the dialog") { d.model.hasModal }
        let field: Kit.PromptField = try await HomeBench.dialog(d.model)
        XCTAssertEqual(field.placeholder, app.serverURL.absoluteString + "#s/…", "it shows what a share link looks like")
        app.openFiles([try file("Six", 6)])
        let last = try XCTUnwrap(app.windows.last)
        XCTAssertFalse(last === d.model)
        try await AppDriver.until("the sixth board") { last.board?.store.elements.count == 6 }
        XCTAssertTrue(d.model.hasModal)
        XCTAssertEqual(d.model.route, .home)
    }

    /// The first start is a double click on a file: its board comes, and the offer to sign in on top of it.
    func testFirstVisitWithAFile() async throws {
        try await AppDriver.fresh(firstVisit: true)
        let dir = try IOTest.folder("finder"), url = dir.appending(path: "One.qwb")
        defer { try? FileManager.default.removeItem(at: dir) }
        try Serialize.writeBoard(DocumentData(elements: [IOTest.rect()]), [], to: url)
        AppModel.shared.openFiles([url])
        let window = try XCTUnwrap(AppModel.shared.windows.last)
        try await AppDriver.until("the board of the file") { window.board?.store.elements.count == 1 }
        try await AppDriver.until("the offer") { window.modals.last?.name == "auth" }
        XCTAssertEqual(window.modals.count, 1)
    }

    /// Signed out: a new board from the home page, drawn on, renamed, left and opened again.
    func testLocalBoard() async throws {
        let d = try await AppDriver.open(.home)
        try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
        try await d.press("New board")
        try await d.untilBoard()
        let id = try boardId(d)
        XCTAssertTrue(d.window.firstResponder === d.canvas, "\(String(describing: d.window.firstResponder))")
        await d.key("p")
        await d.drag(AppDriver.wave(300, 300, 300))
        XCTAssertEqual(d.store.elements.count, 1)
        try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }

        // Its name, with the keyboard.
        Task { [model = d.app.chromeModel] in await model.askRename() }
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(200)
        await d.key("cmd+a")
        await d.type("Physics")
        await d.key("Return")
        try await d.until("the name") { d.model.title == "Physics" && !d.model.hasModal }
        XCTAssertEqual(d.store.elements.count, 1, "typing a name does nothing on the board")
        await d.settle(100)
        XCTAssertTrue(d.window.firstResponder === d.canvas, "the keys come back to the board")

        await d.model.go(.home)
        try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
        XCTAssertNil(d.model.board)
        XCTAssertEqual(d.model.title, "Boards")
        try await d.press("Physics")
        try await d.untilBoard()
        XCTAssertEqual(try boardId(d), id)
        XCTAssertEqual(d.store.elements.count, 1)
        XCTAssertEqual(d.model.title, "Physics")

        // The same board in a second window: only the first one saves, and says so.
        let second = try await AppDriver.openBoard(.board(id: id))
        await second.settle(200)
        XCTAssertEqual(second.app.chromeModel.status?.message, "This board is open in another window, so changes made here are not saved.")
        XCTAssertEqual(second.store.elements.count, 1)
        await second.close()
    }

    /// However often a board is opened from the home page, with the pointer or with the keys, it has the keys; and Tab still
    /// goes on from the board to the bars around it.
    func testBoardHasTheKeys() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(400, 400), Point(600, 500))
        try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }
        let name = "My board"
        for i in 0..<12 {
            await d.model.go(.home)
            try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready && d.find(name, role: "AXButton") != nil }
            if i % 3 == 1 { await d.click(Point(700, 700)) }
            if i % 3 == 2 { await d.key("Tab") }
            try await d.press(name, role: "AXButton")
            try await d.untilBoard()
            XCTAssertTrue(d.window.firstResponder === d.canvas, "\(i): \(String(describing: d.window.firstResponder))")
            await d.key("e")
            XCTAssertEqual(d.app.state.tool, .eraser, "\(i)")
        }
        await d.settle(1100)
        XCTAssertTrue(d.window.makeFirstResponder(d.root))
        await d.settle(100)
        XCTAssertTrue(d.window.firstResponder === d.root, "a button may keep the focus")
        await d.click(Point(500, 300))
        XCTAssertTrue(d.window.firstResponder === d.canvas)
    }

    /// A board that is not there: the home page. Where the last window was: another board.
    func testMissingLocalBoard() async throws {
        let d = try await AppDriver.open(.board(id: "nope"))
        try await d.until("home") { d.model.route == .home && HomeModel.on(d.model)?.phase == .ready }
        XCTAssertNil(d.model.board)
        await d.close()
        Route.rememberView(.board(id: "gone"), .light)
        let again = try await AppDriver.open(.board(id: "gone"), recalled: true)
        try await again.until("some board") { again.model.board != nil || again.model.route == .home }
        XCTAssertNotNil(again.model.board, "\(again.model.route)")
        XCTAssertNotEqual(again.model.route, .board(id: "gone"))
    }

    /// Signing in from a board of this Mac: it is copied into the account and opens there.
    func testSignInFromALocalBoard() async throws {
        let d = try await AppDriver.openBoard(.board(id: nil))
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.press("Sign in")
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(200)
        await d.type(bob.username)
        await d.key("Tab")
        await d.type(bob.password)
        await d.key("Return")
        try await d.until("the offer to copy") { d.model.modals.last?.name == "choice" || d.model.modals.last?.name == "confirm" }
        try await d.shoot("local-copy")
        await d.key("Return")
        try await d.until("the copy") { d.model.board != nil && d.model.visit?.startup.user != nil }
        await d.settle(200)
        XCTAssertEqual(d.store.elements.count, 1)
        let record = try await api.getBoard(try boardId(d))
        XCTAssertEqual(record.meta.owner.username, bob.username)
    }

    // MARK: boards of the account

    /// A private board: created on the home page, saved to the server, left and opened again.
    func testPrivateBoard() async throws {
        try await AppDriver.signIn(alice)
        let d = try await AppDriver.open(.home)
        try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
        try await d.press("New board")
        try await d.untilBoard()
        let id = try boardId(d)
        XCTAssertTrue(d.window.firstResponder === d.canvas)
        await d.key("r")
        await d.drag(Point(500, 300), Point(700, 420))
        XCTAssertEqual(d.store.elements.count, 1)
        // Leaving saves.
        await d.model.go(.home)
        XCTAssertEqual(d.model.route, .home)
        let saved = try await api.getBoard(id)
        XCTAssertEqual(Self.elements(saved).count, 1)
        // Back is where one came from.
        try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
        await d.model.go(.board(id: id))
        try await d.untilBoard()
        XCTAssertEqual(d.store.elements.count, 1)
        await d.key("cmd+z")
        XCTAssertEqual(d.store.elements.count, 1, "nothing to undo in a board just opened")
        await d.model.back()
        XCTAssertEqual(d.model.route, .home)
    }

    /// A board that does not exist (any more): the newest one, as on the web.
    func testMissingAccountBoard() async throws {
        try await AppDriver.signIn(alice)
        let other = try await api.createBoard("Another one")
        let d = try await AppDriver.open(.board(id: "nosuchboard"))
        try await d.untilBoard()
        XCTAssertEqual(try boardId(d), other.id)
    }

    /// Two windows on a shared board, and one on another board: changes go from one to the other.
    func testSharedBoard() async throws {
        try await AppDriver.signIn(alice)
        let shared = try await api.createBoard("Shared"), mine = try await api.createBoard("Mine")
        _ = try await api.sharing.invite(shared.id, bob.username, .editor)
        let a = try await AppDriver.openBoard(.board(id: shared.id)), b = try await AppDriver.openBoard(.board(id: shared.id)), c = try await AppDriver.openBoard(.board(id: mine.id))
        try await a.until("live") { a.store.access == .live && b.store.access == .live }
        XCTAssertNotEqual(c.store.access, .live)
        a.toFront()
        await a.key("r")
        XCTAssertEqual([a.store.tool, b.store.tool, c.store.tool], [.rect, .select, .select], "the keys go to one window")
        await a.drag(Point(400, 300), Point(600, 420))
        try await b.until("the rectangle") { b.store.elements.count == 1 }
        XCTAssertEqual(c.store.elements.count, 0)
        b.toFront()
        await b.key("cmd+a")
        await b.key("Backspace")
        try await a.until("gone") { a.store.elements.count == 0 }
        XCTAssertEqual(AppModel.shared.windows.count, 3)
        for d in [a, b, c] { let closed = await d.pressClose(); XCTAssertTrue(closed) }
        XCTAssertTrue(AppModel.shared.windows.isEmpty)
    }

    /// A private board that is shared while it is open carries on live, with what was drawn.
    func testBoardBecomesShared() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Will be shared")
        let d = try await AppDriver.openBoard(.board(id: board.id))
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.press("Share")
        try await d.until("the dialog") { d.model.hasModal }
        try await d.shoot("share-dialog", 600)
        // (VoiceOver said the name of every pop-up button twice.)
        try await d.until("the people") { d.find("What they can do") != nil }
        XCTAssertEqual(d.find("What they can do")?.label, "What they can do")
        _ = try await api.sharing.invite(board.id, bob.username, .editor)
        await d.key("Escape")
        try await d.until("live") { d.store.access == .live && !d.model.hasModal }
        XCTAssertEqual(d.store.elements.count, 1)
        await d.key("e")
        XCTAssertEqual(d.store.tool, .eraser)
    }

    // MARK: share links

    /// Without an account: a guest draws, others see it, there is no way home; then signing in makes it a board of the account.
    func testShareLinkAsAGuest() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Open to all")
        let link = try await api.sharing.createLink(board.id, .editor)
        try await api.logout()
        await AppModel.shared.detect()
        let d = try await AppDriver.openBoard(.share(token: link.token))
        XCTAssertEqual(d.model.route, .share(token: link.token))
        XCTAssertTrue(d.app.linkGuest)
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        XCTAssertEqual(d.store.elements.count, 1)
        try await d.shoot("guest")
        XCTAssertNil(d.find("All boards"))
        XCTAssertNotEqual(Route.recall().route, .share(token: link.token), "a link is a key: it is not kept")

        try await d.press("Sign in")
        try await d.until("the dialog") { d.model.hasModal }
        await d.settle(200)
        await d.type(bob.username)
        await d.key("Tab")
        await d.type(bob.password)
        await d.key("Return")
        try await d.until("a member") { d.model.route == .board(id: board.id) && d.model.board != nil }
        await d.settle(200)
        XCTAssertFalse(d.app.linkGuest)
        try await d.until("what the guest drew") { d.store.elements.count == 1 }
    }

    /// Signed in, the link is joined and the route becomes the board's, in the same view.
    func testShareLinkAsAMember() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("For members")
        let link = try await api.sharing.createLink(board.id, .viewer)
        try await api.logout()
        try await AppDriver.signIn(bob)
        let d = try await AppDriver.openBoard(.share(token: link.token))
        XCTAssertEqual(d.model.route, .board(id: board.id))
        XCTAssertEqual(d.model.title, "For members")
        // View only: two tools, and nothing changes the board.
        XCTAssertTrue(d.store.readOnly)
        try await d.shoot("viewer")
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        XCTAssertEqual(d.store.elements.count, 0)
        // A link that does not exist.
        await d.model.go(.share(token: String(repeating: "a", count: link.token.count)))
        try await d.until("the card") { d.controls().contains { $0.value.contains("link") || $0.label.contains("link") } }
        XCTAssertNil(d.model.board)
        try await d.shoot("dead-link")
    }

    // MARK: sessions that end

    /// The session ends while a board is open: drawing goes on, the password is asked again, and the change is saved.
    func testExpiredSession() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Kept")
        let d = try await AppDriver.openBoard(.board(id: board.id))
        try await api.logout()
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.until("the question") { d.model.hasModal }
        await d.settle(200)
        try await d.shoot("expired")
        await d.type(alice.password)
        try await d.shoot("expired-typed")
        await d.key("Return")
        try await d.until("saved") { !d.model.hasModal && d.app.chromeModel.status?.text == "Saved" }
        let record = try await api.getBoard(board.id)
        XCTAssertEqual(Self.elements(record).count, 1)
    }

    /// Starting with a session that ended: this Mac's own board, and a notice that says so.
    func testStartWithAnExpiredSession() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Not reachable")
        let first = try await AppDriver.openBoard(.board(id: board.id))
        _ = await first.pressClose()
        try await api.logout()
        await AppModel.shared.detect()
        let d = try await AppDriver.openBoard(.board(id: board.id))
        XCTAssertNotEqual(d.model.route, .board(id: board.id))
        XCTAssertNotNil(d.find("Your session expired.") ?? d.controls().first { $0.value.hasPrefix("Your session expired.") })
        try await d.shoot("expired-start")
    }

    /// Leaving with changes that cannot be saved asks first.
    func testLeavingUnsaved() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Unsaved")
        let d = try await AppDriver.openBoard(.board(id: board.id))
        try await api.logout()
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.until("the question") { d.model.hasModal }
        await d.key("Escape")
        try await d.until("later") { !d.model.hasModal }
        let closed = await d.pressClose()
        XCTAssertFalse(closed)
        XCTAssertTrue(d.model.hasModal)
        try await d.shoot("leave-unsaved")
        await d.key("Escape")
        try await d.until("stayed") { !d.model.hasModal }
        XCTAssertEqual(d.store.elements.count, 1)
        XCTAssertNotNil(d.model.board)
    }

    /// A formula typed into the graph's panel and not entered: File > Home and the close button save it, without a question.
    func testLeavingWithAFormulaNotEntered() async throws {
        try await AppDriver.signIn(alice)
        for way in ["home", "close"] {
            let board = try await api.createBoard("Formula, \(way)")
            let d = try await AppDriver.openBoard(.board(id: board.id))
            await d.key("g")
            try await d.until("the graph") { d.store.elements.count == 1 }
            await d.settle(300)
            try await d.press("Add expression")
            try await d.until("the formula's field") { d.app.equationField.hasFocus }
            await d.settle(400)
            await d.type("y=x^2")
            await d.settle(400)
            try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }
            let store = d.store
            XCTAssertEqual(store.elements.first?.graph?.curves.map(\.expr), [""], "not entered yet")
            if way == "home" {
                try await d.menuBar("File > Home")
                try await d.until("the home page", 20) { d.model.route == .home || d.model.modals.last?.dismissible == true }
                XCTAssertEqual(d.model.route, .home, "\(d.model.modals.map(\.name))")
            } else {
                let closed = await d.pressClose()
                XCTAssertTrue(closed, "\(d.model.modals.map(\.name))")
            }
            let kept = try await api.getBoard(board.id)
            let line = Serialize.sanitizeDocument(kept.data?.document).elements.first?.graph?.curves.map(GraphModel.curveToLine)
            XCTAssertEqual(line, store.elements.first?.graph?.curves.map(GraphModel.curveToLine), "what the server has")
            XCTAssertEqual(line?.first?.replacingOccurrences(of: " ", with: ""), "y=x^2")
        }
    }

    /// The board is deleted while something drawn on it did not reach the server, and the app is quit with the dialog about
    /// that open: it asks, and Cancel leaves the drawing where it is.
    func testQuittingFromABoardThatIsGone() async throws {
        try await AppDriver.signIn(bob)
        let owner = Api(base: AppModel.shared.serverURL, transport: URLSessionTransport.inMemory())
        _ = try await owner.login(Credentials(username: alice.username, password: alice.password))
        let board = try await owner.createBoard("Deleted meanwhile")
        _ = try await owner.sharing.invite(board.id, bob.username, .editor)
        let d = try await AppDriver.openBoard(.board(id: board.id))
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }
        try await AppDriver.network(false)
        await d.key("o")
        await d.drag(Point(700, 300), Point(900, 420))
        try await d.until("it says so") { d.app.chromeModel.status.map { $0.text != "Saved" && $0.text != "Saving…" } == true }
        let view = d.model.viewID
        try await AppDriver.network(true)
        try await owner.deleteBoard(board.id)
        try await d.until("the dialog", 30) { d.model.modals.last?.name == "choice" }
        await d.settle(200)
        try await d.shoot("gone")
        // What NSApplication does with ⌘Q; the answer is no in the end.
        let delegate = AppDelegate()
        XCTAssertEqual(delegate.applicationShouldTerminate(NSApp), .terminateLater)
        try await d.until("the question") { d.model.modals.map(\.name) == ["confirm"] }
        await d.settle(400)
        try await d.shoot("gone-quit")
        XCTAssertNotNil(d.find("Lose changes"))
        await d.key("Escape")
        try await d.until("stayed") { !d.model.hasModal }
        await d.settle(200)
        XCTAssertEqual(d.model.viewID, view)
        let app = try XCTUnwrap(d.model.board)
        XCTAssertEqual(app.store.elements.count, 2)
        XCTAssertEqual(app.chromeModel.status?.text, "No access")
        app.chromeModel.onStatus?()
        try await d.until("the dialog again") { d.model.modals.last?.name == "choice" }
        await d.settle(200)
        try await d.press("All boards")
        try await d.until("the home page") { d.model.route == .home }
    }

    /// A quit with two windows: the account page agrees at once, and a name is typed into it while the board has its question open.
    /// Then one with the page's own question open already.
    func testQuittingAsksAboutAFormFilledInMeanwhile() async throws {
        try await AppDriver.signIn(alice)
        let page = try await AppDriver.open(.account(section: nil))
        try await page.until("the page") { page.find("Save name") != nil }
        let board = try await api.createBoard("Solving")
        let d = try await AppDriver.openBoard(.board(id: board.id))
        // As a Solve that runs, without asking anyone for an answer.
        d.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 100, h: 100), phase: .working))
        var stays: WindowModel?, ended = false
        let quit = Task {
            stays = await AppModel.whoStays(AppModel.shared.windows) { await $0.mayLeave(.home) }
            ended = true
        }
        try await d.until("the board's question") { d.model.modals.map(\.name) == ["confirm"] }
        XCTAssertFalse(page.model.hasModal)
        page.toFront()
        try await page.press("Display name", role: "AXTextField")
        await page.type("Ada")
        try await page.until("unsaved") { AccountShell.on(page.model)?.unsaved.map(\.key) == ["display-name"] }
        d.store.setSolve(nil)
        d.toFront()
        try await d.press("Leave anyway")
        try await page.until("the page's question") { page.model.hasModal || ended }
        page.toFront()
        await page.settle(200)
        XCTAssertNotNil(page.find("Keep editing"))
        await page.key("Escape")
        await quit.value
        XCTAssertTrue(stays === page.model)

        try await page.pressRow(2)
        try await page.until("the question") { page.model.hasModal }
        await page.settle(200)
        let first = page.model.modals.last
        XCTAssertEqual(AppDelegate().applicationShouldTerminate(NSApp), .terminateLater)
        try await page.until("asked anew") { first?.isOpen == false && page.model.hasModal }
        await page.settle(400)
        XCTAssertTrue(AppModel.shared.quitting)
        XCTAssertNotNil(page.find("Keep editing"))
        try await page.shoot("quit-form")
        await page.key("Escape")
        try await page.until("stayed") { !AppModel.shared.quitting && !page.model.hasModal }
        XCTAssertEqual(AccountShell.on(page.model)?.current?.section.id, "profile")
        XCTAssertEqual(AccountShell.on(page.model)?.unsaved.map(\.key), ["display-name"])
    }

    /// The frame is kept in the settings of this run, and one that no screen shows is not used.
    func testWindowFrame() async throws {
        let key = "NSWindow Frame QuickWB", own = UserDefaults.standard.string(forKey: key)
        let d = try await AppDriver.open(.home)
        d.window.setFrameOrigin(NSPoint(x: -20000, y: -19000))
        XCTAssertEqual(LocalStorage.defaults.string(forKey: key)?.hasPrefix("-20000 -19000 "), true)
        XCTAssertEqual(UserDefaults.standard.string(forKey: key), own, "the user's own is as it was")
        let next = MainWindowController(.home)
        XCTAssertTrue(NSScreen.screens.contains { $0.visibleFrame.intersects(next.window!.frame) })
        let screen = NSRect(x: 0, y: 0, width: 1512, height: 949)
        XCTAssertTrue(MainWindowController.isReachable(NSRect(x: 100, y: 100, width: 900, height: 600), on: screen))
        XCTAssertTrue(MainWindowController.isReachable(NSRect(x: 1390, y: -300, width: 900, height: 600), on: screen))
        XCTAssertFalse(MainWindowController.isReachable(NSRect(x: 1480, y: 100, width: 900, height: 600), on: screen))
        XCTAssertFalse(MainWindowController.isReachable(NSRect(x: 100, y: 900, width: 900, height: 600), on: screen))
        next.window?.close()
    }

    /// Board, account, its sections, back; the board is saved on the way and comes back as it was.
    func testAccountAndBack() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Notes")
        let d = try await AppDriver.openBoard(.board(id: board.id))
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        await d.model.go(.account(section: "security"))
        XCTAssertNil(d.model.board)
        try await d.pressRow(4)
        try await d.until("the section") { d.model.route == .account(section: "organizations") }
        // From one organization, a press on the same row goes back to the list; the other rows take their clicks all the same.
        let club = try await api.orgs.create("Maths club")
        await d.model.go(.account(section: "organizations/\(club.id)"))
        try await d.until("the organization") { d.find("Invite someone") != nil }
        try await d.press("Access")
        // What stands under a choice is read out with it (Kit.Field hides the text itself).
        let choice = "What members can do with its boards"
        try await d.until("the choice") { d.find(choice, role: "AXRadioGroup") != nil }
        XCTAssertEqual(d.find(choice, role: "AXRadioGroup")?.element.value(forKey: "accessibilityHelp") as? String, OrgLogic.defaultAccessConsequence(.edit))
        try await d.pressRow(4)
        try await d.until("the list") { d.model.route == .account(section: "organizations") && d.find("Your organizations") != nil }
        try await d.pressRow(1)
        try await d.until("AI") { d.model.route == .account(section: "ai") }
        // (Someone in an organization is asked where a new board goes; the next tests are not.)
        try await api.orgs.remove(club.id)
        try await d.press("Back")
        try await d.untilBoard()
        XCTAssertEqual(d.model.route, .board(id: board.id))
        XCTAssertEqual(d.store.elements.count, 1)
        await d.key("o")
        XCTAssertEqual(d.app.state.tool, .ellipse, "the board has the keys again")
        try await d.press("All boards")
        try await d.until("home") { HomeModel.on(d.model)?.phase == .ready }
        try await d.press("Notes", role: "AXButton")
        try await d.untilBoard()
        XCTAssertEqual(d.model.route, .board(id: board.id))
    }

    /// The one moment a token is on screen: what VoiceOver says of it, and leaving without having copied it is asked.
    func testNewToken() async throws {
        try await AppDriver.signIn(alice)
        let d = try await AppDriver.open(.account(section: "connections"))
        func text(_ start: String) -> AppDriver.Control? { d.controls().first { $0.role == "AXStaticText" && $0.value.hasPrefix(start) || $0.label == start } }
        try await d.until("the list") { text("No access tokens") != nil }
        try await d.press("New token")
        try await d.press("Make token")
        try await d.until("the token") { text("Access token") != nil }
        let token = text("Access token")!
        XCTAssertTrue(token.value.hasPrefix("qwb_"), "\(token.role) \(token.label.prefix(12)), \(token.value.prefix(12))")
        XCTAssertEqual(token.element.value(forKey: "accessibilityHelp") as? String, "Keep it out of shared files and chats: it works like a password to your boards.")
        try await d.press("Done")
        try await d.press("Keep it open", role: "AXButton")
        XCTAssertNotNil(text("Access token"))
        try await d.press("Done")
        try await d.press("Close", role: "AXButton")
        try await d.until("the list alone") { text("Access token") == nil && d.find("New token") != nil }
        for token in try await api.tokens.list() { try await api.tokens.remove(token.id) }
    }

    /// The text of a field for a key ends before its Show button, hidden and shown (a real key is longer than any field).
    func testKeyBesideItsButton() async throws {
        try await AppDriver.signIn(alice)
        let d = try await AppDriver.open(.account(section: "ai"))
        try await d.until("the field") { d.find("Show API key") != nil }
        for name in ["Show API key", "Hide API key"] {
            func text(_ view: NSView) -> NSTextField? { (view as? NSTextField).flatMap { $0.isEditable ? $0 : nil } ?? view.subviews.lazy.compactMap(text).first }
            // (The page moves to the left once it has its scroll bar.)
            try await d.until("\(name) beside the text") {
                guard let field = d.window.contentView.flatMap(text), let button = d.find(name)?.frame else { return false }
                return field.frame.width > 200 && field.convert(field.bounds, to: nil).maxX <= button.minX
            }
            try await d.press(name)
        }
        XCTAssertNotNil(d.find("Show API key"))
    }

    // MARK: offline

    /// As a new start of the app finds it.
    private func startOffline() async throws {
        try await AppDriver.network(false)
        await AppModel.shared.detect()
        XCTAssertTrue(AppModel.shared.visit.unreachable)
    }

    /// Was signed in, and starts without the server: this Mac's own boards, a notice that says so, and with "Retry" the
    /// account's last board (which is not its newest).
    func testSignedInStartOffline() async throws {
        try await AppDriver.signIn(alice)
        let board = try await api.createBoard("Last"), newer = try await api.createBoard("Newer")
        let before = try await AppDriver.openBoard(.board(id: board.id))
        await before.key("r")
        await before.drag(Point(400, 300), Point(600, 420))
        try await before.until("saved") { before.app.chromeModel.status?.text == "Saved" }
        _ = await before.pressClose()
        _ = try await api.renameBoard(newer.id, "Newest")
        try await startOffline()
        let d = try await AppDriver.open(.home)
        try await d.until("the notice") { d.find("Retry") != nil }
        try await d.shoot("offline-account-home")
        await d.model.go(.board(id: board.id))
        try await d.untilBoard()
        XCTAssertEqual(d.store.elements.count, 0)
        try await d.until("the notice") { d.find("Retry") != nil }
        try await d.shoot("offline-account-board")
        // Still nobody there.
        try await d.press("Retry")
        try await d.until("the notice again") { d.model.board != nil && d.find("Retry") != nil }
        try await AppDriver.network(true)
        try await d.press("Retry")
        try await d.until("the account's board") { d.model.board != nil && d.store.elements.count == 1 }
        XCTAssertEqual(AppModel.shared.visit.startup.user?.username, "alice")
        XCTAssertEqual(d.model.route, .board(id: board.id))
        try await d.shoot("offline-account-back")
    }

    /// The very first start without the server: said so, and boards of this Mac can be used all the same.
    func testFirstStartOffline() async throws {
        try await AppDriver.fresh(seen: false)
        try await startOffline()
        let d = try await AppDriver.open(.home)
        try await d.until("the page about it") { d.find("Try again") != nil }
        try await d.shoot("offline-first")
        try await d.press("Continue without an account")
        try await d.until("home") { HomeModel.on(d.model)?.phase == .ready }
        try await d.press("New board")
        try await d.untilBoard()
        await d.key("r")
        await d.drag(Point(400, 300), Point(600, 420))
        try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }
        try await d.shoot("offline-local")
    }

    /// Later starts without the server open the home page and the boards of this Mac; "Try again" finds the server.
    func testLaterStartOffline() async throws {
        try await startOffline()
        let d = try await AppDriver.open(.home)
        try await d.until("home") { HomeModel.on(d.model)?.phase == .ready }
        try await d.shoot("offline-later")
        await d.close()
        LocalStorage.remove("quickwb.server-seen")
        let first = try await AppDriver.open(.home)
        try await first.until("the page about it") { first.find("Try again") != nil }
        try await AppDriver.network(true)
        try await first.press("Try again")
        try await first.until("home") { HomeModel.on(first.model)?.phase == .ready }
    }

    /// The connection goes while a board is drawn on: it says so, keeps everything, and saves it when it is back.
    func testBoardGoesOffline() async throws {
        try await AppDriver.signIn(alice)
        let own = try await api.createBoard("Private"), shared = try await api.createBoard("Live")
        _ = try await api.sharing.invite(shared.id, bob.username, .editor)
        for board in [own, shared] {
            let d = try await AppDriver.openBoard(.board(id: board.id))
            await d.key("r")
            await d.drag(Point(400, 300), Point(600, 420))
            try await d.until("saved") { d.app.chromeModel.status?.text == "Saved" }
            try await AppDriver.network(false)
            await d.key("o")
            await d.drag(Point(700, 300), Point(900, 420))
            try await d.until("it says so") { d.app.chromeModel.status.map { $0.text != "Saved" && $0.text != "Saving…" } == true }
            try await d.shoot("offline-\(board.name.lowercased())")
            XCTAssertEqual(d.store.elements.count, 2)
            await d.key("d")
            await d.drag(Point(400, 500), Point(600, 620))
            try await AppDriver.network(true)
            try await d.until("saved again", 45) { d.app.chromeModel.status?.text == "Saved" }
            var kept = 0
            for _ in 0..<40 where kept != 3 {
                kept = Self.elements(try await api.getBoard(board.id)).count
                try await Task.sleep(for: .milliseconds(100))
            }
            XCTAssertEqual(kept, 3, board.name)
            await d.close()
        }
    }

    // MARK: nothing is left behind

    // What was on screen is freed when the window shows something else and when it closes, whatever was going on. In two
    // steps: XCTest empties its autorelease pool, which holds views, only when a test is over. (Run both.)

    private static var held: [Held] = []

    func testFreed1() async throws {
        try await AppDriver.signIn(alice)
        var boards: [String] = []
        for i in 1...3 { boards.append(try await api.createBoard("Left \(i)").id) }
        let shared = try await api.createBoard("Left, shared")
        _ = try await api.sharing.invite(shared.id, bob.username, .editor)
        // SwiftUI takes the last views away in step with a display.
        AppDriver.onScreen = true
        defer { AppDriver.onScreen = false }
        let d = try await AppDriver.openBoard(.board(id: boards[0]), size: NSSize(width: 900, height: 640))
        for id in boards {
            if id != boards[0] {
                await d.model.go(.board(id: id))
                try await d.untilBoard()
            }
            Self.held.append(try await leaveForHome(d, id))
        }
        AppDriver.onScreen = false
        Self.held.append(try await closeWindow(.board(id: shared.id)))
        try await api.logout()
        await AppModel.shared.detect()
        Self.held.append(try await closeWindow(.board(id: nil)))
        for _ in 0..<20 { try await Task.sleep(for: .milliseconds(50)) }
        // The window with the home page in it is still there.
        XCTAssertEqual(AppModel.shared.windows.count, 1)
    }

    func testFreed2() async throws {
        try XCTSkipIf(Self.held.isEmpty, "testFreed1 has to run before")
        // AppKit remembers one view that had the focus before (its focus ring), SwiftUI one that was under the pointer, until
        // the next one: so the last board left may stay until something else is used. No more than that.
        let d = try await AppDriver.open(.home, size: NSSize(width: 900, height: 640))
        try await d.until("home") { HomeModel.on(d.model)?.phase == .ready }
        for controller in AppModel.shared.windows.compactMap({ $0.nsWindow?.windowController as? MainWindowController }) {
            let d = AppDriver(controller, NSSize(width: 900, height: 640))
            await d.click(Point(450, 120))
            await d.key("Tab")
            await d.move(Point(300, 300))
            await d.move(Point(450, 400))
        }
        // The three left for home: SwiftUI's cache of what can be clicked in the window keeps the small model of the last bars.
        var bars = 0
        for held in Self.held { bars += try await freed(held, but: "left for home: chrome model") }
        XCTAssertLessThanOrEqual(bars, 1, "it does not add up")
        Self.held = []
    }

    /// Uses all of the board, so that everything lazy is there, and leaves off in the middle of typing.
    private func use(_ d: AppDriver) async throws {
        await d.key("t")
        await d.click(Point(500, 500))
        await d.type("a $x^2$")
        await d.key("Escape")
        await d.key("g")
        await d.settle(200)
        await d.key("Escape")
        await d.key("v")
        await d.click(Point(800, 580))
        await d.key("t")
        await d.click(Point(400, 420))
        await d.type("typing")
    }

    private func leaveForHome(_ d: AppDriver, _ id: String) async throws -> Held {
        try await use(d)
        let held = Held("left for home", d)
        await d.model.go(.home)
        try await d.until("home") { HomeModel.on(d.model)?.phase == .ready }
        let saved = try await api.getBoard(id)
        XCTAssertTrue(Self.elements(saved).contains { $0["text"] == "typing" }, "what was being typed is saved")
        return held
    }

    private func closeWindow(_ route: Route) async throws -> Held {
        let d = try await AppDriver.openBoard(route)
        try await use(d)
        let held = Held("closed \(route == .board(id: nil) ? "local" : "shared")", d, window: true)
        let closed = await d.pressClose()
        XCTAssertTrue(closed)
        FakeFront.window = nil
        return held
    }

    /// How many of `but` are left. Anything else that is left fails.
    private func freed(_ held: Held, but allowed: String, file: StaticString = #filePath, line: UInt = #line) async throws -> Int {
        var left: [String] { held.left.filter { $0 != allowed } }
        for _ in 0..<60 where !left.isEmpty {
            for w in AppModel.shared.windows { w.nsWindow?.displayIfNeeded() }
            CATransaction.flush()
            try await Task.sleep(for: .milliseconds(50))
        }
        if !left.isEmpty, let seconds = ProcessInfo.processInfo.environment["QUICKWB_E2E_HOLD"].flatMap(Double.init) {
            // For `leaks --trace=<address> <pid>`.
            Logger(subsystem: "QuickWB", category: "e2e").notice("held \(getpid()) \(held.addresses, privacy: .public)")
            try await Task.sleep(for: .seconds(seconds))
        }
        XCTAssertEqual(left, [], file: file, line: line)
        return held.left.count - left.count
    }

    @MainActor private struct Held {
        private final class Ref { weak var it: AnyObject?; let name: String; init(_ it: AnyObject?, _ name: String) { self.it = it; self.name = name } }
        private var refs: [Ref] = []
        var left: [String] { refs.filter { $0.it != nil }.map(\.name) }
        var addresses: String { refs.compactMap { ref in ref.it.map { "\(ref.name)=\(Unmanaged.passUnretained($0).toOpaque())" } }.joined(separator: "; ") }

        init(_ name: String, _ d: AppDriver, window: Bool = false) {
            let app = d.app
            var all = [
                ("app", app), ("store", app.store), ("canvas", app.canvasView), ("tools", app.tools), ("actions", app.actions), ("chrome model", app.chromeModel),
                ("text editor", app.textEditor), ("graph editor", app.graphEditor), ("images", app.images),
            ] as [(String, AnyObject?)]
            if window { all += [("window model", d.model), ("content", d.root), ("controller", d.controller)] }
            for (what, it) in all {
                XCTAssertNotNil(it, "\(name): \(what)")
                refs.append(Ref(it, "\(name): \(what)"))
            }
        }
    }
}
