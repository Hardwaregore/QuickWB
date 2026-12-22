import Foundation
import XCTest
@testable import QuickWB

/// LiveSync against the fake room of SyncFakeServer.swift (tests/livesync.test.ts).
@MainActor
final class SyncLiveTests: XCTestCase {
    private var server = FakeServer()
    private var clock = VirtualClock()
    private var peers = 0

    // MARK: Helpers

    private func rect(_ id: String, _ x: Double = 0, _ text: String = "", stroke: String = "ink") -> WBElement {
        Build.rect(id, x, 0, 10, 10, text).with { $0.style.stroke = stroke }
    }

    private func text(_ id: String, _ value: String) -> WBElement {
        WBElement(ElementData(id: id, x: 0, y: 0, w: Double(value.count) * 10, h: 20, style: Build.style, content: .text(value)))
    }

    private func image(_ id: String, _ assetId: String) -> WBElement {
        WBElement(ElementData(id: id, x: 0, y: 0, w: 10, h: 10, style: Build.style, content: .image(assetId: assetId, page: nil)))
    }

    private func file(_ id: String) -> Asset { Asset(id: id, data: Data("png".utf8), mime: "image/png", name: "\(id).png") }

    /// A shared board holding these elements, and a clock.
    private func room(_ els: WBElement...) {
        server = FakeServer()
        clock = VirtualClock()
        server.addBoard("b1", els.map(\.json), shared: true)
    }

    private func join(_ change: (inout LiveSync.Options) -> Void = { _ in }) async throws -> LiveTestClient {
        peers += 1
        let peer = "peer\(peers)"
        let c = try await LiveTestClient("b1", server.api, clock) {
            $0.peer = peer
            change(&$0)
        }
        await settle()
        return c
    }

    /// Runs timers and the network until nothing moves any more.
    private func quiet(_ limit: Int = 200, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<limit {
            await settle()
            if await !clock.fireNext() { return }
        }
        XCTFail("never quiet", file: file, line: line)
    }

    private var room: [WBElement] { Serialize.sanitizeElements(server.roomElements("b1")) }
    private var roomIds: [String] { room.map(\.id) }

    /// The ops LiveSync posted, per peer.
    private func posted(_ c: LiveTestClient? = nil) -> JSONValue {
        .array(server.batches.filter { c == nil || $0.peer == c?.sync.peer }.flatMap(\.ops).map(\.json))
    }

    private func batches(_ c: LiveTestClient) -> [LiveBatch] { server.batches.filter { $0.peer == c.sync.peer } }
    private func stream(_ c: LiveTestClient) -> FakeServer.Stream { server.open("b1").first { $0.peer == c.sync.peer }! }

    private func box(_ x: Double, _ more: JSONObject = [:]) -> JSONValue {
        .object(["x": .number(x), "y": 0, "w": 10, "h": 10, "rotation": 0].merging(more) { $1 })
    }

    private func set(_ id: String, _ props: JSONValue) -> JSONValue { ["t": "set", "id": .string(id), "props": props] }

    private func expectSame(_ clients: LiveTestClient..., file: StaticString = #filePath, line: UInt = #line) {
        let want = JSONValue.array(room.map(\.json))
        for c in clients { assertJSON(.array(c.store.elements.map(\.json)), want, c.sync.peer, file: file, line: line) }
    }

    private func wait(_ task: Task<Bool, Never>) async -> Bool { await task.value }

    // MARK: Basics

    func testSendsAChangeOnceAppliesOthersAndEchoesNothing() async throws {
        room(rect("a"))
        let alice = try await join()
        let bob = try await join()
        XCTAssertTrue(alice.sync.live)
        alice.add(rect("n", 50))
        XCTAssertEqual(alice.sync.status, .saving)
        await quiet()
        assertJSON(posted(alice), [["t": "put", "el": rect("n", 50).json, "after": "a"]])
        XCTAssertEqual(bob.ids, ["a", "n"])
        XCTAssertEqual(posted(bob), [])
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertFalse(alice.sync.unsaved)
        XCTAssertFalse(bob.store.canUndo, "Bob's undo history has nothing of Alice's")
        expectSame(alice, bob)
    }

    func testSendsOnlyTheFieldsThatChangedWithTheirGroup() async throws {
        room(rect("a"))
        let alice = try await join()
        alice.move("a", 7)
        await quiet()
        alice.restyle("a", "#ff0000")
        await quiet()
        assertJSON(posted(), [set("a", box(7)), set("a", ["style": ["stroke": "#ff0000"]])])
    }

    // MARK: Strokes of varying width

    private nonisolated static let points: [Double] = [0, 0, 10, 0, 20, 5]

    private func pen(_ widths: [Double]? = [0.5, 1, 2], points: [Double] = SyncLiveTests.points) -> WBElement {
        WBElement(ElementData(id: "p", x: 0, y: 0, w: 20, h: 5, style: Build.style, content: .path(points: points, highlighter: false, widths: widths)))
    }

    /// A client from before the field existed: its sanitiser drops it.
    private func old(_ o: inout LiveSync.Options) {
        o.sanitise = { raw in
            guard var json = raw.objectValue else { return nil }
            json["widths"] = nil
            return Serialize.sanitizeElements([.object(json)]).first
        }
    }

    private func setPoints(_ c: LiveTestClient, _ points: [Double], _ widths: [Double]? = nil, _ change: (inout ElementData) -> Void = { _ in }) {
        c.update("p") {
            $0.content = .path(points: points, highlighter: false, widths: widths)
            change(&$0)
        }
    }

