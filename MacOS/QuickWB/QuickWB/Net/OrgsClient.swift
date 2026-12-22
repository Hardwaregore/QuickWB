import Foundation

/// Client of organizations (src/account/api-sharing.ts): `api.orgs`.
struct OrgsClient: Sendable {
    let wire: Wire

    /// Memberships and invitations.
    func list() async throws -> [OrgSummary] {
        let a = try await wire.json("GET", "orgs")
        return try Wire.expect(a, Wire.list(try Wire.record(a)["orgs"], OrgsClient.toOrgSummary))
    }

    func create(_ name: String) async throws -> OrgSummary { try await summary("orgs", ["name": .string(name)]) }

    func get(_ orgId: String) async throws -> OrgDetail { try await detail("GET", org(orgId)) }

    /// Only what is given changes.
    func update(_ orgId: String, name: String? = nil, policy: OrgPolicy? = nil) async throws -> OrgDetail {
        var body: JSONObject = [:]
        if let name { body["name"] = .string(name) }
        if let policy { body["policy"] = policy.json }
        return try await detail("PATCH", org(orgId), .object(body))
    }

    func remove(_ orgId: String) async throws { _ = try await wire.json("DELETE", org(orgId)) }

    /// `role`: .admin or .member.
    func invite(_ orgId: String, _ username: String, _ role: OrgRole) async throws -> OrgMember {
        try await member("POST", org(orgId, "members"), .object(["username": .string(username), "role": .string(role.rawValue)]))
    }

    func accept(_ orgId: String) async throws -> OrgSummary { try await summary(org(orgId, "accept"), [:]) }

    func decline(_ orgId: String) async throws { _ = try await wire.json("POST", org(orgId, "decline"), [:]) }

    func updateMember(_ orgId: String, _ userId: String, _ change: OrgMemberChange) async throws -> OrgMember {
        try await member("PATCH", org(orgId, "members/\(Wire.seg(userId))"), change.json)
    }

    /// Kicks a member; with the caller's own id, leaves the organization.
    func removeMember(_ orgId: String, _ userId: String) async throws {
        _ = try await wire.json("DELETE", org(orgId, "members/\(Wire.seg(userId))"))
    }

    private func org(_ orgId: String, _ rest: String = "") -> String { "orgs/\(Wire.seg(orgId))\(rest.isEmpty ? "" : "/\(rest)")" }

    private func summary(_ path: String, _ body: JSONObject) async throws -> OrgSummary {
        let a = try await wire.json("POST", path, .object(body))
        return try Wire.expect(a, OrgsClient.toOrgSummary(a.body))
    }

    private func detail(_ method: String, _ path: String, _ body: JSONValue? = nil) async throws -> OrgDetail {
        let a = try await wire.json(method, path, body)
        return try Wire.expect(a, OrgsClient.toOrgDetail(a.body))
    }

    private func member(_ method: String, _ path: String, _ body: JSONValue) async throws -> OrgMember {
        let a = try await wire.json(method, path, body)
        return try Wire.expect(a, OrgsClient.toOrgMember(a.body))
    }

    // MARK: Shapes

    /// On/off switches of known AI tools; anything else is dropped.
    static func toAiSwitches(_ v: JSONValue?) -> AiSwitches {
        var out: AiSwitches = [:]
        for tool in AiTool.allCases { if let on = v?[tool.rawValue]?.boolValue { out[tool] = on } }
        return out
    }

    /// A broken field reads as the default.
    static func toPolicy(_ v: JSONValue?) -> OrgPolicy {
        let d = OrgPolicy.standard
        return OrgPolicy(
            defaultAccess: Wire.oneOf(v?["defaultAccess"]) ?? d.defaultAccess,
            membersCreateBoards: v?["membersCreateBoards"]?.boolValue ?? d.membersCreateBoards,
            outsideSharing: v?["outsideSharing"]?.boolValue ?? d.outsideSharing, ai: toAiSwitches(v?["ai"]))
    }

    static func toOrgSummary(_ v: JSONValue?) -> OrgSummary? {
        guard let v, let id = Wire.id(v["id"]), let role = Wire.oneOf(v["role"], OrgRole.self), let status = Wire.oneOf(v["status"], OrgStatus.self)
        else { return nil }
        return OrgSummary(
            id: id, name: Wire.str(v["name"], "Organization"), role: role, status: status, members: Wire.int(v["members"]),
            invitedBy: Wire.toPublicUser(v["invitedBy"]))
    }

    private static func toOrgMember(_ v: JSONValue) -> OrgMember? {
        guard let user = Wire.toPublicUser(v["user"]), let role = Wire.oneOf(v["role"], OrgRole.self),
            let status = Wire.oneOf(v["status"], OrgStatus.self)
        else { return nil }
        return OrgMember(
            user: user, role: role, status: status, access: Wire.oneOf(v["access"]) ?? .default, ai: toAiSwitches(v["ai"]),
            joinedAt: Wire.num(v["joinedAt"]))
    }

    static func toOrgDetail(_ v: JSONValue) -> OrgDetail? {
        guard let org = toOrgSummary(v["org"]) else { return nil }
        return OrgDetail(
            org: org, policy: toPolicy(v["policy"]), members: Wire.list(v["members"], toOrgMember) ?? [], aiAllowed: Wire.toAiTools(v["aiAllowed"]),
            ownerBanned: v["ownerBanned"] == .bool(true))
    }
}
