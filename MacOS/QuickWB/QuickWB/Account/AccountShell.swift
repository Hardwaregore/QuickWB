import SwiftUI

/// The frame of the account page (src/account/page/shell.ts): who is signed in, the sections, the one that is open, and
/// what is unsaved in it. AccountScreen draws it.
///
/// Moving between sections never leaves the page: the old section is cleaned up, the new one mounted and the window's
/// route renamed. Every move is kept, so ⌘[ and ⌘] walk through them; Back leaves the page for where it was opened from,
/// however many sections were visited. Before a section or the page is left with unsaved changes (ctx.dirty), the user
/// is asked.
@MainActor @Observable final class AccountShell {
    let api: Api
    let session: SessionFacts
    let window: WindowModel
    let host: ProfileHost
    let sections: [AccountSection]
    private(set) var user: User

    /// The open section. A new `id` for every mount: its view starts afresh.
    struct Mounted: Identifiable {
        let id = UUID()
        let section: AccountSection
        fileprivate(set) var path: AccountPath
        let ctx: SectionContext
        let view: AnyView
    }
    private(set) var current: Mounted?

    /// What is unsaved, by key, with the question to ask before it is dropped (nil: the usual one), oldest first.
    private(set) var unsaved: [(key: String, ask: DiscardQuestion?)] = []
    /// Places visited before and after the open one.
    private(set) var past: [AccountPath] = []
    private(set) var future: [AccountPath] = []

    @ObservationIgnored private let settle: () async -> Bool
    @ObservationIgnored private let view: UUID
    /// Everyone who waits for the open question about unsaved changes.
    @ObservationIgnored private var waiting: [CheckedContinuation<Bool, Never>] = []
    @ObservationIgnored private var handling = false
    /// For questions outside a mounted section (which sections are visible).
    @ObservationIgnored private lazy var probe = SectionContext(shell: self)

    /// `settled`: see SectionContext.settled().
    init(
        window: WindowModel, api: Api, user: User, session: SessionFacts, host: ProfileHost, sections: [AccountSection]? = nil,
        settled: @escaping () async -> Bool = { true }
    ) {
        self.window = window
        self.api = api
        self.user = user
        self.session = session
        self.host = host
        self.sections = sections ?? AccountSection.all
        settle = settled
        view = window.viewID
        Self.open.setObject(self, forKey: window)
    }

    private static let open = NSMapTable<WindowModel, AccountShell>.weakToWeakObjects()
    /// The account page a window shows, for quitting (AppModel.whoStays).
    static func on(_ window: WindowModel) -> AccountShell? { open.object(forKey: window).flatMap { $0.view == window.viewID ? $0 : nil } }

    /// Opens the section the window's route names. Once, before the page is shown.
    func start() {
        guard current == nil, let first = resolve(AccountPath(window.route) ?? .root) else { return }
        writeAddress(first.path)
        show(first)
    }

    // MARK: sections

    private var visible: [AccountSection] { sections.filter { $0.visible(probe) } }
    /// In the sidebar; the first of them is the page's plain address.
    var listed: [AccountSection] { visible.filter { !$0.unlisted } }
    var groups: [[AccountSection]] { AccountPaths.groupSections(listed, \.group) }
    private var firstId: String? { listed.first?.id }

    private struct Target {
        let section: AccountSection
        let path: AccountPath
    }

    private func resolve(_ path: AccountPath) -> Target? {
        let found = AccountPaths.resolveSection(visible, path.section, \.id, \.unlisted)
        return found.section.map { Target(section: $0, path: AccountPath(section: $0.id, rest: found.known ? path.rest : [])) }
    }

    private func isCurrent(_ target: Target) -> Bool { current?.path == target.path }

    private func unmount() {
        let ctx = current?.ctx
        current = nil
        unsaved = []
        ctx?.leave()
    }

    private func show(_ target: Target) {
        unmount()
        let ctx = SectionContext(shell: self, path: target.path.rest)
        current = Mounted(section: target.section, path: target.path, ctx: ctx, view: target.section.content(ctx))
        window.title = "\(target.section.label) · Account"
    }

    /// The page is gone: the open section is cleaned up.
    func dispose() { unmount() }

