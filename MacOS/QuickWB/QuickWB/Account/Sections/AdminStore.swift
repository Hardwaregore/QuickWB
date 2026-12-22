import Foundation
import Observation

/// What the store asks of the server (`Api.admin`; a stand-in in tests).
protocol AdminService: Sendable {
    func overview() async throws -> AdminOverview
    func updateSettings(_ patch: ServerSettingsPatch) async throws -> ServerSettings
    func users() async throws -> [AdminUser]
    func approve(_ userId: String) async throws -> AdminUser
    func deny(_ userId: String) async throws
    func ban(_ userId: String, _ reason: String?) async throws -> AdminUser
    func unban(_ userId: String) async throws -> AdminUser
    func setRole(_ userId: String, _ role: UserRole) async throws -> AdminUser
    func setQuota(_ userId: String, _ quotaBytes: Double?) async throws -> AdminUser
    func signOut(_ userId: String) async throws
    func deleteUser(_ userId: String) async throws
    func audit() async throws -> [AuditEntry]
}
extension AdminClient: AdminService {}

enum AdminRequest: Equatable, Sendable {
    case approve, deny
    case ban(reason: String)
    case unban
    case role(UserRole)
    /// nil = the server default.
    case quota(bytes: Double?)
    case signout, delete
}

/// What the Admin section knows, shared by its parts (overview, approval queue, people, settings, activity): the
/// people and the overview as last loaded, and every action on a person (src/account/sections/admin-store.ts). An
/// action updates the person's row and the overview's figures as soon as the server answers, then asks for the
/// server's own figures in the background, so nothing is reloaded in full.
///
/// Also the line under each person's name while something happens to them ("Banning…", "Banned", a refusal), so the
/// queue and the list say the same.
@MainActor @Observable final class AdminStore {
    struct RowNote: Equatable {
        enum Tone { case busy, ok, problem }
        let text: String
        let tone: Tone
    }

    /// Something happened to a person who is no longer listed ("Deleted Ada’s account.").
    struct Notice: Equatable {
        let text: String
        let ok: Bool
    }

    enum RunResult: Equatable {
        case ok
        case refused(String)
    }

    private(set) var state = AdminModel.State()
    /// The line under a person's name, by their id.
    private(set) var notes: [String: RowNote] = [:]
    /// True after a change the activity log does not show yet; cleared by auditSeen().
    @ObservationIgnored private(set) var auditStale = false
    /// For VoiceOver: a notice (nothing on screen says it), and a line that says how an action ended.
    @ObservationIgnored var onNotice: ((Notice) -> Void)?
    @ObservationIgnored var onNote: ((AdminUser, RowNote) -> Void)?
    @ObservationIgnored let api: any AdminService

    @ObservationIgnored private let failed: (Error) -> Bool
    @ObservationIgnored private let describe: (Error) -> String
    @ObservationIgnored private let okFor: Duration
    @ObservationIgnored private var usersAsked: Task<[AdminUser], Error>?
    @ObservationIgnored private var overviewAsked: Task<AdminOverview, Error>?
    /// Counts what was asked for: only the newest answer is used.
    @ObservationIgnored private var usersTurn = 0
    @ObservationIgnored private var overviewTurn = 0
    @ObservationIgnored private var timers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var disposed = false

    /// `failed`: true when the session ended (do nothing more). `describe`: a sentence for any other failure.
    /// `okFor`: how long an "it worked" line stays.
    init(
        api: any AdminService, failed: @escaping (Error) -> Bool = { _ in false }, describe: @escaping (Error) -> String = { Api.errorText($0) },
        okFor: Duration = .seconds(4)
    ) {
        self.api = api
        self.failed = failed
        self.describe = describe
        self.okFor = okFor
    }

    private func apply(_ change: AdminModel.Change) {
        let next = AdminModel.reduce(state, change)
        if next != state { state = next }
    }

    private func setNote(_ userId: String, _ note: RowNote?) {
        guard !disposed else { return }
        timers.removeValue(forKey: userId)?.cancel()
        notes[userId] = note
        guard let note, note.tone != .busy else { return }
        if let user = state.users?.first(where: { $0.id == userId }) { onNote?(user, note) }
        guard note.tone == .ok else { return }
        timers[userId] = Task { [weak self, okFor] in
            try? await Task.sleep(for: okFor)
            guard let self, !Task.isCancelled else { return }
            timers[userId] = nil
            notes[userId] = nil
        }
    }

    // MARK: loading

    /// The people (asked once; again after reload()).
    @discardableResult func users() async throws -> [AdminUser] { try await (usersAsked ?? loadUsers()).value }
    @discardableResult func overview() async throws -> AdminOverview { try await (overviewAsked ?? loadOverview()).value }

    @discardableResult private func loadUsers() -> Task<[AdminUser], Error> {
        usersTurn += 1
        let mine = usersTurn
        let asked = Task { @MainActor [api] in
            do {
                let users = try await api.users()
                if usersTurn == mine { apply(.users(users)) }
                return users
            } catch {
                // A failed load can be tried again.
                if usersTurn == mine { usersAsked = nil }
                throw error
            }
        }
        usersAsked = asked
        return asked
    }

