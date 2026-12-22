import AppKit
import XCTest
@testable import QuickWB

/// Routes, view memory, startup, pointers, hand-over notes and the text helpers, against the web app's own answers
/// (Tools/golden/shell.gen.mjs) and the cases of tests/home, sharelink, accountload and accountpage.test.ts.
@MainActor final class ShellTests: XCTestCase {
    private let token = String("Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5".prefix(43))
    private let server = URL(string: "https://quickwb.example/")!

    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private func rows(_ key: String) throws -> [[JSONValue]] {
        try XCTUnwrap(try Fixtures.json("shell")[key]?.arrayValue).map { $0.arrayValue ?? [] }
    }

    /// A route as the web app's object.
    private func route(_ v: JSONValue) -> Route? {
        switch v["view"]?.stringValue {
        case "home": return .home
        case "account": return .account(section: v["section"]?.stringValue)
        case "board": return .board(id: v["id"]?.stringValue)
        case "share": return .share(token: v["token"]?.stringValue ?? "?")
        default: return nil
        }
    }

    // MARK: routes

    func testRoutesAsOnTheWeb() throws {
        for row in try rows("routes") {
            let hash = row[0].stringValue!
            let got = Route.parseHash(hash)
            XCTAssertEqual(got, route(row[1]), hash)
            XCTAssertEqual(got.map(Route.hashFor), row[2].stringValue, hash)
        }
        for row in try rows("tokens") { XCTAssertEqual(Route.shareToken(row[0].stringValue!), row[1].stringValue, row[0].stringValue!) }
        for row in try rows("memories") {
            let got = Route.parseMemory(row[0].stringValue)
            XCTAssertEqual(got.route, row[1]["route"].flatMap(route), row[0].stringValue!)
            XCTAssertEqual(got.theme?.rawValue, row[1]["theme"]?.stringValue, row[0].stringValue!)
        }
        XCTAssertEqual(Route.hashFor(.board(id: "<script>")), "#board")
    }

