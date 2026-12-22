import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// A board of the account in a window, against the fake server (src/account/signedin.ts, src/collab/liveboard.ts): saved
/// whole, saved live, what is asked and what is said.
@MainActor final class ShareBoardTests: XCTestCase {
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
    private func calls(_ prefix: String) -> Int { server.calls.filter { $0.name.hasPrefix(prefix) }.count }

    @discardableResult private func openPrivate(_ els: WBElement...) async throws -> SignedInBoard {
        server.addBoard("b1", els.map(\.json)).name = "Plan"
        return try await table.open()
    }
    /// A shared board. `role`: what this person may do on it (nil: the owner).
    @discardableResult private func openShared(_ els: WBElement..., role: BoardRole? = nil) async throws -> SignedInBoard {
        let board = server.addBoard("b1", els.map(\.json), shared: true)
        board.name = "Plan"
        if let role {
            board.ownerId = "u2"
            board.members["u1"] = role
        }
        return try await table.open()
    }

    // MARK: a private board

    func testAPrivateBoardIsSavedWhole() async throws {
        let mine = try await openPrivate(rect("a"))
        XCTAssertNil(mine.live)
        XCTAssertEqual(table.store.access, .edit)
        XCTAssertEqual(table.chrome.name, "Plan")
        XCTAssertEqual(table.status, "Saved")
        XCTAssertNotNil(table.chrome.rename)
        XCTAssertNotNil(table.chrome.share)
        XCTAssertEqual(window.title, "Plan")
        table.add(rect("b", 20))
        XCTAssertEqual(table.status, "Saving…")
        try await table.saved()
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertEqual(table.status, "Saved")
        XCTAssertEqual(calls("GET boards/b1/live"), 0)
        XCTAssertEqual(window.shareToasts, [])
    }

    func testRenaming() async throws {
        try await openPrivate()
        try await table.chrome.rename?("  Better plan ")
        XCTAssertEqual(server.boards["b1"]?.name, "Better plan")
        XCTAssertEqual(table.chrome.name, "Better plan")
        server.user = nil
        do {
            try await table.chrome.rename?("Again")
            XCTFail("renamed without a session")
        } catch { XCTAssertEqual((error as? BoardLoadError)?.message, "Sign in again to rename the board.") }
        // And the dialog to do so opens.
        try await table.until("asked to sign in") { window.shareFront(ReauthDialogView.self) != nil }
    }

    func testChangedElsewhereKeepsMineAsACopy() async throws {
        let mine = try await openPrivate(rect("a"))
        server.boards["b1"]!.version = 7
        server.boards["b1"]!.data = BoardData(document: ["elements": .array([rect("theirs").json])], prefs: [:], theme: "light")
        table.add(rect("b", 20))
        try await table.until("a question") { window.shareFront(Kit.ChoiceDialog<Any>.self) != nil || window.hasModal }
        XCTAssertEqual(table.status, "Conflict")
        XCTAssertEqual(room, ["theirs"], "nothing is saved over it")
        // Not now: the status asks again.
        window.modals.last?.cancel()
        await settle()
        XCTAssertFalse(window.hasModal)
        table.chrome.pressStatus()
        await settle()
        XCTAssertTrue(window.hasModal)
        let view = window.viewID
        try press("Keep mine as a copy")
        try await table.until("the copy") { window.viewID != view }
        XCTAssertEqual(window.route, .board(id: "new1"))
        XCTAssertEqual(server.boards["new1"]?.name, "Plan (copy)")
        XCTAssertEqual(Serialize.sanitizeElements(server.boards["new1"]!.stored).map(\.id), ["a", "b"])
        XCTAssertTrue(mine.disposed)
    }

    func testChangedElsewhereLoadsTheLatest() async throws {
        try await openPrivate(rect("a"))
        server.boards["b1"]!.version = 7
        table.add(rect("b", 20))
        try await table.until("a question") { window.hasModal }
        let view = window.viewID
        try press("Load the latest")
        try await table.until("opened anew") { window.viewID != view }
        XCTAssertEqual(window.route, .board(id: "b1"))
        XCTAssertNil(window.takeHandoff("alice"))
    }

