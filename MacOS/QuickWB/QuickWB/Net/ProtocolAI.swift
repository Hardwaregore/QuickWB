import Foundation

/// server/protocol-ai.ts: pooled API keys, the AI proxy's headers and LaTeX figures. The proxy itself
/// (POST /api/ai/v1/messages) is spoken by Solve/ through Wire.open.
extension Contract {
    static let aiOrgHeader = "x-quickwb-org"
    static let aiToolHeader = "x-quickwb-tool"
    static let aiBoardHeader = "x-quickwb-board"
    static let keyLabelMax = 60
    static let apiKeyMax = 300
    static let maxKeysPerOrg = 50
    /// Largest request body the proxy forwards (bytes).
    static let aiMaxBodyBytes = 24 * 1024 * 1024
    /// Largest max_tokens the proxy accepts.
    static let aiMaxTokens = 128_000
    /// Proxy requests one user may have running at once.
    static let aiMaxParallel = 2
    /// The `anthropic-beta` values the proxy forwards.
    static let aiBetas = ["server-side-fallback-2026-07-01"]
    /// Longest 'latex_error' message.
    static let latexErrorMax = 400
    /// Largest LaTeX source (UTF-8 bytes) and largest PDF returned.
    static let latexMaxSourceBytes = 64 * 1024
    static let latexMaxPdfBytes = 8 * 1024 * 1024
}

/// Cents per rolling day / week / month; nil = no limit for that window.
struct SpendLimits: Equatable, Sendable {
    var dailyCents: Double?
    var weeklyCents: Double?
    var monthlyCents: Double?
    init(dailyCents: Double?, weeklyCents: Double?, monthlyCents: Double?) {
        self.dailyCents = dailyCents
        self.weeklyCents = weeklyCents
        self.monthlyCents = monthlyCents
    }
    /// Every window is sent, null for "no limit".
    var json: JSONValue {
        func n(_ v: Double?) -> JSONValue { v.map(JSONValue.number) ?? .null }
        return .object(["dailyCents": n(dailyCents), "weeklyCents": n(weeklyCents), "monthlyCents": n(monthlyCents)])
    }
}

/// Micros (millionths of a US dollar) spent in each rolling window.
struct Spend: Equatable, Sendable {
    var day: Double
    var week: Double
    var month: Double
}

struct KeyGrantState: Equatable, Sendable {
    var enabled: Bool
    /// The limits that apply (the grant's own, or the key's defaults).
    var limits: SpendLimits
    var spent: Spend
}

struct PooledKey: Equatable, Sendable, Identifiable {
    var id: String
    var label: String
    var owner: PublicUser
    var mine: Bool
    var enabled: Bool
    /// The last four characters of the key, for telling keys apart.
    var hint: String
    /// What each member may spend with it unless they have their own grant.
    var limits: SpendLimits
    /// The caller's own grant and spending on this key.
    var you: KeyGrantState
    /// Everyone's spending on it (the key's owner only, else nil).
    var total: Spend?
    var createdAt: Double
}

struct KeyGrant: Equatable, Sendable, Identifiable {
    var enabled: Bool
    var limits: SpendLimits
    var spent: Spend
    var user: PublicUser
    /// True when `limits` are this member's own rather than the key's defaults.
    var custom: Bool
    var id: String { user.id }
}

/// What the caller can still spend in an organization, over all its keys.
struct PoolStatus: Equatable, Sendable {
    var orgId: String
    /// Keys that grant the caller anything at all.
    var keys: Int
    /// Sum of the limits (nil = at least one key has no limit for that window).
    var limits: SpendLimits
    var spent: Spend
    /// True when a request would be accepted right now.
    var available: Bool
    /// AI tools the organization lets the caller use.
    var tools: [AiTool]
}
