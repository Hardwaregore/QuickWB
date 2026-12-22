import AppKit
import XCTest
@testable import QuickWB

/// Signing in from this Mac's own boards: the dialogs, copying the boards, moving the key. Over a server a test makes up.
@MainActor final class HomeAuthTests: XCTestCase {
    private let wait = { (what: String, done: () -> Bool) async throws in try await HomeBench.wait(what, done) }
    private var folder: URL!

    override func setUp() async throws {
        ShellTestSupport.prepare()
        folder = FileManager.default.temporaryDirectory.appending(path: "quickwb-home-\(UUID().uuidString)", directoryHint: .isDirectory)
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
    }
    override func tearDown() async throws {
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
        try? FileManager.default.removeItem(at: folder)
        ShellTestSupport.cleanUp()
    }

    /// A small account server: one account, its boards and settings.
    private final class Server: @unchecked Sendable {
        let lock = NSLock()
        var boards: [String: String] = [:]
        var bodies: [String: JSONValue] = [:]
        var settings: JSONValue = .null
        /// Answers of these paths ("POST boards"), once each.
        var refusals: [String: [(Int, String, String)]] = [:]
        var tooLarge = false
        private var made = 0

        static let user: JSONValue = ["id": "u1", "username": "ada", "displayName": "", "avatar": 0, "role": "user"]

        func answer(_ r: URLRequest) -> FakeTransport.Answer {
            lock.withLock {
                let path = "\(r.httpMethod ?? "GET") \(r.url!.path.components(separatedBy: "/api/").last ?? "")"
                if var list = refusals[path], !list.isEmpty {
                    let (status, code, message) = list.removeFirst()
                    refusals[path] = list
                    return .json(["error": ["code": .string(code), "message": .string(message)]], status)
                }
                func meta(_ id: String) -> JSONValue {
                    ["id": .string(id), "name": .string(boards[id] ?? ""), "updatedAt": 5, "version": 1, "access": ["role": "owner", "manage": true, "via": "owner"],
                     "owner": ["id": "u1", "username": "ada", "displayName": "", "avatar": 0], "org": nil, "shared": false, "withOthers": false]
                }
                let parts = path.split(separator: " ")[1].split(separator: "/").map(String.init)
                switch path {
                case "POST login": return .json(["user": Self.user])
                case "POST register": return .json(["user": Self.user])
                case "GET session": return .json(["user": Self.user, "signupAllowed": true] as JSONValue)
                case "GET boards": return .json(["boards": .array(boards.keys.sorted().map(meta))])
                case "POST boards":
                    made += 1
                    boards["b\(made)"] = r.json?["name"]?.stringValue ?? ""
                    return .json(meta("b\(made)"), 201)
                case "GET settings": return .json(["settings": settings])
                case "PUT settings": settings = r.json ?? .null; return .empty()
                default: break
                }
                if parts.first == "boards", parts.count >= 2 {
                    if parts.count == 4 || parts.count == 3 { return tooLarge ? .json(["error": ["code": "too_large", "message": "Too large."]], 413) : .empty() }
                    if r.httpMethod == "PUT" { bodies[parts[1]] = r.json; return .json(["version": 2, "updatedAt": 6, "missingAssets": []]) }
                    if r.httpMethod == "DELETE" { boards[parts[1]] = nil; return .empty() }
                }
                return .json(["error": ["code": "not_found", "message": .string("Not found: \(path)")]], 404)
            }
        }
    }

    private func api(_ server: Server) -> (Api, FakeTransport) {
        let transport = FakeTransport { server.answer($0) }
        return (Api(base: NetTest.base, transport: transport), transport)
    }

    // MARK: the forms

