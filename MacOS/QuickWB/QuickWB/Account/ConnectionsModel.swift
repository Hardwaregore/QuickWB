import Foundation

/// The part of the Connections section without views or requests (src/account/sections/connections-model.ts): the setup
/// snippets that carry the MCP server's address, checking a new token's name, how a token's scope and last use are said,
/// what an agent can do in plain words, the token list's order, and how an app that connected by signing in is named.
enum ConnectionsModel {
    /// What the snippets say where the secret goes when it is not known (after it was shown once).
    static let secretPlaceholder = Contract.mcpTokenPlaceholder
    /// The name an agent knows this server by: `claude mcp add ... quickwb`.
    static let mcpServerName = "quickwb"
    /// The environment variable the settings-file block reads the token from.
    static let tokenEnv = "QUICKWB_TOKEN"

    private static func onlyHas(_ value: String, _ extra: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { c in
            (0x30...0x39).contains(c) || (0x41...0x5A).contains(c) || (0x61...0x7A).contains(c) || extra.utf8.contains(c)
        }
    }

    /// A word for a POSIX shell: bare when it is plainly safe, otherwise in single quotes.
    static func shellWord(_ value: String) -> String {
        onlyHas(value, "_@%+=:,./-") ? value : "'\(value.replacingOccurrences(of: "'", with: "'\\''", options: .literal))'"
    }

    /// The Claude Code command line that adds this server, with the secret (or the placeholder) filled in.
    static func claudeCommand(_ url: String, _ secret: String?) -> String {
        // The secret is tokenPrefix + base64url and the placeholder plain words in angle brackets: both safe inside
        // double quotes. Anything else is quoted as a whole word.
        let value = "Authorization: Bearer \(secret.flatMap { $0.isEmpty ? nil : $0 } ?? secretPlaceholder)"
        let header = onlyHas(value, "_:. <>-") ? "\"\(value)\"" : shellWord(value)
        return "claude mcp add --transport http \(mcpServerName) \(shellWord(url)) --header \(header)"
    }

    /// The "mcpServers" block of a settings file (.mcp.json and the like). It never holds the secret, not even on the
    /// card that shows it: a project's .mcp.json is meant to be committed, so the header reads ${QUICKWB_TOKEN} from
    /// the environment (Claude Code fills such references in).
    static func mcpJson(_ url: String) -> String {
        """
        {
          "mcpServers": {
            "\(mcpServerName)": {
              "type": "http",
              "url": \(JSONValue.string(url).jsonString()),
              "headers": {
                "Authorization": "Bearer ${\(tokenEnv)}"
              }
            }
          }
        }
        """
    }

    /// What a scope is called on the page.
    static func scopeLabel(_ scope: TokenScope) -> String {
        switch scope {
        case .full: return "Full access"
        case .write: return "Read and write"
        case .read: return "Read only"
        }
    }

    /// One sentence on what a scope allows: the hint under the choice.
    static func scopeHint(_ scope: TokenScope) -> String {
        switch scope {
        case .full:
            return "Everything read and write allows, and the agent can also delete whole boards for good and share them: invite people and make share links. Only for an agent you trust with that."
        case .write: return "The agent can read your boards, make new ones and change what is on them. It cannot delete whole boards or share them."
        case .read: return "The agent can look at your boards but cannot change anything."
        }
    }

    private static let minute = 60_000.0
    private static let hour = 60 * minute

