import Foundation
import XCTest
@testable import QuickWB

/// What tests/accountapi.test.ts checks beyond the golden cases, and what is particular to this client.
final class NetClientTests: XCTestCase {
    private func api(_ linkToken: String? = nil, _ answer: @escaping @Sendable (URLRequest) async throws -> FakeTransport.Answer) -> (Api, FakeTransport) {
        let t = FakeTransport(answer)
        return (Api(base: NetTest.base, transport: t, linkToken: linkToken), t)
    }

    private func failure(_ work: () async throws -> Any) async -> ApiFailure? {
        do {
            _ = try await work()
            return nil
        } catch { return error as? ApiFailure }
    }

    func testProbeTellsAServerFromAPageFromNothing() async {
        let session: JSONValue = ["app": "quickwb", "user": nil, "signupAllowed": true, "signup": "open", "features": ["latex": true]]
        let info = SessionInfo(user: nil, signupAllowed: true, signup: .open, features: ServerFeatures(latex: true))
        let cases: [(FakeTransport.Answer?, Api.SessionProbe)] = [
            (.json(session), .server(info)), (.text("<html>"), .notServer), (.json(["app": "other"]), .notServer), (.text("", 404), .notServer),
            (.text("", 502), .unreachable), (nil, .unreachable),
        ]
        for (answer, want) in cases {
            let (api, _) = api { _ in
                guard let answer else { throw URLError(.cannotConnectToHost) }
                return answer
            }
            let got = await api.probeSession(1000)
            XCTAssertEqual(got, want)
        }
        // An older server, or a broken signup mode.
        let (old, _) = api { _ in .json(["app": "quickwb", "user": nil, "signupAllowed": false, "signup": "maybe"]) }
        let got = await old.probeSession(1000)
        XCTAssertEqual(got, .server(SessionInfo(user: nil, signupAllowed: false, signup: .closed, features: ServerFeatures(latex: false))))
    }

