import Foundation
import XCTest
@testable import QuickWB

/// A fake QuickWB server for the sync tests, after tests/accounthelpers.ts: boards, their files and live rooms whose
/// event streams a test can drive. Everything runs on the main actor, so runs repeat exactly.
@MainActor
final class FakeServer {
    struct Call {
        var method: String
        var path: String
        /// The peer key it carried.
        var key: String?
        var batch: LiveBatch?
        var save: JSONValue?
        var name: String { "\(method) \(path)" }
    }

    struct FakeUser { var id: String; var name: String }

    final class Board {
        let id: String
        var name: String
        var version = 0
        var updatedAt = 1.0
        var data: BoardData?
        var assets = OrderedMap<Asset>()
        var ownerId = "u1"
        var members: [String: BoardRole] = [:]
        var shared = false
        var epoch: String
        var seq = 0
        var log: [Entry] = []
        var room: LiveDoc?
        var savedSeq = 0
        /// The newest batch of each peer, as the real rooms keep it.
        var acks: [String: (batch: String, ack: LiveAck)] = [:]
        init(_ id: String) {
            self.id = id
            name = id
            epoch = "e-\(id)"
        }
        var stored: [JSONValue] { data?.document["elements"]?.arrayValue ?? [] }
        var isShared: Bool { shared || !members.isEmpty }
    }

    struct Entry {
        var seq: Int
        var from: String
        var ops: [LiveOp]
        /// Set for a posted batch: its sender gets 'ack' in a replay.
        var batch: String?
        var ignored: [String]
    }

    /// What to do instead of the normal answer.
    enum Fault {
        case status(Int, String)
        case network
        /// The server does it, the answer never arrives.
        case lostAnswer
    }

    final class Stream {
        let boardId: String
        let peer: String
        let epoch: String
        let seq: Int
        let who: String
        let key: String
        /// The server's side is over.
        private(set) var closed = false
        /// While true, what the server writes waits in `pending` until deliver() (a slow network).
        var held = false
        private(set) var pending: [LiveEvent?] = []
        private let options: LiveConnectOptions?
        private let onClose: () -> Void
        private var outbox: [Item] = []
        private var draining = false
        private var over: LiveCloseReason?
        private var waiting: [CheckedContinuation<LiveCloseReason, Never>] = []
        private enum Item { case event(LiveEvent), close(LiveCloseReason) }

        init(_ boardId: String, _ options: LiveConnectOptions, who: String, key: String, listening: Bool = true, onClose: @escaping () -> Void) {
            self.boardId = boardId
            peer = options.peer
            epoch = options.epoch
            seq = options.seq
            self.who = who
            self.key = key
            self.options = listening ? options : nil
            self.onClose = onClose
        }

        func send(_ event: LiveEvent) {
            if closed { return }
            if held { pending.append(event) } else { put(.event(event)) }
        }

        /// Passes on up to `n` held writes (an end of the stream counts as one); returns how many.
        @discardableResult
        func deliver(_ n: Int = .max) -> Int {
            var k = 0
            while k < n, !pending.isEmpty, !closed {
                k += 1
                if let event = pending.removeFirst() { put(.event(event)) } else { close(.ended) }
            }
            return k
        }

        /// Ends the stream after what is still held.
        func end() {
            if closed { return }
            if held { pending.append(nil) } else { close(.ended) }
        }

        func error() { fail(.failed(.network)) }

        /// Over at once: what was on its way is lost.
        func fail(_ reason: LiveCloseReason) {
            outbox.removeAll()
            close(reason)
        }

        private func close(_ reason: LiveCloseReason) {
            if closed { return }
            closed = true
            put(.close(reason))
            onClose()
        }

        private func put(_ item: Item) {
            outbox.append(item)
            if draining { return }
            draining = true
            Task { @MainActor in
                draining = false
                while !outbox.isEmpty {
                    switch outbox.removeFirst() {
                    case .event(let event): if over == nil { options?.onEvent(event) }
                    case .close(let reason):
                        if over != nil { break }
                        over = reason
                        options?.onClose(reason)
                        for w in waiting { w.resume(returning: reason) }
                    }
                }
            }
        }

