import AppKit
import XCTest
@testable import QuickWB

/// What a signed-in window asks of the fake server (SyncFakeServer), with the account around it.
final class ShareApi: AccountBoardApi, AccountSettingsApi, @unchecked Sendable {
    let server: FakeServer
    private let client: FakeServer.Client
    @MainActor var base = URL(string: "http://127.0.0.1:9/")!
    /// What the next calls of a name are refused with ("PUT view", "login", …).
    @MainActor var refusals: [String: ApiFailure] = [:]
    @MainActor private(set) var views: [BoardView] = []
    @MainActor private(set) var settings: AccountSettings?
    @MainActor private(set) var asked: [String] = []
    /// Who signs in with which password; the server's `user` is who is signed in.
    @MainActor var passwords = ["pw": "u1"]
    @MainActor var unreachable = false

    @MainActor init(_ server: FakeServer) {
        self.server = server
        client = server.client()
    }

    @MainActor private func ask(_ name: String) async throws {
        asked.append(name)
        await Task.yield()
        if let refusal = refusals[name] { throw refusal }
    }

    @MainActor static func user(_ id: String, _ server: FakeServer) -> User {
        User(id: id, username: server.users[id]?.name ?? id, displayName: "", avatar: 0, role: .user)
    }

    nonisolated var live: any LiveClient { client }
    @MainActor func listBoards() async throws -> [BoardMeta] {
        try await ask("GET boards")
        if server.user == nil { throw FakeServer.error(401, "unauthenticated") }
        return try await client.listBoards()
    }
    @MainActor func createBoard(_ name: String, _ orgId: String?) async throws -> BoardMeta {
        if server.user == nil { throw FakeServer.error(401, "unauthenticated") }
        return try await client.createBoard(name, orgId)
    }
    @MainActor func deleteBoard(_ id: String) async throws { try await client.deleteBoard(id) }
    @MainActor func getBoard(_ id: String) async throws -> BoardRecord { try await client.getBoard(id) }
    @MainActor func saveBoard(_ id: String, _ body: Data) async throws -> BoardSaved { try await client.saveBoard(id, body) }
    @MainActor func putAsset(_ boardId: String, _ assetId: String, _ asset: Asset) async throws { try await client.putAsset(boardId, assetId, asset) }
    @MainActor func getAsset(_ boardId: String, _ assetId: String) async throws -> Data { try await client.getAsset(boardId, assetId) }

    @MainActor func saveView(_ boardId: String, _ view: BoardView) async throws {
        try await ask("PUT view")
        views.append(view)
    }
    @MainActor func renameBoard(_ id: String, _ name: String) async throws -> BoardMeta {
        try await ask("PATCH board")
        server.rename(id, name)
        return try await client.getBoard(id).meta
    }
    @MainActor func probeSession(_ timeoutMs: Double) async -> Api.SessionProbe {
        asked.append("GET session")
        if unreachable { return .unreachable }
        return .server(SessionInfo(user: server.user.map { Self.user($0, server) }, signupAllowed: false, signup: .closed, features: ServerFeatures(latex: false)))
    }
    @MainActor func login(_ c: Credentials) async throws -> User {
        try await ask("login")
        guard let id = passwords[c.password] else { throw ApiFailure(401, "invalid_credentials", "Wrong username or password.") }
        server.user = id
        return Self.user(id, server)
    }
    @MainActor func logout() async throws {
        try await ask("logout")
        server.user = nil
    }
    nonisolated func avatarUrl(_ peer: LivePeer) -> URL? { nil }
    @MainActor func getSettings() async throws -> AccountSettings? {
        try await ask("GET settings")
        return settings
    }
    @MainActor func putSettings(_ settings: AccountSettings) async throws {
        try await ask("PUT settings")
        self.settings = settings
    }
}

/// A board window without a screen, on the fake server and a clock that a test moves.
@MainActor final class ShareTable {
    let server = FakeServer()
    let clock = VirtualClock()
    let watch: ConnectionWatch
    let api: ShareApi
    let window = WindowModel(route: .board(id: "b1"))
    private(set) var app: BoardApp!
    /// Names of the files the board was saved to; `savesFile` false: the save panel was cancelled.
    private(set) var filesSaved = 0
    var savesFile = true
    private(set) var mine: SignedInBoard!
    private(set) var guest: GuestBoard!
    let settings: SettingsWriter

    init() {
        watch = ConnectionWatch(timers: clock, system: false)
        let api = ShareApi(server)
        self.api = api
        server.users["u2"] = FakeServer.FakeUser(id: "u2", name: "bob")
        final class Later { weak var table: ShareTable? }
        let later = Later()
        settings = SettingsWriter(
            defaultModel: SolveTypes.defaultSolveModel, put: { try await api.putSettings($0) }, verifyUser: { api.server.user == "u1" },
            onError: { later.table?.mine?.session.onSettingsError($0) })
        later.table = self
    }