    func testATimeLimitIsNoAnswerAndACancelledCallIsCancelled() async throws {
        let (api, _) = api { _ in
            try await Task.sleep(for: .seconds(30))
            return .empty()
        }
        let start = ContinuousClock.now
        let probe = await api.probeSession(50)
        XCTAssertEqual(probe, .unreachable)
        let e = await failure { try await api.wire.send("GET", "x", timeoutMs: 50) }
        XCTAssertEqual(e, .network)
        let task = Task { try await api.listBoards() }
        try await Task.sleep(for: .milliseconds(50))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("answered")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(5))
    }

    func testTransientFailures() {
        for (status, code, want) in [
            (0, "network", true), (500, "server_error", true), (503, "unavailable", true), (408, "timeout", true), (429, "rate_limited", true),
            (200, "bad_response", true), (401, "unauthenticated", false), (404, "not_found", false), (409, "conflict", false), (413, "quota", false),
        ] {
            XCTAssertEqual(Api.isTransient(ApiFailure(status, code, "")), want, code)
        }
        XCTAssertFalse(Api.isTransient(CancellationError()))
        XCTAssertFalse(Api.isTransient(nil))
    }

    func testGuestsSendTheirLinkOnEveryRequestAndCSRFGoesOnEveryNonGET() async throws {
        let (guest, seen) = api("tok_1") { _ in .empty() }
        try await guest.deleteBoard("b1")
        _ = try await guest.getAsset("b1", "a1")
        try await guest.live.sendPresence("b1", LivePresence(peer: "p1", cursor: nil, selection: []), "0123456789abcdef0123456789abcdef")
        XCTAssertEqual(seen.requests.map { $0.header(Contract.linkHeader) }, ["tok_1", "tok_1", "tok_1"])
        XCTAssertEqual(seen.requests.map { $0.header(Contract.csrfHeader) }, ["1", nil, "1"])
        XCTAssertEqual(seen.requests[2].json, ["peer": "p1", "cursor": nil, "selection": []])
        XCTAssertEqual(guest.linkToken, "tok_1")
        let (plain, bare) = api("") { _ in .empty() }
        try await plain.deleteBoard("b1")
        XCTAssertNil(bare.requests[0].header(Contract.linkHeader))
        XCTAssertNil(plain.linkToken)
        // A pasted "link" cannot smuggle a header in.
        let e = await failure { try await plain.sharing.linkInfo("a\r\nx-evil: 1") }
        XCTAssertEqual(e?.code, "network")
        XCTAssertEqual(bare.requests.count, 1)
    }

    func testAddresses() {
        func at(_ base: String) -> Api { Api(base: URL(string: base)!, transport: FakeTransport { _ in .empty() }) }
        let user = PublicUser(id: "u 1", username: "bob", displayName: "", avatar: 3)
        XCTAssertEqual(at("http://host/sub/").avatarUrl(user)?.absoluteString, "http://host/sub/api/users/u%201/avatar?v=3")
        XCTAssertNil(at("http://host/sub/").avatarUrl(PublicUser(id: "u1", username: "bob", displayName: "", avatar: 0)))
        XCTAssertNil(at("http://host/").avatarUrl(LivePeer(peer: "p", userId: "", avatar: 3)))
        XCTAssertEqual(at("http://host/sub/").sharing.linkUrl("abc_-1"), "http://host/sub/#s/abc_-1")
        XCTAssertEqual(at("https://host").sharing.linkUrl("t"), "https://host/#s/t")
        XCTAssertEqual(at("https://host").mcpUrl.absoluteString, "https://host/api/mcp")
        XCTAssertEqual(at("http://[::1]:4173/index.html").wire.url("boards/a%2Fb").absoluteString, "http://[::1]:4173/api/boards/a%2Fb")
        XCTAssertEqual(at("https://host/").wire.url("boards/\(Wire.seg(".."))/live").absoluteString, "https://host/api/boards/%2E%2E/live")
        XCTAssertEqual(user.shownName, "bob")
    }

    func testABoardWithoutDataIsNew() async throws {
        let owner: JSONValue = ["id": "u1", "username": "bob", "displayName": "", "avatar": 0]
        let meta: JSONValue = [
            "id": "b1", "name": "x", "version": 0, "updatedAt": 1, "access": ["role": "owner", "manage": true, "via": "owner"], "owner": owner, "org": nil,
            "shared": true,
        ]
        let (api, _) = api { _ in .json(["meta": meta, "data": nil, "assets": [], "live": ["epoch": "e", "seq": -1]]) }
        let r = try await api.getBoard("b1")
        XCTAssertNil(r.data)
        XCTAssertNil(r.live)
        XCTAssertNil(r.view)
        // An older server has no word for withOthers: there, live meant other people.
        XCTAssertTrue(r.meta.withOthers)
    }

    func testMcpHowToIsTheServersOwnText() {
        let text = Contract.mcpHowTo("https://h/api/mcp")
        XCTAssertTrue(text.hasPrefix("Connect a coding agent to your boards\n\n1. Make"))
        XCTAssertTrue(text.contains("\n   claude mcp add --transport http quickwb https://h/api/mcp --header \"Authorization: Bearer <your token>\"\n\n"))
    }

    func testAnOversizedFrameIsRefused() throws {
        var parser = SseParser()
        let chunk = Data(("data: " + String(repeating: "x", count: 1 << 20)).utf8)
        try parser.push(chunk) { _ in }
        XCTAssertThrowsError(try { for _ in 0..<9 { try parser.push(chunk) { _ in } } }()) { XCTAssertEqual($0 as? ApiFailure, .badResponse(200)) }
        // Many lines add up too.
        var lines = SseParser()
        XCTAssertThrowsError(try { for _ in 0..<9 { try lines.push(chunk + Data("\n".utf8)) { _ in } } }())
        // Counted in characters, not bytes, like the web app: three-byte characters up to the cap are fine.
        var wide = SseParser()
        var frames = 0
        try wide.push(Data(("data: " + String(repeating: "日", count: 4 << 20) + "\n\n").utf8)) { frames += 1; XCTAssertEqual($0.data.utf16.count, 4 << 20) }
        XCTAssertEqual(frames, 1)
    }
}
