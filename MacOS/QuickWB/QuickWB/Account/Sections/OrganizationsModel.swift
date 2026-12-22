import Foundation
import Observation

/// What the pages of the Organizations section know and do (src/account/sections/org-model.ts, org-list.ts,
/// org-page.ts, and the actions of org-members.ts, org-policy.ts and org-settings.ts). The views only draw it.

/// Names of organizations seen since the app was opened, so a page can show the right title before its detail arrives.
@MainActor enum OrgNames { static var seen: [String: String] = [:] }

extension Kit.Work {
    /// `run` for a caller that waits for the end: a question is asked first, and only what follows is busy.
    func during(_ body: @escaping @MainActor () async -> Void) async {
        guard !busy else { return }
        await withCheckedContinuation { done in
            run {
                await body()
                done.resume()
            }
        }
    }
}

// MARK: - the list

/// An invitation waiting for the user's answer.
@MainActor @Observable final class OrgInvitation: Identifiable {
    private(set) var org: OrgSummary
    let accepting = Kit.Work()
    let declining = Kit.Work()
    fileprivate(set) var problem = ""

    init(_ org: OrgSummary) { self.org = org }
    nonisolated var id: ObjectIdentifier { ObjectIdentifier(self) }
    fileprivate func update(_ next: OrgSummary) { if next != org { org = next } }
}

/// The first page: invitations, the organizations the user is in, and the form that makes one.
@MainActor @Observable final class OrgList {
    let ctx: SectionContext
    let orgs: Kit.Loader<[OrgSummary]>
    /// "You joined Maths club.", above the lists.
    let said = Kit.Status()

    private(set) var isCreating = false
    var name = "" { didSet { if name != oldValue { nameProblem = ""; typed() } } }
    private(set) var nameProblem = ""
    let creating = Kit.Work()
    @ObservationIgnored private var asked: [String: OrgInvitation] = [:]

    init(_ ctx: SectionContext) {
        self.ctx = ctx
        let api = ctx.api
        orgs = Kit.Loader(failed: ctx.failed) {
            let orgs = try await api.orgs.list()
            for org in orgs { OrgNames.seen[org.id] = org.name }
            return orgs
        }
        Task { await orgs.reload() }
    }

    func invitation(_ org: OrgSummary) -> OrgInvitation {
        if let known = asked[org.id] {
            known.update(org)
            return known
        }
        let made = OrgInvitation(org)
        asked[org.id] = made
        return made
    }

    func open(_ org: OrgSummary) { ctx.open("organizations", [org.id]) }

    // MARK: new organization

    func openForm() {
        isCreating = true
        typed()
    }

    func closeForm() {
        isCreating = false
        name = ""
        nameProblem = ""
        typed()
    }

    private func typed() {
        ctx.dirty("org-create", isCreating && !OrgText.trim(name).isEmpty)
        // Escape closes the form while nothing is typed; after that it leaves the page, which asks.
        ctx.onEscape = isCreating && name.isEmpty ? { [weak self] in self?.closeForm() } : nil
    }

    func create() async {
        switch OrgLogic.checkOrgName(name) {
        case .refused(let reason): nameProblem = reason
        case .ok(let name):
            do {
                let org = try await ctx.api.orgs.create(name)
                OrgNames.seen[org.id] = org.name
                ctx.dirty("org-create", false)
                ctx.open("organizations", [org.id])
            } catch {
                if !ctx.failed(error) { nameProblem = OrgLogic.orgErrorText(error, .create) }
            }
        }
    }

    // MARK: answering an invitation

    func accept(_ invitation: OrgInvitation) async {
        let org = invitation.org
        invitation.problem = ""
        do {
            _ = try await ctx.api.orgs.accept(org.id)
            await answered(org, "You joined \(org.name).")
        } catch {
            if !ctx.failed(error) { invitation.problem = OrgLogic.orgErrorText(error, .answer) }
        }
    }

    func decline(_ invitation: OrgInvitation) async {
        let org = invitation.org
        guard await ctx.confirm(
            title: "Decline the invitation to \(org.name)?", message: "To join later, someone in the organization has to invite you again.",
            confirmLabel: "Decline invitation")
        else { return }
        invitation.problem = ""
        await invitation.declining.during { [self] in
            do {
                try await ctx.api.orgs.decline(org.id)
                await answered(org, "Declined the invitation to \(org.name).")
            } catch {
                if !ctx.failed(error) { invitation.problem = OrgLogic.orgErrorText(error, .answer) }
            }
        }
    }