        var closedReason: LiveCloseReason {
            get async {
                if let over { return over }
                return await withCheckedContinuation { waiting.append($0) }
            }
        }
    }

    /// A stream as its client holds it.
    final class Connection: LiveConnection, @unchecked Sendable {
        private let stream: Stream
        init(_ stream: Stream) { self.stream = stream }
        func close() { MainActor.assumeIsolated { stream.fail(.aborted) } }
        var closed: LiveCloseReason { get async { await stream.closedReason } }
    }

    /// A client of this server. `wrap` may delay or drop what it asks and hears (the convergence test).
    final class Client: LiveSyncApi, BoardApi, LiveClient, @unchecked Sendable {
        typealias Wrap = @MainActor (_ name: String, _ call: @escaping @MainActor () async throws -> any Sendable) async throws -> any Sendable
        let server: FakeServer
        @MainActor var wrap: Wrap?
        /// Told of every batch before it is posted.
        @MainActor var onBatch: ((LiveBatch) -> Void)?
        init(_ server: FakeServer) { self.server = server }

        @MainActor
        private func ask<T: Sendable>(_ call: Call, _ answer: @escaping @MainActor () throws -> T) async throws -> T {
            let server = server
            guard let wrap else { return try await server.request(call, answer) }
            return try await wrap(call.name) { try await server.request(call, answer) } as! T
        }

        var live: any LiveClient { self }
        @MainActor func listBoards() async throws -> [BoardMeta] { try await ask(Call(method: "GET", path: "boards")) { self.server.metas() } }
        @MainActor func createBoard(_ name: String, _ orgId: String?) async throws -> BoardMeta {
            try await ask(Call(method: "POST", path: "boards")) { self.server.create(name) }
        }
        @MainActor func deleteBoard(_ id: String) async throws { try await ask(Call(method: "DELETE", path: "boards/\(id)")) { try self.server.delete(id) } }
        @MainActor func getBoard(_ id: String) async throws -> BoardRecord {
            try await ask(Call(method: "GET", path: "boards/\(id)")) { try self.server.record(id) }
        }
        @MainActor func saveBoard(_ id: String, _ body: Data) async throws -> BoardSaved {
            let save = try JSONValue(parsing: body)
            return try await ask(Call(method: "PUT", path: "boards/\(id)", save: save)) { try self.server.save(id, save) }
        }
        @MainActor func putAsset(_ boardId: String, _ assetId: String, _ asset: Asset) async throws {
            try await ask(Call(method: "PUT", path: "boards/\(boardId)/assets/\(assetId)")) { try self.server.put(boardId, assetId, asset) }
        }
        @MainActor func getAsset(_ boardId: String, _ assetId: String) async throws -> Data {
            try await ask(Call(method: "GET", path: "boards/\(boardId)/assets/\(assetId)")) {
                guard let asset = try self.server.reach(boardId).assets[assetId] else { throw FakeServer.error(404, "not_found") }
                return asset.data
            }
        }
        @MainActor func sendOps(_ boardId: String, _ batch: LiveBatch, _ key: String) async throws -> LiveAck {
            onBatch?(batch)
            return try await ask(Call(method: "POST", path: "boards/\(boardId)/live/ops", key: key, batch: batch)) { try self.server.ops(boardId, batch, key) }
        }
        @MainActor func sendPresence(_ boardId: String, _ presence: LivePresence, _ key: String) async throws {
            try await ask(Call(method: "POST", path: "boards/\(boardId)/live/presence", key: key)) { try self.server.present(boardId, presence, key) }
        }
        func connect(_ boardId: String, _ options: LiveConnectOptions) -> any LiveConnection {
            MainActor.assumeIsolated {
                let link = Link(options)
                Task { @MainActor in
                    do {
                        _ = try await ask(Call(method: "GET", path: "boards/\(boardId)/live", key: options.key)) {
                            if link.over { throw ApiFailure.network }
                            link.stream = try self.server.stream(boardId, options)
                        }
                        // The answer was lost, but the server holds a stream.
                    } catch {
                        link.stream?.fail(.failed(.network))
                        link.finish(.failed(error as? ApiFailure ?? .network))
                    }
                }
                return link
            }
        }
    }