    /// When a token was last used, as a fact in its row: "Never used", "Used just now", "Used 5 minutes ago", "Used 3
    /// hours ago", "Used yesterday", "Used 4 days ago", then "Used 12 March 2026".
    static func lastUsedText(_ lastUsed: Double, _ now: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard lastUsed.isFinite, lastUsed > 0 else { return "Never used" }
        let ago = max(0, now - lastUsed)
        if ago < minute { return "Used just now" }
        if ago < hour {
            let m = Int(ago / minute)
            return "Used \(m) \(m == 1 ? "minute" : "minutes") ago"
        }
        // Hours within the same day, then calendar days.
        let days = max(0, Format.calendarDays(lastUsed, now, timeZone: timeZone))
        if days == 0 {
            let hrs = Int(min(ago / hour, 1e6))
            return "Used \(hrs) \(hrs == 1 ? "hour" : "hours") ago"
        }
        if days == 1 { return "Used yesterday" }
        if days < 30 { return "Used \(days) days ago" }
        return "Used \(Format.formatDay(lastUsed, locale: locale, timeZone: timeZone))"
    }

    /// "Made 12 March 2026" ("" without a date).
    static func createdText(_ createdAt: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        let day = Format.formatDay(createdAt, locale: locale, timeZone: timeZone)
        return day.isEmpty ? "" : "Made \(day)"
    }

