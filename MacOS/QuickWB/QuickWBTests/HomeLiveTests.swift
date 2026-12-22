import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The whole home screen as the app opens it, from the first visit over signing in to signing out, in a window that is
/// never put on a screen, on a throwaway server whose admin is "boss" (ShellTestSupport.needServer).
@MainActor final class HomeLiveTests: XCTestCase {
    override func setUp() async throws {
        ShellTestSupport.prepare(live: true)
        try await ShellTestSupport.needServer()
    }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    /// What RootView does with a screen.
    private struct Root: View {
        let window: WindowModel
        var body: some View {
            ZStack { if window.visit != nil, window.route == .home { HomeScreen(window: window).id(window.viewID) } }
                .frame(width: 1000, height: 700)
                .task(id: window.viewID) { await window.prepare() }
        }
    }

    func testFromTheFirstVisit() async throws {
        let model = WindowModel(route: .home)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: Root(window: model))
        window.contentView?.layoutSubtreeIfNeeded()
        defer { window.close() }
        func page() -> HomeModel? { HomeModel.on(model) }

        try await HomeBench.wait("the boards", seconds: 10) { page()?.phase == .ready }
        XCTAssertEqual(page()?.place, "Saved on this Mac.")
        XCTAssertEqual(model.title, "Boards")
        let dialog: AuthDialogView = try await HomeBench.dialog(model)
        XCTAssertNotNil(dialog.intro)
        dialog.form.username = "boss"
        dialog.form.password = "correct horse battery"
        await dialog.form.submit()
        XCTAssertEqual(dialog.form.error, "")
        try await HomeBench.wait("the account's page", seconds: 10) { page()?.place == "Saved in your account (boss)." && page()?.phase == .ready }
        XCTAssertFalse(model.hasModal)

        // The board goes into the account, and the page opens it.
        model.openFiles?([try HomeBench.file("From Finder.qwb", [HomeBench.rect()])])
        try await HomeBench.wait("open", seconds: 10) { if case .board(id: .some) = model.route { true } else { false } }
        try await HomeBench.wait("the page is gone") { page() == nil }
        model.reload(.home)
        try await HomeBench.wait("back", seconds: 10) { page()?.phase == .ready }
        let made = try XCTUnwrap(page()?.boards.first { $0.name == "From Finder" })
        try await HomeBench.wait("its picture", seconds: 10) { page()?.sections.first?.cards.first { $0.id == made.id }?.preview == .ready }

        // Signed out in another window: this one notices when it is in front again.
        try await AppModel.shared.api.deleteBoard(made.id)
        try await AppModel.shared.api.logout()
        Pointers.clearPointer()
        _ = await AppModel.shared.detect()
        model.nsWindow = window
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
        try await HomeBench.wait("this Mac's page", seconds: 10) { page()?.place == "Saved on this Mac." && page()?.phase == .ready }
        XCTAssertFalse(model.hasModal, "the question is asked on the first visit only")
        model.nsWindow = nil
    }

    /// A page that opened without the server starts over when the network, and with it the server, is back.
    func testServerIsBack() async throws {
        let window = WindowModel(route: .home), view = window.viewID
        let page = HomePage(window, Visit(api: AppModel.shared.api, startup: .none), cache: ThumbnailCache()) { nil }
        await page.online()
        try await HomeBench.wait("a new view") { window.viewID != view }
        XCTAssertEqual(window.route, .home)
        page.dispose()
    }
}
