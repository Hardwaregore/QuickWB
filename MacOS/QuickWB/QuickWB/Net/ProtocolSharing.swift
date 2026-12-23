import Foundation

/// server/protocol-sharing.ts
extension Contract {
    /// Appended to the app URL: `https://host/#s/<token>`.
    static let linkUrlPrefix = "#s/"
    static let orgNameMax = 80
    static let maxBoardMembers = 100
    static let maxBoardLinks = 20
    static let maxOrgMembers = 500
    static let maxOrgsPerUser = 20
}

enum ShareRole: String, Sendable, CaseIterable { case editor, viewer }

struct BoardMember: Equatable, Sendable, Identifiable {
    var user: PublicUser
    var role: ShareRole
    var addedAt: Double
    /// The link their current role comes from, or nil when they were invited by name.
    var viaLink: String?
    var id: String { user.id }
}

struct BoardLink: Equatable, Sendable, Identifiable {
    var id: String
    var role: ShareRole
    /// base64url; put after Contract.linkUrlPrefix.
    var token: String
    var createdAt: Double
    /// When someone last opened the board through it; 0 = not yet; nil = not known (made before the server recorded it).
    var openedAt: Double?
}

/// An organization member's access to one board. `.none` would clash with Optional.none, hence `noAccess`.
enum MemberAccess: String, Sendable, CaseIterable {
    case `default`
    case noAccess = "none"
    case view, edit
}

struct BoardSharing: Equatable, Sendable {
    struct Override: Equatable, Sendable, Identifiable {
        var user: PublicUser
        var access: MemberAccess
        var id: String { user.id }
    }
    /// The caller's own role (always present).
    var you: BoardRole
    var owner: PublicUser
    var members: [BoardMember]
    var links: [BoardLink]
    /// Organization boards: per-member exceptions.
    var overrides: [Override]
    /// False when the board's organization forbids sharing outside it.
    var outsideSharing: Bool
}

struct ShareInfo: Equatable, Sendable {
    var boardId: String
    var boardName: String
    var role: ShareRole
    var owner: PublicUser
}

enum OrgRole: String, Sendable, CaseIterable { case owner, admin, member }
enum OrgStatus: String, Sendable, CaseIterable { case invited, active }

/// On/off switches of AI tools; a missing tool is on (OrgPolicy) or follows the policy (OrgMember).
typealias AiSwitches = [AiTool: Bool]

struct OrgPolicy: Equatable, Sendable {
    enum DefaultAccess: String, Sendable, CaseIterable {
        case noAccess = "none"
        case view, edit
    }
    /// What a member may do with the organization's boards unless set otherwise.
    var defaultAccess: DefaultAccess
    /// May plain members create boards in (and move their boards into) the organization?
    var membersCreateBoards: Bool
    /// May the organization's boards be shared with people outside it?
    var outsideSharing: Bool
    var ai: AiSwitches

    init(defaultAccess: DefaultAccess = .edit, membersCreateBoards: Bool = true, outsideSharing: Bool = true, ai: AiSwitches = [:]) {
        self.defaultAccess = defaultAccess
        self.membersCreateBoards = membersCreateBoards
        self.outsideSharing = outsideSharing
        self.ai = ai
    }

    /// DEFAULT_ORG_POLICY
    static let standard = OrgPolicy()

    var json: JSONValue {
        .object([
            "defaultAccess": .string(defaultAccess.rawValue), "membersCreateBoards": .bool(membersCreateBoards),
            "outsideSharing": .bool(outsideSharing), "ai": Self.json(ai),
        ])
    }

    static func json(_ ai: AiSwitches) -> JSONValue {
        .object(Dictionary(uniqueKeysWithValues: ai.map { ($0.key.rawValue, JSONValue.bool($0.value)) }))
    }
}

struct OrgSummary: Equatable, Sendable, Identifiable {
    var id: String
    var name: String
    var role: OrgRole
    var status: OrgStatus
    var members: Int
    /// Who invited the caller (for an invitation), else nil.
    var invitedBy: PublicUser?
}

struct OrgMember: Equatable, Sendable, Identifiable {
    var user: PublicUser
    var role: OrgRole
    var status: OrgStatus
    /// Their access to every board of the organization; `.default` = OrgPolicy.defaultAccess.
    var access: MemberAccess
    /// Per-member AI switches that win over OrgPolicy.ai.
    var ai: AiSwitches
    var joinedAt: Double
    var id: String { user.id }
}

/// Only the set fields change.
struct OrgMemberChange: Equatable, Sendable {
    var role: OrgRole?
    var access: MemberAccess?
    var ai: AiSwitches?
    init(role: OrgRole? = nil, access: MemberAccess? = nil, ai: AiSwitches? = nil) {
        self.role = role
        self.access = access
        self.ai = ai
    }
    var json: JSONValue {
        var o: JSONObject = [:]
        if let role { o["role"] = .string(role.rawValue) }
        if let access { o["access"] = .string(access.rawValue) }
        if let ai { o["ai"] = OrgPolicy.json(ai) }
        return .object(o)
    }
}

struct OrgDetail: Equatable, Sendable {
    var org: OrgSummary
    var policy: OrgPolicy
    var members: [OrgMember]
    /// The AI tools that are on for the caller in this organization.
    var aiAllowed: [AiTool]
    /// The owner's account is banned: an admin may take the organization over.
    var ownerBanned: Bool
}
