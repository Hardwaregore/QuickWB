import Foundation

/// LiveSync (src/collab/livesync.ts): keeps a shared board in step with its live room (wire contract and algorithm:
/// ProtocolLive.swift and the header of server/protocol-live.ts; operations: LiveOps.swift). The app wires it in
/// place of BoardSync for live boards, with the same status surface.
///
/// State (the pending-overlay model):
///   shadow    the server's board (a LiveDoc of raw elements), built only from stream events, strictly in sequence
///             order.
///   inflight  the one batch posted and not yet seen acked on the stream.
///   base      the element list as LiveSync last left the store: the server's board with `inflight` applied. The
///             user's changes are exactly how the store differs from base, so remote state that LiveSync puts into
///             the store never looks like a local change.
/// What the store shows is shadow + inflight + the unsent local changes, per field (the group rule of LiveDiff).
/// After any remote event the store is brought to that through Store.applyRemote (never loadDocument), so the local
/// undo history only ever holds the user's own steps.
///
/// Rules on top:
/// - Elements the user is busy with (being edited, or selected / being erased during an uncommitted gesture) keep
///   their local copy; remote changes to them wait in shadow and are merged per field when the gesture ends. A
///   remote delete wins at once, also over a busy or edited element, and its id is tombstoned so a pending edit can
///   never bring it back.
/// - Order: the store's order is shadow's order with the local new and moved elements placed again above the element
///   below them; local reorders are sent as the fewest 'move' ops.
/// - Sizes that change only by Store.refit ('measure') are folded into base and never sent.
/// - Undo snapshots get everything other people did, also to elements the user deleted here and has not sent yet
///   (their edits, moves and deletes), and inserts / moves carry the whole order so a snapshot that lacks the anchor
///   still places them as the room did: an undo only ever produces the user's own changes.
/// - A batch is retried with the same id after a lost answer (the room applies an id once, as long as it is the
///   newest of this window: nothing else is sent while a post of it may still be on its way). Reconnecting sends
///   (epoch, seq) so the room replays what was missed; when it cannot (hello.resync, or a new epoch) the board is
///   loaded again and merged three ways: base = the old shadow, theirs = the fresh board, mine = the store's
///   difference from base (plus, in a new epoch, the part of the own batches no 'saved' event covered that the fresh
///   board does not show: LiveDiff.lostChanges).
/// - "saved" only once a 'saved' event covers the last own batch.
/// - 413: deletions and changes that do not grow the board are sent alone; growth waits for the next local change or
///   flush().
/// - Viewers never diff or send.
/// - Files: every file the board references that this app holds and the room lacks is uploaded before the next batch
///   is posted (or on its own when nothing else is to be sent); LiveAck.missingAssets is the fallback. Such a file
///   counts as unsaved until the room has it. One the owner's quota refused is tried again on flush() and when the
///   files the board references change. Files of other people's elements are downloaded through the asset callbacks,
///   again on 'asset', and after a passing failure with backoff; whatever is missing is asked for on every (re)connect.
///
/// The merge is in LiveSyncMerge.swift, sending and files in LiveSyncSend.swift, the stream in LiveSyncStream.swift.

/// What LiveSync needs of the server client (Api fits).
protocol LiveSyncApi: Sendable {
    var live: any LiveClient { get }
    func getBoard(_ id: String) async throws -> BoardRecord
    func putAsset(_ boardId: String, _ assetId: String, _ asset: Asset) async throws
}

extension Api: LiveSyncApi {}

struct LiveAssets {
    /// The file, when this app holds it (to upload it).
    var get: @MainActor (String) -> Asset?
    /// Fetches a file other people's elements reference into the board. False when the server does not have it (yet):
    /// it is asked for again when the room reports the file ('asset') and after a reconnect. Throws on a passing
    /// failure (no connection, a 5xx): asked for again with backoff.
    var download: (@MainActor (String) async throws -> Bool)?

    init(get: @escaping @MainActor (String) -> Asset?, download: (@MainActor (String) async throws -> Bool)? = nil) {
        self.get = get
        self.download = download
    }
}

struct LivePeerState: Equatable, Sendable {
    var info: LivePeer
    /// World coordinates of their pointer, or nil when it is off the board.
    var cursor: Point?
    var selection: [String]
    init(info: LivePeer, cursor: Point? = nil, selection: [String] = []) {
        self.info = info
        self.cursor = cursor
        self.selection = selection
    }
}