    private func answered(_ org: OrgSummary, _ text: String) async {
        said.say(text, .ok, stay: true)
        await orgs.reload()
        asked[org.id] = nil
    }
}

// MARK: - one organization

/// A change to a member that applies at once.
enum OrgMemberEdit: Equatable, Sendable {
    case role(OrgRole)
    case access(MemberAccess)
    case tool(AiTool, OrgLogic.ToolState)

    func applied(to member: OrgMember) -> OrgMember {
        var next = member
        switch self {
        case .role(let role): next.role = role
        case .access(let access): next.access = access
        case .tool(let tool, let state): next.ai = OrgLogic.withToolState(member.ai, tool, state)
        }
        return next
    }

    /// Built from the newest answer, so two quick changes to the AI tools do not undo each other.
    func request(_ latest: OrgMember) -> OrgMemberChange {
        switch self {
        case .role(let role): OrgMemberChange(role: role)
        case .access(let access): OrgMemberChange(access: access)
        case .tool: OrgMemberChange(ai: applied(to: latest).ai)
        }
    }
}

/// One open organization: the detail last answered by the server, who the caller is in it, and every change to it. The
/// page makes one per visit, and a new one when the caller's own role changes.
///
/// Changes are sent one after another. Controls that apply at once show `policy` and `shown(_:)`, the server's answer
/// with the changes still on their way: a change that is refused falls out of them again by itself.
@MainActor @Observable final class OrgModel {
    let ctx: SectionContext
    let orgId: String
    let meId: String
    private(set) var detail: OrgDetail
    /// Called after every set(), with the new detail and the one before.
    @ObservationIgnored var onSet: ((OrgDetail, OrgDetail) -> Void)?
    /// Shows another tab of this organization.
    @ObservationIgnored var showTab: (OrgTab) -> Void = { _ in }

    private var policyChanges: [(id: Int, change: @Sendable (OrgPolicy) -> OrgPolicy)] = []
    private var memberChanges: [(id: Int, userId: String, edit: OrgMemberEdit)] = []
    @ObservationIgnored private var changeId = 0
    @ObservationIgnored private var alive = true
    @ObservationIgnored let write = OrgWrites()

    // What each card says beside its controls.
    let accessStatus = Kit.Status()
    let aiStatus = Kit.Status()
    let roleStatus = Kit.Status()
    let ownerStatus = Kit.Status()
    let memberAccessStatus = Kit.Status()
    let memberAiStatus = Kit.Status()
    let removeStatus = Kit.Status()
    let leaveStatus = Kit.Status()
    let deleteStatus = Kit.Status()
    let handingOver = Kit.Work()
    let removing = Kit.Work()
    let leaving = Kit.Work()
    let deleting = Kit.Work()

    /// The find box of the Members tab.
    var memberQuery = ""
    @ObservationIgnored private(set) lazy var invite = OrgInvite(self)
    @ObservationIgnored private(set) lazy var rename = OrgRename(self)
    @ObservationIgnored private var keysMade: OrgKeys?
    /// The Shared API keys tab, from when it is first shown.
    var keys: OrgKeys {
        if let keysMade { return keysMade }
        let made = OrgKeys(ctx, orgId: orgId, manages: OrgLogic.orgRights(role).policy)
        keysMade = made
        return made
    }

    init(_ ctx: SectionContext, _ detail: OrgDetail) {
        self.ctx = ctx
        self.detail = detail
        orgId = detail.org.id
        meId = ctx.user.id
        OrgNames.seen[orgId] = detail.org.name
    }

    func dispose() {
        alive = false
        onSet = nil
        keysMade?.dispose()
        ctx.dirty("org-name", false)
    }

    /// The caller's role (from the summary: always there, unlike their row in `members`).
    var role: OrgRole { detail.org.role }
    /// The caller's own row, when the list has it.
    var me: OrgMember? { member(meId) }
    func member(_ userId: String) -> OrgMember? { OrgLogic.findMember(detail, userId) }
    func rights(_ target: OrgMember) -> MemberRights { OrgLogic.memberRights(userId: meId, role: role, ownerBanned: detail.ownerBanned, target) }

    /// The policy with the changes that are on their way.
    var policy: OrgPolicy { policyChanges.reduce(detail.policy) { $1.change($0) } }
    /// A member with the changes that are on their way.
    func shown(_ member: OrgMember) -> OrgMember {
        memberChanges.reduce(member) { $1.userId == member.user.id ? $1.edit.applied(to: $0) : $0 }
    }

