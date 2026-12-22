import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Opening boards: the account's (src/account/account.ts), a share link (src/collab/shareopen.ts, tests/sharelink.test.ts),
/// and a guest's board (src/collab/guestboard.ts).
@MainActor final class ShareGuestTests: XCTestCase {
    private var table: ShareTable!
    private var server: FakeServer { table.server }
    private var window: WindowModel { table.window }

    override func setUp() async throws {
        await MainActor.run {
            ShellTestSupport.prepare()
            table = ShareTable()
        }
    }
    override func tearDown() async throws { await MainActor.run { table.close(); table = nil } }

    private func rect(_ id: String, _ x: Double = 0) -> WBElement { ShareTable.rect(id, x) }
    private var room: [String] { Serialize.sanitizeElements(server.roomElements("b1")).map(\.id) }

    @discardableResult private func openGuest(_ role: BoardRole = .editor) async throws -> GuestBoard {
        let board = server.addBoard("b1", [rect("a").json], shared: true)
        board.name = "Plan"
        board.ownerId = "u2"
        board.members["u1"] = role
        return try await table.openAsGuest()
    }

    // MARK: a guest's board

    func testAGuestEditsLive() async throws {
        let guest = try await openGuest()
        XCTAssertEqual(table.chrome.badge, ChromeModel.Badge(icon: .user, text: "Guest", help: ShareLink.guestLabel(.editor)))
        XCTAssertEqual(table.chrome.name, "Plan")
        XCTAssertNil(table.chrome.rename)
        XCTAssertNil(table.chrome.share)
        XCTAssertEqual(table.status, "Saved")
        XCTAssertEqual(table.app.accountMenu?().count, 1)
        table.add(rect("b", 20))
        table.store.setCamera(Camera(x: 3, y: 3, z: 1))
        try await table.saved()
        await table.clock.advance(60_000)
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertTrue(table.api.views.isEmpty, "the camera stays here")
        XCTAssertNotNil(guest.live?.room)
        XCTAssertEqual(window.route, .share(token: "tok"))
    }

    func testTheCardsOfAGuestReportThemselves() async throws {
        let guest = try await openGuest()
        let app = table.app!
        for (width, height) in [(720.0, 480.0), (1300, 700)] {
            let shown = try await NSWindow.offscreen(width, height, BoardChromeView(app: app) { BoardTopCards(app: app, rules: $0, session: guest) })
            XCTAssertEqual(Set(app.chrome.shown.keys), ["menu", "topleft", "toolbar", "zoom", "signin", "share"])
            XCTAssertEqual(app.chrome.freeArea(width, height).y, WindowMetrics.barTop + WindowMetrics.barHeight + ChromeLayout.clearance)
            shown.contentView = nil
            shown.close()
        }
    }

    func testAViewingGuestAndARoleChange() async throws {
        try await openGuest(.viewer)
        XCTAssertEqual(table.chrome.badge?.help, ShareLink.guestLabel(.viewer))
        XCTAssertEqual(table.status, "View only")
        XCTAssertEqual(window.shareToasts, [LiveStatus.viewOnlyMessage])
        server.boards["b1"]!.members["u1"] = .editor
        server.drop("b1", "u1", .role)
        try await table.until("editing") { table.store.access == .live }
        XCTAssertEqual(table.chrome.badge?.help, ShareLink.guestLabel(.editor))
    }

    func testADeletedLink() async throws {
        let guest = try await openGuest()
        server.boards["b1"]!.members["u1"] = nil
        server.drop("b1", "u1", .gone)
        try await table.until("told") { window.hasModal }
        let dialog = try XCTUnwrap(window.shareFront(Kit.ChoiceDialog<Bool>.self))
        XCTAssertTrue(dialog.message.hasPrefix(ShareLink.deadLinkMessage), dialog.message)
        XCTAssertEqual(dialog.choices.map(\.label), ["Save to a file", "Go to the home page"])
        let view = window.viewID
        dialog.finish(false)
        try await table.until("home") { window.viewID != view }
        XCTAssertEqual(window.route, .home)
        XCTAssertTrue(guest.disposed)
    }