    /// The facts under a token's name.
    static func tokenFacts(_ token: AccessToken, _ now: Double) -> String {
        [createdText(token.createdAt), lastUsedText(token.lastUsed, now)].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// What a connected app is called in its row: its own name for itself, which nobody checked.
    static func appName(_ grant: OAuthGrant) -> String {
        let name = grant.clientName.trimmingCharacters(in: jsSpace)
        return name.isEmpty ? "Unnamed app" : name
    }

    /// The facts under a connected app's name: where it signs in from (the part the server does know), when it was
    /// connected and when it last did anything.
    static func appFacts(_ grant: OAuthGrant, _ now: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        let day = Format.formatDay(grant.createdAt, locale: locale, timeZone: timeZone)
        let place = grant.sentTo == "this computer" ? "An app on a computer you used" : grant.sentTo.isEmpty ? "" : "Signs in through \(grant.sentTo)"
        return [place, day.isEmpty ? "" : "Connected \(day)", lastUsedText(grant.lastUsed, now, locale: locale, timeZone: timeZone)]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// By code units, as `<` compares strings on the web.
    private static func before(_ a: String, _ b: String) -> Bool { a.utf16.lexicographicallyPrecedes(b.utf16) }

    /// Connected apps in the order the page lists them: newest first.
    static func sortApps(_ grants: [OAuthGrant]) -> [OAuthGrant] {
        grants.enumerated().sorted { a, b in
            if a.element.createdAt != b.element.createdAt { return a.element.createdAt > b.element.createdAt }
            if a.element.id != b.element.id { return before(a.element.id, b.element.id) }
            return a.offset < b.offset
        }.map(\.element)
    }

    enum NameCheck: Equatable {
        case ok(name: String)
        case refused(reason: String)
    }

    /// What `\s` and trim() take for white space on the web.
    private static let jsSpace = CharacterSet(charactersIn: "\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")
        .union(CharacterSet(charactersIn: "\u{2000}"..."\u{200A}"))

    private static func same(_ name: String) -> String { name.trimmingCharacters(in: jsSpace).lowercased() }

    /// A new token's name: trimmed, inner runs of spaces made one, 1 to tokenNameMax characters, and not the name of
    /// another of the user's tokens (case ignored), so the list tells them apart.
    static func checkTokenName(_ raw: String, _ existing: [AccessToken]) -> NameCheck {
        let name = raw.components(separatedBy: jsSpace).filter { !$0.isEmpty }.joined(separator: " ")
        if name.isEmpty { return .refused(reason: "Give the token a name, such as the program or computer it is for.") }
        if name.utf16.count > Contract.tokenNameMax { return .refused(reason: "Use at most \(Contract.tokenNameMax) characters.") }
        let lower = name.lowercased()
        if existing.contains(where: { same($0.name) == lower }) {
            return .refused(reason: "You already have a token with this name. Choose another so you can tell them apart.")
        }
        return .ok(name: name)
    }

    /// A name to suggest for a new token: "Claude Code", then "Claude Code 2" and so on while taken.
    static func suggestName(_ existing: [AccessToken], base: String = "Claude Code") -> String {
        let taken = Set(existing.map { same($0.name) })
        if !taken.contains(base.lowercased()) { return base }
        var n = 2
        while taken.contains("\(base) \(n)".lowercased()) { n += 1 }
        return "\(base) \(n)"
    }

    struct TokenRoom: Equatable {
        /// True when no more tokens may be made.
        var full: Bool
        var left: Int
        /// A line to show near the limit ("" when there is plenty of room).
        var text: String
    }

    /// How close the user is to maxTokensPerUser.
    static func tokenRoom(_ count: Int, max: Int = Contract.maxTokensPerUser) -> TokenRoom {
        let left = Swift.max(0, max - count)
        if left == 0 {
            return TokenRoom(full: true, left: 0, text: "You have \(max) tokens, the most an account can have. Revoke one you no longer use to make another.")
        }
        return TokenRoom(full: false, left: left, text: left <= 3 ? "You can make \(left) more \(left == 1 ? "token" : "tokens"). An account can have \(max)." : "")
    }

    /// Newest first; tokens made at the same moment by name.
    static func sortTokens(_ tokens: [AccessToken]) -> [AccessToken] {
        tokens.enumerated().sorted { a, b in
            if a.element.createdAt != b.element.createdAt { return a.element.createdAt > b.element.createdAt }
            let byName = a.element.name.localizedCompare(b.element.name)
            if byName != .orderedSame { return byName == .orderedAscending }
            let byId = a.element.id.localizedCompare(b.element.id)
            return byId == .orderedSame ? a.offset < b.offset : byId == .orderedAscending
        }.map(\.element)
    }

    struct ToolText: Equatable, Identifiable {
        let name: String
        /// What the agent can do with it, in plain words.
        let text: String
        /// True for the tools a read-only token cannot use: they change something.
        let changes: Bool
        /// True for the tools only a full-access token can use: deleting a board, sharing it.
        let full: Bool
        var id: String { name }
    }

    private static let toolText = [
        "list_boards": "See the list of your boards and organizations",
        "get_board": "Read what is on a board",
        "render_board": "Look at a board as a picture",
        "export_svg": "Save a board as an SVG drawing",
        "view_asset": "Open the pictures, PDFs and text files on a board",
        "create_board": "Make new boards, also in your organizations",
        "rename_board": "Rename boards",
        "add_elements": "Draw shapes, arrows, text, notes and graphs",
        "update_elements": "Resize, rotate, restyle or rewrite what is on a board",
        "move_elements": "Move things, alone or as a group",
        "duplicate_elements": "Copy things on a board",
        "reorder_elements": "Change what is in front",
        "delete_elements": "Remove things from a board",
        "undo": "Take back its own changes",
        "add_image": "Put pictures and PDFs on a board",
        "render_latex": "Place figures written in LaTeX (TikZ, pgfplots) on a board",
        "delete_board": "Delete whole boards, for good",
        "share_board": "Share boards: invite people, make and remove share links",
    ]

    /// "export_svg" -> "Export svg": for a tool this page has no words for yet.
    private static func plainName(_ name: String) -> String {
        let words = name.split { $0 == "_" || $0 == "-" }.joined(separator: " ").trimmingCharacters(in: jsSpace)
        return words.isEmpty ? name : words.prefix(1).uppercased() + words.dropFirst()
    }

    /// What an agent can do, one line per tool: what reads first, then what changes, then what only a full-access token
    /// can do, each in the server's order.
    static func toolTexts(_ tools: [String] = Contract.mcpTools) -> [ToolText] {
        let all = tools.map {
            ToolText(name: $0, text: toolText[$0] ?? plainName($0), changes: !Contract.mcpReadTools.contains($0), full: Contract.mcpFullTools.contains($0))
        }
        return all.filter { !$0.changes } + all.filter { $0.changes && !$0.full } + all.filter(\.full)
    }
}
