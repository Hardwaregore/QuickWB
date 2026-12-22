import Foundation

enum PeopleSort: String, CaseIterable, Sendable { case storage, name, seen }

enum PersonAction: String, CaseIterable, Sendable {
    case approve, deny
    case makeAdmin = "make-admin"
    case removeAdmin = "remove-admin"
    case quota
    case quotaDefault = "quota-default"
    case signout, ban, unban, delete
}

/// The Admin section's logic without its views (src/account/sections/admin-model.ts): searching and sorting people,
/// how much of their storage each uses, which actions a person's row offers (and why some are not offered), the
/// overview's figures after a change, the sign-up form's validation, and the plain sentences for refusals and for
/// the audit log.
enum AdminModel {
    // MARK: people

    /// Lower case, without accents and surrounding space: "Zoë " finds "zoe".
    static func fold(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        for c in text.decomposedStringWithCompatibilityMapping.unicodeScalars where !(0x300...0x36F).contains(c.value) { out.append(c) }
        return OrgText.trim(String(out).lowercased())
    }

    /// True when every word of `query` is in the person's display name or username.
    static func matchesQuery(_ user: some UserIdentity, _ query: String) -> Bool {
        let words = OrgText.words(OrgText.withoutAt(fold(query)))
        if words.isEmpty { return true }
        let hay = "\(fold(user.displayName)) \(fold(user.username))"
        return words.allSatisfy { OrgText.includes(hay, $0) }
    }

    private static func byName(_ a: AdminUser, _ b: AdminUser, _ locale: Locale) -> Int {
        let by = OrgText.compare(OrgLogic.nameOf(a), OrgLogic.nameOf(b), base: true, numeric: true, locale: locale)
        return by != 0 ? by : OrgText.compare(a.username, b.username, locale: locale)
    }

    /// A sorted copy. `.storage`: most first (who uses the most is the question an admin comes with); `.seen`: most
    /// recent first, never-seen last; `.name`: A to Z. Ties fall back to the name, so the order never jumps.
    static func sortPeople(_ users: [AdminUser], _ sort: PeopleSort, locale: Locale = .current) -> [AdminUser] {
        OrgText.sorted(users) { a, b in
            let by =
                switch sort {
                case .storage: OrgText.order(b.storageBytes, a.storageBytes)
                case .seen: OrgText.order(b.lastSeen, a.lastSeen)
                case .name: 0
                }
            return by != 0 ? by : byName(a, b, locale)
        }
    }

    /// The rows the people list shows.
    static func visiblePeople(_ users: [AdminUser], query: String, sort: PeopleSort, locale: Locale = .current) -> [AdminUser] {
        sortPeople(users.filter { matchesQuery($0, query) }, sort, locale: locale)
    }

    /// "12 people", "3 of 12 people".
    static func peopleCount(_ shown: Int, _ total: Int) -> String {
        let noun = total == 1 ? "person" : "people"
        return shown == total ? "\(total) \(noun)" : "\(shown) of \(total) \(noun)"
    }

    // MARK: storage

    struct StorageUse: Equatable, Sendable {
        var used: Double
        /// The limit that applies: their own, else the server default; nil while the default is not known.
        var limit: Double?
        /// They have a limit of their own.
        var own: Bool
        /// 0...1 of the limit; 1 for a limit of 0 (nothing more fits).
        var ratio: Double
        var level: Format.Level
        /// "182 MB of 2 GB", "182 MB" without a known limit.
        var text: String
        /// For VoiceOver: "182 MB of 2 GB, own limit, 9%".
        var spoken: String
    }

    /// How much of their limit someone uses. A limit of 0 means nothing fits (it is not "no limit").
    static func storageUse(storageBytes: Double, quotaBytes: Double?, _ defaultQuota: Double?) -> StorageUse {
        let used = max(0, storageBytes)
        let own = quotaBytes != nil
        guard let limit = quotaBytes ?? defaultQuota else {
            return StorageUse(used: used, limit: nil, own: own, ratio: 0, level: .ok, text: Format.formatBytes(used), spoken: "\(Format.formatBytes(used)) used")
        }
        let ratio = limit <= 0 ? 1 : min(1, used / limit)
        let whole = Int((ratio * 100).rounded(.down))
        let percent = used > 0 && whole < 1 ? "under 1%" : "\(whole)%"
        let text = "\(Format.formatBytes(used)) of \(Format.formatBytes(limit))"
        return StorageUse(
            used: used, limit: limit, own: own, ratio: ratio, level: used >= limit ? .full : ratio >= 0.85 ? .near : .ok, text: text,
            spoken: "\(text)\(own ? ", own limit" : ""), \(percent)")
    }
    static func storageUse(_ user: AdminUser, _ defaultQuota: Double?) -> StorageUse {
        storageUse(storageBytes: user.storageBytes, quotaBytes: user.quotaBytes, defaultQuota)
    }