    func testSignInForm() async throws {
        let server = Server(), (api, transport) = api(server)
        let form = AuthForm(api: api, signupAllowed: true)
        await form.submit()
        XCTAssertEqual(form.error, "Enter a username and a password.")
        form.username = "  ada "
        await form.submit()
        XCTAssertEqual(form.error, "Enter a username and a password.")
        form.password = "x"
        server.refusals["POST login"] = [(401, "bad_credentials", "Wrong username or password."), (429, "rate_limited", "Too many attempts. Try again in 5 minutes.")]
        await form.submit()
        XCTAssertEqual(form.error, "Wrong username or password.")
        await form.submit()
        XCTAssertEqual(form.error, "Too many attempts. Wait a moment and try again.")
        XCTAssertNil(form.result)
        await form.submit()
        XCTAssertEqual(form.error, "")
        XCTAssertEqual(form.result?.username, "ada")
        XCTAssertEqual(transport.requests.last?.json?["username"], "ada", "trimmed")
    }

    func testCreateAccountForm() async throws {
        let server = Server(), (api, transport) = api(server)
        let form = AuthForm(api: api, signupAllowed: true, username: "ab")
        form.password = "secret words"
        form.swap()
        XCTAssertTrue(form.register)
        XCTAssertEqual([form.username, form.password], ["ab", ""], "the name stays, the password goes")
        form.password = "short"
        await form.submit()
        XCTAssertEqual(form.error, "Usernames are 3 to 32 letters, digits, dots, dashes or underscores.")
        form.username = "ada"
        await form.submit()
        XCTAssertEqual(form.error, "The password needs at least 8 characters.")
        form.password = "e\u{301}e\u{301}e\u{301}e\u{301}"
        form.confirm = "\u{E9}\u{E9}\u{E9}\u{E9}"
        await form.submit()
        XCTAssertEqual(form.error, "The passwords do not match.", "not the same characters to the server")
        XCTAssertEqual(transport.requests.count, 0)
        form.confirm = form.password
        server.refusals["POST register"] = [
            (403, "banned", "You are banned."), (403, "signup_closed", "Sign-up is closed."), (409, "username_taken", "That username is taken."),
        ]
        for text in ["You are banned.", "Sign-up is closed.", "That username is taken."] {
            await form.submit()
            XCTAssertFalse(form.error.isEmpty)
            XCTAssertTrue(form.error == text || !form.error.contains("banned."), form.error)
        }
        await form.submit()
        XCTAssertEqual(form.result?.username, "ada")
        form.swap()
        XCTAssertEqual(form.error, "")
        XCTAssertFalse(form.register)

        let closed = AuthForm(api: api, signupAllowed: false)
        closed.swap()
        XCTAssertFalse(closed.register)
    }

    func testPendingAccount() async throws {
        let api = Api(base: NetTest.base, transport: FakeTransport { _ in .json(["pending": true], 202) })
        let form = AuthForm(api: api, signupAllowed: true, username: "ada")
        form.swap()
        form.password = "secret words"
        form.confirm = "secret words"
        await form.submit()
        XCTAssertEqual(form.error, "Your account was created. An admin has to approve it before you can sign in.")
        XCTAssertNil(form.result)
    }

    func testAuthDialog() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        let answer = Task { await AuthDialogs.authDialog(window, api, signupAllowed: true, username: "ada") }
        let view: AuthDialogView = try await HomeBench.dialog(window)
        XCTAssertEqual(view.form.username, "ada")
        view.form.password = "secret words"
        // Escape does nothing while the server is asked.
        var asking: CheckedContinuation<Void, Never>?
        view.form.work.run { await withCheckedContinuation { asking = $0 } }
        try await wait("asking") { asking != nil }
        window.modals.last?.cancel()
        view.form.swap()
        XCTAssertTrue(window.hasModal)
        XCTAssertFalse(view.form.register)
        asking?.resume()
        try await wait("answered") { !view.form.work.busy }
        await view.form.submit()
        let user = await answer.value
        XCTAssertEqual(user?.id, "u1")
        XCTAssertFalse(window.hasModal)
        XCTAssertEqual(view.form.password, "", "not kept")

