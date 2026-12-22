import Foundation

/// Typed client for the QuickWB server (src/account/api.ts; wire contract: Protocol*.swift). Every mutating
/// request carries the CSRF header; a client made with a share-link token (guest mode) sends it on every
/// request. Every failure is an ApiFailure (or CancellationError when the calling task was cancelled).
/// Answers are validated, never trusted. Safe to call from any actor; the parsing happens off it.
final class Api: Sendable {
    let wire: Wire
    let profile: ProfileClient
    let admin: AdminClient
    let sharing: SharingClient
    let orgs: OrgsClient
    let keys: KeysClient
    let tokens: TokensClient
    /// Apps connected by signing in (OAuth), as opposed to with a token.
    let connectedApps: ConnectedAppsClient
    let live: any LiveClient

    /// The share-link token this client sends in place of a session, or nil.
    var linkToken: String? { wire.linkToken }
    /// The app's address on the server.
    var base: URL { wire.base }

    init(base: URL, transport: any HTTPTransport = URLSessionTransport.shared, linkToken: String? = nil) {
        let wire = Wire(base: base, transport: transport, linkToken: linkToken)
        self.wire = wire
        profile = ProfileClient(wire: wire)
        admin = AdminClient(wire: wire)
        sharing = SharingClient(wire: wire)
        orgs = OrgsClient(wire: wire)
        keys = KeysClient(wire: wire)
        tokens = TokensClient(wire: wire)
        connectedApps = ConnectedAppsClient(wire: wire)
        live = WireLiveClient(wire: wire)
    }

    // MARK: Session and account

    enum SessionProbe: Equatable, Sendable {
        case server(SessionInfo)
        /// Something answered, but it is not a QuickWB server ('none' in api.ts).
        case notServer
        /// No answer, or a server / proxy error.
        case unreachable
    }

    /// What registering gives: the signed-in user, or a note that an admin has to approve the account first.
    enum RegisterResult: Equatable, Sendable {
        case user(User)
        case pending
        var isPending: Bool { self == .pending }
    }

    func probeSession(_ timeoutMs: Double) async -> SessionProbe {
        do {
            let a = try await wire.send("GET", "session", timeoutMs: timeoutMs)
            guard let info = Api.toSessionInfo(await Wire.decode(a.data)) else { return .notServer }
            return .server(info)
        } catch {
            let status = (error as? ApiFailure)?.status ?? 0
            return status == 0 || status >= 500 ? .unreachable : .notServer
        }
    }

    /// GET /api/session; a failure (or not a QuickWB server) throws, unlike probeSession.
    func session() async throws -> SessionInfo {
        let a = try await wire.json("GET", "session")
        return try Wire.expect(a, Api.toSessionInfo(a.body))
    }

    /// `.user` comes with a session; `.pending` does not (yet).
    func register(_ c: Credentials) async throws -> RegisterResult {
        let a = try await wire.json("POST", "register", Api.credentials(c))
        let body = try Wire.record(a)
        if a.status == 202 {
            guard body["pending"] == .bool(true) else { throw ApiFailure.badResponse(a.status) }
            return .pending
        }
        return .user(try Wire.expect(a, Wire.toUser(body["user"])))
    }

    func login(_ c: Credentials) async throws -> User {
        let a = try await wire.json("POST", "login", Api.credentials(c))
        return try Wire.expect(a, Wire.toUser(try Wire.record(a)["user"]))
    }

    func logout() async throws { _ = try await wire.json("POST", "logout") }

    func changePassword(_ change: PasswordChange) async throws {
        _ = try await wire.json(
            "POST", "password",
            .object(["currentPassword": .string(change.currentPassword), "newPassword": .string(change.newPassword)]))
    }

    func deleteAccount(_ password: String) async throws {
        _ = try await wire.json("DELETE", "account", .object(["password": .string(password)]))
    }

    func getSettings() async throws -> AccountSettings? {
        let a = try await wire.json("GET", "settings")
        let s = try Wire.record(a)["settings"]
        if s == .null { return nil }
        guard case .object(let o)? = s, let apiKey = o["apiKey"]?.stringValue, let model = o["model"]?.stringValue else {
            throw ApiFailure.badResponse(a.status)
        }
        return AccountSettings(
            apiKey: apiKey, model: model, effort: o["effort"]?.stringValue, showWork: o["showWork"]?.boolValue,
            visuals: o["visuals"]?.boolValue, instructions: o["instructions"]?.stringValue, showThinking: o["showThinking"]?.boolValue,
            keySource: o["keySource"]?.stringValue, annotate: o["annotate"]?.boolValue)
    }