    @discardableResult private func loadOverview() -> Task<AdminOverview, Error> {
        overviewTurn += 1
        let mine = overviewTurn
        let asked = Task { @MainActor [api] in
            do {
                let overview = try await api.overview()
                if overviewTurn == mine { apply(.overview(overview)) }
                return overview
            } catch {
                if overviewTurn == mine { overviewAsked = nil }
                throw error
            }
        }
        overviewAsked = asked
        return asked
    }

    /// Ask the server again for both.
    func reload() async throws {
        let (users, overview) = (loadUsers(), loadOverview())
        _ = try await (users.value, overview.value)
    }

    /// The overview again, quietly (a failure keeps the figures there are; the next change asks again).
    func refreshOverview() async { _ = try? await loadOverview().value }

    // MARK: actions

    private static func busyText(_ request: AdminRequest) -> String {
        switch request {
        case .approve: "Approving…"
        case .deny: "Turning down…"
        case .ban: "Banning…"
        case .unban: "Unbanning…"
        case .role: "Saving…"
        case .quota: "Saving the storage limit…"
        case .signout: "Signing out…"
        case .delete: "Deleting…"
        }
    }

    private static func doneText(_ request: AdminRequest, _ name: String) -> String {
        switch request {
        case .approve: "Approved. They can sign in now."
        case .deny: "Turned down \(name)’s request."
        case .ban: "Banned and signed out everywhere."
        case .unban: "Unbanned. They can sign in again."
        case .role(let role): role == .admin ? "Now an admin." : "No longer an admin."
        case .quota(let bytes): bytes == nil ? "Storage limit back to the default." : "Storage limit saved."
        case .signout: "Signed out everywhere."
        case .delete: "Deleted \(name)’s account."
        }
    }

    /// The action a request is, for refusalText().
    private static func actionOf(_ request: AdminRequest) -> PersonAction {
        switch request {
        case .approve: .approve
        case .deny: .deny
        case .ban: .ban
        case .unban: .unban
        case .role(let role): role == .admin ? .makeAdmin : .removeAdmin
        case .quota(let bytes): bytes == nil ? .quotaDefault : .quota
        case .signout: .signout
        case .delete: .delete
        }
    }

    /// Does `request` to `user`. With `quiet`, a refusal is only returned (a dialog shows it) instead of also being
    /// written under the person's name.
    @discardableResult func run(_ user: AdminUser, _ request: AdminRequest, quiet: Bool = false) async -> RunResult {
        let name = OrgLogic.nameOf(user)
        setNote(user.id, RowNote(text: Self.busyText(request), tone: .busy))
        do {
            var answer: AdminUser?
            switch request {
            case .approve: answer = try await api.approve(user.id)
            case .deny: try await api.deny(user.id)
            case .ban(let reason): answer = try await api.ban(user.id, reason.isEmpty ? nil : reason)
            case .unban: answer = try await api.unban(user.id)
            case .role(let role): answer = try await api.setRole(user.id, role)
            case .quota(let bytes): answer = try await api.setQuota(user.id, bytes)
            case .signout: try await api.signOut(user.id)
            case .delete: try await api.deleteUser(user.id)
            }
            auditStale = true
            if request == .deny || request == .delete {
                setNote(user.id, nil)
                apply(.removed(userId: user.id))
                notice(Self.doneText(request, name), ok: true)
            } else {
                if let answer { apply(.user(answer)) }
                setNote(user.id, RowNote(text: Self.doneText(request, name), tone: .ok))
            }
            loadOverview()
            return .ok
        } catch {
            if failed(error) {
                setNote(user.id, nil)
                return .refused("")
            }
            let code = (error as? ApiFailure)?.code ?? ""
            let message = AdminModel.refusalText(code, Self.actionOf(request), name) ?? describe(error)
            if code == "not_found" {
                setNote(user.id, nil)
                apply(.removed(userId: user.id))
                notice(message, ok: false)
                loadOverview()
            } else {
                setNote(user.id, quiet ? nil : RowNote(text: message, tone: .problem))
                // The list was out of date: bring it up to date (the note stays: it is keyed by id).
                if code == "wrong_state" || code == "last_admin" { loadUsers() }
            }
            return .refused(message)
        }
    }

    private func notice(_ text: String, ok: Bool) { if !disposed { onNotice?(Notice(text: text, ok: ok)) } }

    func saveSettings(_ patch: ServerSettingsPatch) async throws -> ServerSettings {
        let settings = try await api.updateSettings(patch)
        auditStale = true
        apply(.settings(settings))
        return settings
    }

    func auditSeen() { auditStale = false }
    var activeAdmins: Int { AdminModel.activeAdminCount(state.users ?? []) }
    /// The default limit as far as it is known.
    var defaultQuota: Double? { state.overview?.settings.defaultQuotaBytes }

    func dispose() {
        disposed = true
        onNotice = nil
        onNote = nil
        for timer in timers.values { timer.cancel() }
        timers = [:]
    }
}
