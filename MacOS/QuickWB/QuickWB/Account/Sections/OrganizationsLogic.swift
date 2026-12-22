import Foundation

/// The tabs of one organization, in the order they are shown.
enum OrgTab: String, CaseIterable, Sendable {
    case members, access, ai, keys, settings

    var label: String {
        switch self {
        case .members: "Members"
        case .access: "Access"
        case .ai: "AI tools"
        case .keys: "Shared API keys"
        case .settings: "Settings"
        }
    }
}

/// What the section shows, read from the path after "organizations" (<orgId>/<tab>[/<userId>]).
enum OrgPlace: Equatable, Sendable {
    case list
    case org(orgId: String, tab: OrgTab)
    case member(orgId: String, userId: String)
}

struct OrgRights: Equatable, Sendable {
    var rename: Bool
    var policy: Bool
    var invite: Bool
    /// Invite admins (not only members).
    var inviteAdmins: Bool
    var leave: Bool
    /// Why leaving is not offered, or "" when it is.
    var leaveReason: String
}

struct MemberRights: Equatable, Sendable {
    /// Switch between member and admin.
    var role: Bool
    /// Hand the organization over to them.
    var makeOwner: Bool
    /// Make themselves the owner: an admin on their own page while the owner's account is banned.
    var takeOver: Bool
    /// Their access to the boards (only matters for plain members: admins manage every board).
    var access: Bool
    var ai: Bool
    /// Remove them, or take back their invitation.
    var remove: Bool
    var leave: Bool
    /// Whether their page has anything to change: the row opens it.
    var any: Bool { role || makeOwner || takeOver || access || ai || remove }
}

/// What was being done when something failed: the same code can mean different things.
enum OrgAction: Sendable { case load, create, invite, lookup, answer, change, remove, leave, rename, policy, delete }

/// The logic of the Organizations section without its views (src/account/sections/org-logic.ts): where the address
/// points, who may do what (mirroring server/orgs.ts, so controls the server would refuse are never shown), the
/// words for roles, access and AI tools, sorting and filtering members, checking a name before it is sent, the
/// sentences for failures, and the small steps that keep an OrgDetail up to date after a change.
enum OrgLogic {
    // MARK: places

    /// The place a path names; anything unknown falls back to the nearest place that makes sense.
    static func placeOf(_ path: [String]) -> OrgPlace {
        guard let orgId = path.first, Contract.isId(orgId) else { return .list }
        let tab = path.count > 1 ? OrgTab(rawValue: path[1]) : nil
        if tab == .members, path.count > 2, Contract.isId(path[2]) { return .member(orgId: orgId, userId: path[2]) }
        return .org(orgId: orgId, tab: tab ?? .members)
    }

    /// The path of a place. The first tab is left out.
    static func pathOf(_ place: OrgPlace) -> [String] {
        switch place {
        case .list: []
        case .member(let orgId, let userId): [orgId, OrgTab.members.rawValue, userId]
        case .org(let orgId, let tab): tab == OrgTab.allCases[0] ? [orgId] : [orgId, tab.rawValue]
        }
    }

    // MARK: words

    static func roleLabel(_ role: OrgRole) -> String {
        switch role {
        case .owner: "Owner"
        case .admin: "Admin"
        case .member: "Member"
        }
    }

    enum RoleTone: String, Sendable { case strong, accent, neutral }

    /// Badge tone of a role: the owner is the one that matters most.
    static func roleTone(_ role: OrgRole) -> RoleTone { role == .owner ? .strong : role == .admin ? .accent : .neutral }

    /// What to call someone: their display name, else their username.
    static func nameOf(_ user: some UserIdentity) -> String {
        let shown = OrgText.trim(user.displayName)
        return shown.isEmpty ? user.username : shown
    }

    static func defaultAccessLabel(_ access: OrgPolicy.DefaultAccess) -> String {
        switch access {
        case .noAccess: "No access"
        case .view: "Can view"
        case .edit: "Can edit"
        }
    }

    /// One sentence: what the organization's default access means for its members.
    static func defaultAccessConsequence(_ access: OrgPolicy.DefaultAccess) -> String {
        switch access {
        case .noAccess: "Members see only the boards they own or that are shared with them by name."
        case .view: "Members can open every board of the organization, but only look."
        case .edit: "Members can open and change every board of the organization."
        }
    }

