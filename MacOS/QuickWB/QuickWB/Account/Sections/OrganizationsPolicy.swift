import SwiftUI

/// The Access and AI tools tabs of an organization: its policy (src/account/sections/org-policy.ts). Admins change it,
/// at once; everyone else sees the same settings as plain text.
struct OrgAccessTab: View {
    let model: OrgModel

    var body: some View {
        if OrgLogic.orgRights(model.role).policy { editable } else { readOnly }
        Kit.Note("Admins and the owner can always open, change and manage every board of the organization. One person’s access is set on their page under Members, and one board’s in its own sharing.")
    }

    private var editable: some View {
        let policy = model.policy
        return Kit.Card(title: "Boards", description: "These apply at once to every board of the organization.", flush: true) {
            Kit.Field("What members can do with its boards", hint: OrgLogic.defaultAccessConsequence(policy.defaultAccess)) {
                Kit.Segmented(
                    "What members can do with its boards", options: OrgPolicy.DefaultAccess.allCases.map { Kit.Option($0, OrgLogic.defaultAccessLabel($0)) },
                    value: Binding(get: { model.policy.defaultAccess }, set: { next in if next != model.policy.defaultAccess { change { $0.defaultAccess = next } } }))
            }
            .padding(.horizontal, Theme.pad)
            .padding(.vertical, 14)
            Kit.Hairline()
            Kit.SwitchRow("Members can add boards", hint: OrgLogic.createBoardsConsequence(policy.membersCreateBoards), checked: policy.membersCreateBoards) { on in
                change { $0.membersCreateBoards = on }
            }
            Kit.Hairline()
            Kit.SwitchRow("Sharing outside the organization", hint: OrgLogic.outsideSharingConsequence(policy.outsideSharing), checked: policy.outsideSharing) { on in
                change { $0.outsideSharing = on }
            }
        } actions: {
            Kit.InlineStatus(model.accessStatus)
        }
    }

    private func change(_ edit: @escaping @Sendable (inout OrgPolicy) -> Void) {
        Task {
            await model.changePolicy(model.accessStatus) { policy in
                var next = policy
                edit(&next)
                return next
            }
        }
    }

    @ViewBuilder private var readOnly: some View {
        let policy = model.detail.policy
        Kit.Card(title: "Boards", description: "Set by the organization’s admins.", flush: true) {
            Kit.List("How the organization’s boards are shared") {
                Kit.Row(
                    "What members can do with its boards", subtitle: OrgLogic.defaultAccessConsequence(policy.defaultAccess),
                    trailing: { Kit.Badge(OrgLogic.defaultAccessLabel(policy.defaultAccess)) })
                Kit.Row("Members can add boards", subtitle: OrgLogic.createBoardsConsequence(policy.membersCreateBoards), trailing: { OrgOnOff(on: policy.membersCreateBoards) })
                Kit.Row("Sharing outside the organization", subtitle: OrgLogic.outsideSharingConsequence(policy.outsideSharing), trailing: { OrgOnOff(on: policy.outsideSharing) })
            }
        }
        Kit.Card(title: "Your access") { Kit.Note(yours(OrgLogic.effectiveAccess(model.role, model.me?.access ?? .default, policy))) }
    }

    private func yours(_ access: OrgLogic.Effective) -> String {
        switch access {
        case .manage: "You can manage every board of the organization."
        case .noAccess: "You see only the organization’s boards that are shared with you by name."
        case .view: "You can open every board of the organization, but only look."
        case .edit: "You can open and change every board of the organization."
        }
    }
}

private struct OrgOnOff: View {
    let on: Bool
    var body: some View { Kit.Badge(on ? "On" : "Off", on ? .accent : .neutral) }
}

struct OrgAiTab: View {
    let model: OrgModel

    private static let description =
        "A tool turned off here is off on the organization’s boards and with its shared API keys. People can still use it with their own key on their personal boards."

    var body: some View {
        if OrgLogic.orgRights(model.role).policy { editable } else { readOnly }
    }

