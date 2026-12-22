import Foundation
import Network
import os
import XCTest
@testable import QuickWB

/// The real transport (URLSession) against a small server in this process that misbehaves on purpose.
final class NetTransportTests: XCTestCase {
    private var server: MiniServer!
    private var transport: URLSessionTransport!

    override func setUp() async throws {
        do { server = try await MiniServer() } catch { throw TestSupport.listening(error) }
        transport = .inMemory()
    }

    override func tearDown() async throws {
        transport?.invalidate()
        server?.stop()
    }

    private func request(_ path: String, _ method: String = "GET", _ body: String? = nil) -> URLRequest {
        var r = URLRequest(url: server.base.appending(path: path))
        r.httpMethod = method
        r.httpBody = body.map { Data($0.utf8) }
        return r
    }

    func testStreamedBytesAreNotHeldBack() async throws {
        let sent = OSAllocatedUnfairLock<[ContinuousClock.Instant]>(initialState: [])
        server.handler = { _, c in
            c.send("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream; charset=utf-8\r\ntransfer-encoding: chunked\r\n\r\n")
            for i in 0..<5 {
                try? await Task.sleep(for: .milliseconds(150))
                let text = "data: \(i)\n\n"
                sent.withLock { $0.append(.now) }
                c.send("\(String(text.utf8.count, radix: 16))\r\n\(text)\r\n")
            }
            try? await Task.sleep(for: .seconds(1))
            c.send("0\r\n\r\n")
        }
        let s = try await transport.stream(for: request("live"))
        var pieces: [(String, ContinuousClock.Instant)] = []
        for try await d in s.body { pieces.append((String(decoding: d, as: UTF8.self), .now)) }
        XCTAssertEqual(pieces.map(\.0), (0..<5).map { "data: \($0)\n\n" })
        for (i, at) in sent.withLock({ $0 }).enumerated() { XCTAssertLessThan(pieces[i].1 - at, .milliseconds(140), "piece \(i)") }
    }

    func testOpenStreamsDoNotTakeTheRequestsConnections() async throws {
        server.handler = { r, c in
            guard r.path == "/live" else { return c.answer("ok") }
            c.send("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n5\r\n: hi\n\r\n")
        }
        var streams: [HTTPStream] = []
        for _ in 0..<12 { streams.append(try await transport.stream(for: request("live"))) }
        let start = ContinuousClock.now
        let (data, _) = try await transport.data(for: request("x"))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "ok")
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(1))
        streams.forEach { $0.cancel() }
    }

    func testARequestLostOnAStaleConnectionIsSentAgain() async throws {
        let count = Counter()
        server.handler = { r, c in
            let n = count.next()
            // The second request finds its kept-alive connection closed, as Node does after five idle seconds.
            if n == 2 { return c.close() }
            c.answer("\(n) \(r.method) \(r.body)")
        }
        _ = try await transport.data(for: request("a", "POST", "first"))
        let (data, _) = try await transport.data(for: request("b", "POST", "second"))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "3 POST second")
    }

    func testAConnectionCutOnItsFirstRequestIsAFailure() async throws {
        let count = Counter()
        server.handler = { _, c in
            _ = count.next()
            c.close()
        }
        do {
            _ = try await transport.data(for: request("a", "POST", "x"))
            XCTFail("answered")
        } catch {}
        XCTAssertEqual(count.value, 1, "not sent twice: the server may have acted on it")
    }

    func testABodyThatIsCutOffIsAFailure() async throws {
        server.handler = { _, c in
            c.send("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort")
            c.close()
        }
        do {
            _ = try await transport.data(for: request("a"))
            XCTFail("answered")
        } catch {}
    }

    func testRedirectsStayOnTheServer() async throws {
        let other = try await MiniServer()
        defer { other.stop() }
        let reached = Counter()
        other.handler = { _, c in
            _ = reached.next()
            c.answer("elsewhere")
        }
        let away = other.base.appending(path: "x").absoluteString
        server.handler = { r, c in
            switch r.path {
            case "/away": c.send("HTTP/1.1 302 Found\r\nlocation: \(away)\r\ncontent-length: 0\r\n\r\n")
            case "/here": c.send("HTTP/1.1 302 Found\r\nlocation: /there\r\ncontent-length: 0\r\n\r\n")
            default: c.answer(r.path)
            }
        }
        let (_, refused) = try await transport.data(for: request("away"))
        XCTAssertEqual(refused.statusCode, 302)
        XCTAssertEqual(reached.value, 0)
        let (data, _) = try await transport.data(for: request("here"))
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "/there")
    }

    func testCookiesAreKeptPerJarAndCanBeCleared() async throws {
        server.handler = { r, c in
            c.answer(r.headers["cookie"] ?? "none", "set-cookie: qwb_session=secret; Path=/; HttpOnly; SameSite=Strict; Max-Age=1000\r\n")
        }
        func ask(_ t: URLSessionTransport) async throws -> String { String(decoding: try await t.data(for: request("a")).0, as: UTF8.self) }
        let first = try await ask(transport)
        let second = try await ask(transport)
        XCTAssertEqual([first, second], ["none", "qwb_session=secret"])
        XCTAssertTrue(transport.hasSession(for: server.base))
        // Streams send it too.
        let stream = try await transport.stream(for: request("live"))
        let seen = String(decoding: try await stream.collect(), as: UTF8.self)
        XCTAssertEqual(seen, "qwb_session=secret")
        let other = URLSessionTransport.inMemory()
        defer { other.invalidate() }
        let theirs = try await ask(other)
        XCTAssertEqual(theirs, "none")
        transport.clearSession(for: server.base)
        XCTAssertFalse(transport.hasSession(for: server.base))
        let after = try await ask(transport)
        XCTAssertEqual(after, "none")
    }

    /// The server marks its cookie Secure when it is reached over TLS (sessions.ts setCookie).
    func testTheSecureCookieGoesToHttpsOnly() throws {
        let https = URL(string: "https://board.example.com/")!
        let jar = URLSessionTransport.inMemory()
        defer { jar.invalidate() }
        let set = "qwb_session=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure"
        jar.cookies.setCookies(HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": set], for: https), for: https, mainDocumentURL: nil)
        XCTAssertTrue(jar.hasSession(for: https))
        XCTAssertEqual(jar.cookies.cookies(for: https.appending(path: "api/boards"))?.first?.value, "abc")
        XCTAssertFalse(jar.hasSession(for: URL(string: "http://board.example.com/")!))
        XCTAssertFalse(try XCTUnwrap(jar.cookies.cookies(for: https)?.first).isSessionOnly, "kept across restarts")
    }

    func testCancellingEndsTheRequestAndTheStream() async throws {
        server.handler = { r, c in
            if r.path == "/live" { c.send("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n5\r\n: hi\n\r\n") }
        }
        let transport = transport!
        let never = request("never")
        let start = ContinuousClock.now
        let task = Task { try await transport.data(for: never) }
        try await Task.sleep(for: .milliseconds(80))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("answered")
        } catch {}
        let s = try await transport.stream(for: request("live"))
        s.cancel()
        do { for try await _ in s.body {} } catch {}
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(2))
    }

    /// The whole client over the real transport: a stream of events is read as they come.
    @MainActor
    func testLiveEventsOverURLSession() async throws {
        server.handler = { r, c in
            c.send("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream; charset=utf-8\r\nx-content-type-options: nosniff\r\ntransfer-encoding: chunked\r\n\r\n")
            for i in 1...20 {
                try? await Task.sleep(for: .milliseconds(20))
                let text = "event: saved\ndata: {\"type\":\"saved\",\"seq\":\(i)}\n\n"
                c.send("\(String(text.utf8.count, radix: 16))\r\n\(text)\r\n")
            }
            c.send("0\r\n\r\n")
        }
        let c = LiveRecorder(Api(base: server.base, transport: transport).live, "b1")
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .ended)
        XCTAssertEqual(c.events, (1...20).map { .saved(seq: $0) })
        let gaps = zip(c.times.dropFirst(), c.times).map { $0 - $1 }
        XCTAssertGreaterThan(gaps.filter { $0 > .milliseconds(8) }.count, 12, "one by one, not in a lump: \(gaps)")
    }
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    var value: Int { lock.withLock { n } }
    func next() -> Int { lock.withLock { n += 1; return n } }
}

