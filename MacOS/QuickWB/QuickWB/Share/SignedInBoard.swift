import AppKit
import Observation

/// What a signed-in window needs of the server client (Api fits).
protocol AccountBoardApi: LiveBoardApi {
    func renameBoard(_ id: String, _ name: String) async throws -> BoardMeta
    func probeSession(_ timeoutMs: Double) async -> Api.SessionProbe
    func login(_ c: Credentials) async throws -> User
    func logout() async throws
    func avatarUrl(_ peer: LivePeer) -> URL?
    var base: URL { get }
}

extension Api: AccountBoardApi {}

/// A board of the account, loaded and ready to be put on screen (AccountBoard opens one).
@MainActor final class AccountSession {
    let api: any AccountBoardApi
    let user: User
    let board: LoadedBoard
    /// Holds the board, its files, and this person's view, tool settings and theme.
    let store: Store
    let settings: SettingsWriter
    /// False when the account's settings could not be read at the start.
    let settingsLoaded: Bool
    /// Something to tell the user once the board is up.
    let notice: String?
    /// True when the signed-in user is still this one; throws when the server cannot be asked.
    let verifyUser: @MainActor () async throws -> Bool
    /// Where the settings writer's errors go once the board is up.
    var onSettingsError: (any Error) -> Void = { _ in }
    /// Lets go of the account's Solve settings.
    var detach: () -> Void = {}

    init(
        api: any AccountBoardApi, user: User, board: LoadedBoard, store: Store, settings: SettingsWriter, settingsLoaded: Bool = true, notice: String? = nil,
        verifyUser: @escaping @MainActor () async throws -> Bool
    ) {
        self.api = api
        self.user = user
        self.board = board
        self.store = store
        self.settings = settings
        self.settingsLoaded = settingsLoaded
        self.notice = notice
        self.verifyUser = verifyUser
    }
}

/// Signed in: keeping the open board on the server, the save status, the Share button and the account menu
/// (src/account/signedin.ts). The board and the API key are never stored on this Mac.
///
/// Two engines keep the board on the server: a board only its owner can open is saved whole (BoardSync); a shared one (its
/// record has `live`) is edited live with everyone on it (LiveBoard), and camera, prefs and theme are then this person's
/// own. A private board that becomes shared while it is open (shared from this window, or a save answered 409 'shared')
/// switches to the live engine in place: the engine starts from the last state the server confirmed and merges what was
/// changed here since, so nothing is lost. A board that stops being shared keeps its live engine until it is opened again.
///
/// Leaving (another view, closing the window, quitting) saves first. A board that moved on elsewhere while only the view
/// changed here is opened again without asking, once a running Solve is over.
@MainActor @Observable final class SignedInBoard: BoardSession {
    @ObservationIgnored let session: AccountSession
    private(set) var shared: LiveBoard?
    @ObservationIgnored private var whole: BoardSync?
    @ObservationIgnored private var access: BoardAccessInfo
    /// Told with every fresh read of the board's record (after sharing, a role change): `BoardSolve.update(aiOff:)`.
    @ObservationIgnored var onRecord: (BoardRecord) -> Void = { _ in }
    /// Opens the Share dialog; replaceable for tests.
    @ObservationIgnored var openDialog: (@MainActor (SignedInBoard) async -> Void)?
    @ObservationIgnored private let engine: (@MainActor (inout LiveSync.Options) -> Void)?
    @ObservationIgnored private let now: () -> Double

    private var api: any AccountBoardApi { session.api }
    private var board: LoadedBoard { session.board }
    private var user: User { session.user }
    private var settings: SettingsWriter { session.settings }
    private var boardId: String { board.meta.id }
    private var chrome: ChromeModel { app.chromeModel }

    private static let watched: Set<ChangeKind> = [.elements, .camera, .prefs, .theme, .assets]
    private static let bigDocumentElements = 2000
    private static let bigSaveDelayMs = 2000.0
    private static let switchRetryMs = 3000.0
    private static let probeMs = 8000.0

