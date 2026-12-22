import Foundation
import Observation
import SwiftUI
import os

private let log = Logger(subsystem: "QuickWB", category: "share")

/// What a live board needs of the server client (Api fits).
protocol LiveBoardApi: BoardApi, LiveSyncApi {
    func saveView(_ boardId: String, _ view: BoardView) async throws
}

extension Api: LiveBoardApi {}

/// What an open board needs of either engine (`Saver` of src/account/signedin.ts): BoardSync and LiveBoard.
@MainActor protocol BoardSaver: AnyObject {
    var status: SyncStatus { get }
    var message: String { get }
    var unsaved: Bool { get }
    var onlyViewChanged: Bool { get }
    func markDirty()
    /// True once the server has everything.
    func flush() async -> Bool
    func pause() async
    func resume()
    func signedOut()
}

extension BoardSync: BoardSaver {}

/// A shared board in a window (src/collab/liveboard.ts): the live engine (LiveSync) wired to the app. SignedInBoard opens
/// one in place of the whole-board saver when the board's record has `live`, or switches to one when the board becomes
/// shared while it is open; GuestBoard for a share link.
///
/// Around the engine:
///  - the store's access mode follows the person's role; a role change reads the record again, says what changed and
///    starts a fresh engine for the new role (merging, so nothing on screen is lost or undone). An editor made a viewer
///    while holding work the room has not stored keeps it on screen until they have been offered to save it to a file
///    (onLostEdits): the viewer engine then shows the room's board;
///  - files other people's elements reference are downloaded two at a time, again when the room reports them; those this
///    window holds are uploaded by the engine before the batch that names them;
///  - the per-person view (camera, prefs, theme) goes to api.saveView, never into the shared document;
///  - the people on the board (`room`), for PresenceOverlay and PeersBarView.
@MainActor @Observable final class LiveBoard: BoardSaver {
    struct Options {
        let app: BoardApp
        let api: any LiveBoardApi
        let boardId: String
        /// What the engine starts from: the store holds its elements (or see LiveStatus.mergeStart).
        let start: BoardRecord
        /// The board's record as last read (name, access, AI tools); nil: `start`.
        var record: BoardRecord?
        /// Files the window could not download when it opened.
        var held: [String] = []
        var verifyUser: @MainActor () async throws -> Bool
        /// False for a link guest: their camera, prefs and theme stay in this window and never go to api.saveView.
        var saveViews = true
        /// Known to have no network: nothing is worth waiting for.
        var offline: @MainActor () -> Bool = { false }
        /// The engine's state changed (status, role): show it.
        var onChange: @MainActor () -> Void = {}
        /// The status changed (for the reactions: sign in again, a toast).
        var onStatus: @MainActor (SyncStatus, String) -> Void = { _, _ in }
        var onName: @MainActor (String) -> Void = { _ in }
        /// Every fresh read of the record (the role, the AI tools, who may manage).
        var onRecord: @MainActor (BoardRecord) -> Void = { _ in }
        /// Access ended: removed, the link deleted, the board deleted.
        var onGone: @MainActor (String) -> Void = { _ in }
        /// This person may only view the board now, and the window holds changes the room never stored: offer them as a
        /// file. The board stays as it is on screen (view only) until this returns; then it shows the room's board.
        /// Without it the room's board shows at once.
        var onLostEdits: (@MainActor (String) async -> Void)?
        var timers: any LiveTimers = SystemTimers.shared
        var now: () -> Double = SystemTimers.now
        /// Last changes to the engine's options (tests).
        var engine: (@MainActor (inout LiveSync.Options) -> Void)?

        @MainActor init(app: BoardApp, api: any LiveBoardApi, boardId: String, start: BoardRecord, verifyUser: @escaping @MainActor () async throws -> Bool) {
            self.app = app
            self.api = api
            self.boardId = boardId
            self.start = start
            self.verifyUser = verifyUser
        }
    }

    /// Downloads at once.
    private static let downloadsAtOnce = 2
    /// First retry of the files the window could not get when it opened.
    nonisolated static let heldRetryMs = 3000.0
    private static let viewWaitMs = 2000.0
    /// What onLostEdits is told.
    nonisolated static let lostEditsMessage = "You can only view this board now. Your latest changes could not be saved: save a copy to a file to keep them."

    /// The engine of the moment (a role change replaces it); nil while onLostEdits is asked: the old one is gone, and the
    /// store still shows the unsaved work.
    private(set) var engine: LiveSync?
    /// The people of that engine's room.
    private(set) var room: LiveRoom?

    @ObservationIgnored private let o: Options
    @ObservationIgnored private var store: Store { o.app.store }
    @ObservationIgnored private var record: BoardRecord
    @ObservationIgnored private var canEdit: Bool
    @ObservationIgnored private var disposed = false
    @ObservationIgnored private var gone = false
    @ObservationIgnored private var savingView: Task<Void, any Error>?

