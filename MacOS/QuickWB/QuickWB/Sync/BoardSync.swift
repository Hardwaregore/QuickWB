import CryptoKit
import Foundation
import os

private let log = Logger(subsystem: "QuickWB", category: "sync")

/// Where a board's changes are. `rawValue` is the machine name the status chip and the tests use.
enum SyncStatus: String, Sendable, CaseIterable { case saved, saving, retrying, signedout, conflict, gone, toolarge, failed }

/// The board as it would be saved right now. Elements never change, so writing it out can wait and run elsewhere.
struct Capture {
    struct Content: Sendable {
        var elements: [WBElement]
        var camera: Camera?
        var prefs: Style
        var theme: ThemeName

        var data: BoardData {
            BoardData(document: DocumentData(elements: elements, camera: camera).json, prefs: prefs.json, theme: .string(theme.rawValue))
        }

        /// The same but for pan and zoom.
        func sameBoard(as o: Content) -> Bool {
            prefs == o.prefs && theme == o.theme && elements.count == o.elements.count
                && zip(elements, o.elements).allSatisfy { $0 === $1 || $0.same(as: $1) }
        }
    }

    var content: Content
    /// Every asset to keep on the server (see BoardSave.assetIds).
    var assetIds: [String]
    /// nil for an asset this app does not hold (its download failed).
    var asset: @MainActor (String) -> Asset?

    init(content: Content, assetIds: [String] = [], asset: @escaping @MainActor (String) -> Asset? = { _ in nil }) {
        self.content = content
        self.assetIds = assetIds
        self.asset = asset
    }

    /// The body of PUT /api/boards/:id.
    @concurrent static func encode(_ content: Content, version: Int, assetIds: [String]) async -> Data {
        BoardSave(version: version, data: content.data, assetIds: assetIds).json.data()
    }
}

/// What BoardSync needs of the server client (Api fits).
protocol SyncApi: Sendable {
    func saveBoard(_ id: String, _ body: Data) async throws -> BoardSaved
    func putAsset(_ boardId: String, _ assetId: String, _ asset: Asset) async throws
    func getBoard(_ id: String) async throws -> BoardRecord
}

extension Api: SyncApi {}

/// Saves the open board of a signed-in user to the server (src/account/sync.ts): the caller reports changes with
/// markDirty() and supplies capture().
///
/// - Debounced: the first change starts a timer, so continuous work still saves regularly. At most one save is in
///   flight.
/// - A save uploads the referenced assets the server does not have, PUTs the board, then uploads whatever the answer
///   still reports missing. The server deletes unlisted assets, so `known` is cut down to the listed ids after every
///   save: an undone deletion uploads its asset again.
/// - No answer / 5xx / 429: status `.retrying`, exponential backoff.
/// - 401: status `.signedout`, nothing is sent until resume().
/// - 409: the stored board is fetched. When, the camera apart, it is what the server held before (another device only
///   panned or zoomed) or what an earlier attempt of ours sent whose answer got lost, its version and asset list are
///   adopted and the save is sent again. Otherwise status `.conflict`, nothing is sent any more (never overwrites).
///   onlyViewChanged says whether there is anything of ours to lose (a stale window that was only scrolled has not).
/// - After an attempt without an answer the server's state is unknown, so the next one sends even a board that looks
///   like the last confirmed one (the change may have been undone meanwhile).
/// - 409 'shared': the board became shared elsewhere and is edited live now. Nothing is sent any more; onShared() is
///   told (the window then opens it live, keeping what was changed here since `savedData`). The status stays `.saving`
///   meanwhile: the changes are not lost, they go another way.
/// - 404: `.gone` when verifyUser() confirms the same user is signed in, else `.signedout` (another user's session
///   sees this board as missing).
/// - 413: status `.toolarge`; tried again after the next change. Other errors: `.failed`, likewise.
///
/// The object only exists for a board that was loaded successfully, so a failed load can never be saved over.
@MainActor
final class BoardSync {
    struct Options {
        var api: any SyncApi
        var boardId: String
        /// Version of the loaded board.
        var version: Int
        /// Ids of the assets the server has.
        var known: [String]
        var capture: @MainActor () -> Capture
        /// True when the signed-in user is still the one who opened the board.
        var verifyUser: @MainActor () async throws -> Bool
        /// Debounce in ms (asked per change).
        var delay: @MainActor () -> Double = { BoardSync.saveDelayMs }
        var onStatus: (@MainActor (SyncStatus, String) -> Void)?
        /// The server already holds capture() as it is now (no save until something differs).
        var clean = false
        /// A save was refused because the board is shared now (409 'shared'): it has to be opened live.
        var onShared: (@MainActor () -> Void)?
        var timers: any LiveTimers = SystemTimers.shared

