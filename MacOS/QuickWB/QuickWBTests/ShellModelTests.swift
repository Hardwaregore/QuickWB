import AppKit
import Observation
import SwiftUI
import XCTest
@testable import QuickWB

/// The objects of App/ without windows on screen: moving between views, dialogs, what the chrome reads, commands.
@MainActor final class ShellModelTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private func rect(_ id: String, _ x: Double, group: String? = nil, locked: Bool = false) -> WBElement {
        Elements.createShape(.rect, Rect(x: x, y: 0, w: 100, h: 100), Elements.defaultPrefs()).with {
            $0.id = id
            $0.locked = locked
            $0.group = group
        }
    }

    // MARK: window

    func testGoingBetweenViews() async {
        let window = WindowModel(route: .home)
        let first = window.viewID
        await window.go(.home)
        XCTAssertEqual(window.viewID, first, "the view on screen stays")

        await window.go(.board(id: "a"))
        XCTAssertEqual(window.route, .board(id: "a"))
        XCTAssertNotEqual(window.viewID, first)

        // The screen says no.
        var asked: [Route] = []
        window.leaveHandler = { asked.append($0); return false }
        let board = window.viewID
        await window.go(.home)
        XCTAssertEqual(asked, [.home])
        XCTAssertEqual(window.viewID, board)
        XCTAssertNotNil(window.leaveHandler)

        window.leaveHandler = { _ in true }
        await window.go(.account)
        XCTAssertNil(window.leaveHandler, "the next screen sets its own")
        // A section of the page that is open is no new view.
        let account = window.viewID
        await window.go(.account(section: "ai"))
        XCTAssertEqual(window.viewID, account)
        XCTAssertEqual(window.route, .account(section: "ai"))

        await window.back()
        XCTAssertEqual(window.route, .board(id: "a"))
        await window.back()
        await window.back()
        XCTAssertEqual(window.route, .home)
    }

    func testReloadDoesNotAsk() {
        let window = WindowModel(route: .board(id: "a"))
        window.leaveHandler = { _ in XCTFail("asked"); return false }
        let before = window.viewID
        window.reload()
        XCTAssertNotEqual(window.viewID, before)
        XCTAssertEqual(window.route, .board(id: "a"))
        window.reload(.home)
        XCTAssertEqual(window.route, .home)
    }

    /// A link that started the app takes over the window of the launch: what was drawn in it by then is saved first.
    func testALinkAsksTheWindowOfTheLaunch() async {
        let app = AppModel.shared, window = WindowModel(route: .board(id: "a"))
        XCTAssertEqual(app.windows.count, 0)
        app.didOpen(window)
        app.startWindow = window
        defer { app.didClose(window) }
        var asked: [Route] = []
        window.leaveHandler = { asked.append($0); return true }
        app.showRoute(.board(id: "linked"))
        await untilTrue { window.route == .board(id: "linked") }
        XCTAssertEqual(asked, [.board(id: "linked")])
        XCTAssertNil(app.startWindow)
    }

    /// A window that opens, or has its board only now, while another one has its question open: it is asked as well.
    func testQuitAsksWhatOpensMeanwhile() async {
        let first = WindowModel(route: .board(id: "a")), late = WindowModel(route: .board(id: "b"))
        var windows = [first], asked: [String] = []
        first.leaveHandler = { _ in
            asked.append("first")
            windows.append(late)
            return true
        }
        late.leaveHandler = { _ in
            asked.append("late")
            return false
        }
        let stays = await AppModel.whoStays(windows) { await $0.mayLeave(.home) }
        XCTAssertTrue(stays === late)
        XCTAssertEqual(asked, ["first", "late"])
    }

    /// A Solve begun in a window that had agreed, while another one has its question open: its answer is not lost without a word.
    func testQuitAsksAboutASolveBegunMeanwhile() async {
        for stop in [false, true] {
            let first = WindowModel(route: .board(id: "a")), other = WindowModel(route: .board(id: "b")), app = board(first)
            first.board = app
            app.actions.cancelSolveSession = { app.store.setSolve(nil) }
            var asked = "", ended = false
            first.leaveHandler = { _ in
                asked += "a"
                return asked.count < 6 ? await app.stopWork() : false
            }
            other.leaveHandler = { _ in
                asked += "b"
                app.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 10, h: 10), phase: .working))
                return true
            }
            let quit = Task {
                defer { ended = true }
                return await AppModel.whoStays([first, other]) { await $0.mayLeave(.home) }
            }
            await untilTrue { first.hasModal || ended }
            let question = first.modals.last.flatMap { Mirror(reflecting: $0.view).descendant("storage", "view") as? Kit.ConfirmDialog }
            XCTAssertEqual(question?.title, "Stop solving?")
            question?.finish(stop)
            let stays = await quit.value
            XCTAssertEqual(asked, "aba")
            XCTAssertTrue(stays === (stop ? nil : first))
            XCTAssertEqual(app.store.solve == nil, stop)
        }
    }

    /// "Quit and Reopen" while a quit has its question open: a second terminate() would end the app over it.
    func testReopeningWaitsForTheQuitThatAsks() async throws {
        let app = AppModel.shared, window = WindowModel(route: .board(id: "a")), delegate = AppDelegate()
        XCTAssertEqual(app.windows.count, 0)
        app.didOpen(window)
        defer {
            window.dispose()
            app.didClose(window)
            ServerChoice.stayOpen()
        }
        window.leaveHandler = { [weak window] _ in await window?.confirm(title: "Some changes are not saved", message: "", confirmLabel: "Lose changes") ?? true }
        try await Quits.during {
            XCTAssertEqual(delegate.applicationShouldTerminate(NSApplication.shared), .terminateLater)
            await untilTrue { window.hasModal }
            XCTAssertTrue(app.askedToQuit === window)
            ServerChoice.restart()
            ServerChoice.restart()
            XCTAssertEqual(Quits.asked, 0)
            XCTAssertEqual(window.modals.count, 1, "still open")
            XCTAssertTrue(ServerChoice.reopens, "once it was answered")
            // Cancel: the app stays, and the next quit is an ordinary one.
            window.modals.last?.cancel()
            await untilTrue { !app.quitting }
            XCTAssertFalse(app.quitting)
            XCTAssertFalse(ServerChoice.reopens)
            // Without a quit that waits it is one itself.
            ServerChoice.restart()
            XCTAssertEqual(Quits.asked, 1)
            XCTAssertFalse(ServerChoice.reopens)
        }
    }

    func testShareLinkBecomesItsBoard() {
        let window = WindowModel(route: .share(token: "Zm9vYmFyYmF6cXV4cXV1"))
        let before = window.viewID
        window.remember()
        XCTAssertNil(LocalStorage.string(Route.viewKey))
        window.showRoute(.board(id: "b"))
        XCTAssertEqual(window.viewID, before)
        XCTAssertEqual(Route.recall().route, .board(id: "b"))
    }

    func testToasts() {
        let window = WindowModel(route: .home)
        for i in 1...4 { window.toast("\(i)") }
        XCTAssertEqual(window.toasts.map(\.message), ["2", "3", "4"])
        window.dismissToast(window.toasts[1].id)
        XCTAssertEqual(window.toasts.map(\.message), ["2", "4"])
    }

    func testDialogsAlwaysAnswer() async {
        let window = WindowModel(route: .home)
        let cancelled = Task { await window.confirm(title: "t", message: "m", confirmLabel: "OK") }
        await untilTrue { window.hasModal }
        window.modals[0].cancel()
        let no = await cancelled.value
        XCTAssertFalse(no)
        XCTAssertFalse(window.hasModal)

        // Leaving the view answers every question that is open.
        let chosen = Task { await window.choice(title: "t", message: "m", choices: [Choice(1, "One"), Choice(2, "Two", .primary)]) }
        await untilTrue { window.hasModal }
        window.reload()
        let nothing = await chosen.value
        XCTAssertNil(nothing)

        var finish: ((Int) -> Void)?
        let given = Task {
            await window.ask("number", dismiss: 0) { done in
                let _ = finish = done
                EmptyView()
            }
        }
        await untilTrue { window.hasModal }
        _ = window.modals[0].view
        finish?(7)
        let seven = await given.value
        XCTAssertEqual(seven, 7)
        XCTAssertFalse(window.hasModal)
    }

    func testNestedDialogsCloseTogether() {
        let window = WindowModel(route: .home)
        var closed: [String] = []
        let lower = window.present("lower", onClosed: { closed.append("lower") }) { _ in EmptyView() }
        let upper = window.present("upper", dismissible: false, onClosed: { closed.append("upper") }) { _ in EmptyView() }
        upper.cancel()
        XCTAssertTrue(upper.isOpen, "work the user has to wait for")
        lower.close()
        lower.close()
        XCTAssertEqual(closed, ["upper", "lower"])
        XCTAssertFalse(window.hasModal)
    }

    func testHandoffIsReadOnceByTheSameAccount() {
        let window = WindowModel(route: .home)
        let note = Handoff(username: "alice", view: Handoff.View(boardId: "b", camera: Camera(x: 1, y: 2, z: 3)), notice: "hello", look: nil)
        window.leaveHandoff(note)
        XCTAssertEqual(window.takeHandoff("alice"), note)
        XCTAssertNil(window.takeHandoff("alice"))
        window.leaveHandoff(note)
        XCTAssertNil(window.takeHandoff("bob"))
        XCTAssertNil(window.takeHandoff("alice"))
        window.leaveHandoff(Handoff(username: "alice", view: Handoff.View(boardId: "b", camera: Camera(x: .nan, y: 2, z: 3)), notice: String(repeating: "x", count: 500), look: nil))
        let read = window.takeHandoff("alice")
        XCTAssertNil(read?.view)
        XCTAssertEqual(read?.notice?.count, 200)
    }

    func testFilesWaitForAScreen() {
        let window = WindowModel(route: .home)
        let file = URL(filePath: "/tmp/a.qwb")
        window.pendingFiles = [file]
        var got: [URL] = []
        window.openFiles = { got += $0 }
        XCTAssertEqual(got, [file])
        XCTAssertEqual(window.pendingFiles, [])
    }

    private func untilTrue(_ test: () -> Bool) async {
        for _ in 0..<500 where !test() { try? await Task.sleep(for: .milliseconds(2)) }
        XCTAssertTrue(test())
    }

    // MARK: chrome

    func testFreeArea() {
        func area(_ pieces: [(ChromeLayout.Kind, Rect)], _ w: Double = 1200, _ h: Double = 800) -> Rect {
            ChromeLayout.chromeFreeArea(w, h, pieces.map { ChromeLayout.Piece(kind: $0.0, frame: $0.1) })
        }
        let top = Rect(x: 300, y: 8, w: 600, h: 44), bottom = Rect(x: 12, y: 748, w: 200, h: 40), panel = Rect(x: 12, y: 70, w: 208, h: 500)
        XCTAssertEqual(area([]), Rect(x: 0, y: 0, w: 1200, h: 800))
        XCTAssertEqual(area([(.bar, top), (.bar, bottom)]), Rect(x: 0, y: 60, w: 1200, h: 680))
        XCTAssertEqual(area([(.bar, top), (.bar, bottom), (.panel, panel)]), Rect(x: 228, y: 60, w: 972, h: 680))
        // A panel at the bottom, one at the right, hidden and ignored ones.
        XCTAssertEqual(area([(.panel, Rect(x: 0, y: 500, w: 1200, h: 300))]), Rect(x: 0, y: 0, w: 1200, h: 492))
        XCTAssertEqual(area([(.panel, Rect(x: 900, y: 70, w: 208, h: 400))]), Rect(x: 0, y: 0, w: 1200, h: 800))
        XCTAssertEqual(area([(.bar, Rect(x: 0, y: 0, w: 0, h: 0)), (.ignored, top)]), Rect(x: 0, y: 0, w: 1200, h: 800))
        // Something in the middle of the height takes nothing away.
        XCTAssertEqual(area([(.bar, Rect(x: 0, y: 350, w: 100, h: 60))]), Rect(x: 0, y: 0, w: 1200, h: 800))
        // Rather everything than a sliver.
XCTAssertEqual(area([(.bar, Rect(x: 0, y: 0, w: 300, h: 95)), (.bar, Rect(x: 0, y: 205, w: 300, h: 95))], 300, 300), Rect(x: 0, y: 0, w: 300, h: 300))
    }

    // MARK: store state

    func testStateFollowsTheStore() {
        let store = Store()
        let state = StoreState(store)
        XCTAssertTrue(state.showsEmptyHint)
        XCTAssertEqual(state.zoomText, "100%")
        store.addElements([rect("a", 0), rect("b", 200, group: "g"), rect("c", 400, group: "g", locked: true)])
        XCTAssertEqual(state.elementCount, 3)
        XCTAssertTrue(state.canUndo, "not committed yet, still undoable")
        store.commit()
        XCTAssertFalse(state.canRedo)
        store.setSelection(["a"])
        XCTAssertEqual(state.selection.onlyId, "a")
        XCTAssertEqual(state.selection.types, [.rect])
        store.setSelection(["a", "b"])
        XCTAssertEqual(state.selection.count, store.selection.count)
        XCTAssertEqual(state.selection.grouped, state.selection.count - 1)
        XCTAssertTrue(state.selection.canUngroup)
        XCTAssertTrue(state.anyLocked)
        store.setCamera(Camera(x: 0, y: 0, z: 2))
        XCTAssertEqual(state.zoomText, "200%")
        store.setTool(.pen)
        XCTAssertEqual(state.tool, .pen)
        XCTAssertTrue(state.selection.isEmpty)
        store.setTheme(.dark)
        XCTAssertEqual(state.theme, .dark)
        store.undo()
        XCTAssertTrue(state.isEmpty)
        XCTAssertTrue(state.canRedo)
        store.setAccess(.view)
        XCTAssertTrue(state.readOnly)
        state.stop()
        store.setTheme(.light)
        XCTAssertEqual(state.theme, .dark)
    }

    /// A drag moves elements sixty times a second: nothing the panels read may count as changed.
    func testADragRedrawsNothing() {
        let store = Store()
        store.addElements([rect("a", 0)])
        store.commit()
        store.setSelection(["a"])
        let state = StoreState(store)
        // The first step of the drag makes the board undoable; the ones after it change nothing.
        store.updateElements([rect("a", 1)])
        nonisolated(unsafe) var redraws = 0
        withObservationTracking {
            _ = (state.selection, state.style, state.elementCount, state.canUndo, state.canRedo, state.tool, state.zoomText, state.editingId, state.prefs)
        } onChange: { redraws += 1 }
        for x in 2...20 { store.updateElements([rect("a", Double(x))]) }
        store.setCamera(Camera(x: 50, y: 20, z: 1))
        XCTAssertEqual(redraws, 0)
        store.setCamera(Camera(x: 50, y: 20, z: 3))
        XCTAssertEqual(redraws, 1)
    }

    // MARK: commands

    private final class Tools: ToolsApi {
        var drags = false
        func cancelGesture() -> Bool { defer { drags = false }; return drags }
        func isBusy() -> Bool { drags }
        func pointerWorld() -> Point? { nil }
    }

    private func board(_ window: WindowModel) -> BoardApp {
        let app = BoardApp(window: window)
        app.store.setViewport(Viewport(w: 1200, h: 800))
        return app
    }

    func testUndoCancelsADragFirst() {
        let window = WindowModel(route: .board(id: nil)), app = board(window), tools = Tools()
        app.tools = tools
        app.store.addElements([rect("a", 0)])
        app.store.commit()
        tools.drags = true
        app.actions.undo()
        XCTAssertEqual(app.store.elements.count, 1)
        app.actions.undo()
        XCTAssertEqual(app.store.elements.count, 0)
        app.actions.redo()
        XCTAssertEqual(app.store.elements.count, 1)
    }

    func testViewOnlyBoardSaysWhy() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        app.store.addElements([rect("a", 0)])
        app.store.commit()
        app.store.setAccess(.view)
        app.actions.selectAll()
        XCTAssertEqual(app.store.selection, ["a"])
        var worked = false
        app.actions.insertFilesDialog = { worked = true }
        app.actions.cutSelection = { worked = true }
        app.actions.deleteSelection()
        app.actions.insertFiles()
        app.actions.cut()
        app.actions.clearBoard()
        app.actions.setTool(.solve)
        XCTAssertFalse(worked)
        XCTAssertFalse(window.hasModal)
        XCTAssertEqual(app.store.elements.count, 1)
        XCTAssertEqual(window.toasts.map(\.message), ["You can look at this board, but not change it."], "said once, not five times")
        var copied = false
        app.actions.copySelection = { copied = true }
        app.actions.copy()
        XCTAssertTrue(copied)
    }

    func testSolveTool() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        app.store.addElements([rect("a", 0)])
        app.store.commit()
        app.store.setSelection(["a"])
        app.actions.setTool(.solve)
        XCTAssertEqual(app.store.tool, .select)
        XCTAssertEqual(window.toasts.last?.kind, .error)
        app.actions.solveSignedIn = { true }
        app.actions.solveOffReason = { "Solve is turned off for this board." }
        XCTAssertEqual(app.actions.solveUnavailable(), "Solve is turned off for this board.")
        app.actions.solveOffReason = { nil }
        var pending: Rect?
        app.actions.setPendingSelection = { pending = $0 }
        app.actions.solveSelection()
        XCTAssertEqual(app.store.tool, .solve)
        XCTAssertEqual(app.store.solve?.phase, .ready)
        XCTAssertEqual(pending, app.store.solve?.rect)
        XCTAssertEqual(pending.map { $0.w > 100 && $0.w < 115 }, true)
    }

    func testClearBoardAsks() async {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        app.actions.clearBoard()
        XCTAssertFalse(window.hasModal, "nothing to clear")
        app.store.addElements([rect("a", 0)])
        app.store.commit()
        app.actions.clearBoard()
        await untilTrue { window.hasModal }
        XCTAssertEqual(window.modals[0].name, "confirm")
        window.modals[0].cancel()
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(app.store.elements.count, 1)
    }

    func testSharedBoardIsNotReplacedByAFile() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        var opened = false
        app.actions.openBoardDialog = { opened = true }
        app.store.setAccess(.live)
        app.actions.openBoard()
        XCTAssertFalse(opened)
        XCTAssertEqual(window.toasts.last?.message, Actions.sharedOpenNote)
        app.store.setAccess(.edit)
        app.actions.openBoard()
        XCTAssertTrue(opened)
    }

    func testExportPicksThePdf() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        var done: [String] = []
        app.actions.beginExport = { done.append("export") }
        app.actions.exportAnnotatedPdf = { done.append("pdf \($0)") }
        app.actions.startExport()
        app.actions.selectedPdfAsset = { "asset" }
        app.actions.startExport()
        XCTAssertEqual(done, ["export", "pdf asset"])
        app.store.setMode(.export)
        app.actions.startExport()
        XCTAssertEqual(done.count, 2)
    }

    func testInsertGraphFromText() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        let text = Elements.createText(Point(x: 0, y: 0), "y = x^2", Elements.defaultPrefs())
        app.store.addElements([text], select: true)
        app.store.commit()
        app.actions.insertGraph()
        XCTAssertEqual(app.store.elements.items.filter { $0.type == .graph }.count, 1)
        XCTAssertTrue(window.toasts.isEmpty)
        let words = Elements.createText(Point(x: 0, y: 0), "hello there, world", Elements.defaultPrefs())
        app.store.addElements([words], select: true)
        app.actions.insertGraph()
        XCTAssertEqual(app.store.elements.items.filter { $0.type == .graph }.count, 2)
        XCTAssertEqual(window.toasts.last?.message, "That text cannot be graphed, so here is a blank graph.")
    }

    func testThemeGoesToTheWindow() {
        let window = WindowModel(route: .board(id: nil)), app = board(window)
        app.store.setTheme(.dark)
        XCTAssertEqual(window.theme, .dark)
        XCTAssertEqual(Route.recall().theme, .dark)
        app.actions.toggleTheme()
        XCTAssertEqual(window.theme, .light)
        app.dispose()
        app.store.setTheme(.dark)
        XCTAssertEqual(window.theme, .light)
    }
}
