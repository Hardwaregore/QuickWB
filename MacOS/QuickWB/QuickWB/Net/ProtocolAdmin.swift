import Foundation

/// server/protocol-admin.ts
extension Contract {
    static let auditPage = 200
    static let banReasonMax = 200
}

enum UserStatus: String, Sendable, CaseIterable { case active, pending, banned }

struct ServerSettings: Equatable, Sendable {
    var signup: SignupMode
    /// Registration stops at this many accounts.
    var maxUsers: Int
    /// Storage per user (bytes) unless the user has their own.
    var defaultQuotaBytes: Double
}

/// Partial<ServerSettings>: only the set fields change.
struct ServerSettingsPatch: Equatable, Sendable {
    var signup: SignupMode?
    var maxUsers: Int?
    var defaultQuotaBytes: Double?
    init(signup: SignupMode? = nil, maxUsers: Int? = nil, defaultQuotaBytes: Double? = nil) {
        self.signup = signup
        self.maxUsers = maxUsers
        self.defaultQuotaBytes = defaultQuotaBytes
    }
    var json: JSONValue {
        var o: JSONObject = [:]
        if let signup { o["signup"] = .string(signup.rawValue) }
        if let maxUsers { o["maxUsers"] = JSONValue(maxUsers) }
        if let defaultQuotaBytes { o["defaultQuotaBytes"] = .number(defaultQuotaBytes) }
        return .object(o)
    }
}

struct AdminUser: UserIdentity, Equatable, Identifiable {
    var id: String
    var username: String
    var displayName: String
    var avatar: Int
    var role: UserRole
    var status: UserStatus
    var createdAt: Double
    /// 0 for "never".
    var lastSeen: Double
    /// Bytes of board data and files the boards they own take.
    var storageBytes: Double
    /// Their own quota, or nil for the server default.
    var quotaBytes: Double?
    var boards: Int
    var banReason: String
}

struct ServerStats: Equatable, Sendable {
    var users: Int
    var pending: Int
    var banned: Int
    var boards: Int
    var orgs: Int
    /// Sum of every user's storageBytes.
    var storageBytes: Double
    /// Size of the database file and its write-ahead log on disk.
    var databaseBytes: Double
    /// People connected to live boards right now.
    var liveConnections: Int
}

struct AdminOverview: Equatable, Sendable {
    var settings: ServerSettings
    var stats: ServerStats
}

/// One admin action. `action` is a short code such as 'user.ban' or 'settings.update'.
struct AuditEntry: Equatable, Sendable {
    var at: Double
    var actor: String
    var action: String
    /// The username (or setting) acted on, "" when there is none.
    var target: String
    var detail: String
}