    /// `app` was made with `session.store`. `saveToFile`: BoardFiles.saveBoardFile(app).
    init(
        _ app: BoardApp, _ session: AccountSession, saveToFile: @escaping @MainActor () async -> Bool, timers: any LiveTimers = SystemTimers.shared,
        now: @escaping () -> Double = SystemTimers.now, watch: ConnectionWatch? = nil, engine: (@MainActor (inout LiveSync.Options) -> Void)? = nil
    ) {
        self.session = session
        self.now = now
        self.engine = engine
        access = session.board.meta.access
        super.init(app, saveToFile: saveToFile, timers: timers, watch: watch ?? .shared)
        window.showRoute(.board(id: boardId))
        chrome.setName(board.meta.name)

        if LiveStatus.engineFor(board.record) == .live {
            shared = openLive(board.record, board.record, board.held)
        } else {
            whole = openWhole()
            store.setAccess(.edit)
        }
        chrome.onStatus = { [weak self] in self?.pressStatus() }
        chrome.share = { [weak self] in Task { await self?.share() } }
        // Only who may manage the board renames it (the owner; an organization's admins).
        offerRename()
        app.accountMenu = { [weak self] in self?.accountMenu ?? [] }
        window.leaveHandler = { [weak self] _ in await self?.leave() ?? true }
        session.onSettingsError = { [weak self] in self?.settingsFailed($0) }
        stopLater(store.subscribe { [weak self] kinds in
            guard let self else { return }
            // The live engine watches the store itself (and keeps the view out of the shared board).
            if !kinds.isDisjoint(with: Self.watched) { whole?.markDirty() }
            if kinds.contains(.access) { present() }
        })
        present()
        // A board that was never saved gets its theme and settings stored now.
        if board.fresh { whole?.markDirty() }
        welcome()
    }

    override var live: LiveBoard? { shared }
    override var saver: any BoardSaver { shared ?? whole! }

    /// What there is to say about the board that was opened.
    private func welcome() {
        if !session.settingsLoaded { app.toast("Could not load your Solve settings.", .error) }
        let unreachable = board.held.count - board.missing.count
        if unreachable > 0 { app.toast("\(unreachable) file(s) could not be loaded. They are kept on the server; open the board again to try again.", .error) }
        if !board.missing.isEmpty { app.toast("\(board.missing.count) file(s) on this board were never saved to the server.", .error) }
        if let notice = session.notice { app.toast(notice) }
        if board.dropped > 0 { app.toast("\(board.dropped) item(s) on this board could not be read.", .error) }
        // Through the store's note (BoardApp), so that a first refused change does not say it a second time.
        if let shared, !shared.mayEdit { store.onRefused?() }
    }

    // MARK: the engines

    private func openWhole() -> BoardSync {
        var options = BoardSync.Options(
            api: api, boardId: boardId, version: board.meta.version, known: board.known, capture: BoardTransfer.createCapture(store, board.held),
            verifyUser: session.verifyUser)
        options.delay = { [store] in store.elements.count > Self.bigDocumentElements ? Self.bigSaveDelayMs : BoardSync.saveDelayMs }
        options.onStatus = { [weak self] in self?.statusChanged($0, $1) }
        options.onShared = { [weak self] in
            Task { await self?.switchToLive(nil, "This board was shared elsewhere, so it saves live for everyone on it now.") }
        }
        options.clean = !board.fresh
        options.timers = timers
        return BoardSync(options)
    }

    private func openLive(_ start: BoardRecord, _ record: BoardRecord, _ held: [String]) -> LiveBoard {
        var options = LiveBoard.Options(app: app, api: api, boardId: boardId, start: start, verifyUser: session.verifyUser)
        options.record = record
        options.held = held
        options.offline = { [weak self] in self.map { $0.isOffline($0.api.base) } ?? false }
        options.onChange = { [weak self] in self?.present() }
        options.onStatus = { [weak self] in self?.statusChanged($0, $1) }
        options.onName = { [weak self] in self?.chrome.setName($0) }
        options.onRecord = { [weak self] in self?.applyRecord($0) }
        options.onGone = { [weak self] message in self?.whenIdle { Task { await self?.showGone(message) } } }
        options.onLostEdits = { [weak self] in await self?.offerLostEdits($0) }
        options.timers = timers
        options.now = now
        options.engine = engine
        return LiveBoard(options)
    }

    /// The reactions to a status (what shows it is present()).
    private func statusChanged(_ status: SyncStatus, _ message: String) {
        if disposed { return }
        present()
        if status == .signedout {
            whenIdle { [weak self] in if self?.saver.status == .signedout { Task { await self?.signInAgain() } } }
        } else if shared == nil, status == .conflict || status == .gone {
            whenIdle { [weak self] in Task { await self?.resolveConflict() } }
        } else {
            announce(status, message)
        }
    }

    private func present() {
        guard !disposed, shared != nil || whole != nil else { return }
        chrome.status = shared.map { StatusView(LiveStatus.shown($0.state)) } ?? .sync(saver.status.rawValue, saver.message)
    }

