import Foundation
import XCTest
@testable import QuickWB

/// The live connection against a made-up server (the 'live connection' part of tests/accountapi.test.ts; what the rooms
/// themselves do is checked against the real server in NetServerTests).
@MainActor
final class NetLiveTests: XCTestCase {
    private static let key = "0123456789abcdef0123456789abcdef"
    private static let you: JSONValue = ["peer": "peer-a", "userId": "u1", "name": "Zoë", "avatar": 0, "color": "#000000", "canEdit": true]
    private static let hello: JSONValue = [
        "type": "hello", "epoch": "é", "seq": 0, "resync": false, "saved": 0, "key": .string(key), "you": you, "peers": [],
    ]

    private func api(_ stream: FakeTransport.Stream) -> (Api, FakeTransport) {
        let t = FakeTransport(live: { $0.httpMethod == "GET" ? stream : nil }) { _ in .json(["seq": 1, "missingAssets": [], "ignored": []]) }
        return (Api(base: NetTest.base, transport: t), t)
    }

    func testEventsArriveInOrderAndTheEndIsReportedOnce() async throws {
        let stream = FakeTransport.Stream()
        let (api, transport) = api(stream)
        let c = LiveRecorder(api.live, "b 1", peer: "peer-a", epoch: "e/1", seq: 7, key: Self.key)
        stream.send(event: Self.hello)
        await c.wait(1)
        XCTAssertEqual(c.hello?.you.name, "Zoë")
        let r = try XCTUnwrap(transport.requests.first)
        XCTAssertEqual(r.url?.absoluteString, "http://host/sub/api/boards/b%201/live?peer=peer-a&epoch=e%2F1&seq=7")
        XCTAssertEqual(r.header("accept"), "text/event-stream")
        XCTAssertEqual(r.header(Contract.liveKeyHeader), Self.key)
        for i in 1...200 { stream.send(event: ["type": "saved", "seq": JSONValue(i)]) }
        stream.send(event: ["type": "bye"])
        stream.end()
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .ended)
        XCTAssertEqual(c.events.dropFirst(), (1...200).map { LiveEvent.saved(seq: $0) } + [.bye])
        XCTAssertEqual(c.closes, [.ended])
    }

    func testAMalformedKeyIsNotSent() async {
        let stream = FakeTransport.Stream()
        let (api, transport) = api(stream)
        let c = LiveRecorder(api.live, "b1", key: "short")
        stream.end()
        _ = await c.conn.closed
        XCTAssertNil(transport.requests.first?.header(Contract.liveKeyHeader))
    }

    func testPostsCarryTheKeyInAHeaderOnly() async throws {
        let (api, transport) = api(FakeTransport.Stream())
        let batch = LiveBatch(id: "batch1", peer: "peer-a", epoch: "e", ops: [.put(el: ["id": "r1", "type": "rect"], after: .top)], assetIds: ["img"])
        let ack = try await api.live.sendOps("b1", batch, Self.key)
        XCTAssertEqual(ack, LiveAck(seq: 1))
        let r = transport.requests[0]
        XCTAssertEqual(r.header(Contract.liveKeyHeader), Self.key)
        XCTAssertEqual(r.json, batch.json)
        XCTAssertFalse(String(decoding: r.httpBody!, as: UTF8.self).contains(Self.key))
        XCTAssertFalse(r.url!.absoluteString.contains(Self.key))
    }

    func testBytesSplitAnywhereEvenInsideACharacter() async {
        let stream = FakeTransport.Stream()
        let (api, _) = api(stream)
        let c = LiveRecorder(api.live, "b1")
        let text = ": hi\n\nevent: hello\ndata: \(Self.hello.jsonString())\n\nevent: meta\ndata: {\"type\":\"meta\",\ndata: \"name\":\"Ünïcode\"}\n\n"
        let bytes = Data(text.utf8)
        for i in stride(from: 0, to: bytes.count, by: 3) { stream.send(bytes.subdata(in: i..<min(bytes.count, i + 3))) }
        stream.end()
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .ended)
        XCTAssertEqual(c.events.count, 2)
        XCTAssertEqual(c.hello?.epoch, "é")
        XCTAssertEqual(c.events.last, .meta(name: "Ünïcode"))
    }

    func testAFrameThatBreaksTheContractEndsTheStreamAfterTheOnesBeforeIt() async {
        let stream = FakeTransport.Stream()
        let (api, _) = api(stream)
        let c = LiveRecorder(api.live, "b1")
        stream.send("event: future\ndata: {\"type\":\"future\"}\n\n: ping\n\nevent: saved\ndata: {\"seq\":1}\n\nevent: ops\ndata: {\"type\":\"ops\",\"seq\":\"x\"}\n\nevent: saved\ndata: {\"seq\":2}\n\n")
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .failed(.badResponse(200)))
        XCTAssertEqual(c.events, [.saved(seq: 1)])
        XCTAssertTrue(stream.cancelled)
    }

    /// The web app's parser has no limit, so the server passes such an element on: it must not end the stream here.
    func testAnElementNestedVeryDeeplyDoesNotEndTheStream() async {
        let stream = FakeTransport.Stream()
        let (api, _) = api(stream)
        let c = LiveRecorder(api.live, "b1")
        let deep = String(repeating: "[", count: 300_000) + String(repeating: "]", count: 300_000)
        stream.send("event: ops\ndata: {\"type\":\"ops\",\"seq\":1,\"from\":\"p\",\"ops\":[{\"t\":\"put\",\"el\":{\"id\":\"a\",\"type\":\"rect\",\"x\":4,\"odd\":\(deep)}}]}\n\n")
        stream.send(event: ["type": "saved", "seq": 1])
        stream.end()
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .ended)
        guard case .ops(1, "p", let ops)? = c.events.first, case .put(let el, _)? = ops.first else { return XCTFail("\(c.events.count) events") }
        XCTAssertEqual(el["x"], 4)
        XCTAssertEqual(c.events.last, .saved(seq: 1))
    }

    func testRefusedConnectionsAndAnswersThatAreNoStream() async {
        func close(_ answer: @escaping @Sendable (URLRequest) async throws -> FakeTransport.Answer) async -> LiveCloseReason {
            await LiveRecorder(Api(base: NetTest.base, transport: FakeTransport(answer)).live, "b1").conn.closed
        }
        let gone = await close { _ in .json(["error": ["code": "not_found", "message": "Not found."]], 404) }
        XCTAssertEqual(gone, .failed(ApiFailure(404, "not_found", "Not found.")))
        let page = await close { _ in .json(["hello": 1]) }
        XCTAssertEqual(page, .failed(.badResponse(200)))
        let offline = await close { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertEqual(offline, .failed(.network))
    }

    func testABrokenStreamIsAFailureAndAQuietOneToo() async {
        let broken = FakeTransport.Stream()
        let c = LiveRecorder(api(broken).0.live, "b1")
        broken.send(event: Self.hello)
        await c.wait(1)
        broken.fail()
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .failed(.network))

        let quiet = FakeTransport.Stream()
        let q = LiveRecorder(api(quiet).0.live, "b1", idleMs: 60)
        // Comments keep it alive.
        for _ in 0..<6 {
            quiet.send(": ping\n\n")
            try? await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(q.closes, [])
        let why = await q.conn.closed
        XCTAssertEqual(why, .failed(ApiFailure(0, "network", "The live connection went quiet.")))
        XCTAssertTrue(quiet.cancelled)
    }

    func testClosingStopsItAtOnce() async {
        let stream = FakeTransport.Stream()
        let (api, _) = api(stream)
        let c = LiveRecorder(api.live, "b1")
        c.onEvent = { if $0 == .saved(seq: 2) { c.conn.close() } }
        stream.send((1...5).map { "event: saved\ndata: {\"seq\":\($0)}\n\n" }.joined())
        let reason = await c.conn.closed
        XCTAssertEqual(reason, .aborted)
        XCTAssertEqual(c.events, [.saved(seq: 1), .saved(seq: 2)], "nothing comes after close()")
        XCTAssertEqual(c.closes, [.aborted])
        XCTAssertTrue(stream.cancelled)
        // Also before it started.
        let early = LiveRecorder(api.live, "b1")
        early.conn.close()
        let at = await early.conn.closed
        XCTAssertEqual(at, .aborted)
        XCTAssertEqual(early.events, [])
    }

    func testABusyMainActorDoesNotMakeTheStreamQuiet() async {
        let stream = FakeTransport.Stream()
        let c = LiveRecorder(api(stream).0.live, "b1", idleMs: 80)
        c.onEvent = { if $0 == .saved(seq: 1) { Thread.sleep(forTimeInterval: 0.3) } }
        stream.send(event: ["type": "saved", "seq": 1])
        await c.wait(1)
        stream.send(event: ["type": "saved", "seq": 2])
        await c.wait(2)
        XCTAssertEqual(c.closes, [])
        c.conn.close()
        _ = await c.conn.closed
    }
}

