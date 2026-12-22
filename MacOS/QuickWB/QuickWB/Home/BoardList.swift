import Foundation

/// Somebody else, as the home page shows them (a PublicUser and where their picture is).
struct HomePerson: UserIdentity, Equatable, Identifiable {
    var id: String
    var username: String
    /// "" = none set: the username is shown.
    var displayName = ""
    /// Version of the profile picture; 0 = none.
    var avatar = 0
    /// Api.avatarUrl; nil = show the initial.
    var avatarUrl: URL?
}

struct HomeBoard: Equatable, Sendable, Identifiable {
    var id: String
    var name: String
    /// ms since the epoch; 0 when unknown.
    var updatedAt = 0.0
    /// What the caller may do with it. nil: the user's own board (everything).
    var access: BoardAccessInfo?
    /// Whose board it is. nil: the user's own.
    var owner: HomePerson?
    /// The organization it belongs to; nil for a personal board.
    var org: OrgRef?
    /// Anyone but the owner can open it.
    var shared = false
}

/// What the home page shows, worked out without a view (src/home/boardlist.ts): which group a board goes in, the order
/// inside a group, the search, "2 hours ago", and what may be done with a board given the caller's access to it.
///
/// A board of this Mac (signed out) carries none of the sharing fields: it is the user's own, private, and theirs to
/// rename and delete.
enum BoardList {
    enum SortOrder: String, Sendable, CaseIterable { case recent, name }

    static func toSortOrder(_ value: String?) -> SortOrder { value == "name" ? .name : .recent }

    /// The user's own board (they are its owner).
    static func isMine(_ board: HomeBoard) -> Bool { board.access.map { $0.role == .owner } ?? true }
    static func mayManage(_ board: HomeBoard) -> Bool { board.access?.manage ?? true }
    static func viewOnly(_ board: HomeBoard) -> Bool { board.access?.role == .viewer }

    // MARK: groups

    enum GroupKind: String, Sendable { case mine, shared, org }

    struct BoardGroup: Equatable, Sendable, Identifiable {
        /// "mine", "shared" or "org:<id>".
        var key: String
        var kind: GroupKind
        var title: String
        var boards: [HomeBoard]
        var id: String { key }
    }

    static let mineKey = "mine"
    static let sharedKey = "shared"
    static let mineTitle = "My boards"
    static let sharedTitle = "Shared with me"

    /// Where a board is listed. An organization's boards are together, the user's own ones included, when the user is
    /// there as the owner or through the organization. Somebody invited by name to one board of an organization they
    /// are not part of sees it under "Shared with me".
    static func groupKey(_ board: HomeBoard) -> String {
        let via = board.access?.via ?? .owner
        if let org = board.org, via == .org || via == .owner { return "org:\(org.id)" }
        return isMine(board) ? mineKey : sharedKey
    }

    private static func byName(_ a: String, _ b: String, _ locale: Locale) -> Int { OrgText.compare(a, b, base: true, numeric: true, locale: locale) }
    /// `<` of two strings: by code unit.
    private static func byUnit(_ a: String, _ b: String) -> Int { a == b ? 0 : a.utf16.lexicographicallyPrecedes(b.utf16) ? -1 : 1 }

    /// Newest first, or by name ("Lecture 2" before "Lecture 10"). Ties fall back to the other order, then the id.
    static func sortBoards(_ boards: [HomeBoard], _ order: SortOrder, locale: Locale = .current) -> [HomeBoard] {
        OrgText.sorted(boards) { a, b in
            let recent = OrgText.order(b.updatedAt, a.updatedAt)
            if order == .recent, recent != 0 { return recent }
            let name = byName(a.name, b.name, locale)
            return OrgText.first(name, recent, byUnit(a.id, b.id))
        }
    }

    /// The groups in the order they are shown: the user's own boards (always, also when there are none: that is where
    /// a first board is offered), the ones shared with them, then one per organization by name. Groups other than the
    /// first are left out when empty.
    static func groupBoards(_ boards: [HomeBoard], _ order: SortOrder, locale: Locale = .current) -> [BoardGroup] {
        var mine: [HomeBoard] = []
        var shared: [HomeBoard] = []
        var orgs: [String: BoardGroup] = [:]
        for board in sortBoards(boards, order, locale: locale) {
            switch groupKey(board) {
            case mineKey: mine.append(board)
            case sharedKey: shared.append(board)
            case let key:
                let title = OrgText.trim(board.org?.name ?? "")
                orgs[key, default: BoardGroup(key: key, kind: .org, title: title.isEmpty ? "Organization" : title, boards: [])].boards.append(board)
            }
        }
        var groups = [BoardGroup(key: mineKey, kind: .mine, title: mineTitle, boards: mine)]
        if !shared.isEmpty { groups.append(BoardGroup(key: sharedKey, kind: .shared, title: sharedTitle, boards: shared)) }
        return groups + OrgText.sorted(Array(orgs.values)) { OrgText.first(byName($0.title, $1.title, locale), byUnit($0.key, $1.key)) }
    }