    init(_ options: Options) {
        o = options
        record = options.record ?? options.start
        canEdit = LiveStatus.canEditRole(record.meta.access.role)
        learn(options.start)
        learn(record)
        store.setAccess(LiveStatus.accessMode(.live, record.meta.access.role))
        start(options.start)
        retryHeld()
    }

    private var holding: Bool { engine == nil }

    // MARK: files

    @ObservationIgnored private var names: [String: (name: String, mime: String)] = [:]
    @ObservationIgnored private var running = 0
    @ObservationIgnored private var queue: [CheckedContinuation<Void, Never>] = []

    private func learn(_ record: BoardRecord) { for asset in record.assets { names[asset.id] = (asset.name, asset.mime) } }

    /// The file's name and type: the record's, the file element's, or read from its bytes.
    private func describe(_ id: String, _ data: Data) -> (name: String, mime: String) {
        if let known = names[id] { return known }
        let element = store.elements.first { $0.assetId == id }
        if case .file(_, let name, let mime, _)? = element?.content { return (name, mime) }
        return (element == nil ? "file" : "image", LiveStatus.sniffMime(data))
    }

    /// True: stored. False: the server does not have it (the room says when it arrives). Throws on a passing failure (the
    /// engine tries again later).
    private func download(_ id: String) async throws -> Bool {
        if running >= Self.downloadsAtOnce { await withCheckedContinuation { queue.append($0) } } else { running += 1 }
        defer { if queue.isEmpty { running -= 1 } else { queue.removeFirst().resume() } }
        if disposed { return false }
        if store.assets.has(id) { return true }
        do {
            let data = try await o.api.getAsset(o.boardId, id)
            if disposed { return false }
            let (name, mime) = describe(id, data)
            store.assets.put(Asset(id: id, data: data, mime: mime, name: name))
            return true
        } catch {
            if Api.isTransient(error), (error as? ApiFailure)?.status != 404 { throw error }
            return false
        }
    }

    /// Files that could not be had when the window opened: once more, a moment later.
    private func retryHeld() {
        if o.held.isEmpty { return }
        _ = o.timers.setTimeout({ [weak self] in
            guard let self, !disposed else { return }
            let referenced = Set(store.elements.compactMap(\.assetId))
            for id in o.held where referenced.contains(id) && !store.assets.has(id) {
                Task { [weak self] in
                    guard let self, try await download(id), !disposed else { return }
                    engine?.serverHas(id)
                }
            }
        }, Self.heldRetryMs)
    }

    // MARK: the engine

    private func start(_ from: BoardRecord) {
        var options = LiveSync.Options(api: o.api, store: store, boardId: o.boardId, initial: from, canEdit: canEdit)
        options.assets = LiveAssets(get: { [store] in store.assets.get($0) }, download: { [weak self] in try await self?.download($0) ?? false })
        if o.saveViews {
            options.saveView = { [weak self, o] view in
                let task = Task { try await o.api.saveView(o.boardId, view) }
                self?.savingView = task
                try await task.value
            }
        }
        options.verifyUser = o.verifyUser
        options.timers = o.timers
        options.now = o.now
        options.onStatus = { [weak self] status, message in
            guard let self, !disposed else { return }
            o.onChange()
            o.onStatus(status, message)
            if status == .gone { becomeGone() }
        }
        o.engine?(&options)
        let engine = LiveSync(options)
        self.engine = engine
        engine.subscribe { [weak self] in self?.heard($0) }
        room = LiveRoom(engine, store, timers: o.timers, now: o.now) { [weak window = o.app.window] in window?.say($0) }
    }

    private func stop() {
        room?.dispose()
        engine?.dispose()
    }

    private func heard(_ event: LiveSyncEvent) {
        if disposed { return }
        switch event {
        case .meta(let name): o.onName(name)
        case .notice(let message): o.app.toast(message)
        case .access(.gone): becomeGone()
        case .access(.role):
            o.onChange()
            Task { await refresh() }
        case .status, .peers, .presence, .remote: break
        }
    }

    private func becomeGone() {
        if gone || disposed { return }
        gone = true
        // Nothing more can be saved: the board stays on screen, unchangeable, until the user leaves.
        _ = o.app.tools?.cancelGesture()
        store.setAccess(.view)
        o.onChange()
        let message = engine?.message ?? ""
        o.onGone(message.isEmpty ? "You no longer have access to this board." : message)
    }

    /// Would a restart for `fresh` throw away work the room has not stored?
    private func losesEdits(_ fresh: BoardRecord) -> Bool {
        guard let engine, o.onLostEdits != nil else { return false }
        return engine.canEdit && engine.unsaved && !LiveStatus.canEditRole(fresh.meta.access.role)
    }