    /// The one who stores the most, or nil when nobody stores anything.
    static func biggestUser(_ users: [AdminUser]) -> AdminUser? {
        var top: AdminUser?
        for u in users where u.storageBytes > (top?.storageBytes ?? 0) { top = u }
        return top
    }

    /// A sentence for the overview: who stores the most.
    static func biggestText(_ user: AdminUser?) -> String {
        user.map { "Most: \(OrgLogic.nameOf($0)), \(Format.formatBytes($0.storageBytes))" } ?? "Nothing stored yet"
    }

    // MARK: actions

    struct PersonActions: Equatable, Sendable {
        /// In menu order.
        var actions: [PersonAction]
        /// Why the usual destructive actions are missing (the admin's own row), or "".
        var withheld = ""
    }

    /// What a person's row offers, from their state and the contract's guards: no ban, delete or demotion of oneself
    /// ('self'), none that would leave the server without an active admin ('last_admin'), approve / deny only while
    /// pending and unban only while banned ('wrong_state').
    static func personActions(_ user: AdminUser, _ me: String, _ activeAdmins: Int) -> PersonActions {
        let mine = user.id == me
        if user.status == .pending { return PersonActions(actions: mine ? [] : [.approve, .deny]) }
        let quota: [PersonAction] = user.quotaBytes == nil ? [.quota] : [.quota, .quotaDefault]
        if mine {
            return PersonActions(
                actions: quota,
                withheld: user.role == .admin && activeAdmins <= 1
                    ? "This is you, the only admin. Another admin would have to ban, delete or demote this account; make someone else an admin first."
                    : "This is you. Another admin has to ban, delete or demote this account.")
        }
        if user.status == .banned { return PersonActions(actions: [.unban] + quota + [.delete]) }
        let lastAdmin = user.role == .admin && activeAdmins <= 1
        let role: [PersonAction] = user.role == .admin ? (lastAdmin ? [] : [.removeAdmin]) : [.makeAdmin]
        return PersonActions(
            actions: role + quota + [.signout] + (lastAdmin ? [] : [.ban, .delete]),
            withheld: lastAdmin ? "The only admin cannot be banned, deleted or demoted. Make someone else an admin first." : "")
    }

    static func activeAdminCount(_ users: [AdminUser]) -> Int { users.filter { $0.role == .admin && $0.status == .active }.count }

    /// The server's refusal of an action on `name`, in plain words; nil when the code is not one of the admin guards.
    static func refusalText(_ code: String, _ action: PersonAction, _ name: String) -> String? {
        switch code {
        case "self":
            switch action {
            case .delete: return "You cannot delete your own account here. Use Danger zone in your own account."
            case .ban: return "You cannot ban your own account."
            case .removeAdmin: return "You cannot remove your own admin role."
            default: return "You cannot do that to your own account."
            }
        case "last_admin": return "\(name) is the only admin of this server. Make someone else an admin first."
        case "wrong_state":
            switch action {
            case .approve, .deny: return "\(name) is no longer waiting for approval. The list has been brought up to date."
            case .unban: return "\(name) is not banned any more. The list has been brought up to date."
            default: return "\(name)’s account changed meanwhile. The list has been brought up to date."
            }
        case "not_found": return "\(name)’s account no longer exists."
        case "forbidden": return "You are no longer an admin of this server."
        default: return nil
        }
    }

    // MARK: overview after a change

