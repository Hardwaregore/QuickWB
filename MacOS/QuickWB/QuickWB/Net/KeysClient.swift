import Foundation

/// Client of pooled API keys (src/account/api-ai.ts): `api.keys`. LaTeX figures are Api.latex; the AI proxy
/// itself is spoken by Solve/.
struct KeysClient: Sendable {
    let wire: Wire

    /// The organization's shared keys and the caller's pool.
    func list(_ orgId: String) async throws -> (keys: [PooledKey], pool: PoolStatus) {
        let a = try await wire.json("GET", keys(orgId))
        let b = try Wire.record(a)
        return (try Wire.expect(a, Wire.list(b["keys"], KeysClient.toPooledKey)), try Wire.expect(a, KeysClient.toPool(b["pool"])))
    }

    func add(_ orgId: String, label: String, apiKey: String, limits: SpendLimits) async throws -> PooledKey {
        try await pooled("POST", keys(orgId), ["label": .string(label), "apiKey": .string(apiKey), "limits": limits.json])
    }

    /// Only what is given changes.
    func update(
        _ orgId: String, _ keyId: String, label: String? = nil, apiKey: String? = nil, limits: SpendLimits? = nil, enabled: Bool? = nil
    ) async throws -> PooledKey {
        var body: JSONObject = [:]
        if let label { body["label"] = .string(label) }
        if let apiKey { body["apiKey"] = .string(apiKey) }
        if let limits { body["limits"] = limits.json }
        if let enabled { body["enabled"] = .bool(enabled) }
        return try await pooled("PATCH", keys(orgId, Wire.seg(keyId)), body)
    }

    func remove(_ orgId: String, _ keyId: String) async throws { _ = try await wire.json("DELETE", keys(orgId, Wire.seg(keyId))) }

    /// One per active member (the key's owner only).
    func grants(_ orgId: String, _ keyId: String) async throws -> [KeyGrant] {
        let a = try await wire.json("GET", keys(orgId, "\(Wire.seg(keyId))/grants"))
        return try Wire.expect(a, Wire.list(try Wire.record(a)["grants"], KeysClient.toGrant))
    }

    /// limits nil = the key's defaults.
    func setGrant(_ orgId: String, _ keyId: String, _ userId: String, enabled: Bool, limits: SpendLimits?) async throws -> KeyGrant {
        let a = try await wire.json(
            "PUT", keys(orgId, "\(Wire.seg(keyId))/grants/\(Wire.seg(userId))"),
            .object(["enabled": .bool(enabled), "limits": limits?.json ?? .null]))
        return try Wire.expect(a, KeysClient.toGrant(a.body))
    }

    /// What the caller can still spend in that organization.
    func pool(_ orgId: String) async throws -> PoolStatus {
        let a = try await wire.json("GET", "ai/pool?org=\(Wire.seg(orgId))")
        return try Wire.expect(a, KeysClient.toPool(a.body))
    }

    private func keys(_ orgId: String, _ rest: String = "") -> String { "orgs/\(Wire.seg(orgId))/keys\(rest.isEmpty ? "" : "/\(rest)")" }

    private func pooled(_ method: String, _ path: String, _ body: JSONObject) async throws -> PooledKey {
        let a = try await wire.json(method, path, .object(body))
        return try Wire.expect(a, KeysClient.toPooledKey(a.body))
    }

    // MARK: Shapes

    /// Each window must be a number >= 0 or null: a broken limit is never read as "no limit".
    static func toLimits(_ v: JSONValue?) -> SpendLimits? {
        func cents(_ v: JSONValue?) -> Double?? {
            switch v {
            case .some(.null): return .some(nil)
            case .some(.number(let n)) where n.isFinite && n >= 0: return .some(n)
            default: return nil
            }
        }
        guard let day = cents(v?["dailyCents"]), let week = cents(v?["weeklyCents"]), let month = cents(v?["monthlyCents"]) else { return nil }
        return SpendLimits(dailyCents: day, weeklyCents: week, monthlyCents: month)
    }

    private static func toSpend(_ v: JSONValue?) -> Spend {
        Spend(day: Wire.num(v?["day"]), week: Wire.num(v?["week"]), month: Wire.num(v?["month"]))
    }

    private static func toGrantState(_ v: JSONValue?) -> KeyGrantState? {
        guard let enabled = v?["enabled"]?.boolValue, let limits = toLimits(v?["limits"]) else { return nil }
        return KeyGrantState(enabled: enabled, limits: limits, spent: toSpend(v?["spent"]))
    }

    static func toPooledKey(_ v: JSONValue) -> PooledKey? {
        guard let id = Wire.id(v["id"]), let owner = Wire.toPublicUser(v["owner"]), let limits = toLimits(v["limits"]), let you = toGrantState(v["you"]),
            let enabled = v["enabled"]?.boolValue
        else { return nil }
        return PooledKey(
            id: id, label: Wire.str(v["label"]), owner: owner, mine: v["mine"] == .bool(true), enabled: enabled, hint: Wire.cut(Wire.str(v["hint"]), 8),
            limits: limits, you: you, total: v["total"]?.objectValue == nil ? nil : toSpend(v["total"]), createdAt: Wire.num(v["createdAt"]))
    }

    private static func toGrant(_ v: JSONValue) -> KeyGrant? {
        guard let state = toGrantState(v), let user = Wire.toPublicUser(v["user"]) else { return nil }
        return KeyGrant(enabled: state.enabled, limits: state.limits, spent: state.spent, user: user, custom: v["custom"] == .bool(true))
    }

    static func toPool(_ v: JSONValue?) -> PoolStatus? {
        guard let v, let orgId = Wire.id(v["orgId"]), let limits = toLimits(v["limits"]) else { return nil }
        return PoolStatus(
            orgId: orgId, keys: Wire.int(v["keys"]), limits: limits, spent: toSpend(v["spent"]), available: v["available"] == .bool(true),
            tools: Wire.toAiTools(v["tools"]))
    }
}