    /// A connection that may not be open yet.
    final class Link: LiveConnection, @unchecked Sendable {
        private let options: LiveConnectOptions
        var stream: Stream?
        private(set) var over = false
        init(_ options: LiveConnectOptions) { self.options = options }
        @MainActor func finish(_ reason: LiveCloseReason) {
            if over || stream != nil { return }
            over = true
            options.onClose(reason)
        }
        func close() {
            MainActor.assumeIsolated {
                if let stream { return stream.fail(.aborted) }
                Task { @MainActor in finish(.aborted) }
            }
        }
        var closed: LiveCloseReason { get async { .aborted } }
    }

    private(set) var calls: [Call] = []
    var users = ["u1": FakeUser(id: "u1", name: "alice")]
    var boards: [String: Board] = [:]
    private(set) var streams: [Stream] = []
    /// Accepted batches and presence posts, in order.
    private(set) var batches: [LiveBatch] = []
    private(set) var presence: [LivePresence] = []
    /// Save a room (and send 'saved') right after every batch; when false, tests call saveRoom().
    var liveAutoSave = true
    /// Batches a room keeps for replay.
    var liveLogLimit = 1000
    /// Largest board (JSON bytes of its elements) a batch may grow it to; nil = no limit.
    var liveMaxChars: Int?
    /// New live streams start held.
    var holdStreams = false
    /// The signed-in user; nil: signed out.
    var user: String? = "u1"
    private(set) var maxInFlight = 0
    private(set) var inFlight = 0
    /// Requests that wait for release().
    private(set) var waiting = 0
    private var faults: [(match: String, fault: Fault)] = []
    private var held: (match: String, gate: Gate)?
    private var heldAnswer: (match: String, gate: Gate)?
    private var made = 0
    private var created = 0
    private var keys = 0
    private var time = 1_000_000.0
    private(set) lazy var api = client()

    @MainActor final class Gate {
        /// Requests that were released and do not run again yet: on a busy Mac that takes a while, and settle() waits for it.
        fileprivate static var released = 0
        private var open = false
        private var waiting: [CheckedContinuation<Void, Never>] = []
        func release() {
            open = true
            Gate.released += waiting.count
            for w in waiting { w.resume() }
            waiting = []
        }
        func wait() async {
            if open { return }
            await withCheckedContinuation { waiting.append($0) }
            Gate.released -= 1
        }
    }

    func client() -> Client { Client(self) }

    @discardableResult
    func addBoard(_ id: String, _ elements: [JSONValue]? = nil, shared: Bool = false) -> Board {
        let board = Board(id)
        board.shared = shared
        if let elements { board.data = BoardData(document: ["elements": .array(elements)], prefs: [:], theme: "light") }
        boards[id] = board
        return board
    }

    func fail(_ match: String, _ faults: Fault...) { for fault in faults { self.faults.append((match, fault)) } }

    /// The next request that matches waits until release().
    func hold(_ match: String) -> Gate {
        let gate = Gate()
        held = (match, gate)
        return gate
    }

    /// The next request that matches is carried out at once, but its answer waits until release().
    func holdAnswer(_ match: String) -> Gate {
        let gate = Gate()
        heldAnswer = (match, gate)
        return gate
    }

    func log() -> [String] { calls.map(\.name) }

    func open(_ boardId: String) -> [Stream] { streams.filter { !$0.closed && $0.boardId == boardId } }

    /// The connection of `peer` breaks on the client's side only: the server still holds a stream of that peer.
    func strand(_ boardId: String, _ peer: String) {
        guard let s = open(boardId).first(where: { $0.peer == peer }) else { return XCTFail("no open stream of \(peer)") }
        let options = LiveConnectOptions(peer: peer, epoch: s.epoch, seq: s.seq, onEvent: { _ in }, onClose: { _ in })
        streams.append(Stream(boardId, options, who: s.who, key: s.key, listening: false, onClose: {}))
        s.error()
    }

