import Foundation

/// The decisions of a board's Share dialog without its views (src/collab/share-logic.ts): the words for roles and
/// access, the sentences for the server's refusals, the order people are listed in, the username field's states while
/// a name is looked up, and the dialog's copy of BoardSharing after each change (so that a change shows at once and a
/// refused one is taken back exactly).
enum ShareLogic {
    // MARK: words

    static func roleLabel(_ role: ShareRole) -> String { role == .editor ? "Can edit" : "Can view" }

    /// The choices of a role control, the usual one first.
    static let roleOptions: [ShareRole] = [.editor, .viewer]

    static func roleLabel(_ role: BoardRole) -> String {
        switch role {
        case .owner: return "Owner"
        case .editor: return roleLabel(ShareRole.editor)
        case .viewer: return roleLabel(ShareRole.viewer)
        }
    }

    /// What a share link lets anyone do, as the row's title.
    static func linkTitle(_ role: ShareRole) -> String {
        role == .editor ? "Anyone with the link can edit" : "Anyone with the link can view"
    }

    /// "1 person", "3 people".
    static func people(_ n: Int) -> String { n == 1 ? "1 person" : "\(n) people" }

    /// What is known about a link, as the line under its title: how many people with an account became members through
    /// it (nothing about none, since anyone may have opened it without joining), when it was last opened and when it was made.
    static func linkDetail(_ link: BoardLink, joined: Int, now: Double) -> String {
        [
            joined > 0 ? "\(people(joined)) joined through it" : nil,
            link.openedAt.map { $0 > 0 ? "Last opened \(Format.formatAgo($0, now))" : "Not opened yet" },
            link.createdAt > 0 ? "Made \(Format.formatAgo(link.createdAt, now))" : nil,
        ].compactMap(\.self).joined(separator: " · ")
    }

    /// What to call someone: their display name, else their username.
    static func nameOf(_ user: some UserIdentity) -> String {
        let shown = OrgText.trim(user.displayName)
        return shown.isEmpty ? user.username : shown
    }

    /// "Ada's" / "your": whose storage a guest's files count against.
    static func storageOwner(_ owner: PublicUser, _ meId: String) -> String { owner.id == meId ? "your" : "\(nameOf(owner))’s" }

    /// The sentence under the links: what a link means for the board, said plainly.
    static func linksNote(_ owner: PublicUser, _ meId: String) -> String {
        "Anyone with an edit link can change the board without an account. Files they add count against \(storageOwner(owner, meId)) storage."
    }

    static func accessWords(_ access: OrgPolicy.DefaultAccess) -> String {
        switch access {
        case .noAccess: return "no access"
        case .view: return "can view"
        case .edit: return "can edit"
        }
    }

    /// The label of an organization member's access to this board; `fallback` is what `.default` comes to.
    static func accessLabel(_ access: MemberAccess, _ fallback: OrgPolicy.DefaultAccess) -> String {
        switch access {
        case .default: return "Default (\(accessWords(fallback)))"
        case .noAccess: return "No access"
        case .view: return "Can view"
        case .edit: return "Can edit"
        }
    }

    static let accessOrder: [MemberAccess] = [.default, .noAccess, .view, .edit]

    /// What someone who cannot manage the board may do with it.
    static func youCanText(_ role: BoardRole) -> String {
        switch role {
        case .owner: return "You own this board."
        case .editor: return "You can edit this board."
        case .viewer: return "You can view this board, but not change it."
        }
    }

    /// How someone who cannot manage the board got access to it.
    static func viaText(_ via: BoardAccessInfo.Via, _ org: OrgRef?) -> String {
        switch via {
        case .owner: return "It is your board."
        case .member: return "You were added to it, by name or through a link."
        case .org:
            return org.map { "You have it through \($0.name). Ask an admin of the organization to change your access." }
                ?? "You have it through an organization."
        case .link: return "You opened it with a link."
        }
    }

    /// Only someone added to the board itself can leave it; access through an organization is the organization's to change.
    static func canLeave(_ via: BoardAccessInfo.Via) -> Bool { via == .member }

    // MARK: errors

    enum Action: String, CaseIterable, Sendable { case load, lookup, invite, role, remove, leave, link, unlink, move, access }

