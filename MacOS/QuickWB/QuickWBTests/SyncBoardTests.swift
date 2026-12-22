import Foundation
import XCTest
@testable import QuickWB

/// BoardSync, the loader, the copier and the settings writer (tests/accountsync.test.ts, the board parts of
/// tests/accountload.test.ts and tests/liveboard.test.ts, the writer of tests/accountsettings.test.ts).
@MainActor
final class SyncBoardTests: XCTestCase {
    private nonisolated static let ms = BoardSync.saveDelayMs

    private func rect(_ id: String, _ x: Double = 0) -> WBElement { Build.rect(id, x) }
    private func image(_ id: String, _ assetId: String) -> WBElement {
        WBElement(ElementData(id: id, x: 0, y: 0, w: 10, h: 10, style: Build.style, content: .image(assetId: assetId, page: nil)))
    }
    private func file(_ id: String, _ text: String = "bytes") -> Asset { Asset(id: id, data: Data(text.utf8), mime: "image/png", name: "\(id).png") }

    /// One window with a private board.
    @MainActor
    private final class Window {
        let server: FakeServer
        let board: FakeServer.Board
        let store: Store
        let sync: BoardSync
        let clock: VirtualClock
        var statuses: [SyncStatus] = []
        var sameUser = true
        var shared = 0

        init(
            _ server: FakeServer, _ store: Store, _ clock: VirtualClock, version: Int = 0, known: [String] = [],
            held: [String] = [], clean: Bool = false
        ) {
            self.server = server
            self.store = store
            self.clock = clock
            board = server.boards["b1"]!
            final class Box { weak var window: Window? }
            let box = Box()
            var options = BoardSync.Options(
                api: server.api, boardId: "b1", version: version, known: known, capture: BoardTransfer.createCapture(store, held),
                verifyUser: { box.window?.sameUser ?? true })
            options.onStatus = { status, _ in box.window?.statuses.append(status) }
            options.clean = clean
            options.timers = clock
            options.onShared = { box.window?.shared += 1 }
            sync = BoardSync(options)
            box.window = self
            store.subscribe { [weak self] kinds in
                if !kinds.isDisjoint(with: [.elements, .camera, .prefs, .theme, .assets]) { self?.sync.markDirty() }
            }
        }

        /// Until nothing is under way but what the test holds back.
        func idle() async {
            repeat {
                await settle(1)
                if sync.busy, server.waiting == 0 { try? await Task.sleep(for: .microseconds(100)) }
            } while sync.busy && server.waiting == 0
            await settle(1)
        }

        /// Lets the debounce (or a retry delay) pass and the requests settle.
        func pass(_ ms: Double = SyncBoardTests.ms) async { await clock.advance(ms) { await self.idle() } }
        func flush() async -> Bool { await sync.flush() }
        func add(_ els: WBElement...) {
            store.addElements(els)
            store.commit()
        }
        func remove(_ ids: String...) {
            store.removeElements(ids)
            store.commit()
        }
        func scroll(_ x: Double) { store.setCamera(Camera(x: x, y: 0, z: 1)) }
        var savedIds: [String] { board.stored.compactMap { $0["id"]?.stringValue } }
        var puts: Int { server.log().filter { $0 == "PUT boards/b1" }.count }
    }

    private func setup(known: [String] = [], held: [String] = [], clean: Bool = false) -> Window {
        let server = FakeServer()
        server.addBoard("b1")
        return Window(server, Store(), VirtualClock(), known: known, held: held, clean: clean)
    }

    /// Another device draws something: the stored board really differs afterwards.
    private func drawElsewhere(_ board: FakeServer.Board) { change(board) { $0["elements"] = .array(board.stored + [self.rect("theirs").json]) } }

    private func change(_ board: FakeServer.Board, _ edit: (inout JSONObject) -> Void) {
        board.version += 1
        var document = board.data!.document.objectValue!
        edit(&document)
        board.data!.document = .object(document)
    }

    private func check(_ value: Bool, _ want: Bool, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(value, want, message, file: file, line: line)
    }

    // MARK: Saving

    func testDebouncesChangesIntoOneSave() async {
        let t = setup()
        t.add(rect("a"))
        t.add(rect("b"))
        XCTAssertTrue(t.sync.unsaved)
        XCTAssertTrue(t.server.calls.isEmpty)
        await t.pass()
        XCTAssertEqual(t.puts, 1)
        XCTAssertEqual(t.savedIds, ["a", "b"])
        XCTAssertEqual(t.statuses, [.saving, .saved])
        XCTAssertFalse(t.sync.unsaved)
    }