    func broadcast(_ boardId: String, _ event: LiveEvent, except: String? = nil) { for s in open(boardId) where s.peer != except { s.send(event) } }

    /// A batch made on the server (as MCP does): applied, logged and relayed to everyone.
    func remoteOps(_ boardId: String, _ ops: [LiveOp], from: String = "other-peer") {
        let board = boards[boardId]!
        let entry = accept(board, ops, from)
        broadcast(boardId, .ops(seq: entry.seq, from: from, ops: ops), except: from)
        if liveAutoSave { saveRoom(boardId) }
    }

    /// The open room's elements (or the stored ones), bottom to top.
    func roomElements(_ boardId: String) -> [JSONValue] {
        guard let board = boards[boardId] else { return [] }
        return board.room.map { LiveOps.docElements($0).map(JSONValue.object) } ?? board.stored
    }

    func saveRoom(_ boardId: String) {
        guard let board = boards[boardId], board.room != nil else { return }
        board.data = withRoom(board)
        board.savedSeq = board.seq
        board.version += 1
        board.updatedAt = now()
        broadcast(boardId, .saved(seq: board.seq))
    }

    private func withRoom(_ board: Board) -> BoardData? {
        guard board.room != nil else { return board.data }
        var data = board.data ?? BoardData(document: [:], prefs: .null, theme: .null)
        var document = data.document.objectValue ?? [:]
        document["elements"] = .array(roomElements(board.id))
        data.document = .object(document)
        return data
    }

    enum Restart: CaseIterable {
        /// Saved first: the next room continues the epoch and sequence numbers (no replay log).
        case `continue`
        /// Saved first, but in a new epoch.
        case newEpoch
        /// Crashed: what was not saved is gone, and a new epoch starts.
        case lose
    }

    func restartRoom(_ boardId: String, _ how: Restart = .newEpoch) {
        let board = boards[boardId]!
        if how != .lose { saveRoom(boardId) }
        for s in open(boardId) {
            s.send(.bye)
            s.end()
        }
        board.room = nil
        board.log = []
        board.acks = [:]
        if how == .continue { return }
        newEpoch(board)
    }

    private func newEpoch(_ board: Board) {
        made += 1
        board.epoch = "e-\(board.id)-\(made)"
        board.seq = 0
        board.savedSeq = 0
    }

    /// Ends the streams of a user whose access changed.
    func drop(_ boardId: String, _ userId: String, _ change: LiveAccessChange) {
        for s in open(boardId) where s.who == userId {
            s.send(.access(change: change))
            s.end()
        }
    }

    func rename(_ boardId: String, _ name: String) {
        boards[boardId]?.name = name
        broadcast(boardId, .meta(name: name))
    }

    static func error(_ status: Int, _ code: String) -> ApiFailure { ApiFailure(status, code, code) }

    private func now() -> Double {
        time += 1
        return time
    }

    // MARK: Requests

    fileprivate func request<T>(_ call: Call, _ answer: @MainActor () throws -> T) async throws -> T {
        calls.append(call)
        inFlight += 1
        maxInFlight = max(maxInFlight, inFlight)
        defer { inFlight -= 1 }
        if let held, call.name.hasPrefix(held.match) {
            self.held = nil
            waiting += 1
            await held.gate.wait()
            waiting -= 1
        } else {
            await Task.yield()
        }
        let i = faults.firstIndex { call.name.hasPrefix($0.match) }
        switch i.map({ faults.remove(at: $0).fault }) {
        case .network: throw ApiFailure.network
        case .lostAnswer:
            _ = try? answer()
            throw ApiFailure.network
        case .status(let status, let code): throw FakeServer.error(status, code)
        case nil:
            let result = try answer()
            if let late = heldAnswer, call.name.hasPrefix(late.match) {
                heldAnswer = nil
                await late.gate.wait()
            }
            return result
        }
    }

    private func access(_ board: Board, _ who: String) -> BoardAccessInfo? {
        if board.ownerId == who { return BoardAccessInfo(role: .owner, manage: true, via: .owner) }
        return board.members[who].map { BoardAccessInfo(role: $0, manage: false, via: .member) }
    }