    func testANewerBoardIsShownWithoutAskingWhenOnlyTheViewChanged() async throws {
        try await openPrivate(rect("a"))
        server.boards["b1"]!.version = 7
        let view = window.viewID
        table.store.setCamera(Camera(x: 5, y: 6, z: 2))
        try await table.until("opened anew") { window.viewID != view }
        let note = try XCTUnwrap(window.takeHandoff("alice"))
        XCTAssertEqual(note.notice, "This board was updated on another device.")
        XCTAssertEqual(note.view, Handoff.View(boardId: "b1", camera: Camera(x: 5, y: 6, z: 2)))
    }

    func testDeletedElsewhere() async throws {
        try await openPrivate(rect("a"))
        server.boards["b1"] = nil
        table.add(rect("b", 20))
        try await table.until("a question") { window.hasModal }
        XCTAssertEqual(table.status, "Board deleted")
        let view = window.viewID
        try press("Keep as a new board")
        try await table.until("the new board") { window.viewID != view }
        XCTAssertEqual(window.route, .board(id: "new1"))
    }

    func testTooLargeIsSaidOnce() async throws {
        try await openPrivate(rect("a"))
        server.fail("PUT boards/b1", .status(413, "too_large"))
        table.add(rect("b", 20))
        try await table.until("too large") { table.status == "Too large" }
        XCTAssertEqual(window.shareToasts.count, 1)
        // A press says it again and tries once more.
        table.chrome.pressStatus()
        XCTAssertEqual(window.shareToasts.count, 2)
        try await table.saved()
        XCTAssertEqual(room, ["a", "b"])
    }

    // MARK: signing in again

    func testTheSessionEndsAndGoesOnInPlace() async throws {
        let mine = try await openPrivate(rect("a"))
        server.user = nil
        table.add(rect("b", 20))
        try await table.until("asked") { window.shareFront(ReauthDialogView.self) != nil }
        XCTAssertEqual(table.status, "Signed out")
        var dialog = try XCTUnwrap(window.shareFront(ReauthDialogView.self))
        XCTAssertEqual(dialog.message, "Your session has ended. Sign in to keep saving; your changes are still here.")
        XCTAssertEqual(dialog.form.username, "alice")
        // Not now, then again from the status.
        dialog.finish(.later)
        await settle()
        XCTAssertEqual(table.status, "Signed out")
        table.chrome.pressStatus()
        try await table.until("asked again") { window.shareFront(ReauthDialogView.self) != nil }
        dialog = try XCTUnwrap(window.shareFront(ReauthDialogView.self))
        dialog.form.finish = dialog.finish
        dialog.form.password = "wrong"
        await dialog.form.submit()
        XCTAssertEqual(dialog.form.error, "Wrong username or password.")
        // Somebody else's password: signed out again at once.
        table.api.passwords["bobs"] = "u2"
        dialog.form.password = "bobs"
        await dialog.form.submit()
        XCTAssertEqual(dialog.form.error, "That is a different account from the one this board belongs to.")
        XCTAssertNil(server.user)
        dialog.form.password = "pw"
        await dialog.form.submit()
        XCTAssertEqual(dialog.form.error, "")
        try await table.saved()
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertFalse(mine.disposed)
        XCTAssertFalse(window.hasModal)
    }

    func testAnotherAccountIsSignedInNow() async throws {
        try await openPrivate(rect("a"))
        server.user = "u2"
        table.add(rect("b", 20))
        try await table.until("asked") { window.shareFront(ReauthDialogView.self) != nil }
        let dialog = try XCTUnwrap(window.shareFront(ReauthDialogView.self))
        XCTAssertEqual(dialog.message, "This Mac is now signed in as bob. Sign in as alice to keep saving this board; nothing of it goes to bob.")
        let view = window.viewID
        dialog.finish(.discard)
        let question = try await window.shareAnswer(false)
        XCTAssertEqual(question.title, "Discard the unsaved changes?")
        await settle()
        XCTAssertEqual(window.viewID, view)
        XCTAssertEqual(room, ["a"])
    }