        @MainActor
        init(
            api: any SyncApi, boardId: String, version: Int, known: [String], capture: @escaping @MainActor () -> Capture,
            verifyUser: @escaping @MainActor () async throws -> Bool
        ) {
            self.api = api
            self.boardId = boardId
            self.version = version
            self.known = known
            self.capture = capture
            self.verifyUser = verifyUser
        }
    }

    nonisolated static let saveDelayMs = 800.0
    nonisolated static let retryFirstMs = 1000.0
    nonisolated static let retryMaxMs = 30_000.0

    /// What a save sends, to compare with another.
    private struct Print {
        let content: Capture.Content
        let assetIds: [String]
        init(_ capture: Capture) {
            content = capture.content
            assetIds = capture.assetIds.sorted()
        }
        func sameButView(_ o: Print) -> Bool { assetIds == o.assetIds && content.sameBoard(as: o.content) }
        func same(_ o: Print) -> Bool { content.camera == o.content.camera && sameButView(o) }
    }

    private enum Stored: Sendable {
        case sent(Capture.Content)
        case read(BoardData)
        var data: BoardData {
            switch self {
            case .sent(let content): return content.data
            case .read(let data): return data
            }
        }
    }

    private enum Blocked { case signedout, conflict, gone, shared }
    private enum Problem { case retrying, toolarge, failed }

    private let opts: Options
    private var version: Int
    private var known: Set<String>
    /// Assets the server refused (413), by id.
    private var rejected: [String: String] = [:]
    private var assetSet: [String] = []

    private var revision = 0
    private var savedRevision = 0
    /// What the server holds, when that is certain: an attempt that matches it is not sent.
    private var savedPrint: Print?
    /// The last state this window and the server agreed on; nil when a change may be only here.
    private var base: Print?
    /// The data the server holds at `version`; nil when that is not known.
    private var stored: Stored?
    /// contentHashes of every attempt without an answer since the last confirmed one.
    private var uncertain = Set<Data>()

    private var timer: Int?
    private var inflight: Task<Void, Never>?
    private var failures = 0
    private var blocked: Blocked?
    private var problem: Problem?
    private var paused = false
    private var lastStatus = SyncStatus.saved
    /// Why the status is not saved / saving ("" when there is nothing to say).
    private(set) var message = ""

    init(_ options: Options) {
        opts = options
        version = options.version
        known = Set(options.known)
        if options.clean {
            let print = Print(options.capture())
            stored = .sent(print.content)
            savedPrint = print
            base = print
        }
    }

    // MARK: Surface

    var status: SyncStatus {
        switch blocked {
        case .shared: return .saving
        case .signedout: return .signedout
        case .conflict: return .conflict
        case .gone: return .gone
        case nil: break
        }
        switch problem {
        case .retrying: return .retrying
        case .toolarge: return .toolarge
        case .failed: return .failed
        case nil: return unsaved ? .saving : .saved
        }
    }

    /// True once a save answered that the board is shared now (see onShared).
    var shared: Bool { blocked == .shared }

    /// The board data the server last confirmed (nil when nothing was saved or loaded yet: an empty board). What this
    /// window changed since is the difference to it.
    var savedData: BoardData? { stored?.data }

    /// True while there are changes the server has not confirmed.
    var unsaved: Bool { revision > savedRevision }

    /// True when the board differs from what was last loaded or saved by pan and zoom at most.
    var onlyViewChanged: Bool { base.map { Print(opts.capture()).sameButView($0) } ?? false }

    /// An attempt is under way.
    var busy: Bool { inflight != nil }

