import AppKit
import Foundation
import Observation

/// `off`: this window does not save (another window has the board, or there is no storage).
enum LocalSaveStatus: String, Sendable { case saved, saving, failed, off }

/// src/io/persist.ts: autosave of a board to this Mac, so that it survives quitting. Where it goes is in LocalBoards.
///
/// Every failure (no storage, a full disk, a file that cannot be read) is survived: the board stays usable, and what was
/// stored before stays as it was.
///
/// Several windows: only one may write a board, the one that holds its lock. Others load the saved board but do not
/// autosave; they wait for the lock and take over when it is given up (that window closed). Unused files are removed when
/// a board is opened, only while no window has any board open.
@MainActor @Observable final class LocalPersistence {
    /// The board that was opened.
    let boardId: String
    /// The board asked for does not exist: nothing was loaded and nothing is saved.
    let missing: Bool
    /// A saved board was loaded.
    private(set) var restored = false
    /// Its name; nil when it was never given one.
    private(set) var name: String?
    /// Another window has the board: this one does not autosave until that changes.
    private(set) var otherTabOpen = false
    private(set) var status = LocalSaveStatus.off
    /// Something to tell the user about opening the board (its file could not be read), or nil.
    private(set) var problem: String?

    @ObservationIgnored private let store: Store
    @ObservationIgnored private let db: LocalDatabase?
    @ObservationIgnored private let timers: any LiveTimers
    @ObservationIgnored private var lock: LocalLock?
    @ObservationIgnored private var timer: Int?
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var active = false
    @ObservationIgnored private var disposed = false
    /// The board was deleted while this window waited for it: it can only be saved to a file.
    @ObservationIgnored private var deleted = false
    /// It is on disk, or was at least once.
    @ObservationIgnored private var stored = false
    @ObservationIgnored private var failed = false
    @ObservationIgnored private var writing: Task<Void, Never>?
    @ObservationIgnored private var takeOver: Task<Void, Never>?
    @ObservationIgnored private var listeners: [(LocalSaveStatus) -> Void] = []
    @ObservationIgnored private var starters: [() -> Void] = []
    @ObservationIgnored private var unsubscribe: (@MainActor () -> Void)?
    @ObservationIgnored private var observers: [any NSObjectProtocol] = []

    /// Debounce for small boards / for big ones.
    static let saveDelayMs = 150.0
    static let saveDelayBigMs = 400.0
    static let bigDocumentElements = 2000
    private static let watched: Set<ChangeKind> = [.elements, .camera, .prefs, .theme, .assets]

    static let otherTabNotice = "This board is open in another window. Changes here are not saved automatically."
    static let unreadableNote = "The saved board could not be read, so an empty one is shown. The old file is kept."

    private init(_ store: Store, _ db: LocalDatabase?, _ boardId: String, missing: Bool, _ timers: any LiveTimers) {
        self.store = store; self.db = db; self.boardId = boardId; self.missing = missing; self.timers = timers
    }

    /// 1. Opens the database, removes unused files, takes the board's lock (see above) and loads the saved board (if any)
    ///    into the store: assets first, then the sanitised document, prefs and theme. With no saved theme, the Mac's.
    ///    `boardId`: the board to open, or nil: `remembered`, else the newest (LocalBoards.pickBoard).
    /// 2. The window with the lock saves, debounced (150 ms, 400 ms for big boards), on changes of the elements, camera,
    ///    prefs, theme and assets, and at once when the app is left, put to sleep or quit. A save writes the files not
    ///    stored yet, then the board.
    /// 3. A window that could not take the lock waits for it; when granted it reloads the saved board (keeping its camera)
    ///    unless it has edits of its own (then it keeps those), and starts autosaving.
    static func initPersistence(
        _ store: Store, boardId wanted: String? = nil, remembered: String? = nil, storage: URL? = nil, timers: any LiveTimers = SystemTimers.shared
    ) async -> LocalPersistence {
        do {
            let db = try await LocalBoards.openDb(storage ?? AppModel.shared.storage)
            var id = LocalBoards.pickBoard(try await LocalBoards.loadCatalog(db), wanted, remembered)
            // Every board was deleted: start a new one.
            if id == nil, wanted == nil {
                id = try await LocalBoards.createLocalBoard(
                    db, LocalBoards.NewLocalBoard(name: LocalBoards.untitledName, record: ["document": ["elements": []]]))
            }
            guard let id else { return LocalPersistence(store, nil, wanted ?? LocalBoards.firstId, missing: true, timers) }
            let made = LocalPersistence(store, db, id, missing: false, timers)
            // Clean up and take the board in one step, so that no other window cleans up in between.
            made.lock = try await LocalBoards.withCleanupLock(db) {
                await LocalBoards.removeOrphans(db)
                return db.locks.tryLock(LocalBoards.lockName(id))
            }
            let snapshot = await made.read(db)
            made.name = try? await LocalBoards.loadCatalog(db).boards.first { $0.id == id }?.customName
            made.start(snapshot)
            return made
        } catch {
            // Persistence unavailable; keep going in memory.
            store.setTheme(Theme.ofSystem)
            return LocalPersistence(store, nil, wanted ?? LocalBoards.firstId, missing: false, timers)
        }
    }

