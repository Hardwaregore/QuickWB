import Foundation
import Observation
import SwiftUI

/// What the Share dialog knows about one board while it is open, and every change it can make (src/collab/share-model.ts
/// with the behaviour of sharedialog.ts, share-people.ts, share-links.ts and share-org.ts). Changes show at once and a
/// refused one is taken back; what happened is said in `status`; "something changed" tells the app and, the first time a
/// private board becomes shared, the user (`notice`).
@MainActor @Observable final class ShareModel {
    enum Loadable<T> {
        case idle, loading
        case ready(T)
        case failed(String)
        var value: T? { if case .ready(let value) = self { return value } else { return nil } }
        var isIdle: Bool { if case .idle = self { return true } else { return false } }
        var isLoading: Bool { if case .loading = self { return true } else { return false } }
        var failed: Bool { if case .failed = self { return true } else { return false } }
    }

    struct Loaded {
        var sharing: BoardSharing
        /// The caller's access (BoardMeta.access): `manage` decides which dialog they get.
        var access: BoardAccessInfo
        var owner: PublicUser
        /// The board's organization.
        var org: OrgRef?
        /// Whether the board counted as shared (live) when last known.
        var shared: Bool
    }

    @ObservationIgnored let api: Api
    @ObservationIgnored let boardId: String
    @ObservationIgnored let boardName: String
    @ObservationIgnored let me: User
    @ObservationIgnored private let window: WindowModel
    @ObservationIgnored private let timers: any LiveTimers
    @ObservationIgnored private let onChanged: () -> Void
    /// The user gave up their own access (Leave).
    @ObservationIgnored var onLeft: () -> Void = {}

    /// nil while it loads or could not be loaded.
    private(set) var board: Loaded?
    /// Why who has access could not be loaded.
    private(set) var loadError = ""
    /// The caller's organizations (only loaded for the board's owner).
    private(set) var orgs = Loadable<[OrgSummary]>.idle
    /// The board's organization in detail (members, policy), for its exceptions.
    private(set) var orgDetail = Loadable<OrgDetail>.idle
    /// The line at the foot of the dialog.
    let status = Kit.Status()
    /// Said at the top once the board became shared.
    private(set) var notice = ""

    // People
    /// The username field.
    var inviteText = "" { didSet { if inviteText != oldValue { typed() } } }
    var inviteRole = ShareRole.editor
    private(set) var invite = ShareLogic.InviteState.empty
    /// A refusal under the username field.
    private(set) var inviteError = ""
    let inviting = Kit.Work()
    /// Members whose role is being changed or who are being removed.
    private(set) var busyMembers: Set<String> = []

    // Links
    var linkRole = ShareRole.viewer
    let creating = Kit.Work()
    private(set) var busyLinks: Set<String> = []
    /// The link made last, to bring it into view.
    private(set) var newLink: String?

    // Organization
    /// The chosen place: an organization's id, or `personal`; nil: nothing chosen yet.
    private(set) var chosen: String?
    let moving = Kit.Work()
    private(set) var moveError = ""
    private var policies: [String: Loadable<OrgPolicy>] = [:]
    var exceptionQuery = ""
    private(set) var busyExceptions: Set<String> = []

    // Leaving
    let leaving = Kit.Work()
    private(set) var leaveError = ""

    @ObservationIgnored private var lookupTimer: Int?
    @ObservationIgnored private var told = false

    /// The value of the "personal board" choice in the organization picker.
    static let personal = ""

    init(
        window: WindowModel, api: Api, boardId: String, boardName: String, me: User, timers: any LiveTimers = SystemTimers.shared,
        onChanged: @escaping () -> Void = {}
    ) {
        self.window = window
        self.api = api
        self.boardId = boardId
        self.boardName = boardName
        self.me = me
        self.timers = timers
        self.onChanged = onChanged
    }

    var title: String {
        let name = OrgText.trim(boardName)
        return "Share “\(name.isEmpty ? "Untitled board" : name)”"
    }

    var isOwner: Bool { board?.owner.id == me.id }
    /// The caller may change who has access: they get the whole dialog.
    var manages: Bool { board?.access.manage == true }

    // MARK: loading