    static func createBoardsConsequence(_ on: Bool) -> String {
        on
            ? "Members can make new boards in the organization and move their own boards into it."
            : "Only admins and the owner can add boards to the organization."
    }

    static func outsideSharingConsequence(_ on: Bool) -> String {
        on
            ? "Boards can also be shared by name or by link with people who are not members."
            : "Only members can open its boards. Links and people from outside stop working until this is turned back on."
    }

    /// The choices for one member's access, with the organization's default spelled out.
    static func accessOptions(_ policy: OrgPolicy) -> [(value: MemberAccess, label: String)] {
        [
            (.default, "Organization default (\(defaultAccessLabel(policy.defaultAccess).lowercased()))"),
            (.noAccess, "No access"), (.view, "Can view"), (.edit, "Can edit"),
        ]
    }

    enum Effective: String, Sendable {
        case manage
        case noAccess = "none"
        case view, edit
    }

    private static func effective(_ access: MemberAccess, _ policy: OrgPolicy) -> Effective {
        switch access {
        case .noAccess: .noAccess
        case .view: .view
        case .edit: .edit
        case .default:
            switch policy.defaultAccess {
            case .noAccess: .noAccess
            case .view: .view
            case .edit: .edit
            }
        }
    }

    /// What a member can do with the organization's boards, all rules applied (admins and the owner manage them all).
    static func effectiveAccess(_ role: OrgRole, _ access: MemberAccess, _ policy: OrgPolicy) -> Effective {
        role != .member ? .manage : effective(access, policy)
    }

    enum Who: String, Sendable { case them, you }

    /// A short fact for a member's row: their access to the organization's boards.
    static func accessFact(_ role: OrgRole, _ access: MemberAccess, _ policy: OrgPolicy, _ who: Who = .them) -> String {
        let words =
            switch effectiveAccess(role, access, policy) {
            case .manage: "Manages all boards"
            case .noAccess: "No board access"
            case .view: "Can view boards"
            case .edit: "Can edit boards"
            }
        return role == .member && access != .default ? "\(words) (set for \(who.rawValue))" : words
    }
    static func accessFact(_ member: OrgMember, _ policy: OrgPolicy, _ who: Who = .them) -> String { accessFact(member.role, member.access, policy, who) }

    /// One sentence under a member's access control: what the chosen value means.
    static func accessConsequence(_ access: MemberAccess, _ policy: OrgPolicy) -> String {
        let lead = access == .default ? "Follows the organization’s setting. " : ""
        let what =
            switch effective(access, policy) {
            case .noAccess: "They see only the organization’s boards that are shared with them by name."
            case .view: "They can open every board of the organization, but only look."
            case .edit, .manage: "They can open and change every board of the organization."
            }
        return "\(lead)\(what) A board’s own sharing can still give them more."
    }

    // MARK: AI tools

    static func aiToolInfo(_ tool: AiTool) -> (label: String, hint: String) {
        switch tool {
        case .solve: ("Solve", "Claude answers what is highlighted on a board.")
        case .handwriting: ("Turn handwriting into LaTeX", "Claude reads selected pen strokes and writes them as math.")
        case .annotate: ("Solve writing and drawing on the board", "Solve may put answers beside each problem and draw marks on the board.")
        case .figures: ("LaTeX figures", "Solve may add graphs and diagrams made with LaTeX.")
        }
    }

    /// Whether the organization has a tool on (a tool it never mentions is on).
    static func toolOn(_ ai: AiSwitches, _ tool: AiTool) -> Bool { ai[tool] != false }
    static func toolOn(_ policy: OrgPolicy, _ tool: AiTool) -> Bool { toolOn(policy.ai, tool) }

    enum ToolState: String, CaseIterable, Sendable { case `default`, on, off }

    /// A member's own switch for a tool: 'default' follows the organization.
    static func memberToolState(_ ai: AiSwitches, _ tool: AiTool) -> ToolState { ai[tool].map { $0 ? .on : .off } ?? .default }

    /// The member's switches with one tool changed ('default' removes it).
    static func withToolState(_ ai: AiSwitches, _ tool: AiTool, _ state: ToolState) -> AiSwitches {
        var out = ai
        out[tool] = state == .default ? nil : state == .on
        return out
    }