    /// A sentence for the user about a refused or failed change.
    static func shareErrorText(_ error: Error?, _ action: Action) -> String {
        guard let e = error as? ApiFailure else { return "Something went wrong. Try again." }
        switch e.code {
        case "not_ready": return "They need to sign in once before they can be invited."
        case "already_member": return action == .invite ? "They already have access to this board." : Api.errorText(e)
        case "user_not_found": return "No one with that username."
        case "forbidden":
            if action == .invite || action == .link { return "This board’s organization does not allow sharing with people outside it." }
            if action == .move { return e.message.isEmpty ? "You cannot move this board there." : e.message }
            return "You do not have permission to do that."
        case "limit":
            if action == .invite { return "A board can have at most \(Contract.maxBoardMembers) people. Remove someone first." }
            if action == .link { return "A board can have at most \(Contract.maxBoardLinks) links. Delete one first." }
            return e.message.isEmpty ? "This board has reached a limit." : e.message
        case "rate_limited":
            if action == .invite { return "Too many invitations in a short time. Wait a minute and try again." }
            if action == .lookup { return "Too many names looked up in a short time. Wait a moment and try again." }
            return "Too many changes in a short time. Wait a moment and try again."
        case "not_found":
            switch action {
            case .load: return "This board is not available any more, or you no longer have access to it."
            case .lookup: return "No one with that username."
            case .role, .remove: return "They no longer have access to this board."
            case .unlink: return "That link is already gone."
            case .move: return "That organization is not available any more."
            case .access: return "They are no longer in the organization."
            case .invite, .leave, .link: return "This board is not available any more."
            }
        case "network": return "Cannot reach the server. Check your connection and try again."
        default: return Api.errorText(e)
        }
    }

    /// A refusal after which the dialog's copy of who has access is probably out of date.
    static func isStale(_ error: Error) -> Bool {
        guard let code = (error as? ApiFailure)?.code else { return false }
        return code == "not_found" || code == "already_member"
    }

    // MARK: order

    private static func compareNames(_ a: PublicUser, _ b: PublicUser, _ locale: Locale) -> Int {
        let byName = OrgText.compare(nameOf(a), nameOf(b), base: true, locale: locale)
        return byName != 0 ? byName : OrgText.order(a.username, b.username)
    }

    /// Members by name (display name, then username), so a person is found where the eye expects them.
    static func sortMembers(_ members: [BoardMember], locale: Locale = .current) -> [BoardMember] {
        OrgText.sorted(members) { compareNames($0.user, $1.user, locale) }
    }

    /// Links: edit links first (they matter more), then the oldest first.
    static func sortLinks(_ links: [BoardLink]) -> [BoardLink] {
        OrgText.sorted(links) { a, b in a.role == b.role ? OrgText.order(a.createdAt, b.createdAt) : a.role == .editor ? -1 : 1 }
    }

    // MARK: the dialog's copy of BoardSharing

    static func withMember(_ s: BoardSharing, _ member: BoardMember) -> BoardSharing {
        var s = s
        s.members.removeAll { $0.user.id == member.user.id }
        s.members.append(member)
        return s
    }

    static func withRole(_ s: BoardSharing, _ userId: String, _ role: ShareRole) -> BoardSharing {
        var s = s
        for i in s.members.indices where s.members[i].user.id == userId { s.members[i].role = role }
        return s
    }

    static func withoutMember(_ s: BoardSharing, _ userId: String) -> BoardSharing {
        var s = s
        s.members.removeAll { $0.user.id == userId }
        return s
    }

    static func withLink(_ s: BoardSharing, _ link: BoardLink) -> BoardSharing {
        var s = s
        s.links.removeAll { $0.id == link.id }
        s.links.append(link)
        return s
    }

    /// A deleted link takes the people who joined through it along, unless they keep their access.
    static func withoutLink(_ s: BoardSharing, _ linkId: String, _ keepMembers: Bool) -> BoardSharing {
        var s = s
        s.links.removeAll { $0.id == linkId }
        if !keepMembers { s.members.removeAll { $0.viaLink == linkId } }
        return s
    }

    static func withOverride(_ s: BoardSharing, _ user: PublicUser, _ access: MemberAccess) -> BoardSharing {
        var s = s
        s.overrides.removeAll { $0.user.id == user.id }
        if access != .default { s.overrides.append(BoardSharing.Override(user: user, access: access)) }
        return s
    }

    static func overrideOf(_ s: BoardSharing, _ userId: String) -> MemberAccess {
        s.overrides.first { $0.user.id == userId }?.access ?? .default
    }

    /// How many members joined through the link (and would go with it).
    static func joinedThrough(_ s: BoardSharing, _ linkId: String) -> Int { s.members.filter { $0.viaLink == linkId }.count }

    /// Whether anyone but the owner can open the board (the server's rule, apart from access tokens).
    static func isShared(_ s: BoardSharing, _ org: OrgRef?) -> Bool { !s.members.isEmpty || !s.links.isEmpty || org != nil }

    /// True once a private board got its first member, link or organization: say once that it now saves live.
    static func becameShared(_ wasShared: Bool, _ s: BoardSharing, _ org: OrgRef?) -> Bool { !wasShared && isShared(s, org) }