    /// Who has access, and the caller's own access to the board (from the board list: the sharing answer does not say
    /// whether they manage it).
    func load() async {
        board = nil
        loadError = ""
        do {
            async let sharingAsked = api.sharing.get(boardId)
            async let boardsAsked = api.listBoards()
            let (sharing, boards) = try await (sharingAsked, boardsAsked)
            let meta = boards.first { $0.id == boardId }
            orgs = .idle
            orgDetail = .idle
            board = Loaded(
                sharing: sharing, access: meta?.access ?? fallbackAccess(sharing), owner: sharing.owner, org: meta?.org,
                shared: meta?.shared ?? ShareLogic.isShared(sharing, nil))
            if manages {
                loadOrgs()
                loadDetail()
            }
        } catch {
            loadError = ShareLogic.shareErrorText(error, .load)
        }
    }

    /// Without the board in the list (it should be there): only the owner is sure to manage it.
    private func fallbackAccess(_ sharing: BoardSharing) -> BoardAccessInfo {
        let owner = sharing.owner.id == me.id
        return BoardAccessInfo(role: sharing.you, manage: owner, via: owner ? .owner : .member)
    }

    /// Fetch who has access again (after a refusal that says the dialog is out of date).
    func reload() async {
        // (When it fails: the change itself already said what went wrong.)
        guard let sharing = try? await api.sharing.get(boardId) else { return }
        change { $0 = sharing }
    }

    private func change(_ body: (inout BoardSharing) -> Void) {
        guard var sharing = board?.sharing else { return }
        body(&sharing)
        board?.sharing = sharing
        invite = ShareLogic.inviteRecheck(invite, inviteContext)
    }

    /// After a change of who can open the board: tells the app, and once the user that the board saves live now.
    private func changed() {
        if let board {
            if !told, ShareLogic.becameShared(board.shared, board.sharing, board.org) {
                told = true
                notice = ShareLogic.liveNotice
            }
            // A board that became shared stays live until it is opened again; never "private" from here.
            if ShareLogic.isShared(board.sharing, board.org) { self.board?.shared = true }
        }
        onChanged()
    }

    private func problem(_ error: Error, _ action: ShareLogic.Action) {
        status.say(ShareLogic.shareErrorText(error, action), .problem, stay: true)
        if ShareLogic.isStale(error) { Task { await reload() } }
    }

    // MARK: people

    var members: [BoardMember] { ShareLogic.sortMembers(board?.sharing.members ?? []) }
    var paused: Set<String> { board.map { ShareLogic.pausedMembers($0.sharing, orgDetail.value) } ?? [] }
    /// People can be invited and links made.
    var sharesOutside: Bool { board?.sharing.outsideSharing ?? true }
    private var orgName: String { board?.org?.name ?? "The organization" }

    var peopleHeading: String {
        let count = (board?.sharing.members.count ?? 0) + 1
        return count > 1 ? "People · \(count)" : "People"
    }

    /// Why no one can be invited by name here ("" when they can).
    var peopleUnavailable: String {
        if sharesOutside { return "" }
        let text = "\(orgName) does not allow sharing with people outside it, so no one can be invited by name here. Its members get access through the organization."
        return paused.isEmpty
            ? text
            : text + " People marked Paused are not in it: they are kept, but cannot open the board until outside sharing is allowed again."
    }

    private var inviteContext: ShareLogic.InviteContext {
        ShareLogic.InviteContext(meId: me.id, ownerId: board?.owner.id ?? "", members: board?.sharing.members ?? [])
    }

    private func typed() {
        inviteError = ""
        if let lookupTimer { timers.clearTimeout(lookupTimer) }
        lookupTimer = nil
        invite = ShareLogic.inviteTyped(inviteText)
        guard let name = ShareLogic.needsLookup(invite) else { return }
        lookupTimer = timers.setTimeout({ [weak self] in
            self?.lookupTimer = nil
            self?.look(name)
        }, ShareLogic.lookupDelayMs)
    }

    private func look(_ name: String) {
        Task {
            let answer: Result<PublicUser, any Error>
            do { answer = .success(try await api.lookupUser(name)) } catch { answer = .failure(error) }
            invite = ShareLogic.inviteAnswered(invite, name, answer, inviteContext)
        }
    }

