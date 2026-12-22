import SwiftUI

/// The menu bar and the Settings window. Board windows are made by MainWindowController (see AppDelegate).
@main struct QuickWBApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    init() {
        // The View menu has a line for full screen of its own. AppKit adds another at moments of its choice, which SwiftUI takes
        // away again with the next change of the menu: sometimes there were two, sometimes none.
        UserDefaults.standard.register(defaults: ["NSFullScreenMenuItemEverywhere": false])
    }

    var body: some Scene {
        Settings { SettingsView() }
            .commands { AppCommands() }
    }
}