    /// Take the server's newer answer.
    func set(_ next: OrgDetail) {
        guard alive else { return }
        let previous = detail
        detail = next
        OrgNames.seen[orgId] = next.org.name
        onSet?(next, previous)
    }

    /// Ask the server again (after a change whose answer is not a whole detail).
    func reload() async throws { set(try await ctx.api.orgs.get(orgId)) }

    func openMember(_ userId: String) { ctx.open("organizations", OrgLogic.pathOf(.member(orgId: orgId, userId: userId))) }
    func openMembers() { ctx.open("organizations", OrgLogic.pathOf(.org(orgId: orgId, tab: .members))) }
    func openList() { ctx.open("organizations") }

    // MARK: the policy

    func changePolicy(_ status: Kit.Status, _ change: @escaping @Sendable (OrgPolicy) -> OrgPolicy) async {
        changeId += 1
        let id = changeId
        policyChanges.append((id, change))
        status.say("Saving…")
        do {
            // Taken before the next change is sent: that one is built from it.
            try await write { [self] in
                let next = try await ctx.api.orgs.update(orgId, policy: change(detail.policy))
                policyChanges.removeAll { $0.id == id }
                set(next)
            }
            status.say("Saved", .ok)
        } catch {
            policyChanges.removeAll { $0.id == id }
            if !ctx.failed(error) { status.say(OrgLogic.orgErrorText(error, .policy), .problem) }
        }
    }

    // MARK: a member

    func change(_ member: OrgMember, _ edit: OrgMemberEdit, _ status: Kit.Status) async {
        changeId += 1
        let id = changeId, userId = member.user.id
        memberChanges.append((id, userId, edit))
        status.say("Saving…")
        do {
            try await write { [self] in
                let answer = try await ctx.api.orgs.updateMember(orgId, userId, edit.request(self.member(userId) ?? member))
                memberChanges.removeAll { $0.id == id }
                set(OrgLogic.withMember(detail, answer))
            }
            status.say("Saved", .ok)
        } catch {
            memberChanges.removeAll { $0.id == id }
            if !ctx.failed(error) { status.say(OrgLogic.orgErrorText(error, .change), .problem) }
        }
    }

    /// The owner hands the organization to `member`.
    func handOver(_ member: OrgMember) async {
        let name = OrgLogic.nameOf(member.user), org = detail.org.name
        guard await ctx.confirm(
            title: "Make \(name) the owner?",
            message: "\(name) becomes the owner of \(org) and you become an admin. Only the owner can change roles, add admins and delete the organization, so only \(name) can undo this.",
            confirmLabel: "Make owner", danger: true)
        else { return }
        await makeOwner(member, roleStatus, "\(name) is now the owner of \(org).")
    }

    /// An admin (`me`, the caller's own row) takes the organization over from an owner whose account is suspended.
    func takeOver(_ me: OrgMember) async {
        let org = detail.org.name
        guard await ctx.confirm(
            title: "Become the owner of \(org)?",
            message: "The owner’s account is suspended, so nobody can change roles, add admins or delete \(org). You become its owner, and the old owner becomes an admin.",
            confirmLabel: "Take over", danger: true)
        else { return }
        await makeOwner(me, ownerStatus, "You are now the owner of \(org).")
    }

    private func makeOwner(_ member: OrgMember, _ status: Kit.Status, _ done: String) async {
        await handingOver.during { [self] in
            status.say("Saving…")
            do {
                _ = try await write { [self] in try await ctx.api.orgs.updateMember(orgId, member.user.id, OrgMemberChange(role: .owner)) }
            } catch {
                if !ctx.failed(error) { status.say(OrgLogic.orgErrorText(error, .change), .problem) }
                return
            }
            status.say("")
            ctx.toast(done)
            // The caller's own role changed too: the page is drawn again for it.
            do { try await reload() } catch { if !ctx.failed(error) { openMembers() } }
        }
    }