    /// Quitting takes the dialog away (AppDelegate) and asks about the changes: a guest's board stays as well.
    func testQuittingFromADeadLink() async throws {
        for unsaved in [true, false] {
            let guest = try await openGuest()
            if unsaved {
                server.fail("POST boards/b1/live/ops", .network, .network, .network)
                table.add(rect("mine", 20))
                await settle()
            }
            server.boards["b1"]!.members["u1"] = nil
            server.drop("b1", "u1", .gone)
            try await table.until("told") { window.hasModal }
            let view = window.viewID
            let quitting = Task { [window] in
                await AppModel.whoStays([window]) { window in
                    window.closeModals()
                    return await window.mayLeave(.home)
                }
            }
            if unsaved { try await window.shareAnswer(false) }
            let stays = await quitting.value
            XCTAssertEqual(stays === window, unsaved, "asked only when something would be lost")
            await settle()
            XCTAssertEqual(window.viewID, view)
            XCTAssertFalse(guest.disposed)
            XCTAssertEqual(table.ids, unsaved ? ["a", "mine"] : ["a"])
            table.close()
            table = ShareTable()
        }
    }

    func testAGuestLeavingSavesOrAsks() async throws {
        try await openGuest()
        table.add(rect("b", 20))
        let left = await window.mayLeave(.home)
        XCTAssertTrue(left)
        XCTAssertEqual(room, ["a", "b"])
        table.api.base = URL(string: "https://example.org")!
        for _ in 0..<2 { server.fail("POST boards/b1/live/ops", .status(413, "too_large")) }
        table.add(rect("c", 40))
        let leaving = Task { await window.mayLeave(.home) }
        let question = try await window.shareAnswer(false)
        XCTAssertEqual(question.title, "Some changes are not saved")
        let stayed = await leaving.value
        XCTAssertFalse(stayed)
    }

    func testAGuestLeavingTakesWhatIsTypedIntoTheGraphPanel() async throws {
        try await openGuest()
        table.add(EditorsGraphBench.graph("g", ["y = x"]))
        let (graph, field) = table.typing()
        defer { graph.dispose() }
        let left = await window.mayLeave(.home)
        XCTAssertTrue(left)
        XCTAssertFalse(field.typed)
        let saved = Serialize.sanitizeElements(server.roomElements("b1")).first { $0.id == "g" }
        XCTAssertEqual(saved?.graph?.curves.map(GraphModel.curveToLine), ["y = x^2"])
    }

    func testAGuestSignsInAndKeepsTheBoard() async throws {
        let guest = try await openGuest()
        table.add(rect("b", 20))
        let view = window.viewID
        let signing = Task { await guest.signIn() }
        try await table.until("the dialog") { window.shareFront(AuthDialogView.self) != nil }
        XCTAssertEqual(window.shareFront(AuthDialogView.self)?.intro, ShareLink.guestSignInNote(false, nil))
        window.modals.last?.cancel()
        await signing.value
        XCTAssertEqual(window.viewID, view)
        // Account… of a guest is signing in.
        table.app.actions.openAccount()
        try await table.until("the dialog again") { window.shareFront(AuthDialogView.self) != nil }
        window.modals.last?.cancel()
        await settle()
        XCTAssertFalse(guest.disposed)
        XCTAssertEqual(window.route, .share(token: "tok"))
    }

    // MARK: opening a share link

    private func visit(_ stub: ShareStub, _ startup: Startup) -> Visit { Visit(api: Api(base: URL(string: "https://qwb.test/")!, transport: stub), startup: startup) }
    private var linkInfo: JSONValue {
        ["boardId": "b9", "boardName": "Plan", "role": "viewer", "owner": ShareFixture.json(ShareFixture.user("olga"))]
    }
    private var record: JSONValue {
        [
            "meta": ShareFixture.meta("b9", "Plan", ShareFixture.user("olga"), role: "viewer", manage: false, via: "link", shared: true),
            "data": ["document": ["elements": [rect("a").json]], "prefs": [:], "theme": "dark"], "assets": [], "live": ["epoch": "e", "seq": 3], "view": .null, "aiOff": [],
        ]
    }

    func testJoiningWithAnAccount() async throws {
        let stub = ShareStub()
        stub.on("POST share/join", ShareFixture.meta("b9", "Plan", ShareFixture.user("olga"), role: "editor", manage: false, via: "member", shared: true))
        let open = ShareOpen(window, visit(stub, .user(ShareFixture.me("alice"), signupAllowed: false)), "secret")
        guard case .member(let id) = await open.open() else { return XCTFail("not joined: \(open.phase)") }
        XCTAssertEqual(id, "b9")
        XCTAssertEqual(window.route, .board(id: "b9"), "the token does not stay")
        XCTAssertEqual(stub.asked.count, 1)
    }

