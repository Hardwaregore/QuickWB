import Foundation

/// The boards of the signed-in user (accountBackend of src/home/backends.ts). They, their files and thumbnails stay in
/// memory: nothing of them is written to this Mac.
@MainActor final class AccountHome: HomeBackend {
    /// Opens the Share dialog and returns when it is closed.
    typealias Sharing = @MainActor (_ boardId: String, _ boardName: String) async -> Void

    let api: Api
    let user: User
    private let theme: () -> ThemeName
    /// True when the signed-in user is still the one whose boards are shown.
    private let sameUser: () async -> Bool
    /// Another account (or none) took over: show that one instead.
    private let reload: () -> Void
    private let openShare: Sharing?
    /// The names of the boards listed last (the Share dialog's title).
    private var names: [String: String] = [:]

    init(api: Api, user: User, theme: @escaping () -> ThemeName, sameUser: @escaping () async -> Bool, reload: @escaping () -> Void, openShare: Sharing? = nil) {
        self.api = api
        self.user = user
        self.theme = theme
        self.sameUser = sameUser
        self.reload = reload
        self.openShare = openShare
    }

    var hooks: BoardList.CardHooks { BoardList.CardHooks(share: openShare != nil, duplicate: true, leave: true) }
    var scope: String { "account \(api.base.absoluteString) \(user.id)" }

    private func ensureUser() async throws {
        if await sameUser() { return }
        reload()
        throw CancellationError()
    }

    /// A board of the account as the home page shows it. The owner is only named when it is somebody else. "Shared" on
    /// the card means other people, not that an agent's token makes the board live.
    static func toHomeBoard(_ meta: BoardMeta, _ avatarUrl: (PublicUser) -> URL?) -> HomeBoard {
        let o = meta.owner
        return HomeBoard(
            id: meta.id, name: meta.name, updatedAt: meta.updatedAt, access: meta.access,
            owner: meta.access.role == .owner
                ? nil : HomePerson(id: o.id, username: o.username, displayName: o.displayName, avatar: o.avatar, avatarUrl: avatarUrl(o)),
            org: meta.org, shared: meta.withOthers)
    }

    func list() async throws -> [HomeBoard] {
        try await ensureUser()
        let boards = try await api.listBoards()
        names = Dictionary(boards.map { ($0.id, $0.name) }, uniquingKeysWith: { $1 })
        return boards.map { Self.toHomeBoard($0, api.avatarUrl) }
    }

    func thumbnail(_ id: String) async throws -> Thumbnail.Source { try await Self.thumbnail(api, id, theme()) }

    @concurrent private static func thumbnail(_ api: Api, _ id: String, _ theme: ThemeName) async throws -> Thumbnail.Source {
        let record = try await api.getBoard(id)
        let read = try BoardLoader.readBoardData(record)
        let needed = Thumbnail.thumbnailAssetIds(read.doc.elements)
        var assets: [Asset] = []
        for meta in record.assets where needed.contains(meta.id) {
            if let asset = try await BoardLoader.downloadAsset(api, id, meta) { assets.append(asset) }
        }
        // A shared board looks the way this user last had it.
        let own = record.view?.theme.stringValue.flatMap(ThemeName.init)
        return Thumbnail.Source(elements: read.doc.elements, theme: own ?? read.theme ?? theme, assets: assets)
    }

    func create(_ name: String, _ place: String?) async throws -> String {
        try await ensureUser()
        let meta = try await api.createBoard(BoardTransfer.boardName(name), place)
        // Carry the theme over; a board without it is fine too. A shared board is never saved whole.
        if !meta.shared {
            let empty = Capture.Content(elements: [], camera: nil, prefs: Elements.defaultPrefs(), theme: theme())
            _ = try? await api.saveBoard(meta.id, await Capture.encode(empty, version: meta.version, assetIds: []))
        }
        return meta.id
    }

