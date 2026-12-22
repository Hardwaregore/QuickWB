import AppKit
import XCTest
@testable import QuickWB

/// Full screen without going there (it would take the user's screen): the calls AppKit makes, in its order, and the real
/// menu of the running app.
@MainActor final class ShellFullScreenTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    /// What AppKit adds to a menu only while it opens ("FullScreen Dynamic Addition").
    private func addSystemLines(_ menu: NSMenu) {
        let populate = NSSelectorFromString("_populateFromSidebandUpdatersOfSign:")
        guard menu.responds(to: populate) else { return XCTFail("this macOS does it another way: look at the View menu by hand") }
        typealias Call = @convention(c) (NSMenu, Selector, Int) -> Void
        let call = unsafeBitCast(menu.method(for: populate), to: Call.self)
        for sign in [-1, 1] { call(menu, populate, sign) }
    }

    /// The lines of the whole menu bar that are about full screen, brought up to date as when it opens.
    private func lines() throws -> [NSMenuItem] {
        let bar = try XCTUnwrap(NSApp.mainMenu)
        return bar.items.compactMap(\.submenu).flatMap { menu in
            menu.delegate?.menuNeedsUpdate?(menu)
            menu.update()
            addSystemLines(menu)
            // (Not "Full Screen Tile" of the Window menu.)
            return menu.items.filter { $0.title.hasSuffix(" Full Screen") || $0.action == #selector(NSWindow.toggleFullScreen(_:)) }
        }
    }

    /// One line, always: from the start, after AppKit has looked whether it should add one, and after full screen.
    func testOneLineInTheMenu() async throws {
        try XCTSkipUnless(NSApplication.shared.isRunning, "needs the app's menu bar")
        func check(_ when: String, _ title: String = "Enter Full Screen", line: UInt = #line) throws {
            let found = try lines()
            XCTAssertEqual(found.map(\.title), [title], when, line: line)
            XCTAssertEqual(found.first?.keyEquivalent, "f", when, line: line)
            XCTAssertEqual(found.first?.keyEquivalentModifierMask, [.command, .control], when, line: line)
        }
        /// What AppKit does by itself, at the latest when the first window that can be full screen is shown.
        func appKitLooks() {
            let look = NSSelectorFromString("_addFullScreenMenuItemIfNeeded")
            XCTAssertTrue(NSApp.responds(to: look), "this macOS does it another way: look at the View menu by hand")
            if NSApp.responds(to: look) { NSApp.perform(look) }
        }
        try check("at the start")
        appKitLooks()
        try check("AppKit looked")
        let controller = MainWindowController(.home), window = try XCTUnwrap(controller.window)
        defer { window.close() }
        AppModel.shared.didBecomeFront(controller.model)
        controller.windowWillEnterFullScreen(Notification(name: NSWindow.willEnterFullScreenNotification, object: window))
        appKitLooks()
        try await Task.sleep(for: .milliseconds(50))
        try check("in full screen", "Exit Full Screen")
        controller.windowWillExitFullScreen(Notification(name: NSWindow.willExitFullScreenNotification, object: window))
        appKitLooks()
        try await Task.sleep(for: .milliseconds(50))
        try check("back")
        NotificationCenter.default.post(name: NSMenu.didBeginTrackingNotification, object: NSApp.mainMenu)
        try check("the menu bar opened")
    }

    /// Globe and F, which AppKit's own line would have had. Not a plain F, nor F with another key.
    func testTheOtherKeys() throws {
        func key(_ c: String, _ flags: NSEvent.ModifierFlags, _ type: NSEvent.EventType = .keyDown) throws -> NSEvent {
            try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil, characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: 3))
        }
        XCTAssertTrue(MenuKeys.isFullScreen(try key("f", .function)))
        XCTAssertTrue(MenuKeys.isFullScreen(try key("F", [.function, .capsLock])))
        XCTAssertFalse(MenuKeys.isFullScreen(try key("f", [])))
        XCTAssertFalse(MenuKeys.isFullScreen(try key("f", [.function, .command])))
        XCTAssertFalse(MenuKeys.isFullScreen(try key("\u{f702}", .function)), "an arrow key")
        XCTAssertFalse(MenuKeys.isFullScreen(try key("f", .function, .keyUp)))
    }

    /// What the title bar covers on its way down and up, as tall as the traffic lights need; nothing outside full screen.
    func testTheTitleBarComesDown() throws {
        let controller = MainWindowController(.home), window = try XCTUnwrap(controller.window), model = controller.model
        defer { window.close() }
        let bar = try XCTUnwrap(controller.titleBar)
        XCTAssertTrue(bar.responds(to: NSSelectorFromString("setRevealAmount:")), "AppKit no longer says how far it is down")
        func move(_ amount: Double) { bar.setValue(amount, forKey: "revealAmount") }
        let height = window.frame.height
        XCTAssertNotNil(window.toolbar)
        move(1)
        XCTAssertEqual(model.titleBarDrop, 0, "not in full screen")

        controller.windowWillEnterFullScreen(Notification(name: NSWindow.willEnterFullScreenNotification, object: window))
        move(0)
        XCTAssertTrue(model.isFullScreen)
        XCTAssertNil(window.toolbar)
        XCTAssertEqual(model.titleBarDrop, 0)
        move(0.5)
        let half = model.titleBarDrop
        move(1)
        let full = model.titleBarDrop, menu = TitleBarDrop.menuBar(over: window.frame, on: window.screen?.frame, height: NSApp.mainMenu?.menuBarHeight ?? 0)
        XCTAssertEqual(half, full / 2, accuracy: 1)
        XCTAssertGreaterThanOrEqual(full, 28 + menu)
        XCTAssertLessThanOrEqual(full, 40 + menu, "only as tall as the traffic lights need")
        move(0)
        XCTAssertEqual(model.titleBarDrop, 0)
        move(1)
        controller.windowWillExitFullScreen(Notification(name: NSWindow.willExitFullScreenNotification, object: window))
        XCTAssertFalse(model.isFullScreen)
        XCTAssertEqual(model.titleBarDrop, 0)
        XCTAssertNotNil(window.toolbar)
        XCTAssertEqual(window.frame.height, height)

        // It did not work out, either way.
        controller.windowWillEnterFullScreen(Notification(name: NSWindow.willEnterFullScreenNotification, object: window))
        controller.windowDidFailToEnterFullScreen(window)
        XCTAssertFalse(model.isFullScreen, "or the cards lie under the traffic lights")
        XCTAssertNotNil(window.toolbar)
        controller.windowWillEnterFullScreen(Notification(name: NSWindow.willEnterFullScreenNotification, object: window))
        controller.windowWillExitFullScreen(Notification(name: NSWindow.willExitFullScreenNotification, object: window))
        controller.windowDidFailToExitFullScreen(window)
        XCTAssertTrue(model.isFullScreen)
    }

    func testWhereTheMenuBarIs() {
        let window = NSRect(x: 0, y: 0, width: 1512, height: 949)
        // Beside a camera housing the window ends below the menu bar.
        XCTAssertEqual(TitleBarDrop.menuBar(over: window, on: NSRect(x: 0, y: 0, width: 1512, height: 982), height: 33), 0)
        XCTAssertEqual(TitleBarDrop.menuBar(over: window, on: NSRect(x: 0, y: 0, width: 1512, height: 949), height: 24), 24)
        XCTAssertEqual(TitleBarDrop.menuBar(over: window.offsetBy(dx: 1512, dy: 100), on: NSRect(x: 1512, y: 100, width: 1512, height: 949), height: 24), 24)
        XCTAssertEqual(TitleBarDrop.menuBar(over: window, on: nil, height: 24), 0)
    }
}
