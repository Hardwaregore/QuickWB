import SwiftUI

/// Admin: this server's people and rules (src/account/sections/admin.ts). Only an admin gets the section.
///
/// From the top: the people waiting for approval (only while anyone waits), an overview of the server in figures, then
/// three tabs kept in the address (account/admin/people|server|activity).
extension AccountSection {
    static var admin: AccountSection {
        AccountSection(id: "admin", label: "Admin", icon: .shield, group: .server, visible: { $0.user.role == .admin }) { ctx in AdminView(admin: AdminPage(ctx)) }
    }
}

enum AdminTab: String, CaseIterable, Sendable {
    case people, server, activity
    var label: String {
        switch self {
        case .people: "People"
        case .server: "Settings"
        case .activity: "Activity"
        }
    }
}

/// The section's state and what its menus do. Everything on a person goes through the store.
@MainActor @Observable final class AdminPage {
    let ctx: SectionContext
    let store: AdminStore
    private(set) var tab: AdminTab

    let overview: Kit.Loader<AdminOverview>
    let overviewStatus = Kit.Status()
    let refreshing = Kit.Work()

    let people: Kit.Loader<[AdminUser]>
    var query = ""
    var sort = PeopleSort.storage
    /// The whole queue is shown, not only the oldest few.
    var wholeQueue = false

    let settings: Kit.Loader<AdminSettingsForm>
    let activity: Kit.Loader<[AuditEntry]>

    init(_ ctx: SectionContext, service: (any AdminService)? = nil) {
        self.ctx = ctx
        let api = service ?? ctx.api.admin
        let store = AdminStore(api: api, failed: ctx.failed)
        self.store = store
        tab = ctx.path.first.flatMap(AdminTab.init) ?? .people
        overview = Kit.Loader(failed: ctx.failed) { try await store.overview() }
        people = Kit.Loader(failed: ctx.failed) { try await store.users() }
        settings = Kit.Loader(failed: ctx.failed) { AdminSettingsForm(ctx, store, try await store.overview().settings) }
        activity = Kit.Loader(failed: ctx.failed) {
            let entries = try await api.audit()
            store.auditSeen()
            return entries
        }
        store.onNotice = { AccessibilityNotification.Announcement($0.text).post() }
        store.onNote = { AccessibilityNotification.Announcement("\(OrgLogic.nameOf($0)): \($1.text)").post() }
        ctx.onLeave { store.dispose() }
        // The queue needs the people whichever tab is open.
        Task { await people.reload() }
    }

    func select(_ next: AdminTab) {
        guard next != tab else { return }
        tab = next
        ctx.setPath([next.rawValue])
        if next == .activity, activity.value != nil, store.auditStale { Task { await activity.reload() } }
    }

    func refresh() async {
        overviewStatus.say("")
        do {
            try await store.reload()
            if overview.value == nil { await overview.reload() }
            if people.value == nil { await people.reload() }
            overviewStatus.say("Up to date", .ok)
        } catch {
            if !ctx.failed(error) { overviewStatus.say("Could not refresh. \(Api.errorText(error))", .problem) }
        }
    }

    /// What the activity log calls someone: their display name while the account exists.
    func nameOf(_ username: String) -> String { store.state.users?.first { $0.username == username }.map(OrgLogic.nameOf) ?? username }

    var figures: [Kit.Stat] {
        guard let overview = store.state.overview else { return [] }
        let s = overview.stats
        return [
            Kit.Stat(label: "Accounts", value: String(s.users), detail: "of \(overview.settings.maxUsers) allowed"),
            Kit.Stat(label: "Waiting", value: String(s.pending), detail: "for approval", tone: s.pending > 0 ? .accent : .normal),
            Kit.Stat(label: "Banned", value: String(s.banned)),
            Kit.Stat(label: "Organizations", value: String(s.orgs)),
            Kit.Stat(label: "Storage used", value: Format.formatBytes(s.storageBytes), detail: store.state.users.map { AdminModel.biggestText(AdminModel.biggestUser($0)) } ?? "by everyone"),
            Kit.Stat(label: "Boards", value: String(s.boards)),
            Kit.Stat(label: "Database on disk", value: Format.formatBytes(s.databaseBytes), detail: "with its log"),
            Kit.Stat(label: "On live boards", value: String(s.liveConnections), detail: "connections right now"),
        ]
    }

    // MARK: a person

    func isBusy(_ user: AdminUser) -> Bool { store.notes[user.id]?.tone == .busy }

    func entries(_ user: AdminUser) -> [MenuEntry] {
        let offer = AdminModel.personActions(user, ctx.user.id, store.activeAdmins), busy = isBusy(user)
        var entries: [MenuEntry] = [], separated = false
        for action in offer.actions {
            if action.isDestructive, !separated, !entries.isEmpty {
                entries.append(.separator)
                separated = true
            }
            entries.append(.item(action.label, icon: action.icon, disabled: busy, danger: action.isDestructive) { [self] in Task { await start(action, user) } })
        }
        if !offer.withheld.isEmpty {
            if !entries.isEmpty { entries.append(.separator) }
            entries.append(.note(offer.withheld))
        }
        return entries
    }

