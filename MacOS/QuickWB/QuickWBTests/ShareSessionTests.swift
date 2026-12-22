import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The app's side of Tools/share/session.mjs: a board window on a real server with a web user on the same board. Skipped
/// without QUICKWB_SHARE_SESSION (the script sets it).
@MainActor final class ShareSessionTests: XCTestCase {
    private var out = URL(filePath: "/")
    private var part = ""
    private var config: JSONValue = .null
    private var over = false

    /// Everything of a board window, far outside every screen, wired as BoardScreen has to.
    @MainActor private final class Screen {
        let window: WindowModel
        let app: BoardApp
        let tools: ToolController
        let session: BoardSession
        let host: NSWindow
        private(set) var files = 0

        init(_ window: WindowModel, _ store: Store, guest: Bool = false, _ open: (BoardApp, @escaping @MainActor () async -> Bool) -> BoardSession) {
            self.window = window
            app = BoardApp(window: window, store: store, linkGuest: guest)
            let canvas = BoardCanvas(store: store, images: app.images)
            app.canvasView = canvas
            tools = ToolController(canvas: canvas, app: app)
            app.tools = tools
            window.board = app
            final class Later { weak var screen: Screen? }
            let later = Later()
            session = open(app) { later.screen?.files += 1; return true }
            session.reportPointer(of: tools)
            host = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 1200, height: 800), styleMask: [.borderless], backing: .buffered, defer: false)
            host.isReleasedWhenClosed = false
            host.appearance = Theme.appearance(store.theme)
            let app = app, session = session
            host.contentView = NSHostingView(rootView: ZStack {
                BoardCanvasView(canvas)
                BoardPresenceView(app: app, session: session)
                BoardChromeView(app: app) { BoardTopCards(app: app, rules: $0, session: session) }
            }
            .coordinateSpace(.named(ChromeLayout.space)).frame(width: 1200, height: 800).environment(\.controlActiveState, .key))
            host.orderBack(nil)
            later.screen = self
        }

        /// The view that draws the others.
        var overlay: PresenceOverlay? {
            func find(_ view: NSView?) -> PresenceOverlay? { (view as? PresenceOverlay) ?? view?.subviews.lazy.compactMap { find($0) }.first }
            return find(host.contentView)
        }

        /// The mouse moves over the board (points of the canvas).
        func mouse(_ x: Double, _ y: Double) {
            let at = app.canvas.convert(NSPoint(x: x, y: y), to: nil)
            let event = NSEvent.mouseEvent(with: .mouseMoved, location: at, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: host.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)!
            app.canvas.mouseMoved(with: event)
        }

        func shoot(_ name: String, _ out: URL) async throws {
            // (No display drives a window that no screen shows.) What appears fades in.
            overlay?.render()
            CATransaction.flush()
            try await Task.sleep(for: .milliseconds(400))
            overlay?.render()
            CATransaction.flush()
            typealias Capture = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
            let symbol = try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage"))
            let image = try XCTUnwrap(unsafeBitCast(symbol, to: Capture.self)(.null, 1 << 3, UInt32(host.windowNumber), 1 << 0)?.takeRetainedValue(), "not captured")
            try XCTUnwrap(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])).write(to: out.appending(path: "\(name).png"))
        }

        func close() {
            session.dispose()
            tools.destroy()
            app.canvas.dispose()
            app.dispose()
            host.close()
            window.dispose()
        }
    }

    // MARK: the two sides

    private func start(_ part: String) throws {
        self.part = part
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_SHARE_SESSION"] else { throw XCTSkip("run Tools/share/session.mjs") }
        let all = try JSONValue(parsing: text)
        guard let mine = all["parts"]?[part], let dir = all["out"]?.stringValue else { throw XCTSkip("not asked for") }
        config = mine
        out = URL(filePath: dir)
        ShellTestSupport.prepare()
        addTeardownBlock { @MainActor [self] in reached("over", testRun?.totalFailureCount == 0 ? "ok" : "failed") }
    }

    private func reached(_ name: String, _ text: String = "") {
        let file = out.appending(path: "app-\(part)-\(name)")
        try? Data(text.utf8).write(to: file, options: .atomic)
    }

    @discardableResult private func web(_ name: String) async throws -> String {
        let file = out.appending(path: "web-\(part)-\(name)")
        try await shareUntil("the web got to \(name)", seconds: 40) { FileManager.default.fileExists(atPath: file.path) }
        return try String(contentsOf: file, encoding: .utf8)
    }

    private func api() throws -> Api {
        // Cookies of its own.
        let cookies = try XCTUnwrap(URLSessionConfiguration.ephemeral.httpCookieStorage)
        return Api(base: try XCTUnwrap(URL(string: config["url"]?.stringValue ?? "")), transport: URLSessionTransport(cookies: cookies))
    }

    private func openMine() async throws -> (Screen, SignedInBoard) {
        let api = try api(), id = try XCTUnwrap(config["boardId"]?.stringValue)
        let user = try await api.login(Credentials(username: XCTUnwrap(config["user"]?.stringValue), password: XCTUnwrap(config["password"]?.stringValue)))
        let window = WindowModel(route: .board(id: id))
        let opened = await AccountBoard(window, api, user, id).open()
        let session = try XCTUnwrap(opened)
        var mine: SignedInBoard!
        let screen = Screen(window, session.store) { app, save in
            mine = SignedInBoard(app, session, saveToFile: save)
            return mine
        }
        return (screen, mine)
    }

    /// With their newest pointers (LiveRoom.people only changes when somebody comes or goes).
    private func others(_ session: BoardSession) -> [Person] {
        guard let room = session.live?.room else { return [] }
        return People.peopleOf(room.source.peers, room.source.you)
    }

    // MARK: parts

    /// An editor on a web user's board.
    func testSignedIn() async throws {
        try start("signedin")
        let (screen, mine) = try await openMine()
        defer { screen.close() }
        let store = screen.app.store
        try await shareUntil("live", seconds: 20) { mine.live?.engine?.live == true && !self.others(mine).isEmpty }
        XCTAssertEqual(others(mine).map(\.name), ["olga"])
        XCTAssertNil(screen.app.chromeModel.rename)
        // Where the web shows it depends on both cameras: the same here.
        store.setCamera(Camera(x: 0, y: 0, z: 1))
        store.setSelection(["r1"])
        screen.mouse(300, 160)
        reached("pointing")
        try await web("saw-pointer")
        screen.tools.pointerLeft()
        reached("left")
        try await web("pointing")
        try await shareUntil("the web user’s pointer and selection", seconds: 20) {
            guard let olga = self.others(mine).first else { return false }
            return People.cursorOf(olga) == Point(640, 380) && People.selectionOf(olga) == ["r2"]
        }
        XCTAssertEqual(mine.live?.room?.destination(others(mine)[0].key), .cursor(Point(640, 380)))
        try await Task.sleep(for: .milliseconds(700))
        try await screen.shoot("app-sees-web", out)
        reached("saw-pointer")
        store.addElements([Build.rect("from-app", 200, 380, 160, 80, "App")])
        store.commit()
        reached("drew")
        let there = try await web("drew").split(separator: ",").map(String.init)
        try await shareUntil(
            "what the web drew: \(there), here \(store.elements.map(\.id)), \(mine.saver.status), live \(mine.live?.engine?.live as Any), people \(others(mine).count)", seconds: 20
        ) { store.elements.map(\.id) == there }
        try await shareUntil("saved", seconds: 20) { mine.saver.status == .saved && !mine.saver.unsaved }
        reached("has-drawing")
        try await shareUntil("renamed", seconds: 20) { screen.app.chromeModel.name == "Physics" }
        reached("renamed")
        try await shareUntil("a viewer", seconds: 20) { store.access == .view && mine.live?.engine?.live == true }
        XCTAssertEqual(screen.window.shareToasts.last, LiveStatus.roleChangeText(.view))
        try await Task.sleep(for: .milliseconds(300))
        try await screen.shoot("app-view-only", out)
        reached("viewer")
        try await shareUntil("an editor", seconds: 20) { store.access == .live && mine.live?.mayEdit == true }
        // Waking up: a stream of its own at once.
        ConnectionWatch.shared.tell(.back)
        try await shareUntil("connected again", seconds: 20) { mine.live?.engine?.live == true && !self.others(mine).isEmpty }
        reached("editor")
        try await shareUntil("told that it is over", seconds: 20) { screen.window.hasModal }
        XCTAssertEqual(screen.app.chromeModel.status?.text, "No access")
        XCTAssertEqual(store.access, .view)
        let view = screen.window.viewID
        XCTAssertTrue(SharePress.press("All boards", in: try XCTUnwrap(screen.window.modals.last).view))
        try await shareUntil("home") { screen.window.viewID != view }
        XCTAssertEqual(screen.window.route, .home)
        reached("gone")
    }

    /// A guest through a share link.
    func testGuest() async throws {
        try start("guest")
        let api = try api(), token = try XCTUnwrap(config["token"]?.stringValue)
        let visit = Visit(api: api, startup: Startup.decideStartup(await api.probeSession(5000), nil))
        XCTAssertEqual(visit.startup.user, nil)
        let window = WindowModel(route: .share(token: token))
        let opened = await ShareOpen(window, visit, token).open()
        guard case .guest(let guest)? = opened else { return XCTFail("not open") }
        var board: GuestBoard!
        let screen = Screen(window, guest.store, guest: true) { app, save in
            board = GuestBoard(app, guest, saveToFile: save)
            return board
        }
        defer { screen.close() }
        try await shareUntil("live", seconds: 20) { board.live?.engine?.live == true && !self.others(board).isEmpty }
        XCTAssertEqual(others(board).map(\.name), ["cleo"])
        XCTAssertEqual(screen.app.chromeModel.name, "Open house")
        guest.store.setCamera(Camera(x: 0, y: 0, z: 1))
        guest.store.addElements([Build.rect("from-guest", 420, 380, 160, 80, "Guest")])
        guest.store.commit()
        screen.mouse(420, 240)
        reached("pointing")
        try await web("saw")
        try await shareUntil("saved", seconds: 20) { board.saver.status == .saved && !board.saver.unsaved }
        try await Task.sleep(for: .milliseconds(500))
        try await screen.shoot("app-guest", out)
        reached("ready")
        try await shareUntil("told that the link is dead", seconds: 20) { window.shareFront(Kit.ChoiceDialog<Bool>.self) != nil }
        XCTAssertTrue(window.shareFront(Kit.ChoiceDialog<Bool>.self)!.message.hasPrefix(ShareLink.deadLinkMessage))
        // Opening the dead link again says so before anything else.
        let again = ShareOpen(WindowModel(route: .share(token: token)), visit, token)
        let opening = Task { await again.open() }
        try await shareUntil("a problem", seconds: 20) { if case .failed = again.phase { true } else { false } }
        XCTAssertEqual(again.phase, .failed(ShareLink.shareProblem(ApiFailure(404, "not_found", ""))))
        opening.cancel()
        reached("gone")
    }

    /// The owner shares a private board from the app; a web guest opens the link.
    func testOwner() async throws {
        try start("owner")
        let (screen, mine) = try await openMine()
        defer { screen.close() }
        let store = screen.app.store, window = screen.window
        XCTAssertNil(mine.live)
        store.addElements([Build.rect("mine", 420, 200, 160, 90, "Mine")])
        store.commit()
        // Through the dialog, as the user does: the board is saved first and goes live when the link is made.
        screen.app.chromeModel.share?()
        try await shareUntil("the dialog", seconds: 20) { window.shareFront(ShareDialog.self) != nil }
        let model = try XCTUnwrap(window.shareFront(ShareDialog.self)).model
        // (Its sheet has no window to appear on here.)
        await model.load()
        model.linkRole = .editor
        await model.createLink()
        let link = try XCTUnwrap(model.board?.sharing.links.first)
        try await shareUntil("live", seconds: 20) { mine.live?.engine?.live == true }
        reached("link", model.linkUrl(link))
        try await shareUntil("the web guest", seconds: 40) { self.others(mine).first?.name.hasPrefix("Guest") == true && People.cursorOf(self.others(mine)[0]) != nil }
        reached("saw-guest")
        try await shareUntil("what the guest drew", seconds: 20) { store.elements.count == 3 }
        window.closeModals()
        await settle()
        try await Task.sleep(for: .milliseconds(700))
        try await screen.shoot("app-owner", out)
        reached("has-drawing")
        try await XCTUnwrap(mine.session.api as? Api).sharing.deleteLink(mine.session.board.meta.id, link.id)
        try await web("told")
        try await shareUntil("the guest is gone", seconds: 20) { self.others(mine).isEmpty }
        XCTAssertTrue(window.shareToasts.isEmpty, "\(window.shareToasts)")
    }
}
