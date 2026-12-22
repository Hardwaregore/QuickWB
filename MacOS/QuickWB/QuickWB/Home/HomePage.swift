import AppKit
import Observation

/// Puts up the home page (src/home/start.ts): the account's boards when signed in, else this Mac's. One per window view;
/// HomeScreen owns it.
@MainActor @Observable final class HomePage {
    let window: WindowModel
    let model: HomeModel
    let visit: Visit
    /// Signed out, with a server: the way to sign in.
    private(set) var guest: GuestAuth?

    @ObservationIgnored private let db: () async -> LocalDatabase?
    @ObservationIgnored private var gone = false

    private static let probeMs = 8000.0

    var user: User? { visit.startup.user }

    init(_ window: WindowModel, _ visit: Visit, cache: ThumbnailCache? = nil, db: @escaping () async -> LocalDatabase? = { await LocalHome.database() }) {
        self.window = window
        self.visit = visit
        self.db = db
        model = HomeModel(
            window: window, place: visit.startup.user.map { "Saved in your account (\($0.username))." } ?? "Saved on this Mac.", cache: cache)
        window.title = "Boards"
        window.openFiles = { [weak model] in model?.importFiles($0, open: true) }
        if visit.startup.user == nil {
            let theme = window.theme
            let host = GuestHost(current: nil, currentId: nil, look: { [db] in await Self.look(db, theme) })
            guest = GuestAuth(window, visit.api, visit.startup, host, db: db)
        }
    }

    func start() async {
        let window = window
        let theme = { window.theme }
        if let user {
            // Signed in: never offer it here.
            _ = Pointers.firstVisit()
            let api = visit.api
            model.start(AccountHome(
                api: api, user: user, theme: theme, sameUser: { [weak self] in await self?.sameUser() ?? true },
                reload: { [weak self] in self?.startAgain() },
                openShare: { id, name in await ShareDialog.open(window: window, api: api, boardId: id, boardName: name, me: user) }))
        } else {
            let backend: LocalHome? = if let db = await db() { await LocalHome.open(db, theme: theme) } else { nil }
            if gone { return }
            model.start(backend)
            // The board of a file that started the app comes first, and asks then.
            if !model.busy { guest?.prompt() }
        }
    }

    func dispose() {
        gone = true
        model.dispose()
    }

    private func startAgain() { if !gone { window.reload() } }

    private func sameUser() async -> Bool {
        // Unreachable: the request that follows says so.
        guard case .server(let info) = await visit.api.probeSession(Self.probeMs) else { return true }
        return info.user?.id == user?.id
    }

    /// The settings of the board changed last.
    private static func look(_ db: () async -> LocalDatabase?, _ theme: ThemeName) async -> Handoff.Look {
        var prefs: JSONValue?
        if let db = await db(), let newest = try? await LocalBoards.loadCatalog(db).boards.first {
            prefs = try? await db.run { _ in newest.record?["prefs"] }
        }
        return Handoff.Look(theme: theme, prefs: Serialize.sanitizeStyle(prefs, Elements.defaultPrefs()).json)
    }

    // MARK: the account

    func signOut() async {
        do {
            try await visit.api.logout()
        } catch {
            return window.toast("Could not sign out. \(Api.errorText(error))", .error)
        }
        SolveSettingsStore.forgetAccount()
        ThumbnailCache.shared.clear()
        Pointers.clearPointer()
        startAgain()
    }

    func openAccount() async {
        guard await sameUser() else { return startAgain() }
        await window.go(.account)
    }

    // MARK: coming back

    /// The window is the one in front again: what it shows may have changed elsewhere, or another window signed in or out.
    func cameBack() {
        if othersNow(AppModel.shared.visit.startup), !window.hasModal, !model.busy { return startAgain() }
        model.cameBack()
    }

    /// Somebody else is signed in than when this page opened. A server that does not answer says nothing about that.
    private func othersNow(_ startup: Startup) -> Bool {
        switch startup {
        case .none, .offline: false
        case .guest, .user, .expired: startup.user?.id != user?.id
        }
    }

    /// The network is back. A page that opened without the server finds out who is signed in.
    func online() async {
        switch visit.startup {
        case .none, .offline:
            let found = await AppModel.shared.detect().startup
            switch found {
            case .none, .offline: model.cameBack()
            case .guest, .user, .expired: if !gone, !window.hasModal, !model.busy { startAgain() }
            }
        case .guest, .user, .expired: model.cameBack()
        }
    }
}
