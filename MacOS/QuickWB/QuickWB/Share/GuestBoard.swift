import AppKit
import Observation

/// A board opened through a share link without an account (src/collab/guestboard.ts; ShareOpen loaded it): the same live
/// board as members get, with the link's role, and around it only what a guest needs:
///  - top left, where the Home button would be: a "Guest" label, then the board's name (not renamable) and its status;
///  - top right: the people on the board and "Sign in". After signing in (or creating an account) the window opens the same
///    link again, which then joins the board and opens it as a board of the account;
///  - no home page, no account menu, no board list. This Mac's own boards are neither read nor changed, and nothing is
///    remembered for the next start (Route never stores a share route);
///  - the guest's camera, tool settings and theme stay in this window.
///
/// Losing access: a deleted link, a changed role and a deleted board reach a guest as they reach members, and so does a
/// link deleted while the guest was away: the server answers a dead link 404 on every route, which the engine reads as
/// `.gone`. A guest is told the link no longer works, whatever ended it.
///
/// Files a guest adds count against the board owner's storage; nothing is said about that unless it is full (`.toolarge`).
@MainActor @Observable final class GuestBoard: BoardSession {
    @ObservationIgnored let guest: GuestVisit
    @ObservationIgnored private var board: LiveBoard?
    @ObservationIgnored private var role: ShareRole
    /// Told with every fresh read of the board's record: `BoardSolve.update(aiOff:)`.
    @ObservationIgnored var onRecord: (BoardRecord) -> Void = { _ in }

    private var chrome: ChromeModel { app.chromeModel }
    override var live: LiveBoard? { board }
    override var saver: any BoardSaver { board! }

    /// `app` was made with `guest.store` and `linkGuest: true`. `saveToFile`: BoardFiles.saveBoardFile(app).
    init(
        _ app: BoardApp, _ guest: GuestVisit, saveToFile: @escaping @MainActor () async -> Bool, timers: any LiveTimers = SystemTimers.shared,
        now: @escaping () -> Double = SystemTimers.now, watch: ConnectionWatch? = nil, engine: (@MainActor (inout LiveSync.Options) -> Void)? = nil
    ) {
        self.guest = guest
        let loaded = guest.board
        role = Self.role(loaded.record)
        super.init(app, saveToFile: saveToFile, timers: timers, watch: watch ?? .shared)
        chrome.setName(loaded.meta.name.isEmpty ? guest.info.boardName : loaded.meta.name)
        chrome.rename = nil
        chrome.share = nil
        describe()

        // A board that has a link is shared, so its record is live; should it not be, merge from what was read.
        let start = loaded.record.live != nil ? loaded.record : LiveStatus.mergeStart(loaded.record, loaded.record.data)
        // The link is the only credential: whoever holds it is still "this person".
        var options = LiveBoard.Options(app: app, api: guest.api, boardId: loaded.meta.id, start: start, verifyUser: { true })
        options.record = loaded.record
        options.held = loaded.held
        options.saveViews = false
        options.offline = { [weak self] in self.map { $0.isOffline($0.guest.account.base) } ?? false }
        options.onChange = { [weak self] in self?.present() }
        options.onStatus = { [weak self] status, message in
            self?.present()
            // `.toolarge` is also the owner's storage being full: the one time a guest hears about it.
            self?.announce(status, message)
        }
        options.onName = { [weak self] in self?.chrome.setName($0) }
        options.onRecord = { [weak self] record in
            guard let self else { return }
            role = Self.role(record)
            describe()
            onRecord(record)
        }
        // For a guest, every way of losing the board is the link no longer working.
        options.onGone = { [weak self] _ in self?.whenIdle { Task { await self?.showGone() } } }
        options.onLostEdits = { [weak self] in await self?.offerLostEdits($0) }
        options.timers = timers
        options.now = now
        options.engine = engine
        let live = LiveBoard(options)
        board = live

        chrome.onStatus = { [weak self] in self?.pressStatus() }
        app.accountMenu = { [weak self] in [.item("Sign in…", icon: .user) { Task { await self?.signIn() } }] }
        // There is no home page for a guest; their account is a sign-in away.
        app.actions.leaveTo = { [weak self] route in if route.isAccount { Task { await self?.signIn() } } }
        window.leaveHandler = { [weak self] _ in await self?.leave() ?? true }
        present()

        let unreachable = loaded.held.count - loaded.missing.count
        if unreachable > 0 { app.toast("\(unreachable) file(s) could not be loaded. Open the link again to try again.", .error) }
        if loaded.dropped > 0 { app.toast("\(loaded.dropped) item(s) on this board could not be read.", .error) }
        // Through the store's note (BoardApp), so that a first refused change does not say it a second time.
        if !live.mayEdit { store.onRefused?() }
    }

    private static func role(_ record: BoardRecord) -> ShareRole { record.meta.access.role == .viewer ? .viewer : .editor }

    private func describe() { chrome.badge = ChromeModel.Badge(icon: .user, text: "Guest", help: ShareLink.guestLabel(role)) }

    private func present() {
        guard let board, !disposed else { return }
        chrome.status = ShareLink.guestStatusView(board.state)
    }

    private func pressStatus() {
        guard let board, let shown = chrome.status else { return }
        if board.status == .gone {
            Task { await showGone() }
        } else if shown.tone != .problem {
            app.toast(shown.message.isEmpty ? shown.text : shown.message)
        } else {
            if !board.message.isEmpty { app.toast(board.message, .error) }
            flushNow()
        }
    }

    private func showGone() async {
        guard await offerGone(ShareLink.deadLinkMessage, home: "Go to the home page") else { return }
        // The dead link goes with this board.
        dispose()
        window.reload(.home)
    }

    // MARK: leaving, signing in

    /// Saves what is on the board; asks before anything is lost.
    private func saveOrConfirm() async -> Bool {
        guard let board, board.unsaved else { return true }
        if await busy("Saving…", { await board.flush() }) { return true }
        return disposed ? true : await confirmLoss()
    }

    /// Before the window moves on, closes or the app quits: save, or ask. False: stay.
    func leave() async -> Bool {
        if disposed { return true }
        _ = app.tools?.cancelGesture()
        store.setEditing(nil)
        app.endGraphWork()
        if store.solve?.phase == .working { app.actions.cancelSolve() }
        return await saveOrConfirm()
    }

    @ObservationIgnored private var signingIn = false

    func signIn() async {
        if signingIn || disposed { return }
        signingIn = true
        defer { signingIn = false }
        let user = await AuthDialogs.authDialog(
            window, guest.account, signupAllowed: guest.signupAllowed, username: guest.username,
            intro: ShareLink.guestSignInNote(guest.signupAllowed, guest.signup))
        guard user != nil, !disposed, await leave(), !disposed else { return }
        // The same link again: signed in now, it joins the board (ShareOpen).
        dispose()
        window.reload()
    }

    /// The board was left: nothing follows it any more.
    override func dispose() {
        if disposed { return }
        super.dispose()
        board?.dispose()
    }
}