    func markDirty() {
        revision += 1
        schedule()
        emit()
    }

    /// Save now. True when the server has everything.
    func flush() async -> Bool {
        for _ in 0..<3 {
            await inflight?.value
            if !unsaved { return true }
            if blocked != nil || paused { return false }
            clearTimer()
            // An explicit save is worth another try at what a full quota refused.
            forgetQuota()
            await run()?.value
            if problem != nil { return false }
        }
        return !unsaved
    }

    /// Stop sending. Returns when the request in flight (if any) is over.
    func pause() async {
        paused = true
        clearTimer()
        await inflight?.value
    }

    /// After pause(), or after signing in again. A conflict stays.
    func resume() {
        paused = false
        if blocked == .signedout {
            blocked = nil
            message = ""
        }
        if problem == .retrying { problem = nil }
        failures = 0
        clearTimer()
        emit()
        if unsaved, blocked == nil { run() }
    }

    /// The session ended (noticed by another request).
    func signedOut() {
        if blocked != nil { return }
        blocked = .signedout
        clearTimer()
        emit()
    }

    // MARK: Saving

    private func clearTimer() {
        if let timer { opts.timers.clearTimeout(timer) }
        timer = nil
    }

    private func schedule(_ delay: Double? = nil) {
        if timer != nil || blocked != nil || paused { return }
        timer = opts.timers.setTimeout({ [weak self] in
            self?.timer = nil
            self?.run()
        }, delay ?? opts.delay())
    }

    @discardableResult
    private func run() -> Task<Void, Never>? {
        if let inflight { return inflight }
        if blocked != nil || paused || !unsaved { return nil }
        let revision = self.revision
        var over = false
        let task = Task.immediate { @MainActor in
            await attempt(revision)
            over = true
            inflight = nil
            // Changes made while the request was out.
            if self.revision > revision { schedule() }
            emit()
        }
        if !over { inflight = task }
        return task
    }

    private func forgetQuota() { rejected = rejected.filter { $0.value == "too_large" } }

    private func upload(_ capture: Capture, _ ids: [String]) async throws {
        for id in ids {
            if paused { return }
            if known.contains(id) || rejected[id] != nil { continue }
            guard let asset = capture.asset(id) else { continue }
            if asset.data.count > Contract.maxAssetBytes {
                rejected[id] = "too_large"
                continue
            }
            do {
                try await opts.api.putAsset(opts.boardId, id, asset)
                known.insert(id)
            } catch let error as ApiFailure where error.status == 413 {
                rejected[id] = error.code
            }
        }
    }

    private func succeed(_ revision: Int, _ print: Print) {
        savedPrint = print
        base = print
        savedRevision = revision
        problem = nil
        failures = 0
        message = ""
    }

    private func attempt(_ revision: Int) async {
        do {
            let capture = opts.capture()
            let print = Print(capture)
            if let savedPrint, print.same(savedPrint) { return succeed(revision, print) }

            if print.assetIds != assetSet {
                assetSet = print.assetIds
                forgetQuota()
            }
            try await upload(capture, capture.assetIds)
            if paused { return }

            let body = await Capture.encode(capture.content, version: version, assetIds: capture.assetIds)
            if body.count > Contract.maxBoardBytes {
                problem = .toolarge
                message = "The board is too large to save. Remove some content."
                return
            }
            let saved: BoardSaved
            do {
                saved = try await opts.api.saveBoard(opts.boardId, body)
            } catch {
                if Api.isTransient(error) { await lostAnswer(print) }
                if let e = error as? ApiFailure, e.status == 409, e.code != "shared", try await adoptStored() { return await attempt(revision) }
                throw error
            }
            version = saved.version
            stored = .sent(capture.content)
            uncertain.removeAll()
            // Not agreed until the files it lists are there too.
            savedPrint = nil
            base = nil
            // Whatever was not listed is deleted on the server now, which makes room.
            let listed = known.intersection(capture.assetIds)
            if listed.count < known.count { forgetQuota() }
            known = listed.subtracting(saved.missingAssets)
            try await upload(capture, saved.missingAssets)
            if paused { return }

            if let refused = capture.assetIds.first(where: { rejected[$0] != nil && !known.contains($0) }) {
                problem = .toolarge
                message =
                    rejected[refused] == "quota"
                    ? "Your account’s storage is full: a file on this board is not saved." : "A file on this board is too large to save."
                return
            }
            succeed(revision, print)
        } catch {
            await fail(error)
        }
    }