    static let liveNotice = "This board is shared now, so it saves live for everyone on it."

    // MARK: the username field

    /// Wait this long after the last key before looking a name up.
    static let lookupDelayMs = 350.0

    struct InviteContext: Equatable, Sendable {
        var meId: String
        var ownerId: String
        var members: [BoardMember]
    }

    enum InviteState: Equatable, Sendable {
        case empty
        /// Allowed characters but too short to be a username yet: say nothing.
        case typing(String)
        case invalid(String)
        /// Waiting for the pause after typing, or for the server's answer.
        case pending(String)
        case found(String, PublicUser)
        case `self`(String, PublicUser)
        case owner(String, PublicUser)
        case member(String, PublicUser, ShareRole)
        case missing(String)
        case failed(String, message: String)

        /// What is in the field, as a username ("" when it is empty).
        var name: String {
            switch self {
            case .empty: return ""
            case .typing(let name), .invalid(let name), .pending(let name), .missing(let name), .failed(let name, _): return name
            case .found(let name, _), .`self`(let name, _), .owner(let name, _), .member(let name, _, _): return name
            }
        }

        var kind: String {
            switch self {
            case .empty: return "empty"
            case .typing: return "typing"
            case .invalid: return "invalid"
            case .pending: return "pending"
            case .found: return "found"
            case .`self`: return "self"
            case .owner: return "owner"
            case .member: return "member"
            case .missing: return "missing"
            case .failed: return "failed"
            }
        }
    }

    /// What was typed, as a username: without spaces around it or a leading "@".
    static func cleanUsername(_ text: String) -> String { OrgText.withoutAt(OrgText.trim(text)) }

    /// The state right after the text changed.
    static func inviteTyped(_ text: String) -> InviteState {
        let name = cleanUsername(text)
        if name.isEmpty { return .empty }
        if Contract.isUsername(name) { return .pending(name) }
        let allowed = name.utf8.allSatisfy { Contract.isWordByte($0) || $0 == 0x2E }
        return allowed && name.utf8.count < 3 ? .typing(name) : .invalid(name)
    }

    private static func classify(_ name: String, _ user: PublicUser, _ ctx: InviteContext) -> InviteState {
        if user.id == ctx.meId { return .`self`(name, user) }
        if user.id == ctx.ownerId { return .owner(name, user) }
        if let member = ctx.members.first(where: { $0.user.id == user.id }) { return .member(name, user, member.role) }
        return .found(name, user)
    }

    /// The lookup of `name` answered. An answer for a name that is no longer in the field (the user kept typing)
    /// changes nothing.
    static func inviteAnswered(_ state: InviteState, _ name: String, _ answer: Result<PublicUser, any Error>, _ ctx: InviteContext) -> InviteState {
        guard case .pending(let typed) = state, typed.lowercased() == name.lowercased() else { return state }
        switch answer {
        case .success(let user): return classify(typed, user, ctx)
        case .failure(let error):
            let code = (error as? ApiFailure)?.code
            if code == "user_not_found" || code == "not_found" { return .missing(typed) }
            return .failed(typed, message: shareErrorText(error, .lookup))
        }
    }

    /// After the members changed (someone was invited or removed): the person in the field may have moved between found
    /// and member.
    static func inviteRecheck(_ state: InviteState, _ ctx: InviteContext) -> InviteState {
        switch state {
        case .found(let name, let user), .member(let name, let user, _), .`self`(let name, let user), .owner(let name, let user):
            return classify(name, user, ctx)
        default: return state
        }
    }

    /// The field needs a lookup of this name (after the pause).
    static func needsLookup(_ state: InviteState) -> String? { if case .pending(let name) = state { return name } else { return nil } }

    /// Invite can be pressed: a person was found, or the name is still being looked up (the server decides).
    static func canInvite(_ state: InviteState) -> Bool {
        switch state {
        case .found, .pending, .failed: return true
        default: return false
        }
    }

    enum InviteNote: Equatable, Sendable {
        case quiet(String)
        case problem(String)
        case person(PublicUser, String)
    }

    /// What the line under the username field says, or nil for nothing.
    static func inviteNote(_ state: InviteState) -> InviteNote? {
        switch state {
        case .empty, .typing: return nil
        case .invalid: return .problem("Usernames have 3 to 32 letters, digits, dots, dashes or underscores.")
        case .pending: return .quiet("Looking for them…")
        case .found(_, let user): return .person(user, "@\(user.username)")
        case .`self`(_, let user): return .person(user, "That is you.")
        case .owner(_, let user): return .person(user, "They own this board.")
        case .member(_, let user, let role): return .person(user, "Already \(role == .editor ? "can edit" : "can view").")
        case .missing: return .problem("No one with that username.")
        case .failed(_, let message): return .problem(message)
        }
    }