enum LiveSyncEvent: Equatable, Sendable {
    case status(SyncStatus, message: String)
    /// Somebody joined or left (see `peers`).
    case peers
    case presence(peer: String)
    /// Elements other people changed, now merged into the store.
    case remote(ids: [String])
    case meta(name: String)
    /// `.gone`: access ended (status `.gone`); `.role`: the role changed (load the board again to pick it up).
    case access(LiveAccessChange)
    /// Something to tell the user (someone deleted what they were editing).
    case notice(String)
}

/// The sanitised element last made for an id, and of which raw element.
final class LiveView {
    var of: ObjectIdentifier?
    var element: WBElement?
}

@MainActor
final class LiveSync {
    struct Options {
        var api: any LiveSyncApi
        var store: Store
        var boardId: String
        /// The loaded board (data, live position, assets): the store must hold its elements.
        var initial: BoardRecord
        /// False for a viewer: nothing is ever diffed or sent.
        var canEdit: Bool
        /// Turns a received element into a valid one, or nil (dropped locally).
        var sanitise: (JSONValue) -> WBElement? = { Serialize.sanitizeElements([$0]).first }
        var assets: LiveAssets?
        /// Saves this person's camera / prefs / theme (api.saveView); nil for link guests.
        var saveView: (@MainActor (BoardView) async throws -> Void)?
        /// After a 404: true when the same user is still signed in (`.gone`), else `.signedout`.
        var verifyUser: (@MainActor () async throws -> Bool)?
        var timers: any LiveTimers = SystemTimers.shared
        /// Milliseconds.
        var now: () -> Double = SystemTimers.now
        /// 0 <= x < 1, for reconnect jitter.
        var random: () -> Double = { Double.random(in: 0..<1) }
        /// Batch and peer ids (Contract.isId).
        var newId: () -> String = LiveSync.randomId
        /// This window's peer id (kept across reconnects).
        var peer: String?
        /// Wait after a local change before diffing (ms, asked per change).
        var delay: @MainActor () -> Double = { LiveSync.sendDelayMs }
        /// Debounce of saveView (ms).
        var viewDelay = LiveSync.viewDelayMs
        /// How long flush() waits for the room to store everything (ms).
        var flushTimeout = LiveSync.flushTimeoutMs
        var onStatus: (@MainActor (SyncStatus, String) -> Void)?

        @MainActor
        init(api: any LiveSyncApi, store: Store, boardId: String, initial: BoardRecord, canEdit: Bool) {
            self.api = api
            self.store = store
            self.boardId = boardId
            self.initial = initial
            self.canEdit = canEdit
        }
    }

    nonisolated static let sendDelayMs = 60.0
    nonisolated static let viewDelayMs = 1500.0
    nonisolated static let flushTimeoutMs = 12_000.0
    nonisolated static let presenceSendMs = 66.0
    nonisolated static let retryFirstMs = 1000.0
    nonisolated static let retryMaxMs = 30_000.0
    /// How long a POST may hold back the next batch (see straggler).
    nonisolated static let stragglerMs = 3000.0
    /// The most a batch's operations may take, with room for the envelope around them.
    nonisolated static let maxBatchBytes = Contract.liveMaxBatchBytes - 64 * 1024

    nonisolated private static let idAlphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
    nonisolated static func randomId() -> String {
        var random = SystemRandomNumberGenerator()
        return String(decoding: (0..<16).map { _ in idAlphabet[Int(random.next() & 63)] }, as: UTF8.self)
    }

    /// The batch in flight.
    final class Inflight {
        let id: String
        let epoch: String
        let ops: [LiveOp]
        let assetIds: [String]
        /// Sequence number from the POST answer, once it came.
        var answered: Int?
        /// A POST of it is out.
        var posting = false
        /// Nothing was held back from it (no growth after a 413, nothing too large): its success ends `.toolarge`.
        let whole: Bool
        init(id: String, epoch: String, ops: [LiveOp], assetIds: [String], whole: Bool) {
            self.id = id
            self.epoch = epoch
            self.ops = ops
            self.assetIds = assetIds
            self.whole = whole
        }
    }

