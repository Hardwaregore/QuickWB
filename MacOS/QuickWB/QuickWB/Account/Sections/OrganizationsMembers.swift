import SwiftUI

/// The Members tab (src/account/sections/org-members.ts): inviting someone by username, everyone in the organization
/// with their role, their access to its boards and their AI tools, and the invitations still waiting (admins only). A row
/// opens that member's page when there is something the caller may change there.
struct OrgMembersTab: View {
    @Bindable var model: OrgModel

    var body: some View {
        let rights = OrgLogic.orgRights(model.role)
        let (active, invited) = OrgLogic.groupMembers(model.detail.members)
        if rights.invite { OrgInviteCard(model: model, invite: model.invite) }
        members(active, sees: rights.invite)
        if !invited.isEmpty { waiting(invited) }
        if !rights.invite { Kit.Note("Only the organization’s owner and admins can invite people.") }
    }

    private func members(_ active: [OrgMember], sees all: Bool) -> some View {
        let filters = active.count >= OrgLogic.filterFrom
        let shown = filters ? OrgLogic.filterMembers(active, model.memberQuery) : active
        return Kit.Card(title: active.count > 1 ? "Members · \(active.count)" : "Members", flush: true) {
            if filters {
                Kit.Field("Find a member", hideLabel: true) { Kit.TextInput($model.memberQuery, placeholder: "Name or username") }
                    .padding(.horizontal, Theme.pad).padding(.vertical, 12)
                Kit.Hairline()
            }
            if active.isEmpty {
                Kit.EmptyState(icon: .people, title: "No members to show", text: "Members appear here once they accept their invitation.")
            } else if shown.isEmpty {
                Kit.EmptyState(icon: .search, title: "No member matches “\(OrgText.trim(model.memberQuery))”", text: "Try part of their name or username.")
            } else {
                Kit.List("Members of \(model.detail.org.name)") { ForEach(shown, id: \.user.id) { row($0, sees: all) } }
            }
        }
    }

    @ViewBuilder private func row(_ m: OrgMember, sees all: Bool) -> some View {
        let mine = m.user.id == model.meId, who = mine ? OrgLogic.Who.you : .them
        let row = Kit.Row {
            Kit.Person(m.user, url: model.ctx.api.avatarUrl(m.user))
        } meta: {
            // Owner and admins stand out; a plain member needs no badge.
            if m.role != .member || mine {
                HStack(spacing: 6) {
                    if m.role != .member { OrgRoleBadge(role: m.role) }
                    if mine { Kit.Badge("You") }
                }
            }
            // Admins see everyone's settings; a plain member sees their own.
            if all || mine {
                Text(OrgLogic.accessFact(m, model.detail.policy, who))
                if let ai = OrgLogic.aiFact(m.ai, model.detail.policy, who) { Text(ai) }
            }
        }
        if model.rights(m).any { row.onOpen { model.openMember(m.user.id) } } else { row }
    }

    private func waiting(_ invited: [OrgMember]) -> some View {
        Kit.Card(title: "Invitations waiting", description: "They are not members until they accept.", flush: true) {
            Kit.List("Invitations waiting") {
                ForEach(invited, id: \.user.id) { m in
                    let row = Kit.Row {
                        Kit.Person(m.user, url: model.ctx.api.avatarUrl(m.user))
                    } meta: {
                        Kit.Badge("Invited", .accent)
                        Text(m.role == .admin ? "As an admin" : "As a member")
                        if m.joinedAt > 0 { Text("Sent \(Format.formatAgo(m.joinedAt))") }
                    }
                    if model.rights(m).any { row.onOpen { model.openMember(m.user.id) } } else { row }
                }
            }
        }
    }
}

private struct OrgInviteCard: View {
    let model: OrgModel
    @Bindable var invite: OrgInvite
    @FocusState private var atName: Bool

    var body: some View {
        Kit.Card(
            title: "Invite someone",
            description: invite.mayPickRole ? "They need a QuickWB account on this server." : "They need a QuickWB account on this server. Only the owner can add admins."
        ) {
            Kit.FieldRow {
                Kit.Field("Username", hint: "The name they sign in with.", error: invite.problem) { Kit.TextInput($invite.username, placeholder: "username").focused($atName) }
                if invite.mayPickRole {
                    Kit.Field("Role", hint: "Admins can invite people and change settings.") {
                        Kit.Select([Kit.Option(.member, "Member"), Kit.Option(.admin, "Admin")], value: $invite.role)
                    }
                }
            }
            if let user = invite.found {
                found(user)
            } else {
                Kit.CardFooter(invite.status) { Kit.Button("Find", kind: .primary, icon: .search, busyLabel: "Finding…", work: invite.finding, action: find) }
            }
        }
        .onSubmit { if invite.found == nil { invite.finding.run(find) } else { invite.sending.run(send) } }
    }

    private func find() async {
        await invite.find()
        // Return sends the invitation from there.
        atName = true
    }

    private func send() async {
        await invite.send()
        atName = true
    }

    private func found(_ user: PublicUser) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Kit.Person(user, url: model.ctx.api.avatarUrl(user), size: 40)
            Kit.Note("They join as \(invite.sentRole == .admin ? "an admin" : "a member") once they accept.")
            Kit.CardFooter {
                Kit.Button("Cancel", kind: .quiet) {
                    invite.cancel()
                    atName = true
                }
                Kit.Button("Invite \(OrgLogic.nameOf(user))", kind: .primary, busyLabel: "Inviting…", work: invite.sending, action: send)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(Theme.surface2, in: .rect(cornerRadius: Theme.radiusSmall))
        .overlay { RoundedRectangle(cornerRadius: Theme.radiusSmall).strokeBorder(Theme.border).allowsHitTesting(false) }
    }
}

