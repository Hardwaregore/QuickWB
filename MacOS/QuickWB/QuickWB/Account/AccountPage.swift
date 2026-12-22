import SwiftUI

/// Puts up the account page of a signed-in user (src/account/startaccount.ts): asks the server what the page needs, then
/// makes the shell with the page's own operations. One per window view; AccountScreen owns it.
@MainActor @Observable final class AccountPage {
    let window: WindowModel
    /// nil while the server is asked.
    private(set) var shell: AccountShell?

    @ObservationIgnored private var api = AppModel.shared.api
    @ObservationIgnored private var writer: SettingsWriter?
    @ObservationIgnored private var attachment: SolveSettingsStore.Attachment?
    @ObservationIgnored private var userId = ""
    @ObservationIgnored private var settingsFailed = false
    @ObservationIgnored private var leaving = false
    @ObservationIgnored private var gone = false

    private static let probeMs = 8000.0
    static let reloadAfter: Duration = .milliseconds(1500)

    init(_ window: WindowModel) { self.window = window }

    /// `visit`: what the window found out about the server when this view opened.
    func start(_ visit: Visit? = nil, sections: [AccountSection]? = nil) async {
        guard shell == nil, let visit = visit ?? window.visit else { return }
        guard let user = visit.startup.user else {
            // Not signed in: there is no account to show.
            return window.reload(.home)
        }
        let api = visit.api
        self.api = api
        userId = user.id

        // What the server offers (the startup probe may be a little old).
        async let asked = try? api.session()
        var stored: AccountSettings?
        var loaded = true
        do { stored = try await api.getSettings() } catch { loaded = false }
        let info = await asked
        if gone { return }
        if !loaded { window.toast("Could not load your Solve settings.", .error) }

        let verify: @MainActor () async throws -> Bool = { [userId] in
            guard case .server(let info) = await api.probeSession(Self.probeMs) else { throw ApiFailure.network }
            return info.user?.id == userId
        }
        // What the server has is asked again before a write when it could not be read now.
        var read: (@MainActor () async throws -> AccountSettings?)?
        if !loaded { read = { try await api.getSettings() } }
        let writer = SettingsWriter(
            defaultModel: SolveTypes.defaultSolveModel, put: { try await api.putSettings($0) }, verifyUser: verify,
            onError: { [weak self] in self?.notSaved($0) }, stored: read)
        self.writer = writer
        attachment = SolveSettingsStore.useAccountSettings(stored) { [weak self] settings in
            self?.settingsFailed = false
            writer.write(settings)
        }

        let host = ProfileHost(
            username: user.username,
            changePassword: { [weak self] in try await self?.changePassword($0, $1) },
            signOut: { [weak self] in await self?.signOut() },
            signOutEverywhere: nil,
            deleteAccount: { [weak self] in try await self?.deleteAccount($0) ?? false },
            failed: { [weak self] in self?.ended($0) ?? true })
        let shell = AccountShell(
            window: window, api: api, user: user,
            session: SessionFacts(
                signupAllowed: info?.signupAllowed ?? visit.startup.signupAllowed,
                signup: info?.signup ?? (visit.startup.signupAllowed ? .open : .closed),
                features: info?.features ?? visit.features),
            host: host, sections: sections, settled: { [weak self] in await self?.settled() ?? false })
        window.leaveHandler = { [weak self] _ in await self?.mayLeave() ?? true }
        shell.start()
        self.shell = shell
    }

    /// The view was thrown away.
    func dispose() {
        gone = true
        shell?.dispose()
        attachment?.detach()
        attachment = nil
    }

    /// Asks about what is unsaved, then gives settings that the server does not have yet one more chance.
    private func mayLeave() async -> Bool {
        guard await shell?.confirmDiscard() ?? true else { return false }
        if let writer, writer.pending {
            if settingsFailed { writer.retry() }
            // A server that hangs must not hold the window.
            await withTaskGroup(of: Void.self) { group in
                group.addTask { await writer.idle() }
                group.addTask { try? await Task.sleep(for: .seconds(5)) }
                await group.next()
                group.cancelAll()
            }
        }
        return true
    }

    private func notSaved(_ error: Error) {
        settingsFailed = true
        if !ended(error) { window.toast("Could not save your Solve settings. \(Api.errorText(error))", .error) }
    }

    // MARK: the page's operations

    private func sameUser() async -> Bool {
        // Unreachable: the request that follows says so.
        guard case .server(let info) = await api.probeSession(Self.probeMs) else { return true }
        return info.user?.id == userId
    }

    /// The session is over: says so and starts again. False for any other failure.
    private func ended(_ error: Error) -> Bool {
        guard let failure = error as? ApiFailure, failure.status == 401 else { return false }
        if leaving || gone { return true }
        leaving = true
        window.toast("Your session has ended. Sign in again.", .error)
        let view = window.viewID
        Task {
            try? await Task.sleep(for: Self.reloadAfter)
            if window.viewID == view { window.reload() }
        }
        return true
    }

    private func settled() async -> Bool {
        guard let writer else { return true }
        await writer.idle()
        return !writer.pending && !settingsFailed
    }

    private func signOut() async {
        do {
            await writer?.idle()
            try await api.logout()
        } catch {
            return window.toast("Could not sign out. \(Api.errorText(error))", .error)
        }
        leaveForGood()
    }

    /// The account is no longer open on this Mac: the home page, for whoever comes next.
    private func leaveForGood() {
        SolveSettingsStore.forgetAccount()
        ThumbnailCache.shared.clear()
        attachment = nil
        Pointers.clearPointer()
        window.reload(.home)
    }

    private func changePassword(_ current: String, _ new: String) async throws {
        guard await sameUser() else { throw ApiFailure(401, "unauthenticated", "Signed in as someone else.") }
        await writer?.idle()
        try await api.changePassword(PasswordChange(currentPassword: current, newPassword: new))
    }

    private func deleteAccount(_ password: String) async throws -> Bool {
        let sure = await window.confirm(
            title: "Delete your account?",
            message: "All boards, files and settings of this account are removed from the server. This cannot be undone.",
            confirmLabel: "Delete account", danger: true)
        guard sure, await sameUser() else { return false }
        let busy = window.busy("Deleting your account…")
        defer { busy.close() }
        try await api.deleteAccount(password)
        leaveForGood()
        return true
    }
}