    func testStartRoute() {
        let board = #"{"view":"board","id":"abc"}"#, home = #"{"view":"home"}"#
        XCTAssertEqual(Route.startRoute("#home", board, board), .home)
        XCTAssertEqual(Route.startRoute("", home, board), .home)
        XCTAssertEqual(Route.startRoute("", nil, board), .board(id: "abc"))
        XCTAssertEqual(Route.startRoute("", nil, nil), .home)
        XCTAssertEqual(Route.startRoute("", "not json", #"{"view":"elsewhere"}"#), .home)
        XCTAssertEqual(Route.startRoute("#s/\(token)", board, nil), .share(token: token))
    }

    func testLocalTarget() {
        func check(_ got: (boardId: String?, remembered: String?), _ id: String?, _ remembered: String?, line: UInt = #line) {
            XCTAssertEqual(got.boardId, id, line: line)
            XCTAssertEqual(got.remembered, remembered, line: line)
        }
        check(Route.localTarget(.board(id: "first"), .home, false), "first", nil)
        check(Route.localTarget(.board(id: "first"), .home, true), nil, "first")
        check(Route.localTarget(nil, .board(id: "first"), true), nil, "first")
    }

    func testNeverRemembersAShareLink() {
        Route.rememberView(.share(token: token), .dark)
        XCTAssertNil(LocalStorage.string(Route.viewKey))
        Route.rememberView(.board(id: "b1"), .dark)
        XCTAssertEqual(Route.recall(), Route.ViewMemory(route: .board(id: "b1"), theme: .dark))
        XCTAssertEqual(Route.currentStartRoute(), .board(id: "b1"))
        Route.rememberView(.share(token: token), .light)
        XCTAssertEqual(LocalStorage.string(Route.viewKey)?.contains(token), false)
        XCTAssertEqual(Route.currentStartRoute(), .board(id: "b1"))
        Route.rememberView(.account(section: "ai"), .light)
        XCTAssertEqual(Route.recall(), Route.ViewMemory(route: .home, theme: .light))
    }

    func testLinks() {
        func link(_ s: String) -> Route.Link { Route.parseLink(s, server: server) }
        XCTAssertEqual(link("https://quickwb.example/#board/ab_1"), .route(.board(id: "ab_1")))
        XCTAssertEqual(link("  <https://QuickWB.example#s/\(token)>  "), .route(.share(token: token)))
        XCTAssertEqual(link("http://quickwb.example/#home"), .route(.home))
        XCTAssertEqual(link("https://quickwb.example/#account/security"), .route(.account(section: "security")))
        XCTAssertEqual(link("quickwb://board/ab_1"), .route(.board(id: "ab_1")))
        XCTAssertEqual(link("quickwb://board/ab_1/"), .route(.board(id: "ab_1")))
        XCTAssertEqual(link("QUICKWB://s/\(token)"), .route(.share(token: token)))
        XCTAssertEqual(link("quickwb:home"), .route(.home))
        XCTAssertEqual(link("#board/x"), .route(.board(id: "x")))
        XCTAssertEqual(link("https://elsewhere.example/#board/x"), .otherServer("elsewhere.example"))
        XCTAssertEqual(link("https://quickwb.example:8443/#board/x"), .otherServer("quickwb.example"))
        // Looks like this server, is another one.
        XCTAssertEqual(link("https://quickwb.example@evil.example/#board/x"), .otherServer("evil.example"))
        for bad in ["", "hello", "https://quickwb.example/", "https://quickwb.example/#nothing", "file:///x#home", "javascript:alert(1)#home", "quickwb://"] {
            XCTAssertEqual(link(bad), .notALink, bad)
        }
        for route in [Route.home, .board(id: "a-1"), .share(token: token), .account(section: "ai")] {
            let url = route.webLink(server: URL(string: "http://localhost:8787/sub/")!)!
            XCTAssertEqual(url.absoluteString, "http://localhost:8787/sub/" + Route.hashFor(route))
            XCTAssertEqual(Route.parseLink(url.absoluteString, server: URL(string: "http://localhost:8787/sub/")!), .route(route))
        }
    }

    func testServerAddress() {
        func parsed(_ s: String) -> String? { AppModel.parseServer(s)?.absoluteString }
        XCTAssertEqual(parsed("quickwb.example"), "https://quickwb.example/")
        XCTAssertEqual(parsed(" http://localhost:8787 "), "http://localhost:8787/")
        XCTAssertEqual(parsed("https://a.example/sub?x=1#board/x"), "https://a.example/sub/")
        for bad in ["", "file:///etc", "ftp://a.example", "https://"] { XCTAssertNil(parsed(bad), bad) }
    }

    // MARK: startup

    func testDecideStartup() {
        let user = User(id: "u", username: "alice", displayName: "", avatar: 0, role: .user)
        func answer(_ user: User?) -> Api.SessionProbe {
            .server(SessionInfo(user: user, signupAllowed: true, signup: .open, features: ServerFeatures(latex: false)))
        }
        let alice = AccountPointer(username: "alice")
        XCTAssertEqual(Startup.decideStartup(answer(user), nil), .user(user, signupAllowed: true))
        XCTAssertEqual(Startup.decideStartup(answer(nil), nil), .guest(signupAllowed: true))
        XCTAssertEqual(Startup.decideStartup(answer(nil), alice), .expired(username: "alice", signupAllowed: true))
        XCTAssertEqual(Startup.decideStartup(.notServer, nil), .none)
        XCTAssertEqual(Startup.decideStartup(.unreachable, nil), .none)
        XCTAssertEqual(Startup.decideStartup(.unreachable, alice), .offline(username: "alice", serverGone: false))
        XCTAssertEqual(Startup.decideStartup(.notServer, alice), .offline(username: "alice", serverGone: true))
    }

    func testPointers() {
        Pointers.writePointer(AccountPointer(username: "alice", boardId: "b1"))
        XCTAssertEqual(Pointers.readPointer(), AccountPointer(username: "alice", boardId: "b1"))
        for junk in ["{", "null", #"{"username":5}"#, "\"x\""] {
            LocalStorage.set(junk, Pointers.pointerKey)
            XCTAssertNil(Pointers.readPointer(), junk)
        }
        Pointers.writePointer(AccountPointer(username: "alice"))
        Pointers.clearPointer()
        XCTAssertNil(Pointers.readPointer())
    }

    func testHashText() throws {
        for row in try rows("hashText") { XCTAssertEqual(Pointers.hashText(row[0].stringValue!), row[1].stringValue) }
    }

    // MARK: text

    func testBytesAndMoney() throws {
        for row in try rows("bytes") { XCTAssertEqual(Format.formatBytes(row[0].doubleValue!), row[1].stringValue, "\(row[0])") }
        for bad in [-Double.infinity, .nan, .infinity] { XCTAssertEqual(Format.formatBytes(bad), "0 bytes") }
        for row in try rows("cents") { XCTAssertEqual(Format.formatCents(row[0].doubleValue!), row[1].stringValue, "\(row[0])") }
        XCTAssertEqual(Format.formatCents(.nan), "$0")
        XCTAssertEqual([0, 1, 12].map { Format.count($0, "board", "boards") }, ["0 boards", "1 board", "12 boards"])
    }

    func testUsage() throws {
        for row in try rows("usages") {
            let got = Format.usage(row[0].doubleValue!, row[1].doubleValue!)
            XCTAssertEqual(got.ratio, row[2]["ratio"]?.doubleValue)
            XCTAssertEqual(got.percent, row[2]["percent"]?.stringValue)
            XCTAssertEqual(got.level.rawValue, row[2]["level"]?.stringValue)
        }
        for quota in [-1, Double.nan, .infinity] { XCTAssertEqual(Format.usage(5, quota), Format.Usage(ratio: nil, percent: "", level: .ok)) }
    }

    func testUnits() throws {
        let kinds = ["storage": Format.storageUnits, "dollars": Format.dollars]
        for row in try rows("shown") {
            let units = kinds[row[0].stringValue!]!, base = row[1].doubleValue!
            XCTAssertEqual(Format.pickUnit(base, units).id, row[2].stringValue, "\(base)")
            XCTAssertEqual(units.map { Format.unitText(base, $0) }, row[3].arrayValue?.map { $0.stringValue! }, "\(base)")
        }
        for row in try rows("typed") {
            let unit = kinds[row[1].stringValue!]![Int(row[2].doubleValue!)]
            let got = Format.parseUnitValue(row[0].stringValue!, unit, min: row[3]["min"]?.doubleValue, max: row[3]["max"]?.doubleValue)
            let want: Format.UnitValue
            switch row[4]["kind"]?.stringValue {
            case "empty": want = .empty
            case "value": want = .value(base: row[4]["base"]!.doubleValue!)
            default: want = .invalid(reason: row[4]["reason"]!.stringValue!)
            }
            XCTAssertEqual(got, want, "\(row[0]) \(unit.id)")
        }
    }

    func testDays() throws {
        let berlin = TimeZone(identifier: "Europe/Berlin")!, british = Locale(identifier: "en_GB")
        for row in try rows("days") {
            let then = row[0].doubleValue!, now = row[1].doubleValue!
            XCTAssertEqual(Format.calendarDays(then, now, timeZone: berlin), Int(row[2].doubleValue!))
            XCTAssertEqual(Format.formatAgo(then, now, locale: british, timeZone: berlin), row[3].stringValue)
            XCTAssertEqual(Format.formatDay(then, locale: Locale(identifier: "en_US"), timeZone: berlin), row[4].stringValue)
            XCTAssertEqual(Format.formatDay(then, locale: Locale(identifier: "de_DE"), timeZone: berlin), row[5].stringValue)
        }
        for none in [0, -1, Double.nan, .infinity] { XCTAssertEqual(Format.formatDay(none), "") }
        XCTAssertEqual(Format.formatAgo(0, never: "Never used"), "Never used")
    }

    func testAvatars() throws {
        for row in try rows("avatars") { XCTAssertEqual(AvatarView.avatarHue(row[0].stringValue!), Int(row[1].doubleValue!), row[0].stringValue!) }
        for row in try rows("initials") where row[0].stringValue != "ß" { XCTAssertEqual(AvatarView.initialOf(row[0].stringValue!), row[1].stringValue) }
    }

    // MARK: icons, menus, keys

    func testEveryIconExists() {
        for icon in Icon.allCases {
            if let symbol = icon.symbol { XCTAssertNotNil(NSImage(systemSymbolName: symbol, accessibilityDescription: nil), "\(icon.rawValue): \(symbol)") }
            XCTAssertNotNil(icon.nsImage(), icon.rawValue)
        }
        for tool in ToolId.allCases { XCTAssertNotNil(Icon(rawValue: tool.rawValue), tool.rawValue) }
    }

    func testMenu() throws {
        Keymap.resetKeymapCache()
        defer { Keymap.resetKeymapCache() }
        var ran = 0
        let menu = KitMenu.make([
            .heading("Edit"),
            .item("Redo", icon: .redo, command: .redo) { ran += 1 },
            .separator,
            .item("Copy", keys: "Mod+C", disabled: true) {},
            .item("Grid", checked: true) {},
            .submenu("More", [.item("Inside") { ran += 10 }]),
            .note("A sentence that explains the menu and is long enough to need a second line."),
        ])
        XCTAssertEqual(menu.items.map(\.title), ["Edit", "Redo", "", "Copy", "Grid", "More", "A sentence that explains the menu and is long enough to need a second line."])
        XCTAssertEqual(menu.items[1].keyEquivalent, "z")
        XCTAssertEqual(menu.items[1].keyEquivalentModifierMask, [.command, .shift])
        XCTAssertTrue(menu.items[2].isSeparatorItem)
        XCTAssertFalse(menu.items[3].isEnabled)
        XCTAssertEqual(menu.items[3].keyEquivalent, "c")
        XCTAssertEqual(menu.items[4].state, .on)
        menu.performActionForItem(at: 1)
        XCTAssertEqual(ran, 1)
        menu.items[5].submenu?.performActionForItem(at: 0)
        XCTAssertEqual(ran, 11)
    }

    func testKeyText() {
        XCTAssertEqual(KeyText.display("Mod+Shift+Z / Mod+Y"), "⇧⌘Z or ⌘Y")
        XCTAssertEqual(KeyText.display("Alt+PageUp"), "⌥⇞")
        XCTAssertEqual(KeyText.display("Mod++"), "⌘+")
        XCTAssertEqual(KeyText.display("Shift+1"), "⇧1")
        XCTAssertEqual(KeyText.display(""), "")
        XCTAssertEqual(KeyText.menuShortcut("V")?.key, "v")
        XCTAssertEqual(KeyText.menuShortcut("F6")?.key, "\u{F709}")
        XCTAssertNil(KeyText.menuShortcut(""))
    }

    func testInsecureNote() {
        XCTAssertNil(PasswordNotes.insecure(URL(string: "https://a.example/")!))
        XCTAssertNil(PasswordNotes.insecure(URL(string: "http://localhost:8787/")!))
        XCTAssertNil(PasswordNotes.insecure(URL(string: "http://[::1]:8787/")!))
        XCTAssertNotNil(PasswordNotes.insecure(URL(string: "http://192.0.2.7/")!))
    }

    func testBoardColors() {
        XCTAssertNil(Theme.boardColor("transparent", .light))
        XCTAssertNil(Theme.boardColor("#12", .light))
        XCTAssertNil(Theme.boardColor("#-12345", .light))
        XCTAssertNotNil(Theme.boardColor("ink", .dark))
        XCTAssertEqual(Theme.boardColor("#f00", .light), Theme.boardColor("#ff0000", .dark))
        XCTAssertEqual(Theme.boardColor("#ff0000ff", .light), Theme.boardColor("#ff0000", .dark))
    }
}