    // MARK: organizations

    /// Organizations the board could be moved into: active memberships, by name. Where the caller is a plain member,
    /// only those whose rules let members add boards (as server/orgs.ts mayAddBoards); one whose rules are not known
    /// yet (`policyOf` nil) is left out until they are.
    static func moveTargets(_ orgs: [OrgSummary], _ current: OrgRef?, locale: Locale = .current, _ policyOf: (String) -> OrgPolicy?) -> [OrgSummary] {
        let open = orgs.filter { $0.status == .active && $0.id != current?.id && ($0.role != .member || policyOf($0.id)?.membersCreateBoards == true) }
        return OrgText.sorted(open) { OrgText.compare($0.name, $1.name, base: true, locale: locale) }
    }

    /// The button that moves the board: into `target`, or (nil) out of `current`.
    static func moveLabel(_ target: OrgRef?, _ current: OrgRef?) -> String {
        if let target { return "Move to \(target.name)" }
        return current.map { "Take out of \($0.name)" } ?? "Keep as a personal board"
    }

    private static func defaultWords(_ access: OrgPolicy.DefaultAccess) -> String {
        switch access {
        case .edit: return "unless set otherwise, they can edit it"
        case .view: return "unless set otherwise, they can view it"
        case .noAccess: return "by default that is none"
        }
    }

    /// One sentence (two at most) on what a move changes. `policy` is the target organization's, when known;
    /// `outside` = the board has members or links.
    static func moveSentence(_ target: OrgRef?, _ current: OrgRef?, _ policy: OrgPolicy?, _ outside: Bool) -> String {
        guard let target else {
            return current.map {
                "Members of \($0.name) lose the access the organization gave them. People you added yourself keep theirs, and the board still belongs to you."
            } ?? ""
        }
        let access = policy.map { " (\(defaultWords($0.defaultAccess)))" } ?? ""
        let base = "Members of \(target.name) get the access its settings give them\(access). The board still belongs to you and counts against your storage."
        guard let policy, !policy.outsideSharing, outside else { return base }
        return "\(base) \(target.name) does not allow sharing outside it, so links and people outside it lose access while the board is there."
    }

    struct ExceptionRow: Equatable, Sendable, Identifiable {
        var user: PublicUser
        /// This board's exception for them (`.default` = none set).
        var access: MemberAccess
        /// What `.default` comes to for them: their own organization-wide access, else the organization's default.
        var fallback: OrgPolicy.DefaultAccess
        var id: String { user.id }
    }

    /// The organization's members whose access to this board can be set: active plain members other than the board's
    /// owner (the owner and the organization's admins always edit and manage it).
    static func exceptionRows(_ detail: OrgDetail, _ s: BoardSharing, _ ownerId: String, locale: Locale = .current) -> [ExceptionRow] {
        let rows = detail.members.filter { $0.status == .active && $0.role == .member && $0.user.id != ownerId }.map { m -> ExceptionRow in
            let fallback: OrgPolicy.DefaultAccess
            switch m.access {
            case .default: fallback = detail.policy.defaultAccess
            case .noAccess: fallback = .noAccess
            case .view: fallback = .view
            case .edit: fallback = .edit
            }
            return ExceptionRow(user: m.user, access: overrideOf(s, m.user.id), fallback: fallback)
        }
        return OrgText.sorted(rows) { compareNames($0.user, $1.user, locale) }
    }

    /// Show a filter above the exceptions from this many rows.
    static let exceptionFilterFrom = 8

    /// Rows whose name or username contains the query (case and accents ignored).
    static func filterRows(_ rows: [ExceptionRow], _ query: String) -> [ExceptionRow] {
        let q = OrgText.fold(OrgText.withoutAt(OrgText.trim(query)))
        if q.isEmpty { return rows }
        return rows.filter { OrgText.includes(OrgText.fold(nameOf($0.user)), q) || OrgText.includes(OrgText.fold($0.user.username), q) }
    }

    /// Whether the caller may set exceptions: the board's owner, or an admin of its organization.
    static func mayEditExceptions(_ detail: OrgDetail?, _ meId: String, _ ownerId: String) -> Bool {
        guard let detail else { return false }
        return meId == ownerId || detail.org.role == .owner || detail.org.role == .admin
    }

    /// Members who are kept but open nothing while the organization forbids outside sharing.
    static func pausedMembers(_ s: BoardSharing, _ detail: OrgDetail?) -> Set<String> {
        guard !s.outsideSharing, let detail else { return [] }
        let inside = Set(detail.members.filter { $0.status == .active }.map(\.user.id))
        return Set(s.members.map(\.user.id).filter { !inside.contains($0) })
    }
}
