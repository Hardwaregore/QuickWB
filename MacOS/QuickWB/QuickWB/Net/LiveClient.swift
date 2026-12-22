import Foundation

/// Client of live boards (src/account/api-live.ts; wire contract: ProtocolLive.swift): `api.live`. A protocol, so
/// that tests can stand in for the server.
protocol LiveClient: Sendable {
    /// Opens the event stream. Events come on the main actor in the server's order, then exactly one onClose.
    func connect(_ boardId: String, _ options: LiveConnectOptions) -> any LiveConnection
    /// `key`: hello.key of the peer's stream (409 'peer_taken' without the right one).
    func sendOps(_ boardId: String, _ batch: LiveBatch, _ key: String) async throws -> LiveAck
    func sendPresence(_ boardId: String, _ presence: LivePresence, _ key: String) async throws
}

struct LiveConnectOptions: Sendable {
    /// This client's made-up id (Contract.isId), also sent with its posts.
    var peer: String
    /// Where the client stands: BoardRecord.live at first, then the last hello / ops seen.
    var epoch: String
    var seq: Int
    /// The key the last hello of this peer gave, if any: it lets this connect take the peer back while the server
    /// still holds its old stream. Kept in memory only; sent in a header, never in the URL.
    var key: String?
    /// The stream counts as dead after this long without a byte.
    var idleMs: Double
    /// Never called again once close() was called.
    var onEvent: @MainActor @Sendable (LiveEvent) -> Void
    /// Called once, when the stream is over for whatever reason (never from inside connect or close).
    var onClose: @MainActor @Sendable (LiveCloseReason) -> Void

    init(
        peer: String, epoch: String, seq: Int, key: String? = nil, idleMs: Double = LiveEvents.idleMs,
        onEvent: @escaping @MainActor @Sendable (LiveEvent) -> Void, onClose: @escaping @MainActor @Sendable (LiveCloseReason) -> Void
    ) {
        self.peer = peer
        self.epoch = epoch
        self.seq = seq
        self.key = key
        self.idleMs = idleMs
        self.onEvent = onEvent
        self.onClose = onClose
    }
}

enum LiveCloseReason: Equatable, Sendable {
    /// The server ended the stream (after 'bye' or 'access', or a restart): connect again unless told otherwise.
    case ended
    /// The caller ended it.
    case aborted
    /// It could not start (status 403, 404, ...), broke off, went quiet (status 0, code 'network') or sent something
    /// that does not match the contract (code 'bad_response').
    case failed(ApiFailure)
}

protocol LiveConnection: AnyObject, Sendable {
    /// Ends the stream.
    func close()
    /// The reason onClose got, once it is over.
    var closed: LiveCloseReason { get async }
}

/// Reading the frames of the event stream.
enum LiveEvents {
    /// LIVE_IDLE_MS: a little over two pings.
    static let idleMs = (Contract.livePingMs * 2.5).rounded()

    enum Reading: Equatable, Sendable {
        case event(LiveEvent)
        /// A known type that breaks the contract. The stream has to end: a dropped 'ops' frame would leave the client
        /// silently out of step, while reconnecting with (epoch, seq) replays what it missed.
        case broken
        /// A frame this client does not know (or an empty one).
        case skip
    }

    /// Fields a remote 'set' may never carry (LiveOps ignores them too; dropped here so nothing downstream sees them).
    private static let fixed: Set<String> = ["id", "type", "__proto__", "constructor", "prototype"]
    private static let types: Set<String> = [
        "hello", "ops", "ack", "saved", "asset", "join", "leave", "presence", "meta", "access", "bye",
    ]

    /// One operation, or nil.
    static func toLiveOp(_ v: JSONValue) -> LiveOp? {
        guard let op = LiveOp(json: v) else { return nil }
        guard case .set(let id, let props, let unset) = op else { return op }
        let clean = props.keys.contains(where: fixed.contains) ? props.filter { !fixed.contains($0.key) } : props
        return .set(id: id, props: clean, unset: unset?.filter { !fixed.contains($0) })
    }

    static func toLivePeer(_ v: JSONValue?) -> LivePeer? {
        guard case .object(let o)? = v, let peer = id(o["peer"]) else { return nil }
        let name = Wire.cut(Wire.str(o["name"], "Guest"), 200)
        let color = Wire.str(o["color"])
        return LivePeer(
            peer: peer, userId: Wire.str(o["userId"]), name: name.isEmpty ? "Guest" : name, avatar: Wire.avatar(o["avatar"]),
            color: isColor(color) ? color : "#888888", canEdit: o["canEdit"] == .bool(true))
    }

