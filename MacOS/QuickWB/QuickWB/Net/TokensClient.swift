import Foundation

/// Client of access tokens (src/account/api-tokens.ts): `api.tokens`. These routes take a session only.
struct TokensClient: Sendable {
    let wire: Wire

    func list() async throws -> [AccessToken] {
        let a = try await wire.json("GET", "tokens")
        return try Wire.expect(a, Wire.list(try Wire.record(a)["tokens"], TokensClient.toToken))
    }

    /// The secret comes back once, here: it cannot be shown again.
    func create(_ name: String, _ scope: TokenScope) async throws -> AccessTokenCreated {
        let a = try await wire.json("POST", "tokens", .object(["name": .string(name), "scope": .string(scope.rawValue)]))
        guard let token = a.body["token"].flatMap(TokensClient.toToken), let secret = a.body["secret"]?.stringValue,
            secret.hasPrefix(Contract.tokenPrefix), secret != Contract.tokenPrefix
        else { throw ApiFailure.badResponse(a.status) }
        return AccessTokenCreated(token: token, secret: secret)
    }

    func remove(_ tokenId: String) async throws { _ = try await wire.json("DELETE", "tokens/\(Wire.seg(tokenId))") }

    static func toToken(_ v: JSONValue) -> AccessToken? {
        guard let id = Wire.id(v["id"]), let scope = Wire.oneOf(v["scope"], TokenScope.self) else { return nil }
        return AccessToken(id: id, name: Wire.str(v["name"]), scope: scope, createdAt: Wire.num(v["createdAt"]), lastUsed: Wire.num(v["lastUsed"]))
    }
}

/// Client of the apps a user connected through OAuth (src/account/api-oauth.ts): `api.connectedApps`.
struct ConnectedAppsClient: Sendable {
    let wire: Wire

    /// Oldest first.
    func list() async throws -> [OAuthGrant] {
        let a = try await wire.json("GET", "oauth/grants")
        return try Wire.expect(a, Wire.list(try Wire.record(a)["grants"], ConnectedAppsClient.toGrant))
    }

    /// Ends the connection: the app's tokens stop working at once.
    func remove(_ grantId: String) async throws { _ = try await wire.json("DELETE", "oauth/grants/\(Wire.seg(grantId))") }

    static func toGrant(_ v: JSONValue) -> OAuthGrant? {
        guard let id = Wire.id(v["id"]), let scope = Wire.oneOf(v["scope"], TokenScope.self) else { return nil }
        return OAuthGrant(
            id: id, clientName: Wire.str(v["clientName"]), sentTo: Wire.str(v["sentTo"]), scope: scope, createdAt: Wire.num(v["createdAt"]),
            lastUsed: Wire.num(v["lastUsed"]))
    }
}