    /// The organization's AI switches with one tool changed. A tool turned on is stored as on (explicit).
    static func withPolicyTool(_ policy: OrgPolicy, _ tool: AiTool, _ on: Bool) -> OrgPolicy {
        var out = policy
        out.ai[tool] = on
        return out
    }

    /// Whether the tool is on for the member, their switch winning over the organization's.
    static func toolOnFor(_ ai: AiSwitches, _ policy: OrgPolicy, _ tool: AiTool) -> Bool { ai[tool] ?? toolOn(policy, tool) }

    /// A short fact for a member's row when their AI tools differ from the organization's; nil when they do not.
    static func aiFact(_ ai: AiSwitches, _ policy: OrgPolicy, _ who: Who = .them) -> String? {
        let differ = AiTool.allCases.filter { ai[$0] != nil && ai[$0] != toolOn(policy, $0) }
        if differ.isEmpty { return nil }
        let off = differ.filter { !toolOnFor(ai, policy, $0) }.count
        let on = differ.count - off
        let parts = [off > 0 ? "\(off) off" : "", on > 0 ? "\(on) on" : ""].filter { !$0.isEmpty }
        return "AI tools: \(parts.joined(separator: ", ")) for \(who.rawValue)"
    }

    /// What a member's AI switches apply to, on their own page or on yours.
    static func aiScope(_ who: Who = .them) -> String {
        let own = who == .you ? "Your own key on your" : "Their own key on their"
        return "For \(who.rawValue) on the organization’s boards and with its shared API keys. \(own) personal boards is not affected."
    }

    // MARK: rights

    static func orgRights(_ role: OrgRole) -> OrgRights {
        let admin = role == .owner || role == .admin
        return OrgRights(
            rename: admin, policy: admin, invite: admin, inviteAdmins: role == .owner, leave: role != .owner,
            leaveReason: role == .owner
                ? "You own this organization, so you cannot leave it. Make another member the owner first, or delete the organization." : "")
    }

    /// What `me` may do to `target` in an organization; the same rules as server/orgs.ts.
    static func memberRights(userId: String, role myRole: OrgRole, ownerBanned: Bool = false, _ target: OrgMember) -> MemberRights {
        let mine = target.user.id == userId
        let owner = myRole == .owner
        let admin = owner || myRole == .admin
        let settings = admin && (owner || mine || target.role == .member)
        let active = target.status == .active
        return MemberRights(
            role: owner && target.role != .owner,
            makeOwner: owner && target.role != .owner && active,
            takeOver: mine && myRole == .admin && ownerBanned && active,
            access: settings && target.role == .member && active,
            ai: settings && active,
            remove: !mine && target.role != .owner && admin && (target.role == .member || owner),
            leave: mine && target.role != .owner)
    }

    // MARK: lists

    private static func rank(_ role: OrgRole) -> Int { role == .owner ? 0 : role == .admin ? 1 : 2 }

    private static func byName(_ a: PublicUser, _ b: PublicUser, _ locale: Locale) -> Int {
        let by = OrgText.compare(nameOf(a), nameOf(b), base: true, locale: locale)
        return by != 0 ? by : OrgText.compare(a.username, b.username, locale: locale)
    }

    /// Active members (owner, admins, members; by name inside a role) and invitations (newest first).
    static func groupMembers(_ members: [OrgMember], locale: Locale = .current) -> (active: [OrgMember], invited: [OrgMember]) {
        let active = OrgText.sorted(members.filter { $0.status == .active }) { a, b in
            a.role == b.role ? byName(a.user, b.user, locale) : rank(a.role) - rank(b.role)
        }
        let invited = OrgText.sorted(members.filter { $0.status == .invited }) { a, b in
            a.joinedAt == b.joinedAt ? byName(a.user, b.user, locale) : OrgText.order(b.joinedAt, a.joinedAt)
        }
        return (active, invited)
    }

    /// Members whose name or username contains the query (case and accents ignored).
    static func filterMembers(_ members: [OrgMember], _ query: String) -> [OrgMember] {
        let q = OrgText.fold(OrgText.withoutAt(OrgText.trim(query)))
        if q.isEmpty { return members }
        return members.filter { OrgText.includes(OrgText.fold($0.user.username), q) || OrgText.includes(OrgText.fold($0.user.displayName), q) }
    }

    /// From this many members on, the list gets a filter field.
    static let filterFrom = 9

