import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The account screen in a window that is never put on a screen. The page itself against a made-up server; the whole
/// screen, from the window's own question to the server on, against a real one (ShellTestSupport.needServer).
@MainActor final class AccountWindowTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare(live: true) }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private func untilTrue(_ seconds: Double = 5, line: UInt = #line, _ test: () -> Bool) async {
        for _ in 0..<Int(seconds * 100) where !test() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(test(), line: line)
    }

    private func window(_ model: WindowModel, _ view: some View) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        model.nsWindow = window
        window.contentView = NSHostingView(rootView: view.frame(width: 1000, height: 700))
        window.contentView?.layoutSubtreeIfNeeded()
        return window
    }

    private func press(_ window: NSWindow, _ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) throws {
        let event = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
        if !window.performKeyEquivalent(with: event) { window.sendEvent(event) }
    }

    private func first<V: NSView>(_ type: V.Type, in view: NSView?, where test: (V) -> Bool = { _ in true }) -> V? {
        guard let view else { return nil }
        if let found = view as? V, test(found) { return found }
        for child in view.subviews { if let found = first(type, in: child, where: test) { return found } }
        return nil
    }

    func testKeys() async throws {
        let bench = AccountTestBench()
        let shell = bench.shell()
        let window = window(bench.window, AccountFrame(shell: shell))
        defer { window.close() }
        await shell.go(AccountPath(section: "ai"))
        await shell.go(AccountPath(section: "security"))
        try await Task.sleep(for: .milliseconds(100))
        try press(window, "[", 33, .command)
        await untilTrue { shell.current?.section.id == "ai" }
        try await Task.sleep(for: .milliseconds(100))
        try press(window, "]", 30, .command)
        await untilTrue { shell.current?.section.id == "security" }
        try await Task.sleep(for: .milliseconds(100))

        // Escape: not out of a field, then out of the page.
        let field = try XCTUnwrap(first(NSTextField.self, in: window.contentView) { $0.isEditable })
        window.makeFirstResponder(field)
        XCTAssertTrue(window.firstResponder is NSText)
        try press(window, "\u{1B}", 53)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(bench.window.route, .account(section: "security"))
        window.makeFirstResponder(nil)
        try press(window, "\u{1B}", 53)
        await untilTrue { bench.window.route == .home }
    }

    func testSidebar() async throws {
        let bench = AccountTestBench()
        let shell = bench.shell()
        let window = window(bench.window, AccountFrame(shell: shell))
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(200))
        let table = try XCTUnwrap(first(NSTableView.self, in: window.contentView))
        // Profile, AI, Security, a line, Organizations, Connections, a line, Danger zone.
        XCTAssertEqual(table.numberOfRows, 8)
        XCTAssertEqual(table.selectedRow, 0)
        table.selectRowIndexes([2], byExtendingSelection: false)
        await untilTrue { shell.current?.section.id == "security" }

        // Staying with unsaved changes puts the selection back.
        shell.current?.ctx.dirty("x", true)
        table.selectRowIndexes([1], byExtendingSelection: false)
        await untilTrue { bench.window.hasModal }
        bench.window.modals.last?.cancel()
        await untilTrue { table.selectedRow == 2 }
        XCTAssertEqual(shell.current?.section.id, "security")
        table.selectRowIndexes([7], byExtendingSelection: false)
        await bench.answer(true)
        await untilTrue { shell.current?.section.id == "danger" }
        XCTAssertEqual(table.selectedRow, 7)
        // From elsewhere: the selection follows.
        bench.window.showRoute(.account(section: "ai"))
        await untilTrue { table.selectedRow == 1 }
        XCTAssertEqual(shell.current?.section.id, "ai")
    }

    func testPasteAPicture() async throws {
        let bench = AccountTestBench()
        let shell = bench.shell()
        let window = window(bench.window, AccountFrame(shell: shell))
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(100))
        window.makeFirstResponder(nil)
        // Whoever answers Edit > Paste when nothing in the window does.
        var responder: NSResponder? = window
        while let next = responder, !next.responds(to: NSSelectorFromString("paste:")) { responder = next.nextResponder }
        XCTAssertNotNil(responder)
        XCTAssertNotNil(shell.current?.ctx.fileDrop)
        await shell.go(AccountPath(section: "ai"))
        XCTAssertNil(shell.current?.ctx.fileDrop)
    }

    func testWholeScreen() async throws {
        try await ShellTestSupport.needServer()
        let api = AppModel.shared.api
        let name = "screen_\(String(UInt32.random(in: 0 ... .max), radix: 36))"
        guard case .user(let user) = try await api.register(Credentials(username: name, password: "correct horse battery")) else { return XCTFail("pending") }
        let model = WindowModel(route: .account(section: "ai"))
        model.reload()
        await model.prepare()
        XCTAssertEqual(model.visit?.startup.user, user)
        let first = window(model, AccountScreen(window: model, section: "ai"))
        defer { first.close() }
        await untilTrue { model.title == "AI · Account" }
        XCTAssertNotNil(model.leaveHandler)
        XCTAssertTrue(model.toasts.isEmpty, "\(model.toasts)")

        // Settings that cannot be read (here: the session is over) are said to be missing, and the page starts again.
        try await api.logout()
        let view = model.viewID
        let late = window(model, AccountScreen(window: model, section: "ai"))
        defer { late.close() }
        await untilTrue { model.toasts.map(\.message) == ["Could not load your Solve settings."] }
        XCTAssertEqual(model.viewID, view)
    }
}
