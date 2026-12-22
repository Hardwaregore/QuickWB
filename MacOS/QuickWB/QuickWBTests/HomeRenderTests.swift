import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the home page and the sign-in dialogs, to look at: only with RENDER_DIR.
@MainActor final class HomeRenderTests: XCTestCase {
    override func setUpWithError() throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        MainActor.assumeIsolated { ShellTestSupport.prepare() }
    }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private static let me = User(id: "u-me", username: "wen", displayName: "", avatar: 0, role: .user)

    private func page(_ startup: Startup, _ boards: [HomeBoard], _ change: (HomeFakeBackend) -> Void = { _ in }) -> HomePage {
        let window = WindowModel(route: .home)
        let page = HomePage(window, Visit(api: Api(base: NetTest.base, transport: FakeTransport { _ in .empty(404) }), startup: startup), cache: ThumbnailCache()) { nil }
        let backend = HomeFakeBackend()
        backend.boards = boards
        for b in boards { backend.sources[b.id] = Thumbnail.Source(elements: drawing(b.name), theme: b.name.contains("night") ? .dark : .light) }
        change(backend)
        page.model.start(backend)
        return page
    }

    private func drawing(_ name: String) -> [WBElement] {
        if name.hasPrefix("Untitled") { return [] }
        var style = Elements.defaultPrefs()
        style.fill = "yellow"
        let note = WBElement(ElementData(id: "n", x: 0, y: 0, w: 220, h: 120, style: style, content: .shape(.rect, text: name)))
        style.fill = "transparent"
        let round = WBElement(ElementData(id: "r", x: 280, y: 60, w: 160, h: 160, style: style, content: .shape(.ellipse, text: "$e^{i\\pi}$")))
        return [note, round]
    }

    private func many() -> [HomeBoard] {
        let now = Format.nowMs, dana = HomePerson(id: "d", username: "dana", displayName: "Dana Kim"), org = OrgRef(id: "o", name: "Maths club")
        return [
            HomeBoard(id: "1", name: "Physics notes", updatedAt: now - 5000),
            HomeBoard(id: "2", name: "Untitled board", updatedAt: now - 5 * 60_000),
            HomeBoard(id: "3", name: "Lecture 12: Fourier series and what they are good for", updatedAt: now - 26 * 3_600_000, access: .init(role: .owner, manage: true, via: .owner), shared: true),
            HomeBoard(id: "4", name: "At night", updatedAt: now - 5 * 86_400_000),
            HomeBoard(id: "5", name: "Algebra", updatedAt: now - 40 * 86_400_000),
            HomeBoard(id: "6", name: "Dana’s plan", updatedAt: now - 7_200_000, access: .init(role: .viewer, manage: false, via: .member), owner: dana, shared: true),
            HomeBoard(id: "7", name: "Homework", updatedAt: now - 9_200_000, access: .init(role: .editor, manage: false, via: .member), owner: dana, shared: true),
            HomeBoard(id: "8", name: "Club board", updatedAt: now - 7_200_000, access: .init(role: .editor, manage: true, via: .org), owner: dana, org: org, shared: true),
        ]
    }

    private func shoot(_ name: String, _ page: HomePage, width: CGFloat = 1200, height: CGFloat = 900, settle: Duration = .milliseconds(700)) async throws {
        try await ShellRenderTests.render(name, width: width, height: height, settle: settle, HomeFrame(page: page))
        page.dispose()
    }

    func testPages() async throws {
        let user = Startup.user(Self.me, signupAllowed: true), guest = Startup.guest(signupAllowed: true)
        let full = page(user, many()) {
            $0.said = [HomeNotice(id: "n", text: "Ada Lovelace invited you to Chess club.", actions: [.init(label: "Accept", run: {}), .init(label: "Decline", run: {})])]
        }
        try await shoot("home-full", full)
        try await shoot("home-narrow", page(user, many()), width: 640, height: 760)
        try await shoot("home-wide", page(user, many()), width: 1800, height: 700)
        try await shoot("home-empty", page(guest, []), height: 640)
        try await shoot("home-none-mine", page(user, Array(many().suffix(3))), height: 640)
        try await shoot("home-expired", page(.expired(username: "wen", signupAllowed: true), Array(many().prefix(2))), height: 640)
    }

    func testStates() async throws {
        let user = Startup.user(Self.me, signupAllowed: true)
        try await shoot("home-loading", page(user, []) { $0.hold = ["list"] }, height: 640)
        try await shoot("home-failed", page(user, []) { $0.failing["list"] = HomeFakeBackend.Refusal(text: "The server had a problem. Try again in a moment.") }, height: 640)
        try await shoot("home-offline", page(user, []) { $0.failing["list"] = HomeFakeBackend.Refusal(); $0.isOffline = true }, height: 640)
        let none = HomePage(WindowModel(route: .home), Visit(api: Api(base: NetTest.base, transport: FakeTransport { _ in .empty(404) }), startup: .none)) { nil }
        none.model.start(nil)
        try await shoot("home-no-storage", none, height: 640)
        let search = page(user, many())
        try await HomeBench.wait("ready") { search.model.phase == .ready }
        search.model.query = "nothing like it"
        try await shoot("home-no-match", search, height: 640)
        let drop = page(user, Array(many().prefix(2)))
        try await ShellRenderTests.render("home-drop", width: 900, height: 560, settle: .milliseconds(700), HomeFrame(page: drop).overlay { DropFrame() })
        drop.dispose()
        let stale = page(user, many())
        try await HomeBench.wait("ready") { stale.model.phase == .ready }
        (stale.model.backend as? HomeFakeBackend)?.failing["list"] = HomeFakeBackend.Refusal()
        stale.model.reload()
        try await shoot("home-stale", stale, height: 640)
    }

    /// The keyboard's ring, and an avatar in the header, in a window that gives the cards the focus.
    func testFocus() async throws {
        let dir = try XCTUnwrap(ProcessInfo.processInfo.environment["RENDER_DIR"])
        let page = page(.user(Self.me, signupAllowed: true), many())
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 700), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = Theme.appearance(.light)
        window.contentView = NSHostingView(rootView: HomeFrame(page: page).background(Theme.bg))
        window.contentView?.layoutSubtreeIfNeeded()
        try await HomeBench.wait("ready") { page.model.phase == .ready }
        page.model.focusCards("3")
        try await Task.sleep(for: .milliseconds(600))
        let view = try XCTUnwrap(window.contentView), rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(filePath: dir).appending(path: "home-focus-light.png"))
        window.close()
        page.dispose()
    }

    func testDialogs() async throws {
        let api = Api(base: URL(string: "https://host/")!, transport: FakeTransport { _ in .json(["error": ["code": "bad_credentials", "message": "x"]], 401) })
        let login = AuthForm(api: api, signupAllowed: true, username: "wen")
        login.password = "secret words"
        await login.submit()
        let first = AuthForm(api: api, signupAllowed: true)
        let register = AuthForm(api: api, signupAllowed: true, username: "wen")
        register.swap()
        let again = ReauthForm(username: "wen") { _ in throw ApiFailure(401, "bad_credentials", "x") }
        again.password = "x"
        await again.submit()
        try await ShellRenderTests.render("home-dialogs", width: 900, HStack(alignment: .top, spacing: 20) {
            VStack(spacing: 20) {
                AuthDialogView(form: first, intro: "Sign in to keep your boards on this server and open them on your other devices.", cancelLabel: "Continue without signing in")
                    .background(Theme.surface2)
                AuthDialogView(form: login).background(Theme.surface2)
            }
            VStack(spacing: 20) {
                AuthDialogView(form: register).background(Theme.surface2)
                ReauthDialogView(
                    form: again, message: "Your session ended. Sign in again to go on saving. Nothing on screen is lost.", saveToFile: {}, finish: { _ in }
                ).background(Theme.surface2)
            }
        }.padding(20))
    }
}