    func testWidthsGoWithTheGeometryAndAreUnset() async throws {
        room(pen())
        let alice = try await join()
        let bob = try await join()
        alice.move("p", 7)
        await quiet()
        alice.restyle("p", "#ff0000")
        await quiet()
        setPoints(alice, [0, 0, 20, 5])
        await quiet()
        let box: JSONObject = ["x": 7, "y": 0, "w": 20, "h": 5, "rotation": 0]
        assertJSON(posted(), [
            set("p", .object(box.merging(["points": [0, 0, 10, 0, 20, 5], "widths": [0.5, 1, 2]]) { $1 })),
            set("p", ["style": ["stroke": "#ff0000"]]),
            ["t": "set", "id": "p", "props": .object(box.merging(["points": [0, 0, 20, 5]]) { $1 }), "unset": ["widths"]],
        ])
        expectSame(alice, bob)
        alice.store.undo()
        await quiet()
        XCTAssertEqual(bob.el("p")?.data.content, .path(points: Self.points, highlighter: false, widths: [0.5, 1, 2]))
        expectSame(alice, bob)
    }

    func testWidthsSurviveAClientThatDoesNotKnowThem() async throws {
        room(pen())
        let alice = try await join()
        let bob = try await join(old)
        assertJSON(bob.el("p")?.json, pen(nil).json)
        let doubled = Self.points.map { $0 * 2 }
        setPoints(bob, doubled) { $0.x = 100; $0.w = 40; $0.h = 10 }
        await quiet()
        assertJSON(posted(), [set("p", ["x": 100, "y": 0, "w": 40, "h": 10, "rotation": 0, "points": JSONValue(doubled)])])
        assertJSON(alice.el("p")?.json, pen(points: doubled).with { $0.x = 100; $0.w = 40; $0.h = 10 }.json)
        expectSame(alice)
        // Alice moves it: Bob follows, and never sends anything about widths.
        alice.move("p", 5)
        await quiet()
        assertJSON(bob.el("p")?.json, pen(nil, points: doubled).with { $0.x = 5; $0.w = 40; $0.h = 10 }.json)
        XCTAssertEqual(posted(bob).arrayValue?.count, 1)
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testWidthsAreDroppedWhenSomebodyReplacedThePoints() async throws {
        room(pen())
        let alice = try await join()
        let bob = try await join(old)
        alice.move("p", 5)
        await quiet()
        setPoints(bob, [0, 0, 20, 5])
        await quiet()
        XCTAssertEqual(server.roomElements("b1")[0]["points"], [0, 0, 20, 5])
        XCTAssertEqual(server.roomElements("b1")[0]["widths"], [0.5, 1, 2])
        assertJSON(alice.el("p")?.json, pen(nil, points: [0, 0, 20, 5]).with { $0.x = 5 }.json)
        // Alice's undo takes back her move only, and nothing with stale widths comes up.
        let sent = posted(alice).arrayValue!.count
        alice.store.undo()
        await quiet()
        guard case .path(let points, _, let widths)? = alice.el("p")?.data.content else { return XCTFail() }
        XCTAssertEqual(points.count, 4)
        XCTAssertNil(widths)
        XCTAssertLessThanOrEqual(posted(alice).arrayValue!.count, sent + 1)
        expectSame(alice)
    }

    // MARK: Edit and delete (delete wins)

    func testAnEditAfterTheDeleteIsIgnored() async throws {
        room(rect("a"), rect("b", 20))
        let alice = try await join()
        let bob = try await join()
        // Bob does not hear about the delete before his own edit goes out.
        stream(bob).held = true
        alice.remove("a")
        await clock.advance(100)
        bob.move("a", 50)
        await clock.advance(100)
        assertJSON(posted(bob), [set("a", box(50))])
        stream(bob).held = false
        stream(bob).deliver()
        await quiet()
        XCTAssertEqual(roomIds, ["b"])
        expectSame(alice, bob)
        // Bob's later changes never re-create it, not even his undo of the move.
        bob.store.undo()
        await quiet()
        XCTAssertEqual(bob.ids, ["b"])
        XCTAssertFalse(posted(bob).arrayValue!.contains { $0["t"] == "put" })
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testADeleteAfterTheEditWinsToo() async throws {
        room(rect("a"), rect("b", 20))
        let alice = try await join()
        let bob = try await join()
        stream(alice).held = true
        bob.move("a", 50)
        await clock.advance(100)
        alice.remove("a")
        await clock.advance(100)
        stream(alice).held = false
        stream(alice).deliver()
        await quiet()
        XCTAssertEqual(roomIds, ["b"])
        expectSame(alice, bob)
    }

    func testRemovesTheElementSomeoneIsDragging() async throws {
        room(rect("a"), rect("b", 20))
        let alice = try await join()
        let bob = try await join()
        bob.store.setSelection(["a"])
        bob.move("a", 30, commit: false)
        XCTAssertTrue(bob.store.hasUncommitted)
        alice.remove("a")
        await quiet()
        XCTAssertEqual(bob.ids, ["b"])
        XCTAssertTrue(bob.events.contains(.notice("Someone else deleted something you were working on.")))
        // The next pointer move of the drag writes a stale copy; it must not count.
        bob.store.updateElements([rect("a", 40)])
        bob.store.commit()
        bob.store.setSelection([String]())
        await quiet()
        XCTAssertEqual(roomIds, ["b"])
        expectSame(alice, bob)
        XCTAssertFalse(posted(bob).arrayValue!.contains { $0["t"] == "put" })
    }

    func testClosesTheTextEditorOfADeletedElement() async throws {
        room(text("t", "hi"))
        let alice = try await join()
        let bob = try await join()
        bob.store.setEditing("t")
        bob.store.updateElements([text("t", "hi there")])
        alice.remove("t")
        await quiet()
        XCTAssertNil(bob.store.editingId)
        XCTAssertEqual(bob.ids, [])
        expectSame(alice, bob)
    }

    func testAnUndoOfADeletePutsTheElementBackWhereItWas() async throws {
        room(rect("a"), rect("b", 20), rect("c", 40))
        let alice = try await join()
        let bob = try await join()
        alice.remove("b")
        await quiet()
        XCTAssertEqual(bob.ids, ["a", "c"])
        alice.store.undo()
        await quiet()
        assertJSON(posted(alice), [["t": "del", "id": "b"], ["t": "put", "el": rect("b", 20).json, "after": "a"]])
        XCTAssertEqual(roomIds, ["a", "b", "c"])
        expectSame(alice, bob)
    }

    // MARK: Order

    func testTwoPeopleAddingAboveTheSameElement() async throws {
        room(rect("a"), rect("z", 90))
        let alice = try await join()
        let bob = try await join()
        stream(alice).held = true
        stream(bob).held = true
        alice.order([rect("a"), rect("p1", 5), rect("z", 90)])
        bob.order([rect("a"), rect("p2", 6), rect("z", 90)])
        await clock.advance(100)
        for s in server.open("b1") {
            s.held = false
            s.deliver()
        }
        await quiet()
        XCTAssertEqual(roomIds, ["a", "p2", "p1", "z"])
        expectSame(alice, bob)
        XCTAssertFalse(posted().arrayValue!.contains { $0["t"] == "move" }, "nobody sent a reorder for it")
    }

    func testSendsAReorderAsTheFewestMoves() async throws {
        let (a, b, c, d) = (rect("a"), rect("b", 10), rect("c", 20), rect("d", 30))
        room(a, b, c, d)
        let alice = try await join()
        let bob = try await join()
        stream(bob).held = true
        // Alice brings 'a' to the front, Bob sends 'd' to the back, at the same time.
        alice.order([b, c, d, a])
        bob.order([d, a, b, c])
        await clock.advance(100)
        stream(bob).held = false
        stream(bob).deliver()
        await quiet()
        assertJSON(posted(alice), [["t": "move", "id": "a", "after": "d"]])
        assertJSON(posted(bob), [["t": "move", "id": "d", "after": .null]])
        XCTAssertEqual(roomIds, ["d", "b", "c", "a"])
        expectSame(alice, bob)
    }

    func testAnUndoAfterOtherPeopleReorderedKeepsTheirOrder() async throws {
        room(rect("a"), rect("b", 10))
        let alice = try await join()
        let bob = try await join()
        alice.add(rect("n", 50))
        await quiet()
        // Bob swaps a and b; Alice then undoes her add.
        bob.order([rect("b", 10), rect("a"), rect("n", 50)])
        await quiet()
        alice.store.undo()
        await quiet()
        XCTAssertEqual(roomIds, ["b", "a"])
        assertJSON(posted(alice), [["t": "put", "el": rect("n", 50).json, "after": "b"], ["t": "del", "id": "n"]])
        expectSame(alice, bob)
    }

    // MARK: Lost answers, reconnects and resync

    func testRetriesABatchWithTheSameId() async throws {
        room(rect("a"))
        let alice = try await join()
        let bob = try await join()
        // Alice's answer is lost and she does not see her ack either (slow stream).
        stream(alice).held = true
        server.fail("POST boards/b1/live/ops", .lostAnswer)
        alice.restyle("a", "#ff0000")
        await clock.advance(100)
        XCTAssertEqual(alice.sync.status, .retrying)
        // Bob's later change must stay the last one.
        bob.restyle("a", "#0000ff")
        await clock.advance(100)
        await clock.advance(5000)
        let sent = server.calls.compactMap(\.batch).filter { $0.peer == alice.sync.peer }
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent.first?.id, sent.last?.id)
        stream(alice).held = false
        stream(alice).deliver()
        await quiet()
        XCTAssertEqual(batches(alice).count, 1)
        XCTAssertEqual(room[0].style.stroke, "#0000ff")
        expectSame(alice, bob)
        XCTAssertEqual(alice.sync.status, .saved)
    }

    /// The server knows only a peer's newest batch: a repeated post it gets after another batch would be done twice.
    func testSendsNothingNewWhileARepeatedPostIsOnItsWay() async throws {
        room(rect("a"))
        let alice = try await join()
        stream(alice).held = true
        server.fail("POST boards/b1/live/ops", .lostAnswer)
        alice.restyle("a", "#ff0000")
        await clock.advance(100)
        // The second post is slow; meanwhile the stream tells that the first one worked.
        let gate = server.hold("POST boards/b1/live/ops")
        await clock.advance(2000)
        XCTAssertEqual(server.waiting, 1)
        alice.restyle("a", "#00ff00")
        stream(alice).held = false
        stream(alice).deliver()
        await clock.advance(1000)
        XCTAssertEqual(server.calls.compactMap(\.batch).count, 2, "nothing new overtakes it")
        XCTAssertTrue(alice.sync.unsaved)
        gate.release()
        await quiet()
        XCTAssertEqual(batches(alice).count, 2)
        XCTAssertEqual(room[0].style.stroke, "#00ff00")
        expectSame(alice)
        XCTAssertEqual(alice.sync.status, .saved)

        // Not for ever: a connection that hangs does not keep the board from being saved.
        stream(alice).held = true
        server.fail("POST boards/b1/live/ops", .lostAnswer)
        alice.move("a", 5)
        await clock.advance(100)
        let hangs = server.hold("POST boards/b1/live/ops")
        await clock.advance(3000)
        alice.move("a", 6)
        stream(alice).held = false
        stream(alice).deliver()
        await clock.advance(LiveSync.stragglerMs - 1)
        XCTAssertEqual(room[0].x, 5)
        // (As long as in the web app, src/collab/livesync.ts: leaving a board waits for less than flush() gives it.)
        XCTAssertEqual(LiveSync.stragglerMs, 3000)
        await clock.advance(200)
        XCTAssertEqual(room[0].x, 6)
        XCTAssertEqual(alice.sync.status, .saved)
        alice.sync.dispose()
        hangs.release()
        await settle()
    }

    func testMergesThreeWaysAfterBeingAwayTooLong() async throws {
        room(rect("x"), rect("z", 20), rect("w", 40))
        server.liveLogLimit = 1
        let alice = try await join()
        stream(alice).error()
        await settle()
        XCTAssertEqual(alice.sync.status, .retrying)
        // Offline: Alice moves x. Meanwhile someone adds y, recolours z and deletes w.
        alice.move("x", 77)
        server.remoteOps("b1", [.put(el: rect("y", 60).json.objectValue!, after: .top)])
        server.remoteOps("b1", [.set(id: "z", props: ["style": ["stroke": "#00aa00"]], unset: nil)])
        server.remoteOps("b1", [.del(id: "w")])
        await quiet()
        XCTAssertTrue(alice.sync.live)
        assertJSON(posted(alice), [set("x", box(77))])
        XCTAssertEqual(roomIds, ["x", "z", "y"])
        XCTAssertEqual(room[1].style.stroke, "#00aa00")
        expectSame(alice)
        // The undo history still holds only Alice's own step.
        alice.store.undo()
        await quiet()
        XCTAssertEqual(roomIds, ["x", "z", "y"])
        XCTAssertEqual(room[0].x, 0)
        XCTAssertEqual(room[1].style.stroke, "#00aa00")
        expectSame(alice)
    }

    func testARoomThatRestartsInANewEpoch() async throws {
        room(rect("a"), rect("b", 20))
        server.liveAutoSave = false
        let alice = try await join()
        let bob = try await join()
        alice.move("a", 5)
        await quiet()
        server.saveRoom("b1")
        await quiet()
        XCTAssertEqual(alice.sync.status, .saved)
        // Saved: survives. Then an edit of Bob's and one of Alice's that the room never stores.
        bob.restyle("b", "#888888")
        await quiet()
        alice.move("b", 33)
        await quiet()
        XCTAssertTrue(alice.sync.unsaved)
        XCTAssertEqual(alice.sync.status, .saving)
        let before = posted(alice).arrayValue!.count
        server.restartRoom("b1", .lose)
        await quiet()
        // Alice re-sends only her own lost change; Bob his.
        assertJSON(.array(Array(posted(alice).arrayValue!.dropFirst(before))), [set("b", box(33))])
        server.saveRoom("b1")
        await quiet()
        XCTAssertEqual(room.map { "\($0.id) \($0.x) \($0.style.stroke)" }, ["a 5.0 ink", "b 33.0 #888888"])
        expectSame(alice, bob)
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testARestartThatKeepsTheEpochNeedsNoReload() async throws {
        room(rect("a"))
        let alice = try await join()
        alice.move("a", 5)
        await quiet()
        let loaded = server.log().filter { $0 == "GET boards/b1" }.count
        server.restartRoom("b1", .continue)
        await quiet()
        XCTAssertTrue(alice.sync.live)
        XCTAssertEqual(server.log().filter { $0 == "GET boards/b1" }.count, loaded)
        XCTAssertEqual(alice.sync.position.epoch, "e-b1")
    }

    // MARK: Busy elements

    func testARemoteRestyleOfTheElementBeingDraggedWaits() async throws {
        room(rect("a"))
        let alice = try await join()
        let bob = try await join()
        alice.store.setSelection(["a"])
        alice.move("a", 10, commit: false)
        bob.restyle("a", "#ff0000")
        await quiet()
        // Mid-drag Alice still holds her own copy.
        XCTAssertEqual(alice.el("a")?.x, 10)
        XCTAssertEqual(alice.el("a")?.style.stroke, "ink")
        alice.move("a", 20)
        alice.store.setSelection([String]())
        await quiet()
        XCTAssertEqual(alice.el("a")?.x, 20)
        XCTAssertEqual(alice.el("a")?.style.stroke, "#ff0000")
        XCTAssertTrue(posted(alice).arrayValue!.allSatisfy { $0["t"] == "set" && $0["props"]?["style"] == nil })
        expectSame(alice, bob)
    }

    func testTypingAndARestyleOfTheSameTextBothSurvive() async throws {
        room(text("t", "hi"))
        let alice = try await join()
        let bob = try await join()
        alice.store.setEditing("t")
        alice.store.updateElements([text("t", "hi there")])
        bob.restyle("t", "#0000ff")
        await quiet()
        alice.update("t") {
            $0.content = .text("hi there!")
            $0.w = 90
        }
        alice.store.setEditing(nil)
        await quiet()
        XCTAssertEqual(alice.el("t")?.text, "hi there!")
        XCTAssertEqual(alice.el("t")?.w, 90)
        XCTAssertEqual(alice.el("t")?.style.stroke, "#0000ff")
        for op in posted(alice).arrayValue! {
            XCTAssertEqual(op["t"], "set")
            XCTAssertEqual(op["props"]?.objectValue?.keys.sorted(), ["h", "text", "w"])
        }
        expectSame(alice, bob)
    }

    func testNeverSendsSizesThatOnlyARefitChanged() async throws {
        room(text("t", "hi"))
        let alice = try await join()
        alice.store.refit { $0.id == "t" ? $0.with { $0.w = 33; $0.h = 21 } : $0 }
        await quiet()
        XCTAssertEqual(posted(), [])
        XCTAssertFalse(alice.sync.unsaved)
        // A later real edit sends its own fields only.
        alice.restyle("t", "#ff0000")
        await quiet()
        assertJSON(posted(), [set("t", ["style": ["stroke": "#ff0000"]])])
    }

    // MARK: Roles and access

    /// A board of Alice's (u1) that Bob (u2) is a member of; the test acts as Bob.
    private func bobsRoom(_ role: BoardRole) {
        room(rect("a"))
        server.users["u2"] = .init(id: "u2", name: "bob")
        server.boards["b1"]?.members["u2"] = role
        server.user = "u2"
    }

    func testAViewerNeverSendsAndStillSeesEveryone() async throws {
        bobsRoom(.viewer)
        let bob = try await join()
        XCTAssertFalse(bob.sync.canEdit)
        // Whatever happens to the store locally (a refit, a stray edit) goes nowhere.
        bob.store.refit { $0.with { $0.w = 11 } }
        bob.store.updateElements([rect("a", 99)])
        bob.store.commit()
        server.remoteOps("b1", [.put(el: rect("n", 5).json.objectValue!, after: .top)])
        await quiet()
        XCTAssertEqual(posted(), [])
        XCTAssertEqual(bob.sync.status, .saved)
        XCTAssertFalse(bob.sync.unsaved)
        XCTAssertEqual(bob.ids, ["a", "n"])
    }

    func testAnEditorMadeAViewerStopsSending() async throws {
        bobsRoom(.editor)
        let bob = try await join()
        server.boards["b1"]?.members["u2"] = .viewer
        bob.move("a", 40)
        await quiet()
        XCTAssertFalse(bob.sync.mayEdit)
        XCTAssertTrue(bob.events.contains(.access(.role)))
        XCTAssertEqual(bob.sync.status, .failed)
        XCTAssertEqual(bob.sync.message, "You can only view this board now. Your latest changes are not saved.")
        XCTAssertTrue(server.batches.isEmpty)
        // The room tells the stream as well; the next hello confirms the role.
        server.drop("b1", "u2", .role)
        await quiet()
        XCTAssertEqual(bob.sync.you?.canEdit, false)
        XCTAssertTrue(server.batches.isEmpty)
    }

    func testAViewerMadeAnEditorWhileTheStreamWasDownIsTold() async throws {
        bobsRoom(.viewer)
        let bob = try await join()
        XCTAssertFalse(bob.events.contains(.access(.role)))
        // The room's 'access' event finds no stream; only the next hello says so.
        server.boards["b1"]?.members["u2"] = .editor
        for s in server.open("b1") { s.error() }
        await quiet()
        XCTAssertEqual(bob.sync.you?.canEdit, true)
        XCTAssertEqual(bob.events.filter { $0 == .access(.role) }.count, 1)
        XCTAssertFalse(bob.sync.mayEdit, "until the board opens a new engine")
    }

    func testAccessGoneEndsTheStreamForGood() async throws {
        bobsRoom(.editor)
        let bob = try await join()
        server.boards["b1"]?.members["u2"] = nil
        server.drop("b1", "u2", .gone)
        await quiet()
        XCTAssertEqual(bob.sync.status, .gone)
        XCTAssertTrue(bob.events.contains(.access(.gone)))
        XCTAssertTrue(server.open("b1").isEmpty)
    }

    func testA401SignsOutAndResumeStartsAgain() async throws {
        room(rect("a"))
        let alice = try await join()
        server.fail("POST boards/b1/live/ops", .status(401, "unauthenticated"))
        alice.move("a", 5)
        await quiet()
        XCTAssertEqual(alice.sync.status, .signedout)
        XCTAssertTrue(alice.sync.unsaved)
        alice.sync.resume()
        await quiet()
        XCTAssertEqual(alice.sync.status, .saved)
        expectSame(alice)
    }

    // MARK: Files a window lacks

    func testUploadsAFileThatWasRefusedToTheViewerOnceTheyMayEditAgain() async throws {
        bobsRoom(.editor)
        let bob = try await join { $0.assets = LiveAssets(get: { self.file($0) }) }
        server.boards["b1"]?.members["u2"] = .viewer
        server.fail("PUT boards/b1/assets/f1", .status(403, "read_only"))
        bob.add(image("i", "f1"))
        await quiet()
        XCTAssertFalse(bob.sync.mayEdit)
        server.boards["b1"]?.members["u2"] = .editor
        server.drop("b1", "u2", .role)
        await quiet()
        XCTAssertTrue(bob.sync.mayEdit)
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(roomIds, ["a", "i"])
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testTriesAFileTheRoomReportedMissingUntilItIsThere() async throws {
        room(rect("a"))
        let alice = try await join { $0.assets = LiveAssets(get: { self.file($0) }) }
        // The server lost it between the upload and the batch.
        let gate = server.hold("POST boards/b1/live/ops")
        alice.add(image("i", "f1"))
        await clock.advance(100)
        XCTAssertEqual(server.waiting, 1)
        server.boards["b1"]!.assets["f1"] = nil
        server.fail("PUT boards/b1/assets/f1", .network, .network)
        gate.release()
        await quiet()
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(alice.statuses.last, .saved)
    }

    func testAFreshEngineFetchesWhatTheFormerOneWasStillAfter() async throws {
        room(image("i", "f1"))
        server.boards["b1"]!.assets["f1"] = file("f1")
        var have = false
        let alice = try await join {
            $0.assets = LiveAssets(get: { have ? self.file($0) : nil }, download: { id in
                have = self.server.boards["b1"]!.assets.has(id)
                return have
            })
        }
        await quiet()
        XCTAssertTrue(have)
        XCTAssertEqual(alice.sync.status, .saved)
    }

    func testAFileThatArrivesWhileItIsAskedForInVainIsAskedForAgain() async throws {
        room(rect("a"))
        var asked = 0
        var have = false
        var answer: CheckedContinuation<Void, Never>?
        let alice = try await join {
            $0.assets = LiveAssets(get: { have ? self.file($0) : nil }, download: { id in
                asked += 1
                if asked == 1 {
                    await withCheckedContinuation { answer = $0 }
                    return false
                }
                have = true
                return true
            })
        }
        server.remoteOps("b1", [.put(el: image("i", "f1").json.objectValue!, after: .top)])
        await quiet()
        XCTAssertEqual(asked, 1)
        // The room has it now, but the refusal is still on its way.
        server.broadcast("b1", .asset(id: "f1"))
        await quiet()
        answer?.resume()
        await quiet()
        XCTAssertEqual(asked, 2)
        XCTAssertTrue(have)
        alice.sync.dispose()
    }

    // MARK: Quota and size

    func testA413HoldsGrowthUntilTheNextChange() async throws {
        room(rect("a"), rect("b", 20))
        let alice = try await join()
        server.liveMaxChars = JSONValue.array(server.roomElements("b1")).data().count + 10
        // One window: delete 'a' and add something big.
        alice.store.removeElements(["a"])
        alice.add(rect("big", 0, String(repeating: "x", count: 400)))
        await quiet()
        XCTAssertEqual(alice.sync.status, .toolarge)
        assertJSON(posted(alice), [["t": "del", "id": "a"]])
        // Nothing more is tried on its own.
        let calls = server.calls.count
        await clock.advance(60_000)
        XCTAssertEqual(server.calls.count, calls)
        // More room, and a local change: the growth goes out and the problem is over.
        server.liveMaxChars = nil
        alice.restyle("b", "#ff0000")
        await quiet()
        XCTAssertEqual(roomIds, ["b", "big"])
        XCTAssertEqual(alice.sync.status, .saved)
        expectSame(alice)
    }

    // MARK: Saved, flush and the status surface

    func testReportsSavedOnlyOnceASavedEventCoversTheBatch() async throws {
        room(rect("a"))
        server.liveAutoSave = false
        let alice = try await join()
        alice.move("a", 5)
        await quiet()
        XCTAssertEqual(alice.sync.status, .saving)
        XCTAssertTrue(alice.sync.unsaved)
        XCTAssertFalse(alice.sync.onlyViewChanged)
        server.saveRoom("b1")
        await quiet()
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(alice.statuses, [.saving, .saved])
    }

    func testFlushSendsAtOnceAndResolvesWhenStored() async throws {
        room(rect("a"))
        server.liveAutoSave = false
        let alice = try await join()
        alice.move("a", 5)
        var done: Bool?
        let task = Task { @MainActor in done = await alice.sync.flush() }
        await settle(5)
        XCTAssertEqual(batches(alice).count, 1)
        XCTAssertNil(done)
        server.saveRoom("b1")
        await settle(5)
        XCTAssertEqual(done, true)
        await task.value
    }

    func testFlushGivesUpAfterItsTimeout() async throws {
        room(rect("a"))
        let alice = try await join { $0.flushTimeout = 1000 }
        for _ in 0..<20 { server.fail("POST boards/b1/live/ops", .network) }
        alice.move("a", 5)
        let result = Task { @MainActor in await alice.sync.flush() }
        await clock.advance(5000)
        let done = await wait(result)
        XCTAssertFalse(done)
        XCTAssertEqual(alice.sync.status, .retrying)
    }

    func testPauseStopsSendingUntilResume() async throws {
        room(rect("a"))
        let alice = try await join()
        await alice.sync.pause()
        alice.move("a", 5)
        await quiet()
        XCTAssertTrue(server.batches.isEmpty)
        alice.sync.resume()
        await quiet()
        expectSame(alice)
    }

    func testKeepsTheCameraPerPersonThroughSaveView() async throws {
        room(rect("a"))
        var views: [BoardView] = []
        let alice = try await join { $0.saveView = { views.append($0) } }
        alice.store.setCamera(Camera(x: 1, y: 2, z: 1))
        alice.store.setCamera(Camera(x: 3, y: 4, z: 2))
        await quiet()
        XCTAssertEqual(views.map(\.camera), [["x": 3, "y": 4, "z": 2]])
        XCTAssertTrue(server.batches.isEmpty)
    }

    /// After sleep or a network change the old stream may be dead without anyone having noticed.
    func testReconnectReplacesTheStreamAndMissesNothing() async throws {
        room(rect("a"))
        let alice = try await join()
        let peer = alice.sync.peer
        stream(alice).held = true
        server.remoteOps("b1", [.set(id: "a", props: ["x": 42], unset: nil)])
        alice.restyle("a", "#ff0000")
        alice.sync.reconnect()
        await quiet()
        XCTAssertEqual(server.open("b1").map(\.peer), [peer])
        XCTAssertEqual(alice.el("a")?.x, 42)
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(batches(alice).count, 1)
        expectSame(alice)
    }

    // MARK: People

    func testListsPeersAndRelaysPresence() async throws {
        room(rect("a"))
        let alice = try await join()
        let bob = try await join()
        XCTAssertEqual(alice.sync.peers.map(\.info.peer), [bob.sync.peer])
        XCTAssertEqual(alice.sync.you?.peer, alice.sync.peer)
        XCTAssertEqual(alice.sync.you?.name, "alice")
        bob.sync.setPresence(Point(10, 20), ["a"])
        bob.sync.setPresence(Point(10, 20), ["a"])
        await quiet()
        XCTAssertEqual(server.presence.count, 1)
        XCTAssertEqual(alice.sync.peerState(bob.sync.peer)?.cursor, Point(10, 20))
        XCTAssertEqual(alice.sync.peerState(bob.sync.peer)?.selection, ["a"])
        XCTAssertTrue(alice.events.contains(.presence(peer: bob.sync.peer)))
        bob.sync.dispose()
        await quiet()
        XCTAssertTrue(alice.sync.peers.isEmpty)
    }

    func testPassesOnRenames() async throws {
        room(rect("a"))
        let alice = try await join()
        server.rename("b1", "Plans")
        await quiet()
        XCTAssertTrue(alice.events.contains(.meta(name: "Plans")))
    }

    // MARK: Files

    private func put(_ el: WBElement) -> LiveOp { .put(el: el.json.objectValue!, after: .top) }
    private var puts: Int { server.log().filter { $0.hasPrefix("PUT") }.count }

    func testUploadsAFileBeforeTheBatchThatReferencesIt() async throws {
        room()
        let png = file("f1")
        let alice = try await join { $0.assets = LiveAssets(get: { $0 == "f1" ? png : nil }) }
        alice.add(image("i", "f1"))
        await quiet()
        XCTAssertEqual(server.log().filter { $0.hasPrefix("PUT") || $0.hasPrefix("POST") }, ["PUT boards/b1/assets/f1", "POST boards/b1/live/ops"])
        XCTAssertEqual(batches(alice)[0].assetIds, ["f1"])
    }

    func testDownloadsFilesAgainWhenTheRoomReportsThem() async throws {
        room()
        var have = Set<String>()
        var asked: [String] = []
        let bob = try await join { [self] in
            $0.assets = LiveAssets(
                get: { have.contains($0) ? self.file($0) : nil },
                download: { id in
                    asked.append(id)
                    guard self.server.boards["b1"]!.assets.has(id) else { return false }
                    have.insert(id)
                    return true
                })
        }
        server.remoteOps("b1", [put(image("i", "f2"))])
        await quiet()
        XCTAssertEqual(asked, ["f2"])
        // The uploader's file arrives later.
        try await server.api.putAsset("b1", "f2", file("f2"))
        await quiet()
        XCTAssertEqual(asked, ["f2", "f2"])
        XCTAssertTrue(have.contains("f2"))
        XCTAssertEqual(bob.ids, ["i"])
        // Never sent back, nor counted as unsaved.
        XCTAssertEqual(puts, 1)
        XCTAssertFalse(bob.sync.unsaved)
    }

    func testNeverSendsBackAFileItDownloaded() async throws {
        // The uploader stores the file before the batch that names it: the room sends no 'asset' event then.
        room()
        var have = false
        let bob = try await join { [self] in
            $0.assets = LiveAssets(get: { have ? self.file($0) : nil }, download: { id in
                have = self.server.boards["b1"]!.assets.has(id)
                return have
            })
        }
        try await server.api.putAsset("b1", "f2", file("f2"))
        let before = puts
        server.remoteOps("b1", [put(image("i", "f2"))])
        await quiet()
        XCTAssertTrue(have)
        XCTAssertEqual(puts, before)
        XCTAssertFalse(bob.sync.unsaved)
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testAsksAgainForAFileWhoseDownloadFailedInPassing() async throws {
        room()
        try await server.api.putAsset("b1", "f2", file("f2"))
        var asked: [Double] = []
        var have = false
        let bob = try await join { [self] in
            $0.assets = LiveAssets(get: { have ? self.file($0) : nil }, download: { _ in
                asked.append(self.clock.now)
                if asked.count <= 2 { throw ApiFailure(503, "x", "x") }
                have = true
                return true
            })
        }
        server.remoteOps("b1", [put(image("i", "f2"))])
        await quiet()
        XCTAssertEqual(asked.count, 3)
        XCTAssertTrue(have)
        XCTAssertGreaterThan(asked[2] - asked[1], asked[1] - asked[0], "later each time")
        XCTAssertEqual(bob.ids, ["i"])
    }

    func testAsksAgainAfterAReconnect() async throws {
        room()
        var asked: [String] = []
        let bob = try await join {
            $0.assets = LiveAssets(get: { _ in nil }, download: { id in
                asked.append(id)
                return false
            })
        }
        server.remoteOps("b1", [put(image("i", "f3"))])
        await quiet()
        XCTAssertEqual(asked, ["f3"])
        for s in server.open("b1") { s.end() }
        await quiet()
        XCTAssertEqual(asked, ["f3", "f3"])
        XCTAssertTrue(bob.sync.live)
    }

    private func holding(_ o: inout LiveSync.Options) {
        let png = file("f1")
        o.assets = LiveAssets(get: { $0 == "f1" ? png : nil })
    }

    func testTriesAFileTheQuotaRefusedAgainOnFlush() async throws {
        room()
        server.fail("PUT boards/b1/assets/f1", .status(413, "quota"))
        let alice = try await join(holding)
        alice.add(image("i", "f1"))
        await quiet()
        XCTAssertEqual(alice.sync.status, .toolarge)
        XCTAssertFalse(server.boards["b1"]!.assets.has("f1"))
        XCTAssertTrue(alice.sync.unsaved, "not saved while the file is only here")
        let done = Task { @MainActor in await alice.sync.flush() }
        await quiet()
        let flushed = await wait(done)
        XCTAssertTrue(flushed)
        XCTAssertEqual(puts, 2)
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertFalse(alice.sync.unsaved)
    }

    func testFlushDoesNotReportSavedWhileAFileIsRefused() async throws {
        room()
        for _ in 0..<5 { server.fail("PUT boards/b1/assets/f1", .status(413, "quota")) }
        let alice = try await join(holding)
        alice.add(image("i", "f1"))
        await quiet()
        let done = Task { @MainActor in await alice.sync.flush() }
        await quiet()
        let flushed = await wait(done)
        XCTAssertFalse(flushed)
        XCTAssertEqual(alice.sync.status, .toolarge)
        XCTAssertTrue(alice.sync.unsaved)
    }

    func testSendsAFileTheRoomReportsMissingOnlyOnce() async throws {
        for ackFirst in [false, true] {
            room()
            let alice = try await join(holding)
            stream(alice).held = !ackFirst
            let arrive = server.hold("POST boards/b1/live/ops")
            let answer = ackFirst ? server.holdAnswer("POST boards/b1/live/ops") : nil
            alice.add(image("i", "f1"))
            await clock.advance(100)
            XCTAssertEqual(server.waiting, 1)
            server.boards["b1"]!.assets["f1"] = nil
            // A large file: the upload takes a while.
            let uploaded = server.hold("PUT boards/b1/assets/f1")
            arrive.release()
            await settle()
            answer?.release()
            await settle()
            stream(alice).held = false
            stream(alice).deliver()
            await clock.advance(5000)
            uploaded.release()
            await quiet()
            XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
            XCTAssertEqual(puts, 2, "ack first: \(ackFirst)")
            XCTAssertFalse(alice.sync.unsaved)
            XCTAssertEqual(alice.sync.status, .saved)
        }
    }

    func testAFileTheQuotaRefusedStaysRefusedWhenTheyWereAViewerForAMoment() async throws {
        bobsRoom(.editor)
        server.fail("PUT boards/b1/assets/f1", .status(413, "quota"))
        let bob = try await join(holding)
        bob.add(image("i", "f1"))
        await quiet()
        XCTAssertEqual(bob.sync.status, .toolarge)
        for role in [BoardRole.viewer, .editor] {
            server.boards["b1"]?.members["u2"] = role
            server.drop("b1", "u2", .role)
            await quiet()
        }
        XCTAssertTrue(bob.sync.mayEdit)
        // "Too large" for as long as the room lacks the file, and no longer.
        XCTAssertTrue(bob.sync.unsaved)
        XCTAssertEqual(bob.sync.status, .toolarge)
        let done = Task { @MainActor in await bob.sync.flush() }
        await quiet()
        let flushed = await wait(done)
        XCTAssertTrue(flushed)
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(bob.sync.status, .saved)
    }

    func testAHeldFileIsTriedAgainOnlyWhenTheFilesChange() async throws {
        room(rect("a"))
        for _ in 0..<5 { server.fail("PUT boards/b1/assets/f1", .status(413, "quota")) }
        let alice = try await join(holding)
        alice.add(image("i", "f1"))
        await quiet()
        XCTAssertEqual(puts, 1)
        alice.move("a", 30)
        await quiet()
        XCTAssertEqual(puts, 1)
        // Another file on the board: worth another try.
        alice.add(image("k", "f2"))
        await quiet()
        XCTAssertEqual(puts, 2)
    }

    func testUploadsAFileOfAnElementTheRoomAlreadyHas() async throws {
        // A board saved whole while the quota refused its file, now shared: the element is there, its file is not.
        room(image("i", "f1"))
        let alice = try await join(holding)
        XCTAssertTrue(alice.sync.unsaved)
        await quiet()
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertFalse(alice.sync.unsaved)
    }

    func testSendsAFileRefusedWithA401OnceTheyHaveSignedInAgain() async throws {
        for missing in [false, true] {
            room()
            let alice = try await join(holding)
            let refusal = FakeServer.Fault.status(401, "unauthenticated")
            // A new file, or one that the room reported missing.
            let arrive = missing ? server.hold("POST boards/b1/live/ops") : nil
            if !missing { server.fail("PUT boards/b1/assets/f1", refusal) }
            alice.add(image("i", "f1"))
            await clock.advance(100)
            if let arrive {
                server.boards["b1"]!.assets["f1"] = nil
                server.fail("PUT boards/b1/assets/f1", refusal)
                arrive.release()
            }
            await quiet()
            XCTAssertEqual(alice.sync.status, .signedout)
            alice.sync.resume()
            await quiet()
            XCTAssertTrue(server.boards["b1"]!.assets.has("f1"), "reported missing: \(missing)")
            XCTAssertEqual(alice.sync.status, .saved)
            XCTAssertFalse(alice.sync.unsaved)
            expectSame(alice)
        }
    }

    func testAFileWhoseUploadKeepsFailingIsSentLessAndLessOften() async throws {
        room()
        let alice = try await join(holding)
        for _ in 0..<40 { server.fail("PUT boards/b1/assets/f1", .status(503, "unavailable")) }
        alice.add(image("i", "f1"))
        await clock.advance(300_000)
        XCTAssertGreaterThan(puts, 8)
        XCTAssertLessThan(puts, 25)
        // At once with the next change.
        let before = puts
        alice.add(rect("a"))
        await clock.advance(200)
        XCTAssertEqual(puts, before + 1)
        await clock.advance(40 * 40_000)
        XCTAssertTrue(server.boards["b1"]!.assets.has("f1"))
        XCTAssertEqual(alice.sync.status, .saved)
    }

    func testIsSavedWhenABatchIsPostedAgainWhileTheFilesItNamedAreBeingSent() async throws {
        room()
        let alice = try await join { $0.assets = LiveAssets(get: { self.file($0) }) }
        let arrive = server.hold("POST boards/b1/live/ops")
        alice.add(image("i", "f1"), image("k", "f2"))
        await clock.advance(100)
        let first = stream(alice)
        first.held = true
        let board = server.boards["b1"]!
        board.assets["f1"] = nil
        board.assets["f2"] = nil
        let second = server.hold("PUT boards/b1/assets/f2")
        arrive.release()
        await settle()
        XCTAssertTrue(board.assets.has("f1"))
        // The stream breaks before the ack: the batch goes out again, and its answer names both files once more.
        server.holdStreams = true
        first.error()
        await settle()
        // (It connects again after 0.75 to 1.25 s.)
        await clock.advance(LiveSync.retryFirstMs * 1.25)
        let again = stream(alice)
        _ = again.deliver(1)
        await settle()
        second.release()
        await settle()
        again.held = false
        _ = again.deliver()
        await quiet()
        XCTAssertTrue(board.assets.has("f1") && board.assets.has("f2"))
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertFalse(alice.sync.unsaved)
    }

    // MARK: Peer keys

    func testTakesItsOwnPeerBackAfterItsStreamDropped() async throws {
        room(rect("a"))
        let alice = try await join()
        let peer = alice.sync.peer
        let key = server.open("b1")[0].key
        func gets() -> [FakeServer.Call] { server.calls.filter { $0.name == "GET boards/b1/live" } }
        XCTAssertNil(gets()[0].key, "the first connect has no key to show")
        server.strand("b1", peer)
        await quiet()
        XCTAssertEqual(alice.sync.peer, peer)
        XCTAssertEqual(gets().map(\.key), [nil, key])
        alice.move("a", 7)
        await quiet()
        XCTAssertTrue(server.calls.filter { $0.batch != nil }.allSatisfy { $0.key == key })
        XCTAssertEqual(alice.sync.status, .saved)
        XCTAssertEqual(batches(alice).count, 1)
        expectSame(alice)
    }

    func testAPostRefusedPeerTakenTakesANewPeerId() async throws {
        room(rect("a"))
        let alice = try await join()
        let bob = try await join()
        let first = alice.sync.peer
        server.fail("POST boards/b1/live/ops", .status(409, "peer_taken"))
        alice.move("a", 9)
        await quiet()
        XCTAssertNotEqual(alice.sync.peer, first)
        XCTAssertEqual(alice.sync.status, .saved)
        assertJSON(posted(alice), [set("a", box(9))])
        XCTAssertEqual(server.calls.last { $0.batch != nil }?.key, stream(alice).key, "its new stream's key, not the old one")
        expectSame(alice, bob)
    }
}
