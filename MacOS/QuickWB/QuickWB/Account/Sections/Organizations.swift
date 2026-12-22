import SwiftUI

/// Organizations: groups of people who share boards and Claude API keys (src/account/sections/organizations.ts).
/// Three kinds of page, all kept in the address:
///   account/organizations                        the list, with invitations on top
///   account/organizations/<id>[/<tab>]           one organization with its tabs
///   account/organizations/<id>/members/<userId>  one member of it
/// Who may do what follows server/orgs.ts (OrgLogic.memberRights, orgRights): a control the caller may not use is left
/// out, not shown disabled.
extension AccountSection {
    static var organizations: AccountSection {
        AccountSection(id: "organizations", label: "Organizations", icon: .building, group: .sharing) { ctx in organizationsContent(ctx) }
    }

    @ViewBuilder private static func organizationsContent(_ ctx: SectionContext) -> some View {
        let place = canonical(ctx)
        if let page = OrgPage(ctx, place) { OrgPageView(page: page) } else { OrgListView(list: OrgList(ctx)) }
    }

    /// A mistyped tab or a longer spelling: the address shows what is open (once the shell has finished mounting).
    private static func canonical(_ ctx: SectionContext) -> OrgPlace {
        let place = OrgLogic.placeOf(ctx.path), path = OrgLogic.pathOf(place)
        if path != ctx.path { Task { ctx.setPath(path, .replace) } }
        return place
    }
}

extension OrgLogic.RoleTone {
    var badge: Kit.BadgeTone {
        switch self {
        case .strong: .strong
        case .accent: .accent
        case .neutral: .neutral
        }
    }
}

struct OrgRoleBadge: View {
    let role: OrgRole
    var body: some View { Kit.Badge(OrgLogic.roleLabel(role), OrgLogic.roleTone(role).badge) }
}

// MARK: the list

struct OrgListView: View {
    @Bindable var list: OrgList
    @FocusState private var atName: Bool

    var body: some View {
        Kit.SectionHeader(title: "Organizations", description: "A group of people, such as a class or a team, who share boards and can share Claude API keys.") {
            if !list.isCreating { Kit.Button("New organization", kind: .primary, icon: .plus) { list.openForm() } }
        }
        if list.isCreating { form }
        if !list.said.text.isEmpty { Kit.InlineStatus(list.said).padding(.horizontal, 2) }
        Kit.LoaderView(list.orgs, problem: "Could not load your organizations.") { orgs in
            let (invitations, memberships) = OrgLogic.splitOrgs(orgs)
            VStack(alignment: .leading, spacing: 16) {
                ForEach(invitations) { OrgInvitationCard(list: list, invitation: list.invitation($0)) }
                if memberships.isEmpty { empty(!invitations.isEmpty) } else { yours(memberships) }
            }
        } skeleton: {
            Kit.Card(flush: true) { Kit.Skeleton(rows: 3) }
        }
    }

    private var form: some View {
        Kit.Card(title: "New organization", description: "You will be its owner. Invite people once it is made.") {
            Kit.Field("Name", hint: "A class, a team or a club. You can rename it later.", error: list.nameProblem, narrow: true) {
                Kit.TextInput($list.name, placeholder: "Maths club", maxLength: Contract.orgNameMax, focus: true).focused($atName)
            }
            Kit.CardFooter {
                Kit.Button("Cancel", kind: .quiet) { list.closeForm() }
                Kit.Button("Create organization", kind: .primary, busyLabel: "Creating…", work: list.creating, action: create)
            }
        }
        .onSubmit { list.creating.run(create) }
    }

    private func create() async {
        await list.create()
        if !list.nameProblem.isEmpty { atName = true }
    }

    private func yours(_ orgs: [OrgSummary]) -> some View {
        Kit.Card(title: "Your organizations", flush: true) {
            Kit.List("Your organizations") {
                ForEach(orgs) { org in
                    Kit.Row(
                        org.name, icon: .building, subtitle: Format.count(org.members, "member", "members"),
                        meta: { OrgRoleBadge(role: org.role) }
                    )
                    .onOpen { list.open(org) }
                }
            }
        }
    }

    private func empty(_ invited: Bool) -> some View {
        Kit.Card {
            Kit.EmptyState(
                icon: .building, title: "You are not in an organization",
                text: invited
                    ? "Accept an invitation above, or make your own organization for a class or a team."
                    : "When someone invites you to one, it shows up here. You can also make your own for a class or a team.")
        }
    }
}