    /// A press on the save status.
    private func pressStatus() {
        guard let shown = chrome.status else { return }
        let status = saver.status
        if status == .signedout {
            Task { await signInAgain() }
        } else if let shared, status == .gone {
            Task { await showGone(shared.message) }
        } else if shared == nil, status == .conflict || status == .gone {
            Task { await resolveConflict() }
        } else if shown.tone != .problem {
            app.toast(shown.message.isEmpty ? shown.text : shown.message)
        } else {
            if !saver.message.isEmpty { app.toast(saver.message, .error) }
            flushNow()
        }
    }

    @ObservationIgnored private var switching = false

    /// The board is shared now: carry on with the live engine. It starts from what the server last confirmed and merges
    /// what changed here since (LiveStatus.mergeStart), so nothing on screen is lost.
    private func switchToLive(_ fresh: BoardRecord?, _ notice: String) async {
        guard shared == nil, !switching, let old = whole else { return }
        switching = true
        defer { switching = false }
        await old.pause()
        var record = fresh
        while record == nil {
            if disposed { return }
            do { record = try await api.getBoard(boardId) } catch {
                if let status = (error as? ApiFailure)?.status, status == 401 || status == 404 {
                    // Signed out or gone: the old engine says so (and is asked again after signing in).
                    old.resume()
                    if status == 401 { promptSignIn() }
                    return
                }
                await pause(Self.switchRetryMs)
            }
        }
        guard let record, !disposed else { return }
        // Not shared after all (it was un-shared meanwhile): keep saving it whole.
        if record.live == nil { return old.resume() }
        let live = openLive(LiveStatus.mergeStart(record, old.savedData), record, board.held.filter { !store.assets.has($0) })
        shared = live
        whole = nil
        applyRecord(record)
        present()
        if !notice.isEmpty { app.toast(notice) }
    }

    /// A fresh read of the record: name, who may manage, the AI tools, and whether it is live now.
    private func applyRecord(_ record: BoardRecord) {
        onRecord(record)
        if record.meta.name != chrome.name { chrome.setName(record.meta.name) }
        let manages = access.manage
        access = record.meta.access
        if access.manage != manages { offerRename() }
        if shared == nil, record.live != nil { Task { await switchToLive(record, "") } }
    }

    /// Reads the record again and acts on it (after the Share dialog).
    private func reread() async {
        if let shared {
            await shared.refresh()
            return
        }
        do { applyRecord(try await api.getBoard(boardId)) } catch { sessionEnded(error) }
    }

    // MARK: sharing

    @ObservationIgnored private var sharing = false

    /// Opens the Share dialog, with the board saved first.
    func share() async {
        if sharing || disposed { return }
        sharing = true
        defer { sharing = false }
        guard await ensureUser() else { return }
        if let whole {
            // Save first: what goes live is what is on screen.
            app.endGraphWork()
            let saved = await busy("Saving…") { await whole.flush() }
            if !saved, self.whole != nil, !whole.shared {
                let why = whole.message.isEmpty ? "The server does not have the latest changes." : whole.message
                return app.toast("The board has to be saved before it can be shared. \(why)", .error)
            }
        }
        // The dialog itself says when the board starts saving live (ShareLogic.liveNotice).
        if let openDialog { await openDialog(self) } else if let api = api as? Api {
            await ShareDialog.open(
                window: window, api: api, boardId: boardId, boardName: chrome.name, me: user, onChanged: { [weak self] in self?.sharingChanged() },
                onLeft: { [weak self] in self?.goHomeNow() }, onExport: { [weak self] in self?.app.actions.startExport() })
        }
        if disposed { return }
        await reread()
    }

    /// Who can open the board changed.
    func sharingChanged() { Task { await reread() } }

    /// The home page at once, without saving: there is nothing this person may save any more.
    func goHomeNow() {
        if disposed { return }
        dispose()
        window.reload(.home)
    }

    private func showGone(_ message: String) async {
        if await offerGone(message, home: "All boards") { goHomeNow() }
    }

    // MARK: signing in again

    @ObservationIgnored private var asking = false

