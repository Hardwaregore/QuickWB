import Foundation

/// Wire contract with the server: the constants of server/protocol.ts and its protocol-*.ts neighbours
/// (each file here adds its own). Read those headers for the routes and the rules; names are the same.
/// Times are ms since the epoch, as on the wire.
enum Contract {
    static let csrfHeader = "x-quickwb"
    static let assetNameHeader = "x-asset-name"
    static let assetMimeHeader = "x-asset-mime"
    static let sessionCookie = "qwb_session"
    /// Carries a share-link token (base64url) in place of a session.
    static let linkHeader = "x-quickwb-link"

    static let passwordMin = 8
    static let passwordMax = 200
    static let boardNameMax = 120
    static let displayNameMax = 60
    static let maxBoardBytes = 64 * 1024 * 1024
    static let maxAssetBytes = 64 * 1024 * 1024
    static let avatarMaxBytes = 256 * 1024
    static let avatarTypes = ["image/png", "image/jpeg", "image/webp"]
    static let avatarMaxSide = 1024
    /// Longest custom instructions of AccountSettings (UTF-16 units).
    static let instructionsMax = 4000

    /// USERNAME_PATTERN: 3-32 characters; compared case-insensitively.
    static func isUsername(_ s: String) -> Bool {
        (3...32).contains(s.utf8.count) && s.utf8.allSatisfy { isWordByte($0) || $0 == 0x2E }
    }

    /// ID_PATTERN: board, asset, element, peer and batch ids.
    static func isId(_ s: String) -> Bool {
        (1...200).contains(s.utf8.count) && s.utf8.allSatisfy(isWordByte)
    }

    /// NAME_CONTROL: characters no name other people see may hold (controls, line separators, bidi overrides).
    static func isNameControl(_ c: Unicode.Scalar) -> Bool {
        isBidiControl(c) || isLineControl(c)
    }

    static func hasNameControl(_ s: String) -> Bool { s.unicodeScalars.contains(where: isNameControl) }

    static func isBidiControl(_ c: Unicode.Scalar) -> Bool {
        (0x202A...0x202E).contains(c.value) || (0x2066...0x2069).contains(c.value)
    }

    static func isLineControl(_ c: Unicode.Scalar) -> Bool {
        c.value <= 0x1F || (0x7F...0x9F).contains(c.value) || c.value == 0x2028 || c.value == 0x2029
    }

    /// [A-Za-z0-9_-]
    static func isWordByte(_ b: UInt8) -> Bool {
        switch b {
        case 0x30...0x39, 0x41...0x5A, 0x61...0x7A, 0x5F, 0x2D: return true
        default: return false
        }
    }
}

enum UserRole: String, Sendable, CaseIterable { case user, admin }

/// What PublicUser, User and AdminUser share.
protocol UserIdentity: Sendable {
    var id: String { get }
    var username: String { get }
    /// "" = none set: show the username.
    var displayName: String { get }
    /// Version of the profile picture; 0 = none.
    var avatar: Int { get }
}

extension UserIdentity {
    var publicUser: PublicUser { PublicUser(id: id, username: username, displayName: displayName, avatar: avatar) }
    /// The display name, or the username when none is set.
    var shownName: String { displayName.isEmpty ? username : displayName }
}

/// What other people may see of a user.
struct PublicUser: UserIdentity, Equatable, Hashable, Identifiable {
    var id: String
    var username: String
    var displayName: String
    var avatar: Int
}

/// The signed-in user.
struct User: UserIdentity, Equatable, Hashable, Identifiable {
    var id: String
    var username: String
    var displayName: String
    var avatar: Int
    var role: UserRole
}

/// 'approval': anyone may register, but an admin has to approve the account before it can sign in.
enum SignupMode: String, Sendable, CaseIterable { case open, approval, closed }

struct ServerFeatures: Equatable, Sendable {
    /// POST /api/latex works.
    var latex: Bool
}

struct SessionInfo: Equatable, Sendable {
    var user: User?
    /// True when registering is possible right now.
    var signupAllowed: Bool
    var signup: SignupMode
    var features: ServerFeatures
}

struct Profile: Equatable, Sendable {
    var user: User
    var createdAt: Double
    /// Bytes stored by the boards this user owns, and the most they may store.
    var storageBytes: Double
    var quotaBytes: Double
    var boards: Int
}

struct Credentials: Sendable {
    var username: String
    var password: String
    init(username: String, password: String) { self.username = username; self.password = password }
}

struct PasswordChange: Sendable {
    var currentPassword: String
    var newPassword: String
    init(currentPassword: String, newPassword: String) {
        self.currentPassword = currentPassword
        self.newPassword = newPassword
    }
}

/// The Solve tool's settings as the account stores them. An absent option means its default; an option of the
/// wrong type reads as absent. The Solve settings code sanitises the values.
struct AccountSettings: Equatable, Sendable {
    var apiKey: String
    var model: String
    var effort: String?
    var showWork: Bool?
    var visuals: Bool?
    var instructions: String?
    var showThinking: Bool?
    /// nil / "own" = `apiKey`; "org:<orgId>" = that organization's pooled keys.
    var keySource: String?
    /// Let Solve write and draw on the highlighted area itself (absent = on).
    var annotate: Bool?

