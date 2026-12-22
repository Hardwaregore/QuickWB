import SwiftUI

/// The danger zone (src/account/sections/danger.ts): deleting the account. Kept apart from everything else, at the end
/// of the sidebar, and drawn in the danger colour. The password is asked for here, and the host asks once more.
extension AccountSection {
    static var danger: AccountSection {
        AccountSection(id: "danger", label: "Danger zone", icon: .warning, group: .danger) { ctx in
            let form = PasswordForm(ctx.host)
            ctx.onLeave { form.clear() }
            return DangerSection(form: form)
        }
    }
}

struct DangerSection: View {
    @Bindable var form: PasswordForm

    var body: some View {
        Kit.SectionHeader(title: "Danger zone", description: "What is done here cannot be undone.")
        Kit.Card(
            title: "Delete account",
            description: "Removes your account with all its boards, files and settings from the server. Boards you own are deleted for the people you shared them with, too.",
            danger: true
        ) {
            Kit.Field("Password", hint: "Enter your password to confirm it is you.", narrow: true) {
                Kit.TextInput($form.current, maxLength: Contract.passwordMax, contentType: .password, secure: true)
            }
            InsecureWarning()
            Kit.ErrorLine(form.error)
            Kit.CardFooter { Kit.Button("Delete account", kind: .danger, work: form.work) { await form.deleteAccount() } }
        }
        .onSubmit { form.work.run(form.deleteAccount) }
    }
}
