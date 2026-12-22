import Foundation

/// src/home/localboards.ts: the boards kept on this Mac (signed out), what belongs to them, and the cleanup of unused
/// files. Where they are: LocalDatabase.
///
/// Files are shared: one is removed only when NO board mentions it, and only while no window has a board open (such a
/// window may still undo a deletion); at launch only those older than `orphanGraceMs` go, right after a board was deleted
/// also the ones it leaves behind.
///
/// A deleted board stays marked as deleted, so that nothing that still has it open can bring it back.
enum LocalBoards {
    static let firstId = "first"
    static let firstName = "My board"
    static let untitledName = "Untitled board"
    /// Unused files stored more recently than this are kept.
    static let orphanGraceMs = 24.0 * 60 * 60 * 1000
    static let nameMax = 120

    private static let gcLock = "quickwb-gc"
    private static let boardLock = "quickwb-board"

    static func lockName(_ id: String) -> String { "\(boardLock):\(id)" }

    // MARK: Catalog

    struct LocalBoard: Sendable, Identifiable {
        let id: String
        /// nil: never named.
        let customName: String?
        let name: String
        /// ms since the epoch; 0 when unknown.
        let updatedAt: Double
        /// Where the board is stored.
        var file: URL?

        /// { document, prefs, theme }, read from disk now (away from the main thread, please); nil when it cannot be.
        var record: JSONValue? { file.flatMap { try? Data(contentsOf: $0, options: .mappedIfSafe) }.flatMap { try? JSONValue(parsing: $0) } }
    }

    struct Catalog: Sendable {
        /// Newest first.
        let boards: [LocalBoard]
        /// Ids that have ever been used, deleted ones included.
        let used: Set<String>
        let deleted: Set<String>
    }

    static func readCatalog(_ entries: [LocalDatabase.Entry]) -> Catalog {
        let deleted = Set(entries.filter { $0.meta?["deleted"]?.boolValue == true }.map(\.id))
        let boards = entries.compactMap { entry -> LocalBoard? in
            guard let savedAt = entry.savedAt, !deleted.contains(entry.id) else { return nil }
            var customName: String?
            if let name = entry.meta?["name"]?.stringValue.map(trim), !name.isEmpty { customName = Serialize.prefix(name, nameMax) }
            return LocalBoard(
                id: entry.id, customName: customName, name: customName ?? (entry.id == firstId ? firstName : untitledName),
                updatedAt: savedAt.isFinite && savedAt > 0 ? savedAt : 0)
        }
        return Catalog(
            boards: boards.sorted { $0.updatedAt != $1.updatedAt ? $0.updatedAt > $1.updatedAt : $0.id < $1.id }, used: Set(entries.map(\.id)),
            deleted: deleted)
    }