/// Connects and collects what arrives.
@MainActor
final class LiveRecorder {
    private(set) var events: [LiveEvent] = []
    private(set) var closes: [LiveCloseReason] = []
    private(set) var conn: (any LiveConnection)!
    /// When each event came.
    private(set) var times: [ContinuousClock.Instant] = []
    var onEvent: ((LiveEvent) -> Void)?

    init(
        _ live: any LiveClient, _ boardId: String, peer: String = "peer-a", epoch: String = "e", seq: Int = 0, key: String? = nil,
        idleMs: Double = LiveEvents.idleMs
    ) {
        conn = live.connect(
            boardId,
            LiveConnectOptions(
                peer: peer, epoch: epoch, seq: seq, key: key, idleMs: idleMs,
                onEvent: { [weak self] e in
                    guard let self else { return }
                    events.append(e)
                    times.append(.now)
                    onEvent?(e)
                },
                onClose: { [weak self] r in self?.closes.append(r) }))
    }

    var hello: LiveHello? {
        for case .hello(let h) in events { return h }
        return nil
    }

    /// Until `n` events came (or the stream is over, or ten seconds passed).
    func wait(_ n: Int) async { await wait { $0.events.count >= n } }

    func wait(_ until: (LiveRecorder) -> Bool) async {
        let end = ContinuousClock.now + .seconds(10)
        while !until(self), closes.isEmpty, ContinuousClock.now < end { try? await Task.sleep(for: .milliseconds(2)) }
    }
}
