import AppKit
import XCTest
@testable import QuickWB

/// The home page's behaviour, without its views, over boards a test makes up.
@MainActor final class HomeModelTests: XCTestCase {
    private let wait = { (what: String, done: () -> Bool) async throws in try await HomeBench.wait(what, done) }
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    // MARK: the list

    func testLoading() async throws {
        let bench = HomeBench("Physics", "Algebra")
        bench.backend.hold = ["list"]
        let model = bench.model
        model.start(bench.backend)
        XCTAssertEqual(model.phase, .loading)
        XCTAssertEqual(model.status, "Loading your boards…")
        try await wait("asked") { bench.backend.held["list"] != nil }
        bench.backend.release("list")
        try await wait("ready") { model.phase == .ready }
        XCTAssertEqual(bench.ids, ["physics", "algebra"])
        XCTAssertEqual(model.status, "2 boards")
        XCTAssertFalse(model.noneMine)
        XCTAssertTrue(HomeModel.on(bench.window) === model)
        model.dispose()
        XCTAssertNil(HomeModel.on(bench.window))
    }

    func testNoticesComeWithTheList() async throws {
        let bench = HomeBench("A")
        bench.backend.said = [HomeNotice(id: "n", text: "Hello", actions: [])]
        bench.backend.hold = ["notices"]
        bench.model.start(bench.backend)
        try await wait("asked") { bench.backend.held["notices"] != nil && bench.backend.calls.contains("list") }
        XCTAssertEqual(bench.model.phase, .loading, "waits a moment for the notices")
        bench.backend.release("notices")
        try await wait("ready") { bench.model.phase == .ready }
        XCTAssertEqual(bench.model.notices.map(\.id), ["n"])

        // Never for long.
        let slow = HomeBench("A")
        slow.backend.said = [HomeNotice(id: "n", text: "Hello", actions: [])]
        slow.backend.hold = ["notices"]
        slow.model.start(slow.backend)
        try await wait("ready without them") { slow.model.phase == .ready }
        XCTAssertTrue(slow.model.notices.isEmpty)
        slow.backend.release("notices")
        try await wait("there later") { slow.model.notices.count == 1 }
    }

    /// The network is back, and there is still no server: the page stays and tries its list again.
    func testNetworkBack() async throws {
        for startup in [Startup.guest(signupAllowed: true), .none] {
            let window = WindowModel(route: .home), view = window.viewID
            let api = Api(base: NetTest.base, transport: FakeTransport { _ in .empty(404) })
            let page = HomePage(window, Visit(api: api, startup: startup), cache: ThumbnailCache()) { nil }
            let backend = HomeFakeBackend()
            backend.boards = [HomeBoard(id: "a", name: "A", updatedAt: 1)]
            backend.failing["list"] = HomeFakeBackend.Refusal()
            backend.isOffline = true
            page.model.start(backend)
            try await wait("offline") { if case .failed(true, _) = page.model.phase { true } else { false } }
            backend.isOffline = false
            await page.online()
            try await wait("ready") { page.model.phase == .ready }
            XCTAssertEqual(window.viewID, view)
            page.dispose()
        }
    }

    func testFailures() async throws {
        let bench = HomeBench("A")
        bench.backend.failing["list"] = HomeFakeBackend.Refusal(text: "Try later.")
        let model = bench.model
        model.start(bench.backend)
        try await wait("failed") { model.phase == .failed(offline: false, text: "Try later.") }
        XCTAssertEqual(model.status, "Could not load your boards.")
        bench.backend.failing["list"] = HomeFakeBackend.Refusal()
        bench.backend.isOffline = true
        model.load()
        try await wait("offline") { if case .failed(true, _) = model.phase { true } else { false } }
        XCTAssertEqual(model.status, "You are offline. Your boards could not be loaded.")
        // Coming back tries again by itself.
        model.cameBack()
        try await wait("ready") { model.phase == .ready }

        // Once there, the boards stay.
        bench.backend.failing["list"] = HomeFakeBackend.Refusal()
        model.reload()
        try await wait("stale") { model.stale != nil }
        XCTAssertEqual(model.stale, "You are offline. These are your boards as they were when last loaded.")
        XCTAssertEqual(bench.ids, ["a"])
        bench.backend.isOffline = false
        bench.backend.failing["list"] = HomeFakeBackend.Refusal()
        model.reload()
        try await wait("the other reason") { model.stale?.hasPrefix("The list could not be refreshed.") == true }
        model.reload()
        try await wait("fresh") { model.stale == nil }

        // The session ended: a reload answers it, nothing is said.
        bench.backend.ended = true
        bench.backend.failing["list"] = HomeFakeBackend.Refusal()
        model.reload()
        try await wait("asked") { bench.backend.failing.isEmpty }
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertNil(model.stale)
        XCTAssertEqual(bench.toasts, [])
    }

