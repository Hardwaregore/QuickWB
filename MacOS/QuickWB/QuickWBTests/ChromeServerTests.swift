import Foundation
import XCTest
@testable import QuickWB

/// The server address of the Settings window against a real, throwaway server with the user "alice" (ShellTestSupport.needServer).
@MainActor final class ChromeServerTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare(live: true) }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    func testCheckingAndChanging() async throws {
        try await ShellTestSupport.needServer()
        let app = AppModel.shared, server = app.serverURL, text = server.absoluteString
        let port = try XCTUnwrap(server.port)
        let defaults = TestSupport.settings("setting")
        defaults.set(text, forKey: AppModel.serverKey)
        let choice = ServerChoice(defaults, fixed: false)
        func check(_ address: String) async -> String? {
            choice.address = address
            await choice.check()
            return choice.message
        }
        var said = await check(text)
        XCTAssertEqual(said, "Connected. This is the server in use.")
        said = await check("http://localhost:\(port)")
        XCTAssertEqual(said, "This is a QuickWB server.")
        XCTAssertEqual(choice.next?.absoluteString, "http://localhost:\(port)/")
        said = await check("localhost:\(port)")
        XCTAssertEqual(said, "localhost:\(port) does not answer with https. For a server without it, start the address with http://.")
        said = await check("\(text)nothing/here")
        XCTAssertEqual(said, "127.0.0.1:\(port) answers, but it is not a QuickWB server.")
        said = await check("http://127.0.0.1:9")
        XCTAssertEqual(said, "127.0.0.1:9 does not answer. Check the address and your connection.")

        let transport = try XCTUnwrap(app.api.wire.transport as? URLSessionTransport)
        let user = try await app.api.login(Credentials(username: "alice", password: "correct horse battery"))
        Pointers.writePointer(AccountPointer(username: user.username))
        XCTAssertTrue(transport.hasSession(for: server))
        // The same session as another client has it: it ends on the server too.
        let twin = URLSessionTransport.inMemory()
        for cookie in transport.cookies.cookies(for: server) ?? [] { twin.cookies.setCookie(cookie) }
        let before = try await Api(base: server, transport: twin).session()
        XCTAssertEqual(before.user?.username, "alice")
        await choice.use(URL(string: "http://localhost:\(port)/")!)
        XCTAssertFalse(transport.hasSession(for: server))
        let after = try await Api(base: server, transport: twin).session()
        XCTAssertNil(after.user)
        XCTAssertNil(Pointers.readPointer())
        XCTAssertEqual(choice.chosen?.absoluteString, "http://localhost:\(port)/")
    }
}