    fileprivate func reach(_ id: String) throws -> Board {
        guard let user else { throw FakeServer.error(401, "unauthenticated") }
        guard let board = boards[id], access(board, user) != nil else { throw FakeServer.error(404, "not_found") }
        return board
    }

    private func meta(_ b: Board) -> BoardMeta {
        BoardMeta(
            id: b.id, name: b.name, updatedAt: b.updatedAt, version: b.version, access: access(b, user ?? "")!,
            owner: PublicUser(id: b.ownerId, username: users[b.ownerId]?.name ?? "", displayName: "", avatar: 0), org: nil, shared: b.isShared,
            withOthers: !b.members.isEmpty)
    }

    func metas() -> [BoardMeta] { boards.values.filter { access($0, user ?? "") != nil }.sorted { $0.id < $1.id }.map(meta) }

    fileprivate func create(_ name: String) -> BoardMeta {
        created += 1
        let board = addBoard("new\(created)")
        board.name = name
        board.ownerId = user ?? "u1"
        board.updatedAt = now()
        return meta(board)
    }

    fileprivate func delete(_ id: String) throws {
        _ = try reach(id)
        boards[id] = nil
    }

    fileprivate func record(_ id: String) throws -> BoardRecord {
        let b = try reach(id)
        return BoardRecord(
            meta: meta(b), data: withRoom(b), assets: b.assets.map { AssetMeta(id: $0.key, name: $0.value.name, mime: $0.value.mime, size: Double($0.value.data.count)) },
            live: b.isShared ? LiveInfo(epoch: b.epoch, seq: b.seq) : nil)
    }

    fileprivate func put(_ boardId: String, _ assetId: String, _ asset: Asset) throws {
        let board = try reach(boardId)
        if access(board, user ?? "")?.role == .viewer { throw FakeServer.error(403, "read_only") }
        board.assets[assetId] = asset
        if board.room != nil, roomElements(boardId).contains(where: { $0["assetId"]?.stringValue == assetId }) { broadcast(boardId, .asset(id: assetId)) }
    }

    fileprivate func save(_ id: String, _ save: JSONValue) throws -> BoardSaved {
        let board = try reach(id)
        if access(board, user ?? "")?.role == .viewer { throw FakeServer.error(403, "read_only") }
        if board.isShared || board.room != nil || !open(id).isEmpty { throw FakeServer.error(409, "shared") }
        guard save["version"]?.intValue == board.version else { throw ApiFailure(409, "conflict", "conflict", board.version) }
        let ids = save["assetIds"]?.arrayValue?.compactMap(\.stringValue) ?? []
        board.version += 1
        board.updatedAt += 1
        let data = save["data"]!
        board.data = BoardData(document: data["document"] ?? .null, prefs: data["prefs"] ?? .null, theme: data["theme"] ?? .null)
        newEpoch(board)
        for (id, _) in board.assets where !ids.contains(id) { board.assets[id] = nil }
        return BoardSaved(version: board.version, updatedAt: board.updatedAt, missingAssets: ids.filter { !board.assets.has($0) })
    }

    // MARK: Live

    private func peer(_ s: Stream) -> LivePeer {
        let role = boards[s.boardId].flatMap { access($0, s.who)?.role }
        return LivePeer(peer: s.peer, userId: s.who, name: users[s.who]?.name ?? "Guest", color: "#3366cc", canEdit: role != nil && role != .viewer)
    }

    @discardableResult
    private func openRoom(_ board: Board) -> LiveDoc {
        let room = board.room ?? LiveOps.docFrom(board.stored)
        board.room = room
        return room
    }

    /// Posts: the stream of `peer` must be the caller's and carry the request's key.
    private func holder(_ boardId: String, _ peer: String, _ key: String) throws {
        let mine = open(boardId).filter { $0.peer == peer && $0.who == user }
        if mine.isEmpty { throw FakeServer.error(409, "unknown_peer") }
        if !mine.contains(where: { $0.key == key }) { throw FakeServer.error(409, "peer_taken") }
    }

