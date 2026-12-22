import Foundation

/// What the notices need of api.orgs (OrgsClient fits).
protocol OrgInvitations: Sendable {
    func list() async throws -> [OrgSummary]
    func accept(_ orgId: String) async throws -> OrgSummary
    func decline(_ orgId: String) async throws
}
extension OrgsClient: OrgInvitations {}

/// Invitations to organizations as notices for the home page (src/account/orgnotices.ts): one per pending invitation, each
/// with Accept and Decline (which asks first). The account page's Organizations section shows the same invitations.
enum OrgNotices {
    /// "Ada Lovelace invited you to Maths club."
    static func invitationText(_ name: String, _ invitedBy: PublicUser?, _ role: OrgRole) -> String {
        let place = name + (role == .admin ? " as an admin." : ".")
        return invitedBy.map { "\(OrgLogic.nameOf($0)) invited you to \(place)" } ?? "You are invited to \(place)"
    }

    /// One notice per invitation waiting for the signed-in user, in the order of the list. Failures of list() are passed on.
    @MainActor static func orgInvitationNotices(_ orgs: any OrgInvitations) async throws -> [HomeNotice] {
        let said = { (error: Error) in OrgLogic.orgErrorText(error, .answer) }
        return try await orgs.list().filter { $0.status == .invited }.map { org in
            HomeNotice(
                id: "org-invite-\(org.id)", text: invitationText(org.name, org.invitedBy, org.role),
                actions: [
                    HomeNotice.Action(label: "Accept", run: { _ = try await orgs.accept(org.id) }, errorText: said),
                    HomeNotice.Action(
                        label: "Decline", run: { try await orgs.decline(org.id) },
                        // The same question as the account page's Organizations section.
                        confirm: HomeNotice.Question(
                            title: "Decline the invitation to \(org.name)?",
                            message: "To join later, someone in the organization has to invite you again.", confirmLabel: "Decline invitation"),
                        errorText: said),
                ])
        }
    }
}
