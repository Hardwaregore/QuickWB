import Foundation

/// Which view a window shows: src/home/route.ts. A route is written the way the web app writes it in the
/// address (`#home`, `#account/security`, `#board/<id>`, `#s/<token>`), so links work in both.
///
/// A share link's token is only ever in memory: `rememberView` and window restoration never store it.
enum Route: Hashable, Codable, Sendable {
    case home
    /// `section`: the part of the account page that is open, e.g. "security" or "organizations/<id>".
    case account(section: String?)
    /// `id` nil: the board opened last.
    case board(id: String?)
    /// `token` is "" when the address holds nothing a link could be (it then opens as a dead link).
    case share(token: String)

    static let viewKey = "quickwb.view"
    static let account = Route.account(section: nil)

    var isAccount: Bool { if case .account = self { return true } else { return false } }
    var isBoard: Bool { if case .board = self { return true } else { return false } }

    // MARK: the hash

    /// Tokens are base64url (43 characters today). Messengers and mail programs often glue punctuation to a
    /// link, so only the leading run of token characters counts; "" when that is no token.
    static func shareToken(_ rest: String) -> String {
        let text = (rest.removingPercentEncoding ?? rest).trimmingCharacters(in: jsSpace)
        let run = String(decoding: text.utf8.prefix(while: Contract.isWordByte), as: UTF8.self)
        return (16...200).contains(run.utf8.count) ? run : ""
    }

    static func parseHash(_ hash: String) -> Route? {
        if let token = hash.after(Contract.linkUrlPrefix) { return .share(token: shareToken(token)) }
        if hash == "#home" { return .home }
        if hash == "#account" { return .account }
        if let section = hash.after("#account/") {
            // Anything else after #account/ still opens the account page.
            return .account(section: isAccountSection(section) ? section : nil)
        }
        if hash == "#board" { return .board(id: nil) }
        guard let id = hash.after("#board/"), Contract.isId(id) else { return nil }
        return .board(id: id)
    }

    static func hashFor(_ route: Route) -> String {
        switch route {
        case .home: return "#home"
        case .share(let token): return Contract.linkUrlPrefix + token
        case .account(let section): return section.map { isAccountSection($0) ? "#account/\($0)" : "#account" } ?? "#account"
        case .board(let id): return id.map { Contract.isId($0) ? "#board/\($0)" : "#board" } ?? "#board"
        }
    }

    /// A section of the account page and up to three more parts below it.
    private static func isAccountSection(_ s: String) -> Bool {
        let parts = s.split(separator: "/", omittingEmptySubsequences: false)
        guard (1...4).contains(parts.count), parts.allSatisfy({ Contract.isId(String($0)) }) else { return false }
        return parts[0].utf8.count <= 64
    }

    private static let jsSpace = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))

    // MARK: links

    /// What a pasted or opened link leads to.
    enum Link: Equatable, Sendable {
        case route(Route)
        /// A link of another QuickWB server: this app is signed in to `server` only.
        case otherServer(String)
        case notALink
    }

    /// Reads `https://<server>/#board/<id>`, `quickwb://board/<id>`, `quickwb://s/<token>` or a bare `#...`.
    static func parseLink(_ text: String, server: URL) -> Link {
        let text = text.trimmingCharacters(in: jsSpace.union(CharacterSet(charactersIn: "<>\"'")))
        if text.hasPrefix("#") { return parseHash(text).map(Link.route) ?? .notALink }
        guard let colon = text.firstIndex(of: ":") else { return .notALink }
        switch text[..<colon].lowercased() {
        case "quickwb":
            let rest = text[text.index(after: colon)...].drop { $0 == "/" || $0 == "#" }
            // A browser adds the slash of an empty path.
            let clean = rest.hasSuffix("/") ? rest.dropLast() : rest
            return parseHash("#" + clean).map(Link.route) ?? .notALink
        case "http", "https":
            guard let mark = text.firstIndex(of: "#"), let route = parseHash(String(text[mark...])),
                  let url = URL(string: String(text[..<mark])), let host = url.host() else { return .notALink }
            return sameServer(url, server) ? .route(route) : .otherServer(host)
        default: return .notALink
        }
    }

    static func sameServer(_ a: URL, _ b: URL) -> Bool {
        func port(_ u: URL) -> Int { u.port ?? (u.scheme?.lowercased() == "http" ? 80 : 443) }
        guard let x = a.host()?.lowercased(), let y = b.host()?.lowercased(), x == y else { return false }
        // The same server may be reached with and without TLS (its own ports then differ).
        return port(a) == port(b) || (a.port == nil && b.port == nil)
    }

    /// The link to give to somebody with a browser (or this app).
    func webLink(server: URL) -> URL? {
        var base = server.absoluteString
        if let mark = base.firstIndex(of: "#") { base = String(base[..<mark]) }
        return URL(string: (base.hasSuffix("/") ? base : base + "/") + Route.hashFor(self))
    }

    // MARK: the view to come back to

    struct ViewMemory: Equatable, Sendable {
        var route: Route?
        var theme: ThemeName?
    }

    /// What `rememberView` stored; anything else reads as nothing.
    static func parseMemory(_ raw: String?) -> ViewMemory {
        guard let raw, let v = try? JSONValue(parsing: raw) else { return ViewMemory() }
        let theme = v["theme"]?.stringValue.flatMap(ThemeName.init(rawValue:))
        switch v["view"]?.stringValue {
        case "home": return ViewMemory(route: .home, theme: theme)
        case "board":
            let id = v["id"]?.stringValue
            return ViewMemory(route: .board(id: id.flatMap { Contract.isId($0) ? $0 : nil }), theme: theme)
        default: return ViewMemory(route: nil, theme: theme)
        }
    }

    /// The view and theme of the window used last.
    static func recall() -> ViewMemory { parseMemory(LocalStorage.string(viewKey)) }

    /// A share link's token is never stored. The account page is not a place to come back to by itself: the app
    /// then opens on the home page.
    static func rememberView(_ route: Route, _ theme: ThemeName) {
        let value: JSONValue
        switch route {
        case .share: return
        case .board(let id?): value = ["view": "board", "id": .string(id), "theme": .string(theme.rawValue)]
        case .board(nil): value = ["view": "board", "theme": .string(theme.rawValue)]
        case .home, .account: value = ["view": "home", "theme": .string(theme.rawValue)]
        }
        LocalStorage.setJSON(value, viewKey)
    }

    static func startRoute(_ hash: String, _ session: String?, _ local: String?) -> Route {
        parseHash(hash) ?? parseMemory(session).route ?? parseMemory(local).route ?? .home
    }

    /// Where a new window opens when nothing names a view.
    static func currentStartRoute() -> Route { recall().route ?? .home }

    /// The local board to open: the one the address names (nothing else will do), else the one remembered. With
    /// `lost` (a session that ended or a server that does not answer) the address may still name a board of the
    /// account: it is then only preferred, and another board is opened when this Mac has no such one.
    static func localTarget(_ named: Route?, _ remembered: Route?, _ lost: Bool) -> (boardId: String?, remembered: String?) {
        func id(_ route: Route?) -> String? { if case .board(let id)? = route { return id } else { return nil } }
        return lost ? (nil, id(named) ?? id(remembered)) : (id(named), id(remembered))
    }
}

private extension String {
    /// The rest after `prefix`, or nil when the text does not start with it.
    /// Compared by code units: a combining mark after the prefix does not hide it.
    func after(_ prefix: String) -> String? {
        utf8.starts(with: prefix.utf8) ? String(decoding: utf8.dropFirst(prefix.utf8.count), as: UTF8.self) : nil
    }
}