    func testKeepsOneRequestInFlight() async {
        let t = setup()
        let gate = t.server.hold("PUT boards/b1")
        t.add(rect("a"))
        await t.pass()
        t.add(rect("b"))
        await t.pass(10 * Self.ms)
        XCTAssertEqual(t.puts, 1)
        gate.release()
        await t.pass()
        await t.pass()
        XCTAssertEqual(t.puts, 2)
        XCTAssertEqual(t.server.maxInFlight, 1)
        XCTAssertEqual(t.savedIds, ["a", "b"])
        XCTAssertEqual(t.board.version, 2)
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testDoesNotSendABoardThatDidNotChange() async {
        let t = setup(clean: true)
        t.sync.markDirty()
        await t.pass()
        XCTAssertTrue(t.server.calls.isEmpty)
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testFlushSavesAtOnceAndSaysWhetherEverythingIsSaved() async {
        let t = setup()
        t.add(rect("a"))
        check(await t.flush(), true)
        XCTAssertEqual(t.savedIds, ["a"])
        t.server.fail("PUT boards/b1", .network)
        t.add(rect("b"))
        check(await t.flush(), false)
    }

    func testSendsNothingWhilePaused() async {
        let t = setup()
        t.add(rect("a"))
        await t.sync.pause()
        await t.pass(BoardSync.retryMaxMs)
        check(await t.flush(), false)
        XCTAssertTrue(t.server.calls.isEmpty)
        t.sync.resume()
        await t.pass()
        XCTAssertEqual(t.savedIds, ["a"])
    }

    // MARK: Files

    func testUploadsWhatTheServerLacksBeforeSavingOnce() async {
        let t = setup()
        t.store.assets.put(file("x"))
        t.add(image("i", "x"))
        await t.pass()
        XCTAssertEqual(t.server.log(), ["PUT boards/b1/assets/x", "PUT boards/b1"])
        XCTAssertEqual(t.board.assets["x"]?.name, "x.png")
        t.add(rect("r"))
        await t.pass()
        XCTAssertEqual(t.server.log().filter { $0.contains("assets") }.count, 1)
    }

    func testUploadsAFileAgainWhenAnUndoBringsItBack() async {
        let t = setup()
        t.store.assets.put(file("x"))
        t.add(image("i", "x"))
        await t.pass()
        t.remove("i")
        await t.pass()
        XCTAssertTrue(t.board.assets.isEmpty)
        t.store.undo()
        await t.pass()
        XCTAssertEqual(t.board.assets.map(\.key), ["x"])
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testUploadsWhatTheSaveReportsMissing() async {
        let t = setup(known: ["x"])
        t.store.assets.put(file("x"))
        t.add(image("i", "x"))
        await t.pass()
        XCTAssertEqual(t.server.log(), ["PUT boards/b1", "PUT boards/b1/assets/x"])
        XCTAssertTrue(t.board.assets.has("x"))
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testKeepsAFileThatFailedToDownloadListed() async {
        let t = setup(known: ["lost"], held: ["lost"])
        t.board.assets["lost"] = file("lost", "kept")
        t.add(image("i", "lost"))
        await t.pass()
        t.remove("i")
        await t.pass()
        XCTAssertTrue(t.board.assets.has("lost"))
        XCTAssertEqual(t.server.calls.last?.save?["assetIds"], ["lost"])
    }

    func testRenamesFileIdsTheServerWouldRefuse() async throws {
        let t = setup()
        t.store.assets.put(file("../odd id"))
        t.add(image("i", "../odd id"))
        await t.pass()
        let id = try XCTUnwrap(t.board.assets.map(\.key).first)
        XCTAssertTrue(Contract.isId(id))
        XCTAssertEqual(id.utf8.count, 24)
        XCTAssertEqual(t.board.stored[0]["assetId"]?.stringValue, id)
        XCTAssertEqual(t.store.elements[0].assetId, "../odd id", "in what is sent only")
    }

    func testAFileThatIsTooLarge() async {
        let t = setup()
        t.store.assets.put(Asset(id: "big", data: Data(count: Contract.maxAssetBytes + 1), mime: "image/png", name: "big.png"))
        t.add(image("i", "big"), rect("r"))
        await t.pass()
        XCTAssertEqual(t.savedIds, ["i", "r"])
        XCTAssertEqual(t.sync.status, .toolarge)
        XCTAssertTrue(t.sync.unsaved)
        check(await t.flush(), false)
        // Removing the file makes it saved again.
        t.remove("i")
        await t.pass()
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testAFullQuotaIsTriedAgainOnFlush() async {
        let t = setup()
        t.server.fail("PUT boards/b1/assets/x", .status(413, "quota"))
        t.store.assets.put(file("x"))
        t.add(image("i", "x"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .toolarge)
        XCTAssertTrue(t.sync.message.contains("full"))
        check(await t.flush(), true)
        XCTAssertTrue(t.board.assets.has("x"))
    }

    func testUploadsAReplacementOnceTheSaveMadeRoom() async {
        let t = setup()
        t.store.assets.put(file("old"))
        t.add(image("i", "old"))
        await t.pass()
        t.server.fail("PUT boards/b1/assets/new", .status(413, "quota"))
        t.store.assets.put(file("new"))
        t.store.removeElements(["i"])
        t.add(image("j", "new"))
        await t.pass()
        XCTAssertEqual(t.board.assets.map(\.key), ["new"])
        XCTAssertEqual(t.sync.status, .saved)
    }

    // MARK: Failures

    func testRetriesWithAGrowingDelay() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .network, .status(503, "error"))
        t.add(rect("a"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .retrying)
        // Further changes do not bring the retry forward.
        t.add(rect("b"))
        await t.pass(999)
        XCTAssertEqual(t.puts, 1)
        await t.pass(1)
        XCTAssertEqual(t.puts, 2)
        await t.pass(1999)
        XCTAssertEqual(t.puts, 2)
        await t.pass(1)
        XCTAssertEqual(t.puts, 3)
        XCTAssertEqual(t.savedIds, ["a", "b"])
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testStopsOn401AndResumes() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .status(401, "unauthenticated"))
        t.add(rect("a"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .signedout)
        t.add(rect("b"))
        await t.pass(BoardSync.retryMaxMs * 2)
        check(await t.flush(), false)
        XCTAssertEqual(t.puts, 1)
        t.sync.resume()
        await t.pass()
        XCTAssertEqual(t.savedIds, ["a", "b"])
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testNeverSavesOverABoardThatMovedOn() async {
        let t = setup()
        t.board.version = 5
        t.board.data = BoardData(document: ["elements": [rect("theirs").json]], prefs: .null, theme: .null)
        t.add(rect("mine"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .conflict)
        t.add(rect("more"))
        await t.pass(BoardSync.retryMaxMs)
        check(await t.flush(), false)
        t.sync.resume()
        await t.pass()
        XCTAssertEqual(t.puts, 1)
        XCTAssertEqual(t.savedIds, ["theirs"])
        XCTAssertTrue(t.sync.unsaved)
    }

    func testRecognisesItsOwnSaveWhoseAnswerGotLost() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .lostAnswer)
        t.add(rect("a"))
        await t.pass()
        t.add(rect("b"))
        await t.pass(1000)
        await t.pass()
        XCTAssertEqual(t.sync.status, .saved)
        XCTAssertEqual(t.savedIds, ["a", "b"])
        XCTAssertEqual(t.board.version, 2)
    }

    func testAfterALostRequestSomebodyElsesSaveIsStillAConflict() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .network)
        t.add(rect("a"))
        await t.pass()
        t.board.version = 1
        t.board.data = BoardData(document: ["elements": []], prefs: .null, theme: .null)
        await t.pass(1000)
        XCTAssertEqual(t.sync.status, .conflict)
    }

    func testAMissingBoardIsGoneOrSignedOut() async {
        for same in [true, false] {
            let t = setup()
            t.sameUser = same
            t.server.boards = [:]
            t.add(rect("a"))
            await t.pass()
            XCTAssertEqual(t.sync.status, same ? .gone : .signedout)
        }
    }

    func testDoesNotLoopOnARequestTheServerRefuses() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .status(400, "invalid"))
        t.add(rect("a"))
        await t.pass(BoardSync.retryMaxMs)
        XCTAssertEqual(t.sync.status, .failed)
        XCTAssertEqual(t.puts, 1)
        t.add(rect("b"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .saved)
    }

    // MARK: After an answer got lost

    func testSendsAnUndoneChangeAgain() async {
        let t = setup()
        t.store.assets.put(file("x"))
        t.add(image("i", "x"), rect("r"))
        await t.pass()
        // "Clear board": the server takes it (and deletes the file), the answer never arrives.
        t.server.fail("PUT boards/b1", .lostAnswer)
        t.remove("i", "r")
        await t.pass()
        XCTAssertEqual(t.savedIds, [])
        XCTAssertTrue(t.board.assets.isEmpty)
        t.store.undo()
        await t.pass(1000)
        await t.pass()
        XCTAssertEqual(t.savedIds, ["i", "r"])
        XCTAssertEqual(t.board.assets.map(\.key), ["x"])
        XCTAssertEqual(t.sync.status, .saved)
    }

    func testStillKnowsItsSaveAfterManyMoreAttempts() async {
        let t = setup()
        t.server.fail("PUT boards/b1", .lostAnswer, .network, .network, .network, .network, .network)
        for i in 0..<6 {
            t.add(rect("r\(i)"))
            await t.pass(BoardSync.retryMaxMs)
        }
        await t.pass(BoardSync.retryMaxMs)
        XCTAssertEqual(t.sync.status, .saved)
        XCTAssertEqual(t.savedIds, (0..<6).map { "r\($0)" })
    }

    // MARK: A board that moved on elsewhere

    /// A window that loaded the board and saved it once.
    private func stale() async -> Window {
        let t = setup()
        t.add(rect("a"))
        await t.pass()
        drawElsewhere(t.board)
        return t
    }

    func testNothingToLoseWhenOnlyTheViewChanged() async {
        let t = await stale()
        t.scroll(50)
        await t.pass()
        XCTAssertEqual(t.sync.status, .conflict)
        XCTAssertTrue(t.sync.onlyViewChanged)
        t.add(rect("b"))
        XCTAssertFalse(t.sync.onlyViewChanged)
    }

    func testSomethingToLose() async {
        let edited = await stale()
        edited.add(rect("b"))
        await edited.pass()
        XCTAssertFalse(edited.sync.onlyViewChanged)

        let themed = await stale()
        themed.store.setTheme(.dark)
        await themed.pass()
        XCTAssertFalse(themed.sync.onlyViewChanged)

        let lost = setup()
        lost.server.fail("PUT boards/b1", .network)
        lost.add(rect("a"))
        await lost.pass()
        lost.board.version = 1
        await lost.pass(1000)
        XCTAssertEqual(lost.sync.status, .conflict)
        XCTAssertFalse(lost.sync.onlyViewChanged)
    }

    func testAViewChangeWhoseAnswerGotLostIsNothingToLose() async {
        let t = setup()
        t.add(rect("a"))
        await t.pass()
        t.server.fail("PUT boards/b1", .network)
        t.scroll(10)
        await t.pass()
        drawElsewhere(t.board)
        await t.pass(1000)
        XCTAssertEqual(t.sync.status, .conflict)
        XCTAssertTrue(t.sync.onlyViewChanged)
    }

    func testNothingWasAgreedForABoardThatWasNeverSaved() async {
        let t = setup()
        t.board.version = 3
        t.scroll(10)
        await t.pass()
        XCTAssertFalse(t.sync.onlyViewChanged)
    }

    // MARK: A board another device only panned or zoomed

    /// The board loaded as the app does.
    private func open(_ t: Window) async throws -> Window {
        let loaded = try await BoardLoader.loadBoard(t.server.api, "b1")
        let store = Store()
        for a in loaded.assets { store.assets.put(a) }
        store.loadDocument(loaded.doc)
        store.setPrefs(StylePatch(loaded.prefs))
        store.setTheme(loaded.theme ?? .light)
        return Window(t.server, store, t.clock, version: loaded.meta.version, known: loaded.known, held: loaded.held, clean: true)
    }

    private func panElsewhere(_ t: Window) async throws {
        let other = try await open(t)
        other.store.setCamera(Camera(x: 500, y: 20, z: 2))
        check(await other.flush(), true)
    }

    func testTakesWhatIsDrawnHereAfterAPanElsewhere() async throws {
        let t = setup()
        t.store.assets.put(file("x"))
        t.add(image("i", "x"), rect("a"))
        await t.pass()
        // Defaults a client may write out do not survive loading: the other device saves the board without them.
        t.board.data!.document = ["elements": .array(t.board.stored.map { .object($0.objectValue!.merging(["locked": false]) { $1 }) }), "camera": .null]
        for id in ["b", "c"] {
            let before = t.board.version
            try await panElsewhere(t)
            XCTAssertEqual(t.board.version, before + 1)
            t.add(rect(id))
            await t.pass()
            XCTAssertEqual(t.sync.status, .saved)
        }
        XCTAssertEqual(t.savedIds, ["i", "a", "b", "c"])
        XCTAssertEqual(t.board.assets.map(\.key), ["x"])
        XCTAssertFalse(t.statuses.contains(.conflict))
        // And a view change made here too.
        try await panElsewhere(t)
        t.scroll(7)
        await t.pass()
        XCTAssertEqual(t.sync.status, .saved)
        XCTAssertEqual(t.board.data?.document["camera"], ["x": 7, "y": 0, "z": 1])
    }

    func testWorksForABoardThatWasLoadedAndNotYetSaved() async throws {
        let first = setup()
        first.add(rect("a"))
        await first.pass()
        let t = try await open(first)
        try await panElsewhere(first)
        t.add(rect("b"))
        check(await t.flush(), true)
        XCTAssertEqual(t.savedIds, ["a", "b"])
    }

    func testUploadsAgainANewFileTheOtherSaveDeletedOnItsWay() async throws {
        let t = setup()
        t.store.assets.put(file("x"))
        t.add(image("i", "x"))
        await t.pass()
        t.store.assets.put(file("y"))
        // Uploaded, the save is on the wire.
        let upload = t.server.hold("PUT boards/b1/assets/y")
        t.add(image("j", "y"))
        await t.pass()
        let gate = t.server.hold("PUT boards/b1")
        upload.release()
        await t.idle()
        try await panElsewhere(t)
        XCTAssertEqual(t.board.assets.map(\.key), ["x"])
        gate.release()
        await t.pass()
        XCTAssertEqual(t.sync.status, .saved)
        XCTAssertEqual(t.savedIds, ["i", "j"])
        XCTAssertEqual(t.board.assets.map(\.key).sorted(), ["x", "y"])
    }

    func testRecognisesALostSaveUnderTheOtherView() async throws {
        for fault in [FakeServer.Fault.lostAnswer, .network] {
            let t = setup()
            t.add(rect("a"))
            await t.pass()
            t.server.fail("PUT boards/b1", fault)
            t.add(rect("b"))
            await t.pass()
            try await panElsewhere(t)
            t.add(rect("c"))
            await t.pass(1000)
            await t.pass()
            XCTAssertEqual(t.sync.status, .saved, "\(fault)")
            XCTAssertEqual(t.savedIds, ["a", "b", "c"], "\(fault)")
        }
    }

    func testStillAsksWhenAnythingButTheViewDiffers() async {
        let changes: [(String, (inout BoardData) -> Void)] = [
            ("theme", { $0.theme = "dark" }),
            ("prefs", { $0.prefs = .object($0.prefs.objectValue!.merging(["strokeWidth": 9]) { $1 }) }),
            ("element", { $0.document = ["elements": [.object($0.document["elements"]!.arrayValue![0].objectValue!.merging(["x": 99]) { $1 })]] }),
            // Written by a newer version: saving over it would lose it.
            ("unknown field", { $0.document = ["elements": [.object($0.document["elements"]!.arrayValue![0].objectValue!.merging(["link": "u"]) { $1 })]] }),
        ]
        for (what, change) in changes {
            let t = setup()
            t.add(rect("a"))
            await t.pass()
            t.board.version += 1
            change(&t.board.data!)
            let theirs = t.board.data
            t.add(rect("b"))
            await t.pass()
            XCTAssertEqual(t.sync.status, .conflict, what)
            XCTAssertEqual(t.board.data, theirs, what)
        }
    }

    func testAsksWhenAnUnansweredChangeMayHaveBeenUndoneElsewhere() async {
        let t = setup()
        t.add(rect("a"))
        await t.pass()
        let agreed = t.board.data
        t.server.fail("PUT boards/b1", .lostAnswer)
        t.add(rect("secret"))
        await t.pass()
        // Another device sees it, removes it again and saves.
        t.board.version += 1
        t.board.data = agreed
        t.add(rect("b"))
        await t.pass(1000)
        await t.pass()
        XCTAssertEqual(t.sync.status, .conflict)
        XCTAssertEqual(t.savedIds, ["a"])
    }

    func testDoesNotTryAgainWhenTheStoredVersionHasNotMoved() async {
        let t = setup()
        t.add(rect("a"))
        await t.pass()
        t.server.fail("PUT boards/b1", .status(409, "conflict"))
        t.add(rect("b"))
        await t.pass()
        XCTAssertEqual(t.sync.status, .conflict)
        XCTAssertEqual(t.puts, 2)
    }

    // MARK: Becoming shared

    func testStopsSavingWholeAtTheFirst409Shared() async {
        let t = setup()
        t.add(rect("a"))
        check(await t.flush(), true)
        t.board.shared = true
        t.add(rect("b", 20))
        check(await t.flush(), false)
        await settle()
        XCTAssertEqual(t.shared, 1)
        XCTAssertTrue(t.sync.shared)
        XCTAssertEqual(t.sync.status, .saving, "not lost and not a conflict: it goes another way")
        XCTAssertTrue(t.sync.unsaved)
        // Only what the server confirmed: 'b' is the change still to carry over.
        XCTAssertEqual(t.sync.savedData?.document["elements"], [rect("a").json])
        XCTAssertFalse(t.server.log().contains("GET boards/b1"))
        t.sync.markDirty()
        check(await t.flush(), false)
        XCTAssertEqual(t.shared, 1)
    }

    private func live(_ server: FakeServer, _ store: Store, _ clock: VirtualClock, _ peer: String, _ initial: BoardRecord, canEdit: Bool = true) -> LiveSync {
        var o = LiveSync.Options(api: server.api, store: store, boardId: "b1", initial: initial, canEdit: canEdit)
        o.timers = clock
        o.now = { MainActor.assumeIsolated { clock.now } }
        o.peer = peer
        return LiveSync(o)
    }

    private func quiet(_ clock: VirtualClock) async {
        for _ in 0..<300 {
            await settle()
            if await !clock.fireNext() { return }
        }
        XCTFail("never quiet")
    }

    func testTheLiveEngineKeepsTheEditsMadeHereAndEveryoneElses() async throws {
        let t = setup()
        t.add(rect("a"), rect("b", 20), rect("c", 40))
        check(await t.flush(), true)
        let agreed = t.sync.savedData
        await t.sync.pause()
        // Shared elsewhere; somebody is already editing it live.
        t.board.shared = true
        let clock = VirtualClock()
        let bob = try await LiveTestClient("b1", t.server.api, clock) { $0.peer = "bob" }
        await settle()
        bob.update("a") { $0.y = 99 }
        bob.add(rect("theirs", 60))
        bob.remove("c")
        await quiet(clock)
        // Meanwhile here (before the save was refused): a new element and a restyle.
        t.store.addElements([rect("mine", 80)])
        t.store.updateElements([t.store.elements.element("a")!.with { $0.style.stroke = "#ff0000" }])
        t.store.commit()
        let alice = live(t.server, t.store, clock, "alice", LiveStatus.mergeStart(try await t.server.api.getBoard("b1"), agreed))
        await quiet(clock)
        let room = Serialize.sanitizeElements(t.server.roomElements("b1"))
        XCTAssertEqual(room.map(\.id).sorted(), ["a", "b", "mine", "theirs"])
        XCTAssertEqual(room.first { $0.id == "a" }?.y, 99)
        XCTAssertEqual(room.first { $0.id == "a" }?.style.stroke, "#ff0000")
        assertJSON(.array(t.store.elements.map(\.json)), .array(room.map(\.json)))
        assertJSON(.array(bob.store.elements.map(\.json)), .array(room.map(\.json)))
        XCTAssertEqual(alice.status, .saved)
        XCTAssertTrue(t.store.canUndo, "undo here takes back only what was done here")
        alice.dispose()
        bob.sync.dispose()
    }

    func testAFreshEngineForANewRoleConverges() async throws {
        let server = FakeServer()
        server.addBoard("b1", [rect("a").json], shared: true)
        let clock = VirtualClock()
        let bob = try await LiveTestClient("b1", server.api, clock) { $0.peer = "bob" }
        let store = Store()
        let first = try await server.api.getBoard("b1")
        store.loadDocument(DocumentData(elements: [rect("a")], camera: nil))
        store.setAccess(.view)
        let asViewer = live(server, store, clock, "v", first, canEdit: false)
        await quiet(clock)
        bob.add(rect("n", 30))
        await quiet(clock)
        XCTAssertEqual(store.elements.map(\.id), ["a", "n"])
        // Made an editor: a new engine, started from what is on screen.
        asViewer.dispose()
        store.setAccess(.live)
        let asEditor = live(server, store, clock, "v", LiveStatus.mergeStart(try await server.api.getBoard("b1"), LiveStatus.dataOf(store.elements)))
        await quiet(clock)
        store.addElements([rect("v1", 50)])
        store.commit()
        await quiet(clock)
        XCTAssertEqual(bob.ids, ["a", "n", "v1"])
        XCTAssertEqual(asEditor.status, .saved)
        // Nothing of what was there was sent again.
        assertJSON(
            .array(server.batches.filter { $0.peer == "v" }.flatMap(\.ops).map(\.json)), [["t": "put", "el": rect("v1", 50).json, "after": "n"]])
        asEditor.dispose()
        bob.sync.dispose()
    }

    func testAccessGoneBecauseTheSessionEnded() async throws {
        for signedOut in [true, false] {
            let server = FakeServer()
            let board = server.addBoard("b1", [rect("a").json], shared: true)
            board.ownerId = "u2"
            board.members["u1"] = .editor
            let clock = VirtualClock()
            let alice = try await LiveTestClient("b1", server.api, clock) { $0.verifyUser = { server.user == "u1" } }
            await quiet(clock)
            if signedOut { server.user = nil } else { board.members["u1"] = nil }
            server.drop("b1", "u1", .gone)
            alice.add(rect("b", 20))
            await quiet(clock)
            XCTAssertEqual(alice.sync.status, signedOut ? .signedout : .gone)
            XCTAssertEqual(alice.events.contains(.access(.gone)), !signedOut)
            XCTAssertTrue(alice.sync.unsaved)
            if signedOut {
                // Signed in again: nothing was lost.
                server.user = "u1"
                alice.sync.resume()
                await quiet(clock)
                XCTAssertEqual(alice.sync.status, .saved)
                XCTAssertEqual(server.roomElements("b1").map { $0["id"] }, ["a", "b"])
            }
            alice.sync.dispose()
        }
    }

    // MARK: Loading

    func testChoosesABoard() async throws {
        let server = FakeServer()
        var chosen = try await BoardLoader.chooseBoard(server.api, "gone")
        XCTAssertEqual(chosen.name, BoardLoader.firstBoardName)
        server.boards = [:]
        server.addBoard("old").updatedAt = 1
        server.addBoard("new").updatedAt = 9
        chosen = try await BoardLoader.chooseBoard(server.api, "old")
        XCTAssertEqual(chosen.id, "old")
        chosen = try await BoardLoader.chooseBoard(server.api, "gone")
        XCTAssertEqual(chosen.id, "new")
        // The user's own newest rather than somebody else's.
        let theirs = server.addBoard("theirs")
        theirs.updatedAt = 20
        theirs.ownerId = "u2"
        theirs.members["u1"] = .editor
        chosen = try await BoardLoader.chooseBoard(server.api, nil)
        XCTAssertEqual(chosen.id, "new")
        chosen = try await BoardLoader.chooseBoard(server.api, "theirs")
        XCTAssertEqual(chosen.id, "theirs")
        // None is created when the list cannot be read.
        server.fail("GET boards", .status(500, "error"))
        let calls = server.calls.count
        await assertFails(500) { _ = try await BoardLoader.chooseBoard(server.api, nil) }
        XCTAssertEqual(server.calls.count, calls + 1)
    }

    private func assertFails(_ status: Int, file: StaticString = #filePath, line: UInt = #line, _ body: () async throws -> Void) async {
        do {
            try await body()
            XCTFail("did not fail", file: file, line: line)
        } catch { XCTAssertEqual((error as? ApiFailure)?.status, status, "\(error)", file: file, line: line) }
    }

    private func stored(_ server: FakeServer, _ document: JSONValue, prefs: JSONValue = .null, theme: JSONValue = .null, _ files: Asset...) {
        let board = server.addBoard("b")
        board.data = BoardData(document: document, prefs: prefs, theme: theme)
        for f in files { board.assets[f.id] = f }
    }

    func testLoadsABoardThroughTheSanitisers() async throws {
        let server = FakeServer()
        let many = (0..<9).map { "f\($0)" }
        stored(
            server, ["elements": .array([image("i", "a").json, rect("r").json, ["type": "bogus"]] + many.map { image("i\($0)", $0).json }), "camera": ["x": 1, "y": 2, "z": 3]],
            prefs: ["stroke": "url(x)", "strokeWidth": 7], theme: "neon", file("a", "png"), file("unused", "zzz"))
        for f in many { server.boards["b"]!.assets[f] = file(f) }
        let progress = Progress()
        let loaded = try await BoardLoader.loadBoard(server.api, "b") { progress.seen.append([$0, $1]) }
        XCTAssertEqual(loaded.doc.elements.map(\.id), ["i", "r"] + many.map { "i\($0)" })
        XCTAssertEqual(loaded.doc.camera, Camera(x: 1, y: 2, z: 3))
        XCTAssertEqual(loaded.dropped, 1)
        XCTAssertEqual(loaded.prefs.stroke, "ink")
        XCTAssertEqual(loaded.prefs.strokeWidth, 7)
        XCTAssertNil(loaded.theme)
        XCTAssertEqual(loaded.assets.map(\.id), ["a"] + many)
        XCTAssertEqual(loaded.assets[0].data, Data("png".utf8))
        XCTAssertEqual(loaded.known, ["a", "unused"] + many)
        XCTAssertEqual(loaded.held, [])
        XCTAssertFalse(server.log().contains("GET boards/b/assets/unused"))
        XCTAssertEqual(progress.seen, (1...10).map { [$0, 10] })
        XCTAssertLessThanOrEqual(server.maxInFlight, 4)
    }

    private final class Progress { var seen: [[Int]] = [] }

    func testHoldsAFileThatCannotBeDownloaded() async throws {
        let server = FakeServer()
        stored(server, ["elements": [image("i", "a").json, image("j", "nowhere").json]], file("a"))
        server.fail("GET boards/b/assets/a", .network, .status(500, "error"))
        var loaded = try await BoardLoader.loadBoard(server.api, "b")
        XCTAssertTrue(loaded.assets.isEmpty)
        XCTAssertEqual(loaded.held.sorted(), ["a", "nowhere"])
        XCTAssertEqual(loaded.missing, ["nowhere"], "only the second is not on the server at all")
        server.fail("GET boards/b/assets/a", .network)
        loaded = try await BoardLoader.loadBoard(server.api, "b")
        XCTAssertEqual(loaded.held, ["nowhere"], "tried again once")
        // An ended session fails the load.
        server.fail("GET boards/b/assets/a", .status(401, "unauthenticated"))
        await assertFails(401) { _ = try await BoardLoader.loadBoard(server.api, "b") }
    }

    func testStartsANeverSavedBoardEmptyAndRefusesWhatIsNoBoard() async throws {
        let server = FakeServer()
        server.addBoard("b")
        let loaded = try await BoardLoader.loadBoard(server.api, "b")
        XCTAssertTrue(loaded.fresh)
        XCTAssertTrue(loaded.doc.elements.isEmpty)
        XCTAssertNil(loaded.theme)
        for document: JSONValue in [.null, 5, "x", [], [:], ["elements": "all"], ["elements": [["type": "bogus"]]]] {
            stored(server, document)
            do {
                _ = try await BoardLoader.loadBoard(server.api, "b")
                XCTFail(document.jsonString())
            } catch { XCTAssertTrue(error is BoardLoadError, "\(error)") }
        }
        XCTAssertTrue(server.calls.allSatisfy { $0.method == "GET" })
    }

    func testTakesTheOwnViewOfALiveBoard() {
        let read = LoadedBoard.Read(doc: DocumentData(elements: [rect("a")], camera: Camera(x: 1, y: 1, z: 1)), prefs: Build.style, theme: .light, fresh: false)
        func own(_ live: Bool, _ view: BoardView?) -> LoadedBoard.Read {
            let server = FakeServer()
            server.addBoard("b1")
            var record = BoardRecord(meta: server.metas()[0], data: nil, assets: [])
            if live { record.live = LiveInfo(epoch: "e", seq: 1) }
            record.view = view
            return BoardLoader.withOwnView(record, read)
        }
        let view = BoardView(camera: ["x": 9, "y": 8, "z": 2], prefs: ["stroke": "#123456"], theme: "dark")
        XCTAssertEqual(own(true, view).doc.camera, Camera(x: 9, y: 8, z: 2))
        XCTAssertEqual(own(true, view).theme, .dark)
        XCTAssertEqual(own(true, view).prefs.stroke, "#123456")
        // No view yet, a broken one, or a private board: the stored board's.
        for r in [own(true, nil), own(false, view), own(true, BoardView(camera: "x", prefs: 5, theme: "pink"))] {
            XCTAssertEqual(r.doc.camera, Camera(x: 1, y: 1, z: 1))
            XCTAssertEqual(r.theme, .light)
            XCTAssertEqual(r.prefs, Build.style)
        }
    }

    func testMergeStart() {
        let server = FakeServer()
        server.addBoard("b1")
        let fresh = BoardRecord(meta: server.metas()[0], data: nil, assets: [AssetMeta(id: "f", name: "f", mime: "image/png", size: 1)], live: LiveInfo(epoch: "e1", seq: 9))
        let start = LiveStatus.mergeStart(fresh, LiveStatus.dataOf([rect("a")]))
        XCTAssertEqual(start.live, LiveInfo(epoch: "", seq: 0))
        XCTAssertEqual(start.assets, fresh.assets)
        XCTAssertEqual(start.data?.document["elements"], [rect("a").json])
        XCTAssertNil(LiveStatus.mergeStart(fresh, nil).data)
    }

    // MARK: Copying a board into the account

    func testCopiesABoardWithItsFiles() async throws {
        let server = FakeServer()
        let store = Store()
        store.assets.put(file("a", "png"))
        store.addElements([image("i", "a"), image("j", "nowhere")])
        let made = try await BoardTransfer.uploadBoard(server.api, "  ", BoardTransfer.createCapture(store)())
        XCTAssertEqual(made.skipped, 1)
        let board = try XCTUnwrap(server.boards[made.meta.id])
        XCTAssertEqual(board.name, "Board")
        XCTAssertEqual(board.version, 1)
        XCTAssertEqual(made.meta.version, 1)
        XCTAssertEqual(board.assets.map(\.key), ["a"])
        // The half-made board is removed when the copy fails.
        server.fail("PUT boards/new2/assets/a", .status(413, "quota"))
        await assertFails(413) { _ = try await BoardTransfer.uploadBoard(server.api, "Copy", BoardTransfer.createCapture(store)()) }
        XCTAssertEqual(server.boards.count, 1)
    }

    // MARK: Settings writer

    @MainActor private final class Settings {
        var stored: AccountSettings?
        var writes = 0
        var inFlight = 0
        var maxInFlight = 0
        var errors: [Error] = []
        var sameUser = true
        var fail = 0
        func writer(reads: Bool = false) -> SettingsWriter {
            SettingsWriter(
                defaultModel: "default",
                put: { s in
                    self.inFlight += 1
                    self.maxInFlight = max(self.maxInFlight, self.inFlight)
                    defer { self.inFlight -= 1 }
                    await settle(1)
                    self.writes += 1
                    if self.fail > 0 {
                        self.fail -= 1
                        throw ApiFailure.network
                    }
                    self.stored = s
                }, verifyUser: { self.sameUser }, onError: { self.errors.append($0) }, stored: reads ? { @MainActor in self.stored } : nil)
        }
    }

    func testWritesOneAtATimeTheLatestLast() async {
        let s = Settings()
        let writer = s.writer()
        writer.write(AccountSettings(apiKey: "one", model: "m"))
        writer.write(AccountSettings(apiKey: "two", model: "m"))
        XCTAssertTrue(writer.pending)
        await writer.idle()
        XCTAssertEqual(s.stored, AccountSettings(apiKey: "two", model: "m"))
        XCTAssertEqual(s.maxInFlight, 1)
        XCTAssertFalse(writer.pending)
        // A failed write stays pending until retried.
        s.fail = 1
        writer.write(AccountSettings(apiKey: "three", model: "m"))
        await writer.idle()
        XCTAssertEqual(s.errors.count, 1)
        XCTAssertTrue(writer.pending)
        writer.retry()
        await writer.idle()
        XCTAssertEqual(s.stored?.apiKey, "three")
        XCTAssertFalse(writer.pending)
        // Never into another user's account.
        s.sameUser = false
        let writes = s.writes
        writer.write(AccountSettings(apiKey: "four", model: "m"))
        await writer.idle()
        XCTAssertEqual(s.writes, writes)
        XCTAssertEqual((s.errors.last as? ApiFailure)?.status, 401)
    }

    func testKeepsStoredFieldsItCouldNotRead() async {
        let s = Settings()
        var kept = AccountSettings(apiKey: "key", model: "other")
        kept.effort = "low"
        kept.showWork = false
        kept.instructions = "In French"
        s.stored = kept
        let writer = s.writer(reads: true)
        // The dialog showed the defaults; only the diagrams were switched off.
        var set = AccountSettings(apiKey: "", model: "default")
        set.visuals = false
        writer.write(set)
        await writer.idle()
        var want = kept
        want.visuals = false
        XCTAssertEqual(s.stored, want)
        // Switched on again (the default is an absent option): that reaches the server too.
        set.visuals = nil
        set.instructions = "Short"
        writer.write(set)
        await writer.idle()
        want = kept
        want.instructions = "Short"
        XCTAssertEqual(s.stored, want)
        // A new key, then "Remove key": the removal reaches the server.
        writer.write(AccountSettings(apiKey: "new", model: "default"))
        writer.write(AccountSettings(apiKey: "", model: "default"))
        await writer.idle()
        XCTAssertEqual(s.stored?.apiKey, "")
        XCTAssertEqual(s.stored?.model, "other")
    }
}