    private static func trim(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The board to open. `wanted` (from the address) is taken or nothing: nil when there is no such board. Without it:
    /// the one remembered, else the newest, else the first board while it was never used; nil when a new one has to be made.
    static func pickBoard(_ catalog: Catalog, _ wanted: String?, _ remembered: String?) -> String? {
        func exists(_ id: String) -> Bool { catalog.boards.contains { $0.id == id } || (id == firstId && !catalog.used.contains(firstId)) }
        if let wanted { return exists(wanted) ? wanted : nil }
        if let remembered, exists(remembered) { return remembered }
        return catalog.boards.first?.id ?? (catalog.used.contains(firstId) ? nil : firstId)
    }

    /// "Untitled board", else "Untitled board 2", ...
    static func freeName(_ taken: some Sequence<String>, _ base: String = untitledName) -> String {
        let have = Set(taken)
        if !have.contains(base) { return base }
        var n = 2
        while have.contains("\(base) \(n)") { n += 1 }
        return "\(base) \(n)"
    }

    // MARK: Unused files

    /// Every asset id a stored record mentions; nil when the record cannot be read.
    static func recordAssetIds(_ record: JSONValue?) -> Set<String>? {
        guard let document = record?["document"], case .array(let elements)? = document["elements"] else { return nil }
        // Both as stored (an element this version cannot read keeps its file) and as loaded.
        var ids = Serialize.referencedAssetIds(Serialize.sanitizeDocument(document).elements)
        for el in elements { if let id = el["assetId"]?.stringValue { ids.insert(id) } }
        return ids
    }

    /// Ids of stored assets no board uses, `used` being what each board uses. Nothing at all when that is unknown (nil) for
    /// one of them. With `minAge`, only assets stored longer ago than that, and those in `left` whatever their age.
    static func orphanedAssets(
        _ used: some Sequence<Set<String>?>, _ stored: [LocalDatabase.Stored], now: Double, minAge: Double? = nil, left: Set<String> = []
    ) -> [String] {
        var all = Set<String>()
        for ids in used {
            guard let ids else { return [] }
            all.formUnion(ids)
        }
        return stored.filter { asset in
            if all.contains(asset.id) { return false }
            guard let minAge, !left.contains(asset.id) else { return true }
            return now - asset.storedAt > minAge
        }.map(\.id)
    }

    // MARK: Database

    /// Milliseconds since the epoch.
    static func now() -> Double { (Date().timeIntervalSince1970 * 1000).rounded(.down) }

    /// The boards of this Mac. Throws when there is no usable storage.
    @MainActor static func openDb() async throws -> LocalDatabase { try await openDb(AppModel.shared.storage) }

    /// The boards kept in `storage` (its folder "Local").
    static func openDb(_ storage: URL) async throws -> LocalDatabase {
        let db = try LocalDatabase.open(storage.appending(path: "Local", directoryHint: .isDirectory))
        // Proves that it can be read.
        _ = try await db.run { try $0.entries() }
        return db
    }

    static func loadCatalog(_ db: LocalDatabase) async throws -> Catalog { try await db.run { try catalog($0) } }

    static func catalog(_ db: LocalDatabase) throws -> Catalog {
        let read = readCatalog(try db.entries())
        let boards = read.boards.map { board -> LocalBoard in
            var board = board
            board.file = db.recordFile(board.id)
            return board
        }
        return Catalog(boards: boards, used: read.used, deleted: read.deleted)
    }

    struct Snapshot: Sendable {
        /// The board's record; nil when it was never saved or cannot be read.
        let saved: JSONValue?
        /// There is a file, but not one that can be read. It is kept aside when the board is saved.
        let unreadable: Bool
        /// The assets that record mentions, as far as they are there.
        let assets: [Asset]
    }

    static func readSnapshot(_ db: LocalDatabase, _ id: String) async throws -> Snapshot { try await db.run { snapshot($0, id) } }

    static func snapshot(_ db: LocalDatabase, _ id: String) -> Snapshot {
        do {
            let saved = try db.record(id)
            if saved != nil, saved?["document"]?.objectValue == nil { throw BoardFileError.notABoard }
            let needed = recordAssetIds(saved) ?? []
            return Snapshot(saved: saved, unreadable: false, assets: needed.sorted().compactMap(db.asset))
        } catch {
            db.markDamaged(id)
            return Snapshot(saved: nil, unreadable: true, assets: [])
        }
    }

    // MARK: Locks

    /// One window at a time cleans up, or takes a board while nobody cleans up.
    static func withCleanupLock<T>(_ db: LocalDatabase, _ work: () async throws -> T) async throws -> T {
        let lock = try await db.locks.request(gcLock)
        defer { lock.release() }
        return try await work()
    }

    /// Remove the assets no board uses (best effort): see `orphanedAssets`. Call inside withCleanupLock, before taking a
    /// board lock: with any board open anywhere nothing is removed.
    static func removeOrphans(_ db: LocalDatabase, now: Double = now(), minAge: Double? = orphanGraceMs, left: Set<String> = []) async {
        try? await db.run { db in
            let entries = try db.entries()
            if db.locks.anyHeld(boardLock, among: entries.map { lockName($0.id) } + [lockName(firstId)]) { return }
            // What a crash in the middle of deleting a board left there.
            let deleted = readCatalog(entries).deleted
            for id in deleted { try db.deleteRecord(id) }
            db.removeLeftovers(now, orphanGraceMs)
            let stored = try db.storedAssets()
            if !stored.contains(where: { left.contains($0.id) || now - $0.storedAt > minAge ?? -.infinity }) { return }
            let used = entries.lazy.filter { !deleted.contains($0.id) }.map { $0.damaged ? nil : $0.savedAt == nil ? [] : db.assetIds($0.id) }
            for id in orphanedAssets(used, stored, now: now, minAge: minAge, left: left) { db.deleteAsset(id) }
        }
    }

    // MARK: Changes

    struct NewLocalBoard: Sendable {
        var name: String
        /// { document, prefs, theme }; see `record(_:_:_:)`.
        var record: JSONValue
        var assets: [Asset] = []
    }

    /// What is stored of a board.
    static func record(_ doc: DocumentData, _ prefs: Style, _ theme: ThemeName) -> JSONValue {
        var document: JSONObject = ["elements": .array(doc.elements.map(\.json))]
        if let camera = doc.camera { document["camera"] = camera.json }
        return ["document": .object(document), "prefs": prefs.json, "theme": .string(theme.rawValue)]
    }

    /// Writes a board's record: what `record(_:_:_:)` gives, without ever holding it all as JSON values.
    static func writeRecord(_ db: LocalDatabase, _ id: String, _ doc: DocumentData, _ prefs: Style, _ theme: ThemeName, _ savedAt: Double) throws {
        try db.writeRecord(id, savedAt: savedAt) { write in
            var buffer = head(Serialize.referencedAssetIds(doc.elements), savedAt)
            buffer.append(contentsOf: #","document":{"elements":["#.utf8)
            for (i, el) in doc.elements.enumerated() {
                if i > 0 { buffer.append(0x2C) }
                el.json.write(to: &buffer)
                if buffer.count >= 1 << 20 {
                    try write(Data(buffer))
                    buffer.removeAll(keepingCapacity: true)
                }
            }
            buffer.append(0x5D)
            if let camera = doc.camera {
                buffer.append(contentsOf: #","camera":"#.utf8)
                camera.json.write(to: &buffer)
            }
            buffer.append(contentsOf: #"},"prefs":"#.utf8)
            prefs.json.write(to: &buffer)
            buffer.append(contentsOf: #","theme":"\#(theme.rawValue)"}"#.utf8)
            try write(Data(buffer))
        }
    }

    private static func head(_ assetIds: Set<String>, _ savedAt: Double) -> [UInt8] {
        var out = Array(#"{"assetIds":"#.utf8)
        JSONValue(assetIds.sorted()).write(to: &out)
        out.append(contentsOf: #","savedAt":"#.utf8)
        JSONValue.number(savedAt).write(to: &out)
        return out
    }

    /// Files to be stored for a new board, and its record: an id another file on this Mac already has gets a new one (an
    /// imported file is untrusted and must not replace another board's files).
    static func withFreshAssetIds(
        _ record: JSONValue, _ assets: [Asset], _ taken: (String) -> Bool, _ makeId: () -> String
    ) -> (record: JSONValue, assets: [Asset]) {
        var renamed: [String: String] = [:]
        let out = assets.map { a -> Asset in
            if !taken(a.id) { return a }
            let id = makeId()
            renamed[a.id] = id
            return Asset(id: id, data: a.data, mime: a.mime, name: a.name)
        }
        guard !renamed.isEmpty, case .object(var root) = record, case .object(var document)? = root["document"],
            case .array(let elements)? = document["elements"]
        else { return (record, out) }
        document["elements"] = .array(elements.map { el in
            guard case .object(var o) = el, let old = o["assetId"]?.stringValue, let id = renamed[old] else { return el }
            o["assetId"] = .string(id)
            return .object(o)
        })
        root["document"] = .object(document)
        return (.object(root), out)
    }

    /// Store a new board with its files; returns its id.
    static func createLocalBoard(_ db: LocalDatabase, _ board: NewLocalBoard) async throws -> String {
        try await withCleanupLock(db) {
            var id = Serialize.randomId()
            var lock: LocalLock?
            if try await !loadCatalog(db).used.contains(firstId) {
                // Not while a window has the (still unsaved) first board open: its autosave would take this one over.
                lock = db.locks.tryLock(lockName(firstId))
                if lock != nil { id = firstId }
            }
            defer { lock?.release() }
            let boardId = id
            try await db.run { db in
                let savedAt = now()
                let (record, assets) = withFreshAssetIds(board.record, board.assets, db.hasAsset, Serialize.randomId)
                do {
                    // The files first: a board never names one that is not there.
                    for asset in assets { try db.writeAsset(asset, savedAt) }
                    try db.writeMeta(boardId, ["name": .string(Serialize.prefix(board.name, nameMax))])
                    try db.writeRecord(boardId, savedAt: savedAt) { write in
                        var members = record.objectValue ?? [:]
                        members["assetIds"] = nil
                        members["savedAt"] = nil
                        var rest = JSONValue.object(members).data()
                        var out = Data(head(recordAssetIds(record) ?? [], savedAt))
                        if members.isEmpty { out.append(0x7D) } else {
                            rest[rest.startIndex] = 0x2C
                            out.append(rest)
                        }
                        try write(out)
                    }
                } catch {
                    // All or nothing (a full disk): what was written would only take room.
                    try? db.forget(boardId)
                    for asset in assets { db.deleteAsset(asset.id) }
                    throw error
                }
            }
            return boardId
        }
    }

    static func renameLocalBoard(_ db: LocalDatabase, _ id: String, _ name: String) async throws {
        try await db.run { try $0.writeMeta(id, ["name": .string(Serialize.prefix(name, nameMax))]) }
    }

    enum DeleteResult: Sendable { case deleted, open }

    /// `.open`: a window has the board open (its autosave would be lost), nothing was deleted.
    static func deleteLocalBoard(_ db: LocalDatabase, _ id: String) async throws -> DeleteResult {
        guard let lock = db.locks.tryLock(lockName(id)) else { return .open }
        let left: Set<String>
        do {
            defer { lock.release() }
            left = try await db.run { db in
                let ids = db.assetIds(id) ?? []
                try db.writeMeta(id, ["deleted": true])
                try db.deleteRecord(id)
                return ids
            }
        }
        try await withCleanupLock(db) { await removeOrphans(db, left: left) }
        return .deleted
    }
}