    func testSignedInAgainInAnotherWindow() async throws {
        try await openPrivate(rect("a"))
        server.fail("PUT boards/b1", .status(401, "unauthenticated"))
        table.add(rect("b", 20))
        try await table.saved()
        XCTAssertFalse(window.hasModal)
        XCTAssertEqual(room, ["a", "b"])
    }

    // MARK: becoming shared

    func testSharedElsewhereSwitchesInPlace() async throws {
        let mine = try await openPrivate(rect("a"), rect("c", 40))
        table.add(rect("b", 20))
        try await table.saved()
        let board = server.boards["b1"]!
        board.shared = true
        // Somebody edits it live before anything is saved here.
        server.remoteOps("b1", [.del(id: "c")])
        table.add(rect("mine", 60))
        try await table.until("live") { mine.live?.engine?.live == true }
        try await table.saved()
        XCTAssertEqual(Set(table.ids), ["a", "b", "mine"])
        XCTAssertEqual(Set(room), ["a", "b", "mine"])
        XCTAssertEqual(table.store.access, .live)
        XCTAssertEqual(window.shareToasts, ["This board was shared elsewhere, so it saves live for everyone on it now."])
        XCTAssertNotNil(mine.live?.room)
        // The camera is this person's own now.
        table.store.setCamera(Camera(x: 1, y: 2, z: 1))
        try await table.until("the view is kept") { table.api.views.last?.camera["x"] == 1 }
    }

    func testTheShareDialogSavesFirstAndTheBoardGoesLive() async throws {
        let mine = try await openPrivate(rect("a"))
        table.add(rect("b", 20))
        var opened = 0
        mine.openDialog = { [server] mine in
            opened += 1
            XCTAssertEqual(server.boards["b1"]?.stored.count, 2, "saved before the dialog")
            server.boards["b1"]?.shared = true
            mine.sharingChanged()
        }
        table.chrome.share?()
        try await table.until("live") { mine.live?.engine?.live == true }
        XCTAssertEqual(opened, 1)
        XCTAssertEqual(window.shareToasts, [])
        XCTAssertEqual(table.ids, ["a", "b"])
    }

    func testABoardThatCannotBeSavedIsNotShared() async throws {
        let mine = try await openPrivate(rect("a"))
        mine.openDialog = { _ in XCTFail("opened") }
        server.fail("PUT boards/b1", .status(413, "too_large"), .status(413, "too_large"))
        table.add(rect("b", 20))
        await mine.share()
        let said = try XCTUnwrap(window.shareToasts.last)
        XCTAssertTrue(said.hasPrefix("The board has to be saved before it can be shared. "), said)
    }

    // MARK: a shared board

    func testLiveEditsAndRenamesOfOthers() async throws {
        let mine = try await openShared(rect("a"))
        XCTAssertEqual(table.store.access, .live)
        XCTAssertEqual(table.status, "Saved")
        table.add(rect("b", 20))
        try await table.saved()
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertEqual(calls("PUT boards/b1"), 0)
        server.remoteOps("b1", [.put(el: rect("c", 40).json.objectValue!, after: .top)])
        await settle()
        XCTAssertEqual(table.ids, ["a", "b", "c"])
        server.rename("b1", "Their name")
        await settle()
        XCTAssertEqual(table.chrome.name, "Their name")
        XCTAssertEqual(mine.live?.room?.you?.name, "alice")
    }

    func testAnEditorCannotRename() async throws {
        try await openShared(rect("a"), role: .editor)
        XCTAssertNil(table.chrome.rename)
        XCTAssertNotNil(table.chrome.share)
    }

    func testAViewerOnlyLooks() async throws {
        try await openShared(rect("a"), role: .viewer)
        XCTAssertEqual(table.store.access, .view)
        XCTAssertEqual(table.status, "View only")
        XCTAssertEqual(window.shareToasts, [LiveStatus.viewOnlyMessage])
        table.add(rect("b", 20))
        XCTAssertEqual(table.ids, ["a"])
        XCTAssertEqual(window.shareToasts.count, 1, "said once")
    }

