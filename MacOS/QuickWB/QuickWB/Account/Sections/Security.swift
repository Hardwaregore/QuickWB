import SwiftUI

/// Security (src/account/sections/security.ts): the password, and where the account is signed in. The server has no list
/// of sessions, so "where" is this Mac; "sign out everywhere" is offered only when the host can do it.
extension AccountSection {
    static var security: AccountSection {
        AccountSection(id: "security", label: "Security", icon: .lock) { ctx in
            let form = PasswordForm(ctx.host)
            ctx.onLeave { form.clear() }
            return SecuritySection(ctx: ctx, form: form)
        }
    }
}

struct SecuritySection: View {
    let ctx: SectionContext
    @Bindable var form: PasswordForm

    var body: some View {
        Kit.SectionHeader(title: "Security", description: "Your password, and where your account is signed in.")
        Kit.Card(title: "Password", description: "Your boards are encrypted with it. Changing it signs out your other devices and ends your access tokens.") {
            Kit.Field("Current password", narrow: true) { password($form.current, .password) }
            Kit.Field("New password", hint: "At least \(Contract.passwordMin) characters.", narrow: true) { password($form.next, .newPassword) }
            Kit.Field("Repeat new password", narrow: true) { password($form.repeated, .newPassword) }
            Kit.Note(PasswordNotes.forgotten)
            InsecureWarning()
            Kit.ErrorLine(form.error)
            Kit.CardFooter(form.changed) {
                Kit.Button("Change password", kind: .primary, work: form.work) { await form.changePassword() }
            }
        }
        .onSubmit { form.work.run(form.changePassword) }
        Kit.Card(title: "Signed in", flush: true) {
            Kit.List("Where you are signed in") {
                Kit.Row("This Mac", icon: .user, subtitle: "You are signed in here.", trailing: {
                    Kit.Button("Sign out") { if await ctx.confirmDiscard() { await ctx.host.signOut() } }
                })
                if let everywhere = ctx.host.signOutEverywhere {
                    Kit.Row("Every device", icon: .signout, subtitle: "Ends every session of your account, wherever it is open.", trailing: {
                        Kit.Button("Sign out everywhere", kind: .quietDanger) { await signOutEverywhere(everywhere) }
                    })
                }
            }
        }
        if ctx.host.signOutEverywhere == nil {
            Kit.Note("To sign out a device you no longer have, change your password: every other device is signed out.")
        }
    }

    private func password(_ text: Binding<String>, _ type: NSTextContentType) -> some View {
        Kit.TextInput(text, maxLength: Contract.passwordMax, contentType: type, secure: true)
    }

    private func signOutEverywhere(_ work: () async throws -> Void) async {
        let ok = await ctx.confirm(
            title: "Sign out everywhere?", message: "Every device and every access token of your account is signed out, this Mac included.",
            confirmLabel: "Sign out everywhere", danger: true)
        guard ok else { return }
        do { try await work() } catch {
            if !ctx.failed(error) { ctx.toast("Could not sign out everywhere. \(Api.errorText(error))", .error) }
        }
    }
}