    private func signInAgain() async {
        if asking || disposed { return }
        asking = true
        defer { asking = false }
        var current: User?
        if case .server(let info) = await api.probeSession(Self.probeMs) { current = info.user }
        if disposed { return }
        // Already signed in again (in another window).
        if current?.id == user.id { return resumeSaving() }
        let result = await AuthDialogs.reauthDialog(
            window, username: user.username,
            message: current.map {
                "This Mac is now signed in as \($0.username). Sign in as \(user.username) to keep saving this board; nothing of it goes to \($0.username)."
            } ?? "Your session has ended. Sign in to keep saving; your changes are still here.",
            signIn: { [api, user] password in
                let signedIn = try await api.login(Credentials(username: user.username, password: password))
                if signedIn.id == user.id { return }
                try? await api.logout()
                throw BoardLoadError("That is a different account from the one this board belongs to.")
            },
            saveToFile: { [saveToFile] in _ = await saveToFile() })
        if disposed { return }
        switch result {
        case .later: break
        case .signedin: resumeSaving()
        case .discard:
            let sure = await window.confirm(
                title: "Discard the unsaved changes?", message: "Changes made since the last save are lost. Save the board to a file first to keep them.",
                confirmLabel: "Discard", danger: true)
            if !sure || disposed { return }
            Pointers.clearPointer()
            dispose()
            window.reload()
        }
    }

    private func resumeSaving() {
        saver.resume()
        settings.retry()
        present()
    }

    /// A request showed that the session is gone. Marking the engine signed out asks once (statusChanged); when it was
    /// already marked, or is stopped by a conflict, ask from here.
    private func promptSignIn() {
        let before = saver.status
        saver.signedOut()
        if before == .signedout || saver.status != .signedout { Task { await signInAgain() } }
    }

    /// Before anything that acts on "the account": is it still ours?
    private func ensureUser() async -> Bool {
        do { if try await session.verifyUser() { return true } } catch {
            app.toast(Api.errorText(error), .error)
            return false
        }
        promptSignIn()
        return false
    }

    /// Common handling of a failed account request; true when it was the session.
    @discardableResult private func sessionEnded(_ error: any Error) -> Bool {
        guard (error as? ApiFailure)?.status == 401 else { return false }
        promptSignIn()
        return true
    }

    private func settingsFailed(_ error: any Error) {
        if disposed { return }
        if sessionEnded(error) {
            app.toast("Your Solve settings are not saved yet: sign in again.", .error)
        } else {
            app.toast("Could not save your Solve settings to your account. \(Api.errorText(error))", .error)
        }
    }

    // MARK: conflicts (a board saved whole)

    @ObservationIgnored private var resolving = false

    /// Shows a board of the account in this window, built anew.
    private func open(_ id: String?) {
        Pointers.writePointer(AccountPointer(username: user.username, boardId: id))
        dispose()
        window.reload(.board(id: id))
    }

    /// A newer board exists and nothing here would be lost: show it, from the same view.
    private func loadNewer() async {
        if settings.pending { settings.retry() }
        await settings.idle()
        whenIdle({ [store] in store.solve?.phase != .working }) { [weak self] in
            guard let self else { return }
            resolving = false
            app.endGraphWork()
            // Something was changed while waiting (an answer, say): now there is a question to ask.
            if !saver.onlyViewChanged { return Task { await self.resolveConflict() }.forget() }
            window.leaveHandoff(Handoff(
                username: user.username, view: Handoff.View(boardId: boardId, camera: store.camera), notice: "This board was updated on another device."))
            open(boardId)
        }
    }

    private func resolveConflict() async {
        enum Answer { case later, discard, copy }
        let status = saver.status
        if disposed || shared != nil || resolving || (status != .conflict && status != .gone) { return }
        resolving = true
        if status == .conflict, saver.onlyViewChanged { return await loadNewer() }
        defer { resolving = false }
        let gone = status == .gone
        let answer = await window.choice(
            title: gone ? "This board was deleted" : "This board was changed elsewhere",
            message: gone
                ? "It was deleted on another device or window. Keep what you see as a new board, or discard it."
                : "It was saved from another device or window, so your changes were not saved over it. Keep your version as a separate board, or load the latest one and discard what you changed here since the last save.",
            choices: [
                Choice(Answer.later, "Not now"), Choice(.discard, gone ? "Discard" : "Load the latest"),
                Choice(.copy, gone ? "Keep as a new board" : "Keep mine as a copy", .primary),
            ]) ?? .later
        if disposed { return }
        switch answer {
        case .later: break
        case .discard: open(gone ? nil : boardId)
        case .copy: await keepCopy()
        }
    }

    /// Another try at the files that did not download, so that a copy can include them.
    private func fetchHeld() async {
        let referenced = Set(store.elements.compactMap(\.assetId))
        let missing = board.held.filter { referenced.contains($0) && !store.assets.has($0) }
        if missing.isEmpty { return }
        guard let record = try? await api.getBoard(boardId) else { return }
        for meta in record.assets where missing.contains(meta.id) {
            if let asset = try? await BoardLoader.downloadAsset(api, boardId, meta) { store.assets.put(asset) }
        }
    }

