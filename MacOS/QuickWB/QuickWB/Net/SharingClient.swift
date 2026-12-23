import Foundation

/// Client of board sharing and share links (src/account/api-sharing.ts): `api.sharing`.
struct SharingClient: Sendable {
    let wire: Wire

    /// Who has the board. Someone who cannot manage it gets only `you` (the lists come back empty).
    func get(_ boardId: String) async throws -> BoardSharing {
        let a = try await wire.json("GET", board(boardId, "sharing"))
        return try Wire.expect(a, SharingClient.toSharing(a.body))
    }

    func invite(_ boardId: String, _ username: String, _ role: ShareRole) async throws -> BoardMember {
        try await member("POST", board(boardId, "members"), ["username": .string(username), "role": .string(role.rawValue)])
    }

    func setRole(_ boardId: String, _ userId: String, _ role: ShareRole) async throws -> BoardMember {
        try await member("PATCH", board(boardId, "members/\(Wire.seg(userId))"), ["role": .string(role.rawValue)])
    }

    /// Kicks a member; with the caller's own id, leaves the board.
    func remove(_ boardId: String, _ userId: String) async throws {
        _ = try await wire.json("DELETE", board(boardId, "members/\(Wire.seg(userId))"))
    }

    func createLink(_ boardId: String, _ role: ShareRole) async throws -> BoardLink {
        let a = try await wire.json("POST", board(boardId, "links"), .object(["role": .string(role.rawValue)]))
        return try Wire.expect(a, SharingClient.toLink(a.body))
    }

    /// Deletes a link; the people who became members through it are removed too unless keepMembers.
    func deleteLink(_ boardId: String, _ linkId: String, keepMembers: Bool = false) async throws {
        _ = try await wire.json("DELETE", board(boardId, "links/\(Wire.seg(linkId))\(keepMembers ? "?members=keep" : "")"))
    }

    /// Moves the board into an organization, or (nil) out of it.
    func setOrg(_ boardId: String, _ orgId: String?) async throws -> BoardMeta {
        let a = try await wire.json("PUT", board(boardId, "org"), .object(["orgId": JSONValue(orgId)]))
        return try Wire.expect(a, Wire.toMeta(a.body))
    }

    /// An organization member's access to this one board (`.default` removes the exception).
    func setAccess(_ boardId: String, _ userId: String, _ access: MemberAccess) async throws {
        _ = try await wire.json("PUT", board(boardId, "access/\(Wire.seg(userId))"), .object(["access": .string(access.rawValue)]))
    }

    /// What a share link opens (works without an account). 404 'not_found' for a dead link.
    func linkInfo(_ token: String) async throws -> ShareInfo {
        let a = try await wire.json("GET", "share", headers: [Contract.linkHeader: token])
        return try Wire.expect(a, SharingClient.toShareInfo(a.body))
    }

    /// The signed-in user becomes a member with the link's role; answers the board.
    func join(_ token: String) async throws -> BoardMeta {
        let a = try await wire.json("POST", "share/join", [:], headers: [Contract.linkHeader: token])
        return try Wire.expect(a, Wire.toMeta(a.body))
    }

    /// The address to hand out for a link token: the web app's page with linkUrlPrefix + token.
    func linkUrl(_ token: String) -> String {
        // wire.url("") is <app>/api/: the app's page is one level up.
        let app = URL(string: "..", relativeTo: wire.url(""))?.absoluteString ?? wire.base.absoluteString
        return app + Contract.linkUrlPrefix + token
    }

    private func board(_ boardId: String, _ rest: String) -> String { "boards/\(Wire.seg(boardId))/\(rest)" }

    private func member(_ method: String, _ path: String, _ body: JSONObject) async throws -> BoardMember {
        let a = try await wire.json(method, path, .object(body))
        return try Wire.expect(a, SharingClient.toMember(a.body))
    }

    // MARK: Shapes

    private static func toMember(_ v: JSONValue) -> BoardMember? {
        guard let user = Wire.toPublicUser(v["user"]), let role = Wire.oneOf(v["role"], ShareRole.self) else { return nil }
        // A broken link id reads as "invited by name": the safe reading (nothing is removed with a link).
        return BoardMember(user: user, role: role, addedAt: Wire.num(v["addedAt"]), viaLink: Wire.id(v["viaLink"]))
    }

    private static func toLink(_ v: JSONValue) -> BoardLink? {
        guard let id = Wire.id(v["id"]), let role = Wire.oneOf(v["role"], ShareRole.self), let token = v["token"]?.stringValue, Contract.isId(token)
        else { return nil }
        // Anything but a time (a server that does not record it) reads as "not known".
        let opened = v["openedAt"]?.doubleValue.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
        return BoardLink(id: id, role: role, token: token, createdAt: Wire.num(v["createdAt"]), openedAt: opened)
    }

    static func toSharing(_ v: JSONValue) -> BoardSharing? {
        guard let you = Wire.oneOf(v["you"], BoardRole.self), let owner = Wire.toPublicUser(v["owner"]) else { return nil }
        let overrides = Wire.list(v["overrides"]) { o -> BoardSharing.Override? in
            guard let user = Wire.toPublicUser(o["user"]), let access = Wire.oneOf(o["access"], MemberAccess.self) else { return nil }
            return BoardSharing.Override(user: user, access: access)
        }
        return BoardSharing(
            you: you, owner: owner, members: Wire.list(v["members"], toMember) ?? [], links: Wire.list(v["links"], toLink) ?? [],
            overrides: overrides ?? [], outsideSharing: v["outsideSharing"] != .bool(false))
    }

    private static func toShareInfo(_ v: JSONValue) -> ShareInfo? {
        guard let boardId = Wire.id(v["boardId"]), let role = Wire.oneOf(v["role"], ShareRole.self), let owner = Wire.toPublicUser(v["owner"])
        else { return nil }
        return ShareInfo(boardId: boardId, boardName: Wire.plainName(Wire.str(v["boardName"], "Board")), role: role, owner: owner)
    }
}