    func testOpeningAsAGuest() async throws {
        Route.rememberView(.home, .light)
        for (startup, name) in [(Startup.guest(signupAllowed: true), nil), (.expired(username: "alice", signupAllowed: true), "alice")] as [(Startup, String?)] {
            let stub = ShareStub()
            stub.on("GET share", linkInfo)
            stub.on("GET boards/b9", record)
            let open = ShareOpen(window, visit(stub, startup), "secret")
            guard case .guest(let guest) = await open.open() else { return XCTFail("not open: \(open.phase) \(stub.asked)") }
            XCTAssertEqual(guest.info.boardName, "Plan")
            XCTAssertEqual(guest.store.elements.map(\.id), ["a"])
            XCTAssertEqual(guest.store.theme, .light, "never the owner's theme")
            XCTAssertEqual(guest.username, name)
            XCTAssertTrue(guest.signupAllowed)
            XCTAssertEqual(stub.header("GET boards/b9", Contract.linkHeader), "secret")
            XCTAssertNil(guest.account.linkToken)
        }
    }

    func testASessionThatEndedBeforeJoiningOpensAsAGuest() async throws {
        let stub = ShareStub()
        stub.refuse("POST share/join", 401, "unauthenticated")
        stub.on("GET share", linkInfo)
        stub.on("GET boards/b9", record)
        let open = ShareOpen(window, visit(stub, .user(ShareFixture.me("alice"), signupAllowed: false)), "secret")
        guard case .guest = await open.open() else { return XCTFail("not open: \(open.phase) \(stub.asked)") }
    }

    func testLinksThatCannotBeOpened() async throws {
        for (status, code, title, retry) in [
            (404, "not_found", "This link does not open a board", false), (403, "outside_sharing", "", false), (429, "rate_limited", "", true), (0, "", "", true),
        ] {
            let stub = ShareStub()
            stub.refuse("POST share/join", status, code)
            let open = ShareOpen(window, visit(stub, .user(ShareFixture.me("alice"), signupAllowed: false)), "secret")
            let opening = Task { await open.open() }
            try await shareUntil("a problem \(code)") { if case .failed = open.phase { true } else { false } }
            guard case .failed(let problem) = open.phase else { return }
            if !title.isEmpty { XCTAssertEqual(problem.title, title) }
            XCTAssertEqual(problem.retry, retry, code)
            XCTAssertFalse(problem.message.contains("secret"))
            // Trying again asks again.
            stub.on("POST share/join", ShareFixture.meta("b9", "Plan", ShareFixture.user("olga"), role: "editor", manage: false, via: "member", shared: true))
            open.retry()
            guard case .member = await opening.value else { return XCTFail("not joined") }
        }
        // No token at all: no request is made for it; and leaving the window ends it.
        let stub = ShareStub()
        let open = ShareOpen(window, visit(stub, .guest(signupAllowed: false)), "")
        let opening = Task { await open.open() }
        try await shareUntil("a problem") { if case .failed = open.phase { true } else { false } }
        XCTAssertEqual(stub.asked, [])
        opening.cancel()
        let ended = await opening.value
        XCTAssertNil(ended)
    }

    // MARK: opening a board of the account

    private func account(_ boardId: String?) -> AccountBoard { AccountBoard(window, table.api, ShareApi.user("u1", server), boardId) }

    func testOpeningABoardOfTheAccount() async throws {
        server.addBoard("b1", [rect("a").json])
        server.addBoard("b2", [rect("b").json])
        window.leaveHandoff(Handoff(username: "alice", view: .init(boardId: "b2", camera: Camera(x: 7, y: 8, z: 2)), notice: "Hello."))
        let opened = await account("b2").open()
        let session = try XCTUnwrap(opened)
        XCTAssertEqual(session.store.elements.map(\.id), ["b"])
        XCTAssertEqual(session.store.camera, Camera(x: 7, y: 8, z: 2))
        XCTAssertEqual(session.notice, "Hello.")
        XCTAssertTrue(session.settingsLoaded)
        XCTAssertEqual(Pointers.readPointer(), AccountPointer(username: "alice", boardId: "b2"))
        // The Solve settings of the account go to the server from here on.
        var solve = SolveSettingsStore.loadSolveSettings()
        solve.instructions = "Short."
        SolveSettingsStore.saveSolveSettings(solve)
        try await shareUntil("stored") { table.api.settings?.instructions == "Short." }
        session.detach()
        // Without a board in the route: the one opened last.
        let again = await account(nil).open()
        XCTAssertEqual(again?.board.meta.id, "b2")
        again?.detach()
    }