    static func toLiveEvent(_ frame: SseFrame) -> Reading {
        if frame.data.isEmpty { return .skip }
        guard let v = try? JSONValue(parsing: frame.data), case .object(let o) = v else {
            return types.contains(frame.event) ? .broken : .skip
        }
        let type = o["type"]?.stringValue ?? frame.event
        guard types.contains(type) else { return .skip }
        return event(type, o).map(Reading.event) ?? .broken
    }

    private static func event(_ type: String, _ o: JSONObject) -> LiveEvent? {
        switch type {
        case "hello":
            guard let epoch = o["epoch"]?.stringValue, !epoch.isEmpty, let seq = Wire.seq(o["seq"]), let resync = o["resync"]?.boolValue,
                let saved = Wire.seq(o["saved"]), let you = toLivePeer(o["you"]), let peers = Wire.list(o["peers"], toLivePeer),
                let key = o["key"]?.stringValue, Contract.isLiveKey(key)
            else { return nil }
            return .hello(LiveHello(epoch: epoch, seq: seq, resync: resync, saved: saved, key: key, you: you, peers: peers))
        case "ops":
            guard let seq = Wire.seq(o["seq"]), let from = o["from"]?.stringValue, let items = o["ops"]?.arrayValue else { return nil }
            // Every op valid, or none: a batch is applied whole or not at all.
            var ops: [LiveOp] = []
            ops.reserveCapacity(items.count)
            for item in items {
                guard let op = toLiveOp(item) else { return nil }
                ops.append(op)
            }
            return .ops(seq: seq, from: from, ops: ops)
        case "ack":
            guard let seq = Wire.seq(o["seq"]), let batch = id(o["batch"]), o["ignored"]?.arrayValue != nil else { return nil }
            return .ack(seq: seq, batch: batch, ignored: Wire.strings(o["ignored"], Contract.isId))
        case "saved": return Wire.seq(o["seq"]).map { .saved(seq: $0) }
        case "asset": return id(o["id"]).map { .asset(id: $0) }
        case "join": return toLivePeer(o["peer"]).map { .join(peer: $0) }
        case "leave": return id(o["peer"]).map { .leave(peer: $0) }
        case "presence":
            guard let peer = id(o["peer"]), let cursor = toCursor(o["cursor"]) else { return nil }
            let selection = Wire.strings(o["selection"], Contract.isId).prefix(Contract.liveMaxSelection)
            return .presence(peer: peer, cursor: cursor, selection: Array(selection))
        case "meta": return o["name"]?.stringValue.map { .meta(name: Wire.plainName($0)) }
        case "access": return Wire.oneOf(o["change"], LiveAccessChange.self).map { .access(change: $0) }
        default: return .bye
        }
    }

    static func toAck(_ v: JSONValue) -> LiveAck? {
        guard let seq = Wire.seq(v["seq"]) else { return nil }
        return LiveAck(seq: seq, missingAssets: Wire.strings(v["missingAssets"], Contract.isId), ignored: Wire.strings(v["ignored"], Contract.isId))
    }

    private static func id(_ v: JSONValue?) -> String? { v?.stringValue.flatMap { Contract.isId($0) ? $0 : nil } }

    private static func isColor(_ s: String) -> Bool {
        s.utf8.count == 7 && s.utf8.first == 0x23
            && s.utf8.dropFirst().allSatisfy { (0x30...0x39).contains($0) || (0x41...0x46).contains($0) || (0x61...0x66).contains($0) }
    }

    /// .some(nil) for null, nil for anything that is no cursor.
    private static func toCursor(_ v: JSONValue?) -> Point?? {
        if case .null? = v { return .some(nil) }
        guard let a = v?.arrayValue, a.count == 2, let x = a[0].doubleValue, let y = a[1].doubleValue, x.isFinite, y.isFinite else { return nil }
        return .some(Point(x, y))
    }
}

/// The LiveClient over Wire.
struct WireLiveClient: LiveClient {
    let wire: Wire

    func connect(_ boardId: String, _ options: LiveConnectOptions) -> any LiveConnection {
        LiveStream(wire, WireLiveClient.path(boardId), options)
    }

    func sendOps(_ boardId: String, _ batch: LiveBatch, _ key: String) async throws -> LiveAck {
        let a = try await wire.jsonData(
            "POST", WireLiveClient.path(boardId, "/ops"), await WireLiveClient.encode(batch), timeoutMs: Wire.saveTimeoutMs,
            headers: [Contract.liveKeyHeader: key])
        return try Wire.expect(a, LiveEvents.toAck(a.body))
    }