    @ViewBuilder private var editable: some View {
        let policy = model.policy
        Kit.Card(title: "AI tools", description: Self.description, flush: true) {
            ForEach(AiTool.allCases, id: \.self) { tool in
                let info = OrgLogic.aiToolInfo(tool)
                if tool != AiTool.allCases.first { Kit.Hairline() }
                Kit.SwitchRow(info.label, hint: info.hint, checked: OrgLogic.toolOn(policy, tool)) { on in
                    Task { await model.changePolicy(model.aiStatus) { OrgLogic.withPolicyTool($0, tool, on) } }
                }
            }
        } actions: {
            Kit.InlineStatus(model.aiStatus)
        }
        Kit.Card(title: "For one person", description: "A tool can be turned on or off for one member, whatever is set here: open their page under Members.") {
            Kit.Button("Open members", icon: .people, small: true) { model.showTab(.members) }
        }
    }

    @ViewBuilder private var readOnly: some View {
        let policy = model.detail.policy
        Kit.Card(title: "AI tools", description: Self.description, flush: true) {
            Kit.List("AI tools in the organization") {
                ForEach(AiTool.allCases, id: \.self) { tool in
                    let info = OrgLogic.aiToolInfo(tool), on = OrgLogic.toolOn(policy, tool), mine = model.detail.aiAllowed.contains(tool)
                    Kit.Row(info.label, subtitle: info.hint) {
                        if mine != on { Text(mine ? "On for you" : "Off for you") }
                    } trailing: {
                        OrgOnOff(on: on)
                    }
                }
            }
        }
        Kit.Note("The organization’s admins can turn a tool on or off for one person.")
    }
}

// MARK: - settings

/// The Settings tab (src/account/sections/org-settings.ts): its name (admins rename it), leaving it (anyone but the
/// owner, who is told why not), and deleting it (the owner only, after typing its name).
struct OrgSettingsTab: View {
    let model: OrgModel

    var body: some View {
        let rights = OrgLogic.orgRights(model.role)
        if rights.rename { OrgNameCard(rename: model.rename) } else { about }
        if rights.leave {
            Kit.Card(title: "Leave organization", description: "Your boards in it leave with you. You need a new invitation to come back.") {
                Kit.CardFooter(model.leaveStatus) {
                    Kit.Button("Leave organization", kind: .quietDanger, icon: .signout, busyLabel: "Leaving…", work: model.leaving) { Task { await model.leave() } }
                }
            }
        } else {
            Kit.Card(title: "Leave organization") { Kit.Note(rights.leaveReason) }
        }
        if model.role == .owner {
            Kit.Card(
                title: "Delete organization",
                description: "Its boards go back to their owners as personal boards, and its shared API keys are deleted. This cannot be undone.", danger: true
            ) {
                Kit.CardFooter(model.deleteStatus) {
                    Kit.Button("Delete organization", kind: .danger, icon: .trash, busyLabel: "Deleting…", work: model.deleting) { Task { await model.delete() } }
                }
            }
        }
    }

    private var about: some View {
        let org = model.detail.org
        return Kit.Card(title: "About") {
            Kit.Facts {
                Kit.Fact("Name", org.name)
                Kit.Fact("Your role") { OrgRoleBadge(role: org.role) }
                Kit.Fact("Members", Format.count(org.members, "member", "members"))
            }
            Kit.Note("Only the organization’s owner and admins can rename it.")
        }
    }
}

private struct OrgNameCard: View {
    @Bindable var rename: OrgRename
    @FocusState private var atName: Bool

    var body: some View {
        Kit.Card(title: "Name") {
            Kit.Field("Organization name", hint: "What members see in their list of organizations and on its boards.", error: rename.problem, narrow: true) {
                Kit.TextInput($rename.name, maxLength: Contract.orgNameMax).focused($atName)
            }
            Kit.CardFooter(rename.status) {
                Kit.Button("Save name", kind: .primary, disabled: !rename.changed, busyLabel: "Saving…", work: rename.saving, action: save)
            }
        }
        .onSubmit { rename.saving.run(save) }
    }

    private func save() async {
        await rename.save()
        if !rename.problem.isEmpty { atName = true }
    }
}