    /// Asks what is needed for `action` (a reason, a limit, a typed name), then does it.
    func start(_ action: PersonAction, _ user: AdminUser) async {
        let name = OrgLogic.nameOf(user)
        switch action {
        case .approve: await store.run(user, .approve)
        case .deny:
            if await ctx.confirm(
                title: "Deny \(name)’s request?", message: "Their account is deleted before it was ever used. They can ask again for as long as sign-up allows it.",
                confirmLabel: "Deny request", danger: true)
            { await store.run(user, .deny) }
        case .makeAdmin:
            if await ctx.confirm(
                title: "Make \(name) an admin?",
                message: "Admins see everyone’s account, decide who may sign up and how much each person may store, and can ban or delete accounts. They never see what is on other people’s boards.",
                confirmLabel: "Make admin")
            { await store.run(user, .role(.admin)) }
        case .removeAdmin: await store.run(user, .role(.user))
        case .quota: await askQuota(user, name)
        case .quotaDefault: await store.run(user, .quota(bytes: nil))
        case .signout:
            if await ctx.confirm(
                title: "Sign \(name) out everywhere?",
                message: "Every device and access token of theirs is signed out, and the live boards they have open close. They can sign in again with their password.",
                confirmLabel: "Sign out everywhere")
            { await store.run(user, .signout) }
        case .ban: await askBan(user, name)
        case .unban:
            let why = user.banReason.isEmpty ? "They were banned without a reason." : "They were banned with the reason “\(user.banReason)”."
            if await ctx.confirm(
                title: "Unban \(name)?",
                message: "\(why) They can sign in again at once. Shared API keys they added to an organization stay off until the organization turns them back on.",
                confirmLabel: "Unban")
            { await store.run(user, .unban) }
        case .delete:
            let boards =
                user.boards == 0
                ? "which owns no boards"
                : "its \(Format.count(user.boards, "board", "boards")) and every picture and file on them (\(Format.formatBytes(user.storageBytes)))"
            if await ctx.confirm(
                title: "Delete \(name)’s account?",
                message: "This deletes the account, \(boards). Organizations \(name) owns are handed on to another of their members. This cannot be undone.",
                confirmLabel: "Delete account", danger: true, typed: user.username)
            { await store.run(user, .delete) }
        }
    }

    private func askBan(_ user: AdminUser, _ name: String) async {
        let reason = Kit.TextValue()
        _ = await ctx.window.form(
            title: "Ban \(name)?",
            message: "\(name) is signed out everywhere at once and cannot sign in until an admin unbans them. Their boards and files stay. Shared API keys they added to an organization are turned off.",
            confirmLabel: "Ban account", busyLabel: "Banning…", danger: true
        ) {
            AdminBanField(reason: reason)
        } submit: { [store] in
            Self.refusal(await store.run(user, .ban(reason: OrgText.trim(reason.text)), quiet: true))
        }
    }

    private func askQuota(_ user: AdminUser, _ name: String) async {
        let draft = AdminQuotaDraft(user, store.defaultQuota)
        _ = await ctx.window.form(
            title: "Storage limit for \(name)",
            message: "\(name) stores \(Format.formatBytes(user.storageBytes)) now\(user.boards > 0 ? ", on \(Format.count(user.boards, "board", "boards"))" : "").",
            confirmLabel: "Save limit", busyLabel: "Saving…"
        ) {
            AdminQuotaField(draft: draft)
        } submit: { [store] in
            // The field says already what is wrong with it.
            guard draft.problem.isEmpty else {
                draft.refused += 1
                throw CancellationError()
            }
            if draft.bytes == user.quotaBytes { return "" }
            return Self.refusal(await store.run(user, .quota(bytes: draft.bytes), quiet: true))
        }
    }

    private static func refusal(_ result: AdminStore.RunResult) -> String { if case .refused(let why) = result { return why } else { return "" } }
}

extension PersonAction {
    var label: String {
        switch self {
        case .approve: "Approve"
        case .deny: "Deny request…"
        case .makeAdmin: "Make admin…"
        case .removeAdmin: "Remove admin"
        case .quota: "Set storage limit…"
        case .quotaDefault: "Use the default storage limit"
        case .signout: "Sign out everywhere…"
        case .ban: "Ban…"
        case .unban: "Unban…"
        case .delete: "Delete account…"
        }
    }

    var icon: Icon {
        switch self {
        case .approve: .check
        case .deny: .close
        case .makeAdmin, .removeAdmin: .shield
        case .quota, .quotaDefault: .boards
        case .signout: .signout
        case .ban: .lock
        case .unban: .unlock
        case .delete: .trash
        }
    }