    /// The role changed: a fresh engine for the new role, merging from what is on screen.
    private func restart(_ fresh: BoardRecord) {
        let wasHolding = holding, lost = losesEdits(fresh)
        if !wasHolding { stop() }
        canEdit = LiveStatus.canEditRole(fresh.meta.access.role)
        if !canEdit { _ = o.app.tools?.cancelGesture() }
        store.setAccess(LiveStatus.accessMode(.live, fresh.meta.access.role))
        // The engine starts for the latest record once the user has chosen.
        if wasHolding { return }
        if lost, let offer = o.onLostEdits {
            // The viewer engine would show the room's board and drop the unsaved work: offer it first.
            engine = nil
            room = nil
            o.onChange()
            Task {
                await offer(Self.lostEditsMessage)
                if disposed { return }
                canEdit = LiveStatus.canEditRole(record.meta.access.role)
                store.setAccess(LiveStatus.accessMode(.live, record.meta.access.role))
                start(LiveStatus.mergeStart(record, LiveStatus.dataOf(store.elements)))
                o.onChange()
            }
            return
        }
        start(LiveStatus.mergeStart(fresh, LiveStatus.dataOf(store.elements)))
        o.onChange()
    }

    @ObservationIgnored private var reading: Task<BoardRecord?, Never>?
    @ObservationIgnored private var again = false

    /// Reads the record again (after the share dialog, a role change).
    @discardableResult func refresh() async -> BoardRecord? {
        if let reading {
            again = true
            return await reading.value
        }
        let task = Task { await read() }
        reading = task
        return await task.value
    }

    private func read() async -> BoardRecord? {
        defer { reading = nil }
        var fresh: BoardRecord
        repeat {
            again = false
            do { fresh = try await o.api.getBoard(o.boardId) } catch {
                // The engine reports a lost board or session itself.
                if ![401, 403, 404].contains((error as? ApiFailure)?.status) { log.warning("Could not read the board again: \(error)") }
                return nil
            }
        } while again && !disposed
        if disposed || gone { return fresh }
        let change = LiveStatus.recordChange(engine: .live, canEdit: canEdit, name: record.meta.name, aiOff: record.aiOff, fresh)
        record = fresh
        learn(fresh)
        o.onRecord(fresh)
        if let name = change.name { o.onName(name) }
        if let role = change.role {
            // Unsaved work lost by the change: the question about it says what changed.
            if !losesEdits(fresh), !holding { o.app.toast(LiveStatus.roleChangeText(role)) }
            restart(fresh)
        }
        return fresh
    }

    // MARK: surface

    var status: SyncStatus { engine?.status ?? .failed }
    var message: String { engine?.message ?? Self.lostEditsMessage }
    var unsaved: Bool { engine?.unsaved ?? true }
    var onlyViewChanged: Bool { engine?.onlyViewChanged ?? false }
    /// False for a viewer.
    var mayEdit: Bool { !gone && engine?.mayEdit == true }
    /// For the status beside the board's name.
    var state: LiveState { LiveState(status: status, message: message, mayEdit: mayEdit, unsaved: unsaved) }

    func markDirty() { engine?.markDirty() }
    func flush() async -> Bool {
        guard let engine else { return false }
        // Known to be offline: say so at once rather than after the engine's wait for the room.
        if engine.unsaved, o.offline() { return false }
        let saved = await engine.flush()
        await viewSaved()
        return saved
    }

    /// The camera and tool settings that are on their way: the engine does not wait for them, but the app may be about to
    /// quit. They are not worth waiting long for.
    private func viewSaved() async {
        guard let savingView else { return }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var waiting: CheckedContinuation<Void, Never>? = continuation
            @MainActor func done() {
                waiting?.resume()
                waiting = nil
            }
            let timer = o.timers.setTimeout(done, Self.viewWaitMs)
            Task {
                _ = await savingView.result
                o.timers.clearTimeout(timer)
                done()
            }
        }
    }
    func pause() async { await engine?.pause() }
    func resume() { engine?.resume() }
    func signedOut() { engine?.signedOut() }

    /// The Mac woke up or changed networks: connect again now.
    func reconnect() { engine?.reconnect() }

    /// The mouse or the pen is over this place of the board (world coordinates), also while it only hovers; nil: it left.
    func pointerMoved(_ world: Point?) { room?.pointerMoved(world) }

    func dispose() {
        if disposed { return }
        disposed = true
        stop()
    }
}

extension WindowModel {
    /// Said by VoiceOver when nothing more important is.
    func say(_ text: String) {
        var said = AttributedString(text)
        said.accessibilitySpeechAnnouncementPriority = .low
        AccessibilityNotification.Announcement(said).post()
    }
}