    init(
        apiKey: String, model: String, effort: String? = nil, showWork: Bool? = nil, visuals: Bool? = nil,
        instructions: String? = nil, showThinking: Bool? = nil, keySource: String? = nil, annotate: Bool? = nil
    ) {
        self.apiKey = apiKey; self.model = model; self.effort = effort; self.showWork = showWork; self.visuals = visuals
        self.instructions = instructions; self.showThinking = showThinking; self.keySource = keySource; self.annotate = annotate
    }

    /// As sent: only the options that are set.
    var json: JSONValue {
        var o: JSONObject = ["apiKey": .string(apiKey), "model": .string(model)]
        if let effort { o["effort"] = .string(effort) }
        if let showWork { o["showWork"] = .bool(showWork) }
        if let visuals { o["visuals"] = .bool(visuals) }
        if let instructions { o["instructions"] = .string(instructions) }
        if let showThinking { o["showThinking"] = .bool(showThinking) }
        if let keySource { o["keySource"] = .string(keySource) }
        if let annotate { o["annotate"] = .bool(annotate) }
        return .object(o)
    }
}

/// The AI tools an organization can switch off, in the contract's order (AI_TOOLS = allCases).
enum AiTool: String, Sendable, CaseIterable { case solve, handwriting, annotate, figures }

/// 'owner' and 'editor' may change the board, 'viewer' only look.
enum BoardRole: String, Sendable, CaseIterable { case owner, editor, viewer }

struct OrgRef: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
}

struct BoardAccessInfo: Equatable, Hashable, Sendable {
    /// How the caller got in. `link` = a share link without an account.
    enum Via: String, Sendable, CaseIterable { case owner, member, org, link }
    var role: BoardRole
    /// May rename, delete, share and set who has access.
    var manage: Bool
    var via: Via
}

struct BoardMeta: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var updatedAt: Double
    /// Starts at 0, +1 on every successful save.
    var version: Int
    var access: BoardAccessInfo
    /// Whose storage the board counts against.
    var owner: PublicUser
    /// The organization the board belongs to, or nil for a personal board.
    var org: OrgRef?
    /// The board is edited live and never saved with PUT.
    var shared: Bool
    /// Anyone but the owner can open it: what "Shared" means to a person.
    var withOthers: Bool
}

/// One user's own view of a shared board. The values are sanitised by the caller, like BoardData; an absent one is `.null`.
struct BoardView: Equatable, Sendable {
    var camera: JSONValue
    var prefs: JSONValue
    var theme: JSONValue
    init(camera: JSONValue, prefs: JSONValue, theme: JSONValue) { self.camera = camera; self.prefs = prefs; self.theme = theme }
    var json: JSONValue { .object(["camera": camera, "prefs": prefs, "theme": theme]) }
}

/// Where a shared board's live room stands.
struct LiveInfo: Equatable, Sendable {
    /// Changes only when operations were lost: sequence numbers of another epoch mean nothing.
    var epoch: String
    /// The last operation that `data` includes.
    var seq: Int
    init(epoch: String, seq: Int) { self.epoch = epoch; self.seq = seq }
}

/// The saved board, as it came: run it through the sanitisers of Serialize. An absent part is `.null`.
struct BoardData: Equatable, Sendable {
    var document: JSONValue
    var prefs: JSONValue
    var theme: JSONValue
    init(document: JSONValue, prefs: JSONValue, theme: JSONValue) {
        self.document = document
        self.prefs = prefs
        self.theme = theme
    }
    var json: JSONValue { .object(["document": document, "prefs": prefs, "theme": theme]) }
}

struct AssetMeta: Equatable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var mime: String
    var size: Double
}

struct BoardRecord: Equatable, Sendable {
    var meta: BoardMeta
    /// nil for a board that was never saved.
    var data: BoardData?
    var assets: [AssetMeta]
    /// For a shared board: connect to the live room from here. nil for a board only its owner can open.
    var live: LiveInfo?
    /// The caller's saved view of a shared board, or nil (use data's camera / prefs / theme).
    var view: BoardView?
    /// AI tools the board's organization has turned off for the caller on this board.
    var aiOff: [AiTool]
    init(meta: BoardMeta, data: BoardData?, assets: [AssetMeta], live: LiveInfo? = nil, view: BoardView? = nil, aiOff: [AiTool] = []) {
        self.meta = meta; self.data = data; self.assets = assets; self.live = live; self.view = view; self.aiOff = aiOff
    }
}

/// Body of PUT /api/boards/:id.
struct BoardSave: Sendable {
    /// The version this save is based on (conflict detection).
    var version: Int
    var data: BoardData
    /// Every asset the board references: the server deletes the board's others.
    var assetIds: [String]
    init(version: Int, data: BoardData, assetIds: [String]) { self.version = version; self.data = data; self.assetIds = assetIds }
    var json: JSONValue { .object(["version": JSONValue(version), "data": data.json, "assetIds": JSONValue(assetIds)]) }
}

struct BoardSaved: Equatable, Sendable {
    var version: Int
    var updatedAt: Double
    /// Referenced but not stored: upload these (no new save needed).
    var missingAssets: [String]
    init(version: Int, updatedAt: Double, missingAssets: [String]) {
        self.version = version
        self.updatedAt = updatedAt
        self.missingAssets = missingAssets
    }
}