// MARK: - a member's page

/// One member: their role (the owner switches member / admin, or hands the organization over), their access to the
/// organization's boards, their AI tools (each follows the organization unless set here), and removing them. Leaving is
/// in Settings. Changes apply at once and are taken back on screen when the server refuses them.
struct OrgMemberPage: View {
    let model: OrgModel
    let member: OrgMember

    private var isMe: Bool { member.user.id == model.meId }
    private var name: String { OrgLogic.nameOf(member.user) }

    var body: some View {
        let rights = model.rights(member)
        summary(rights)
        if rights.role { role(rights) }
        if rights.takeOver {
            Kit.Card(title: "Ownership", description: "The owner’s account is suspended. As an admin you can take the organization over.") {
                Kit.CardFooter(model.ownerStatus) {
                    Kit.Button("Take over as owner", icon: .shield, work: model.handingOver) { Task { await model.takeOver(member) } }
                }
            }
        }
        if member.status == .active {
            if member.role != .member {
                Kit.Card(title: "Boards") {
                    Kit.Note("As \(member.role == .owner ? "the owner" : "an admin"), \(isMe ? "you" : name) can open, change and manage every board of the organization.")
                }
            } else if rights.access {
                access
            }
        }
        if rights.ai { ai }
        if rights.remove { remove }
        if rights.leave { Kit.Note("To leave the organization, open its Settings tab.") }
    }

    private func summary(_ rights: MemberRights) -> some View {
        Kit.Card {
            Kit.Facts {
                // The role has its own card when it can be changed here.
                if !rights.role {
                    Kit.Fact("Role") {
                        HStack(spacing: 6) {
                            OrgRoleBadge(role: member.role)
                            if isMe { Kit.Badge("You") }
                        }
                    }
                }
                if member.status == .invited {
                    Kit.Fact("Status") {
                        HStack(spacing: 8) {
                            Kit.Badge("Invited", .accent)
                            Text("Sent \(Format.formatDay(member.joinedAt))")
                        }
                    }
                } else {
                    let day = Format.formatDay(member.joinedAt)
                    Kit.Fact("Member since", day.isEmpty ? "Unknown" : day)
                }
            }
        }
    }

    private func role(_ rights: MemberRights) -> some View {
        Kit.Card(title: "Role", description: rights.makeOwner ? "Making them the owner hands the organization over to them." : nil) {
            Kit.Field(
                "Role", hint: "Admins can invite and remove members, change the organization’s settings and manage all of its boards.", hideLabel: true
            ) {
                Kit.Segmented(
                    "Role", options: [Kit.Option(OrgRole.member, "Member"), Kit.Option(.admin, "Admin")],
                    value: binding { $0.role == .admin ? .admin : .member } edit: { .role($0) } status: { model.roleStatus })
            }
            Kit.CardFooter(model.roleStatus) {
                if rights.makeOwner { Kit.Button("Make owner", icon: .shield, work: model.handingOver) { Task { await model.handOver(member) } } }
            }
        }
    }

    private var access: some View {
        let policy = model.detail.policy
        return Kit.Card(
            title: "Boards", description: "Their access to every board of the organization. One board can still be set differently in its own sharing."
        ) {
            Kit.Field("What they can do with its boards", hint: OrgLogic.accessConsequence(model.shown(member).access, policy), narrow: true) {
                Kit.Select(
                    OrgLogic.accessOptions(policy).map { Kit.Option($0.value, $0.label) },
                    value: binding { $0.access } edit: { .access($0) } status: { model.memberAccessStatus })
            }
        } actions: {
            Kit.InlineStatus(model.memberAccessStatus)
        }
    }

    private var ai: some View {
        Kit.Card(
            title: "AI tools", description: OrgLogic.aiScope(isMe ? .you : .them)
        ) {
            ForEach(AiTool.allCases, id: \.self) { tool in
                let info = OrgLogic.aiToolInfo(tool)
                Kit.Field(
                    info.label, hint: "\(info.hint) Default follows the organization, which has it \(OrgLogic.toolOn(model.detail.policy, tool) ? "on" : "off")."
                ) {
                    Kit.Segmented(
                        info.label, options: [Kit.Option(OrgLogic.ToolState.default, "Default"), Kit.Option(.on, "On"), Kit.Option(.off, "Off")],
                        value: binding { OrgLogic.memberToolState($0.ai, tool) } edit: { .tool(tool, $0) } status: { model.memberAiStatus })
                }
            }
        } actions: {
            Kit.InlineStatus(model.memberAiStatus)
        }
    }

    private var remove: some View {
        let invited = member.status == .invited
        return Kit.Card(
            title: invited ? "Invitation" : "Remove from organization",
            description: invited
                ? "Sent \(Format.formatDay(member.joinedAt)). Until \(isMe ? "you" : name) accepts, nothing is shared with them."
                : "Their boards in the organization leave it with them, and the API keys they shared with it are deleted.",
            danger: !invited
        ) {
            Kit.CardFooter(model.removeStatus) {
                Kit.Button(invited ? "Take back invitation" : "Remove from organization", kind: invited ? .quietDanger : .danger, work: model.removing) {
                    Task { await model.remove(member) }
                }
            }
        }
    }

    /// A control that applies at once: it shows the change while it is on its way.
    private func binding<T: Equatable>(
        _ get: @escaping (OrgMember) -> T, edit: @escaping (T) -> OrgMemberEdit, status: @escaping () -> Kit.Status
    ) -> Binding<T> {
        Binding { get(model.shown(member)) } set: { next in
            if next != get(model.shown(member)) { Task { await model.change(member, edit(next), status()) } }
        }
    }
}
