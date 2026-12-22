import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

extension NSWindow {
    /// Lays a view out in a window nobody sees; it stays there until the window closes.
    @MainActor static func offscreen(_ width: CGFloat, _ height: CGFloat, _ view: some View) async throws -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: width, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view.coordinateSpace(.named(ChromeLayout.space)).frame(width: width, height: height))
        try await window.settleLayout()
        return window
    }

    @MainActor func settleLayout() async throws {
        for _ in 0..<4 {
            contentView?.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(10))
        }
    }
}

extension ChromeLayout {
    /// The cards that show (a row of people with nobody in it reports an empty frame).
    var shown: [String: Piece] { pieces.filter { $0.value.frame.w > 0 && $0.value.frame.h > 0 } }
}

/// The cards of a board as SwiftUI lays them out, in windows from the smallest to a large one.
@MainActor final class ChromeLayoutTests: XCTestCase {
    private typealias B = ChromeBench

    private func lay(_ b: B, _ width: CGFloat, _ height: CGFloat, account: Bool = false, _ check: ([String: Rect]) throws -> Void) async throws {
        b.store.setViewport(Viewport(w: width, h: height))
        b.model.style.refresh()
        let view = BoardChromeView(app: b.app) { rules in
            // As wide as the account's button and two people beside Share.
            if account { SwiftUI.Color.clear.frame(width: rules.showsPeople ? 120 : 36, height: 36).reportsChrome("account", in: b.app.chrome) }
            ShareButton(app: b.app, showsLabel: rules.showsShareLabel)
        }
        let window = try await NSWindow.offscreen(width, height, view)
        try check(b.app.chrome.pieces.mapValues(\.frame))
        window.contentView = nil
        window.close()
    }

    /// Every card is inside the window, clear of the traffic lights, and of every other card.
    private func apart(_ pieces: [String: Rect], _ width: Double, _ height: Double, _ what: String) {
        let all = pieces.sorted { $0.key < $1.key }
        for (i, a) in all.enumerated() {
            XCTAssertGreaterThanOrEqual(a.value.x, 0, "\(what): \(a)")
            XCTAssertLessThanOrEqual(a.value.x + a.value.w, width + 0.5, "\(what): \(a)")
            XCTAssertLessThanOrEqual(a.value.y + a.value.h, height + 0.5, "\(what): \(a)")
            if a.value.y < 40 { XCTAssertGreaterThanOrEqual(a.value.x, 90, "\(what): under the traffic lights \(a)") }
            for b in all[(i + 1)...] { XCTAssertFalse(ScreenLayout.rectsOverlap(a.value, b.value), "\(what): \(a) over \(b)") }
        }
    }

    func testNothingOverlaps() async throws {
        for (width, height) in [(720.0, 480.0), (800, 500), (880, 600), (1000, 700), (1060, 700), (1100, 700), (1210, 700), (1440, 900), (2200, 1300)] {
            let b = B([B.shape("a", x: 300, y: 200, text: "x")])
            b.model.setName("A board with quite a long name for its card")
            b.model.status = .local("off")
            b.store.setSelection(["a"])
            for account in [false, true] {
                try await lay(b, width, height, account: account) { pieces in
                    XCTAssertEqual(Set(pieces.keys), Set(["menu", "topleft", "toolbar", "share", "style", "zoom"] + (account ? ["account"] : [])), "\(width)")
                    apart(pieces, width, height, "\(width)x\(height) \(account)")
                    XCTAssertGreaterThan(pieces["toolbar"]!.w, 330, "all tools can be reached")
                }
            }
            b.store.setMode(.export)
            // The longest size text.
            b.store.setCrop(Rect(x: 0, y: 0, w: 1e5, h: 1e5))
            try await lay(b, width, height) { pieces in
                XCTAssertEqual(Set(pieces.keys), ["zoom", "export"])
                apart(pieces, width, height, "export \(width)x\(height)")
                XCTAssertNotNil(b.model.export.frame)
            }
            XCTAssertNil(b.model.export.frame)
        }
    }

    func testTheStylePanelMakesRoomForTheText() async throws {
        let b = B([B.shape("a", x: 60, y: 80, w: 200, h: 100, text: "x")])
        b.store.setEditing("a")
        try await lay(b, 1200, 800) { XCTAssertGreaterThan($0["style"]!.x, 900) }
        b.store.setCamera(Camera(x: -500, y: 0, z: 1))
        try await lay(b, 1200, 800) { XCTAssertEqual($0["style"]!.x, 12) }
    }

    func testAViewersBoardAndAGuests() async throws {
        let b = B([B.shape("a")], linkGuest: true)
        b.model.badge = ChromeModel.Badge(icon: .user, text: "Guest", help: "You opened a share link.")
        b.store.setSelection(["a"])
        b.store.setAccess(.view)
        try await lay(b, 720, 480) { pieces in
            XCTAssertEqual(Set(pieces.keys), ["menu", "topleft", "toolbar", "share", "zoom"])
            XCTAssertLessThan(pieces["toolbar"]!.w, 100)
        }
    }

    func testFullScreenStartsAtTheEdge() async throws {
        let b = B()
        b.window.isFullScreen = true
        try await lay(b, 1440, 900) { XCTAssertEqual($0["menu"]!.x, 12) }
    }

    /// Takes the focus and every key, as the canvas does.
    private final class Eater: NSView {
        var ate = 0
        override var acceptsFirstResponder: Bool { true }
        override func keyDown(with event: NSEvent) { ate += 1 }
    }

    private final class KeyableWindow: NSWindow {
        override var canBecomeKey: Bool { true }
    }

    func testReturnExportsWhateverHasTheFocus() async throws {
        let b = B([B.shape("a")])
        b.store.setMode(.export)
        b.store.setCrop(Rect(x: 0, y: 0, w: 100, h: 100))
        var ran = 0
        b.model.export.run = { _, _ in ran += 1; return true }
        let window = KeyableWindow(contentRect: NSRect(x: -20000, y: -20000, width: 1300, height: 700), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let root = NSView(), eater = Eater(), host = NSHostingView(rootView: BoardChromeView(app: b.app).coordinateSpace(.named(ChromeLayout.space)))
        window.contentView = root
        for view in [eater, host] { view.frame = root.bounds; root.addSubview(view) }
        b.app.canvasView = eater
        window.makeFirstResponder(eater)
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(50))
        func press(_ characters: String, _ code: UInt16) throws -> NSEvent {
            try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
        }
        NSApp.sendEvent(try press("\r", 36))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(ran, 1)
        XCTAssertEqual(eater.ate, 0)
        window.sendEvent(try press("a", 0))
        XCTAssertEqual(eater.ate, 1)
        window.contentView = nil
        window.close()
    }
}
