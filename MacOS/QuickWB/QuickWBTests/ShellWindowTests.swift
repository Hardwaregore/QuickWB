import AppKit
import Observation
import SwiftUI
import XCTest
@testable import QuickWB

/// Windows that are never put on screen: title bar, closing, restoring, sheets.
@MainActor final class ShellWindowTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private let token = "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx"

    private func untilTrue(_ seconds: Double = 3, _ test: () -> Bool) async {
        for _ in 0..<Int(seconds * 200) where !test() { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(test())
    }

    func testTitleBar() throws {
        let controller = MainWindowController(.home)
        defer { controller.window?.close() }
        let window = try XCTUnwrap(controller.window)
        XCTAssertTrue(window.styleMask.contains(.fullSizeContentView))
        XCTAssertEqual(window.contentMinSize, WindowMetrics.minSize)
        window.setContentSize(NSSize(width: 1000, height: 700))
        window.layoutIfNeeded()
        // Traffic lights: there, inside the reserved corner, level with the cards at the top.
        for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            let button = try XCTUnwrap(window.standardWindowButton(kind))
            XCTAssertFalse(button.isHidden)
            let frame = button.convert(button.bounds, to: nil)
            XCTAssertLessThan(frame.maxX, WindowMetrics.trafficLights)
            XCTAssertEqual(700 - frame.midY, WindowMetrics.barTop + WindowMetrics.barHeight / 2, accuracy: 1)
        }
        // Clicks beside them reach the content.
        let content = try XCTUnwrap(window.contentView)
        XCTAssertFalse(content.mouseDownCanMoveWindow)
        for y in [4.0, 26, 60] {
            let hit = content.superview?.hitTest(NSPoint(x: 500, y: 700 - y))
            XCTAssertTrue(hit?.isDescendant(of: content) == true, "\(y): \(String(describing: hit))")
        }
        controller.model.theme = .dark
        XCTAssertEqual(window.appearance?.name, .darkAqua)
        controller.model.title = "Maths"
        XCTAssertEqual(window.title, "Maths")
    }

    func testClosingAsksTheScreen() async throws {
        let controller = MainWindowController(.board(id: "a"))
        let model = controller.model
        let window = try XCTUnwrap(controller.window)
        XCTAssertTrue(AppModel.shared.windows.contains { $0 === model })
        XCTAssertTrue(controller.windowShouldClose(window), "nothing to ask")
        var asked = 0, answer = false
        model.leaveHandler = { _ in
            asked += 1
            try? await Task.sleep(for: .milliseconds(10))
            return answer
        }
        XCTAssertFalse(controller.windowShouldClose(window))
        XCTAssertFalse(controller.windowShouldClose(window), "asked once at a time")
        await untilTrue { asked == 1 }
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertTrue(AppModel.shared.windows.contains { $0 === model })
        answer = true
        XCTAssertFalse(controller.windowShouldClose(window))
        await untilTrue { !AppModel.shared.windows.contains { $0 === model } }
        XCTAssertEqual(asked, 2)
    }

    func testRestoringNeverHoldsAShareToken() throws {
        for (route, back) in [
            (Route.board(id: "abc"), Route.board(id: "abc")), (.account(section: "ai"), .account(section: "ai")), (.home, .home), (.share(token: token), .home),
        ] {
            let controller = MainWindowController(route)
            let window = try XCTUnwrap(controller.window)
            let coder = NSKeyedArchiver(requiringSecureCoding: true)
            controller.window(window, willEncodeRestorableState: coder)
            coder.finishEncoding()
            window.close()
            XCTAssertNil(String(decoding: coder.encodedData, as: Unicode.ASCII.self).range(of: token))
            let decoder = try NSKeyedUnarchiver(forReadingFrom: coder.encodedData)
            decoder.requiresSecureCoding = true
            var restored: NSWindow?
            MainWindowController.restoreWindow(withIdentifier: .init("quickwb.window"), state: decoder) { window, _ in restored = window }
            let model = try XCTUnwrap(AppModel.shared.windows.last)
            XCTAssertTrue(model.nsWindow === restored)
            XCTAssertEqual(model.route, back)
            restored?.close()
        }
        XCTAssertEqual(AppModel.shared.windows.map(\.route), [])
    }

    /// The view is built after the server was asked; without one a first launch shows OfflineView.
    func testFirstLaunchWithoutAServer() async throws {
        let window = WindowModel(route: .account(section: "ai"))
        await window.prepare()
        XCTAssertEqual(window.visit?.startup, Startup.none)
        XCTAssertEqual(window.visit?.unreachable, true)
        XCTAssertEqual(window.route, .home, "there is no account to show")
        Pointers.writePointer(AccountPointer(username: "alice"))
        window.reload()
        XCTAssertNil(window.visit)
        await window.prepare()
        XCTAssertEqual(window.visit?.startup, .offline(username: "alice", serverGone: false))
    }

    /// Sheets on a window outside every screen: size, Escape, one over another, and nothing left behind.
    func testSheets() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "opens windows off screen: only with RENDER_DIR")
        ShellTestSupport.stayAway()
        let parent = NSWindow(contentRect: NSRect(x: -9000, y: -9000, width: 900, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        parent.isReleasedWhenClosed = false
        parent.orderFront(nil)
        defer { parent.close() }
        let model = WindowModel(route: .home)
        model.nsWindow = parent
        let asked = Task { await model.confirm(title: "Clear the board?", message: "Everything on the board will be removed. You can undo this.", confirmLabel: "Clear board", danger: true) }
        await untilTrue { parent.attachedSheet != nil }
        let sheet = try XCTUnwrap(parent.attachedSheet)
        await untilTrue { sheet.frame.width == 420 }
        XCTAssertLessThan(sheet.frame.height, 160)
        let above = Task { await model.prompt(title: "Name", label: "Name", confirmLabel: "Save") }
        await untilTrue { sheet.attachedSheet != nil }
        // Escape goes to the one on top.
        let top = try XCTUnwrap(sheet.attachedSheet)
        let escape = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: top.windowNumber, context: nil, characters: "\u{1b}",
            charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        top.sendEvent(escape)
        let name = await above.value
        XCTAssertNil(name)
        await untilTrue { sheet.attachedSheet == nil }
        XCTAssertTrue(model.hasModal)
        // Return confirms.
        let enter = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: sheet.windowNumber, context: nil, characters: "\r",
            charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        if !sheet.performKeyEquivalent(with: enter) { sheet.sendEvent(enter) }
        let ok = await asked.value
        XCTAssertTrue(ok)
        await untilTrue { parent.attachedSheet == nil }
    }

    /// Windows have whole sizes. A sheet that asked for 178.5 points went back and forth between 178 and 179 until AppKit
    /// ended the app ("Keep mine as a copy", "Delete account").
    func testSheetsAskForWholeSizes() throws {
        let model = WindowModel(route: .home)
        func asked(_ handle: ModalHandle) throws -> NSSize {
            defer { handle.close() }
            return try XCTUnwrap(SheetWindow(handle, theme: .light).contentViewController).preferredContentSize
        }
        XCTAssertEqual(try asked(model.present("x") { _ in Color.red.frame(width: 178.5, height: 60.25) }), NSSize(width: 179, height: 61))
        XCTAssertEqual(try asked(model.present("x") { _ in Color.red.frame(width: 420, height: 100) }), NSSize(width: 420, height: 100))
        for title in ["Saving…", "Saving a copy…", "One moment…", "Deleting your account…"] {
            let size = try asked(model.busy(title))
            XCTAssertEqual(size, NSSize(width: size.width.rounded(), height: size.height.rounded()), title)
        }
    }

    // MARK: clicks

    @Observable final class Clicks {
        var on = false
        var opened = 0
        var pressed = 0
        var sets = 0
    }

    /// A row or a switch row is pressed as a whole; a control inside it keeps its own clicks.
    func testClicks() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "opens windows off screen: only with RENDER_DIR")
        try TestRun.needsTheScreen()
        ShellTestSupport.stayAway()
        let clicks = Clicks()
        let host = NSHostingView(rootView: VStack(spacing: 0) {
            Kit.SwitchRow("Switch", checked: Binding(get: { clicks.on }, set: { clicks.on = $0; clicks.sets += 1 })).frame(height: 40)
            Kit.Row("Row", trailing: { Kit.Button("Press") { clicks.pressed += 1 } }).onOpen { clicks.opened += 1 }.frame(height: 48)
        }.frame(width: 400, height: 88))
        let window = NSWindow(contentRect: NSRect(x: -9000, y: -9000, width: 400, height: 88), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFront(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(100))
        func click(_ x: Double, _ y: Double) async throws {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(
                    with: type, location: NSPoint(x: x, y: 88 - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                NSApp.postEvent(event, atStart: false)
            }
            // Outside the app (a Swift package) nobody takes them from the queue.
            while !NSApp.isRunning, let event = NSApp.nextEvent(matching: .any, until: nil, inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
            try await Task.sleep(for: .milliseconds(120))
        }
        try await click(60, 20)
        XCTAssertTrue(clicks.on, "the text is part of the switch")
        try await click(385, 20)
        XCTAssertFalse(clicks.on, "the switch itself, once: \(clicks.sets)")
        try await click(60, 64)
        XCTAssertEqual([clicks.opened, clicks.pressed], [1, 0])
        try await click(340, 64)
        XCTAssertEqual([clicks.opened, clicks.pressed], [1, 1])
    }
}
