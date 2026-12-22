import SwiftUI

/// The views of the Admin section (src/account/sections/admin.ts, admin-people.ts, admin-settings.ts,
/// admin-activity.ts).
struct AdminView: View {
    let admin: AdminPage

    var body: some View {
        Kit.SectionHeader(title: "Admin", description: "The people on this server and its rules. Only admins see this.")
        AdminQueue(admin: admin)
        Kit.Card(title: "Overview") {
            Kit.LoaderView(admin.overview, problem: "Could not load the overview of this server.") { _ in
                Kit.Stats(admin.figures, label: "This server in figures")
            } skeleton: {
                Kit.Skeleton(lines: 2)
            }
        } actions: {
            Kit.InlineStatus(admin.overviewStatus)
            Kit.Button("Refresh", kind: .quiet, small: true, work: admin.refreshing) { await admin.refresh() }
        }
        Kit.Tabs("Admin", selected: Binding(get: { admin.tab.rawValue }, set: { admin.select(AdminTab(rawValue: $0) ?? .people) }), tabs: [
            Kit.Tab(AdminTab.people.rawValue, AdminTab.people.label) { AdminPeople(admin: admin) },
            Kit.Tab(AdminTab.server.rawValue, AdminTab.server.label) { AdminSettings(admin: admin) },
            Kit.Tab(AdminTab.activity.rawValue, AdminTab.activity.label) { AdminActivity(admin: admin) },
        ])
    }
}

/// What is happening to a person, under their name.
private struct AdminNote: View {
    let note: AdminStore.RowNote?
    var body: some View {
        if let note {
            Text(note.text)
                .fontWeight(note.tone == .problem ? .medium : .regular)
                .foregroundStyle(note.tone == .problem ? Theme.dangerText : note.tone == .ok ? Theme.ink : Theme.ink2)
        }
    }
}

/// Where the text under a name starts: beside the picture, not under it.
private let beside: CGFloat = 40

// MARK: the queue

/// "Waiting for approval": above the tabs while anyone waits.
private struct AdminQueue: View {
    let admin: AdminPage
    /// How many waiting people are shown before "Show all".
    private static let shown = 5

    var body: some View {
        let waiting = (admin.store.state.users ?? []).filter { $0.status == .pending }
        if !waiting.isEmpty {
            // A long queue would push everything else far down: the oldest few, and the rest on request.
            let shown = admin.wholeQueue ? waiting : waiting.suffix(Self.shown)
            Kit.Card(title: "Waiting for approval", description: "These people asked for an account. They cannot sign in until you approve them.", flush: true) {
                Kit.List("Waiting for approval") { ForEach(shown) { row($0) } }
                if shown.count < waiting.count {
                    Kit.Hairline()
                    Kit.Button("Show all \(waiting.count)", kind: .quiet, small: true) { admin.wholeQueue = true }
                        .padding(.horizontal, Theme.pad - 9)
                        .padding(.vertical, 10)
                }
            }
        }
    }

    private func row(_ user: AdminUser) -> some View {
        let busy = admin.isBusy(user), name = OrgLogic.nameOf(user)
        return Kit.Row(wrap: true) {
            VStack(alignment: .leading, spacing: 3) {
                Kit.Person(user, url: admin.ctx.api.avatarUrl(user)).opacity(busy ? 0.6 : 1)
                Group {
                    Text("Asked \(Format.formatAgo(user.createdAt))")
                    AdminNote(note: admin.store.notes[user.id])
                }
                .font(.kitSmall).foregroundStyle(Theme.ink2).padding(.leading, beside)
            }
        } trailing: {
            Kit.Button("Deny", kind: .quietDanger, small: true, disabled: busy) { Task { await admin.start(.deny, user) } }
                .accessibilityLabel("Deny \(name)’s request")
            Kit.Button("Approve", icon: .check, small: true, disabled: busy) { Task { await admin.start(.approve, user) } }
                .accessibilityLabel("Approve \(name)")
        }
    }
}

// MARK: everyone

private struct AdminPeople: View {
    @Bindable var admin: AdminPage

    private static let words: [PeopleSort: String] = [.storage: "who stores the most first", .name: "by name", .seen: "who was here last first"]

    var body: some View {
        Kit.Card(title: "People", description: "Everyone with an account here. Storage counts the boards they own, with the pictures and files on them.", flush: true) {
            Kit.LoaderView(admin.people, problem: "Could not load the people on this server.") { _ in
                let all = admin.store.state.users ?? []
                VStack(alignment: .leading, spacing: 0) { list(all, AdminModel.visiblePeople(all, query: admin.query, sort: admin.sort)) }
            } skeleton: {
                Kit.Skeleton(rows: 4)
            }
        }
    }