/// A few lines of HTTP/1.1 on 127.0.0.1: every request goes to `handler`, which writes whatever it likes.
final class MiniServer: @unchecked Sendable {
    struct Request: Sendable {
        let method: String
        let path: String
        let headers: [String: String]
        let body: String
    }

    final class Connection: @unchecked Sendable {
        fileprivate let c: NWConnection
        fileprivate init(_ c: NWConnection) { self.c = c }
        func send(_ text: String) { c.send(content: Data(text.utf8), completion: .contentProcessed { _ in }) }
        func answer(_ text: String, _ headers: String = "") {
            send("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: \(text.utf8.count)\r\n\(headers)\r\n\(text)")
        }
        /// After what was sent.
        func close() { c.send(content: nil, isComplete: true, completion: .contentProcessed { [c] _ in c.cancel() }) }
    }

    let base: URL
    var handler: @Sendable (Request, Connection) async -> Void = { _, c in c.answer("ok") }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "miniserver")

    init() async throws {
        let p = NWParameters.tcp
        p.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: p)
        self.listener = listener
        let accept = Accept()
        let queue = queue
        listener.newConnectionHandler = { accept.server?.accept($0) }
        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let once = Counter()
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: if once.next() == 1 { cont.resume(returning: listener.port?.rawValue ?? 0) }
                case .failed(let e), .waiting(let e): if once.next() == 1 { cont.resume(throwing: e) }
                default: break
                }
            }
            listener.start(queue: queue)
        }
        base = URL(string: "http://127.0.0.1:\(port)/")!
        accept.server = self
    }

    private final class Accept: @unchecked Sendable { weak var server: MiniServer? }

    func stop() { listener.cancel() }

    private func accept(_ c: NWConnection) {
        c.start(queue: queue)
        read(Connection(c), Data())
    }

    private func read(_ c: Connection, _ buffer: Data) {
        var buffer = buffer
        if let r = MiniServer.take(&buffer) {
            let rest = buffer
            Task {
                await self.handler(r, c)
                self.queue.async { self.read(c, rest) }
            }
            return
        }
        c.c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { data, _, done, error in
            guard let data, error == nil else { return }
            if data.isEmpty && done { return }
            self.read(c, buffer + data)
        }
    }

    private static func take(_ buffer: inout Data) -> Request? {
        guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = headers["content-length"].flatMap { Int($0) } ?? 0
        guard buffer.distance(from: end.upperBound, to: buffer.endIndex) >= length else { return nil }
        let bodyEnd = buffer.index(end.upperBound, offsetBy: length)
        let body = String(decoding: buffer[end.upperBound..<bodyEnd], as: UTF8.self)
        buffer = Data(buffer[bodyEnd...])
        let first = lines[0].split(separator: " ")
        guard first.count >= 2 else { return nil }
        return Request(method: String(first[0]), path: String(first[1]), headers: headers, body: body)
    }
}
