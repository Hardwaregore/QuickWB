import AppKit

/// The keys of the menu bar. SwiftUI brings its lines up to date only when a menu opens, and AppKit lets a line that is
/// (still) off use up its key: without this ⌘D would do nothing until the Edit menu has been opened with something
/// selected, and keep its meaning for the board while a name is typed.
@MainActor enum MenuKeys {
    private static var monitor: Any?
    private static var last: TimeInterval = 0

    static func watch() {
        if monitor != nil { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let used = MainActor.assumeIsolated {
                refresh(for: event)
                return fullScreen(event)
            }
            return used ? nil : event
        }
    }

    /// Globe and F, the other keys for full screen: AppKit gives them to the menu line that this app has none of
    /// (QuickWBApp), and a line has only one key.
    static func isFullScreen(_ event: NSEvent) -> Bool {
        event.type == .keyDown && event.modifierFlags.intersection([.command, .control, .option, .shift, .function]) == .function
            && event.charactersIgnoringModifiers?.lowercased() == "f"
    }

    private static func fullScreen(_ event: NSEvent) -> Bool {
        guard isFullScreen(event), let window = AppModel.shared.windows.first(where: { $0.nsWindow === NSApp.mainWindow })?.nsWindow else { return false }
        if !event.isARepeat { window.toggleFullScreen(nil) }
        return true
    }

    /// Call before anything asks the menu bar about `event` (monitors run in no certain order); once per event.
    static func refresh(for event: NSEvent) {
        guard event.modifierFlags.contains(.command), event.timestamp != last else { return }
        last = event.timestamp
        for menu in NSApp.mainMenu?.items.compactMap(\.submenu) ?? [] {
            menu.delegate?.menuNeedsUpdate?(menu)
            menu.update()
        }
    }
}