    static func rect(_ id: String, _ x: Double = 0, _ text: String = "") -> WBElement { Build.rect(id, x, 0, 10, 10, text) }

    private func timers(_ options: inout LiveSync.Options) { options.peer = "me" }

    private func saveFile() -> @MainActor () async -> Bool {
        { [weak self] in
            guard let self, savesFile else { return false }
            filesSaved += 1
            return true
        }
    }

    /// Loads b1 as AccountBoard does and opens it.
    @discardableResult func open(notice: String? = nil) async throws -> SignedInBoard {
        let board = try await BoardLoader.loadBoard(api, "b1")
        let store = Store()
        for asset in board.assets { store.assets.put(asset) }
        store.loadDocument(board.doc)
        if let theme = board.theme { store.setTheme(theme) }
        let server = server
        let session = AccountSession(
            api: api, user: ShareApi.user("u1", server), board: board, store: store, settings: settings, notice: notice,
            verifyUser: { [api] in
                guard case .server(let info) = await api.probeSession(1) else { throw ApiFailure.network }
                return info.user?.id == "u1"
            })
        app = BoardApp(window: window, store: store)
        window.board = app
        mine = SignedInBoard(
            app, session, saveToFile: saveFile(), timers: clock, now: { [clock] in MainActor.assumeIsolated { clock.now } }, watch: watch,
            engine: { [weak self] in self?.timers(&$0) })
        await settle()
        return mine
    }

    /// Loads b1 as ShareOpen does and opens it for a guest.
    @discardableResult func openAsGuest() async throws -> GuestBoard {
        let board = try await BoardLoader.loadBoard(api, "b1")
        let store = Store()
        store.loadDocument(board.doc)
        let info = ShareInfo(boardId: "b1", boardName: "Plan", role: board.meta.access.role == .viewer ? .viewer : .editor, owner: ShareFixture.user("olga"))
        window.showRoute(.share(token: "tok"))
        app = BoardApp(window: window, store: store, linkGuest: true)
        window.board = app
        let visit = GuestVisit(api: api, info: info, board: board, store: store, account: Api(base: api.base), token: "tok")
        guest = GuestBoard(
            app, visit, saveToFile: saveFile(), timers: clock, now: { [clock] in MainActor.assumeIsolated { clock.now } }, watch: watch,
            engine: { [weak self] in self?.timers(&$0) })
        await settle()
        return guest
    }

    var store: Store { app.store }
    var chrome: ChromeModel { app.chromeModel }
    var ids: [String] { store.elements.map(\.id) }
    var status: String { chrome.status?.text ?? "" }

    func add(_ elements: WBElement...) {
        store.addElements(elements)
        store.commit()
    }

    /// Runs timers and the network until something is true. (Saves are encoded off the main actor: that takes real time.)
    func until(_ what: String, _ limit: Int = 400, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
        for i in 0..<limit {
            await settle()
            if done() { return }
            if i % 4 == 3 { await clock.fireNext() } else { try await Task.sleep(for: .microseconds(300)) }
        }
        XCTFail("never happened: \(what)", file: file, line: line)
        throw CancellationError()
    }

    func saved(file: StaticString = #filePath, line: UInt = #line) async throws {
        try await until("saved", file: file, line: line) { !(mine ?? guest)!.saver.unsaved && (mine ?? guest)!.saver.status == .saved }
    }

    func close() {
        mine?.dispose()
        guest?.dispose()
        app?.dispose()
        window.dispose()
    }
}

/// Presses a named answer of a choice dialog, whatever type its values have.
@MainActor enum SharePress {
    static func press(_ label: String, in view: Any) -> Bool {
        guard let dialog = find(view, 6) else { return false }
        return dialog.pressChoice(label)
    }
    private static func find(_ value: Any, _ depth: Int) -> (any ShareChoosing)? {
        if let hit = value as? any ShareChoosing { return hit }
        guard depth > 0 else { return nil }
        for child in Mirror(reflecting: value).children { if let hit = find(child.value, depth - 1) { return hit } }
        return nil
    }
}

@MainActor protocol ShareChoosing { func pressChoice(_ label: String) -> Bool }
extension Kit.ChoiceDialog: ShareChoosing {
    func pressChoice(_ label: String) -> Bool {
        guard let choice = choices.first(where: { $0.label == label }) else { return false }
        finish(choice.value)
        return true
    }
}
