import Foundation

/// Where on the account page the route points: `#account/<section>/<more...>` (src/account/page/paths.ts). The first
/// part names the section; what follows belongs to that section (an organization's id, a tab). The first section needs
/// no name: it is plain `#account`.
struct AccountPath: Equatable, Hashable, Sendable {
    /// The section's id; nil = the first section.
    var section: String?
    /// What is below the section; [] for the section itself.
    var rest: [String] = []

    static let root = AccountPath()

    init(section: String? = nil, rest: [String] = []) { self.section = section; self.rest = rest }

    /// The path a route names, or nil when it is not the account page's.
    init?(_ route: Route?) {
        guard case .account(let named)? = route else { return nil }
        let parts = (named ?? "").split(separator: "/").map(String.init)
        self.init(section: parts.first, rest: Array(parts.dropFirst()))
    }

    /// The route of this path. `first` is the id of the first section: it is left out when nothing follows it, so the
    /// page's plain address stays `#account`.
    func route(first: String? = nil) -> Route {
        guard let section, !(section == first && rest.isEmpty) else { return .account }
        return .account(section: ([section] + rest).joined(separator: "/"))
    }

    // The web app's names, for hashes.
    static func pathOfHash(_ hash: String) -> AccountPath? { AccountPath(Route.parseHash(hash)) }
    static func hashOfPath(_ path: AccountPath, _ first: String? = nil) -> String { Route.hashFor(path.route(first: first)) }
}

enum AccountPaths {
    /// Sections as the sidebar lists them: group by group, in registry order inside a group; no empty groups.
    static func groupSections<T>(_ sections: [T], _ group: (T) -> SectionGroup) -> [[T]] {
        SectionGroup.allCases.map { g in sections.filter { group($0) == g } }.filter { !$0.isEmpty }
    }

    /// The section a path opens: the one it names, else the first one the sidebar lists. `known` is false when the
    /// path names a section that is not there (not for this user, or mistyped): the address is then corrected to the
    /// first section's. An unlisted section opens only by its name.
    static func resolveSection<T>(_ sections: [T], _ id: String?, _ idOf: (T) -> String, _ unlisted: (T) -> Bool) -> (section: T?, known: Bool) {
        let named = id.flatMap { id in sections.first { idOf($0) == id } }
        return (named ?? sections.first { !unlisted($0) }, id == nil || named != nil)
    }
}