    enum Blocked { case signedout, gone }
    enum Problem { case retrying, toolarge, failed }

    struct OwnPresence: Equatable {
        var cursor: Point?
        var selection: [String]
    }

    // Everything down to `subscribe` belongs to this class and its extensions in the LiveSync*.swift files.

    let opts: Options
    let store: Store
    let timers: any LiveTimers
    private var listeners: [(id: Int, call: @MainActor (LiveSyncEvent) -> Void)] = []
    private var nextListener = 0
    private var unsubscribe: (@MainActor () -> Void)?

    /// This window's id in the room.
    var peer: String
    /// The peer's key from the last hello (PEER KEYS in server/protocol-live.ts): sent with every post and with a
    /// reconnect, so this window can take its own peer back. In memory only; nil until the first hello and after
    /// taking a new peer id.
    var peerKey: String?

    // The model
    var shadow: LiveDoc { didSet { optimisticCache = nil } }
    var epoch: String
    var seq: Int
    var inflight: Inflight? { didSet { if inflight !== oldValue { optimisticCache = nil } } }
    var optimisticCache: LiveDoc?
    var base = ElementList.empty
    var views: [String: LiveView] = [:]
    var tombstones = Set<String>()
    /// Busy ids with remote changes waiting for the gesture to end.
    var deferred = Set<String>()
    /// Own batches acked but not yet covered by a 'saved' event.
    var ownUnsaved: [(seq: Int, ops: [LiveOp])] = []
    var savedSeq = 0
    var lastOwnSeq = 0

    // Local bookkeeping
    var applying = false
    /// The store's elements as of its last notification (to see what a refit changed).
    var seen: ElementList
    var reconcileQueued = false
    var dirtyCache: (store: ElementList, base: ElementList, value: Bool)?
    /// After a 413: only deletions and shrinking changes are sent until the next local change.
    var growthHeld = false
    /// After a refused batch (other than 413): nothing is sent until the next local change.
    var heldUntilChange = false
    /// Elements too large to send, by the version that was too large.
    var oversize: [String: WBElement] = [:]

    // Files
    var knownAssets: Set<String>
    /// Files the server refused, with the code it gave.
    var rejectedAssets: [String: String] = [:]
    /// The files the store's elements reference, by the element list they were read from.
    var referencedCache: (store: ElementList, ids: [String])?
    /// The referenced files as of the last local change (a change of them is worth another try at the quota).
    private var referencedKey: [String] = []
    var downloading = Set<String>()
    /// Files of `downloading` the room reported meanwhile.
    var arrived = Set<String>()
    var awaitingAssets = Set<String>()
    /// Passing download failures in a row, per file, and the retries waiting.
    var downloadFailures: [String: Int] = [:]
    var downloadRetries: [String: Int] = [:]
    var uploading = false

    // Connection
    var conn: (any LiveConnection)?
    var connGen = 0
    /// hello seen on the current stream, not resyncing: posts may go out.
    var connected = false
    /// Not nil while the board is loaded again: the stream's sequenced events meanwhile.
    var resyncing: [LiveEvent]?
    var streamFailures = 0
    var postFailures = 0
    var uploadFailures = 0
    var reconnectTimer: Int?
    var sendTimer: Int?
    var retryTimer: Int?
    var posting: (batch: Inflight, task: Task<Void, Never>)?
    /// A batch seen acked on the stream while a POST of it is still out: a repeated one, or one the transport sends again
    /// because its connection broke. The server knows a peer's newest batch only: were another sent first, the late one
    /// would be applied again, over what was changed since.
    var straggler: Inflight?
    var stragglerTimer: Int?

    // Status
    var blocked: Blocked?
    var problem: Problem?
    var detail = ""
    var readOnly = false
    var paused = false
    var disposed = false
    private var lastStatus = SyncStatus.saved
    private var waiters: [@MainActor () -> Void] = []

    // People
    var peerMap = OrderedMap<LivePeerState>()
    var me: LivePeer?
    var presenceWanted: OwnPresence?
    var presenceSent: OwnPresence?
    var presenceAt = -Double.infinity
    var presenceTimer: Int?

    // View
    var viewTimer: Int?
    var viewDirty = false

