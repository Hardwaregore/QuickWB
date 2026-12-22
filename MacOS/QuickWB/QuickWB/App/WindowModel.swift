import AppKit
import Observation
import SwiftUI

struct Toast: Identifiable, Equatable {
    let id: Int
    let message: String
    let kind: ToastKind
}

/// One open dialog. `close()` may be called any number of times.
@MainActor final class ModalHandle: Identifiable {
    /// The id it was presented with ("share", "confirm").
    let name: String
    /// False: only the handle closes it (work the user has to wait for).
    let dismissible: Bool
    private(set) var isOpen = true
    private let onCancel: (() -> Void)?
    private let onClosed: () -> Void
    private let build: (ModalHandle) -> AnyView
    private weak var window: WindowModel?

    fileprivate init(name: String, dismissible: Bool, onCancel: (() -> Void)?, onClosed: @escaping () -> Void, window: WindowModel, build: @escaping (ModalHandle) -> AnyView) {
        self.name = name
        self.dismissible = dismissible
        self.onCancel = onCancel
        self.onClosed = onClosed
        self.window = window
        self.build = build
    }

    /// The dialog's content.
    var view: AnyView { build(self) }

    /// Escape was pressed.
    func cancel() {
        guard dismissible, isOpen else { return }
        if let onCancel { onCancel() } else { close() }
    }

    func close() {
        guard isOpen else { return }
        isOpen = false
        window?.modalClosed(self)
        onClosed()
    }
}

/// One answer of `WindowModel.choice`.
struct Choice<T> {
    enum Kind { case normal, primary, danger }
    let value: T
    let label: String
    let kind: Kind
    init(_ value: T, _ label: String, _ kind: Kind = .normal) { self.value = value; self.label = label; self.kind = kind }
}

/// What one window shows. The web app reloads the page to change views, so that no state of one board survives
/// into another; here a new `viewID` does the same: RootView throws the old screen away and builds a new one.
@MainActor @Observable final class WindowModel {
    private(set) var route: Route
    private(set) var viewID = UUID()
    /// What the server said when this view opened. Set before the screen is built.
    private(set) var visit: Visit?
    /// The window's title, for the Window menu and Mission Control (it is not drawn): the board's name.
    var title: String = Constants.appName { didSet { nsWindow?.title = title } }
    /// The look of the window. A board sets it from store.theme; home and account keep the last one.
    var theme: ThemeName { didSet { if theme != oldValue { applyTheme(); remember() } } }

    /// Set by the screen: finish what is going on, save, and ask before anything is lost. False: stay. Closing the
    /// window and quitting ask it too, with `.home`.
    @ObservationIgnored var leaveHandler: ((Route) async -> Bool)?
    /// Set by a screen that owns more than views (a board): lets go of all of it. Called once, at the moment the view
    /// changes or the window closes; SwiftUI may tell later, or not at all once the window is gone.
    @ObservationIgnored var onEnd: (() -> Void)?
    /// Set by a screen that takes .qwb files opened from Finder.
    @ObservationIgnored var openFiles: (([URL]) -> Void)? { didSet { if let openFiles, !pendingFiles.isEmpty { openFiles(takePendingFiles()) } } }
    /// Files waiting for a screen that sets `openFiles`.
    @ObservationIgnored var pendingFiles: [URL] = []
    /// The board on screen: the menu bar calls its actions. Set by the board screen, cleared when the view changes.
    var board: BoardApp?

    /// In full screen there are no traffic lights to keep clear of.
    var isFullScreen = false
    /// In full screen: how much of the window's top the title bar covers now, on its way down with the menu bar.
    var titleBarDrop: CGFloat = 0
    /// Where the first card at the top left of a board may start.
    var leadingInset: CGFloat { isFullScreen ? Theme.gap : WindowMetrics.trafficLights }

    private(set) var toasts: [Toast] = []
    private(set) var modals: [ModalHandle] = []

    @ObservationIgnored weak var nsWindow: NSWindow? { didSet { nsWindow?.title = title; applyTheme() } }
    @ObservationIgnored private lazy var sheets = SheetPresenter(self)
    /// Views to go back to (memory only: it may hold a share link).
    @ObservationIgnored private(set) var history: [Route] = []
    @ObservationIgnored private var leaving = false
    @ObservationIgnored private var fresh = false
    @ObservationIgnored private var handoff: Handoff?
    @ObservationIgnored private var toastSeq = 0
    /// The route was not asked for: it is where the last window was. A board of this Mac that is not there any more
    /// then gives way to another one.
    @ObservationIgnored private(set) var isRecalled: Bool

    init(route: Route, recalled: Bool = false) {
        self.route = route
        isRecalled = recalled
        theme = Route.recall().theme ?? Theme.ofSystem
    }

