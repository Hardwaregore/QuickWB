import AppKit

/// In full screen the title bar comes down over the top of the window together with the menu bar: while the pointer is at
/// the top edge, and as long as a dialog is open. What a page or a board has up there makes room for it
/// (WindowModel.titleBarDrop).
///
/// Only an accessory of the title bar hears how far it is down: AppKit sets its `revealAmount`, 0 to 1, step by step
/// (Firefox goes by it as well). It is in no header: without it nothing moves, and the bar covers what is there.
@MainActor final class TitleBarDrop: NSTitlebarAccessoryViewController {
    nonisolated private static let amount = "revealAmount"
    private var changed: (() -> Void)?

    /// Listens to the title bar of `window`; `changed` is called with every step.
    static func watch(_ window: NSWindow, _ changed: @escaping () -> Void) -> TitleBarDrop {
        let drop = TitleBarDrop()
        // Takes no room.
        drop.isHidden = true
        window.addTitlebarAccessoryViewController(drop)
        if drop.responds(to: Selector((amount))) {
            drop.changed = changed
            drop.addObserver(drop, forKeyPath: amount, context: nil)
        }
        return drop
    }

    func stop() {
        guard changed != nil else { return }
        changed = nil
        removeObserver(self, forKeyPath: Self.amount)
    }

    override func loadView() { view = NSView(frame: .zero) }

    override nonisolated func observeValue(forKeyPath path: String?, of object: Any?, change: [NSKeyValueChangeKey: Any]?, context: UnsafeMutableRawPointer?) {
        guard path == Self.amount else { return super.observeValue(forKeyPath: path, of: object, change: change, context: context) }
        MainActor.assumeIsolated { changed?() }
    }

    /// Points of the window, from its top, that are covered now.
    func covered(_ window: NSWindow) -> CGFloat {
        guard changed != nil, let shown = value(forKey: Self.amount) as? Double, shown > 0 else { return 0 }
        let bar = window.standardWindowButton(.closeButton)?.superview?.frame.height ?? 32
        return (min(shown, 1) * (bar + Self.menuBar(over: window.frame, on: window.screen?.frame, height: NSApp.mainMenu?.menuBarHeight ?? 0))).rounded()
    }

    /// The menu bar lies over a window in full screen, too, except where the screen has a camera housing: there the window
    /// ends below it.
    static func menuBar(over window: NSRect, on screen: NSRect?, height: CGFloat) -> CGFloat {
        guard let screen else { return 0 }
        return max(0, min(height, window.maxY - (screen.maxY - height)))
    }
}