private struct OrgInvitationCard: View {
    let list: OrgList
    let invitation: OrgInvitation

    var body: some View {
        let org = invitation.org
        let role = org.role == .admin ? "as an admin" : "as a member"
        Kit.Card(
            title: "Invitation to \(org.name)",
            description: "\(Format.count(org.members, "member", "members")). Joining lets you open its boards and use the API keys it shares."
        ) {
            if let inviter = org.invitedBy {
                Kit.Person(inviter, url: list.ctx.api.avatarUrl(inviter), detail: "Invited you \(role)")
            } else {
                Kit.Note("You are invited \(role).")
            }
            Kit.ErrorLine(invitation.problem)
            Kit.CardFooter {
                Kit.Button("Decline", kind: .quiet, disabled: invitation.accepting.busy, work: invitation.declining) { Task { await list.decline(invitation) } }
                    .accessibilityLabel("Decline the invitation to \(org.name)")
                Kit.Button("Accept", kind: .primary, disabled: invitation.declining.busy, busyLabel: "Joining…", work: invitation.accepting) {
                    await list.accept(invitation)
                }
                .accessibilityLabel("Accept the invitation to \(org.name)")
            }
        }
    }
}

// MARK: one organization

struct OrgPageView: View {
    let page: OrgPage

    var body: some View {
        if page.userId != nil { memberHeader } else { header }
        switch page.state {
        case .loading: Kit.Card(flush: true) { Kit.Skeleton(rows: 4) }
        case .failed(let text):
            Kit.Card { Kit.ErrorState(title: "Could not load this organization.", text: text) { await page.load() } }
        case .gone:
            Kit.Card {
                Kit.EmptyState(icon: .building, title: "This organization is not available", text: "It may have been deleted, or you are no longer a member of it.") {
                    Kit.Button("Back to organizations") { page.toList() }
                }
            }
        case .shown(let model):
            Group {
                if page.userId == nil {
                    tabs(model)
                } else if let person = page.person {
                    VStack(alignment: .leading, spacing: 16) { OrgMemberPage(model: model, member: model.member(person.user.id) ?? person) }
                } else {
                    Kit.Card {
                        Kit.EmptyState(
                            icon: .people, title: "This person is not in the organization",
                            text: "They may have left, been removed, or answered their invitation meanwhile."
                        ) { Kit.Button("Back to members") { page.toMembers() } }
                    }
                }
            }
            .id(ObjectIdentifier(model))
        }
    }

    @ViewBuilder private var header: some View {
        Kit.SectionHeader(title: page.name ?? "Organization", back: ("Organizations", page.toList))
            .padding(.bottom, page.model == nil ? 0 : -14)
        if let org = page.model?.detail.org {
            HStack(spacing: 10) {
                OrgRoleBadge(role: org.role)
                Text(Format.count(org.members, "member", "members")).foregroundStyle(Theme.ink2)
            }
            .accessibilityElement(children: .combine)
            .padding(.bottom, 4)
        }
    }

    private var memberHeader: some View {
        let person = page.person.map { page.model?.member($0.user.id) ?? $0 }
        let loading = if case .loading = page.state { true } else { false }
        return Kit.SectionHeader(
            title: person.map { OrgLogic.nameOf($0.user) } ?? "Member", description: person.map { "@\($0.user.username)" } ?? (loading ? " " : nil),
            back: (page.name ?? "Members", page.toMembers))
    }

    private func tabs(_ model: OrgModel) -> some View {
        Kit.Tabs("Organization", selected: Binding(get: { page.tab.rawValue }, set: { page.select(OrgTab(rawValue: $0) ?? .members) }), tabs: [
            tab(.members) { OrgMembersTab(model: model) },
            tab(.access) { OrgAccessTab(model: model) },
            tab(.ai) { OrgAiTab(model: model) },
            tab(.keys) { OrgKeysTab(keys: model.keys) },
            tab(.settings) { OrgSettingsTab(model: model) },
        ])
    }

    private func tab(_ id: OrgTab, @ViewBuilder _ content: @escaping () -> some View) -> Kit.Tab { Kit.Tab(id.rawValue, id.label, content: content) }
}
