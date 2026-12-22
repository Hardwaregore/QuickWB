import Foundation

/// Whose key pays: the user's own, or an organization's pooled keys.
enum KeySource: Equatable, Sendable {
    case own(apiKey: String)
    case org(orgId: String)

    var isOrg: Bool { if case .org = self { return true } else { return false } }
}

extension KeySource: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    /// Never the key.
    var description: String { if case .org(let id) = self { return "org:\(id)" } else { return "own" } }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: []) }
}

/// One request's way to the API: whose key, for which tool, on which board.
struct AiRoute: Equatable, Sendable {
    var source: KeySource
    var tool: AiTool
    /// The board the request is for (sent to the proxy), or nil.
    var boardId: String?
}

/// src/solve/keysource.ts: whose key pays for an AI request, and what an organization's keys do not allow.
///
/// KEY SOURCE (SolveSettings.keySource):
///  - own: the user's own key, sent from this Mac straight to the Claude API.
///  - org: that organization's shared keys. The request goes to this QuickWB server's proxy (ProtocolAI.swift) with
///    the CSRF, organization, tool and board headers; the session cookie is what authenticates. No key goes there at
///    all: the server takes any `Authorization: Bearer` for an access token, which the proxy refuses.
///
/// WHEN THE ORGANIZATION GOES AWAY: checkKeySource() (run when a board opens) asks the server whether the chosen
/// organization still grants the user any key. If not, the source falls back to the user's own key when there is one,
/// else to none, and it returns a sentence that says so. Until it has answered, or when it could not ask, the
/// organization is taken as usable: the proxy's own refusals then say what is wrong (SolveClient.toSolveError).
///
/// TOOLS: with an organization's keys, what that organization turned off for the user (PoolStatus.tools) is off on
/// every board. boardAi() puts that together with the board's own aiOff.
@MainActor enum KeySources {
    enum OrgSourceStatus: Sendable { case ok, gone, nokeys }

    struct OrgSourceState: Equatable, Sendable {
        var status: OrgSourceStatus
        /// The user's pool there, when it was read.
        var pool: PoolStatus?
    }

    enum Msg {
        static let gone = "You are no longer a member of the organization whose shared keys you chose. Choose another key in the AI settings of your account."
        static let nokeys = "The organization you chose has no shared keys for you any more. Choose another key in the AI settings of your account."
        static let fallbackGone = "You are no longer a member of the organization whose shared keys you chose, so your own key is used."
        static let fallbackNokeys = "The organization you chose has no shared keys for you any more, so your own key is used."
    }

    /// Why a tool is off when only the organization's pooled keys turn it off (the board's own aiOff keeps the caller's wording).
    nonisolated static func poolOff(_ tool: AiTool) -> String {
        switch tool {
        case .solve: return "Your organization has turned Solve off for its shared keys."
        case .handwriting: return "Your organization has turned handwriting to LaTeX off for its shared keys."
        case .annotate: return "Your organization has turned writing on the board off for its shared keys."
        case .figures: return "Your organization has turned LaTeX figures off for its shared keys."
        }
    }

    // MARK: The source

    /// The organization the settings name, or nil for the user's own key.
    nonisolated static func chosenOrg(_ settings: SolveSettings) -> String? {
        guard case .org(let id)? = SolveSettingsStore.sanitizeKeySource(settings.keySource?.rawValue) else { return nil }
        return id
    }

    nonisolated private static func ownKey(_ settings: SolveSettings) -> String { SolveText.trim(settings.apiKey) }

    private static func status(_ orgId: String) -> OrgSourceStatus { SolveSettingsStore.state.orgs[orgId]?.status ?? .ok }

    /// For tests and for code that knows better: what is known of an organization's keys (nil forgets it).
    static func noteOrgSource(_ orgId: String, _ state: OrgSourceState?) {
        if SolveSettingsStore.state.orgs[orgId] != state { SolveSettingsStore.state.orgs[orgId] = state }
    }

    static func forgetOrgSources() { SolveSettingsStore.state.orgs = [:] }

    /// The key source a request uses now: the chosen organization unless it is known to be unusable, then the user's
    /// own key; nil when there is none.
    static func keySourceOf(_ settings: SolveSettings) -> KeySource? {
        if let orgId = chosenOrg(settings), status(orgId) == .ok { return .org(orgId: orgId) }
        let key = ownKey(settings)
        return key.isEmpty ? nil : .own(apiKey: key)
    }

    /// When keySourceOf is nil because the chosen organization went away: why (else nil, and the caller says "add a key").
    static func keySourceProblem(_ settings: SolveSettings) -> String? {
        guard let orgId = chosenOrg(settings), ownKey(settings).isEmpty else { return nil }
        switch status(orgId) {
        case .ok: return nil
        case .gone: return Msg.gone
        case .nokeys: return Msg.nokeys
        }
    }

    /// When the chosen organization went away and the user's own key stands in: a sentence saying so.
    static func fallbackNotice(_ settings: SolveSettings) -> String? {
        guard let orgId = chosenOrg(settings), !ownKey(settings).isEmpty else { return nil }
        switch status(orgId) {
        case .ok: return nil
        case .gone: return Msg.fallbackGone
        case .nokeys: return Msg.fallbackNokeys
        }
    }

