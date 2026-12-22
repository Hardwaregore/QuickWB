import SwiftUI

/// The account page's password forms (src/account/accountforms.ts): change the password (Sections/Security) and delete
/// the account (Sections/Danger). Passwords are only ever held in the fields, which clear() empties.
@MainActor @Observable final class PasswordForm {
    var current = ""
    var next = ""
    var repeated = ""
    private(set) var error = ""
    /// Stays until the form is sent again: the fields are empty by then, and this is all that says it worked.
    let changed = Kit.Status()
    let work = Kit.Work()
    @ObservationIgnored private let host: ProfileHost

    init(_ host: ProfileHost) { self.host = host }

    /// Empty the password fields.
    func clear() {
        current = ""
        next = ""
        repeated = ""
    }

    /// `work` returns what is wrong with the form ("" = done).
    private func submitting(_ work: () async throws -> String) async {
        error = ""
        do {
            error = try await work()
        } catch let failure {
            if host.failed(failure) { clear() }
            else if (failure as? ApiFailure)?.code == "bad_credentials" { error = "That password is wrong." }
            else { error = Api.errorText(failure) }
        }
    }

    func changePassword() async {
        await submitting {
            changed.say("")
            if current.isEmpty { return "Enter your current password." }
            if next.utf16.count < Contract.passwordMin { return "The new password needs at least \(Contract.passwordMin) characters." }
            if !next.utf16.elementsEqual(repeated.utf16) { return "The new passwords do not match." }
            try await host.changePassword(current, next)
            clear()
            changed.say("Password changed. Other devices were signed out.", .ok, stay: true)
            return ""
        }
    }

    func deleteAccount() async {
        await submitting {
            if current.isEmpty { return "Enter your password." }
            _ = try await host.deleteAccount(current)
            return ""
        }
    }
}

/// The warning wherever a password is typed over plain http; nothing when the connection is safe.
struct InsecureWarning: View {
    var body: some View {
        if let text = PasswordNotes.insecure(AppModel.shared.serverURL) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                IconView(.warning, size: 11)
                Text(text).fixedSize(horizontal: false, vertical: true)
            }
            .font(.kitSmall)
            .foregroundStyle(Theme.dangerText)
            .accessibilityElement(children: .combine)
        }
    }
}
