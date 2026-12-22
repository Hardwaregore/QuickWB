import Foundation

/// Wire contract of live boards: server/protocol-live.ts. Read its header (ORDER, RETRIES, CONFLICTS, PEER KEYS,
/// RESYNC, SAVED) before touching the code that uses these types.
extension Contract {
    /// A comment line is sent at least this often, so a dead connection shows.
    static let livePingMs = 20_000.0
    static let liveMaxOps = 2_000
    /// Largest request body of POST .../live/ops (bytes).
    static let liveMaxBatchBytes = 8 * 1024 * 1024
    static let liveMaxPeers = 50
    static let liveMaxSelection = 200
    static let liveMaxStreamsPerPrincipal = 12
    /// Presence is relayed at most this often per peer.
    static let livePresenceMs = 80.0
    /// `from` of operations made by the server itself for an access token (MCP): this prefix + the token's id.
    static let liveMcpPeerPrefix = "mcp-"
    /// Carries hello.key on posts and on a connect that takes its own peer back.
    static let liveKeyHeader = "x-quickwb-live-key"

    /// LIVE_KEY_PATTERN: 32 lowercase hex characters.
    static func isLiveKey(_ s: String) -> Bool {
        s.utf8.count == 32 && s.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    }
}

/// The optional `after` of 'put' and 'move': where the element goes.
enum LiveAfter: Equatable, Sendable {
    /// `after` is absent: on top.
    case top
    /// `after: null`: at the bottom.
    case bottom
    /// Directly above this element (on top when it is unknown).
    case above(String)

    /// nil when the value is no `after` at all.
    init?(json: JSONValue?) {
        switch json {
        case nil: self = .top
        case .some(.null): self = .bottom
        case .some(.string(let id)) where Contract.isId(id): self = .above(id)
        default: return nil
        }
    }
}

/// One change to the board. Elements are raw JSON objects: fields this client does not know must survive.
///   put   add the element, or replace the one with its id (keeping its place)
///   set   shallow-merge `props`; `unset` lists fields to remove; ignored when the element is gone
///   del   remove the element
///   move  put the element directly above `after`; ignored when the element is gone
enum LiveOp: Equatable, Sendable {
    case put(el: JSONObject, after: LiveAfter)
    case set(id: String, props: JSONObject, unset: [String]?)
    case del(id: String)
    case move(id: String, after: LiveAfter)

    /// The id of the element it is about.
    var id: String {
        switch self {
        case .put(let el, _): return el["id"]?.stringValue ?? ""
        case .set(let id, _, _), .del(let id), .move(let id, _): return id
        }
    }

    /// isLiveElement of server/liveops.ts: an object with a valid `id` and a `type`.
    static func isElement(_ v: JSONValue?) -> Bool {
        guard case .object(let o)? = v, let id = o["id"]?.stringValue else { return false }
        return Contract.isId(id) && o["type"]?.stringValue != nil
    }

    /// parseOp of server/liveops.ts: one operation from untrusted JSON, or nil.
    init?(json v: JSONValue) {
        guard case .object(let o) = v, let t = o["t"]?.stringValue else { return nil }
        switch t {
        case "put":
            guard LiveOp.isElement(o["el"]), let el = o["el"]?.objectValue, let after = LiveAfter(json: o["after"]) else { return nil }
            self = .put(el: el, after: after)
        case "set":
            guard let id = o["id"]?.stringValue, Contract.isId(id), let props = o["props"]?.objectValue else { return nil }
            guard let raw = o["unset"] else {
                self = .set(id: id, props: props, unset: nil)
                return
            }
            guard let items = raw.arrayValue else { return nil }
            var unset: [String] = []
            for item in items {
                guard let key = item.stringValue, key.utf16.count <= 64 else { return nil }
                unset.append(key)
            }
            self = .set(id: id, props: props, unset: unset)
        case "del":
            guard let id = o["id"]?.stringValue, Contract.isId(id) else { return nil }
            self = .del(id: id)
        case "move":
            guard let id = o["id"]?.stringValue, Contract.isId(id), let after = LiveAfter(json: o["after"]) else { return nil }
            self = .move(id: id, after: after)
        default: return nil
        }
    }

    /// parseOps of server/liveops.ts: nil when it is not a list, too long, or any entry is malformed.
    static func list(json v: JSONValue?, max: Int) -> [LiveOp]? {
        guard let items = v?.arrayValue, items.count <= max else { return nil }
        var ops: [LiveOp] = []
        ops.reserveCapacity(items.count)
        for item in items {
            guard let op = LiveOp(json: item) else { return nil }
            ops.append(op)
        }
        return ops
    }

