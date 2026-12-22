import AppKit

/// Launching, quitting and what comes in from outside. The windows are AppKit's (MainWindowController), so that
/// closing and quitting can wait for a board to be saved.
@MainActor final class AppDelegate: NSObject, NSApplicationDelegate {
    private var launched = false
    private var arrived: [URL] = []

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        launched = true
        MenuKeys.watch()
        // Unit tests run inside the app: no window, and nothing is asked of the server.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { return }
        MathEngine.preload()
        let app = AppModel.shared
        if !arrived.isEmpty {
            app.open(arrived)
            arrived = []
        }
        // Nothing restored and nothing handed over: open where the last window was.
        if app.windows.isEmpty { app.openStartWindow() }
    }

    /// .qwb files (Finder, the Dock) and quickwb:// links.
    func application(_ application: NSApplication, open urls: [URL]) {
        if launched { AppModel.shared.open(urls) } else { arrived += urls }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if AppModel.shared.windows.isEmpty {
            AppModel.shared.openStartWindow()
            return false
        }
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Every window's screen saves and may say no. AppKit waits meanwhile in a run loop mode of its own: work that
    /// a leaveHandler waits for must not hang on a Timer in the default mode (Task.sleep and URLSession are fine).
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let app = AppModel.shared
        if app.windows.allSatisfy({ $0.leaveHandler == nil }) { return .terminateNow }
        if !app.quitting {
            app.quitting = true
            SheetPresenter.raises = true
            Task {
                // (Also what it may be asking already: it asks again.)
                let stays = await AppModel.whoStays(app.windows) { window in
                    app.askedToQuit = window
                    window.closeModals()
                    return await window.mayLeave(.home)
                }
                app.quitting = false
                SheetPresenter.raises = false
                if stays != nil { ServerChoice.stayOpen() }
                sender.reply(toApplicationShouldTerminate: stays == nil)
            }
        }
        return .terminateLater
    }
}