    /// Board data without its camera, as a hash of its JSON with sorted keys: equal ones differ in the view at most.
    nonisolated private static func viewless(_ data: BoardData) -> Data? {
        guard case .object(var document) = data.document else { return nil }
        document["camera"] = nil
        let json = BoardData(document: .object(document), prefs: data.prefs, theme: data.theme).json
        return Data(SHA256.hash(data: json.data()))
    }

    @concurrent private static func hash(_ data: BoardData) async -> Data? { viewless(data) }

    /// What another client's save of this board may look like, the camera apart: as sent, or as it comes out of
    /// loading it (the sanitisers fill in defaults).
    @concurrent private static func contentHashes(_ stored: Stored) async -> [Data] {
        let data = stored.data
        let loaded = BoardData(
            document: Serialize.sanitizeDocument(data.document).json,
            prefs: Serialize.sanitizeStyle(data.prefs, Elements.defaultPrefs()).json, theme: data.theme)
        return [data, loaded].compactMap(viewless)
    }

    /// A save may or may not have reached the server.
    private func lostAnswer(_ print: Print) async {
        uncertain.formUnion(await BoardSync.contentHashes(.sent(print.content)))
        savedPrint = nil
        if let base, !print.sameButView(base) { self.base = nil }
    }

    /// After a 409: may the stored board be saved over? Yes when the camera is all that separates it from what the
    /// server held before or from an attempt of ours. Then its version and asset list are adopted.
    private func adoptStored() async throws -> Bool {
        if stored == nil, uncertain.isEmpty { return false }
        let record = try await opts.api.getBoard(opts.boardId)
        // Only a board that moved can be worth another try (and a retry cannot loop).
        if record.meta.version == version { return false }
        guard let data = record.data, let found = await BoardSync.hash(data) else { return false }
        var agreed: [Data] = []
        if let stored { agreed = await BoardSync.contentHashes(stored) }
        if !agreed.contains(found) {
            if !uncertain.contains(found) { return false }
            // The server holds a lost save of ours, not what was last agreed on.
            base = nil
        } else if !uncertain.isSubset(of: agreed), record.meta.version != version + 1 {
            // The content last agreed on. If a save of other content went unanswered, it may have arrived and been
            // undone elsewhere since (two writes or more): saving again would bring it back. One write cannot be both.
            return false
        }
        uncertain.removeAll()
        stored = .read(data)
        savedPrint = nil
        version = record.meta.version
        known = Set(record.assets.map(\.id))
        forgetQuota()
        return true
    }

    private func fail(_ error: Error) async {
        message = Api.errorText(error)
        let failure = error as? ApiFailure
        switch failure?.status {
        case 401: blocked = .signedout
        case 409 where failure?.code == "shared":
            blocked = .shared
            message = ""
            clearTimer()
            // After this attempt has finished (the caller pauses and replaces this object).
            Task { @MainActor in opts.onShared?() }
        case 409:
            blocked = .conflict
            message = "This board was changed somewhere else."
        case 404:
            let same: Bool
            do { same = try await opts.verifyUser() } catch { return retryLater(error) }
            blocked = same ? .gone : .signedout
            message = same ? "This board no longer exists on the server." : "You are no longer signed in to this account."
        case 413: problem = .toolarge
        default:
            if Api.isTransient(error) { return retryLater(error) }
            log.error("Saving the board failed: \(error.logged, privacy: .public)")
            problem = .failed
        }
    }

    private func retryLater(_ error: Error) {
        problem = .retrying
        message = Api.errorText(error)
        let delay = min(BoardSync.retryMaxMs, BoardSync.retryFirstMs * pow(2, Double(failures)))
        failures += 1
        clearTimer()
        schedule(delay)
    }

    private func emit() {
        let status = self.status
        if status == lastStatus { return }
        lastStatus = status
        opts.onStatus?(status, message)
    }
}