    // MARK: Loading

    private struct Loaded: Sendable {
        let snapshot: LocalBoards.Snapshot
        let doc: DocumentData?
        let prefs: Style
        let theme: ThemeName?
        let deleted: Bool
    }

    private func read(_ db: LocalDatabase) async -> Loaded {
        let id = boardId
        let loaded = try? await db.run { db -> Loaded in
            let snapshot = LocalBoards.snapshot(db, id)
            let saved = snapshot.saved
            return Loaded(
                snapshot: snapshot, doc: saved.map { Serialize.sanitizeDocument($0["document"]) },
                prefs: Serialize.sanitizeStyle(saved?["prefs"], Elements.defaultPrefs()), theme: saved?["theme"]?.stringValue.flatMap(ThemeName.init),
                deleted: db.meta(id)?["deleted"]?.boolValue == true)
        }
        return loaded ?? Loaded(
            snapshot: LocalBoards.Snapshot(saved: nil, unreadable: true, assets: []), doc: nil, prefs: Elements.defaultPrefs(), theme: nil, deleted: false)
    }

    /// Load a snapshot into the store; false when there is no saved board.
    @discardableResult private func apply(_ loaded: Loaded, keepCamera: Bool) -> Bool {
        guard var doc = loaded.doc else { return false }
        let needed = Serialize.referencedAssetIds(doc.elements)
        for asset in loaded.snapshot.assets where needed.contains(asset.id) { store.assets.put(asset) }
        if keepCamera { doc.camera = nil }
        store.loadDocument(doc)
        store.setPrefs(StylePatch(loaded.prefs))
        store.setTheme(loaded.theme ?? Theme.ofSystem)
        return true
    }

    private func start(_ loaded: Loaded) {
        restored = apply(loaded, keepCamera: false)
        if !restored { store.setTheme(Theme.ofSystem) }
        if loaded.snapshot.unreadable { problem = Self.unreadableNote }
        stored = restored
        unsubscribe = store.subscribe { [weak self] changed in
            if !changed.isDisjoint(with: Self.watched) { self?.schedule() }
        }
        if lock != nil { return startAutosave() }
        otherTabOpen = true
        guard let db else { return }
        let name = LocalBoards.lockName(boardId)
        takeOver = Task { [weak self] in
            // The other window closed: take over.
            guard let lock = try? await db.locks.request(name) else { return }
            await self?.takeOver(lock, db)
        }
    }

    private func takeOver(_ lock: LocalLock, _ db: LocalDatabase) async {
        guard !disposed else { return lock.release() }
        let loaded = await read(db)
        guard !disposed else { return lock.release() }
        otherTabOpen = false
        if loaded.deleted {
            lock.release()
            deleted = true
            return report(.failed)
        }
        self.lock = lock
        let changed = edited
        if !changed {
            stored = loaded.doc != nil
            apply(loaded, keepCamera: true)
        }
        dirty = changed
        startAutosave()
    }