    var isDestructive: Bool { self == .deny || self == .ban || self == .delete }
}

/// A storage limit being typed for one person.
@MainActor @Observable final class AdminQuotaDraft {
    let user: AdminUser
    let fallback: Double?
    /// nil = the server default.
    var bytes: Double?
    var problem = ""
    /// How often a limit that cannot be read was to be saved.
    fileprivate(set) var refused = 0

    init(_ user: AdminUser, _ fallback: Double?) {
        self.user = user
        self.fallback = fallback
        bytes = user.quotaBytes
    }

    var hint: String {
        if problem.isEmpty, let bytes {
            if bytes < user.storageBytes { return "That is less than they store now: they can still delete things, but cannot add any until they are under it." }
            if bytes == 0 { return "With 0 they cannot store anything." }
        }
        return "Leave it empty to use \(fallback.map { "the server default, \(Format.formatBytes($0))" } ?? "the server default")."
    }
}

/// The Settings tab's form: saved with its own button; the server's answer is put back into it and said in a line.
@MainActor @Observable final class AdminSettingsForm {
    private let ctx: SectionContext
    private let store: AdminStore
    private(set) var stored: ServerSettings
    var signup: SignupMode { didSet { sync() } }
    /// "Most accounts" as typed.
    var most: String { didSet { if most != oldValue { mostMissing = ""; sync() } } }
    var quota: Double? { didSet { quotaMissing = ""; sync() } }
    var quotaProblem = "" { didSet { quotaMissing = ""; sync() } }
    /// Changes when the form was filled again: the storage field drops what was typed.
    private(set) var round = 0
    private var mostMissing = ""
    private var quotaMissing = ""
    let status = Kit.Status()
    let saving = Kit.Work()

    init(_ ctx: SectionContext, _ store: AdminStore, _ stored: ServerSettings) {
        self.ctx = ctx
        self.store = store
        self.stored = stored
        signup = stored.signup
        most = String(stored.maxUsers)
        quota = stored.defaultQuotaBytes
    }

    /// What the form says now, or nil while something cannot be read.
    private var draft: ServerSettings? {
        guard case .value(let max) = AdminModel.parseWholeNumber(most), quotaProblem.isEmpty, let quota else { return nil }
        return ServerSettings(signup: signup, maxUsers: max, defaultQuotaBytes: quota)
    }
    var changed: Bool { draft.map { AdminModel.settingsPatch(stored, $0) != nil } ?? true }
    private func sync() { ctx.dirty("admin-settings", changed) }

    var mostError: String {
        if !mostMissing.isEmpty { return mostMissing }
        if case .invalid(let reason) = AdminModel.parseWholeNumber(most), !OrgText.trim(most).isEmpty { return reason }
        return ""
    }
    var mostHint: String {
        let n = store.state.overview?.stats.users ?? store.state.users?.count ?? 0
        if case .value(let max) = AdminModel.parseWholeNumber(most), max < n {
            return "That is fewer than the \(Format.count(n, "account", "accounts")) there are: nobody new can sign up until some are deleted."
        }
        return "There \(n == 1 ? "is 1 account" : "are \(n) accounts") now, counting those waiting and banned. Sign-up stops at this number."
    }
    var quotaError: String { quotaMissing.isEmpty ? quotaProblem : quotaMissing }
    var quotaHint: String {
        let own = (store.state.users ?? []).count { $0.quotaBytes != nil }
        let others = own == 0 ? "Nobody has a limit of their own yet." : "\(Format.count(own, "person has", "people have")) a limit of their own, which this does not change."
        return quotaProblem.isEmpty && quota == 0
            ? "With 0, people without a limit of their own cannot store anything. \(others)" : "For everyone without a limit of their own. \(others)"
    }

    private func put(_ s: ServerSettings) {
        signup = s.signup
        most = String(s.maxUsers)
        quotaProblem = ""
        quota = s.defaultQuotaBytes
        round += 1
    }

    func discard() {
        put(stored)
        status.say("")
    }

    func save() async {
        guard let draft else {
            if case .invalid(let reason) = AdminModel.parseWholeNumber(most) { mostMissing = reason }
            if quotaProblem.isEmpty, quota == nil { quotaMissing = "Enter a size, such as 2 GB." }
            return
        }
        guard let patch = AdminModel.settingsPatch(stored, draft) else { return }
        status.say("")
        do {
            let answer = try await store.saveSettings(patch)
            stored = answer
            put(answer)
            status.say("Saved. \(AdminModel.settingsSummary(answer))", .ok, stay: true)
        } catch {
            if !ctx.failed(error) { status.say("Not saved. \(Api.errorText(error))", .problem) }
        }
        sync()
    }
}