    fileprivate func stream(_ boardId: String, _ options: LiveConnectOptions) throws -> Stream {
        let board = try reach(boardId)
        let who = user!
        let taken = open(boardId).filter { $0.peer == options.peer }
        if taken.contains(where: { $0.who != who || $0.key != options.key }) { throw FakeServer.error(409, "peer_taken") }
        keys += 1
        let made = String(keys, radix: 16)
        let key = taken.first?.key ?? options.key ?? String(repeating: "0", count: 32 - made.count) + made
        for old in taken {
            old.send(.bye)
            old.end()
        }
        let peerId = options.peer
        let stream = Stream(boardId, options, who: who, key: key) { [weak self] in
            guard let self, !self.open(boardId).contains(where: { $0.peer == peerId }) else { return }
            self.broadcast(boardId, .leave(peer: peerId), except: peerId)
        }
        stream.held = holdStreams
        let others = open(boardId).filter { $0.peer != peerId }
        streams.append(stream)
        openRoom(board)
        let first = board.log.first?.seq ?? board.seq + 1
        let replay = stream.epoch == board.epoch && stream.seq <= board.seq && (stream.seq >= first - 1 || stream.seq == board.seq)
        stream.send(
            .hello(LiveHello(epoch: board.epoch, seq: board.seq, resync: !replay, saved: board.savedSeq, key: key, you: peer(stream), peers: others.map(peer))))
        if replay {
            for e in board.log where e.seq > stream.seq {
                if let batch = e.batch, e.from == stream.peer {
                    stream.send(.ack(seq: e.seq, batch: batch, ignored: e.ignored))
                } else {
                    stream.send(.ops(seq: e.seq, from: e.from, ops: e.ops))
                }
            }
        }
        broadcast(boardId, .join(peer: peer(stream)), except: peerId)
        return stream
    }

    fileprivate func present(_ boardId: String, _ p: LivePresence, _ key: String) throws {
        _ = try reach(boardId)
        try holder(boardId, p.peer, key)
        presence.append(p)
        broadcast(boardId, .presence(peer: p.peer, cursor: p.cursor, selection: p.selection), except: p.peer)
    }

    private func size(_ doc: LiveDoc) -> Int { JSONValue.array(LiveOps.docElements(doc).map(JSONValue.object)).data().count }

    fileprivate func ops(_ boardId: String, _ batch: LiveBatch, _ key: String) throws -> LiveAck {
        let board = try reach(boardId)
        if access(board, user ?? "")?.role == .viewer { throw FakeServer.error(403, "read_only") }
        if batch.epoch != board.epoch { throw FakeServer.error(409, "stale_epoch") }
        try holder(boardId, batch.peer, key)
        if let last = board.acks[batch.peer], last.batch == batch.id { return last.ack }
        // As the real server reads it: through JSON.
        guard let ops = LiveOps.parseOps(batch.json["ops"], Contract.liveMaxOps) else { throw FakeServer.error(400, "invalid") }
        var trial = openRoom(board)
        if let liveMaxChars {
            let before = size(trial)
            LiveOps.applyOps(&trial, ops)
            let after = size(trial)
            if after > before, after > liveMaxChars { throw FakeServer.error(413, "too_large") }
        }
        batches.append(batch)
        let entry = accept(board, ops, batch.peer, batch.id)
        for s in open(boardId) {
            s.send(s.peer == batch.peer ? .ack(seq: entry.seq, batch: batch.id, ignored: entry.ignored) : .ops(seq: entry.seq, from: batch.peer, ops: ops))
        }
        let ack = LiveAck(seq: entry.seq, missingAssets: (batch.assetIds ?? []).filter { !board.assets.has($0) }, ignored: entry.ignored)
        board.acks[batch.peer] = (batch.id, ack)
        if liveAutoSave { saveRoom(boardId) }
        return ack
    }