    func putSettings(_ settings: AccountSettings) async throws { _ = try await wire.json("PUT", "settings", settings.json) }

    /// The same as getSettings / putSettings.
    func settings() async throws -> AccountSettings? { try await getSettings() }
    func saveSettings(_ settings: AccountSettings) async throws { try await putSettings(settings) }

    // MARK: Boards

    /// Every board the user can open: their own, shared with them, their organizations'.
    func listBoards() async throws -> [BoardMeta] {
        let a = try await wire.json("GET", "boards")
        return try Wire.expect(a, Wire.list(a.body["boards"], Wire.toMeta))
    }

    /// The same as listBoards.
    func boards() async throws -> [BoardMeta] { try await listBoards() }

    /// With orgId the board is made in that organization.
    func createBoard(_ name: String, _ orgId: String? = nil) async throws -> BoardMeta {
        var body: JSONObject = ["name": .string(name)]
        if let orgId { body["orgId"] = .string(orgId) }
        let a = try await wire.json("POST", "boards", .object(body))
        return try Wire.expect(a, Wire.toMeta(a.body))
    }

    func getBoard(_ id: String) async throws -> BoardRecord {
        let a = try await wire.json("GET", "boards/\(Wire.seg(id))", timeoutMs: Wire.saveTimeoutMs)
        guard case .object(let o) = a.body, let meta = Wire.toMeta(o["meta"]), let data = o["data"], let assets = o["assets"]?.arrayValue
        else { throw ApiFailure.badResponse(a.status) }
        return BoardRecord(
            meta: meta,
            data: data.isNull ? nil : BoardData(document: data["document"] ?? .null, prefs: data["prefs"] ?? .null, theme: data["theme"] ?? .null),
            assets: assets.compactMap(Api.toAssetMeta), live: Api.toLive(o["live"]), view: Api.toView(o["view"]),
            aiOff: Wire.toAiTools(o["aiOff"]))
    }

    /// The same as getBoard.
    func board(_ id: String) async throws -> BoardRecord { try await getBoard(id) }

    /// `body` is the serialized BoardSave (the caller already needs the bytes).
    func saveBoard(_ id: String, _ body: Data) async throws -> BoardSaved {
        let a = try await wire.jsonData("PUT", "boards/\(Wire.seg(id))", body, timeoutMs: Wire.saveTimeoutMs)
        guard a.body["version"]?.doubleValue != nil, a.body["missingAssets"]?.arrayValue != nil else { throw ApiFailure.badResponse(a.status) }
        return BoardSaved(
            version: Wire.int(a.body["version"]), updatedAt: Wire.num(a.body["updatedAt"]), missingAssets: Wire.strings(a.body["missingAssets"]))
    }

    func saveBoard(_ id: String, _ body: String) async throws -> BoardSaved { try await saveBoard(id, Data(body.utf8)) }

    func renameBoard(_ id: String, _ name: String) async throws -> BoardMeta {
        let a = try await wire.json("PATCH", "boards/\(Wire.seg(id))", .object(["name": .string(name)]))
        return try Wire.expect(a, Wire.toMeta(a.body))
    }

    func deleteBoard(_ id: String) async throws { _ = try await wire.json("DELETE", "boards/\(Wire.seg(id))") }

    /// The caller's own camera / prefs / theme of a shared board.
    func saveView(_ boardId: String, _ view: BoardView) async throws {
        _ = try await wire.json("PUT", "boards/\(Wire.seg(boardId))/view", view.json)
    }

    func putAsset(_ boardId: String, _ assetId: String, _ asset: Asset) async throws {
        _ = try await wire.send(
            "PUT", "boards/\(Wire.seg(boardId))/assets/\(Wire.seg(assetId))",
            headers: [
                "content-type": "application/octet-stream",
                Contract.assetNameHeader: Wire.seg(Wire.cut(asset.name, Api.maxAssetName)),
                Contract.assetMimeHeader: Wire.safeMime(asset.mime),
            ],
            body: asset.data, timeoutMs: Wire.assetTimeoutMs)
    }

