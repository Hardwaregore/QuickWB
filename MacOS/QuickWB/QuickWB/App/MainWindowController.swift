import AppKit
import SwiftUI

/// One window of the app: its frame, its title bar, closing it and restoring it. What is in it is RootView.
@MainActor final class MainWindowController: NSWindowController, NSWindowDelegate, NSWindowRestoration {
    private static let identifier = NSUserInterfaceItemIdentifier("quickwb.window")
    /// The key AppKit's own saveFrame(usingName: "QuickWB") has, but in the settings this run uses (a test has its own).
    private static let frameKey = "NSWindow Frame QuickWB"
    private nonisolated static let routeKey = "quickwb.route"

    /// NSWindowController is not kept by its window.
    private static var all: Set<MainWindowController> = []

    let model: WindowModel
    private var asking = false
    /// An empty toolbar makes the title bar as tall as the cards beside the traffic lights.
    private let toolbar = NSToolbar()
    private(set) var titleBar: TitleBarDrop?

    /// Opens a window and shows it.
    @discardableResult static func open(_ route: Route, files: [URL] = [], recalled: Bool = false) -> MainWindowController {
        let front = AppModel.shared.frontWindow?.nsWindow
        let controller = MainWindowController(route, files: files, recalled: recalled)
        if let window = controller.window {
            if let front {
                window.setFrame(front.frame, display: false)
                window.setFrameTopLeftPoint(window.cascadeTopLeft(from: NSPoint(x: front.frame.minX, y: front.frame.maxY)))
            }
            window.makeKeyAndOrderFront(nil)
        }
        return controller
    }

    init(_ route: Route, files: [URL] = [], recalled: Bool = false) {
        model = WindowModel(route: route, recalled: recalled)
        // Before there is a view: with a visit that is still fresh its screen is up before this returns.
        model.pendingFiles = files
        let window = MainWindow(
            contentRect: NSRect(origin: .zero, size: WindowMetrics.defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: true)
        super.init(window: window)
        window.identifier = Self.identifier
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.titlebarSeparatorStyle = .none
        toolbar.allowsUserCustomization = false
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        window.tabbingMode = .disallowed
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.backgroundColor = Theme.nsColor(\.bg)
        window.delegate = self
        window.restorationClass = Self.self
        window.isRestorable = AppModel.shared.remembersWindows
        let host = RootHostingView(rootView: RootView(window: model))
        host.sizingOptions = []
        window.contentView = host
        window.contentMinSize = WindowMetrics.minSize
        place(window)
        titleBar = TitleBarDrop.watch(window) { [weak self] in self?.titleBarMoved() }
        model.nsWindow = window
        Self.all.insert(self)
        AppModel.shared.didOpen(model)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not from a nib") }

    /// Where the last window was; the first time, or when no screen shows that place any more, in the middle of the screen, at
    /// most as large as it.
    private func place(_ window: NSWindow) {
        if let saved = LocalStorage.defaults.string(forKey: Self.frameKey) {
            window.setFrame(from: saved)
            if NSScreen.screens.contains(where: { Self.isReachable(window.frame, on: $0.visibleFrame) }) { return }
        }
        var size = WindowMetrics.defaultSize
        if let room = (window.screen ?? NSScreen.main)?.visibleFrame.size {
            size.width = min(size.width, room.width - 24)
            size.height = min(size.height, room.height - 24)
        }
        window.setContentSize(size)
        window.center()
    }

    // MARK: window events

    func windowDidBecomeKey(_ notification: Notification) { AppModel.shared.didBecomeFront(model) }
    func windowDidBecomeMain(_ notification: Notification) { AppModel.shared.didBecomeFront(model) }
    func windowDidMove(_ notification: Notification) { saveFrame() }
    func windowDidEndLiveResize(_ notification: Notification) { saveFrame() }

    // Before the pictures of the change are taken, so that nothing jumps at its end.
    func windowWillEnterFullScreen(_ notification: Notification) { fullScreen(true) }
    func windowWillExitFullScreen(_ notification: Notification) { fullScreen(false) }
    func windowDidFailToEnterFullScreen(_ window: NSWindow) { fullScreen(false) }
    func windowDidFailToExitFullScreen(_ window: NSWindow) { fullScreen(true) }

    private func fullScreen(_ on: Bool) {
        model.isFullScreen = on
        // The bar that comes down with the menu bar is then only as tall as the traffic lights.
        window?.toolbar = on ? nil : toolbar
        titleBarMoved()
    }

    private func titleBarMoved() {
        guard let window else { return }
        let covered = model.isFullScreen ? titleBar?.covered(window) ?? 0 : 0
        if model.titleBarDrop != covered { model.titleBarDrop = covered }
    }

    private func saveFrame() {
        guard let window, window.isVisible, !window.styleMask.contains(.fullScreen) else { return }
        LocalStorage.defaults.set(window.frameDescriptor, forKey: Self.frameKey)
    }

    /// Enough of the title bar can be seen to take hold of it.
    static func isReachable(_ frame: NSRect, on screen: NSRect) -> Bool {
        let bar = NSRect(x: frame.minX, y: frame.maxY - WindowMetrics.titleBar, width: frame.width, height: WindowMetrics.titleBar).intersection(screen)
        return bar.width >= 120 && bar.height >= WindowMetrics.titleBar / 2
    }

    /// Asks the screen first (WindowModel.leaveHandler): it saves, or asks what to do with changes it cannot save.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard model.leaveHandler != nil else { return true }
        if !asking {
            asking = true
            Task {
                let ok = await model.mayLeave(.home)
                asking = false
                if ok { window?.close() }
            }
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        AppModel.shared.didClose(model)
        titleBar?.stop()
        model.dispose()
        Self.all.remove(self)
        // AppKit remembers the last key window for as long as it likes: not with a board in it.
        DispatchQueue.main.async { [window] in window?.contentView = nil }
    }

    // MARK: restoring

    /// A share link is a key to a board: it is not written to disk. That window comes back on the home page.
    func window(_ window: NSWindow, willEncodeRestorableState state: NSCoder) {
        state.encode(Route.hashFor(model.route.isShare ? .home : model.route) as NSString, forKey: Self.routeKey)
    }

    nonisolated static func restoreWindow(
        withIdentifier identifier: NSUserInterfaceItemIdentifier, state: NSCoder, completionHandler: @escaping (NSWindow?, Error?) -> Void
    ) {
        let hash = state.decodeObject(of: NSString.self, forKey: routeKey) as String? ?? ""
        MainActor.assumeIsolated {
            completionHandler(MainWindowController(Route.parseHash(hash) ?? .home).window, nil)
        }
    }
}

private final class MainWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    /// NSHostingView sets it to nothing with every change of its content.
    override var contentMinSize: NSSize {
        get { super.contentMinSize }
        set { super.contentMinSize = NSSize(width: max(newValue.width, WindowMetrics.minSize.width), height: max(newValue.height, WindowMetrics.minSize.height)) }
    }
}

/// Content under the title bar gets its clicks: only a WindowDragArea moves the window.
final class RootHostingView: NSHostingView<RootView> {
    /// It has the keys because something in it was clicked, not because SwiftUI gave them to a control.
    private(set) var clicked = false

    override var mouseDownCanMoveWindow: Bool { false }
    override var acceptsFirstResponder: Bool { true }

    override func becomeFirstResponder() -> Bool {
        clicked = false
        return super.becomeFirstResponder()
    }

    override func mouseDown(with event: NSEvent) {
        clicked = true
        super.mouseDown(with: event)
    }
}