    func testNoStorage() async throws {
        let bench = HomeBench()
        bench.model.start(nil)
        XCTAssertEqual(bench.model.phase, .noStorage)
        XCTAssertFalse(bench.model.enabled)
        bench.model.newBoard()
        XCTAssertFalse(bench.model.drop([try HomeBench.file("a.qwb")]))
        XCTAssertFalse(bench.model.busy)
    }

    /// An answer that a later one overtook is dropped.
    func testOldAnswer() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        bench.backend.hold = ["list"]
        model.reload()
        try await wait("held") { bench.backend.held["list"] != nil }
        let first = bench.backend.held.removeValue(forKey: "list")
        bench.backend.hold = []
        bench.backend.boards.append(HomeBoard(id: "b", name: "B", updatedAt: 5))
        model.reload()
        try await wait("the later one") { bench.ids.count == 2 }
        bench.backend.boards = []
        first?.resume()
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(bench.ids.count, 2)
    }

    func testSearchAndSort() async throws {
        let bench = HomeBench("Lecture 10", "lecture 2", "Résumé")
        bench.backend.boards.append(HomeBoard(id: "s", name: "Shared lecture", updatedAt: 1, access: .init(role: .viewer, manage: false, via: .member)))
        let model = try await bench.loaded()
        XCTAssertEqual(model.sections.map(\.group.title), ["My boards", "Shared with me"])
        XCTAssertEqual(model.others, 1)
        model.order = .name
        XCTAssertEqual(bench.ids, ["lecture 2", "lecture 10", "résumé", "s"])
        XCTAssertEqual(LocalStorage.string("quickwb.home.sort"), "name")
        XCTAssertEqual(HomeModel(window: WindowModel(route: .home), place: "").order, .name, "kept")
        model.query = " resume"
        XCTAssertEqual(bench.ids, ["résumé"])
        XCTAssertEqual(model.status, "1 board matches")
        model.query = "lecture"
        XCTAssertEqual(model.sections.map(\.cards.count), [2, 1])
        XCTAssertEqual(model.status, "3 boards match")
        model.query = "nothing like it"
        XCTAssertTrue(model.sections.isEmpty)
        XCTAssertTrue(model.searching)
        XCTAssertEqual(model.status, "0 boards match")
        let asked = model.searchFocus
        model.clearSearch()
        XCTAssertEqual(bench.ids.count, 4)
        XCTAssertEqual(model.searchFocus, asked + 1)
    }

    func testNoneMine() async throws {
        let bench = HomeBench()
        let model = try await bench.loaded()
        XCTAssertTrue(model.noneMine)
        XCTAssertEqual(model.others, 0)
        XCTAssertEqual(model.sections.map(\.id), ["mine"])
        XCTAssertEqual(model.status, "0 boards")
        model.query = "x"
        XCTAssertFalse(model.noneMine)
        XCTAssertTrue(model.sections.isEmpty)
        model.query = ""
        bench.backend.boards = [HomeBoard(id: "s", name: "S", updatedAt: 1, access: .init(role: .editor, manage: false, via: .member))]
        model.reload()
        try await wait("the other's board") { model.others == 1 }
        XCTAssertTrue(model.noneMine)
    }

    func testClock() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        XCTAssertEqual(model.now, bench.clock)
        bench.clock += 60_000
        model.cameBack()
        XCTAssertEqual(model.now, bench.clock)
    }

    // MARK: the keyboard

    func testArrowKeys() async throws {
        let bench = HomeBench("A", "B", "C", "D", "E")
        bench.backend.boards += [1, 2].map { HomeBoard(id: "s\($0)", name: "S\($0)", updatedAt: 9 - Double($0), access: .init(role: .editor, manage: false, via: .member)) }
        let model = try await bench.loaded()
        model.columns = 3
        // a b c / d e // s1 s2
        func go(_ keys: HomeModel.Key...) -> String? { keys.forEach(model.step); return model.current }
        XCTAssertEqual(go(.right), "a", "on none yet: the first")
        XCTAssertEqual(go(.right, .right), "c")
        XCTAssertEqual(go(.right), "d", "into the next row")
        XCTAssertEqual(go(.left), "c")
        XCTAssertEqual(go(.down), "e", "the last of a shorter row")
        XCTAssertEqual(go(.down), "s2", "into the next group")
        XCTAssertEqual(go(.down), "s2")
        XCTAssertEqual(go(.up, .up), "b")
        XCTAssertEqual(go(.up), "b")
        XCTAssertEqual(go(.end), "s2")
        XCTAssertEqual(go(.right), "s2")
        XCTAssertEqual(go(.home), "a")
        XCTAssertEqual(go(.left), "a")
        model.query = "S"
        XCTAssertNil(model.current, "not a card that is not shown")
        model.query = ""
        model.focusCards("gone")
        XCTAssertNil(model.current)
        model.focusCards("d")
        XCTAssertEqual(model.current, "d")
        XCTAssertEqual(model.cardFocus, 1)
    }

    // MARK: actions

    func testMenu() async throws {
        let bench = HomeBench("A")
        bench.backend.boards.append(HomeBoard(id: "s", name: "S", updatedAt: 1, access: .init(role: .viewer, manage: false, via: .member)))
        let model = try await bench.loaded()
        XCTAssertEqual(model.menu(model.sections[0].cards[0]).homeLabels, ["Open", "Open in New Window", "Rename…", "Share…", "Duplicate", "-", "Delete…"])
        XCTAssertEqual(model.menu(model.sections[1].cards[0]).homeLabels, ["Open", "Open in New Window", "Duplicate", "-", "Leave…"])
        // Not even asked: this user may not.
        model.act(.delete, model.sections[1].cards[0].board)
        XCTAssertFalse(bench.window.hasModal)
        XCTAssertFalse(model.busy)
        try model.menu(model.sections[0].cards[0]).homeChoose("Open")
        try await wait("open") { bench.window.route == .board(id: "a") }
    }

    func testNewBoard() async throws {
        let bench = HomeBench("Untitled board")
        let model = try await bench.loaded()
        model.newBoard()
        try await wait("open") { bench.window.route == .board(id: "new1") }
        XCTAssertTrue(bench.backend.calls.contains("create Untitled board 2 @me"))
        XCTAssertTrue(bench.menus.isEmpty)
    }

    func testNewBoardSomewhere() async throws {
        let bench = HomeBench("A")
        bench.backend.places = [HomeDestination(id: nil, name: "My boards"), HomeDestination(id: "o1", name: "Maths club")]
        bench.backend.hold = ["destinations"]
        let model = try await bench.loaded()
        model.newBoard()
        model.newBoard()
        XCTAssertTrue(model.making, "waits until it knows where a board can go")
        bench.backend.release("destinations")
        try await wait("the menu") { !bench.menus.isEmpty }
        XCTAssertEqual(bench.menus.map(\.homeLabels), [["# New board in", "My boards", "Maths club"]])
        XCTAssertFalse(model.making)
        try bench.menus[0].homeChoose("Maths club")
        try await wait("open") { bench.window.route == .board(id: "new1") }
        XCTAssertTrue(bench.backend.calls.contains("create Untitled board @o1"))
    }

    func testNewBoardFails() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        bench.backend.failing["create"] = HomeFakeBackend.Refusal(text: "Your storage is full.")
        model.newBoard()
        try await wait("said") { bench.toasts == ["Your storage is full."] }
        XCTAssertFalse(model.making)
        XCTAssertEqual(bench.window.route, .home)
    }

    func testRename() async throws {
        let bench = HomeBench("A", "B")
        let model = try await bench.loaded()
        model.focusCards("a")
        model.act(.rename, model.currentCard!.board)
        bench.backend.failing["rename"] = HomeFakeBackend.Refusal(text: "Not now.")
        let first = try await HomeBench.submit(bench.window, "New")
        XCTAssertEqual(first, "Not now.")
        XCTAssertTrue(bench.window.hasModal, "stays, with the reason")
        bench.backend.failing["rename"] = HomeFakeBackend.Refusal(text: "")
        let second = try await HomeBench.submit(bench.window, "New")
        XCTAssertEqual(second, "Could not rename the board.")
        let third = try await HomeBench.submit(bench.window, "  New  ")
        XCTAssertEqual(third, "")
        try await wait("closed") { !bench.window.hasModal }
        XCTAssertEqual(model.boards.map(\.name).sorted(), ["B", "New"])
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("rename") }.last, "rename a New")
        // The same name, or none: nothing is sent.
        let count = bench.backend.calls.count
        for text in ["", "  ", "New"] {
            model.rename(model.boards.first { $0.id == "a" }!)
            let problem = try await HomeBench.submit(bench.window, text)
            XCTAssertEqual(problem, "")
            try await wait("closed") { !bench.window.hasModal }
        }
        XCTAssertEqual(bench.backend.calls.count, count)
    }

    func testDuplicate() async throws {
        let bench = HomeBench("A", "B")
        let model = try await bench.loaded()
        bench.backend.hold = ["duplicate"]
        let card = model.sections[0].cards[0]
        model.act(.duplicate, card.board)
        try await wait("busy") { card.busy }
        XCTAssertEqual(model.status, "Duplicating A")
        // Another action meanwhile is dropped.
        model.act(.duplicate, model.sections[0].cards[1].board)
        bench.backend.release("duplicate")
        try await bench.settled()
        XCTAssertFalse(card.busy)
        XCTAssertEqual(bench.toasts, ["Duplicated as “A copy”"])
        XCTAssertEqual(model.current, "new1")
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("duplicate") }, ["duplicate a A copy"])
    }

    func testDelete() async throws {
        let bench = HomeBench("A", "B", "C")
        bench.backend.boards[1].shared = true
        let model = try await bench.loaded()
        let b = model.sections[0].cards[1]
        model.focusCards("b")
        model.act(.delete, b.board)
        let no = try await HomeBench.answer(bench.window, false)
        XCTAssertEqual(no.title, "Delete this board?")
        XCTAssertEqual(no.message, "“B” and its files are removed for good for everyone who can open it. This cannot be undone.")
        XCTAssertTrue(no.danger)
        try await bench.settled()
        XCTAssertFalse(bench.backend.calls.contains("remove b"))

        bench.backend.stillOpen = true
        model.act(.delete, b.board)
        try await HomeBench.answer(bench.window, true)
        try await bench.settled()
        XCTAssertEqual(bench.toasts, ["“B” is open in another window. Close it there first."])
        XCTAssertEqual(bench.ids, ["a", "b", "c"])

        bench.backend.stillOpen = false
        model.act(.delete, b.board)
        try await HomeBench.answer(bench.window, true)
        try await bench.settled()
        XCTAssertEqual(bench.ids, ["a", "c"])
        XCTAssertEqual(model.current, "c", "the keyboard stays where the card was")
        model.act(.delete, model.currentCard!.board)
        try await HomeBench.answer(bench.window, true)
        try await bench.settled()
        XCTAssertEqual(model.current, "a", "or goes to the one before")
        model.leaveCards()
        model.act(.delete, model.sections[0].cards[0].board)
        try await HomeBench.answer(bench.window, true)
        try await bench.settled()
        XCTAssertNil(model.current, "done with the mouse: no ring appears")
        XCTAssertTrue(model.noneMine)
    }

    func testDeleteAndLeaveSomebodyElses() async throws {
        let bench = HomeBench()
        let dana = HomePerson(id: "d", username: "dana", displayName: "Dana Kim")
        bench.backend.boards = [
            HomeBoard(id: "o", name: "Org board", updatedAt: 3, access: .init(role: .editor, manage: true, via: .org), owner: dana, org: OrgRef(id: "x", name: "X"), shared: true),
            HomeBoard(id: "s", name: "Shared", updatedAt: 2, access: .init(role: .viewer, manage: false, via: .member), owner: dana, shared: true),
            HomeBoard(id: "n", name: "Nobody's", updatedAt: 1, access: .init(role: .viewer, manage: false, via: .member)),
        ]
        let model = try await bench.loaded()
        model.act(.delete, model.boards[0])
        let deleting = try await HomeBench.answer(bench.window, false)
        XCTAssertEqual(deleting.message, "Dana Kim’s board “Org board” and its files are removed for good for everyone who can open it. This cannot be undone.")
        try await bench.settled()
        model.act(.leave, model.boards[2])
        let other = try await HomeBench.answer(bench.window, false)
        XCTAssertTrue(other.message.hasSuffix("Its owner can invite you again."))
        try await bench.settled()
        model.act(.leave, model.boards[1])
        let leaving = try await HomeBench.answer(bench.window, true)
        XCTAssertEqual(leaving.title, "Leave this board?")
        XCTAssertEqual(leaving.message, "“Shared” goes from your boards and you can no longer open it. Dana Kim can invite you again.")
        try await bench.settled()
        XCTAssertFalse(bench.ids.contains("s"))
    }

    func testShareRefreshes() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        bench.backend.boards[0].shared = true
        model.act(.share, model.boards[0])
        try await wait("shown") { model.boards[0].shared }
        XCTAssertTrue(bench.backend.calls.contains("share a"))
    }

    func testNoticeActions() async throws {
        let bench = HomeBench("A")
        var done: [String] = []
        let accept = HomeNotice.Action(label: "Accept", run: { done.append("accept"); throw HomeFakeBackend.Refusal() }, errorText: { _ in "It is gone." })
        let decline = HomeNotice.Action(
            label: "Decline", run: { done.append("decline"); bench.backend.said = [] }, confirm: .init(title: "Decline?", message: "Sure?", confirmLabel: "Decline invitation"))
        bench.backend.said = [HomeNotice(id: "n", text: "You are invited.", actions: [accept, decline])]
        let model = try await bench.loaded()
        try await wait("the notice") { model.notices.count == 1 }
        model.answer(accept)
        try await bench.settled()
        XCTAssertEqual(bench.toasts, ["It is gone."])
        XCTAssertEqual(bench.backend.calls.filter { $0 == "notices" }.count, 2, "read again also after a failure")
        model.answer(decline)
        let question = try await HomeBench.answer(bench.window, false)
        XCTAssertEqual(question.title, "Decline?")
        try await bench.settled()
        XCTAssertEqual(done, ["accept"])
        model.answer(decline)
        try await HomeBench.answer(bench.window, true)
        try await bench.settled()
        XCTAssertEqual(done, ["accept", "decline"])
        XCTAssertTrue(model.notices.isEmpty)
    }

    // MARK: importing

    func testImport() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        let good = try HomeBench.file("Lecture 4.qwb", [HomeBench.rect()]), bad = try HomeBench.file("Bad.qwb", raw: "not a board")
        model.pickFiles = { [good, bad, good] }
        await model.pickImport()
        try await bench.settled()
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("import") }, ["import Lecture 4 1", "import Lecture 4 1"])
        XCTAssertEqual(bench.toasts.last, "2 boards imported")
        XCTAssertEqual(bench.toasts.count, 2, "\(bench.toasts)")
        XCTAssertEqual(bench.ids.count, 3)
        XCTAssertEqual(bench.window.route, .home)

        bench.backend.failing["import"] = HomeFakeBackend.Refusal(text: "Only part of it arrived.")
        let lists = bench.backend.calls.filter { $0 == "list" }.count
        model.importFiles([good])
        try await bench.settled()
        XCTAssertEqual(bench.toasts.last, "Only part of it arrived.")
        XCTAssertEqual(bench.backend.calls.filter { $0 == "list" }.count, lists + 1)
        model.importFiles([good.deletingLastPathComponent().appending(path: "missing.qwb")])
        try await bench.settled()
        XCTAssertEqual(bench.window.toasts.last?.kind, .error)
    }

    func testDrop() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        let good = try HomeBench.file("One.QWB", [HomeBench.rect()]), other = try HomeBench.file("a.png", raw: "x")
        XCTAssertFalse(model.drop([other]))
        XCTAssertEqual(bench.toasts, ["Only .qwb board files can be added here. Open a board to add other files to it."])
        XCTAssertTrue(model.drop([other, good]))
        try await bench.settled()
        XCTAssertEqual(bench.toasts.last, "Board imported")
        let dialog = bench.window.busy("Busy")
        XCTAssertFalse(model.drop([good]))
        dialog.close()
    }

    /// From Finder: files that come while something goes on, or before the boards are there, wait; one alone is opened.
    func testOpenFiles() async throws {
        let bench = HomeBench("A")
        let one = try HomeBench.file("One.qwb"), two = try HomeBench.file("Two.qwb")
        bench.model.importFiles([one, two], open: true)
        XCTAssertFalse(bench.model.busy)
        let model = try await bench.loaded()
        try await wait("imported") { bench.toasts == ["2 boards imported"] }
        XCTAssertEqual(bench.window.route, .home)
        bench.backend.hold = ["duplicate"]
        model.act(.duplicate, model.boards.first { $0.id == "a" }!)
        try await wait("held") { bench.backend.held["duplicate"] != nil }
        model.importFiles([one], open: true)
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("import") }.count, 2)
        bench.backend.release("duplicate")
        try await wait("opened") { bench.window.route == .board(id: "new4") }
    }

    // MARK: thumbnails

    func testThumbnails() async throws {
        let bench = HomeBench("A", "B", "C")
        bench.backend.sources["a"] = Thumbnail.Source(elements: [HomeBench.rect()], theme: .light)
        let model = try await bench.loaded()
        let (a, b, c) = (model.sections[0].cards[0], model.sections[0].cards[1], model.sections[0].cards[2])
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertFalse(bench.backend.calls.contains { $0.hasPrefix("thumbnail") }, "only what is on screen")
        bench.backend.failing["thumbnail"] = nil
        model.near(a, true)
        model.near(b, true)
        try await wait("drawn") { a.preview == .ready && b.preview == .empty }
        XCTAssertEqual(a.image?.width, 640)
        XCTAssertEqual(c.preview, .loading)
        bench.backend.failing["thumbnail"] = HomeFakeBackend.Refusal()
        model.near(c, true)
        try await wait("failed") { c.preview == .error }

        // Changed since: drawn again, with the old picture staying until then, and also when that fails.
        let old = a.image
        bench.backend.boards[0].updatedAt += 5
        bench.backend.failing["thumbnail"] = HomeFakeBackend.Refusal()
        model.reload()
        try await wait("asked again") { bench.backend.failing.isEmpty }
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertTrue(a.image === old)
        XCTAssertEqual(a.preview, .ready)
        let count = bench.backend.calls.filter { $0.hasPrefix("thumbnail") }.count
        model.reload()
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("thumbnail") }.count, count, "not over and over")
    }

    /// Back on the page: the pictures are there at once, and drawn again only when the board changed.
    func testThumbnailCache() async throws {
        let bench = HomeBench("A")
        bench.backend.sources["a"] = Thumbnail.Source(elements: [HomeBench.rect()], theme: .light)
        let model = try await bench.loaded()
        model.near(model.sections[0].cards[0], true)
        try await wait("drawn") { model.sections[0].cards[0].preview == .ready }
        model.dispose()
        let again = HomeModel(window: bench.window, place: "", cache: bench.cache)
        again.start(bench.backend)
        try await wait("ready") { again.phase == .ready }
        let card = again.sections[0].cards[0]
        again.near(card, true)
        XCTAssertEqual(card.preview, .ready)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(bench.backend.calls.filter { $0.hasPrefix("thumbnail") }.count, 1)
        bench.cache.clear()
        XCTAssertNil(bench.cache.picture(bench.backend.scope, "a"))
        again.dispose()
    }

    func testDisposed() async throws {
        let bench = HomeBench("A")
        let model = try await bench.loaded()
        bench.backend.hold = ["duplicate"]
        model.act(.duplicate, model.boards[0])
        try await wait("held") { bench.backend.held["duplicate"] != nil }
        model.dispose()
        bench.backend.failing["duplicate"] = HomeFakeBackend.Refusal()
        bench.backend.release("duplicate")
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(bench.toasts, [], "a page that is gone says nothing")
    }
}