    /// The overview's figures right after `before` became `after` (nil: the account is gone), until the server's own
    /// figures arrive.
    static func adjustStats(_ stats: ServerStats, _ before: AdminUser, _ after: AdminUser?) -> ServerStats {
        func n(_ u: AdminUser?, _ status: UserStatus) -> Int { u?.status == status ? 1 : 0 }
        var next = stats
        next.users = max(0, stats.users - (after == nil ? 1 : 0))
        next.pending = max(0, stats.pending - n(before, .pending) + n(after, .pending))
        next.banned = max(0, stats.banned - n(before, .banned) + n(after, .banned))
        next.boards = max(0, stats.boards - before.boards + (after?.boards ?? 0))
        next.storageBytes = max(0, stats.storageBytes - before.storageBytes + (after?.storageBytes ?? 0))
        return next
    }

    struct State: Equatable, Sendable {
        var users: [AdminUser]?
        var overview: AdminOverview?
    }

    enum Change: Sendable {
        case users([AdminUser])
        case overview(AdminOverview)
        case settings(ServerSettings)
        case user(AdminUser)
        case removed(userId: String)
    }

    /// The state after one change. A changed or removed person also moves the overview's figures.
    static func reduce(_ state: State, _ change: Change) -> State {
        var next = state
        switch change {
        case .users(let users): next.users = users
        case .overview(let overview): next.overview = overview
        case .settings(let settings): next.overview?.settings = settings
        case .user(let user):
            guard let users = state.users else { return state }
            guard let at = users.firstIndex(where: { $0.id == user.id }) else {
                next.users = [user] + users
                return next
            }
            next.users?[at] = user
            if let stats = state.overview?.stats { next.overview?.stats = adjustStats(stats, users[at], user) }
        case .removed(let userId):
            guard let before = state.users?.first(where: { $0.id == userId }) else { return state }
            next.users?.removeAll { $0.id == userId }
            if let stats = state.overview?.stats { next.overview?.stats = adjustStats(stats, before, nil) }
        }
        return next
    }

    // MARK: sign-up settings

    static func signupLabel(_ mode: SignupMode) -> String {
        switch mode {
        case .open: "Open"
        case .approval: "Requires approval"
        case .closed: "Closed"
        }
    }

    static func signupHint(_ mode: SignupMode) -> String {
        switch mode {
        case .open: "Anyone who can reach this server can create an account and use it at once."
        case .approval: "Anyone can ask for an account, and it works once an admin approves it."
        case .closed: "Nobody can create an account. The accounts that exist keep working."
        }
    }

    enum WholeNumber: Equatable, Sendable {
        case value(Int)
        case invalid(reason: String)
    }

    /// The number of accounts as typed: a whole number, 0 or more.
    static func parseWholeNumber(_ text: String) -> WholeNumber {
        let clean = text.unicodeScalars.filter { !OrgText.isSpace($0) && !",._’'".unicodeScalars.contains($0) }
        if clean.isEmpty { return .invalid(reason: "Enter a number.") }
        if !clean.allSatisfy({ ("0"..."9").contains($0) }) { return .invalid(reason: "Enter a whole number, such as 20.") }
        guard let value = Int(String(String.UnicodeScalarView(clean))), value <= 9_007_199_254_740_991 else { return .invalid(reason: "That number is too large.") }
        return .value(value)
    }

    /// Only what differs from `current`; nil when nothing does.
    static func settingsPatch(_ current: ServerSettings, _ draft: ServerSettings) -> ServerSettingsPatch? {
        let patch = ServerSettingsPatch(
            signup: draft.signup != current.signup ? draft.signup : nil, maxUsers: draft.maxUsers != current.maxUsers ? draft.maxUsers : nil,
            defaultQuotaBytes: draft.defaultQuotaBytes != current.defaultQuotaBytes ? draft.defaultQuotaBytes : nil)
        return patch == ServerSettingsPatch() ? nil : patch
    }

    /// The stored settings in one line, after a save: "Requires approval, up to 30 accounts, 5 GB each."
    static func settingsSummary(_ s: ServerSettings) -> String {
        "\(signupLabel(s.signup)), up to \(Format.count(s.maxUsers, "account", "accounts")), \(Format.formatBytes(s.defaultQuotaBytes)) each."
    }

    // MARK: time