        let second = Task { await AuthDialogs.authDialog(window, api, signupAllowed: true) }
        let _: AuthDialogView = try await HomeBench.dialog(window)
        window.modals.last?.cancel()
        let none = await second.value
        XCTAssertNil(none)
        // The view went away under it.
        let third = Task { await AuthDialogs.authDialog(window, api, signupAllowed: true) }
        let _: AuthDialogView = try await HomeBench.dialog(window)
        window.reload()
        let gone = await third.value
        XCTAssertNil(gone)
    }

    func testReauthDialog() async throws {
        struct Another: LocalizedError { var errorDescription: String? { "Somebody else signed in." } }
        let window = WindowModel(route: .board(id: "b"))
        var tries: [String] = [], failures: [Error] = [Another(), ApiFailure(401, "bad_credentials", "Wrong password."), ApiFailure.network], saved = 0
        func open() -> Task<AuthDialogs.ReauthResult, Never> {
            Task {
                await AuthDialogs.reauthDialog(window, username: "ada", message: "Your session ended.") {
                    tries.append($0)
                    if !failures.isEmpty { throw failures.removeFirst() }
                } saveToFile: { saved += 1 }
            }
        }
        var answer = open()
        var view: ReauthDialogView = try await HomeBench.dialog(window)
        view.form.finish = view.finish
        await view.form.submit()
        XCTAssertEqual(tries, [], "nothing typed, nothing happens")
        view.form.password = "one"
        await view.form.submit()
        XCTAssertEqual(view.form.error, "Somebody else signed in.")
        await view.form.submit()
        XCTAssertEqual(view.form.error, Api.errorText(ApiFailure(401, "bad_credentials", "Wrong password.")))
        await view.form.submit()
        XCTAssertEqual(view.form.error, Api.errorText(ApiFailure.network))
        await view.saveToFile()
        XCTAssertEqual(saved, 1)
        await view.form.submit()
        var result = await answer.value
        XCTAssertEqual(result, .signedin)
        XCTAssertEqual(view.form.password, "")
        answer = open()
        view = try await HomeBench.dialog(window)
        window.modals.last?.cancel()
        result = await answer.value
        XCTAssertEqual(result, .later)
        answer = open()
        view = try await HomeBench.dialog(window)
        view.finish(.discard)
        result = await answer.value
        XCTAssertEqual(result, .discard)
    }

    // MARK: signing in from this Mac's boards

    /// nil: the first board, which nobody has named.
    private func store(_ name: String?, _ elements: [WBElement], assets: [Asset] = []) async throws -> String {
        let db = try await LocalBoards.openDb(folder)
        guard let name else {
            try await db.run { try LocalBoards.writeRecord($0, LocalBoards.firstId, DocumentData(elements: elements), Elements.defaultPrefs(), .dark, 5) }
            return LocalBoards.firstId
        }
        return try await LocalBoards.createLocalBoard(
            db, .init(name: name, record: LocalBoards.record(DocumentData(elements: elements), Elements.defaultPrefs(), .dark), assets: assets))
    }

    private func guest(_ window: WindowModel, _ api: Api, _ startup: Startup = .guest(signupAllowed: true), current: CopySource? = nil, id: String? = nil) throws -> GuestAuth {
        let folder = folder!
        let host = GuestHost(current: current, currentId: id, look: { Handoff.Look(theme: .dark, prefs: ["x": 1]) })
        return try XCTUnwrap(GuestAuth(window, api, startup, host, db: { try? await LocalBoards.openDb(folder) }))
    }

    private func enter(_ window: WindowModel) async throws {
        let view: AuthDialogView = try await HomeBench.dialog(window)
        view.form.username = "ada"
        view.form.password = "secret words"
        await view.form.submit()
    }

    func testCopyBoards() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        _ = try await store(nil, [HomeBench.rect("two")])
        _ = try await store("Physics", [HomeBench.rect("one")])
        _ = try await store("Empty", [])
        let auth = try guest(window, api), view = window.viewID
        let signing = Task { await auth.signIn() }
        try await enter(window)
        let question = try await HomeBench.choose(window, "Copy to account")
        XCTAssertEqual(question.title, "Copy 2 boards to your account?")
        XCTAssertEqual(question.message, "This Mac has boards of its own. Copy them, with their files, into your account as new boards? The copies here stay.")
        await signing.value
        XCTAssertEqual(server.boards.values.sorted(), ["From this Mac", "Physics"])
        XCTAssertEqual(server.bodies.count, 2)
        XCTAssertEqual(server.bodies.values.first?["data"]?["theme"], "dark")
        XCTAssertEqual(Pointers.readPointer(), AccountPointer(username: "ada"))
        XCTAssertEqual(Pointers.readCopied().count, 2)
        XCTAssertNotEqual(window.viewID, view, "opened again, signed in")
        XCTAssertEqual(window.route, .home)
        XCTAssertEqual(window.takeHandoff("ada")?.look?.theme, .dark)

        // The same boards again: they are there already, nothing is asked.
        let again = Task { await auth.signIn() }
        try await enter(window)
        await again.value
        XCTAssertEqual(server.boards.count, 2)
        // One copy was deleted since: that one is offered again.
        server.boards[server.boards.first { $0.value == "Physics" }!.key] = nil
        let third = Task { await auth.signIn() }
        try await enter(window)
        let one = try await HomeBench.choose(window, "Not now")
        XCTAssertEqual(one.title, "Copy this board to your account?")
        await third.value
        XCTAssertEqual(server.boards.count, 1)
    }

    func testCopyFails() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        _ = try await store("A", [HomeBench.rect("one")])
        _ = try await store("B", [HomeBench.rect("two")])
        server.refusals["POST boards"] = Array(repeating: (507, "quota_exceeded", "Your storage is full."), count: 3)
        let signing = Task { [auth = try guest(window, api)] in await auth.signIn() }
        try await enter(window)
        try await HomeBench.choose(window, "Copy to account")
        let failed = try await HomeBench.choose(window, "Try again")
        XCTAssertEqual(failed.title, "Could not copy the board")
        XCTAssertTrue(failed.message.hasSuffix(" The board is still on this Mac."), failed.message)
        try await HomeBench.choose(window, "Skip")
        try await HomeBench.choose(window, "Skip")
        await signing.value
        XCTAssertTrue(server.boards.isEmpty)
        XCTAssertTrue(Pointers.readCopied().isEmpty, "offered again next time")
        XCTAssertEqual(Pointers.readPointer()?.username, "ada")
    }

    func testSkippedFiles() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        server.tooLarge = true
        let image = Elements.createImage("pic", Rect(x: 0, y: 0, w: 10, h: 10), Elements.defaultPrefs())
        _ = try await store("A", [image], assets: [Asset(id: "pic", data: Data("bytes".utf8), mime: "image/png", name: "i.png")])
        let signing = Task { [auth = try guest(window, api)] in await auth.signIn() }
        try await enter(window)
        try await HomeBench.choose(window, "Copy to account")
        let left = try await HomeBench.choose(window, "OK")
        XCTAssertEqual(left.title, "Not everything was copied")
        XCTAssertEqual(left.message, "1 file(s) could not be copied. They are still on this Mac.")
        await signing.value
        XCTAssertTrue(Pointers.readCopied().isEmpty)
    }

    /// From an open board: that one first, saved before, and its copy is what opens.
    func testFromABoard() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .board(id: "x"))
        let id = try await store("Stored", [HomeBench.rect("old")])
        _ = try await store("Other", [HomeBench.rect("two")])
        let current = CopySource(name: "On screen", elements: { [HomeBench.rect("new")] }) {
            BoardSource(doc: DocumentData(elements: [HomeBench.rect("new")]), prefs: Elements.defaultPrefs(), theme: .light).capture()
        }
        let auth = try guest(window, api, .expired(username: "ada", signupAllowed: true), current: current, id: id)
        XCTAssertEqual(auth.notice?.text, "Your session expired. This is this Mac’s own board, not your account.")
        XCTAssertEqual(auth.accountMenu.homeLabels, ["Sign in…"])
        let signing = Task { await auth.signIn() }
        try await enter(window)
        try await HomeBench.choose(window, "Copy to account")
        await signing.value
        XCTAssertEqual(server.boards.values.sorted(), ["On screen", "Other"], "not the stored state of the one on screen")
        let copy = server.boards.first { $0.value == "On screen" }?.key
        XCTAssertEqual(Pointers.readPointer(), AccountPointer(username: "ada", boardId: copy))
        XCTAssertEqual(window.route, .board(id: nil), "the account chooses")
    }

    /// From an empty board: another one of this Mac is copied, and the account still opens the board it had open last.
    func testFromAnEmptyBoard() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .board(id: "x"))
        _ = try await store("Old sketch", [HomeBench.rect("old")])
        Pointers.writePointer(AccountPointer(username: "ada", boardId: "homework"))
        var asked = 0
        window.leaveHandler = { _ in
            asked += 1
            return true
        }
        let auth = try guest(window, api, .expired(username: "ada", signupAllowed: true), current: CopySource(name: "On screen", store: Store()), id: "x")
        let signing = Task { await auth.signIn() }
        try await enter(window)
        try await HomeBench.choose(window, "Copy to account")
        await signing.value
        XCTAssertEqual(server.boards.values.sorted(), ["Old sketch"])
        XCTAssertEqual(Pointers.readPointer(), AccountPointer(username: "ada", boardId: "homework"))
        XCTAssertEqual(asked, 1, "what is on screen was not copied")
    }

    /// The board is open in another window too, which saves it: what was drawn in this one is nowhere else.
    func testRetryAsksAboutWhatIsNotStored() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .board(id: nil))
        let first = Store(), second = Store()
        let owner = await LocalPersistence.initPersistence(first, storage: folder)
        first.addElements([HomeBench.rect("one")])
        first.commit()
        await owner.flush()
        let other = await LocalPersistence.initPersistence(second, storage: folder)
        XCTAssertTrue(other.otherTabOpen)
        let app = BoardApp(window: window, store: second)
        let board = LocalBoard(app, other, Visit(api: api, startup: .offline(username: "ada", serverGone: false)))
        defer {
            board.dispose()
            owner.dispose()
            app.dispose()
        }
        let view = window.viewID
        second.addElements([HomeBench.rect("two")])
        second.commit()
        for sure in [false, true] {
            board.guest?.notice?.run()
            let question = try await window.shareAnswer(sure)
            XCTAssertEqual(question.title, "Some changes are not saved")
            XCTAssertTrue(question.message.hasPrefix("This board is open in another window"), question.message)
            if sure { try await wait("opened again") { window.viewID != view } } else { await settle() }
            XCTAssertEqual(window.viewID == view, !sure)
        }
    }

    /// The same after signing in, unless the board was copied to the account and nothing was drawn on it since.
    func testSigningInAsksAboutWhatIsNotStored() async throws {
        let server = Server(), window = WindowModel(route: .board(id: "x")), board = Store()
        @MainActor final class Late { var draws = false }
        let late = Late()
        var asked = 0
        // While the server is asked about the API key no dialog is up.
        let transport = FakeTransport { request in
            if request.url?.lastPathComponent == "settings" {
                await MainActor.run {
                    guard late.draws else { return }
                    board.addElements([HomeBench.rect("late")])
                    board.commit()
                }
            }
            return server.answer(request)
        }
        var key = SolveSettings()
        key.apiKey = "test-key-of-this-mac"
        SolveSettingsStore.saveSolveSettings(key)
        server.settings = ["apiKey": "test-key-of-the-account", "model": "claude-x", "instructions": ""]
        window.leaveHandler = { _ in
            asked += 1
            return false
        }
        board.addElements([HomeBench.rect("new")])
        board.commit()
        let auth = try guest(window, Api(base: NetTest.base, transport: transport), current: CopySource(name: "On screen", store: board), id: "x"), view = window.viewID
        for (label, draws, asks) in [("Not now", false, true), ("Copy to account", true, true), ("Copy to account", false, false)] {
            late.draws = draws
            asked = 0
            let signing = Task { await auth.signIn() }
            try await enter(window)
            try await HomeBench.choose(window, label)
            await signing.value
            XCTAssertEqual(asked, asks ? 1 : 0, label)
            XCTAssertEqual(window.viewID == view, asks, label)
        }
        XCTAssertEqual(server.boards.values.sorted(), ["On screen", "On screen"])
    }

    func testMoveKey() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        var local = SolveSettings()
        local.apiKey = "test-key-of-this-mac"
        SolveSettingsStore.saveSolveSettings(local)
        server.settings = ["apiKey": "", "model": "claude-x", "instructions": "Mine"]

        var signing = Task { [auth = try guest(window, api)] in await auth.signIn() }
        try await enter(window)
        let question = try await HomeBench.choose(window, "Keep it here")
        XCTAssertEqual(question.title, "Move your API key to your account?")
        XCTAssertEqual(question.message, "It is stored encrypted on the server and removed from this Mac.")
        await signing.value
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "test-key-of-this-mac")

        signing = Task { [auth = try guest(window, api)] in await auth.signIn() }
        server.refusals["PUT settings"] = [(500, "error", "Broken.")]
        try await enter(window)
        try await HomeBench.choose(window, "Move to account")
        let failed = try await HomeBench.choose(window, "Try again")
        XCTAssertEqual(failed.title, "Could not move your API key")
        await signing.value
        XCTAssertEqual(server.settings["apiKey"], "test-key-of-this-mac")
        XCTAssertEqual(server.settings["instructions"], "Mine", "the account's own choices stay")
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "")

        // An account with a key keeps it, unasked.
        SolveSettingsStore.saveSolveSettings(local)
        server.settings = ["apiKey": "test-key-of-the-account", "model": "claude-x"]
        signing = Task { [auth = try guest(window, api)] in await auth.signIn() }
        try await enter(window)
        await signing.value
        XCTAssertEqual(server.settings["apiKey"], "test-key-of-the-account")
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "test-key-of-this-mac")
    }

    func testFirstVisit() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        let auth = try guest(window, api)
        XCTAssertNil(auth.notice)
        auth.prompt()
        let view: AuthDialogView = try await HomeBench.dialog(window)
        XCTAssertEqual(view.intro, "Sign in to keep your boards on this server and open them on your other devices.")
        XCTAssertEqual(view.cancelLabel, "Continue without signing in")
        // Asked for once more meanwhile: still one dialog.
        await auth.signIn()
        XCTAssertEqual(window.modals.count, 1)
        window.modals.last?.cancel()
        auth.prompt()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(window.hasModal, "offered once")
        XCTAssertNil(Pointers.readPointer())
    }

    func testNotices() async throws {
        let server = Server(), (api, _) = api(server), window = WindowModel(route: .home)
        XCTAssertNil(GuestAuth(window, api, .none, GuestHost(look: { .init(theme: .light, prefs: nil) })))
        Pointers.writePointer(AccountPointer(username: "ada"))
        var auth = try guest(window, api, .expired(username: "ada", signupAllowed: false))
        XCTAssertEqual(auth.notice?.text, "Your session expired. These are this Mac’s own boards, not your account.")
        XCTAssertEqual(auth.notice?.actionLabel, "Sign in")
        auth.notice?.run()
        let view: AuthDialogView = try await HomeBench.dialog(window)
        XCTAssertEqual(view.form.username, "ada")
        XCTAssertFalse(view.form.signupAllowed)
        window.modals.last?.cancel()
        auth.notice?.dismiss()
        XCTAssertNil(auth.notice)
        XCTAssertNil(Pointers.readPointer())

        for gone in [false, true] {
            Pointers.writePointer(AccountPointer(username: "ada"))
            auth = try guest(window, api, .offline(username: "ada", serverGone: gone))
            XCTAssertEqual(auth.notice?.text, "The server cannot be reached. These are this Mac’s own boards, not your account.")
            let before = window.viewID
            auth.notice?.run()
            try await wait("opened again") { window.viewID != before }
            auth.notice?.dismiss()
            XCTAssertEqual(Pointers.readPointer() == nil, gone)
        }
    }
}