    @ViewBuilder private func list(_ all: [AdminUser], _ rows: [AdminUser]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Kit.FieldRow {
                Kit.Field("Search people") { Kit.TextInput($admin.query, placeholder: "Name or username") }
                Kit.Field("Sort by") {
                    Kit.Segmented("Sort people by", options: [Kit.Option(PeopleSort.storage, "Storage"), Kit.Option(.name, "Name"), Kit.Option(.seen, "Last seen")], value: $admin.sort)
                }
                .fixedSize()
            }
            if !all.isEmpty {
                Text("\(AdminModel.peopleCount(rows.count, all.count)), \(Self.words[admin.sort] ?? "").").font(.kitSmall).foregroundStyle(Theme.ink2)
            }
        }
        .padding(.horizontal, Theme.pad)
        .padding(.vertical, 14)
        Kit.Hairline()
        if !rows.isEmpty {
            Kit.List("People") { ForEach(rows) { AdminPersonRow(admin: admin, user: $0) } }
        } else if all.isEmpty {
            Kit.EmptyState(icon: .people, title: "Nobody here yet", text: "Everyone with an account on this server is listed here.")
        } else {
            Kit.EmptyState(icon: .search, title: "Nobody matches “\(OrgText.trim(admin.query))”", text: "Search finds display names and usernames.")
        }
    }
}

private struct AdminPersonRow: View {
    let admin: AdminPage
    let user: AdminUser

    private var pending: Bool { user.status == .pending }

    var body: some View {
        Kit.Row(wrap: true, menu: Kit.RowMenu("Actions for \(OrgLogic.nameOf(user))") { admin.entries(user) }) {
            VStack(alignment: .leading, spacing: 4) {
                Kit.Person(user, url: admin.ctx.api.avatarUrl(user)).opacity(admin.isBusy(user) ? 0.6 : 1)
                VStack(alignment: .leading, spacing: 4) {
                    if isMe || user.role == .admin || user.status != .active {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 8) {
                                badges
                                facts.lineLimit(1).fixedSize()
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                badges
                                facts
                            }
                        }
                    } else {
                        facts
                    }
                    if user.status == .banned { Text(user.banReason.isEmpty ? "Banned without a reason." : "Reason: \(user.banReason)") }
                    AdminNote(note: admin.store.notes[user.id])
                }
                .font(.kitSmall).foregroundStyle(Theme.ink2).padding(.leading, beside)
            }
        } meta: {
            storage
            Text(pending ? "Not approved yet" : user.lastSeen > 0 ? "Seen \(Format.formatAgo(user.lastSeen))" : "Never signed in")
                // The same width in every row, so that the meters line up; a whole date takes two lines.
                .lineLimit(2).fixedSize(horizontal: false, vertical: true).frame(width: 116, alignment: .leading)
        }
    }

    private var isMe: Bool { user.id == admin.ctx.user.id }

    private var badges: some View {
        HStack(spacing: 6) {
            if isMe { Kit.Badge("You", .accent) }
            if user.role == .admin { Kit.Badge("Admin", .strong) }
            if pending { Kit.Badge("Waiting for approval", .accent) }
            if user.status == .banned { Kit.Badge("Banned", .danger) }
        }
    }

    private var facts: Text {
        if pending { return Text("Asked \(Format.formatAgo(user.createdAt))\(user.quotaBytes == nil ? "" : " · own storage limit")") }
        let day = Format.formatDay(user.createdAt)
        return Text("\(Format.count(user.boards, "board", "boards")) · joined \(day.isEmpty ? "on an unknown day" : day)\(user.quotaBytes == nil ? "" : " · own storage limit")")
    }

    /// The figures over a meter, the same width in every row so they line up.
    @ViewBuilder private var storage: some View {
        if pending {
            // Nobody stores anything before they are let in.
            Text("Nothing stored").frame(width: 148, alignment: .leading)
        } else {
            let use = AdminModel.storageUse(user, admin.store.defaultQuota)
            VStack(alignment: .leading, spacing: 5) {
                Text(use.text)
                    .fontWeight(use.level == .ok ? .regular : .medium)
                    .foregroundStyle(use.level == .ok ? Theme.ink : Theme.dangerText)
                    .accessibilityLabel(use.spoken)
                    .accessibilityHidden(use.limit != nil)
                if let limit = use.limit {
                    Kit.Meter("Storage used by \(OrgLogic.nameOf(user))", value: limit <= 0 ? 1 : use.used, max: limit <= 0 ? 1 : limit, text: use.spoken)
                }
            }
            .frame(width: 148, alignment: .leading)
            .help(use.own ? "Their own limit" : "")
        }
    }
}