    /// The bytes; the name and type are BoardRecord.assets'.
    func getAsset(_ boardId: String, _ assetId: String) async throws -> Data {
        try await wire.send("GET", "boards/\(Wire.seg(boardId))/assets/\(Wire.seg(assetId))", timeoutMs: Wire.assetTimeoutMs).data
    }

    // MARK: People and the rest

    /// Where a user's picture is, or nil when they have none. Needs no session; the address changes with the picture.
    func avatarUrl(_ user: some UserIdentity) -> URL? { avatarUrl(user.id, user.avatar) }
    func avatarUrl(_ peer: LivePeer) -> URL? { peer.userId.isEmpty ? nil : avatarUrl(peer.userId, peer.avatar) }
    func avatarUrl(_ userId: String, _ avatar: Int) -> URL? {
        avatar > 0 ? wire.url("users/\(Wire.seg(userId))/avatar?v=\(avatar)") : nil
    }

    /// 404 'user_not_found' for an unknown username.
    func lookupUser(_ username: String) async throws -> PublicUser {
        let a = try await wire.json("GET", "users/lookup?name=\(Wire.seg(username))")
        return try Wire.expect(a, Wire.toPublicUser(a.body))
    }

    /// Compiles a TikZ / pgfplots figure (or a whole document): the PDF.
    func latex(_ source: String) async throws -> Data {
        let a = try await wire.send(
            "POST", "latex", headers: ["content-type": "application/json"], body: JSONValue.object(["source": .string(source)]).data(),
            timeoutMs: Api.latexTimeoutMs)
        guard a.data.starts(with: Data("%PDF-".utf8)) else { throw ApiFailure.badResponse(a.status) }
        return a.data
    }

    /// The MCP endpoint of this server, for the instructions on the Connections screen.
    var mcpUrl: URL { wire.url("mcp") }

    /// LaTeX compiles can take a while on a small server.
    static let latexTimeoutMs = 60_000.0
    private static let maxAssetName = 200

    // MARK: Failures in words

    /// Worth sending again later: no answer, a server error, a timeout or a rate limit.
    static func isTransient(_ error: Error?) -> Bool {
        guard let e = error as? ApiFailure else { return false }
        return e.status == 0 || e.status >= 500 || e.status == 408 || e.status == 429 || e.code == "bad_response"
    }

    /// A sentence for the user.
    static func errorText(_ error: Error?) -> String {
        guard let e = error as? ApiFailure else { return "Something went wrong." }
        switch e.code {
        case "network": return "Cannot reach the server."
        case "bad_response": return "The server sent an answer this app does not understand."
        case "bad_credentials": return "Wrong username or password."
        case "rate_limited": return "Too many attempts. Wait a moment and try again."
        case "username_taken": return "That username is already taken."
        case "signup_disabled": return "Creating accounts is turned off on this server."
        case "unauthenticated": return "Your session has ended. Sign in again."
        case "pending_approval": return "Your account is waiting for an admin to approve it."
        case "banned": return "This account has been suspended."
        case "forbidden": return "You do not have permission to do that."
        case "read_only": return "You can only view this board."
        case "not_ready": return "That person has to sign in once before you can add them."
        case "user_not_found": return "There is no account with that username."
        case "already_member": return "That person is already a member."
        case "last_admin": return "The server needs at least one active admin. Make someone else an admin first."
        case "self": return "You cannot do that to your own account."
        case "wrong_state": return "That account is not in a state where this applies."
        case "owner": return "The owner cannot leave. Hand the organization over first."
        case "token_not_allowed": return "An access token cannot do that."
        case "latex_unavailable": return "This server cannot compile LaTeX figures."
        case "latex_error": return e.message.isEmpty ? "The figure did not compile." : "The figure did not compile: \(e.message)"
        case "latex_timeout": return "The figure took too long to compile."
        case "stale_epoch", "unknown_peer": return "The live connection was reset. Reconnecting."
        case "shared": return "This board is shared now and saves live. Open it again to keep editing."
        case "peer_taken": return "The live connection was taken over. Reconnecting."
        case "limit":
            // Sharing: a board's people or share links.
            return "A board can have at most \(Contract.maxBoardMembers) people and \(Contract.maxBoardLinks) share links. Remove one first."
        case "too_many":
            // Organizations and their shared keys.
            return "That would go over a limit: an organization can have at most \(Contract.maxOrgMembers) members and invitations and "
                + "\(Contract.maxKeysPerOrg) shared keys, and a person can be in at most \(Contract.maxOrgsPerUser) organizations. Remove one first."
        default:
            // The server's own sentence (not_found, conflict, quota, too_large, invalid ... say what happened).
            return e.message.isEmpty ? "The server could not do that." : e.message
        }
    }