    // MARK: moving

    private func writeAddress(_ path: AccountPath) {
        let route = path.route(first: firstId)
        if window.route != route { window.showRoute(route) }
    }

    private func remember(_ path: AccountPath?) {
        guard let path else { return }
        past = (past + [path]).suffix(100)
        future = []
    }

    /// The user chose another place on the page.
    func go(_ path: AccountPath) async {
        guard let target = resolve(path), !isCurrent(target), await confirmDiscard() else { return }
        remember(current?.path)
        writeAddress(target.path)
        show(target)
    }

    /// The section shows another place of its own already (SectionContext.setPath).
    func pathChanged(_ rest: [String], _ how: SectionContext.AddressChange) {
        guard let here = current else { return }
        let path = AccountPath(section: here.section.id, rest: rest)
        if how == .push, path != here.path { remember(here.path) }
        current?.path = path
        writeAddress(path)
    }

    /// The window's route changed under the page: a link, or this page itself.
    func routeChanged() {
        guard !handling, let path = AccountPath(window.route), let asked = resolve(path) else { return }
        // The open section under another spelling (#account/profile for #account): only the address is put right.
        if isCurrent(asked) { return writeAddress(asked.path) }
        handling = true
        Task {
            let ok = await confirmDiscard()
            handling = false
            // While the question was open the route may have moved again: its answer goes by where the window is now.
            guard let path = AccountPath(window.route) else { return }
            if ok, let target = resolve(path) {
                writeAddress(target.path)
                guard !isCurrent(target) else { return }
                remember(current?.path)
                show(target)
            } else if let current {
                // Stay: the address goes back to the section that is still open.
                writeAddress(current.path)
            }
        }
    }

    /// ⌘[ and ⌘]: the section visited before, and forward again.
    func step(forward: Bool) async {
        guard let next = forward ? future.last : past.last, let target = resolve(next), let here = current?.path, await confirmDiscard() else { return }
        if forward {
            future.removeLast()
            past.append(here)
        } else {
            past.removeLast()
            future.append(here)
        }
        writeAddress(target.path)
        show(target)
    }

    /// Leaves the page for where it was opened from. WindowModel asks `mayLeave` through the leave handler.
    func back() async { await window.back() }

    func signOut() async {
        if await confirmDiscard() { await host.signOut() }
    }

    /// Escape leaves the page, but first closes what is open in the section; never out of a field.
    func escape() {
        if window.nsWindow?.firstResponder is NSText { return }
        if let close = current?.ctx.onEscape { return close() }
        Task { await back() }
    }

    // MARK: the user

    func setUser(_ next: User) {
        user = next
        current?.ctx.userChanged(next)
    }

    func settled() async -> Bool { await settle() }

    // MARK: unsaved changes

    func mark(_ key: String, _ on: Bool, _ ask: DiscardQuestion?) {
        let at = unsaved.firstIndex { $0.key == key }
        switch (on, at) {
        case (true, let at?): if unsaved[at].ask != ask { unsaved[at].ask = ask }
        case (true, nil): unsaved.append((key, ask))
        case (false, let at?): unsaved.remove(at: at)
        case (false, nil): break
        }
    }

    /// Ask to drop unsaved changes (true at once when there are none). True = go ahead; the marks are cleared.
    func confirmDiscard() async -> Bool {
        if unsaved.isEmpty { return true }
        return await withCheckedContinuation { asked in
            waiting.append(asked)
            // The question is open already.
            if waiting.count > 1 { return }
            let ask = unsaved.lazy.compactMap(\.ask).first ?? DiscardQuestion()
            var ok = false
            window.present("confirm", onClosed: { [self] in
                // Over with its dialog, not once those who asked go on: quitting closes it and asks anew in the same turn.
                let all = waiting
                waiting = []
                if ok { unsaved = [] }
                for asked in all { asked.resume(returning: ok) }
            }) { dialog in
                Kit.ConfirmDialog(title: ask.title, message: ask.message, confirmLabel: ask.confirmLabel, cancelLabel: ask.cancelLabel, danger: ask.danger) {
                    ok = $0
                    dialog.close()
                }
            }
        }
    }
}