    /// The user's organizations and invitations, by name.
    static func splitOrgs(_ orgs: [OrgSummary], locale: Locale = .current) -> (invitations: [OrgSummary], memberships: [OrgSummary]) {
        let sorted = OrgText.sorted(orgs) { a, b in
            let by = OrgText.compare(a.name, b.name, base: true, locale: locale)
            return by != 0 ? by : OrgText.compare(a.id, b.id, locale: locale)
        }
        return (sorted.filter { $0.status == .invited }, sorted.filter { $0.status == .active })
    }

    // MARK: input

    enum Checked: Equatable, Sendable {
        case ok(String)
        case refused(String)
    }

    /// An organization's name as the server will store it, or why it cannot be one.
    static func checkOrgName(_ value: String) -> Checked {
        let name = OrgText.words(value.precomposedStringWithCanonicalMapping).joined(separator: " ")
        if name.isEmpty { return .refused("Give the organization a name.") }
        if name.utf16.count > Contract.orgNameMax { return .refused("Use at most \(Contract.orgNameMax) characters.") }
        if Contract.hasNameControl(name) { return .refused("The name has a character that cannot be used.") }
        return .ok(name)
    }

    /// A username as typed ("@Ada ") made into the one to look up, or why it cannot be one.
    static func checkUsername(_ value: String) -> Checked {
        let username = OrgText.withoutAt(OrgText.trim(value)).lowercased()
        if username.isEmpty { return .refused("Type the username of the person to invite.") }
        if !Contract.isUsername(username) { return .refused("A username is 3 to 32 letters, digits, dots, dashes or underscores.") }
        return .ok(username)
    }

    // MARK: errors

    /// A plain sentence for a failure, worded for what the user was doing.
    static func orgErrorText(_ error: Error, _ action: OrgAction) -> String {
        guard let failure = error as? ApiFailure else { return Api.errorText(error) }
        switch failure.code {
        case "not_ready": return "They need to sign in once before they can be invited."
        case "already_member": return "They are already in this organization, or already invited."
        case "user_not_found": return "There is no account with that username."
        case "forbidden": return "Your role in this organization does not allow that."
        case "owner":
            return action == .leave
                ? "The owner cannot leave. Make another member the owner first."
                : "The owner cannot be removed or demoted. They can hand the organization over first."
        case "wrong_state": return "Only someone who has accepted the invitation can become the owner."
        case "not_found":
            switch action {
            case .lookup: return "There is no account with that username."
            case .answer: return "This invitation is no longer there. It may have been taken back."
            case .change, .remove: return "That person is no longer in the organization."
            default: return "This organization is no longer there, or you are no longer in it."
            }
        default: return Api.errorText(error)
        }
    }

    /// Whether a failure means the organization is gone for the user (so its page should say so, not offer a retry).
    static func orgGone(_ error: Error) -> Bool { (error as? ApiFailure)?.code == "not_found" }

    // MARK: state

    /// The detail with one member replaced (or added, for a new invitation).
    static func withMember(_ detail: OrgDetail, _ member: OrgMember) -> OrgDetail {
        var next = detail
        if let at = next.members.firstIndex(where: { $0.user.id == member.user.id }) { next.members[at] = member } else { next.members.append(member) }
        return recount(next)
    }

    static func withoutMember(_ detail: OrgDetail, _ userId: String) -> OrgDetail {
        var next = detail
        next.members.removeAll { $0.user.id == userId }
        return recount(next)
    }

    /// The summary's member count follows the list when the caller can see the whole list.
    private static func recount(_ detail: OrgDetail) -> OrgDetail {
        let active = detail.members.filter { $0.status == .active }.count
        guard active > 0 else { return detail }
        var next = detail
        next.org.members = active
        return next
    }

    static func findMember(_ detail: OrgDetail, _ userId: String) -> OrgMember? { detail.members.first { $0.user.id == userId } }
}

/// Runs writes one after another, so that two quick changes reach the server in the order they were made and each
/// one's rollback sees the state before it (`serial` of org-logic.ts). Work that has begun is not cancelled with the
/// view that asked for it.
@MainActor final class OrgWrites {
    private var tail: Task<Void, Never>?

    func callAsFunction<T: Sendable>(_ work: @escaping @MainActor () async throws -> T) async throws -> T {
        let before = tail
        let mine = Task { @MainActor in
            await before?.value
            return try await work()
        }
        tail = Task { _ = await mine.result }
        return try await mine.value
    }
}
