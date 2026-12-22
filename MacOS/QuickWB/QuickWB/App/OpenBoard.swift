import AppKit
import Observation

/// A board on screen with everything that works on it, made in the order of src/main.ts. BoardOpening makes one when a
/// board was loaded and keeps it until the window shows something else; then `dispose()` takes it apart, and nothing
/// of it stays in memory.
@MainActor final class OpenBoard {
    /// Where the board comes from, and so who saves it.
    enum Source {
        /// A board of the account, private or shared.
        case account(AccountSession)
        /// Through a share link, without an account.
        case guest(GuestVisit)
        /// Kept on this Mac.
        case local(Store, LocalPersistence)
    }

    let app: BoardApp
    let canvas: BoardCanvas
    let drop: FileDrop
    let editors: BoardEditors
    let solve: BoardSolve
    /// A board on the server; nil for one of this Mac.
    private(set) var session: BoardSession?
    /// A board of this Mac.
    private(set) var local: LocalBoard?
    private let shortcuts: ShortcutHandler
    private var disposed = false

    init(_ window: WindowModel, _ visit: Visit, _ source: Source) {
        let store: Store, boardId: String?, aiOff: [AiTool]
        var isGuest = false
        switch source {
        case .account(let session): (store, boardId, aiOff) = (session.store, session.board.meta.id, session.board.record.aiOff)
        case .guest(let guest): (store, boardId, aiOff, isGuest) = (guest.store, guest.board.meta.id, guest.board.record.aiOff, true)
        case .local(let given, _): (store, boardId, aiOff) = (given, nil, [])
        }
        let app = BoardApp(window: window, store: store, linkGuest: isGuest)
        self.app = app
        canvas = BoardCanvas(store: store, images: app.images)
        app.canvasView = canvas
        let tools = ToolController(canvas: canvas, app: app)
        app.tools = tools
        drop = BoardIO.attach(app)
        canvas.dropTarget = drop
        // Before the chrome is first drawn, which looks for them.
        editors = BoardEditors(app: app, canvas: canvas.forEditors)
        shortcuts = ShortcutHandler(app: app)
        app.actions.showShortcuts = { [weak window] in if let window { ShortcutsView.show(in: window) } }
        // Figures need an account: a guest has none.
        var latex: ((String) async throws -> Data)?
        if case .account = source { latex = BoardSolve.latex(for: visit) }
        let solve = BoardSolve(app, boardId: { boardId }, aiOff: aiOff, latex: latex)
        self.solve = solve

        let saveToFile: @MainActor () async -> Bool = { [weak app] in
            guard let app else { return false }
            return await BoardFiles.saveBoardFile(app)
        }
        switch source {
        case .account(let account):
            let mine = SignedInBoard(app, account, saveToFile: saveToFile)
            // The organization's AI tools may change while the board is open.
            mine.onRecord = { [weak solve] in solve?.update(aiOff: $0.aiOff) }
            mine.reportPointer(of: tools)
            session = mine
        case .guest(let guest):
            let theirs = GuestBoard(app, guest, saveToFile: saveToFile)
            theirs.onRecord = { [weak solve] in solve?.update(aiOff: $0.aiOff) }
            theirs.reportPointer(of: tools)
            session = theirs
        case .local(_, let persistence):
            local = LocalBoard(app, persistence, visit)
        }
        window.board = app
        if case .account = source { solve.checkKeySource(visit.api) }
    }

    /// The board was left, or its window closed. The editors go first: what is being typed is taken.
    func dispose() {
        guard !disposed else { return }
        disposed = true
        editors.dispose()
        shortcuts.dispose()
        solve.dispose()
        session?.dispose()
        (app.tools as? ToolController)?.destroy()
        // They hold each other.
        app.tools = nil
        // After the tools: a gesture that was going on is taken back before the last save.
        local?.dispose()
        canvas.dispose()
        app.dispose()
        app.dropEquationField()
        if app.window.board === app { app.window.board = nil }
    }
}

/// What a board of this Mac has around it: its name and save status, the way to sign in, saving before it is left
/// (the signed-out half of src/home/board.ts and mountGuest of src/account/guest.ts).
@MainActor final class LocalBoard {
    let app: BoardApp
    let persistence: LocalPersistence
    /// nil without a server.
    let guest: GuestAuth?

    init(_ app: BoardApp, _ persistence: LocalPersistence, _ visit: Visit) {
        self.app = app
        self.persistence = persistence
        let store = app.store, window = app.window
        guest = GuestAuth(window, visit.api, visit.startup, GuestHost(
            current: CopySource(name: persistence.name, store: store), currentId: persistence.boardId, flush: { await persistence.flush() },
            look: { Handoff.Look(theme: store.theme, prefs: store.prefs.json) }))
        if let guest { app.accountMenu = { [weak guest] in guest?.accountMenu ?? [] } }

        window.showRoute(.board(id: persistence.boardId))
        let chrome = app.chromeModel
        chrome.setName(persistence.name ?? "")
        chrome.onStatus = { [weak self] in self?.pressStatus() }
        persistence.watch { [weak self] in self?.show($0) }
        window.leaveHandler = { [weak self] _ in await self?.leave() ?? true }
        guest?.prompt()
    }

    /// Told at once and with every change, also when another window's board becomes this one's to save.
    private func show(_ status: LocalSaveStatus) {
        let chrome = app.chromeModel
        chrome.status = .local(status.rawValue, otherWindow: persistence.otherTabOpen)
        let rename: (String) async throws -> Void = { [persistence] in try await persistence.rename($0) }
        chrome.rename = persistence.canRename ? rename : nil
    }

    private func pressStatus() {
        guard let shown = app.chromeModel.status else { return }
        Task { await persistence.flush() }
        app.toast(shown.message, shown.tone == .problem ? .error : .info)
    }

    /// Finishes what is going on, saves, and asks before anything is lost. False: stay.
    private func leave() async -> Bool {
        guard await app.stopWork() else { return false }
        app.actions.cancelSolve()
        return await persistence.leave(app.window)
    }

    func dispose() { persistence.dispose() }
}