    private func keepCopy() async {
        guard await ensureUser() else { return }
        let dialog = window.busy("Saving a copy…")
        do {
            await saver.pause()
            await fetchHeld()
            let copy = try await BoardTransfer.uploadBoard(api, BoardTransfer.boardName(chrome.name, " (copy)"), BoardTransfer.createCapture(store)())
            dialog.close()
            if copy.skipped > 0 {
                _ = await window.choice(
                    title: "Not everything was copied", message: "\(copy.skipped) file(s) could not be copied.", choices: [Choice(true, "OK", .primary)])
            }
            if !disposed { open(copy.meta.id) }
        } catch {
            dialog.close()
            saver.resume()
            if !sessionEnded(error) { app.toast("Could not save a copy. \(Api.errorText(error))", .error) }
        }
    }

    // MARK: leaving the board

    /// Finishes what is going on and saves everything; asks when something would be lost. False: stay. Also asked when the
    /// window closes and when the app quits, which another window may still stop: the board goes on working after true.
    func leave() async -> Bool {
        if disposed { return true }
        guard await app.stopWork() else { return false }
        return await saveOrConfirm()
    }

    /// Saves everything; if that fails, asks whether to lose it.
    private func saveOrConfirm() async -> Bool {
        let saved = await busy("Saving…") {
            if settings.pending { settings.retry() }
            let saved = await saver.flush()
            await settings.idle()
            return saved
        }
        if saved, !settings.pending { return true }
        return disposed ? true : await confirmLoss()
    }

    func signOut() async {
        guard await leave(), !disposed else { return }
        // Nothing may change on the board from here on: it would never be saved.
        let dialog = window.busy("One moment…")
        await saver.pause()
        do { try await api.logout() } catch {
            dialog.close()
            saver.resume()
            return app.toast("Could not sign out. \(Api.errorText(error))", .error)
        }
        SolveSettingsStore.forgetAccount()
        ThumbnailCache.shared.clear()
        // This Mac's own board.
        Pointers.clearPointer()
        dispose()
        window.reload(.board(id: nil))
    }

    // MARK: renaming

    private func offerRename() {
        let rename: (String) async throws -> Void = { [weak self] in try await self?.rename($0) }
        chrome.rename = access.manage ? rename : nil
    }

    private func rename(_ name: String) async throws {
        let signIn = BoardLoadError("Sign in again to rename the board.")
        guard await ensureUser() else { throw signIn }
        do {
            let meta = try await api.renameBoard(boardId, BoardTransfer.boardName(name))
            chrome.setName(meta.name)
        } catch {
            throw sessionEnded(error) ? signIn : error
        }
    }

    // MARK: the account menu

    /// The boards themselves are on the home page.
    var accountMenu: [MenuEntry] {
        [
            .item("Account…", icon: .user) { [weak self] in self?.app.actions.openAccount() },
            .item("Sign out", icon: .signout) { [weak self] in Task { await self?.signOut() } },
        ]
    }

    /// The board was left: nothing follows it any more.
    override func dispose() {
        if disposed { return }
        super.dispose()
        shared?.dispose()
        if let whole { Task { await whole.pause() } }
        session.detach()
        session.onSettingsError = { _ in }
    }
}

extension Task where Success == Void, Failure == Never {
    func forget() {}
}

extension BoardApp {
    /// Takes what is being typed into the graph panel, as on the web, where any press outside does it. Stops the sliders that
    /// play, as one undo step: they change the board with every picture, and saving it would not come to an end.
    func endGraphWork() {
        guard let graph = graphEditor else { return }
        graph.focus.commit()
        for name in graph.playing { graph.togglePlay(name) }
    }

    /// Ends the gesture, the text edit, the work in the graph panel and the export that are going on, and a Solve once the
    /// user agreed to lose its answer (leaveBoard of src/home/board.ts). False: stay.
    func stopWork() async -> Bool {
        _ = tools?.cancelGesture()
        store.setEditing(nil)
        endGraphWork()
        if store.mode == .export { actions.cancelExport() }
        guard store.solve?.phase == .working else { return true }
        let stop = await confirm(
            title: "Stop solving?", message: "The answer has not arrived yet and is lost if you leave this board.", confirmLabel: "Leave anyway", danger: true)
        if stop { actions.cancelSolve() }
        return stop
    }
}
