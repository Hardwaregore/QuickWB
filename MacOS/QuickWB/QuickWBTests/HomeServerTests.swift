import AppKit
import XCTest
@testable import QuickWB

/// The home page against a real server, with several people signed in at once. Skipped unless QUICKWB_TEST_SERVER holds
/// the url of a throwaway one whose admin is "boss":
///   node Tools/server/start.mjs --users boss
@MainActor final class HomeServerTests: XCTestCase {
    private let wait = { (what: String, done: () -> Bool) async throws in try await HomeBench.wait(what, seconds: 10, done) }
    private var transports: [URLSessionTransport] = []
    private var pages: [HomePage] = []
    private var base: URL!
    private var folder: URL!
    private static let password = "correct horse battery"
    private static let run = String(UInt32.random(in: 0 ... .max), radix: 36)
    private static var seq = 0

    override func setUp() async throws {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"], let url = URL(string: text) else {
            throw XCTSkip("QUICKWB_TEST_SERVER is not set")
        }
        base = url
        ShellTestSupport.prepare()
        SolveSettingsStore.forgetAccount()
        folder = FileManager.default.temporaryDirectory.appending(path: "quickwb-home-\(UUID().uuidString)", directoryHint: .isDirectory)
    }
    override func tearDown() async throws {
        pages.forEach { $0.dispose() }
        transports.forEach { $0.invalidate() }
        (pages, transports) = ([], [])
        if let folder { try? FileManager.default.removeItem(at: folder) }
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
        ShellTestSupport.cleanUp()
    }

    /// An address of its own for the server's limits.
    private struct Elsewhere: HTTPTransport {
        let inner: URLSessionTransport
        let address = "10.\(Int.random(in: 1...250)).\(Int.random(in: 0...250)).\(Int.random(in: 1...250))"
        private func with(_ r: URLRequest) -> URLRequest {
            var r = r
            r.setValue(address, forHTTPHeaderField: "x-forwarded-for")
            return r
        }
        func data(for r: URLRequest) async throws -> (Data, HTTPURLResponse) { try await inner.data(for: with(r)) }
        func stream(for r: URLRequest) async throws -> HTTPStream { try await inner.stream(for: with(r)) }
    }

    private func client() -> Api {
        let t = URLSessionTransport.inMemory()
        transports.append(t)
        return Api(base: base, transport: Elsewhere(inner: t))
    }
    private func name(_ start: String) -> String {
        Self.seq += 1
        return "\(start)_\(Self.run)_\(Self.seq)"
    }
    private func someone(_ start: String) async throws -> (api: Api, user: User) {
        let api = client()
        guard case .user(let user) = try await api.register(Credentials(username: name(start), password: Self.password)) else {
            throw ApiFailure(0, "test", "waiting for approval")
        }
        return (api, user)
    }
    private func boss() async throws -> Api {
        let api = client()
        _ = try await api.login(Credentials(username: "boss", password: Self.password))
        return api
    }

    /// The home page as it opens for whoever `api` is.
    private func page(_ api: Api) async throws -> HomePage {
        guard case .server(let info) = await api.probeSession(5000) else { throw ApiFailure.network }
        let startup: Startup = info.user.map { .user($0, signupAllowed: info.signupAllowed) } ?? .guest(signupAllowed: info.signupAllowed)
        let folder = folder!
        let page = HomePage(WindowModel(route: .home), Visit(api: api, startup: startup, signup: info.signup, features: info.features), cache: ThumbnailCache()) {
            try? await LocalBoards.openDb(folder)
        }
        pages.append(page)
        await page.start()
        try await wait("the boards") { page.model.phase == .ready }
        return page
    }
    private func card(_ page: HomePage, _ name: String, file: StaticString = #filePath, line: UInt = #line) throws -> HomeCard {
        try XCTUnwrap(page.model.sections.flatMap(\.cards).first { $0.board.name == name }, "no card \(name)", file: file, line: line)
    }
    private func names(_ page: HomePage) -> [String: [String]] {
        Dictionary(uniqueKeysWithValues: page.model.sections.map { ($0.group.title, $0.cards.map(\.board.name).sorted()) })
    }
    private func settled(_ page: HomePage) async throws { try await wait("rest") { !page.model.busy } }

    /// A picture that can be seen in a thumbnail.
    private func picture() throws -> Asset {
        let c = try XCTUnwrap(CGContext(data: nil, width: 40, height: 40, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        c.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        c.fill(CGRect(x: 0, y: 0, width: 40, height: 40))
        let png = try XCTUnwrap(NSBitmapImageRep(cgImage: c.makeImage()!).representation(using: .png, properties: [:]))
        return Asset(id: Serialize.randomId(), data: png, mime: "image/png", name: "red.png")
    }
    private func file(_ name: String, _ asset: Asset) throws -> URL {
        let url = try HomeBench.file(name)
        try Serialize.writeBoard(DocumentData(elements: [Elements.createImage(asset.id, Rect(x: 0, y: 0, w: 320, h: 200), Elements.defaultPrefs())]), [asset], to: url)
        return url
    }
    private func isRed(_ image: CGImage?) -> Bool {
        guard let image, let c = NSBitmapImageRep(cgImage: image).colorAt(x: image.width / 2, y: image.height / 2)?.usingColorSpace(.sRGB) else { return false }
        return c.redComponent > 0.8 && c.greenComponent < 0.3
    }

    func testOwnBoards() async throws {
        let (api, user) = try await someone("home")
        let page = try await page(api), model = page.model
        XCTAssertEqual(model.place, "Saved in your account (\(user.username)).")
        XCTAssertTrue(model.noneMine)
        XCTAssertNil(page.guest)
        XCTAssertFalse(Pointers.firstVisit(), "never offered here")

        // New: opened at once; its theme is this window's.
        page.window.theme = .dark
        model.newBoard()
        try await wait("open") { if case .board(id: .some) = page.window.route { true } else { false } }
        guard case .board(let id?) = page.window.route else { return XCTFail("no board") }
        let blank = try await api.getBoard(id)
        XCTAssertEqual(blank.meta.name, "Untitled board")
        XCTAssertEqual(blank.data?.theme.stringValue, "dark")

        // The page again, with a file from Finder.
        let home = try await self.page(api), asset = try picture()
        XCTAssertEqual(names(home), ["My boards": ["Untitled board"]])
        home.window.openFiles?([try file("Holiday.qwb", asset)])
        try await wait("opened") { if case .board(id: .some) = home.window.route { true } else { false } }

        let again = try await self.page(api)
        let holiday = try card(again, "Holiday"), untitled = try card(again, "Untitled board")
        again.model.near(holiday, true)
        again.model.near(untitled, true)
        try await wait("the pictures") { holiday.preview == .ready && untitled.preview == .empty }
        XCTAssertTrue(isRed(holiday.image), "with the board's own file")

        again.model.act(.duplicate, holiday.board)
        try await settled(again)
        XCTAssertEqual(again.window.toasts.map(\.message), ["Duplicated as “Holiday copy”"])
        let copy = try card(again, "Holiday copy")
        again.model.near(copy, true)
        try await wait("its picture") { copy.preview == .ready }
        XCTAssertTrue(isRed(copy.image))

        again.model.rename(copy.board)
        let problem = try await HomeBench.submit(again.window, "Résumé")
        XCTAssertEqual(problem, "")
        again.model.query = "resume"
        XCTAssertEqual(names(again), ["My boards": ["Résumé"]])
        again.model.query = ""
        try await wait("closed") { !again.window.hasModal }
        again.model.act(.delete, try card(again, "Résumé").board)
        try await HomeBench.answer(again.window, true)
        try await settled(again)
        XCTAssertEqual(names(again), ["My boards": ["Holiday", "Untitled board"]])
        let left = try await api.listBoards()
        XCTAssertEqual(left.count, 2)

        // Deleted elsewhere meanwhile: done all the same.
        let gone = try card(again, "Untitled board").board
        try await api.deleteBoard(gone.id)
        again.model.act(.delete, gone)
        try await HomeBench.answer(again.window, true)
        try await settled(again)
        XCTAssertEqual(names(again), ["My boards": ["Holiday"]])
        XCTAssertFalse(again.window.toasts.contains { $0.kind == .error })
    }

    func testSharedAndOrganizations() async throws {
        let ann = try await someone("ann"), bob = try await someone("bob")
        _ = try await ann.api.createBoard("Private")
        let viewed = try await ann.api.createBoard("To look at")
        _ = try await ann.api.sharing.invite(viewed.id, bob.user.username, .viewer)
        let club = try await ann.api.orgs.create("Maths club"), other = try await ann.api.orgs.create("Chess club")
        _ = try await ann.api.createBoard("Club board", club.id)
        _ = try await ann.api.orgs.invite(club.id, bob.user.username, .member)
        _ = try await ann.api.orgs.invite(other.id, bob.user.username, .admin)

        let page = try await page(bob.api), model = page.model
        XCTAssertEqual(names(page), ["My boards": [], "Shared with me": ["To look at"]])
        try await wait("the invitations") { model.notices.count == 2 }
        XCTAssertEqual(Set(model.notices.map(\.text)), ["\(ann.user.username) invited you to Maths club.", "\(ann.user.username) invited you to Chess club as an admin."])

        let accept = try XCTUnwrap(model.notices.first { $0.id == "org-invite-\(club.id)" }).actions[0]
        model.answer(accept)
        try await wait("joined") { self.names(page)["Maths club"] == ["Club board"] && model.notices.count == 1 }
        try await settled(page)
        let tooLate = model.notices[0].actions[0], decline = model.notices[0].actions[1]
        model.answer(decline)
        let question = try await HomeBench.answer(page.window, true)
        XCTAssertEqual(question.title, "Decline the invitation to Chess club?")
        try await wait("declined") { model.notices.isEmpty }
        // No longer there when it is answered: says so.
        try await settled(page)
        XCTAssertEqual(page.window.toasts, [])
        model.answer(tooLate)
        try await settled(page)
        XCTAssertEqual(page.window.toasts.map(\.message), ["This invitation is no longer there. It may have been taken back."])

        // What may be done with each.
        let shared = try card(page, "To look at"), clubs = try card(page, "Club board")
        XCTAssertTrue(BoardList.viewOnly(shared.board))
        XCTAssertEqual(shared.board.owner?.username, ann.user.username)
        XCTAssertEqual(model.actions(shared.board), [.open, .duplicate, .leave])
        XCTAssertEqual(model.actions(clubs.board), [.open, .duplicate])
        XCTAssertEqual(clubs.board.org?.name, "Maths club")

        // A copy is one's own.
        model.act(.duplicate, shared.board)
        try await settled(page)
        XCTAssertEqual(names(page)["My boards"], ["To look at copy"])
        model.act(.leave, shared.board)
        let leaving = try await HomeBench.answer(page.window, true)
        XCTAssertTrue(leaving.message.contains("\(ann.user.username) can invite you again."))
        try await settled(page)
        XCTAssertNil(names(page)["Shared with me"])

        // Ann, an owner of organizations, is asked where a new board goes.
        let anns = try await self.page(ann.api)
        XCTAssertEqual(names(anns), ["My boards": ["Private", "To look at"], "Maths club": ["Club board"]])
        var menus: [[MenuEntry]] = []
        anns.model.popUp = { menus.append($0) }
        anns.model.newBoard()
        try await wait("the menu") { !menus.isEmpty }
        XCTAssertEqual(menus[0].homeLabels.first, "# New board in")
        XCTAssertEqual(Set(menus[0].homeLabels.dropFirst()), ["My boards", "Maths club", "Chess club"])
        try menus[0].homeChoose("Chess club")
        try await wait("open") { if case .board(id: .some) = anns.window.route { true } else { false } }
        let after = try await self.page(ann.api)
        XCTAssertEqual(names(after)["Chess club"], ["Untitled board"])
    }

    /// From this Mac's boards into the account, by the dialog.
    func testSignIn() async throws {
        let account = try await someone("sign"), asset = try picture()
        let db = try await LocalBoards.openDb(folder)
        _ = try await LocalHome(db, theme: { .dark }).importBoard(
            "Mine", DocumentData(elements: [Elements.createImage(asset.id, Rect(x: 0, y: 0, w: 320, h: 200), Elements.defaultPrefs())]), [asset])
        var local = SolveSettings()
        local.apiKey = "sk-ant-test-0123456789"
        SolveSettingsStore.saveSolveSettings(local)

        let api = client(), page = try await page(api), window = page.window, view = window.viewID
        XCTAssertEqual(page.model.place, "Saved on this Mac.")
        XCTAssertEqual(names(page), ["My boards": ["Mine"]])
        // The first visit asks by itself.
        let dialog: AuthDialogView = try await HomeBench.dialog(window)
        XCTAssertEqual(dialog.cancelLabel, "Continue without signing in")
        XCTAssertTrue(dialog.form.signupAllowed)
        dialog.form.username = account.user.username
        dialog.form.password = "not the password"
        await dialog.form.submit()
        XCTAssertEqual(dialog.form.error, "Wrong username or password.")
        dialog.form.password = Self.password
        await dialog.form.submit()
        try await HomeBench.choose(window, "Copy to account")
        try await HomeBench.choose(window, "Move to account")
        try await wait("reloaded") { window.viewID != view }

        let there = try await account.api.listBoards()
        XCTAssertEqual(there.map(\.name), ["Mine"])
        let board = try await BoardLoader.loadBoard(account.api, there[0].id)
        XCTAssertEqual(board.assets.map(\.data), [asset.data])
        XCTAssertEqual(board.theme, .dark)
        let settings = try await account.api.getSettings()
        XCTAssertEqual(settings?.apiKey, "sk-ant-test-0123456789")
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "")
        XCTAssertEqual(Pointers.readPointer()?.username, account.user.username)
        let after = try await self.page(api)
        XCTAssertEqual(after.user?.id, account.user.id)

        // And out again.
        let before = after.window.viewID
        await after.signOut()
        XCTAssertNotEqual(after.window.viewID, before)
        XCTAssertNil(Pointers.readPointer())
        guard case .server(let info) = await api.probeSession(5000) else { return XCTFail("no answer") }
        XCTAssertNil(info.user)
    }

    /// The session ended elsewhere, or somebody else signed in: the page opens again instead of doing anything.
    func testSessionEnds() async throws {
        let one = try await someone("ends"), page = try await page(one.api)
        try await one.api.logout()
        var view = page.window.viewID
        page.model.newBoard()
        try await wait("opened again") { page.window.viewID != view }
        XCTAssertEqual(page.window.route, .home)
        XCTAssertEqual(page.window.toasts, [])

        let (api, _) = try await someone("first"), first = try await self.page(api)
        guard case .user = try await api.register(Credentials(username: name("second"), password: Self.password)) else { return XCTFail("pending") }
        view = first.window.viewID
        await first.openAccount()
        XCTAssertNotEqual(first.window.viewID, view)
        XCTAssertEqual(first.window.route, .home, "not the other one's account")
    }

    /// Ways in that are closed. In one test: the server's sign-up setting is one for all.
    func testDoorPolicy() async throws {
        let boss = try await boss()
        func form(_ user: String, register: Bool) async -> AuthForm {
            let form = AuthForm(api: client(), signupAllowed: true, username: user)
            if register { form.swap() }
            form.password = Self.password
            form.confirm = Self.password
            await form.submit()
            return form
        }
        let who = name("door")
        _ = try await boss.admin.updateSettings(ServerSettingsPatch(signup: .approval))
        var done = await form(who, register: true)
        XCTAssertEqual(done.error, "Your account was created. An admin has to approve it before you can sign in.")
        done = await form(who, register: false)
        XCTAssertEqual(done.error, "Your account is waiting for an admin to approve it.")
        let users = try await boss.admin.users()
        let id = try XCTUnwrap(users.first { $0.username == who }).id
        _ = try await boss.admin.approve(id)
        done = await form(who, register: false)
        XCTAssertEqual(done.result?.username, who)

        _ = try await boss.admin.ban(id, "spam")
        done = await form(who, register: false)
        XCTAssertNil(done.result)
        XCTAssertTrue(done.error.hasPrefix("This account has been suspended."), done.error)

        _ = try await boss.admin.updateSettings(ServerSettingsPatch(signup: .closed))
        done = await form(name("late"), register: true)
        XCTAssertNil(done.result)
        XCTAssertFalse(done.error.isEmpty)
        guard case .server(let info) = await client().probeSession(5000) else { return XCTFail("no answer") }
        XCTAssertFalse(info.signupAllowed, "the dialog has no way to create an account then")
        _ = try await boss.admin.updateSettings(ServerSettingsPatch(signup: .open))
        done = await form(who, register: true)
        XCTAssertEqual(done.error, "That username is already taken.")

        // Too many tries.
        let form = AuthForm(api: client(), signupAllowed: true, username: name("nobody"))
        form.password = "wrong password"
        for _ in 0..<40 where !form.error.hasPrefix("Too many") { await form.submit() }
        XCTAssertEqual(form.error, "Too many attempts. Wait a moment and try again.")
    }
}