    private func startAutosave() {
        guard !active, !disposed else { return }
        active = true
        let center = NotificationCenter.default
        func on(_ center: NotificationCenter, _ name: Notification.Name, _ act: @escaping @MainActor (LocalPersistence) -> Void) {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { if let self { act(self) } }
            })
        }
        on(center, NSApplication.didResignActiveNotification) { me in Task { await me.flush() } }
        on(center, NSApplication.willTerminateNotification) { $0.flushNow() }
        on(NSWorkspace.shared.notificationCenter, NSWorkspace.willSleepNotification) { $0.flushNow() }
        report(.saved)
        if dirty { schedule() }
        for start in starters { start() }
        starters = []
    }

    // MARK: Saving

    private var edited: Bool { store.canUndo || store.hasUncommitted }

    /// Leaving now could lose something.
    var unsaved: Bool { missing ? false : active ? dirty || writing != nil : edited }

    private func report(_ next: LocalSaveStatus) {
        if next == status { return }
        status = next
        for listener in listeners { listener(next) }
    }

    /// Called with the status now and on every change.
    func watch(_ listener: @escaping (LocalSaveStatus) -> Void) {
        listeners.append(listener)
        listener(status)
    }

    /// Called once this window autosaves (at once when it already does; never without storage).
    func whenAutosaving(_ start: @escaping () -> Void) {
        if active { start() } else { starters.append(start) }
    }

    private func schedule() {
        dirty = true
        guard active else { return }
        report(failed ? .failed : .saving)
        guard timer == nil else { return }
        let delay = store.elements.count > Self.bigDocumentElements ? Self.saveDelayBigMs : Self.saveDelayMs
        timer = timers.setTimeout({ [weak self] in
            guard let self else { return }
            timer = nil
            Task { await self.save() }
        }, delay)
    }

    private struct Job: Sendable {
        let id: String
        let doc: DocumentData
        let prefs: Style
        let theme: ThemeName
        let assets: [Asset]
    }

    private func capture() -> Job {
        dirty = false
        return Job(id: boardId, doc: store.toDocument(), prefs: store.prefs, theme: store.theme, assets: store.assets.all())
    }

    /// The files first: a saved board never names one that is not there. When one of them does not fit, the board itself is
    /// still written, and the save counts as failed.
    private nonisolated static func write(_ job: Job, _ db: LocalDatabase) throws {
        let now = LocalBoards.now()
        var problem: (any Error)?
        for asset in job.assets where !db.hasAsset(asset.id) {
            do { try db.writeAsset(asset, now) } catch { problem = problem ?? error }
        }
        try LocalBoards.writeRecord(db, job.id, job.doc, job.prefs, job.theme, now)
        if let problem { throw problem }
    }

    private func finish(_ result: Result<Void, any Error>) {
        writing = nil
        switch result {
        case .success:
            stored = true
            failed = false
            if !dirty { report(.saved) }
        case .failure(let error):
            NSLog("QuickWB: could not save the board: %@", error.logged)
            dirty = true // retry on the next change / flush
            failed = true
            report(.failed)
        }
    }

    /// One write at a time; changes made during one go into the next.
    private func save() async {
        while let running = writing { await running.value }
        guard dirty, active, let db else { return }
        let job = capture()
        let task = Task {
            let result: Result<Void, any Error>
            do { result = .success(try await db.run { try Self.write(job, $0) }) } catch { result = .failure(error) }
            finish(result)
        }
        writing = task
        await task.value
    }

    private func stopTimer() {
        if let timer { timers.clearTimeout(timer) }
        timer = nil
    }

    /// Write any pending changes right now.
    func flush() async {
        stopTimer()
        await save()
    }

    /// The same without coming back before it is done: the app is about to end.
    func flushNow() {
        stopTimer()
        guard dirty, active, let db else { return }
        let job = capture()
        do {
            try db.runNow { try Self.write(job, $0) }
            finish(.success(()))
        } catch {
            finish(.failure(error))
        }
    }

    /// flush(), and store the board even when nothing changed yet and it was never saved.
    func ensureSaved() async {
        if active, !stored { dirty = true }
        await flush()
        // A change made (or a failure) while that was being written.
        await flush()
    }

    /// There is storage to keep a name in.
    var canRename: Bool { db != nil && !deleted }

    func rename(_ name: String) async throws {
        guard let db, !deleted else { return }
        try await LocalBoards.renameLocalBoard(db, boardId, name)
        self.name = Serialize.prefix(name, LocalBoards.nameMax)
    }

    /// The screen is gone: writes what is left and gives the board to the next window.
    func dispose() {
        guard !disposed else { return }
        disposed = true
        takeOver?.cancel()
        unsubscribe?()
        unsubscribe = nil
        stopTimer()
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
        }
        observers = []
        listeners = []
        starters = []
        Task {
            await save()
            active = false
            lock?.release()
            lock = nil
        }
    }

    // MARK: Leaving

    /// The signed-out part of `leaveBoard` in src/home/board.ts: saves, and asks before something is lost.
    func leave(_ window: WindowModel) async -> Bool {
        await ensureSaved()
        if !unsaved { return true }
        return await window.confirm(
            title: "Some changes are not saved",
            message: otherTabOpen
                ? "This board is open in another window, so changes made here are not saved. If you continue they are lost."
                : "This Mac could not store them. If you continue they are lost; save the board to a file to keep them.",
            confirmLabel: "Lose changes", danger: true)
    }
}