    func rename(_ id: String, _ name: String) async throws { _ = try await api.renameBoard(id, BoardTransfer.boardName(name)) }

    func remove(_ id: String) async throws -> HomeRemoval {
        try await ensureUser()
        try await orGone { try await api.deleteBoard(id) }
        return .deleted
    }

    func importBoard(_ name: String, _ doc: DocumentData, _ assets: [Asset]) async throws -> String {
        try await ensureUser()
        let sent = try await upload(name, BoardSource(doc: doc, prefs: Elements.defaultPrefs(), theme: theme(), assets: assets))
        if sent.skipped > 0 { throw ApiFailure(413, "error", "The board was imported, but \(sent.skipped) file(s) could not be uploaded.") }
        return sent.meta.id
    }

    /// A copy of anything the user can open, as a board of their own (downloaded and uploaded again).
    func duplicate(_ id: String, _ name: String) async throws -> String {
        try await ensureUser()
        let board = try await BoardLoader.loadBoard(api, id)
        let sent = try await upload(name, BoardSource(doc: board.doc, prefs: board.prefs, theme: board.theme ?? theme(), assets: board.assets))
        if sent.skipped > 0 { throw ApiFailure(413, "error", "The board was copied, but \(sent.skipped) file(s) could not be copied.") }
        return sent.meta.id
    }

    private func upload(_ name: String, _ source: BoardSource) async throws -> BoardTransfer.Uploaded {
        try await BoardTransfer.uploadBoard(api, name, source.capture())
    }

    func share(_ id: String) async throws {
        guard let openShare else { return }
        try await ensureUser()
        await openShare(id, names[id] ?? "")
    }

    /// Somebody invited to a board takes themselves off it.
    func leave(_ id: String) async throws {
        try await ensureUser()
        try await orGone { try await api.sharing.remove(id, user.id) }
    }

    /// Already gone counts as done.
    private func orGone(_ work: () async throws -> Void) async throws {
        do { try await work() } catch let error as ApiFailure where error.status == 404 {}
    }

    func failed(_ error: Error) -> Bool {
        guard (error as? ApiFailure)?.status == 401 else { return false }
        // The page that comes says what happened.
        reload()
        return true
    }
    func errorText(_ error: Error) -> String { Api.errorText(error) }
    func offline(_ error: Error) -> Bool { (error as? ApiFailure)?.status == 0 }

    /// Invitations to organizations, with Accept and Decline. A server that cannot say has none to show.
    func notices() async throws -> [HomeNotice] { (try? await OrgNotices.orgInvitationNotices(api.orgs)) ?? [] }

    /// The user's own boards, and the organizations they may make boards in: their admins, and plain members where the
    /// organization lets members do so. A server that cannot say (or has no organizations) means no choice is offered.
    func destinations() async throws -> [HomeDestination] {
        let personal = HomeDestination(id: nil, name: BoardList.mineTitle)
        guard let orgs = try? await api.orgs.list().filter({ $0.status == .active }) else { return [personal] }
        let client = api.orgs
        let open = await withTaskGroup(of: String?.self) { group in
            for org in orgs {
                group.addTask {
                    if org.role != .member { return org.id }
                    return (try? await client.get(org.id))?.policy.membersCreateBoards == true ? org.id : nil
                }
            }
            return await group.reduce(into: Set<String>()) { ids, id in if let id { ids.insert(id) } }
        }
        return [personal] + orgs.filter { open.contains($0.id) }.map { HomeDestination(id: $0.id, name: $0.name) }
    }
}

/// A whole board in memory, to be stored somewhere else (BoardSource of src/account/transfer.ts).
struct BoardSource: Sendable {
    var doc: DocumentData
    var prefs: Style
    var theme: ThemeName
    var assets: [Asset] = []

    @MainActor func capture() -> Capture {
        let files = Dictionary(assets.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        return BoardTransfer.createCapture(document: { doc }, prefs: { prefs }, theme: { theme }, asset: { files[$0] })()
    }
}