    func sendInvite() async {
        guard ShareLogic.canInvite(invite) else {
            switch invite {
            case .empty, .typing: inviteError = "Type the username of the person to invite."
            default: break
            }
            return
        }
        let name = invite.name
        if let lookupTimer { timers.clearTimeout(lookupTimer) }
        lookupTimer = nil
        inviteError = ""
        do {
            let member = try await api.sharing.invite(boardId, name, inviteRole)
            inviteText = ""
            change { $0 = ShareLogic.withMember($0, member) }
            status.say("\(ShareLogic.nameOf(member.user)) \(member.role == .editor ? "can edit" : "can view") now.", .ok)
            changed()
        } catch {
            inviteError = ShareLogic.shareErrorText(error, .invite)
            if ShareLogic.isStale(error) { Task { await reload() } }
        }
    }

    func setRole(_ userId: String, _ role: ShareRole) async {
        guard let before = board?.sharing.members.first(where: { $0.user.id == userId }), before.role != role, !busyMembers.contains(userId) else { return }
        change { $0 = ShareLogic.withRole($0, userId, role) }
        busyMembers.insert(userId)
        defer { busyMembers.remove(userId) }
        do {
            let member = try await api.sharing.setRole(boardId, userId, role)
            change { $0 = ShareLogic.withMember($0, member) }
            status.say("\(ShareLogic.nameOf(before.user)) \(member.role == .editor ? "can edit" : "can view") now.", .ok)
            changed()
        } catch {
            change { $0 = ShareLogic.withRole($0, userId, before.role) }
            problem(error, .role)
        }
    }

    func removeMember(_ userId: String) async {
        guard let member = board?.sharing.members.first(where: { $0.user.id == userId }), !busyMembers.contains(userId) else { return }
        let name = ShareLogic.nameOf(member.user)
        let ok = await window.confirm(
            title: "Remove \(name)?", message: "\(name) loses access to this board at once, also if they have it open. You can invite them again later.",
            confirmLabel: "Remove", danger: true)
        guard ok else { return }
        busyMembers.insert(userId)
        defer { busyMembers.remove(userId) }
        do {
            try await api.sharing.remove(boardId, userId)
            change { $0 = ShareLogic.withoutMember($0, userId) }
            status.say("\(name) no longer has access.", .ok)
            changed()
        } catch {
            problem(error, .remove)
        }
    }

    // MARK: links

    var links: [BoardLink] { ShareLogic.sortLinks(board?.sharing.links ?? []) }
    var linksHeading: String { links.isEmpty ? "Links" : "Links · \(links.count)" }
    /// What an edit link means; "" while links cannot be made.
    var linksNote: String { board.map { sharesOutside ? ShareLogic.linksNote($0.owner, me.id) : "" } ?? "" }

    var linksUnavailable: String {
        if sharesOutside { return "" }
        return "\(orgName) does not allow sharing outside it, so links cannot be made\(links.isEmpty ? "" : " and the ones below do not work while the board is in it")."
    }

    func linkDetail(_ link: BoardLink, now: Double = Format.nowMs) -> String {
        let joined = ShareLogic.joinedText(board.map { ShareLogic.joinedThrough($0.sharing, link.id) } ?? 0)
        return link.createdAt > 0 ? "\(joined) · Made \(Format.formatAgo(link.createdAt, now))" : joined
    }

    /// The web address to hand out.
    func linkUrl(_ link: BoardLink) -> String { api.sharing.linkUrl(link.token) }

    func createLink() async {
        do {
            let link = try await api.sharing.createLink(boardId, linkRole)
            change { $0 = ShareLogic.withLink($0, link) }
            status.say("Link created. Copy it to share it.", .ok)
            newLink = link.id
            changed()
        } catch {
            status.say(ShareLogic.shareErrorText(error, .link), .problem, stay: true)
        }
    }

