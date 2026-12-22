import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Every screen with names and texts as long as they can get, in all sizes and both themes (Tools/e2e.sh -o keeps the
/// pictures). Every size gets a window of its own.
@MainActor final class AppE2ELookTests: XCTestCase {
    private var run: AppDriver.Run!
    private var api: Api { AppModel.shared.api }
    private nonisolated static let sizes = [(720, 480), (1100, 700), (1440, 900), (2560, 1440)]
    private static let longName = "Lecture notes on partial differential equations and their numerical treatment, winter"
    private static let longOrg = "Department of Applied Mathematics and Theoretical Physics"

    override func setUp() async throws {
        run = try AppDriver.run()
        try await AppDriver.fresh()
    }
    override func tearDown() async throws { if run != nil { try await AppDriver.fresh() } }

    private func client(_ user: AppDriver.User) async throws -> Api {
        let api = Api(base: AppModel.shared.serverURL, transport: URLSessionTransport.inMemory())
        _ = try await api.login(Credentials(username: user.username, password: user.password))
        return api
    }

    private struct World { var board: String, org: String, bob: Api, carol: Api, link: BoardLink }

    /// Alice with a long name, two organizations and boards of every kind.
    private func world() async throws -> World {
        try await AppDriver.signIn(run.users[0])
        let bob = try await client(run.users[1]), carol = try await client(run.users[2])
        _ = try await api.profile.update(displayName: "Alexandra Konstantinopoulou-Wintergarten")
        _ = try await bob.profile.update(displayName: "Bartholomew Featherstonehaugh the Younger")
        let board = try await api.createBoard(Self.longName)
        for name in ["Physics", "Unbroken_board_name_without_any_spaces_in_it_at_all_2026_final_version"] { _ = try await api.createBoard(name) }
        _ = try await api.sharing.invite(board.id, run.users[1].username, .editor)
        _ = try await api.sharing.invite(board.id, run.users[2].username, .viewer)
        let link = try await api.sharing.createLink(board.id, .editor)
        _ = try await api.sharing.createLink(board.id, .viewer)
        let shared = try await bob.createBoard("Seminar on the history of the calculus of variations and what came of it")
        _ = try await bob.sharing.invite(shared.id, run.users[0].username, .viewer)
        let org = try await api.orgs.create(Self.longOrg), other = try await bob.orgs.create("Reading group of the second floor, Tuesdays and Thursdays")
        _ = try await api.orgs.invite(org.id, run.users[1].username, .admin)
        _ = try await bob.orgs.accept(org.id)
        _ = try await api.orgs.invite(org.id, run.users[2].username, .member)
        _ = try await bob.orgs.invite(other.id, run.users[0].username, .member)
        _ = try await api.createBoard("Exam questions, first draft", org.id)
        _ = try await api.tokens.create("Claude on the MacBook in the study, second floor", .write)
        // (What was asked of the server a moment ago is not asked again: AppModel.currentVisit.)
        await AppModel.shared.detect()
        return World(board: board.id, org: org.id, bob: bob, carol: carol, link: link)
    }

    private func each(_ sizes: [(Int, Int)] = sizes, _ body: (ThemeName, NSSize, String) async throws -> Void) async throws {
        for theme in [ThemeName.light, .dark] {
            for (w, h) in sizes { try await body(theme, NSSize(width: w, height: h), "\(w)-\(theme.rawValue)") }
        }
    }

    func testHome() async throws {
        _ = try await world()
        try await each { theme, size, tag in
            let d = try await AppDriver.open(.home, size: size, theme: theme)
            try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
            await d.settle(700)
            try await d.shoot("home-\(tag)")
            if theme == .light { AppDriver.keep("home-\(tag).txt", Data(d.dump().utf8)) }
            await d.close()
        }
        // The whole page.
        for theme in [ThemeName.light, .dark] {
            let d = try await AppDriver.open(.home, size: NSSize(width: 1100, height: 1500), theme: theme)
            try await d.until("the page") { HomeModel.on(d.model)?.phase == .ready }
            try await d.shoot("home-all-\(theme.rawValue)", 700)
            await d.close()
        }
    }

    /// The smallest window, whatever is on the page: it keeps the size it was given, and nothing in it is cut off at the side.
    func testSmallestWindow() async throws {
        let world = try await world(), small = NSSize(width: 720, height: 480)
        let bob = run.users[1].id
        let pages = ["profile", "security", "ai", "connections", "admin", "admin/server", "admin/activity", "danger", "organizations"]
            + ["members", "access", "ai", "keys", "settings", "members/\(bob)"].map { "organizations/\(world.org)/\($0)" }
        // (Home twice: the second time everything is there with the first layout.)
        for route in [Route.home, .home, .board(id: world.board), .share(token: world.link.token)] + pages.map({ .account(section: $0) }) {
            let d = try await AppDriver.open(route, size: small)
            await d.settle(500)
            XCTAssertEqual(d.window.contentView?.frame.size, small, "\(route)")
            let out = d.controls().filter { !$0.label.isEmpty && $0.frame.width > 0 && $0.frame.height > 0 && ($0.frame.minX < -1 || $0.frame.maxX > small.width + 1) }
            XCTAssertEqual(out.map { "\($0.label) \($0.frame.integral)" }, [], "\(route)")
            XCTAssertEqual(d.controls().filter { $0.role == "AXTextField" && $0.frame.width < 120 }.map { "\($0.label) \($0.frame.width)" }, [], "\(route): a field too narrow to read what is in it")
            if case .account(let page?) = route {
                d.window.setContentSize(NSSize(width: 720, height: 1100))
                try await d.shoot("small-\(page.replacing(world.org, with: "one").replacing(bob, with: "bob").replacing("/", with: "-"))")
            }
            await d.close()
        }
    }

    func testAccount() async throws {
        let world = try await world()
        let sections = ["profile", "security", "ai", "organizations", "organizations/\(world.org)", "connections", "admin", "danger"]
        for section in sections {
            for theme in [ThemeName.light, .dark] {
                for size in [NSSize(width: 720, height: 1100), NSSize(width: 1100, height: 1500)] {
                    let d = try await AppDriver.open(.account(section: section), size: size, theme: theme)
                    await d.settle(700)
                    try await d.shoot("account-\(section.contains("/") ? "organization" : section)-\(Int(size.width))-\(theme.rawValue)")
                    if theme == .light, size.width == 720 { AppDriver.keep("account-\(section.contains("/") ? "organization" : section).txt", Data(d.dump().utf8)) }
                    await d.close()
                }
            }
        }
    }

    func testAccountSizes() async throws {
        _ = try await world()
        try await each([(720, 480), (2560, 1440)]) { theme, size, tag in
            for section in ["profile", "organizations"] {
                let d = try await AppDriver.open(.account(section: section), size: size, theme: theme)
                await d.settle(700)
                try await d.shoot("accountsize-\(section)-\(tag)")
                await d.close()
            }
        }
    }

    func testBoards() async throws {
        let world = try await world()
        try await each { theme, size, tag in
            let d = try await AppDriver.openBoard(.board(id: world.board), size: size, theme: theme)
            d.app.store.setTheme(theme)
            let guest = try await AppDriver.openBoard(.share(token: world.link.token), size: size, theme: theme)
            await d.settle(400)
            d.toFront()
            await d.key("r")
            await d.drag(Point(Double(size.width) / 2, 200), Point(Double(size.width) / 2 + 150, 290))
            await d.settle(300)
            try await d.shoot("board-\(tag)")
            guest.toFront()
            try await guest.shoot("guest-\(tag)")
            await guest.close()
            d.toFront()
            if theme == .light { AppDriver.keep("board-\(tag).txt", Data(d.dump().utf8)) }
            d.app.chromeModel.share?()
            try await d.until("the share dialog") { d.model.hasModal }
            try await d.shoot("share-\(tag)", 700)
            if theme == .light { AppDriver.keep("share-\(tag).txt", Data(d.dump().utf8)) }
            d.model.closeModals()
            await d.settle(200)
            await d.key("?")
            try await d.until("the shortcuts") { d.model.hasModal }
            try await d.shoot("keys-\(tag)", 400)
            d.model.closeModals()
            await d.close()
        }
    }

    func testModes() async throws {
        let world = try await world()
        try await each([(720, 480), (1100, 700), (2560, 1440)]) { theme, size, tag in
            @MainActor func board() async throws -> AppDriver {
                let d = try await AppDriver.openBoard(.board(id: world.board), size: size, theme: theme)
                d.app.store.setTheme(theme)
                await d.settle(300)
                return d
            }
            var d = try await board()
            await d.key("g")
            await d.settle(500)
            try await d.shoot("graph-\(tag)")
            await d.close()
            d = try await board()
            await d.key("s")
            await d.drag(Point(200, 150), Point(500, 300))
            await d.settle(600)
            try await d.shoot("solve-\(tag)")
            await d.close()
            d = try await board()
            await d.key("t")
            await d.click(Point(Double(size.width) / 2, 220))
            await d.type("Energy: $E = mc^2$")
            await d.settle(500)
            try await d.shoot("typing-\(tag)")
            await d.close()
        }
    }

    /// Space, Return and the arrows belong to the control that Tab has reached, not to the board. (Buttons take part only
    /// with "Keyboard navigation" of the system settings; `focusable` stands in for it.)
    func testKeysOfAFocusedControl() async throws {
        let h = try await AppDriver.open(.home, size: NSSize(width: 1100, height: 700))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: VStack { TextField("Name", text: .constant("")); SwiftUI.Button("Pen") {}.focusable() }.frame(width: 400, height: 300))
        h.window.beginSheet(window, completionHandler: nil)
        defer { h.window.endSheet(window) }
        try await h.until("the field") { window.firstResponder is NSText }
        XCTAssertEqual(ShortcutHandler.focus(window, nil), .text)
        await h.key("Tab")
        XCTAssertFalse(window.firstResponder is NSText)
        XCTAssertEqual(ShortcutHandler.focus(window, nil), .control)
    }

    /// Full screen: what the title bar covers on its way down is free of everything that can be pressed or read, on every
    /// kind of page. The board itself and what is at the bottom stay where they are.
    func testRoomForTheTitleBar() async throws {
        try await AppDriver.signIn(run.users[0])
        let board = try await AppModel.shared.api.createBoard("Homework"), link = try await AppModel.shared.api.sharing.createLink(board.id, .editor)
        for route in [Route.home, .board(id: board.id), .share(token: link.token), .account(section: "profile")] {
            let d = route.isBoard || route.isShare ? try await AppDriver.openBoard(route, size: NSSize(width: 1100, height: 700)) : try await AppDriver.open(route, size: NSSize(width: 1100, height: 700))
            try await d.until("the page") { d.model.visit != nil && d.controls().count > 8 }
            await d.settle(400)
            func labels() -> [AppDriver.Control] { d.controls().filter { !$0.label.isEmpty && $0.role != "AXGroup" && $0.role != "AXWindow" } }
            // (The traffic lights, by whatever name, are the title bar's own.)
            let lights = Set([NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].compactMap { d.window.standardWindowButton($0)?.accessibilityLabel() })
            d.model.isFullScreen = true
            await d.settle(200)
            let top = try XCTUnwrap(labels().filter { !lights.contains($0.label) }.map(\.frame.minY).min())
            XCTAssertLessThan(top, 60, "something is up there to be covered: \(route)")
            let canvas = d.model.board == nil ? nil : d.canvas.frame, zoom = d.find("Zoom in")?.frame
            d.model.titleBarDrop = 66
            await d.settle(300)
            for c in labels() where !lights.contains(c.label) { XCTAssertGreaterThanOrEqual(c.frame.minY, 66, "\(route): \(c.role) \(c.label)") }
            if let canvas { XCTAssertEqual(d.canvas.frame, canvas) }
            XCTAssertEqual(d.find("Zoom in")?.frame, zoom)
            try await d.shoot("fullscreen-\(route.isShare ? "link" : route.isBoard ? "board" : route == .home ? "home" : "account")")
            if route.isBoard, !route.isShare {
                let cards: [(String, () -> Void)] = [("solve", { d.app.actions.setTool(ToolId.solve) }), ("graph", { d.app.actions.insertGraph() }), ("export", { d.app.actions.startExport() })]
                for (name, show) in cards {
                    show()
                    await d.settle(400)
                    try await d.shoot("fullscreen-\(name)")
                    for c in labels() where !lights.contains(c.label) { XCTAssertGreaterThanOrEqual(c.frame.minY, 66, "\(name): \(c.role) \(c.label)") }
                }
                d.app.actions.cancelExport()
                d.store.setSelection([])
                d.app.actions.setTool(ToolId.select)
            }
            d.model.titleBarDrop = 0
            await d.settle(300)
            XCTAssertEqual(labels().filter { !lights.contains($0.label) }.map(\.frame.minY).min(), top)
            await d.close()
        }
    }

    /// The export bar in windows of every width: nothing in it is shortened or sticks out.
    func testExportBar() async throws {
        try await AppDriver.signIn(run.users[0])
        let board = try await AppModel.shared.api.createBoard("Homework")
        let d = try await AppDriver.openBoard(.board(id: board.id), theme: .light)
        d.app.actions.insertGraph()
        d.app.actions.startExport()
        var widths: Set<CGFloat> = []
        // (In full screen there are no traffic lights beside it: the row starts in narrower windows.)
        for (full, width) in [720.0, 900, 1056, 1100, 1160, 1190, 1240, 1440, 2560].flatMap({ [(false, $0), (true, $0)] }) {
            d.model.isFullScreen = full
            d.window.setContentSize(NSSize(width: width, height: 760))
            await d.settle(300)
            let auto = try XCTUnwrap(d.find("Auto crop")), bar = try XCTUnwrap(d.app.chromeModel.export.frame)
            widths.insert(auto.frame.width.rounded())
            XCTAssertGreaterThanOrEqual(bar.x, 0, "\(width) \(full)")
            XCTAssertLessThanOrEqual(bar.x + bar.w, width, "\(width) \(full)")
            if width == 1100, full { try await d.shoot("export-1100") }
        }
        XCTAssertEqual(widths.count, 1, "Auto crop is \(widths.sorted()) wide")
        await d.close()
    }

    /// Increase Contrast, as the system hands it to a window.
    func testHighContrast() async throws {
        try await AppDriver.signIn(run.users[0])
        let board = try await AppModel.shared.api.createBoard("Homework")
        for (name, look) in [("light", NSAppearance.Name.accessibilityHighContrastAqua), ("dark", .accessibilityHighContrastDarkAqua)] {
            for route in [Route.home, .board(id: board.id), .account(section: "profile")] {
                let d = route == .board(id: board.id) ? try await AppDriver.openBoard(route, size: NSSize(width: 1100, height: 700), theme: name == "dark" ? .dark : .light) : try await AppDriver.open(route, size: NSSize(width: 1100, height: 700), theme: name == "dark" ? .dark : .light)
                d.window.appearance = NSAppearance(named: look)
                await d.settle(700)
                try await d.shoot("contrast-\(name)-\(route.isBoard ? "board" : route == .home ? "home" : "account")")
                await d.close()
            }
        }
    }

    // MARK: Settings > Server

    /// The whole way with mouse and keyboard, on the section as the Settings window has it, up to where the app would quit.
    /// Its settings are stand-ins and both addresses are the throwaway server's: the real ones are QuickWB's own server.
    func testChangingTheServer() async throws {
        try await AppDriver.signIn(run.users[0])
        let app = AppModel.shared, port = try XCTUnwrap(app.serverURL.port), other = "http://localhost:\(port)/"
        let defaults = TestSupport.settings("server-walk")
        defaults.set(app.serverURL.absoluteString, forKey: AppModel.serverKey)
        let choice = ServerChoice(defaults, fixed: false)
        let d = try await AppDriver.open(.home, size: NSSize(width: 1100, height: 700), theme: .light)
        try await d.until("the account's page") { HomeModel.on(d.model)?.phase == .ready }
        let settings = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
        settings.isReleasedWhenClosed = false
        settings.contentView = NSHostingView(rootView: SwiftUI.Form { ServerSection(choice: choice) }.formStyle(.grouped).frame(width: 760, height: 420))
        // (As a dialog of the window, so that the driver has it in front.)
        d.window.beginSheet(settings, completionHandler: nil)
        defer { d.window.endSheet(settings) }
        await d.settle(300)

        // Nothing typed yet: the server in use.
        try await d.press("Check")
        try await d.until("the answer") { choice.message == "Connected. This is the server in use." }
        XCTAssertNil(d.find("Use This Server…"))
        // Another one.
        let field = try XCTUnwrap(d.controls().first { $0.role == "AXTextField" })
        await d.click(field.center)
        await d.key("cmd+a")
        await d.type(other)
        XCTAssertEqual(choice.address, other)
        XCTAssertNil(choice.message, "what was said about the address before is gone")
        await d.key("Return")
        try await d.until("the answer") { choice.message == "This is a QuickWB server." }
        try await d.shoot("server-checked")
        try await d.press("Use This Server…")
        try await d.until("the question") { d.front !== settings }
        try await d.shoot("server-question")
        AppDriver.keep("server-question.txt", Data(d.dump().utf8))
        // Escape leaves everything as it is.
        await d.key("Escape")
        try await d.until("no question") { d.front === settings }
        XCTAssertNil(choice.chosen)
        XCTAssertNotNil(app.visit.startup.user)
        await d.settle(200)
        try await d.press("Use This Server…")
        try await d.until("the question") { d.front !== settings }
        try await d.press("Sign Out and Change")
        try await d.until("changed") { choice.chosen?.absoluteString == other && !choice.changing }
        XCTAssertEqual(defaults.string(forKey: AppModel.serverKey), other)
        XCTAssertNotEqual(app.serverURL.absoluteString, other)
        try await d.until("nobody signed in") { d.model.visit?.startup.user == nil && d.model.visit != nil }
        XCTAssertEqual(d.model.route, .home)
        await d.settle(300)
        try await d.shoot("server-changed")

        // Quit and Reopen, as far as the app's own part goes.
        try await Quits.during {
            try await d.press("Quit and Reopen")
            XCTAssertEqual(Quits.asked, 1)
        }

        // And back: nobody has to confirm that.
        let again = try XCTUnwrap(d.controls().first { $0.role == "AXTextField" })
        await d.click(again.center)
        await d.key("cmd+a")
        await d.type(app.serverURL.absoluteString)
        await d.key("Return")
        try await d.press("Keep This Server")
        try await d.until("as before") { choice.chosen == nil && !choice.changing }
        await d.settle(200)
        XCTAssertNil(d.find("Quit and Reopen"))
        XCTAssertNil(d.find("Keep This Server"))
        try await d.shoot("server-back")
    }

    /// Two cards under each other are each as high as what is in them. In a narrow window what is said of a member goes
    /// under the name, and that row is as much higher; what was spent goes on to a second line under a full-size sum.
    func testCardsInANarrowWindow() async throws {
        try await AppDriver.signIn(run.users[0])
        let club = try await api.orgs.create("Maths club"), bob = try await client(run.users[1])
        _ = try await api.orgs.invite(club.id, run.users[1].username, .admin)
        _ = try await bob.orgs.accept(club.id)
        _ = try await api.orgs.invite(club.id, run.users[2].username, .member)
        let d = try await AppDriver.open(.account(section: "organizations/\(club.id)"), size: NSSize(width: 740, height: 900))
        func row(_ user: AppDriver.User) -> CGRect { d.controls().first { $0.role == "AXButton" && $0.label.contains("@\(user.username)") }?.frame ?? .zero }
        try await d.until("the members") { row(run.users[2]) != .zero }
        await d.settle(300)
        let (mine, admin, invited) = (row(run.users[0]), row(run.users[1]), row(run.users[2]))
        XCTAssertGreaterThan(mine.height, admin.height + 15, "\(mine) \(admin)")
        XCTAssertEqual(mine.height, invited.height, accuracy: 1)
        try await d.shoot("members-narrow")
        _ = try await api.keys.add(club.id, label: "Club", apiKey: "sk-ant-test-not-a-key-0003-xxxxxxxxxxxxxxxxxxxxxxxx", limits: SpendLimits(dailyCents: 123_456, weeklyCents: 1_234_567, monthlyCents: 9_999_999))
        await d.model.go(.account(section: "organizations/\(club.id)/keys"))
        func day() -> CGRect? { d.controls().first { $0.label.hasPrefix("Last 24 hours, $1,234.56 left") }?.frame }
        try await d.until("the sums") { day() != nil }
        await d.settle(300)
        XCTAssertGreaterThan(day()?.height ?? 0, 80, "a label, the sum, its meter and two lines")
        try await d.shoot("spend-narrow")
        try await api.orgs.remove(club.id)
    }
}