    // MARK: moving between views

    /// Asks `leaveHandler`, then shows `next` (a view that is already on screen stays as it is). Between two
    /// sections of the account page only `route` changes: AccountScreen watches it.
    func go(_ next: Route) async {
        guard !leaving, Route.hashFor(next) != Route.hashFor(route) else { return }
        if next.isAccount, route.isAccount { return showRoute(next) }
        leaving = true
        defer { leaving = false }
        guard await mayLeave(next) else { return }
        history.append(route)
        if history.count > 50 { history.removeFirst() }
        rebuild(next)
    }

    /// The view this one was opened from; the home page for a window that began here.
    func back() async {
        guard !leaving else { return }
        leaving = true
        defer { leaving = false }
        let next = history.last ?? .home
        guard await mayLeave(next) else { return }
        if !history.isEmpty { history.removeLast() }
        rebuild(next)
    }

    /// "location.reload()": builds the view (or `route`) anew without asking, and asks the server again.
    func reload(_ route: Route? = nil) {
        fresh = true
        rebuild(route ?? self.route)
    }

    /// Names what is on screen without building it anew: a share link that became `#board/<id>`, a section of the
    /// account page (showRoute(_, 'replace') of route.ts).
    func showRoute(_ route: Route) {
        isRecalled = false
        self.route = route
        remember()
        nsWindow?.invalidateRestorableState()
    }

    /// Whether the view agrees to be left for `next`.
    func mayLeave(_ next: Route) async -> Bool { await leaveHandler?(next) ?? true }

    private func rebuild(_ next: Route) {
        closeModals()
        leaveHandler = nil
        openFiles = nil
        end()
        visit = nil
        title = Constants.appName
        isRecalled = false
        route = next
        viewID = UUID()
        nsWindow?.invalidateRestorableState()
    }

    /// The view is over: what belongs to it goes now, not when SwiftUI takes its views away.
    private func end() {
        let last = onEnd
        onEnd = nil
        last?()
        board = nil
    }

    /// RootView, before it builds the screen: who is signed in, and the route that this leads to.
    func prepare() async {
        let id = viewID
        let model = AppModel.shared
        let found = fresh ? await model.detect() : await model.currentVisit()
        guard id == viewID else { return }
        fresh = false
        // Not signed in: there is no account to show.
        if route.isAccount, found.startup.user == nil { route = .home }
        if !route.isBoard, !route.isShare { theme = Route.recall().theme ?? theme }
        visit = found
        // A board is remembered once it is open (its screen calls showRoute): this one may not exist.
        if !route.isBoard { remember() }
    }

    /// Where the app opens the next time.
    func remember() { Route.rememberView(route, theme) }

    /// The window is closing: nothing of the view is used any more.
    func dispose() {
        closeModals()
        leaveHandler = nil
        openFiles = nil
        end()
        visit = nil
        viewID = UUID()
    }

    func takePendingFiles() -> [URL] {
        defer { pendingFiles = [] }
        return pendingFiles
    }

    /// A note for the view that replaces this one (src/account/handoff.ts).
    func leaveHandoff(_ note: Handoff) { handoff = note }

    /// The note for this account, removed.
    func takeHandoff(_ username: String) -> Handoff? {
        defer { handoff = nil }
        guard var note = handoff, note.username == username else { return nil }
        if let camera = note.view?.camera {
            if camera.x.isFinite, camera.y.isFinite, camera.z.isFinite { note.view?.camera.z = CameraMath.clampZoom(camera.z) } else { note.view = nil }
        }
        note.notice = note.notice.map { String($0.prefix(200)) }
        return note
    }

    private func applyTheme() {
        nsWindow?.appearance = Theme.appearance(theme)
        sheets.applyTheme()
    }

    // MARK: toasts

    static let maxToasts = 3