    func deleteLink(_ linkId: String) async {
        guard let board, board.sharing.links.contains(where: { $0.id == linkId }), !busyLinks.contains(linkId) else { return }
        let joined = ShareLogic.joinedThrough(board.sharing, linkId)
        let answer = await window.ask("share-delete-link", dismiss: DeleteLinkAnswer.cancel) { DeleteLinkDialog(joined: joined, finish: $0) }
        guard answer != .cancel else { return }
        let keepMembers = joined > 0 && answer == .keepMembers
        busyLinks.insert(linkId)
        defer { busyLinks.remove(linkId) }
        do {
            try await api.sharing.deleteLink(boardId, linkId, keepMembers: keepMembers)
            change { $0 = ShareLogic.withoutLink($0, linkId, keepMembers) }
            status.say(
                joined > 0 && !keepMembers ? "Link deleted, and the \(ShareLogic.people(joined)) who joined through it no longer have access." : "Link deleted.", .ok)
            changed()
        } catch {
            problem(error, .unlink)
        }
    }

    // MARK: the board's organization

    var showsExceptions: Bool { board?.org != nil }
    var showsMove: Bool {
        guard let board, isOwner else { return false }
        return board.org != nil || orgs.failed || orgs.value?.contains { $0.status == .active } == true
    }

    /// The board's owner, when somebody else manages it.
    var otherOwner: String? { isOwner ? nil : board.map { ShareLogic.nameOf($0.owner) } }

    func loadOrgs() {
        guard isOwner, !orgs.isLoading else { return }
        orgs = .loading
        Task {
            do { orgs = .ready(try await api.orgs.list()) } catch { orgs = .failed(ShareLogic.shareErrorText(error, .load)) }
            loadPolicies()
        }
    }

    /// The board's organization, for the exceptions; again after a failure.
    func loadDetail() {
        guard let org = board?.org, orgDetail.isIdle || orgDetail.failed else { return }
        orgDetail = .loading
        Task {
            let got: Loadable<OrgDetail>
            do { got = .ready(try await api.orgs.get(org.id)) } catch { got = .failed(ShareLogic.shareErrorText(error, .load)) }
            if board?.org?.id == org.id { orgDetail = got }
        }
    }

    /// The rules of the organizations that need them: those where the user is a plain member (may they add boards?), and
    /// the one the board would go to.
    private func loadPolicies() {
        for org in orgs.value ?? [] where org.status == .active && org.id != board?.org?.id && org.role == .member { loadPolicy(org.id) }
        if let target = destination.target { loadPolicy(target.id) }
    }

    private func loadPolicy(_ orgId: String) {
        guard policies[orgId] == nil else { return }
        policies[orgId] = .loading
        Task {
            do { policies[orgId] = .ready(try await api.orgs.get(orgId).policy) } catch { policies[orgId] = .failed("") }
            loadPolicies()
        }
    }

    private var targets: [OrgSummary] { ShareLogic.moveTargets(orgs.value ?? [], board?.org) { policies[$0]?.value } }

    struct Place: Equatable, Identifiable {
        let id: String
        let label: String
    }

    /// What the picker lists; empty when there is at most one place to go (then there is no picker).
    var places: [Place] {
        let others = targets.map { Place(id: $0.id, label: $0.name) }
        if let current = board?.org {
            return others.isEmpty ? [] : [Place(id: current.id, label: current.name), Place(id: Self.personal, label: "Personal board (no organization)")] + others
        }
        return others.count > 1 ? others : []
    }

    /// What the picker shows as chosen.
    var place: String {
        let places = places
        if let chosen, places.contains(where: { $0.id == chosen }) { return chosen }
        return board?.org?.id ?? places.first?.id ?? Self.personal
    }

    func choose(_ place: String) {
        chosen = place
        moveError = ""
        loadPolicies()
    }

    /// Where the button would move the board: the picker's choice when there is a picker (nothing while it shows where
    /// the board is), else the only other place.
    var destination: (target: OrgRef?, stays: Bool) {
        let current = board?.org, here = current?.id ?? Self.personal, targets = targets
        let pick = !places.isEmpty ? place : current != nil ? Self.personal : targets.first?.id ?? here
        if pick == here { return (nil, true) }
        if pick == Self.personal { return (nil, false) }
        return targets.first { $0.id == pick }.map { (OrgRef(id: $0.id, name: $0.name), false) } ?? (nil, true)
    }

