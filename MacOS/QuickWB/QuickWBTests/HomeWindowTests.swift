import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The home page in a window that is never put on a screen: the keyboard, the focus, scrolling, many boards.
@MainActor final class HomeWindowTests: XCTestCase {
    private var windows: [NSWindow] = []
    private var pages: [HomePage] = []
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws {
        pages.forEach { $0.dispose() }
        windows.forEach { $0.close() }
        (pages, windows) = ([], [])
        ShellTestSupport.cleanUp()
    }

    private func open(_ count: Int, width: CGFloat = 1000, height: CGFloat = 700) async throws -> (NSWindow, HomePage, HomeFakeBackend) {
        let page = HomePage(
            WindowModel(route: .home), Visit(api: Api(base: NetTest.base, transport: FakeTransport { _ in .empty(404) }), startup: .guest(signupAllowed: true)),
            cache: ThumbnailCache()) { nil }
        let backend = HomeFakeBackend()
        backend.boards = (0..<count).map { HomeBoard(id: "b\($0)", name: "Board \($0)", updatedAt: 1e12 - Double($0)) }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: HomeFrame(page: page).frame(width: width, height: height))
        windows.append(window)
        pages.append(page)
        page.model.start(backend)
        try await HomeBench.wait("ready") { page.model.phase == .ready }
        window.contentView?.layoutSubtreeIfNeeded()
        try await HomeBench.wait("the keys") { window.firstResponder is HomeKeyView }
        return (window, page, backend)
    }

    private func press(_ window: NSWindow, _ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) async throws {
        let event = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: characters,
            charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
        // What the app's own event loop does first.
        if let keys = first(HomeKeyView.self, window.contentView), keys.slash(event) {} else if !window.performKeyEquivalent(with: event) { window.sendEvent(event) }
        try await Task.sleep(for: .milliseconds(40))
    }
    private func first<V: NSView>(_ type: V.Type, _ view: NSView?) -> V? {
        guard let view else { return nil }
        if let found = view as? V { return found }
        for child in view.subviews { if let found = first(type, child) { return found } }
        return nil
    }

    func testKeys() async throws {
        let (window, page, backend) = try await open(7), model = page.model
        XCTAssertEqual(model.columns, 3)
        XCTAssertNil(model.current, "no ring until a key is pressed")
        try await press(window, "\u{F703}", 124)
        XCTAssertEqual(model.current, "b0")
        try await press(window, "\u{F701}", 125)
        XCTAssertEqual(model.current, "b3")
        try await press(window, "\u{F72B}", 119)
        XCTAssertEqual(model.current, "b6")
        try await press(window, "\u{F729}", 115)
        XCTAssertEqual(model.current, "b0")
        try await press(window, " ", 49)
        XCTAssertEqual(page.window.route, .home, "Space does nothing")
        XCTAssertFalse(page.window.hasModal)

        try await press(window, "\u{F705}", 120)
        let _: Kit.FormDialog<Kit.PromptField> = try await HomeBench.dialog(page.window)
        page.window.modals.last?.cancel()
        try await press(window, "\u{7F}", 51)
        try await HomeBench.answer(page.window, true)
        try await HomeBench.wait("gone") { backend.boards.count == 6 && !model.busy }
        XCTAssertEqual(model.current, "b1")

        try await press(window, "\r", 36)
        try await HomeBench.wait("open") { page.window.route == .board(id: "b1") }
    }

    func testSearchKeys() async throws {
        let (window, page, _) = try await open(7), model = page.model
        try await press(window, "/", 44)
        XCTAssertTrue(window.firstResponder is NSText, "\(String(describing: window.firstResponder))")
        // In the field it is a character.
        try await press(window, "/", 44)
        XCTAssertEqual(model.query, "/")
        try await press(window, "\u{1B}", 53)
        XCTAssertEqual(model.query, "", "Escape clears first")
        XCTAssertTrue(window.firstResponder is NSText)
        try await press(window, "5", 23)
        XCTAssertEqual(model.sections.flatMap(\.cards).map(\.id), ["b5"])
        try await press(window, "\u{F701}", 125)
        try await HomeBench.wait("on the cards") { window.firstResponder is HomeKeyView && model.current == "b5" }
        try await press(window, "\u{1B}", 53)
        XCTAssertNil(model.current)
        try await press(window, "\u{1B}", 53)
        XCTAssertEqual(model.query, "")

        try await press(window, "/", 44)
        try await press(window, "\u{1B}", 53)
        try await HomeBench.wait("out of the field") { window.firstResponder is HomeKeyView }
        XCTAssertNil(model.current)

        // Not with a dialog open, nor as part of a shortcut.
        let count = model.searchFocus, busy = page.window.busy("Busy")
        try await press(window, "/", 44)
        busy.close()
        try await press(window, "/", 44, .command)
        XCTAssertEqual(model.searchFocus, count)
    }

    /// Tab goes from the field to the cards, on the first; Shift-Tab goes back.
    func testTab() async throws {
        let (window, page, _) = try await open(3)
        try await press(window, "/", 44)
        XCTAssertTrue(window.firstResponder is NSText)
        try await press(window, "\t", 48)
        try await HomeBench.wait("the cards") { window.firstResponder is HomeKeyView && page.model.current == "b0" }
        try await press(window, "\u{19}", 48, .shift)
        try await HomeBench.wait("the field") { window.firstResponder is NSText }
    }

    /// Only what is near the visible part is read; the keyboard brings the rest into view.
    func testManyBoards() async throws {
        let start = ContinuousClock.now
        let (window, page, backend) = try await open(2000), model = page.model
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(3))
        try await Task.sleep(for: .milliseconds(300))
        let read = Set(backend.calls.filter { $0.hasPrefix("thumbnail") })
        XCTAssertGreaterThan(read.count, 5)
        XCTAssertLessThan(read.count, 60, "not all of them")
        let scroll = try XCTUnwrap(first(NSScrollView.self, window.contentView))
        XCTAssertEqual(scroll.contentView.bounds.minY, 0, accuracy: 1)
        try await press(window, "\u{F72B}", 119)
        XCTAssertEqual(model.current, "b1999")
        try await HomeBench.wait("scrolled") { scroll.contentView.bounds.minY > 10_000 }
        try await HomeBench.wait("read") { backend.calls.contains("thumbnail b1999") }
        // Typing a search stays quick.
        let typed = ContinuousClock.now
        model.query = "board 77"
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertLessThan(ContinuousClock.now - typed, .milliseconds(400))
        XCTAssertEqual(model.sections.flatMap(\.cards).count, 38)
    }
}
