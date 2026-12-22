import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// The account page against the real server. Skipped unless QUICKWB_TEST_SERVER holds the url of a throwaway one
/// (node Tools/server/start.mjs prints it).
@MainActor final class AccountServerTests: XCTestCase {
    private var base: URL!
    private var transports: [URLSessionTransport] = []
    private var pages: [AccountPage] = []
    private static let password = "correct horse battery"
    private static let run = String(UInt32.random(in: 0 ... .max), radix: 36)
    private static var count = 0

    override func setUp() async throws {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"], let url = URL(string: text) else {
            throw XCTSkip("QUICKWB_TEST_SERVER is not set")
        }
        base = url
        ShellTestSupport.prepare()
    }
    override func tearDown() async throws {
        pages.forEach { $0.dispose() }
        transports.forEach { $0.invalidate() }
        (pages, transports) = ([], [])
        ShellTestSupport.cleanUp()
    }

    /// An address of its own for the server's limits on registering.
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

    private func signedIn(_ route: Route = .account) async throws -> (api: Api, user: User, window: WindowModel, page: AccountPage, shell: AccountShell) {
        let api = client()
        Self.count += 1
        guard case .user(let user) = try await api.register(Credentials(username: "acct_\(Self.run)_\(Self.count)", password: Self.password)) else {
            throw ApiFailure(0, "test", "waiting for approval")
        }
        let (window, page, shell) = try await open(api, route)
        return (api, user, window, page, shell)
    }

    private func open(_ api: Api, _ route: Route) async throws -> (WindowModel, AccountPage, AccountShell) {
        guard case .server(let info) = await api.probeSession(5000), let user = info.user else { throw ApiFailure.network }
        let window = WindowModel(route: route), page = AccountPage(window)
        pages.append(page)
        await page.start(Visit(api: api, startup: .user(user, signupAllowed: info.signupAllowed), signup: info.signup, features: info.features))
        return (window, page, try XCTUnwrap(page.shell))
    }

    private func untilTrue(_ seconds: Double = 5, line: UInt = #line, _ test: () -> Bool) async {
        for _ in 0..<Int(seconds * 100) where !test() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(test(), line: line)
    }
    private func confirm(_ window: WindowModel, line: UInt = #line) async {
        await untilTrue(line: line) { window.modals.last?.name == "confirm" }
        (window.modals.last.flatMap { Mirror(reflecting: $0.view).descendant("storage", "view") as? Kit.ConfirmDialog })?.finish(true)
    }

    func testProfile() async throws {
        let (api, user, window, _, shell) = try await signedIn()
        XCTAssertEqual(shell.current?.section.id, "profile")
        let model = ProfileModel(try XCTUnwrap(shell.current?.ctx))
        await untilTrue { model.profile.value != nil }
        let facts = try XCTUnwrap(model.profile.value)
        XCTAssertEqual(facts.user, user)
        XCTAssertEqual(model.memberSince, Format.formatDay(Format.nowMs))
        XCTAssertTrue(ProfileModel.storage(facts).note.hasPrefix("You own no boards yet."))

        model.name = "Ada 日本 é"
        await model.saveName()
        XCTAssertEqual(model.nameProblem, "")
        XCTAssertEqual(shell.user.displayName, "Ada 日本 é")
        var stored = try await api.profile.get()
        XCTAssertEqual(stored.user.displayName, "Ada 日本 é")

        // A picture, as the server serves it afterwards.
        for (number, picture) in [AccountTestBench.picture(1600, 900), AccountTestBench.picture(40, 60, .jpeg)].enumerated() {
            model.take(picture)
            await untilTrue { model.editor != nil }
            await model.editor?.save()
            XCTAssertEqual(model.editor?.problem ?? "", "")
            XCTAssertNil(model.editor)
            let url = try XCTUnwrap(api.avatarUrl(shell.user))
            let (data, response) = try await transports[0].data(for: URLRequest(url: url))
            XCTAssertEqual(response.statusCode, 200)
            let image = CGImageSourceCreateWithData(data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
            XCTAssertEqual(image?.width, number == 0 ? 512 : 96)
        }
        XCTAssertGreaterThan(shell.user.avatar, 0)
        await model.removePicture()
        XCTAssertEqual(model.pictureStatus.text, "Picture removed")
        stored = try await api.profile.get()
        XCTAssertEqual(stored.user.avatar, 0)
        XCTAssertTrue(window.toasts.isEmpty)

        // The largest picture there is still fits what the server takes.
        let noise = try await PictureFile(image: AccountTestBench.noise(1400)).encodePicture(Crop.centredCrop(1400, 1400))
        let taken = try await api.profile.setAvatar(noise.data, noise.mime)
        XCTAssertGreaterThan(taken.avatar, 0)
    }

    func testAiSettings() async throws {
        let (api, _, window, page, shell) = try await signedIn(.account(section: "ai"))
        XCTAssertEqual(shell.current?.section.id, "ai")
        let model = AiModel(try XCTUnwrap(shell.current?.ctx))
        model.form.apiKey = "sk-ant-test-not-a-key-0001"
        model.form.effort = .low
        model.form.instructions = "Use SI units."
        await model.save()
        XCTAssertEqual(model.status.text, "Saved to your account.")
        var stored = try await api.getSettings()
        XCTAssertEqual(stored?.apiKey, "sk-ant-test-not-a-key-0001")
        XCTAssertEqual(stored?.effort, "low")
        XCTAssertEqual(stored?.instructions, "Use SI units.")
        await model.flip(AiModel.switches[1], false)
        XCTAssertEqual(model.switched.text, "Saved")
        stored = try await api.getSettings()
        XCTAssertEqual(stored?.visuals, false)
        XCTAssertEqual(stored?.apiKey, "sk-ant-test-not-a-key-0001")

        // An organization with a shared key, seen by its owner.
        let org = try await api.orgs.create("Maths club")
        _ = try await api.keys.add(org.id, label: "Club", apiKey: "sk-ant-test-not-a-key-0002-xxxxxxxxxxxxxxxxxxxxxxxx", limits: SpendLimits(dailyCents: 500, weeklyCents: 2000, monthlyCents: 5000))
        page.dispose()
        let (_, _, again) = try await open(api, .account(section: "ai"))
        let second = AiModel(try XCTUnwrap(again.current?.ctx))
        XCTAssertEqual(second.form, model.form, "read back from the account")
        await untilTrue { second.sources != .hidden }
        XCTAssertEqual(second.sourceOptions.map(\.label), ["My own key", "Maths club (shared keys)"])
        await second.choose(.org(org.id))
        XCTAssertEqual(second.sourceStatus.text, "Saved")
        stored = try await api.getSettings()
        XCTAssertEqual(stored?.keySource, "org:\(org.id)")
        await second.save(removingKey: true)
        stored = try await api.getSettings()
        XCTAssertEqual(stored?.apiKey, "")
        XCTAssertEqual(stored?.keySource, "org:\(org.id)")
        XCTAssertTrue(window.toasts.isEmpty)
    }

    func testConnectionsAndPassword() async throws {
        let (api, user, window, _, shell) = try await signedIn(.account(section: "connections"))
        let ctx = try XCTUnwrap(shell.current?.ctx)
        let model = ConnectionsState(ctx)
        await model.tokens.reload()
        await model.apps.reload()
        XCTAssertEqual(model.apps.value, [])
        model.openForm()
        model.scope = .read
        await model.make()
        guard case .secret(let made) = model.open else { return XCTFail(model.nameProblem + model.formStatus.text) }
        XCTAssertEqual(made.token.name, "Claude Code")
        XCTAssertTrue(made.secret.hasPrefix("qwb_"))
        model.secretCopied()
        await model.doneWithSecret()

        // The secret works where the snippets say it does.
        func mcp(_ secret: String) async throws -> Int {
            var r = URLRequest(url: URL(string: model.url)!)
            r.httpMethod = "POST"
            r.setValue("Bearer \(secret)", forHTTPHeaderField: "authorization")
            r.setValue("application/json", forHTTPHeaderField: "content-type")
            r.setValue("application/json, text/event-stream", forHTTPHeaderField: "accept")
            r.httpBody = Data(#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#.utf8)
            return try await URLSession(configuration: .ephemeral).data(for: r).1.status
        }
        var status = try await mcp(made.secret)
        XCTAssertEqual(status, 200)
        XCTAssertEqual(ConnectionsModel.claudeCommand(model.url, made.secret), "claude mcp add --transport http quickwb \(base.appending(path: "api/mcp").absoluteString) --header \"Authorization: Bearer \(made.secret)\"")

        model.openForm()
        XCTAssertEqual(model.name, "Claude Code 2")
        await model.make()
        guard case .secret(let second) = model.open else { return XCTFail("no second token") }
        model.secretCopied()
        await model.doneWithSecret()
        XCTAssertEqual(model.tokens.value?.count, 2)
        let revoking = Task { await model.revoke(made.token) }
        await confirm(window)
        await revoking.value
        XCTAssertEqual(model.status.text, "Revoked Claude Code")
        status = try await mcp(made.secret)
        XCTAssertEqual(status, 401)
        // Revoked elsewhere meanwhile: gone is gone.
        try await api.tokens.remove(second.token.id)
        let gone = Task { await model.revoke(second.token) }
        await confirm(window)
        await gone.value
        XCTAssertEqual(model.tokens.value, [])

        // The password: a wrong one, then the change, which ends the other sessions and every token.
        let elsewhere = client()
        _ = try await elsewhere.login(Credentials(username: user.username, password: Self.password))
        _ = try await api.tokens.create("Left over", .write)
        let form = PasswordForm(ctx.host)
        (form.current, form.next, form.repeated) = ("wrong password", "another horse battery", "another horse battery")
        await form.changePassword()
        XCTAssertEqual(form.error, "That password is wrong.")
        form.current = Self.password
        await form.changePassword()
        XCTAssertEqual(form.error, "")
        XCTAssertEqual(form.changed.text, "Password changed. Other devices were signed out.")
        await model.tokens.reload()
        XCTAssertEqual(model.tokens.value, [])
        guard case .server(let other) = await elsewhere.probeSession(5000), case .server(let here) = await api.probeSession(5000) else { return XCTFail("no server") }
        XCTAssertNil(other.user)
        XCTAssertEqual(here.user?.id, user.id)
        _ = try await elsewhere.login(Credentials(username: user.username, password: "another horse battery"))
        XCTAssertTrue(window.toasts.isEmpty)
    }

    func testDeleteAccount() async throws {
        let (api, user, window, _, shell) = try await signedIn(.account(section: "danger"))
        Pointers.writePointer(AccountPointer(username: user.username))
        let form = PasswordForm(try XCTUnwrap(shell.current?.ctx).host)
        form.current = "wrong password"
        let wrong = Task { await form.deleteAccount() }
        await untilTrue { window.hasModal }
        XCTAssertEqual((Mirror(reflecting: window.modals[0].view).descendant("storage", "view") as? Kit.ConfirmDialog)?.title, "Delete your account?")
        await confirm(window)
        await wrong.value
        XCTAssertEqual(form.error, "That password is wrong.")
        XCTAssertFalse(window.hasModal, "the busy note is gone")
        form.current = Self.password
        // Escape keeps the account.
        let kept = Task { await form.deleteAccount() }
        await untilTrue { window.hasModal }
        window.modals.last?.cancel()
        await kept.value
        XCTAssertEqual(window.route, .account(section: "danger"))
        let done = Task { await form.deleteAccount() }
        await confirm(window)
        await done.value
        XCTAssertEqual(window.route, .home)
        XCTAssertNil(Pointers.readPointer())
        do {
            _ = try await api.login(Credentials(username: user.username, password: Self.password))
            XCTFail("the account is still there")
        } catch { XCTAssertEqual((error as? ApiFailure)?.code, "bad_credentials") }
    }

    func testSignOutAndEndedSessions() async throws {
        let (api, user, window, _, shell) = try await signedIn()
        Pointers.writePointer(AccountPointer(username: user.username))
        ThumbnailCache.shared.keep(.init(image: nil, stamp: 1), user.id, "b1")
        await shell.signOut()
        XCTAssertNil(ThumbnailCache.shared.picture(user.id, "b1"))
        XCTAssertEqual(window.route, .home)
        XCTAssertNil(Pointers.readPointer())
        XCTAssertNil(window.leaveHandler)
        guard case .server(let info) = await api.probeSession(5000) else { return XCTFail("no server") }
        XCTAssertNil(info.user)

        // The session ends while the page is open: it says so once, and starts again.
        let (other, _, page, _, open) = try await signedIn(.account(section: "connections"))
        let view = page.viewID
        try await other.logout()
        let model = ConnectionsState(try XCTUnwrap(open.current?.ctx))
        await model.tokens.reload()
        await model.apps.reload()
        XCTAssertNil(model.tokens.error, "no message in the section: the page is leaving")
        XCTAssertEqual(page.toasts.map(\.message), ["Your session has ended. Sign in again."])
        await untilTrue { page.viewID != view }
        XCTAssertEqual(page.route, .account(section: "connections"), "after signing in again the same section opens")
    }

    func testWithoutAUser() async {
        let window = WindowModel(route: .account(section: "ai")), page = AccountPage(window)
        await page.start(Visit(api: client(), startup: .guest(signupAllowed: true)))
        XCTAssertNil(page.shell)
        XCTAssertEqual(window.route, .home)
    }
}

private extension URLResponse { var status: Int { (self as? HTTPURLResponse)?.statusCode ?? 0 } }