    private func accept(_ board: Board, _ ops: [LiveOp], _ from: String, _ batch: String? = nil) -> Entry {
        openRoom(board)
        let ignored = LiveOps.applyOps(&board.room!, ops)
        board.seq += 1
        board.updatedAt = now()
        let entry = Entry(seq: board.seq, from: from, ops: ops, batch: batch, ignored: ignored)
        board.log.append(entry)
        if board.log.count > liveLogLimit { board.log.removeFirst(board.log.count - liveLogLimit) }
        return entry
    }
}

/// Timers on a clock that only moves when a test says so.
@MainActor
final class VirtualClock: LiveTimers {
    private(set) var now = 0.0
    private var next = 0
    private var timers: [Int: (at: Double, fn: @MainActor () -> Void)] = [:]

    func setTimeout(_ fn: @escaping @MainActor () -> Void, _ ms: Double) -> Int {
        next += 1
        timers[next] = (now + max(0, ms), fn)
        return next
    }

    func clearTimeout(_ handle: Int) { timers[handle] = nil }

    var pending: Int { timers.count }
    /// When the earliest timer fires, or nil.
    var nextAt: Double? { timers.values.map(\.at).min() }

    /// Runs the earliest timer (moving the clock to it); false when there is none.
    @discardableResult
    func fireNext(_ settled: @MainActor () async -> Void = { await settle() }) async -> Bool {
        guard let (id, timer) = timers.min(by: { ($0.value.at, $0.key) < ($1.value.at, $1.key) }) else { return false }
        timers[id] = nil
        now = max(now, timer.at)
        timer.fn()
        await settled()
        return true
    }

    /// Moves the clock forward, running every timer that falls due on the way.
    func advance(_ ms: Double, _ settled: @MainActor () async -> Void = { await settle() }) async {
        let end = now + ms
        while let at = nextAt, at <= end { await fireNext(settled) }
        now = end
        await settled()
    }
}

/// Lets everything waiting on the main actor run (nothing in LiveSync leaves it).
@MainActor
func settle(_ rounds: Int = 3) async {
    while FakeServer.Gate.released > 0 { try? await Task.sleep(for: .microseconds(100)) }
    for _ in 0..<rounds * 12 { await Task.yield() }
}

/// A board opened in one window: its store and its LiveSync.
@MainActor
final class LiveTestClient {
    let store = Store()
    let sync: LiveSync
    private(set) var events: [LiveSyncEvent] = []
    private(set) var statuses: [SyncStatus] = []

    init(_ boardId: String, _ api: FakeServer.Client, _ clock: VirtualClock, _ change: (inout LiveSync.Options) -> Void = { _ in }) async throws {
        let record = try await api.getBoard(boardId)
        final class Box { weak var client: LiveTestClient? }
        let box = Box()
        var options = LiveSync.Options(api: api, store: store, boardId: boardId, initial: record, canEdit: record.meta.access.role != .viewer)
        options.timers = clock
        options.now = { MainActor.assumeIsolated { clock.now } }
        options.onStatus = { status, _ in box.client?.statuses.append(status) }
        change(&options)
        store.loadDocument(DocumentData(elements: LiveSync.elementsOf(record.data).compactMap(options.sanitise), camera: nil))
        sync = LiveSync(options)
        box.client = self
        sync.subscribe { [weak self] event in self?.events.append(event) }
    }

    func el(_ id: String) -> WBElement? { store.elements.element(id) }
    var ids: [String] { store.elements.map(\.id) }

    func add(_ els: WBElement...) {
        store.addElements(els)
        store.commit()
    }

    func update(_ id: String, commit: Bool = true, _ change: (inout ElementData) -> Void) {
        guard let el = el(id) else { return XCTFail("no element \(id)") }
        store.updateElements([el.with(change)])
        if commit { store.commit() }
    }

    func move(_ id: String, _ x: Double, commit: Bool = true) { update(id, commit: commit) { $0.x = x } }
    func restyle(_ id: String, _ stroke: String) { update(id) { $0.style.stroke = stroke } }
    func remove(_ ids: String...) {
        store.removeElements(ids)
        store.commit()
    }
    func order(_ els: [WBElement]) {
        store.setElements(ElementList(els))
        store.commit()
    }
}