// MARK: dialogs

struct AdminBanField: View {
    @Bindable var reason: Kit.TextValue
    var body: some View {
        Kit.Field("Reason", hint: "They see it when they try to sign in. Up to \(Contract.banReasonMax) characters.", optional: true) {
            Kit.TextInput($reason.text, maxLength: Contract.banReasonMax, focus: true)
        }
    }
}

struct AdminQuotaField: View {
    @Bindable var draft: AdminQuotaDraft
    @FocusState private var atField: Bool
    var body: some View {
        Kit.Field("Storage limit", hint: draft.hint, error: draft.problem, narrow: true) {
            Kit.NumberUnit(
                $draft.bytes, units: Format.storageUnits, placeholder: draft.fallback.map { "Default (\(Format.formatBytes($0)))" } ?? "Default", min: 0,
                unitLabel: "Storage limit unit", problem: $draft.problem)
                .focused($atField)
        }
        // (A turn later: see Kit.TextInput.)
        .onAppear { DispatchQueue.main.async { atField = true } }
        .onChange(of: draft.refused) { atField = true }
    }
}

// MARK: settings

private struct AdminSettings: View {
    let admin: AdminPage

    var body: some View {
        Kit.Card(title: "Sign-up and storage", description: "Who may make an account here, and how much each person may store.") {
            Kit.LoaderView(admin.settings, problem: "Could not load the settings of this server.") { FormView(form: $0) } skeleton: { Kit.Skeleton(lines: 4) }
        }
    }

    private struct FormView: View {
        @Bindable var form: AdminSettingsForm
        private enum Place { case most, quota }
        @FocusState private var at: Place?

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                Kit.Field("Who may create an account", hint: AdminModel.signupHint(form.signup)) {
                    Kit.Segmented("Who may create an account", options: SignupMode.allCases.map { Kit.Option($0, AdminModel.signupLabel($0)) }, value: $form.signup)
                }
                Kit.Field("Most accounts", hint: form.mostHint, error: form.mostError) { Kit.TextInput($form.most).focused($at, equals: .most).frame(maxWidth: 160) }
                Kit.Field("Storage per person", hint: form.quotaHint, error: form.quotaError) {
                    Kit.NumberUnit($form.quota, units: Format.storageUnits, min: 0, unitLabel: "Default storage unit", problem: $form.quotaProblem)
                        .focused($at, equals: .quota)
                        .frame(maxWidth: 240)
                        .id(form.round)
                }
                Kit.CardFooter(form.status) {
                    if form.changed { Kit.Button("Discard changes", kind: .quiet, disabled: form.saving.busy) { form.discard() } }
                    Kit.Button("Save settings", kind: .primary, disabled: !form.changed, busyLabel: "Saving…", work: form.saving, action: save)
                }
            }
            .onSubmit { form.saving.run(save) }
        }

        private func save() async {
            await form.save()
            if !form.mostError.isEmpty { at = .most } else if !form.quotaError.isEmpty { at = .quota }
        }
    }
}

// MARK: activity

private struct AdminActivity: View {
    let admin: AdminPage

    var body: some View {
        Kit.Card(title: "Activity", description: "What admins did on this server, newest first: the last \(Contract.auditPage) changes.", flush: true) {
            Kit.LoaderView(admin.activity, problem: "Could not load what happened on this server.") { entries in
                if entries.isEmpty {
                    Kit.EmptyState(icon: .file, title: "Nothing has happened yet", text: "Approvals, bans, changed limits and settings show here, with who did them and when.")
                } else {
                    Kit.List("Activity") {
                        ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                            let line = AdminModel.auditLine(entry, admin.nameOf)
                            Kit.Row(line.text, icon: icon(line.kind), subtitle: AdminModel.formatWhen(entry.at), wrap: true)
                        }
                    }
                }
            } skeleton: {
                Kit.Skeleton(rows: 4)
            }
        } actions: {
            Kit.Button("Refresh", kind: .quiet, small: true) { await admin.activity.reload() }
        }
    }

    private func icon(_ kind: AdminModel.AuditKind) -> Icon {
        switch kind {
        case .approve: .check
        case .deny: .close
        case .ban: .lock
        case .unban: .unlock
        case .role, .admin: .shield
        case .quota: .boards
        case .signout: .signout
        case .delete: .trash
        case .settings: .settings
        case .signup: .user
        case .other: .file
        }
    }
}