    func testABoardThatCannotBeOpened() async throws {
        server.addBoard("b1", [rect("a").json])
        server.addBoard("b2", [rect("b").json]).name = "Other"
        server.fail("GET boards/b1", .status(500, "internal"), .status(500, "internal"), .status(500, "internal"))
        let view = window.viewID
        let model = account("b1")
        let opening = Task { await model.open() }
        func failure() -> AccountBoard.Failure? { if case .failed(let f) = model.phase { f } else { nil } }
        try await shareUntil("the other boards") { failure()?.others != nil }
        XCTAssertEqual(failure()?.others?.map(\.name), ["Other"])
        XCTAssertTrue(failure()!.message.hasSuffix(" Nothing was changed."), failure()!.message)
        XCTAssertFalse(failure()!.expired)
        model.retry()
        try await shareUntil("tried again") { server.calls.filter { $0.name == "GET boards/b1" }.count == 2 && failure() != nil }
        table.api.refusals["logout"] = .network
        await model.signOut()
        XCTAssertEqual(failure()?.note, "Cannot reach the server.")
        XCTAssertEqual(window.viewID, view)
        model.openInstead("b2")
        let session = await opening.value
        XCTAssertEqual(session?.store.elements.map(\.id), ["b"])
        session?.detach()
    }

    func testStartingANewBoardInstead() async throws {
        server.addBoard("b1", [rect("a").json])
        server.fail("GET boards/b1", .status(500, "internal"))
        let model = account("b1")
        let opening = Task { await model.open() }
        try await shareUntil("a failure") { if case .failed(let f) = model.phase { f.others != nil } else { false } }
        await model.startNewBoard()
        let session = await opening.value
        XCTAssertEqual(session?.board.meta.name, "New board")
        XCTAssertEqual(session?.board.fresh, true)
        session?.detach()
    }

    func testTheSessionEndedBeforeTheBoardCouldBeOpened() async throws {
        server.addBoard("b1", [rect("a").json])
        server.user = nil
        let view = window.viewID
        let model = account("b1")
        let opening = Task { await model.open() }
        try await shareUntil("a failure") { if case .failed = model.phase { true } else { false } }
        guard case .failed(let failure) = model.phase else { return }
        XCTAssertTrue(failure.expired)
        XCTAssertNil(failure.others)
        model.retry()
        XCTAssertNotEqual(window.viewID, view, "the window starts again and says so")
        opening.cancel()
        let session = await opening.value
        XCTAssertNil(session)
    }

    // MARK: looks

    func testCards() async throws {
        guard ProcessInfo.processInfo.environment["RENDER_DIR"] != nil else { throw XCTSkip("no RENDER_DIR") }
        server.addBoard("b1", [rect("a").json])
        server.addBoard("b2", []).name = "Physics homework"
        server.addBoard("b3", []).name = "A board whose name is so long that it does not fit on one line of the card"
        server.fail("GET boards/b1", .status(500, "internal"))
        let model = account("b1")
        let opening = Task { await model.open() }
        try await shareUntil("the other boards") { if case .failed(let f) = model.phase { f.others != nil } else { false } }
        let open = ShareOpen(window, visit(ShareStub(), .guest(signupAllowed: false)), "")
        let linking = Task { await open.open() }
        try await shareUntil("a problem") { if case .failed = open.phase { true } else { false } }
        try await ShellRenderTests.render("open-failed", width: 720, height: 480, AccountBoardCard(model: model))
        try await ShellRenderTests.render("link-failed", width: 720, height: 480, ShareOpenCard(model: open))
        try await ShellRenderTests.render("opening", width: 720, height: 480, settle: .milliseconds(600), OpeningCard(loading: "Opening your board… file 3 of 12") { EmptyView() })
        opening.cancel()
        linking.cancel()
    }
}