    // MARK: search

    /// Lower case, without accents and typographic variants: "Résumé" is found by "resume".
    private static func fold(_ text: String) -> String { OrgText.fold(text.decomposedStringWithCompatibilityMapping) }

    /// The words of a search; [] = no search.
    static func searchTerms(_ query: String) -> [String] { OrgText.words(fold(query)) }

    /// The board's name has every word, in any order.
    static func matchesSearch(_ name: String, _ terms: [String]) -> Bool {
        if terms.isEmpty { return true }
        let name = fold(name)
        return terms.allSatisfy { OrgText.includes(name, $0) }
    }

    // MARK: time

    private static let minute = 60_000.0
    private static let hour = 60 * minute

    private static func plural(_ n: Int, _ unit: String) -> String { "\(n) \(unit)\(n == 1 ? "" : "s") ago" }

    /// When a board was last changed, as people say it: "Just now", "5 minutes ago", "2 hours ago", "Yesterday",
    /// "3 days ago", and the date from a week on (with the year when it is another one). A time in the future (a clock
    /// that is off) reads as now.
    static func relativeTime(_ then: Double, _ now: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard then > 0, then < 8.64e15 else { return "Not edited yet" }
        let ago = max(0, now - then)
        if ago < minute { return "Just now" }
        if ago < hour { return plural(Int(ago / minute), "minute") }
        // Hours only within the same day, then calendar days: "Yesterday" is the day before today, as dates elsewhere say.
        let days = max(0, Format.calendarDays(then, now, timeZone: timeZone))
        if days == 0 { return plural(Int(ago / hour), "hour") }
        if days == 1 { return "Yesterday" }
        if days < 7 { return plural(days, "day") }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let year = { (ms: Double) in calendar.component(.year, from: Date(timeIntervalSince1970: ms / 1000)) }
        return formatted(then, locale, timeZone) { $0.setLocalizedDateFormatFromTemplate(year(then) == year(now) ? "MMMd" : "yMMMd") }
    }

    /// The full date and time, for the tooltip. "" when unknown.
    static func exactTime(_ then: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard then > 0, then < 8.64e15 else { return "" }
        return formatted(then, locale, timeZone) { $0.dateStyle = .medium; $0.timeStyle = .short }
    }

    private static func formatted(_ ms: Double, _ locale: Locale, _ timeZone: TimeZone, _ style: (DateFormatter) -> Void) -> String {
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = timeZone
        style(f)
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    // MARK: actions

    enum CardAction: String, Sendable, CaseIterable { case open, rename, share, duplicate, leave, delete }

    /// What the backend can do beyond the basics.
    struct CardHooks: Equatable, Sendable {
        var share = false
        var duplicate = false
        var leave = false
    }

    /// The actions a card offers, in menu order. Renaming, sharing and deleting need the right to manage the board (its
    /// owner; an organization's admins). Leaving is for people who were invited to the board: an owner deletes it
    /// instead, and access through an organization is not given up board by board.
    static func cardActions(_ board: HomeBoard, _ hooks: CardHooks) -> [CardAction] {
        let manage = mayManage(board)
        return CardAction.allCases.filter {
            switch $0 {
            case .open: true
            case .rename, .delete: manage
            case .share: manage && hooks.share
            case .duplicate: hooks.duplicate
            case .leave: hooks.leave && board.access?.via == .member && !isMine(board)
            }
        }
    }

    /// "Physics copy", then "Physics copy 2", ...: a name no listed board has, within the length limit.
    static func copyName(_ name: String, _ taken: some Sequence<String>) -> String {
        let have = Set(taken.map { Array($0.utf16) })
        let base = OrgText.trim(name)
        func fit(_ suffix: String) -> String { Wire.cut(base, Contract.boardNameMax - suffix.utf16.count) + suffix }
        var candidate = fit(" copy")
        var n = 2
        while have.contains(Array(candidate.utf16)) {
            candidate = fit(" copy \(n)")
            n += 1
        }
        return candidate
    }

    /// A board name from the name of an imported file.
    static func importName(_ fileName: String) -> String {
        let suffix = "." + Constants.fileExtension
        let units = Array(fileName.utf16)
        let base = fileName.lowercased().hasSuffix(suffix) && units.count >= suffix.count
            ? String(decoding: units.dropLast(suffix.count), as: UTF16.self) : fileName
        let name = Wire.cut(OrgText.trim(base), Contract.boardNameMax)
        return name.isEmpty ? "Imported board" : name
    }
}