    func sendPresence(_ boardId: String, _ presence: LivePresence, _ key: String) async throws {
        let body: JSONObject = [
            "peer": .string(presence.peer), "cursor": presence.cursor.map { JSONValue([$0.x, $0.y]) } ?? .null,
            "selection": JSONValue(Array(presence.selection.prefix(Contract.liveMaxSelection))),
        ]
        _ = try await wire.json("POST", WireLiveClient.path(boardId, "/presence"), .object(body), headers: [Contract.liveKeyHeader: key])
    }

    private static func path(_ boardId: String, _ rest: String = "") -> String { "boards/\(Wire.seg(boardId))/live\(rest)" }

    @concurrent private static func encode(_ batch: LiveBatch) async -> Data { batch.json.data() }
}

/// One event stream. Reads and parses in the background; the callbacks run on the main actor.
private final class LiveStream: LiveConnection, @unchecked Sendable {
    private struct State {
        var closed = false
        var heard = ContinuousClock.now
        /// Events are being handed over: a busy main actor does not make the stream quiet.
        var delivering = false
    }

    private let lock = NSLock()
    private var state = State()
    private var task: Task<LiveCloseReason, Never>?

    init(_ wire: Wire, _ path: String, _ options: LiveConnectOptions) {
        // Holds this object until onClose was called, so a caller may drop the connection it got.
        let task = Task.detached(priority: .userInitiated) {
            let reason = await self.run(wire, path, options)
            await MainActor.run { options.onClose(reason) }
            return reason
        }
        lock.withLock { self.task = task }
    }

    func close() {
        let task = lock.withLock {
            state.closed = true
            return self.task
        }
        task?.cancel()
    }

    var closed: LiveCloseReason {
        get async { await lock.withLock { task }?.value ?? .aborted }
    }

    private var isClosed: Bool { lock.withLock { state.closed } }

    private func touch(delivering: Bool) {
        lock.withLock {
            state.heard = .now
            state.delivering = delivering
        }
    }

    private func run(_ wire: Wire, _ path: String, _ options: LiveConnectOptions) async -> LiveCloseReason {
        if isClosed { return .aborted }
        touch(delivering: false)
        return await withTaskGroup(of: LiveCloseReason.self) { group in
            group.addTask { await self.read(wire, path, options) }
            group.addTask { await self.watch(.milliseconds(options.idleMs)) }
            let first = await group.next() ?? .aborted
            group.cancelAll()
            return self.isClosed ? .aborted : first
        }
    }

    /// Answers when nothing arrived for `idle`.
    private func watch(_ idle: Duration) async -> LiveCloseReason {
        while true {
            let (heard, delivering) = lock.withLock { (state.heard, state.delivering) }
            let now = ContinuousClock.now
            let due = delivering ? now + idle : heard + idle
            if due <= now { return .failed(ApiFailure(0, "network", "The live connection went quiet.")) }
            do { try await Task.sleep(until: due, clock: .continuous) } catch { return .aborted }
        }
    }

    private func read(_ wire: Wire, _ path: String, _ options: LiveConnectOptions) async -> LiveCloseReason {
        do {
            var headers = ["accept": "text/event-stream", "accept-encoding": "identity"]
            if let key = options.key, Contract.isLiveKey(key) { headers[Contract.liveKeyHeader] = key }
            let query = "?peer=\(Wire.seg(options.peer))&epoch=\(Wire.seg(options.epoch))&seq=\(options.seq)"
            let stream = try await wire.open("GET", path + query, headers: headers)
            defer { stream.cancel() }
            let status = stream.response.statusCode
            let type = stream.response.value(forHTTPHeaderField: "content-type") ?? ""
            guard type.lowercased().hasPrefix("text/event-stream") else { throw ApiFailure.badResponse(status) }
            var parser = SseParser()
            for try await chunk in stream.body {
                touch(delivering: true)
                var events: [LiveEvent] = []
                var failure: Error?
                do {
                    try parser.push(chunk) { frame in
                        switch LiveEvents.toLiveEvent(frame) {
                        case .event(let event): events.append(event)
                        case .skip: break
                        case .broken: throw ApiFailure.badResponse(status)
                        }
                    }
                } catch { failure = error }
                if !events.isEmpty { await deliver(events, options.onEvent) }
                if let failure { throw failure }
                touch(delivering: false)
            }
            return Task.isCancelled ? .aborted : .ended
        } catch {
            if error is CancellationError || Task.isCancelled { return .aborted }
            return .failed(error as? ApiFailure ?? .network)
        }
    }

    @MainActor private func deliver(_ events: [LiveEvent], _ onEvent: @MainActor @Sendable (LiveEvent) -> Void) {
        for event in events {
            if isClosed { return }
            onEvent(event)
        }
    }
}