    /// Ask the server whether the organization the settings name still grants the user a key, and remember the answer.
    /// A sentence for the user when the source had to change, else nil. When the server cannot be asked, nothing changes.
    static func checkKeySource(_ api: Api, _ settings: SolveSettings) async -> String? {
        guard let orgId = chosenOrg(settings) else { return nil }
        let state: OrgSourceState
        do {
            if try await api.orgs.list().contains(where: { $0.id == orgId && $0.status == .active }) {
                let pool = try await api.keys.pool(orgId)
                state = OrgSourceState(status: pool.keys > 0 ? .ok : .nokeys, pool: pool)
            } else {
                state = OrgSourceState(status: .gone, pool: nil)
            }
        } catch {
            // Not a member (any more). Anything else (offline, a busy server) tells nothing.
            guard let status = (error as? ApiFailure)?.status, status == 403 || status == 404 else { return nil }
            state = OrgSourceState(status: .gone, pool: nil)
        }
        noteOrgSource(orgId, state)
        return keySourceProblem(settings) ?? fallbackNotice(settings)
    }

    /// The AI tools the chosen organization turned off for the user's use of its keys ([] with the own key, or before
    /// the pool was read).
    static func poolDisabledTools(_ settings: SolveSettings) -> [AiTool] {
        guard case .org(let orgId)? = keySourceOf(settings), let pool = SolveSettingsStore.state.orgs[orgId]?.pool else { return [] }
        return AiTool.allCases.filter { !pool.tools.contains($0) }
    }

    /// "$1.20 left today." for a pool: what the user can still spend today (rounded down).
    nonisolated static func poolLeftToday(_ pool: PoolStatus) -> String {
        if !pool.available { return "Nothing left to spend for now." }
        guard let daily = pool.limits.dailyCents else { return "No daily limit." }
        let left = max(0, (daily - pool.spent.day / 10_000).rounded(.down))
        return String(format: "$%.2f left today.", locale: Locale(identifier: "en_US_POSIX"), left / 100)
    }

    // MARK: One board

    /// `aiOff`: BoardRecord.aiOff ([] for a personal or a local board). `latex`: Api.latex, when signed in and the
    /// server can compile. `settings`: the current Solve settings.
    static func boardAi(
        aiOff: [AiTool] = [], latex: ((String) async throws -> Data)? = nil, settings: (@MainActor () -> SolveSettings)? = nil
    ) -> BoardAi {
        BoardAi(aiOff: aiOff, renderLatex: latex, settings: settings ?? { SolveSettingsStore.loadSolveSettings() })
    }

    // MARK: The way out

    nonisolated static let ownBaseURL = URL(string: "https://api.anthropic.com")!

    /// Address of the server's proxy, to which "/v1/messages" is added.
    nonisolated static func proxyBaseURL(_ server: URL) -> URL { Wire(base: server, transport: URLSessionTransport.shared).url("ai") }

    /// Where a request of `route` goes and the headers that are its own (`server` is the QuickWB server's address).
    nonisolated static func clientOptionsFor(_ route: AiRoute, _ server: URL) -> ClaudeOptions {
        switch route.source {
        case .own(let apiKey):
            return ClaudeOptions(baseURL: ownBaseURL, headers: ["authorization": "Bearer \(apiKey)"])
        case .org(let orgId):
            var headers = [Contract.csrfHeader: "1", Contract.aiOrgHeader: orgId, Contract.aiToolHeader: route.tool.rawValue]
            if let board = route.boardId, !board.isEmpty { headers[Contract.aiBoardHeader] = board }
            return ClaudeOptions(baseURL: proxyBaseURL(server), headers: headers)
        }
    }
}

/// What the Solve and handwriting sessions need to know about the board they run on.
@MainActor struct BoardAi {
    fileprivate let aiOff: [AiTool]
    /// POST /api/latex, only when signed in and the server can compile; nil = no figures offered.
    let renderLatex: ((String) async throws -> Data)?
    fileprivate let settings: @MainActor () -> SolveSettings

    /// The board's aiOff plus what the chosen organization's keys do not allow.
    func disabledTools() -> [AiTool] {
        let pooled = KeySources.poolDisabledTools(settings())
        return AiTool.allCases.filter { aiOff.contains($0) || pooled.contains($0) }
    }

    /// Why `tool` is off, when the board's own wording does not fit (it is off for the pooled keys only); else nil.
    func offReason(_ tool: AiTool) -> String? {
        !aiOff.contains(tool) && KeySources.poolDisabledTools(settings()).contains(tool) ? KeySources.poolOff(tool) : nil
    }
}

/// src/solve/availability.ts (the decision itself is Actions.solveBlock).
enum SolveAvailability {
    /// Said when Solve is off for the board and there is no better reason.
    static let solveOffNote = "Solve is turned off for this board."

    /// For Actions.solveOffReason.
    @MainActor static func offReason(_ ai: BoardAi) -> String? {
        ai.disabledTools().contains(.solve) ? ai.offReason(.solve) ?? solveOffNote : nil
    }

    private static let reSolve = SolveText.regex("(?<![A-Za-z0-9_])\(SolveText.anyCase("solve"))(?![A-Za-z0-9_])")

    /// The tooltip of an unavailable Solve button: the reason, named after the tool when it does not say.
    static func solveBlockedTip(_ label: String, _ reason: String) -> String {
        SolveText.matches(reSolve, reason) ? reason : "\(label): \(reason)"
    }
}
