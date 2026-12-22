import AppKit
import SwiftUI

/// The sections of the account page (`Route.account(section:)`), src/account/sections/index.ts. The shell
/// (AccountShell) lists the visible ones in its sidebar and mounts the one the route names.
///
/// To add a section: `extension AccountSection { static let billing = AccountSection(id: "billing", ...) { ctx in BillingView(ctx: ctx) } }`
/// in Account/Sections/, and list it in `all` below. Its view is built from Kit and starts with a Kit.SectionHeader; the
/// shell gives it the scrolling column, the page width and 16 pt between its top-level views.
@MainActor struct AccountSection: Identifiable {
    /// The address: `#account/<id>`. Lower case, [a-z0-9-].
    let id: String
    /// In the sidebar. One or two words.
    let label: String
    let icon: Icon
    let group: SectionGroup
    /// Not in the sidebar: opened only by its address, or by ctx.open().
    let unlisted: Bool
    /// Whether this user gets the section at all. Asked again after setUser().
    let visible: (SectionContext) -> Bool
    /// Called ONCE each time the section is opened (`mount`): it may make the section's models. They live until the
    /// section is left; ctx.onLeave { } runs then. The view itself must not make anything that has to survive a redraw,
    /// except in @State.
    let content: (SectionContext) -> AnyView

    init<Content: View>(
        id: String, label: String, icon: Icon, group: SectionGroup = .you, unlisted: Bool = false,
        visible: @escaping (SectionContext) -> Bool = { _ in true }, @ViewBuilder content: @escaping (SectionContext) -> Content
    ) {
        self.id = id
        self.label = label
        self.icon = icon
        self.group = group
        self.unlisted = unlisted
        self.visible = visible
        self.content = { ctx in AnyView(VStack(alignment: .leading, spacing: 16) { content(ctx) }) }
    }

    /// Every section, in sidebar order inside its group.
    static var all: [AccountSection] { [.profile, .ai, .security, .organizations, .connections, .admin, .danger] }
}

/// The groups of the sidebar, in the order they are shown.
enum SectionGroup: String, CaseIterable, Sendable { case you, sharing, server, danger }

/// What the page knows about the server it talks to.
struct SessionFacts: Equatable, Sendable {
    var signupAllowed: Bool
    var signup: SignupMode
    var features: ServerFeatures
}

/// The question asked before something unsaved is dropped.
struct DiscardQuestion: Equatable, Sendable {
    var title = "Discard your changes?"
    var message = "What you changed here has not been saved."
    var confirmLabel = "Discard changes"
    var cancelLabel = "Keep editing"
    var danger = true
}

/// The page's own operations (ProfileHost of accountforms.ts).
@MainActor struct ProfileHost {
    let username: String
    /// (current, new)
    var changePassword: (String, String) async throws -> Void
    var signOut: () async -> Void
    /// Ends every session of the account, this one included. nil while the server has no way to do it: then it is not offered.
    var signOutEverywhere: (() async throws -> Void)?
    /// Asks for confirmation; false when the account was kept.
    var deleteAccount: (String) async throws -> Bool
    /// Called with every failed request; true when it was dealt with (the page is leaving).
    var failed: (Error) -> Bool
}

/// Everything a section may use. One per mounted section. `user` and `path` are observed by views that read them.
@MainActor @Observable final class SectionContext {
    enum AddressChange { case push, replace }

    let api: Api
    let session: SessionFacts
    let window: WindowModel
    let host: ProfileHost
    /// What follows the section in the address: `#account/<id>/<path...>`. [] for the section itself. Changes only by setPath.
    private(set) var path: [String]
    /// False once the section was left: what a request answers then is of no interest (`gone` in the web app).
    private(set) var isMounted = true

    @ObservationIgnored private let shell: AccountShell
    @ObservationIgnored private var listeners: [(User) -> Void] = []
    @ObservationIgnored private var leaving: [() -> Void] = []
    /// Escape goes here first (an editor inside the section that it closes); nil leaves the page.
    @ObservationIgnored var onEscape: (() -> Void)?
    /// Files dropped anywhere on the page and pictures pasted into it; nil refuses them.
    var fileDrop: FileDrop?

    @MainActor struct FileDrop {
        /// Something that may be taken is held over the page.
        var targeted: (Bool) -> Void
        var take: ([NSItemProvider]) -> Void
        /// Edit > Paste while no text field has the focus.
        var paste: (NSPasteboard) -> Void
        var canPaste: (NSPasteboard) -> Bool
    }

    init(shell: AccountShell, path: [String] = []) {
        self.shell = shell
        self.path = path
        api = shell.api
        session = shell.session
        window = shell.window
        host = shell.host
    }

    /// The signed-in user as last known (changes after setUser).
    var user: User { shell.user }
    /// After a profile change: the server's answer. The sidebar and every view that reads `user` show it at once.
    func setUser(_ user: User) { shell.setUser(user) }
    /// Called after every setUser until the section is left. A view that reads `ctx.user` does not need it.
    func onUser(_ listener: @escaping (User) -> Void) { listeners.append(listener) }
    /// Runs once when the section is left (the cleanup `mount` returns in the web app).
    func onLeave(_ cleanup: @escaping () -> Void) { leaving.append(cleanup) }

    func toast(_ message: String, _ kind: ToastKind = .info) { window.toast(message, kind) }
    /// kit.confirm: true when the user confirmed. For other dialogs use `window` (prompt, form, choice, present).
    func confirm(title: String, message: String, confirmLabel: String, danger: Bool = false, cancelLabel: String = "Cancel", typed: String? = nil) async -> Bool {
        await window.confirm(title: title, message: message, confirmLabel: confirmLabel, danger: danger, cancelLabel: cancelLabel, typed: typed)
    }
    /// Give every failed request to this first: true when it was dealt with (the session ended and the page is leaving).
    func failed(_ error: Error) -> Bool { host.failed(error) }
    /// Returns once the server has the latest Solve settings: true when they were stored.
    func settled() async -> Bool { await shell.settled() }

    /// Unsaved changes. A form that needs an explicit Save says so while it differs from what is stored (`key` names
    /// the form); the page then asks before the section, or the page, is left: with `ask` when given (for what is not a
    /// form, such as a secret shown once), else "Discard your changes?".
    func dirty(_ key: String, _ unsaved: Bool, ask: DiscardQuestion? = nil) {
        // A request that comes back late must not mark the section opened meanwhile.
        if isMounted { shell.mark(key, unsaved, ask) }
    }
    /// Ask to drop unsaved changes (true at once when there are none). True = go ahead; the marks are cleared.
    func confirmDiscard() async -> Bool { await shell.confirmDiscard() }

    /// Put the section's own place into the address without mounting it again (it has already changed what it shows: a
    /// tab). Parts are [A-Za-z0-9_-]+, at most three.
    func setPath(_ path: [String], _ how: AddressChange = .push) {
        guard isMounted else { return }
        self.path = path
        shell.pathChanged(path, how)
    }
    /// Go to a section, or to another page of this one (which mounts it again with the new path).
    func open(_ sectionId: String, _ path: [String] = []) { Task { await shell.go(AccountPath(section: sectionId, rest: path)) } }

    func userChanged(_ user: User) { for listener in listeners { listener(user) } }
    func leave() {
        guard isMounted else { return }
        isMounted = false
        listeners = []
        onEscape = nil
        fileDrop = nil
        let cleanups = leaving
        leaving = []
        for cleanup in cleanups { cleanup() }
    }
}