    init(_ options: Options) {
        opts = options
        store = options.store
        timers = options.timers
        peer = options.peer ?? options.newId()
        epoch = options.initial.live?.epoch ?? ""
        seq = options.initial.live?.seq ?? 0
        shadow = LiveOps.docFrom(LiveSync.elementsOf(options.initial.data))
        knownAssets = Set(options.initial.assets.map(\.id))
        seen = options.store.elements
        // base = the server's board, sharing the store's objects where they are equal.
        var local = ElementFinder(store.elements)
        base = ElementList(shadow.order.compactMap { id in
            shadow.els[id].flatMap { view(id, $0, nil, local.index(of: id).map { store.elements[$0] }) }
        })
        referencedKey = referencedFiles()
        unsubscribe = store.subscribe { [weak self] kinds in self?.storeChanged(kinds) }
        reconcile()
        connect()
    }

    static func elementsOf(_ data: BoardData?) -> [JSONValue] { data?.document["elements"]?.arrayValue ?? [] }

    // MARK: Surface

    var status: SyncStatus {
        switch blocked {
        case .signedout: return .signedout
        case .gone: return .gone
        case nil: break
        }
        if !canEdit { return problem == .retrying ? .retrying : .saved }
        if readOnly { return unsaved ? .failed : .saved }
        switch problem {
        case .retrying: return .retrying
        case .toolarge: return .toolarge
        case .failed: return .failed
        case nil: return unsaved ? .saving : .saved
        }
    }

    /// Why the status is not saved / saving ("" when there is nothing to say).
    var message: String {
        if readOnly, canEdit, blocked == nil { return unsaved ? "You can only view this board now. Your latest changes are not saved." : "" }
        return detail
    }

    /// True while there are changes the room has not stored.
    var unsaved: Bool { canEdit && (inflight != nil || lastOwnSeq > savedSeq || dirty || !heldFiles().isEmpty) }

    /// True when nothing of the user's would be lost by throwing this window away (the camera is per person).
    var onlyViewChanged: Bool { !unsaved }

    var canEdit: Bool { opts.canEdit }

    /// False after the server said this person may only look (a 403, or a role change).
    var mayEdit: Bool { canEdit && !readOnly }

    /// Everyone else in the room, in the order they came.
    var peers: [LivePeerState] { peerMap.map(\.value) }
    func peerState(_ peer: String) -> LivePeerState? { peerMap[peer] }

    /// This window as the room sees it (after the first hello).
    var you: LivePeer? { me }

    /// Where the room's stream stands (for tests and diagnostics).
    var position: (epoch: String, seq: Int, saved: Int) { (epoch, seq, savedSeq) }

    /// True while the stream is up and synchronised.
    var live: Bool { connected }

    @discardableResult
    func subscribe(_ listener: @escaping @MainActor (LiveSyncEvent) -> Void) -> @MainActor () -> Void {
        nextListener += 1
        let id = nextListener
        listeners.append((id, listener))
        return { [weak self] in self?.listeners.removeAll { $0.id == id } }
    }

    /// The user changed something (LiveSync also watches the store itself).
    func markDirty() { localChange() }

    /// Send now. True once the room has stored everything this window changed.
    func flush() async -> Bool {
        saveViewNow()
        if !canEdit || disposed { return !unsaved }
        // An explicit save is worth another try at what a full quota refused.
        growthHeld = false
        forgetQuota()
        if problem == .toolarge, oversize.isEmpty, !fileRefused() { problem = nil }
        clear(\.sendTimer)
        run()
        let deadline = opts.now() + opts.flushTimeout
        while true {
            if !unsaved { return true }
            if blocked != nil || paused || readOnly || problem == .toolarge || problem == .failed { return false }
            let left = deadline - opts.now()
            if left <= 0 { return false }
            await nextChange(left)
            if disposed { return !unsaved }
            if inflight == nil, sendTimer == nil { run() }
        }
    }

    /// Stop sending. Returns when the post in flight (if any) is over.
    func pause() async {
        paused = true
        clear(\.sendTimer)
        await posting?.task.value
    }

    /// After pause(), or after signing in again.
    func resume() {
        if disposed { return }
        paused = false
        if blocked == .signedout {
            blocked = nil
            detail = ""
        }
        if problem == .retrying { problem = nil }
        streamFailures = 0
        postFailures = 0
        emitStatus()
        if conn == nil, blocked == nil {
            clear(\.reconnectTimer)
            connect()
        } else if connected {
            kick()
        }
    }