    /// Removes a member, or takes an invitation back.
    func remove(_ member: OrgMember) async {
        let name = OrgLogic.nameOf(member.user), org = detail.org.name, invited = member.status == .invited
        let ok =
            invited
            ? await ctx.confirm(
                title: "Take back the invitation to \(name)?", message: "\(name) can no longer join \(org) with it. You can invite them again later.",
                confirmLabel: "Take back invitation", danger: true)
            : await ctx.confirm(
                title: "Remove \(name) from \(org)?",
                message: "They lose access to the organization’s boards and shared API keys. The boards they own leave the organization with them and become their personal boards again, and the API keys they shared with it are deleted.",
                confirmLabel: "Remove member", danger: true, typed: member.user.username)
        guard ok else { return }
        await removing.during { [self] in
            do {
                try await write { [self] in
                    try await ctx.api.orgs.removeMember(orgId, member.user.id)
                    set(OrgLogic.withoutMember(detail, member.user.id))
                }
                ctx.toast(invited ? "Took back the invitation to \(name)." : "Removed \(name) from \(org).")
                openMembers()
            } catch {
                if !ctx.failed(error) { removeStatus.say(OrgLogic.orgErrorText(error, .remove), .problem) }
            }
        }
    }

    // MARK: leaving and deleting

    func leave() async {
        let org = detail.org.name
        guard await ctx.confirm(
            title: "Leave \(org)?",
            message: "You lose access to its boards and shared API keys. The boards you own leave the organization with you and become your personal boards again, and the API keys you shared with it are deleted. To come back, someone has to invite you again.",
            confirmLabel: "Leave organization", danger: true)
        else { return }
        await leaving.during { [self] in
            do {
                try await write { [self] in try await ctx.api.orgs.removeMember(orgId, meId) }
                ctx.dirty("org-name", false)
                ctx.toast("You left \(org).")
                openList()
            } catch {
                if !ctx.failed(error) { leaveStatus.say(OrgLogic.orgErrorText(error, .leave), .problem) }
            }
        }
    }

    func delete() async {
        let org = detail.org.name
        guard await ctx.confirm(
            title: "Delete \(org)?",
            message: "Its boards go back to the people who own them, as personal boards. Its shared API keys are deleted, and its members lose access to the boards they do not own. This cannot be undone.",
            confirmLabel: "Delete organization", danger: true, typed: org)
        else { return }
        await deleting.during { [self] in
            do {
                try await write { [self] in try await ctx.api.orgs.remove(orgId) }
                ctx.dirty("org-name", false)
                ctx.toast("Deleted \(org).")
                openList()
            } catch {
                if !ctx.failed(error) { deleteStatus.say(OrgLogic.orgErrorText(error, .delete), .problem) }
            }
        }
    }
}

// MARK: - inviting

/// Invite by username: look the person up, show who it is, then send the invitation.
@MainActor @Observable final class OrgInvite {
    @ObservationIgnored private weak var model: OrgModel?
    private let ctx: SectionContext
    var username = "" { didSet { if username != oldValue { problem = ""; found = nil } } }
    var role = OrgRole.member
    private(set) var problem = ""
    /// Who "Find" found, before the invitation is sent.
    private(set) var found: PublicUser?
    let status = Kit.Status()
    let finding = Kit.Work()
    let sending = Kit.Work()

    init(_ model: OrgModel) {
        self.model = model
        ctx = model.ctx
    }

    var mayPickRole: Bool { model.map { OrgLogic.orgRights($0.role).inviteAdmins } ?? false }
    var sentRole: OrgRole { mayPickRole ? role : .member }

    func find() async {
        guard let model, found == nil else { return }
        status.say("")
        let name: String
        switch OrgLogic.checkUsername(username) {
        case .refused(let reason):
            problem = reason
            return
        case .ok(let checked): name = checked
        }
        if name == ctx.user.username.lowercased() {
            problem = "That is you."
            return
        }
        if let already = model.detail.members.first(where: { $0.user.username.lowercased() == name }) {
            problem = already.status == .invited ? "They are already invited." : "They are already a member."
            return
        }
        let asked = username
        do {
            let user = try await ctx.api.lookupUser(name)
            // Something else was typed meanwhile.
            if username == asked { found = user }
        } catch {
            if !ctx.failed(error), username == asked { problem = OrgLogic.orgErrorText(error, .lookup) }
        }
    }

    func cancel() { found = nil }

    func send() async {
        guard let model, let user = found else { return }
        let role = sentRole
        do {
            try await model.write { [ctx, model] in
                let member = try await ctx.api.orgs.invite(model.orgId, user.username, role)
                model.set(OrgLogic.withMember(model.detail, member))
            }
            username = ""
            found = nil
            self.role = .member
            status.say("Invited \(OrgLogic.nameOf(user)). They see the invitation the next time they open QuickWB.", .ok, stay: true)
        } catch {
            if ctx.failed(error) { return }
            found = nil
            problem = OrgLogic.orgErrorText(error, .invite)
        }
    }
}

