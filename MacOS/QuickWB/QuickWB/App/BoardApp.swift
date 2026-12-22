import AppKit

/// What the shell, the menus and other modules ask of the tools (`ToolsApi` of src/app.ts). Board/ToolController
/// conforms.
@MainActor protocol ToolsApi: AnyObject {
    /// Abort the gesture in progress (drag, draw, marquee). True if there was one.
    func cancelGesture() -> Bool
    /// A pointer gesture (draw, drag, pinch, pan) is in progress.
    func isBusy() -> Bool
    /// Last known pointer position over the board in world units, or nil.
    func pointerWorld() -> Point?
}

/// The object handed to every tool and view of a board: the web app's `App` (src/app.ts). The board screen
/// assembles it: make it, set `tools` and `canvasView`, fill in the hooks of `actions`, then assign it to
/// `window.board`.
@MainActor final class BoardApp {
    let store: Store
    let images: ImageCache
    let state: StoreState
    /// (The window lets go of its board when the view changes or it closes.)
    let window: WindowModel
    /// Where the floating cards are (`.reportsChrome`).
    let chrome = ChromeLayout()
    /// A guest through a share link: there is no home page for them, only this board.
    let linkGuest: Bool

    /// The canvas. Board/ adds `var canvas: BoardCanvas!` in an extension, for those who need its own type.
    var canvasView: NSView?
    /// Set right after `init`; nil only while the board is being put together (and in tests without tools).
    var tools: (any ToolsApi)?
    private(set) var actions: Actions!
    /// Account entries of the main menu (set by Share/SignedInBoard and Home/GuestAuth when there is a server).
    var accountMenu: (() -> [MenuEntry])?

    private var unsubscribe: (@MainActor () -> Void)?

    init(window: WindowModel, store given: Store? = nil, linkGuest: Bool = false) {
        let store = given ?? Store()
        self.window = window
        self.store = store
        self.linkGuest = linkGuest
        images = ImageCache(store.assets)
        state = StoreState(store)
        actions = Actions(self)
        // View only (a viewer of a shared board): the store refuses every change; say why, once in a while.
        var lastNote = -Double.infinity
        store.onRefused = { [weak self] in
            let now = ProcessInfo.processInfo.systemUptime
            guard now - lastNote >= 4 else { return }
            lastNote = now
            self?.toast(LiveStatus.viewOnlyMessage)
        }
        window.theme = store.theme
        unsubscribe = store.subscribe { [weak self] changed in
            guard let self else { return }
            if changed.contains(.theme) { self.window.theme = self.store.theme }
            if changed.contains(.assets) { self.images.prune() }
        }
    }

    /// The board was left: nothing follows the store any more.
    func dispose() {
        unsubscribe?()
        unsubscribe = nil
        state.stop()
        store.onRefused = nil
    }

    func toast(_ message: String, _ kind: ToastKind = .info) { window.toast(message, kind) }

    func confirm(title: String, message: String, confirmLabel: String, danger: Bool = false) async -> Bool {
        await window.confirm(title: title, message: message, confirmLabel: confirmLabel, danger: danger)
    }
}