    func testARoleChangeBothWays() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        let first = mine.live?.room
        server.boards["b1"]!.members["u1"] = .viewer
        server.drop("b1", "u1", .role)
        try await table.until("view only") { table.store.access == .view && mine.live?.engine?.live == true }
        XCTAssertEqual(table.status, "View only")
        XCTAssertEqual(window.shareToasts, [LiveStatus.roleChangeText(.view)])
        XCTAssertFalse(mine.live?.room === first)
        server.boards["b1"]!.members["u1"] = .editor
        server.drop("b1", "u1", .role)
        try await table.until("editing") { table.store.access == .live && mine.live?.mayEdit == true }
        XCTAssertEqual(window.shareToasts.last, LiveStatus.roleChangeText(.edit))
        table.add(rect("b", 20))
        try await table.saved()
        XCTAssertEqual(room, ["a", "b"])
    }

    func testUnsavedWorkOfSomeoneMadeAViewerIsOfferedAsAFile() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        server.fail("POST boards/b1/live/ops", .network, .network, .network)
        table.add(rect("mine", 20))
        await settle()
        server.boards["b1"]!.members["u1"] = .viewer
        server.drop("b1", "u1", .role)
        try await table.until("a question") { window.hasModal }
        XCTAssertNil(mine.live?.engine)
        XCTAssertEqual(table.ids, ["a", "mine"], "still on screen")
        XCTAssertEqual(table.store.access, .view)
        XCTAssertEqual(table.status, "Not saved")
        XCTAssertEqual(window.shareToasts, [], "the question says it")
        // The save panel was cancelled: asked again.
        table.savesFile = false
        try press("Save to a file")
        try await table.until("asked again") { window.hasModal }
        XCTAssertEqual(table.ids, ["a", "mine"])
        table.savesFile = true
        try press("Save to a file")
        try await table.until("the room's board") { mine.live?.engine?.live == true && table.ids == ["a"] }
        XCTAssertEqual(table.filesSaved, 1)
        XCTAssertEqual(table.status, "View only")
    }

    func testAccessIsTakenAway() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        server.boards["b1"]!.members["u1"] = nil
        server.drop("b1", "u1", .gone)
        try await table.until("told") { window.hasModal }
        XCTAssertEqual(table.store.access, .view)
        XCTAssertEqual(table.status, "No access")
        XCTAssertEqual(table.ids, ["a"], "the board stays until it is left")
        let dialog = try XCTUnwrap(window.shareFront(Kit.ChoiceDialog<Bool>.self))
        XCTAssertEqual(dialog.title, "This board is not available any more")
        XCTAssertTrue(dialog.message.hasSuffix("You can save a copy to a file before you go."), dialog.message)
        let view = window.viewID
        table.savesFile = false
        try press("Save to a file")
        try await table.until("asked again") { window.hasModal }
        XCTAssertEqual(window.viewID, view)
        try press("All boards")
        try await table.until("left") { window.viewID != view }
        XCTAssertEqual(window.route, .home)
        XCTAssertTrue(mine.disposed)
        XCTAssertEqual(server.open("b1").count, 0)
    }

    /// Quitting takes the dialogs of a window away and asks it (AppDelegate). That answers none of them.
    private func quit() -> Task<WindowModel?, Never> {
        Task { [window] in
            await AppModel.whoStays([window]) { window in
                window.closeModals()
                return await window.mayLeave(.home)
            }
        }
    }

    func testQuittingFromABoardThatIsGoneAsks() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        server.fail("POST boards/b1/live/ops", .network, .network, .network)
        table.add(rect("mine", 20))
        await settle()
        server.boards["b1"]!.members["u1"] = nil
        server.drop("b1", "u1", .gone)
        try await table.until("told") { window.hasModal }
        let told = try XCTUnwrap(window.shareFront(Kit.ChoiceDialog<Bool>.self))
        XCTAssertTrue(told.message.hasSuffix("save a copy to a file to keep them."), told.message)
        let view = window.viewID
        func still(_ line: UInt = #line) {
            XCTAssertEqual(window.viewID, view, line: line)
            XCTAssertFalse(mine.disposed, line: line)
            XCTAssertEqual(table.ids, ["a", "mine"], line: line)
        }
        let quitting = quit()
        let question = try await window.shareAnswer(false)
        XCTAssertEqual(question.title, "Some changes are not saved")
        let stays = await quitting.value
        XCTAssertTrue(stays === window)
        await settle()
        still()
        XCTAssertFalse(window.hasModal)
        // Its status offers the file again. Escape only puts the dialog away.
        table.chrome.onStatus?()
        try await table.until("offered again") { window.hasModal }
        window.modals.last?.cancel()
        await settle()
        still()
        // Agreed to; but another window may stop the app from quitting.
        let agreed = quit()
        try await window.shareAnswer(true)
        let nobody = await agreed.value
        XCTAssertNil(nobody)
        still()
        table.chrome.onStatus?()
        try await table.until("offered once more") { window.hasModal }
        try press("Save to a file")
        try await table.until("left") { window.viewID != view }
        XCTAssertEqual(table.filesSaved, 1)
        XCTAssertTrue(mine.disposed)
    }

    func testQuittingWhileLostEditsAreOffered() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        server.fail("POST boards/b1/live/ops", .network, .network, .network)
        table.add(rect("mine", 20))
        await settle()
        server.boards["b1"]!.members["u1"] = .viewer
        server.drop("b1", "u1", .role)
        try await table.until("a question") { window.hasModal }
        // The save panel is cancelled.
        table.savesFile = false
        let quitting = quit()
        try await table.until("both questions") { window.modals.count == 2 }
        XCTAssertEqual(table.ids, ["a", "mine"])
        table.savesFile = true
        try press("Save to a file")
        try await window.shareAnswer(false)
        let stays = await quitting.value
        XCTAssertTrue(stays === window)
        try await table.until("the room's board") { mine.live?.engine?.live == true && table.ids == ["a"] }
        XCTAssertEqual(table.filesSaved, 1)
    }

    /// The window shows something else (the server was changed, say), and the loss was agreed to: no save panel then.
    func testLostEditsAreNotOfferedOnceTheBoardIsLeft() async throws {
        let mine = try await openShared(rect("a"), role: .editor)
        server.fail("POST boards/b1/live/ops", .network, .network, .network)
        table.add(rect("mine", 20))
        await settle()
        server.boards["b1"]!.members["u1"] = .viewer
        server.drop("b1", "u1", .role)
        try await table.until("a question") { window.hasModal }
        window.onEnd = { mine.dispose() }
        window.reload(.home)
        await settle()
        XCTAssertFalse(window.hasModal)
        XCTAssertEqual(table.filesSaved, 0)
    }

    func testFilesOfOthersAreFetchedAndOnesOwnSent() async throws {
        let mine = try await openShared(rect("a"))
        let png = Data([0x89, 0x50, 0x4E, 0x47, 1, 2, 3])
        // Named by an element before the server has it: fetched when the room says so.
        let image = WBElement(ElementData(id: "i", x: 0, y: 0, w: 10, h: 10, style: Build.style, content: .image(assetId: "f1", page: nil)))
        server.remoteOps("b1", [.put(el: image.json.objectValue!, after: .top)])
        await settle()
        XCTAssertFalse(table.store.assets.has("f1"))
        server.boards["b1"]!.assets["f1"] = Asset(id: "f1", data: png, mime: "image/png", name: "f1.png")
        server.broadcast("b1", .asset(id: "f1"))
        try await table.until("fetched") { table.store.assets.has("f1") }
        XCTAssertEqual(table.store.assets.get("f1")?.mime, "image/png")
        table.store.assets.put(Asset(id: "f2", data: png, mime: "image/png", name: "two.png"))
        table.add(image.with { $0.id = "j"; $0.content = .image(assetId: "f2", page: nil) })
        try await table.saved()
        XCTAssertEqual(server.boards["b1"]!.assets["f2"]?.name, "two.png")
        _ = mine
    }

    // MARK: network, sleep

    func testWakingUpReconnectsAtOnce() async throws {
        let mine = try await openShared(rect("a"))
        let before = server.streams.count
        table.watch.back()
        await table.clock.advance(ConnectionWatch.settleMs)
        try await table.until("a fresh stream") { server.streams.count == before + 1 && mine.live?.engine?.live == true }
        XCTAssertEqual(server.open("b1").count, 1)
        // While it waits for the next try.
        let asked = calls("GET boards/b1/live")
        server.fail("GET boards/b1/live", .network, .network, .network)
        server.open("b1").first?.error()
        try await table.until("three tries") { calls("GET boards/b1/live") == asked + 3 }
        XCTAssertFalse(mine.live?.engine?.live == true)
        table.watch.back()
        await table.clock.advance(ConnectionWatch.settleMs)
        XCTAssertTrue(mine.live?.engine?.live == true, "at once, not after the backoff")
    }

    func testAPrivateBoardIsSavedAtOnceWhenTheNetworkIsBack() async throws {
        try await openPrivate(rect("a"))
        server.fail("PUT boards/b1", .network, .network, .network)
        table.add(rect("b", 20))
        try await table.until("retrying") { table.status == "Not saved, retrying" }
        for _ in 0..<2 {
            let asked = calls("PUT boards/b1")
            table.watch.tell(.back)
            try await shareUntil("tried again without a timer") { calls("PUT boards/b1") > asked }
            await settle()
        }
        table.watch.tell(.back)
        try await shareUntil("saved") { room == ["a", "b"] }
    }

    func testTheAppGoingOutOfSightSaves() async throws {
        try await openPrivate(rect("a"))
        table.add(rect("b", 20))
        table.watch.tell(.away)
        try await shareUntil("saved without waiting") { room == ["a", "b"] }
    }

    // MARK: leaving

    func testLeavingSavesFirst() async throws {
        try await openPrivate(rect("a"))
        table.add(rect("b", 20))
        table.store.setEditing("b")
        let agreed = await window.mayLeave(.home)
        XCTAssertTrue(agreed)
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertNil(table.store.editingId)
        // Another window may stop the app from quitting: this one goes on.
        table.add(rect("c", 40))
        try await table.saved()
        XCTAssertEqual(room, ["a", "b", "c"])
    }

    private var formula: String? { Serialize.sanitizeElements(server.roomElements("b1")).first { $0.id == "g" }?.graph?.curves.map(GraphModel.curveToLine).joined() }

    func testLeavingTakesWhatIsTypedIntoTheGraphPanel() async throws {
        for shared in [false, true] {
            let g = EditorsGraphBench.graph("g", ["y = x"])
            if shared { try await openShared(g) } else { try await openPrivate(g) }
            let (graph, field) = table.typing()
            let agreed = await window.mayLeave(.home)
            XCTAssertTrue(agreed)
            XCTAssertFalse(field.typed)
            XCTAssertEqual(formula, "y = x^2", "shared: \(shared)")
            // One that cannot be saved is asked about, as anything else.
            for _ in 0..<3 { server.fail(shared ? "POST boards/b1/live/ops" : "PUT boards/b1", .status(413, "too_large")) }
            field.line = "y = x^3"
            field.typed = true
            let staying = Task { await window.mayLeave(.home) }
            let question = try await window.shareAnswer(false)
            XCTAssertEqual(question.title, "Some changes are not saved")
            let stayed = await staying.value
            XCTAssertFalse(stayed)
            graph.dispose()
            table.close()
            table = ShareTable()
        }
    }

    /// A slider that plays changes the board while it is being saved: it stops, or the board would never count as saved.
    func testSharingAndLeavingWhileASliderPlays() async throws {
        let mine = try await openPrivate(EditorsGraphBench.graph("g", ["y = a*x"]))
        let graph = GraphEditorModel(app: table.app)
        table.store.setSelection(["g"])
        graph.render()
        let display = Task { while !Task.isCancelled { graph.tick(CACurrentMediaTime()); try? await Task.sleep(for: .milliseconds(1)) } }
        defer {
            display.cancel()
            graph.dispose()
        }
        var opened = false
        mine.openDialog = { _ in opened = true }
        for way in ["share", "leave"] {
            graph.togglePlay("a")
            let before = table.store.elements
            try await shareUntil("it plays") { table.store.elements !== before }
            if way == "share" { await mine.share() } else {
                let leaving = Task { await window.mayLeave(.home) }
                try await shareUntil("saved or asked") { graph.playing.isEmpty || window.hasModal }
                XCTAssertFalse(window.hasModal)
                window.closeModals()
                let left = await leaving.value
                XCTAssertTrue(left)
            }
            XCTAssertEqual(graph.playing, [], way)
        }
        XCTAssertTrue(opened, "\(window.shareToasts)")
        XCTAssertFalse(mine.saver.unsaved)
    }

    /// The board moved on elsewhere and only the view changed here, but for a formula that is not entered yet.
    func testANewerBoardWaitsForWhatIsTypedIntoTheGraphPanel() async throws {
        try await openPrivate(EditorsGraphBench.graph("g", ["y = x"]))
        let (graph, field) = table.typing()
        defer { graph.dispose() }
        server.boards["b1"]!.version = 7
        let view = window.viewID
        table.store.setCamera(Camera(x: 5, y: 6, z: 2))
        try await table.until("a question") { window.hasModal || window.viewID != view }
        XCTAssertEqual(window.viewID, view)
        XCTAssertFalse(field.typed)
        try press("Keep mine as a copy")
        try await table.until("the copy") { window.viewID != view }
        XCTAssertEqual(Serialize.sanitizeElements(server.boards["new1"]!.stored).first?.graph?.curves.map(GraphModel.curveToLine), ["y = x^2"])
    }

    /// A dialog takes what is being typed, so that a copy of the board has it.
    func testADialogTakesWhatIsTypedIntoTheGraphPanel() async throws {
        try await openPrivate(EditorsGraphBench.graph("g", ["y = x"]))
        let (graph, field) = table.typing()
        defer { graph.dispose() }
        let asking = Task { await window.confirm(title: "t", message: "m", confirmLabel: "OK") }
        try await table.until("the dialog") { window.hasModal }
        XCTAssertFalse(field.typed)
        XCTAssertEqual(table.store.getElement("g")?.graph?.curves.map(GraphModel.curveToLine), ["y = x^2"])
        window.modals.last?.cancel()
        _ = await asking.value
    }

    func testLeavingALiveBoardSavesTheBoardAndTheView() async throws {
        try await openShared(rect("a"))
        table.add(rect("b", 20))
        table.store.setCamera(Camera(x: 9, y: 9, z: 1))
        let agreed = await window.mayLeave(.home)
        XCTAssertTrue(agreed)
        XCTAssertEqual(room, ["a", "b"])
        XCTAssertEqual(table.api.views.last?.camera["x"], 9)
    }

    func testLeavingWithWhatCannotBeSavedAsks() async throws {
        try await openPrivate(rect("a"))
        for _ in 0..<2 { server.fail("PUT boards/b1", .status(413, "too_large")) }
        table.add(rect("b", 20))
        let staying = Task { await window.mayLeave(.home) }
        let question = try await window.shareAnswer(false)
        XCTAssertEqual(question.title, "Some changes are not saved")
        XCTAssertTrue(question.message.hasSuffix(" If you continue they are lost."), question.message)
        XCTAssertEqual(question.confirmLabel, "Lose changes")
        let stayed = await staying.value
        XCTAssertFalse(stayed)
        let leaving = Task { await window.mayLeave(.home) }
        try await window.shareAnswer(true)
        let left = await leaving.value
        XCTAssertTrue(left)
    }

    func testLeavingOfflineAsksAtOnce() async throws {
        table.api.base = URL(string: "https://example.org/")!
        try await openShared(rect("a"))
        server.fail("POST boards/b1/live/ops", .network)
        table.watch.changed(.init(online: false))
        table.add(rect("b", 20))
        let leaving = Task { await window.mayLeave(.home) }
        // No clock runs here: nothing was waited for.
        try await window.shareAnswer(true)
        let left = await leaving.value
        XCTAssertTrue(left)
    }

    func testARunningSolveIsAskedAbout() async throws {
        try await openPrivate(rect("a"))
        table.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working))
        let leaving = Task { await window.mayLeave(.home) }
        let question = try await window.shareAnswer(false)
        XCTAssertEqual(question.title, "Stop solving?")
        let left = await leaving.value
        XCTAssertFalse(left)
    }

    func testSigningOut() async throws {
        let mine = try await openPrivate(rect("a"))
        XCTAssertEqual(mine.accountMenu.compactMap { if case .item(let item) = $0 { item.label } else { nil } }, ["Account…", "Sign out"])
        table.add(rect("b", 20))
        ThumbnailCache.shared.keep(.init(image: nil, stamp: 1), "u1", "b1")
        // (The system may empty any cache when the Mac is short of memory.)
        let untouched = ThumbnailCache()
        untouched.keep(.init(image: nil, stamp: 1), "u1", "b1")
        table.api.refusals["logout"] = .network
        await mine.signOut()
        XCTAssertEqual(window.shareToasts.last, "Could not sign out. Cannot reach the server.")
        XCTAssertFalse(mine.disposed)
        XCTAssertFalse(window.hasModal)
        XCTAssertEqual(ThumbnailCache.shared.picture("u1", "b1") == nil, untouched.picture("u1", "b1") == nil, "still signed in: kept")
        ThumbnailCache.shared.keep(.init(image: nil, stamp: 1), "u1", "b1")
        table.add(rect("c", 40))
        try await table.saved()
        table.api.refusals = [:]
        await mine.signOut()
        XCTAssertNil(server.user)
        XCTAssertEqual(room, ["a", "b", "c"])
        XCTAssertEqual(window.route, .board(id: nil))
        XCTAssertNil(Pointers.readPointer())
        XCTAssertNil(ThumbnailCache.shared.picture("u1", "b1"))
    }

    func testTheSettingsOfTheAccount() async throws {
        let mine = try await openPrivate(rect("a"))
        table.api.refusals["PUT settings"] = ApiFailure(500, "internal", "Broken.")
        mine.session.settings.write(AccountSettings(apiKey: "", model: "m"))
        try await table.until("said") { !window.shareToasts.isEmpty }
        XCTAssertTrue(window.shareToasts[0].hasPrefix("Could not save your Solve settings to your account."), window.shareToasts[0])
        // Leaving tries again.
        table.api.refusals = [:]
        let left = await window.mayLeave(.home)
        XCTAssertTrue(left)
        XCTAssertEqual(table.api.settings?.model, "m")
    }

    /// Each card at the top right says where it is, and says so when it goes: "zoom to fit" keeps clear of them.
    func testTheCardsReportThemselves() async throws {
        let mine = try await openShared(rect("a"))
        let app = table.app!
        func cards(_ app: BoardApp, _ session: BoardSession) -> some View {
            BoardChromeView(app: app) { BoardTopCards(app: app, rules: $0, session: session) }
        }
        let shown = try await NSWindow.offscreen(1300, 700, cards(app, mine))
        let own: Set = ["menu", "topleft", "toolbar", "zoom"]
        XCTAssertEqual(Set(app.chrome.shown.keys), own.union(["account", "share"]))
        server.broadcast("b1", .join(peer: LivePeer(peer: "p2", userId: "u2", name: "Bob", color: "#e5484d", canEdit: true)))
        await settle()
        try await shown.settleLayout()
        XCTAssertEqual(Set(app.chrome.shown.keys), own.union(["account", "people", "share"]))
        for (id, piece) in app.chrome.shown {
            XCTAssertEqual(piece.kind, .bar, id)
            XCTAssertGreaterThan(piece.frame.w, 30, id)
        }
        server.broadcast("b1", .leave(peer: "p2"))
        await settle()
        try await shown.settleLayout()
        XCTAssertNil(app.chrome.shown["people"])
        app.store.setMode(.export)
        try await shown.settleLayout()
        XCTAssertEqual(Set(app.chrome.shown.keys), ["zoom", "export"])
        shown.contentView = nil
        shown.close()
    }

    // MARK: helper

    private func press(_ label: String, file: StaticString = #filePath, line: UInt = #line) throws {
        let dialog = try XCTUnwrap(window.modals.last, file: file, line: line)
        XCTAssertTrue(SharePress.press(label, in: dialog.view), "no button \(label)", file: file, line: line)
    }
}

extension ShareTable {
    /// The graph "g" is selected, and `y = x^2` is typed into its panel, but not entered. (Keep the field: the panel does not.)
    func typing() -> (GraphEditorModel, TypedField) {
        let graph = GraphEditorModel(app: app)
        store.setSelection(["g"])
        graph.render()
        return (graph, TypedField(graph, "y = x^2", typed: true))
    }
}