    /// After sleep or a network change: connect again now. A stream that is up is replaced, because it may be dead
    /// without having ended.
    func reconnect() {
        if disposed || blocked != nil { return }
        streamFailures = 0
        postFailures = 0
        restartStream()
    }

    /// The session ended (noticed by another request).
    func signedOut() {
        if blocked != nil || disposed { return }
        blocked = .signedout
        detail = "Your session has ended. Sign in again."
        closeStream()
        clear(\.sendTimer)
        clear(\.retryTimer)
        emitStatus()
    }

    /// Where this person's pointer is (world coordinates, nil when it left the board) and what they selected.
    func setPresence(_ cursor: Point?, _ selection: [String]) {
        presenceWanted = OwnPresence(cursor: cursor, selection: Array(selection.prefix(Contract.liveMaxSelection)))
        schedulePresence()
    }

    /// This file came from the server (a download outside the engine, such as another try at the files a board could
    /// not get when it opened): the room has it, so it is not this window's to upload. Without it a file another
    /// person added (which comes with no 'asset' event when it was stored before the batch naming it) counts as
    /// unsaved and is sent back.
    func serverHas(_ assetId: String) {
        if disposed || !knownAssets.insert(assetId).inserted { return }
        emitStatus()
    }

    /// Ends the stream and every timer; the object is unusable afterwards.
    func dispose() {
        if disposed { return }
        disposed = true
        unsubscribe?()
        unsubscribe = nil
        closeStream()
        for timer in [\LiveSync.sendTimer, \.retryTimer, \.stragglerTimer, \.reconnectTimer, \.presenceTimer, \.viewTimer] { clear(timer) }
        for timer in downloadRetries.values { timers.clearTimeout(timer) }
        downloadRetries.removeAll()
        wake()
    }

    // MARK: Store side

    private func storeChanged(_ kinds: Set<ChangeKind>) {
        if applying || disposed { return }
        if kinds.contains(.measure) { absorbMeasure() }
        seen = store.elements
        if kinds.contains(.elements) { localChange() }
        if !deferred.isEmpty, !deferred.isSubset(of: busyIds()) { queueReconcile() }
        if !kinds.isDisjoint(with: [.camera, .prefs, .theme]) { viewChanged() }
    }

    private func localChange() {
        if !canEdit || disposed { return }
        growthHeld = false
        let files = referencedFiles()
        if files != referencedKey {
            // Other files now (one deleted makes room, one added is new): another try at what the quota refused.
            referencedKey = files
            forgetQuota()
        }
        if heldUntilChange {
            heldUntilChange = false
            if problem == .failed { problem = nil }
        }
        schedule(opts.delay())
        emitStatus()
    }

    // MARK: Plumbing

    func clear(_ timer: ReferenceWritableKeyPath<LiveSync, Int?>) {
        if let handle = self[keyPath: timer] { timers.clearTimeout(handle) }
        self[keyPath: timer] = nil
    }

    func emit(_ event: LiveSyncEvent) { for listener in listeners { listener.call(event) } }

    func emitStatus() {
        let status = self.status
        wake()
        if status == lastStatus { return }
        lastStatus = status
        let message = self.message
        opts.onStatus?(status, message)
        emit(.status(status, message: message))
    }

    private func wake() {
        let resolve = waiters
        waiters = []
        for f in resolve { f() }
    }

    /// Returns at the next state change, or after `ms`.
    private func nextChange(_ ms: Double) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var waiting: CheckedContinuation<Void, Never>? = continuation
            let timer = timers.setTimeout({
                waiting?.resume()
                waiting = nil
            }, ms)
            waiters.append { [timers] in
                timers.clearTimeout(timer)
                waiting?.resume()
                waiting = nil
            }
        }
    }
}

/// Finds ids in a list. Asked in the list's own order it needs no index.
struct ElementFinder {
    private let list: ElementList
    private var next = 0
    init(_ list: ElementList) { self.list = list }

    mutating func index(of id: String) -> Int? {
        if next < list.items.count, list.items[next].data.id == id {
            next += 1
            return next - 1
        }
        guard let i = list.byId[id] else { return nil }
        next = i + 1
        return i
    }
}