// MARK: - renaming

@MainActor @Observable final class OrgRename {
    @ObservationIgnored private weak var model: OrgModel?
    private let ctx: SectionContext
    var name: String { didSet { if name != oldValue { problem = ""; sync() } } }
    private(set) var problem = ""
    let status = Kit.Status()
    let saving = Kit.Work()

    init(_ model: OrgModel) {
        self.model = model
        ctx = model.ctx
        name = model.detail.org.name
    }

    var changed: Bool {
        guard let stored = model?.detail.org.name else { return false }
        if case .ok(let checked) = OrgLogic.checkOrgName(name) { return checked != stored }
        return OrgText.trim(name) != stored
    }
    private func sync() { ctx.dirty("org-name", changed) }

    /// Renamed elsewhere: shown unless something is being typed.
    func detailChanged(_ next: OrgDetail, _ previous: OrgDetail) {
        if next.org.name != previous.org.name, OrgText.trim(name) == previous.org.name { name = next.org.name }
        sync()
    }

    func save() async {
        guard let model, changed else { return }
        switch OrgLogic.checkOrgName(name) {
        case .refused(let reason): problem = reason
        case .ok(let checked):
            do {
                try await model.write { [self, model] in
                    let detail = try await ctx.api.orgs.update(model.orgId, name: checked)
                    model.set(detail)
                    name = detail.org.name
                }
                status.say("Saved", .ok)
            } catch {
                if !ctx.failed(error) { problem = OrgLogic.orgErrorText(error, .rename) }
            }
            sync()
        }
    }
}

// MARK: - the page

/// One organization in place of the list, or one member of it: loads the detail once per visit, and draws the page
/// again when the caller's own role changes, so that what they may no longer do goes away.
@MainActor @Observable final class OrgPage {
    enum State {
        case loading
        case failed(String)
        /// Deleted, or the user is no longer in it.
        case gone
        case shown(OrgModel)
    }

    let ctx: SectionContext
    let place: OrgPlace
    let orgId: String
    /// Whose page this is; nil for the organization itself.
    let userId: String?
    private(set) var state = State.loading
    private(set) var tab: OrgTab
    /// The member of a member's page as they were when it was drawn; nil when they are not in the organization.
    private(set) var person: OrgMember?

    init?(_ ctx: SectionContext, _ place: OrgPlace) {
        switch place {
        case .list: return nil
        case .org(let orgId, let tab): (self.orgId, userId, self.tab) = (orgId, nil, tab)
        case .member(let orgId, let userId): (self.orgId, self.userId, tab) = (orgId, userId, .members)
        }
        self.ctx = ctx
        self.place = place
        ctx.onLeave { [weak self] in self?.model?.dispose() }
        Task { await load() }
    }

    var model: OrgModel? { if case .shown(let model) = state { return model } else { return nil } }
    var name: String? { model?.detail.org.name ?? OrgNames.seen[orgId] }

    func load() async {
        do {
            let detail = try await ctx.api.orgs.get(orgId)
            if ctx.isMounted { show(detail) }
        } catch {
            guard ctx.isMounted, !ctx.failed(error) else { return }
            state = OrgLogic.orgGone(error) ? .gone : .failed(OrgLogic.orgErrorText(error, .load))
        }
    }

    private func show(_ detail: OrgDetail) {
        model?.dispose()
        let made = OrgModel(ctx, detail)
        made.showTab = { [weak self] in self?.select($0) }
        made.onSet = { [weak self, weak made] next, previous in
            // Handed over, or made an admin by someone else meanwhile: what this person may do has changed.
            if next.org.role != previous.org.role { self?.show(next) } else { made?.rename.detailChanged(next, previous) }
        }
        person = userId.flatMap { OrgLogic.findMember(detail, $0) }
        state = .shown(made)
    }

    func select(_ next: OrgTab) {
        guard next != tab else { return }
        tab = next
        ctx.setPath(OrgLogic.pathOf(.org(orgId: orgId, tab: next)))
    }

    func toList() { ctx.open("organizations") }
    func toMembers() { ctx.open("organizations", OrgLogic.pathOf(.org(orgId: orgId, tab: .members))) }
}
