import AppKit
import SwiftUI

/// Sign in or create an account: what is typed and what became of it. Passwords are only ever held in the fields, which
/// are emptied when the dialog closes.
@MainActor @Observable final class AuthForm {
    enum Mode { case login, register }

    let signupAllowed: Bool
    private(set) var mode = Mode.login
    var username: String
    var password = ""
    var confirm = ""
    private(set) var error = ""
    let work = Kit.Work()
    /// The signed-in user; nil when the dialog was closed.
    private(set) var result: User?

    @ObservationIgnored private let api: Api
    @ObservationIgnored fileprivate var close: () -> Void = {}

    init(api: Api, signupAllowed: Bool, username: String = "") {
        self.api = api
        self.signupAllowed = signupAllowed
        self.username = username
    }

    var register: Bool { mode == .register }

    /// To the other form, with the username kept.
    func swap() {
        guard !work.busy, signupAllowed else { return }
        mode = register ? .login : .register
        clear()
        error = ""
    }

    func clear() {
        password = ""
        confirm = ""
    }

    /// What is wrong with the form; "" = nothing.
    private func problem(_ name: String) -> String {
        if name.isEmpty || password.isEmpty { return "Enter a username and a password." }
        guard register else { return "" }
        if !Contract.isUsername(name) { return "Usernames are 3 to 32 letters, digits, dots, dashes or underscores." }
        if password.utf16.count < Contract.passwordMin { return "The password needs at least \(Contract.passwordMin) characters." }
        return password.utf16.elementsEqual(confirm.utf16) ? "" : "The passwords do not match."
    }

    func submit() async {
        let name = OrgText.trim(username)
        error = problem(name)
        guard error.isEmpty else { return }
        let credentials = Credentials(username: name, password: password)
        do {
            guard register else { return finish(try await api.login(credentials)) }
            switch try await api.register(credentials) {
            case .user(let user): finish(user)
            // Created, but an admin has to approve it first: there is no session yet.
            case .pending: error = "Your account was created. An admin has to approve it before you can sign in."
            }
        } catch {
            self.error = Api.errorText(error)
        }
    }

    private func finish(_ user: User) {
        result = user
        close()
    }
    /// Not while the server is asked: it may be signing in.
    func cancel() { if !work.busy { close() } }
}

/// The session ended with a board open: the password again, for the same user.
@MainActor @Observable final class ReauthForm {
    let username: String
    var password = ""
    private(set) var error = ""
    let work = Kit.Work()
    @ObservationIgnored private let signIn: (String) async throws -> Void
    @ObservationIgnored var finish: (AuthDialogs.ReauthResult) -> Void = { _ in }

    init(username: String, signIn: @escaping (String) async throws -> Void) {
        self.username = username
        self.signIn = signIn
    }

    func submit() async {
        guard !password.isEmpty else { return }
        error = ""
        do {
            try await signIn(password)
            finish(.signedin)
        } catch let failure {
            // Something else than the server's answer says itself what is wrong (another user signed in).
            error = failure is ApiFailure ? Api.errorText(failure) : (failure as? LocalizedError)?.errorDescription ?? Api.errorText(failure)
        }
    }
}

/// The dialogs of src/account/dialogs.ts where a password is typed. (Lost edits, choices and busy: WindowModel.)
@MainActor enum AuthDialogs {
    /// Sign in or create an account: the signed-in user, or nil when closed.
    static func authDialog(
        _ window: WindowModel, _ api: Api, signupAllowed: Bool, username: String? = nil, intro: String? = nil, cancelLabel: String = "Cancel"
    ) async -> User? {
        let form = AuthForm(api: api, signupAllowed: signupAllowed, username: username ?? "")
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let handle = window.present("auth", onCancel: { form.cancel() }, onClosed: { done.resume() }) { _ in
                AuthDialogView(form: form, intro: intro, cancelLabel: cancelLabel)
            }
            form.close = { handle.close() }
        }
        form.clear()
        return form.result
    }

    enum ReauthResult: Sendable { case signedin, later, discard }

    /// The session ended with the board open: sign in again without losing what is on screen. The username is fixed, so
    /// the board cannot end up in another account.
    static func reauthDialog(
        _ window: WindowModel, username: String, message: String, signIn: @escaping (String) async throws -> Void,
        saveToFile: @escaping () async -> Void
    ) async -> ReauthResult {
        let form = ReauthForm(username: username, signIn: signIn)
        let result = await window.ask("reauth", dismiss: ReauthResult.later) { finish in
            ReauthDialogView(form: form, message: message, saveToFile: saveToFile, finish: finish)
        }
        form.password = ""
        return result
    }
}

struct AuthDialogView: View {
    @Bindable var form: AuthForm
    var intro: String?
    var cancelLabel = "Cancel"

    private var title: String { form.register ? "Create account" : "Sign in" }

    var body: some View {
        Kit.Dialog(title: title, message: intro, width: 400) {
            fields.id(form.mode)
            InsecureWarning()
            Kit.ErrorLine(form.error)
            if form.signupAllowed {
                Kit.LinkButton(form.register ? "I already have an account" : "Create an account") { form.swap() }
                    .disabled(form.work.busy)
            }
        } buttons: {
            Kit.Button(cancelLabel, disabled: form.work.busy) { form.cancel() }.keyboardShortcut(.cancelAction)
            Kit.Button(title, kind: .primary, work: form.work) { await form.submit() }.keyboardShortcut(.defaultAction)
        }
        .onSubmit { form.work.run(form.submit) }
    }

    /// Made anew for each form, so that Passwords sees the right kind of fields.
    @ViewBuilder private var fields: some View {
        let known = !form.username.isEmpty
        Kit.Field("Username") { Kit.TextInput($form.username, maxLength: 32, contentType: .username, focus: !known) }
        Kit.Field("Password") {
            Kit.TextInput($form.password, maxLength: Contract.passwordMax, contentType: form.register ? .newPassword : .password, secure: true, focus: known)
        }
        if form.register {
            Kit.Field("Repeat password", hint: "At least \(Contract.passwordMin) characters. \(PasswordNotes.forgotten)") {
                Kit.TextInput($form.confirm, maxLength: Contract.passwordMax, contentType: .newPassword, secure: true)
            }
        }
    }
}

struct ReauthDialogView: View {
    @Bindable var form: ReauthForm
    let message: String
    let saveToFile: () async -> Void
    let finish: (AuthDialogs.ReauthResult) -> Void

    var body: some View {
        Kit.Dialog(title: "Sign in again", message: message, width: 420) {
            Kit.Field("Username") { Kit.TextInput(.constant(form.username), contentType: .username, readOnly: true) }
            Kit.Field("Password") { Kit.TextInput($form.password, maxLength: Contract.passwordMax, contentType: .password, secure: true, focus: true) }
            InsecureWarning()
            Kit.ErrorLine(form.error)
            HStack(spacing: 16) {
                Kit.LinkButton("Save board to a file") { Task { await saveToFile() } }
                Kit.LinkButton("Discard changes and reload") { finish(.discard) }
            }
        } buttons: {
            Kit.Button("Not now") { finish(.later) }.keyboardShortcut(.cancelAction)
            Kit.Button("Sign in", kind: .primary, work: form.work) { await form.submit() }.keyboardShortcut(.defaultAction)
        }
        .onSubmit { form.work.run(form.submit) }
        .onAppear { form.finish = finish }
    }
}