    var json: JSONValue {
        func placed(_ o: JSONObject, _ after: LiveAfter) -> JSONValue {
            var o = o
            switch after {
            case .top: break
            case .bottom: o["after"] = .null
            case .above(let id): o["after"] = .string(id)
            }
            return .object(o)
        }
        switch self {
        case .put(let el, let after): return placed(["t": "put", "el": .object(el)], after)
        case .set(let id, let props, let unset):
            var o: JSONObject = ["t": "set", "id": .string(id), "props": .object(props)]
            if let unset { o["unset"] = JSONValue(unset) }
            return .object(o)
        case .del(let id): return .object(["t": "del", "id": .string(id)])
        case .move(let id, let after): return placed(["t": "move", "id": .string(id)], after)
        }
    }
}

struct LiveBatch: Equatable, Sendable {
    /// Made up by the client (Contract.isId), new for every batch, the same when a post is retried.
    var id: String
    var peer: String
    var epoch: String
    var ops: [LiveOp]
    /// Every asset the new / changed elements reference. Upload them BEFORE posting.
    var assetIds: [String]?
    init(id: String, peer: String, epoch: String, ops: [LiveOp], assetIds: [String]? = nil) {
        self.id = id
        self.peer = peer
        self.epoch = epoch
        self.ops = ops
        self.assetIds = assetIds
    }
    var json: JSONValue {
        var o: JSONObject = [
            "id": .string(id), "peer": .string(peer), "epoch": .string(epoch), "ops": .array(ops.map(\.json)),
        ]
        if let assetIds { o["assetIds"] = JSONValue(assetIds) }
        return .object(o)
    }
}

struct LiveAck: Equatable, Sendable {
    var seq: Int
    /// Referenced but not stored: upload them.
    var missingAssets: [String]
    /// Ids whose 'set' / 'move' did nothing because the element is gone.
    var ignored: [String]
    init(seq: Int, missingAssets: [String] = [], ignored: [String] = []) {
        self.seq = seq
        self.missingAssets = missingAssets
        self.ignored = ignored
    }
}

struct LivePresence: Equatable, Sendable {
    var peer: String
    /// World coordinates of the pointer, or nil when it left the board.
    var cursor: Point?
    var selection: [String]
    init(peer: String, cursor: Point?, selection: [String]) {
        self.peer = peer
        self.cursor = cursor
        self.selection = selection
    }
}

struct LivePeer: Equatable, Sendable, Identifiable {
    var peer: String
    /// "" for a link guest.
    var userId: String
    /// Display name, username, or 'Guest'.
    var name: String
    /// Avatar version of userId (0 = none).
    var avatar: Int
    /// A colour the server picks per connection (#rrggbb).
    var color: String
    var canEdit: Bool
    var id: String { peer }
    init(peer: String, userId: String = "", name: String = "Guest", avatar: Int = 0, color: String = "#888888", canEdit: Bool = false) {
        self.peer = peer
        self.userId = userId
        self.name = name
        self.avatar = avatar
        self.color = color
        self.canEdit = canEdit
    }
}

/// The first event of every stream.
struct LiveHello: Equatable, Sendable {
    var epoch: String
    var seq: Int
    var resync: Bool
    /// The last sequence number saved to disk.
    var saved: Int
    /// This stream's peer key: send it in Contract.liveKeyHeader. In memory only.
    var key: String
    var you: LivePeer
    var peers: [LivePeer]
    init(epoch: String, seq: Int, resync: Bool, saved: Int, key: String, you: LivePeer, peers: [LivePeer] = []) {
        self.epoch = epoch
        self.seq = seq
        self.resync = resync
        self.saved = saved
        self.key = key
        self.you = you
        self.peers = peers
    }
}

enum LiveAccessChange: String, Sendable { case role, gone }

enum LiveEvent: Equatable, Sendable {
    case hello(LiveHello)
    /// `from` is a peer id, or Contract.liveMcpPeerPrefix + a token id (not in the peer list).
    case ops(seq: Int, from: String, ops: [LiveOp])
    /// The caller's own batch took this place in the order.
    case ack(seq: Int, batch: String, ignored: [String])
    case saved(seq: Int)
    /// A file that elements reference has arrived: fetch it if it was missing.
    case asset(id: String)
    case join(peer: LivePeer)
    case leave(peer: String)
    case presence(peer: String, cursor: Point?, selection: [String])
    /// The board was renamed.
    case meta(name: String)
    /// `.role` = load the board again, `.gone` = it was removed, kicked or deleted.
    case access(change: LiveAccessChange)
    /// The stream ends (server restart, room closed, replaced, too far behind): connect again.
    case bye
}