    /// The button and its sentence are there.
    var canMove: Bool { !orgs.isLoading && !destination.stays }
    var moveLabel: String { ShareLogic.moveLabel(destination.target, board?.org) }
    var moveSentence: String {
        let target = destination.target
        let outside = board.map { !$0.sharing.members.isEmpty || !$0.sharing.links.isEmpty } ?? false
        return ShareLogic.moveSentence(target, board?.org, target.flatMap { policies[$0.id]?.value }, outside)
    }
    var moveBusyLabel: String { destination.target == nil ? "Taking out…" : "Moving…" }

    func move() async {
        let (target, stays) = destination
        guard !stays else { return }
        let current = board?.org
        if target == nil, let current {
            let ok = await window.confirm(
                title: "Take this board out of \(current.name)?", message: ShareLogic.moveSentence(nil, current, nil, false), confirmLabel: "Take out", danger: true)
            guard ok else { return }
        }
        moveError = ""
        do {
            let meta = try await api.sharing.setOrg(boardId, target?.id)
            chosen = nil
            // A new organization: its exceptions and outside-sharing rule come with the new sharing state.
            board?.org = meta.org
            orgDetail = .idle
            loadDetail()
            await reload()
            status.say(meta.org.map { "Moved to \($0.name)." } ?? "Taken out of \(current?.name ?? "the organization"). It is a personal board again.", .ok)
            changed()
            loadPolicies()
        } catch {
            moveError = ShareLogic.shareErrorText(error, .move)
            if ShareLogic.isStale(error) { Task { await reload() } }
        }
    }

    // MARK: exceptions

    var exceptionsTitle: String { "Exceptions for members of \(board?.org?.name ?? "the organization")" }
    var exceptionsNote: String {
        "Default is the access \(board?.org?.name ?? "the organization") gives each member. Choose something else to give someone more or less on this board. "
            + "Its admins and the board’s owner can always edit, and someone also added by name gets the higher of the two."
    }
    var exceptionsProblem: String { "The members of \(board?.org?.name ?? "the organization") could not be loaded." }

    var exceptions: [ShareLogic.ExceptionRow] {
        guard let board, let detail = orgDetail.value else { return [] }
        return ShareLogic.exceptionRows(detail, board.sharing, board.owner.id)
    }
    var filtersExceptions: Bool { exceptions.count >= ShareLogic.exceptionFilterFrom }
    var shownExceptions: [ShareLogic.ExceptionRow] { filtersExceptions ? ShareLogic.filterRows(exceptions, exceptionQuery) : exceptions }
    /// What the empty list says.
    var noExceptions: String {
        exceptions.isEmpty
            ? "There is no one else in \(board?.org?.name ?? "the organization") to set an exception for."
            : "No member matches “\(OrgText.trim(exceptionQuery))”."
    }

    func setException(_ userId: String, _ next: MemberAccess) async {
        guard let row = exceptions.first(where: { $0.id == userId }), let sharing = board?.sharing, !busyExceptions.contains(userId) else { return }
        let before = ShareLogic.overrideOf(sharing, userId)
        guard next != before else { return }
        change { $0 = ShareLogic.withOverride($0, row.user, next) }
        busyExceptions.insert(userId)
        defer { busyExceptions.remove(userId) }
        do {
            try await api.sharing.setAccess(boardId, userId, next)
            let name = ShareLogic.nameOf(row.user)
            status.say(
                next == .default ? "\(name) follows the organization’s setting again." : "\(name): \(ShareLogic.accessLabel(next, row.fallback).lowercased()) on this board.", .ok)
            changed()
        } catch {
            change { $0 = ShareLogic.withOverride($0, row.user, before) }
            problem(error, .access)
        }
    }

    // MARK: leaving

    var canLeave: Bool { board.map { ShareLogic.canLeave($0.access.via) } ?? false }

    func leave() async {
        guard let board else { return }
        let ok = await window.confirm(
            title: "Leave this board?", message: "It leaves your list, and you can no longer open it. \(ShareLogic.nameOf(board.owner)) can invite you again.",
            confirmLabel: "Leave board", danger: true)
        guard ok else { return }
        leaveError = ""
        do {
            try await api.sharing.remove(boardId, me.id)
            onLeft()
        } catch {
            leaveError = ShareLogic.shareErrorText(error, .leave)
        }
    }
}