    /// "Today at 14:05", "Yesterday at 9:12", "12 March 2026 at 14:05": when something happened, to the minute.
    static func formatWhen(_ ms: Double, _ now: Double = Format.nowMs, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard ms.isFinite, ms > 0 else { return "" }
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = timeZone
        // One digit where the hour has one ("9:12"), also where the locale's own pattern has two.
        f.dateFormat = (DateFormatter.dateFormat(fromTemplate: "jmm", options: 0, locale: locale) ?? "H:mm")
            .replacingOccurrences(of: "HH", with: "H").replacingOccurrences(of: "hh", with: "h")
        let time = f.string(from: Date(timeIntervalSince1970: ms / 1000))
        switch Format.calendarDays(ms, now, timeZone: timeZone) {
        case 0: return "Today at \(time)"
        case 1: return "Yesterday at \(time)"
        default: return "\(Format.formatDay(ms, locale: locale, timeZone: timeZone)) at \(time)"
        }
    }

    // MARK: the audit log in sentences

    enum AuditKind: String, Sendable { case approve, deny, ban, unban, role, quota, signout, delete, settings, signup, admin, other }

    struct AuditLine: Equatable, Sendable {
        var kind: AuditKind
        var text: String
    }

    private static func digits(_ s: String) -> Double? { !s.isEmpty && s.utf8.allSatisfy { (0x30...0x39).contains($0) } ? Double(s) : nil }

    private static func settingValue(_ key: String, _ value: String) -> String {
        if key == "signup" { return SignupMode(rawValue: value).map { signupLabel($0).lowercased() } ?? value }
        if key == "defaultQuotaBytes", let bytes = digits(value) { return Format.formatBytes(bytes) }
        return value
    }

    /// One audit entry as a sentence: who did what to whom. `nameOf` turns a username into what the page calls that
    /// person (their display name while the account exists).
    static func auditLine(_ entry: AuditEntry, _ nameOf: (String) -> String) -> AuditLine {
        let actor = entry.actor == "server" || entry.actor.isEmpty ? "The server" : nameOf(entry.actor)
        let target = entry.target.isEmpty ? "someone" : nameOf(entry.target)
        let whose = "\(target)’s"
        let detail = entry.detail
        switch entry.action {
        case "user.approve": return AuditLine(kind: .approve, text: "\(actor) approved \(whose) account.")
        case "user.deny": return AuditLine(kind: .deny, text: "\(actor) turned down \(whose) request for an account.")
        case "user.ban": return AuditLine(kind: .ban, text: detail.isEmpty ? "\(actor) banned \(target)." : "\(actor) banned \(target). Reason: “\(detail)”")
        case "user.unban": return AuditLine(kind: .unban, text: "\(actor) unbanned \(target).")
        case "user.role":
            return AuditLine(kind: .role, text: detail == "admin" ? "\(actor) made \(target) an admin." : "\(actor) removed \(target) as an admin.")
        case "user.quota":
            let text =
                if detail == "default" || detail.isEmpty {
                    "\(actor) set \(whose) storage limit back to the server default."
                } else if let bytes = digits(detail) {
                    "\(actor) set \(whose) storage limit to \(Format.formatBytes(bytes))."
                } else {
                    "\(actor) changed \(whose) storage limit."
                }
            return AuditLine(kind: .quota, text: text)
        case "user.signout": return AuditLine(kind: .signout, text: "\(actor) signed \(target) out everywhere.")
        case "user.delete": return AuditLine(kind: .delete, text: "\(actor) deleted \(whose) account.")
        case "user.register_pending": return AuditLine(kind: .signup, text: "\(target) asked for an account.")
        case "admin.first": return AuditLine(kind: .admin, text: "\(target) made the first account on this server and became its admin.")
        case "admin.listed": return AuditLine(kind: .admin, text: "\(target) became an admin because the server’s list of admins names them.")
        case "settings.update":
            let name =
                switch entry.target {
                case "signup": "sign-up"
                case "maxUsers": "the account limit"
                case "defaultQuotaBytes": "the default storage per person"
                default: entry.target
                }
            let sides = detail.components(separatedBy: " -> ")
            if sides.count >= 2 {
                return AuditLine(
                    kind: .settings, text: "\(actor) set \(name) to \(settingValue(entry.target, sides[1])) (it was \(settingValue(entry.target, sides[0]))).")
            }
            return AuditLine(kind: .settings, text: "\(actor) changed \(name).")
        default:
            let who = entry.target.isEmpty ? "" : ", \(target)"
            return AuditLine(kind: .other, text: "\(actor): \(entry.action)\(who)\(detail.isEmpty ? "" : " (\(detail))").")
        }
    }
}