    /// A short message at the bottom for 3.5 s (errors 6 s), at most three at a time. Read out by VoiceOver.
    func toast(_ message: String, _ kind: ToastKind = .info) {
        toastSeq += 1
        let toast = Toast(id: toastSeq, message: message, kind: kind)
        toasts = (toasts + [toast]).suffix(Self.maxToasts)
        var said = AttributedString(message)
        said.accessibilitySpeechAnnouncementPriority = kind == .error ? .high : .default
        AccessibilityNotification.Announcement(said).post()
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(kind == .error ? 6 : 3.5))
            self?.dismissToast(toast.id)
        }
    }

    func dismissToast(_ id: Int) { toasts.removeAll { $0.id == id } }

    // MARK: dialogs

    /// A dialog (any kind) is open.
    var hasModal: Bool { !modals.isEmpty }

    /// Shows a dialog as a sheet, over one that is already open if need be. Escape closes it (or calls `onCancel`);
    /// `dismissible: false` leaves closing to the handle. `onClosed` always runs, once.
    @discardableResult func present<Content: View>(
        _ id: String, dismissible: Bool = true, onCancel: (() -> Void)? = nil, onClosed: @escaping () -> Void = {},
        @ViewBuilder _ content: @escaping (ModalHandle) -> Content
    ) -> ModalHandle {
        // On the web a dialog takes the focus, and with it what is being typed into the graph panel.
        board?.graphEditor?.focus.commit()
        let handle = ModalHandle(name: id, dismissible: dismissible, onCancel: onCancel, onClosed: onClosed, window: self) { AnyView(content($0)) }
        modals.append(handle)
        sheets.sync()
        return handle
    }

    fileprivate func modalClosed(_ handle: ModalHandle) {
        guard let at = modals.firstIndex(where: { $0 === handle }) else { return }
        // Dialogs opened from this one go with it.
        let above = modals[(at + 1)...]
        modals.removeSubrange(at...)
        for other in above.reversed() { other.close() }
        sheets.sync()
    }

    func closeModals() { for handle in modals.reversed() { handle.close() } }

    /// A dialog that ends with an answer: `finish` closes it and returns the value; Escape, closing the window and
    /// leaving the view give `dismiss`.
    func ask<T, Content: View>(_ id: String, dismiss: T, @ViewBuilder _ content: @escaping (_ finish: @escaping (T) -> Void) -> Content) async -> T {
        await withCheckedContinuation { continuation in
            var answer = dismiss
            present(id, onClosed: { continuation.resume(returning: answer) }) { handle in
                content { answer = $0; handle.close() }
            }
        }
    }

    /// Asks before something is done. Return confirms. With `typed`, exactly that (a name) has to be typed first:
    /// for things that cannot be undone.
    func confirm(
        title: String, message: String, confirmLabel: String, danger: Bool = false, cancelLabel: String = "Cancel", typed: String? = nil
    ) async -> Bool {
        await ask("confirm", dismiss: false) { finish in
            Kit.ConfirmDialog(title: title, message: message, confirmLabel: confirmLabel, cancelLabel: cancelLabel, danger: danger, typed: typed ?? "", finish: finish)
        }
    }

    /// A question with named answers (src/account/dialogs.ts choiceDialog). Escape gives nil.
    func choice<T>(title: String, message: String, choices: [Choice<T>]) async -> T? {
        await ask("choice", dismiss: nil) { finish in
            Kit.ChoiceDialog(title: title, message: message, choices: choices, finish: { finish($0) })
        }
    }

    /// Asks for a value or two before something is done, does it, and stays open with the answer when that is a
    /// refusal: `submit` returns "" to close, or a sentence to show above the buttons. True once it succeeded.
    /// `content` is what is asked (Kit.Field ...); its values live in the caller's @Observable or bindings.
    func form<Content: View>(
        title: String, message: String? = nil, confirmLabel: String, busyLabel: String? = nil, cancelLabel: String = "Cancel", danger: Bool = false,
        @ViewBuilder content: @escaping () -> Content, submit: @escaping () async throws -> String
    ) async -> Bool {
        await ask("form", dismiss: false) { finish in
            Kit.FormDialog(
                title: title, message: message, confirmLabel: confirmLabel, busyLabel: busyLabel, cancelLabel: cancelLabel, danger: danger,
                content: content(), submit: submit, finish: finish)
        }
    }

    /// `form` for one line of text (a name, a reason). The trimmed text once `submit` accepted it, else nil.
    func prompt(
        title: String, message: String? = nil, label: String, value: String = "", placeholder: String = "", hint: String? = nil, optional: Bool = false,
        maxLength: Int? = nil, confirmLabel: String, busyLabel: String? = nil, danger: Bool = false, submit: @escaping (String) async throws -> String = { _ in "" }
    ) async -> String? {
        let typed = Kit.TextValue(value)
        let ok = await form(title: title, message: message, confirmLabel: confirmLabel, busyLabel: busyLabel, danger: danger) {
            Kit.PromptField(typed: typed, label: label, placeholder: placeholder, hint: hint, optional: optional, maxLength: maxLength)
        } submit: {
            try await submit(typed.text.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return ok ? typed.text.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    }

    /// A dialog that cannot be dismissed, for work the user has to wait for. Close it with the handle.
    func busy(_ title: String) -> ModalHandle { present("busy", dismissible: false) { _ in Kit.BusyDialog(title: title) } }
}

extension Route {
    var isShare: Bool { if case .share = self { return true } else { return false } }
}
