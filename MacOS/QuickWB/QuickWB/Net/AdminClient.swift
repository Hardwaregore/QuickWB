import Foundation

/// Client of the admin routes (src/account/api-admin.ts): `api.admin`.
struct AdminClient: Sendable {
    let wire: Wire

    func overview() async throws -> AdminOverview {
        let a = try await wire.json("GET", "admin/overview")
        let b = try Wire.record(a)
        return AdminOverview(settings: try Wire.expect(a, AdminClient.toServerSettings(b["settings"])), stats: AdminClient.toStats(b["stats"]))
    }

    func updateSettings(_ patch: ServerSettingsPatch) async throws -> ServerSettings {
        let a = try await wire.json("PATCH", "admin/settings", patch.json)
        return try Wire.expect(a, AdminClient.toServerSettings(a.body))
    }

    /// Pending first, then newest first (the server's order).
    func users() async throws -> [AdminUser] {
        let a = try await wire.json("GET", "admin/users")
        return try Wire.expect(a, Wire.list(try Wire.record(a)["users"], AdminClient.toAdminUser))
    }

    func approve(_ userId: String) async throws -> AdminUser { try await user(userId, "approve") }

    /// Deletes a pending account.
    func deny(_ userId: String) async throws { _ = try await wire.json("POST", path(userId, "deny"), [:]) }

    func ban(_ userId: String, _ reason: String? = nil) async throws -> AdminUser {
        try await user(userId, "ban", reason.map { ["reason": .string($0)] } ?? [:])
    }

    func unban(_ userId: String) async throws -> AdminUser { try await user(userId, "unban") }

    func setRole(_ userId: String, _ role: UserRole) async throws -> AdminUser { try await user(userId, "role", ["role": .string(role.rawValue)]) }

    /// nil = the server default.
    func setQuota(_ userId: String, _ quotaBytes: Double?) async throws -> AdminUser {
        try await user(userId, "quota", ["quotaBytes": quotaBytes.map(JSONValue.number) ?? .null])
    }

    /// Ends every session and access token of that user.
    func signOut(_ userId: String) async throws { _ = try await wire.json("POST", path(userId, "signout"), [:]) }

    func deleteUser(_ userId: String) async throws { _ = try await wire.json("DELETE", "admin/users/\(Wire.seg(userId))") }

    func audit() async throws -> [AuditEntry] {
        let a = try await wire.json("GET", "admin/audit")
        return try Wire.expect(a, Wire.list(try Wire.record(a)["entries"], AdminClient.toAuditEntry))
    }

    private func path(_ userId: String, _ action: String) -> String { "admin/users/\(Wire.seg(userId))/\(action)" }

    private func user(_ userId: String, _ action: String, _ body: JSONObject = [:]) async throws -> AdminUser {
        let a = try await wire.json("POST", path(userId, action), .object(body))
        return try Wire.expect(a, AdminClient.toAdminUser(a.body))
    }

    // MARK: Shapes

    static func toServerSettings(_ v: JSONValue?) -> ServerSettings? {
        guard let v, let signup = Wire.oneOf(v["signup"], SignupMode.self), v["maxUsers"]?.doubleValue != nil, v["defaultQuotaBytes"]?.doubleValue != nil
        else { return nil }
        return ServerSettings(signup: signup, maxUsers: Wire.int(v["maxUsers"]), defaultQuotaBytes: Wire.num(v["defaultQuotaBytes"]))
    }

    private static func toStats(_ s: JSONValue?) -> ServerStats {
        ServerStats(
            users: Wire.int(s?["users"]), pending: Wire.int(s?["pending"]), banned: Wire.int(s?["banned"]), boards: Wire.int(s?["boards"]),
            orgs: Wire.int(s?["orgs"]), storageBytes: Wire.num(s?["storageBytes"]), databaseBytes: Wire.num(s?["databaseBytes"]),
            liveConnections: Wire.int(s?["liveConnections"]))
    }

    static func toAdminUser(_ v: JSONValue) -> AdminUser? {
        guard let u = Wire.toPublicUser(v), let status = Wire.oneOf(v["status"], UserStatus.self) else { return nil }
        let quota = v["quotaBytes"]?.doubleValue
        return AdminUser(
            id: u.id, username: u.username, displayName: u.displayName, avatar: u.avatar, role: Wire.toRole(v["role"]), status: status,
            createdAt: Wire.num(v["createdAt"]), lastSeen: Wire.num(v["lastSeen"]), storageBytes: Wire.num(v["storageBytes"]),
            quotaBytes: quota?.isFinite == true ? quota : nil, boards: Wire.int(v["boards"]), banReason: Wire.str(v["banReason"]))
    }

    private static func toAuditEntry(_ v: JSONValue) -> AuditEntry? {
        guard let action = v["action"]?.stringValue else { return nil }
        return AuditEntry(at: Wire.num(v["at"]), actor: Wire.str(v["actor"]), action: action, target: Wire.str(v["target"]), detail: Wire.str(v["detail"]))
    }
}
