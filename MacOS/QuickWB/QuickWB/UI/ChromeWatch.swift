import AppKit
import Observation

/// Settings of this Mac that views show but that are not observable where they are kept: the key bindings (Keymap)
/// and AppPrefs. Reading `keys` in a body (KeyText.tip does not) redraws it when a shortcut is rebound.
@MainActor @Observable final class ChromeWatch {
    static let shared = ChromeWatch()

    /// Counts the changes of the key bindings.
    private(set) var keys = 0
    private(set) var wheelMode = AppPrefs.wheelMode()
    private(set) var equationMode = AppPrefs.equationMode()
    /// Counts the openings of a menu: what menus show without observing it is looked up again then.
    private(set) var menus = 0
    /// The keys go to a text field or another view with its own Undo, Copy and Paste, not to the board.
    private(set) var textFocused = false
    /// Text that can only be read has them (the thinking summary): Copy and Select All are its own, the rest is the board's.
    private(set) var textRead = false

    /// The window in front is not one of ours with a board or a page in it (Settings).
    private(set) var otherWindow = false

    @ObservationIgnored private var focusWatch: NSKeyValueObservation?

    private init() {
        _ = Keymap.onKeymapChange { [weak self] in self?.keys += 1 }
        _ = AppPrefs.onEquationModeChange { [weak self] in self?.equationMode = AppPrefs.equationMode() }
        let center = NotificationCenter.default
        center.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { note in
            let isMenuBar = note.object as? NSMenu === NSApp.mainMenu
            MainActor.assumeIsolated { if isMenuBar { ChromeWatch.shared.menus += 1 } }
        }
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification, NSWindow.didBecomeMainNotification, NSWindow.didResignMainNotification] {
            center.addObserver(forName: name, object: nil, queue: .main) { _ in MainActor.assumeIsolated { ChromeWatch.shared.follow() } }
        }
        follow()
    }

    private func follow() {
        let window = NSApplication.shared.keyWindow
        focusWatch = window?.observe(\.firstResponder, options: [.initial]) { [weak self] window, _ in
            MainActor.assumeIsolated { self?.focused(window.firstResponder) }
        }
        if window == nil { focused(nil) }
        let other = NSApp.mainWindow.map { main in !AppModel.shared.windows.contains { $0.nsWindow === main } } ?? false
        if other != otherWindow { otherWindow = other }
    }

    func focused(_ responder: NSResponder?) {
        let read = Self.isRead(responder), text = !read && Self.isText(responder)
        if textFocused != text { textFocused = text }
        if textRead != read { textRead = read }
    }

    /// Text views (a field's editor too) and web views (the equation field).
    static func isText(_ responder: NSResponder?) -> Bool {
        responder is NSText || (responder.map { String(describing: type(of: $0)).hasPrefix("WK") } ?? false)
    }

    /// A text view that nothing can be typed into.
    static func isRead(_ responder: NSResponder?) -> Bool { (responder as? NSTextView).map { !$0.isEditable && !$0.isFieldEditor } ?? false }

    func setWheelMode(_ mode: WheelMode) {
        AppPrefs.setWheelMode(mode)
        wheelMode = mode
    }

    func setEquationMode(_ on: Bool) { AppPrefs.setEquationMode(on) }

    /// Reads everything again (tests that change where settings are kept).
    func refresh() {
        keys += 1
        wheelMode = AppPrefs.wheelMode()
        equationMode = AppPrefs.equationMode()
    }

    static func wheelLabel(_ mode: WheelMode) -> String { AppPrefs.wheelModes.first { $0.mode == mode }?.label ?? "Automatic" }
    static let wheelNote = "Automatic: a mouse wheel zooms, a trackpad scroll pans. A PDF always scrolls."
}

extension KeyText {
    /// `tip`, followed by the view that reads it: it changes when the shortcut is rebound.
    @MainActor static func liveTip(_ label: String, _ command: CommandId? = nil, keys: String? = nil) -> String {
        _ = ChromeWatch.shared.keys
        return tip(label, command, keys: keys)
    }
}