    // MARK: Shapes

    private static func credentials(_ c: Credentials) -> JSONValue {
        .object(["username": .string(c.username), "password": .string(c.password)])
    }

    /// A QuickWB SessionInfo, or nil for anything else (another site's page, a malformed user).
    private static func toSessionInfo(_ v: JSONValue?) -> SessionInfo? {
        guard case .object(let o)? = v, o["app"]?.stringValue == "quickwb", let rawUser = o["user"] else { return nil }
        var user: User?
        if !rawUser.isNull {
            user = Wire.toUser(rawUser)
            if user == nil { return nil }
        }
        let allowed = o["signupAllowed"] == .bool(true)
        return SessionInfo(
            user: user, signupAllowed: allowed, signup: Wire.oneOf(o["signup"], SignupMode.self) ?? (allowed ? .open : .closed),
            features: ServerFeatures(latex: o["features"]?["latex"] == .bool(true)))
    }

    private static func toAssetMeta(_ v: JSONValue) -> AssetMeta? {
        guard case .object(let o) = v, let id = o["id"]?.stringValue else { return nil }
        let name = o["name"]?.stringValue ?? ""
        return AssetMeta(
            id: id, name: name.isEmpty || name.utf16.count > 1000 ? "file" : name, mime: Wire.safeMime(o["mime"]?.stringValue),
            size: Wire.num(o["size"]))
    }

    private static func toLive(_ v: JSONValue?) -> LiveInfo? {
        guard case .object(let o)? = v, let epoch = o["epoch"]?.stringValue, !epoch.isEmpty, let seq = Wire.seq(o["seq"]) else { return nil }
        return LiveInfo(epoch: epoch, seq: seq)
    }

    /// The values are sanitised by the caller, like BoardData.
    private static func toView(_ v: JSONValue?) -> BoardView? {
        guard case .object(let o)? = v else { return nil }
        return BoardView(camera: o["camera"] ?? .null, prefs: o["prefs"] ?? .null, theme: o["theme"] ?? .null)
    }

    fileprivate static func toProfile(_ v: JSONValue) -> Profile? {
        guard case .object(let o) = v, let user = Wire.toUser(o["user"]) else { return nil }
        return Profile(
            user: user, createdAt: Wire.num(o["createdAt"]), storageBytes: Wire.num(o["storageBytes"]), quotaBytes: Wire.num(o["quotaBytes"]),
            boards: Wire.int(o["boards"]))
    }
}

/// The signed-in user's own profile (`api.profile`).
struct ProfileClient: Sendable {
    let wire: Wire

    func get() async throws -> Profile {
        let a = try await wire.json("GET", "profile")
        return try Wire.expect(a, Api.toProfile(a.body))
    }

    func update(displayName: String) async throws -> User {
        let a = try await wire.json("PATCH", "profile", .object(["displayName": .string(displayName)]))
        return try Wire.expect(a, Wire.toUser(a.body))
    }

    /// `mime`: one of Contract.avatarTypes; at most Contract.avatarMaxBytes (the server checks both).
    func setAvatar(_ image: Data, _ mime: String) async throws -> User {
        let a = try await wire.jsonData(
            "PUT", "profile/avatar", image, timeoutMs: Wire.assetTimeoutMs, headers: ["content-type": Wire.safeMime(mime)])
        return try Wire.expect(a, Wire.toUser(a.body))
    }

    func removeAvatar() async throws -> User {
        let a = try await wire.json("DELETE", "profile/avatar")
        return try Wire.expect(a, Wire.toUser(a.body))
    }
}
