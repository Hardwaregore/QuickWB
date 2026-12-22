import CryptoKit
import Foundation
import Synchronization

/// The folder with the boards kept on this Mac (the web app's IndexedDB "quickwb"):
///
///     Boards/<id>/board.json   { assetIds, savedAt, document, prefs, theme }
///     Boards/<id>/meta.json    { id, name?, deleted? }, apart from the board so that autosave never touches it
///     Files/<id>               the bytes of an image or file; shared by every board
///     Files/<id>.json          { id, mime, name, storedAt }, written after the bytes: without it the file does not count
///     Locks/                   see LocalLocks
///
/// A file is written beside its place, flushed, and then takes its place in one step: a crash or a full disk leaves the
/// old one as it was. One queue does all the work, so calls never overlap; other copies of the app are kept apart by the
/// locks.
final class LocalDatabase: @unchecked Sendable {
    let folder: URL
    let locks: LocalLocks
    private let queue = DispatchQueue(label: "quickwb.boards", qos: .userInitiated)
    private static let opened = Mutex<[String: LocalDatabase]>([:])

    private init(_ folder: URL) {
        self.folder = folder
        locks = LocalLocks(folder.appending(path: "Locks", directoryHint: .isDirectory))
    }

    /// The one of this process for `folder`, which is made when it is not there. Throws when it cannot be used.
    static func open(_ folder: URL) throws -> LocalDatabase {
        let db = opened.withLock { all -> LocalDatabase in
            let key = folder.standardizedFileURL.path
            let db = all[key] ?? LocalDatabase(folder)
            all[key] = db
            return db
        }
        for name in ["Boards", "Files", "Locks"] {
            try FileManager.default.createDirectory(at: folder.appending(path: name, directoryHint: .isDirectory), withIntermediateDirectories: true)
        }
        return db
    }

    /// Runs `work` on the database's queue.
    func run<T: Sendable>(_ work: @escaping @Sendable (LocalDatabase) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { k in
            queue.async { k.resume(with: Result { try autoreleasepool { try work(self) } }) }
        }
    }

    /// The same, and waits for it: for the last save of a process that is about to end.
    func runNow<T>(_ work: (LocalDatabase) throws -> T) throws -> T { try queue.sync { try work(self) } }

    // MARK: Names

    /// A file name for an id, which may come from a file somebody sent: the id itself when it is plain, else its hash.
    /// Capitals count as not plain, because the disk does not tell "a" from "A".
    static func fileKey(_ id: String) -> String {
        let plain = (1...64).contains(id.utf8.count) && id.utf8.allSatisfy { (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D || $0 == 0x5F }
        if plain { return id }
        return "x" + SHA256.hash(data: Data(id.utf8)).map { ($0 < 16 ? "0" : "") + String($0, radix: 16) }.joined()
    }

    private var boards: URL { folder.appending(path: "Boards", directoryHint: .isDirectory) }
    private var files: URL { folder.appending(path: "Files", directoryHint: .isDirectory) }
    private func boardFolder(_ id: String) -> URL { boards.appending(path: Self.fileKey(id), directoryHint: .isDirectory) }
    func recordFile(_ id: String) -> URL { boardFolder(id).appending(path: "board.json", directoryHint: .notDirectory) }
    func metaFile(_ id: String) -> URL { boardFolder(id).appending(path: "meta.json", directoryHint: .notDirectory) }
    func assetFile(_ id: String) -> URL { files.appending(path: Self.fileKey(id), directoryHint: .notDirectory) }
    private func infoFile(_ id: String) -> URL { files.appending(path: Self.fileKey(id) + ".json", directoryHint: .notDirectory) }

    // MARK: Files

    private static let temporary = ".quickwb-new-"
    private static let unreadable = "unreadable-"

    /// Puts `parts` where `url` is. `date`: the file's modification date.
    static func replace(_ url: URL, date: Date? = nil, _ parts: (_ write: (Data) throws -> Void) throws -> Void) throws {
        let temp = url.deletingLastPathComponent().appending(path: temporary + UUID().uuidString, directoryHint: .notDirectory)
        func failure() -> POSIXError { POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let fd = Darwin.open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        if fd < 0 { throw failure() }
        var done = false
        defer { if !done { unlink(temp.path) } }
        do {
            defer { close(fd) }
            try parts { data in
                try data.withUnsafeBytes { bytes in
                    var at = 0
                    while at < bytes.count {
                        // write(2) refuses 2 GB and more at once.
                        let n = Darwin.write(fd, bytes.baseAddress! + at, min(bytes.count - at, 1 << 28))
                        if n < 0 {
                            if errno == EINTR { continue }
                            throw failure()
                        }
                        at += n
                    }
                }
            }
            if let date {
                let t = date.timeIntervalSince1970
                let spec = timespec(tv_sec: Int(t.rounded(.down)), tv_nsec: Int((t - t.rounded(.down)) * 1e9))
                _ = [spec, spec].withUnsafeBufferPointer { futimens(fd, $0.baseAddress) }
            }
            // The bytes reach the disk before the name does.
            if fcntl(fd, F_BARRIERFSYNC) != 0, fsync(fd) != 0 { throw failure() }
        }
        if rename(temp.path, url.path) != 0 { throw failure() }
        done = true
    }

    static func isMissing(_ error: any Error) -> Bool {
        if let e = error as? POSIXError { return e.code == .ENOENT }
        return (error as? CocoaError)?.code == .fileReadNoSuchFile || (error as? CocoaError)?.code == .fileNoSuchFile
    }

    private func json(_ url: URL) throws -> JSONValue? {
        do { return try JSONValue(parsing: Data(contentsOf: url, options: .mappedIfSafe)) } catch {
            if Self.isMissing(error) { return nil }
            throw error
        }
    }

    // MARK: Boards (on the queue, or from tests)

    struct Entry: Sendable {
        let id: String
        /// nil: there is no board.json.
        let savedAt: Double?
        /// { id, name?, deleted? }
        let meta: JSONValue?
        /// Something in the folder could not be read: nothing it might use may be deleted.
        let damaged: Bool
    }

    /// Everything in Boards/, without reading the boards themselves.
    func entries() throws -> [Entry] {
        let folders = try FileManager.default.contentsOfDirectory(at: boards, includingPropertiesForKeys: [.isDirectoryKey], options: .skipsHiddenFiles)
        return folders.compactMap { dir in
            guard (try? dir.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true else { return nil }
            let key = dir.lastPathComponent
            let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
            var damaged = names.contains { $0.hasPrefix(Self.unreadable) }
            var meta: JSONValue?
            do { meta = try json(dir.appending(path: "meta.json", directoryHint: .notDirectory)) } catch { damaged = true }
            var savedAt: Double?
            let record = dir.appending(path: "board.json", directoryHint: .notDirectory)
            if let values = try? record.resourceValues(forKeys: [.contentModificationDateKey, .isRegularFileKey]), values.isRegularFile == true {
                savedAt = (values.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000
            }
            if savedAt == nil, meta == nil, !damaged { return nil }
            let id = meta?["id"]?.stringValue ?? key
            return Entry(id: Self.fileKey(id) == key ? id : key, savedAt: savedAt, meta: meta, damaged: damaged)
        }
    }

    /// The stored record; nil when there is none. Throws when it is there but cannot be read.
    func record(_ id: String) throws -> JSONValue? { try json(recordFile(id)) }

    /// Writes a board. A file that could not be read is moved aside first, never replaced.
    func writeRecord(_ id: String, savedAt: Double, _ body: (_ write: (Data) throws -> Void) throws -> Void) throws {
        try FileManager.default.createDirectory(at: boardFolder(id), withIntermediateDirectories: true)
        if damagedRecords.contains(id) {
            let aside = boardFolder(id).appending(path: "\(Self.unreadable)\(Int(max(0, min(savedAt, 1e15)))).json", directoryHint: .notDirectory)
            if rename(recordFile(id).path, aside.path) != 0, errno != ENOENT { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            damagedRecords.remove(id)
        }
        try Self.replace(recordFile(id), date: Date(timeIntervalSince1970: savedAt / 1000), body)
    }

    /// Boards whose file was there but could not be read. Only used on the queue.
    private var damagedRecords: Set<String> = []
    func markDamaged(_ id: String) { damagedRecords.insert(id) }

    func deleteRecord(_ id: String) throws {
        if unlink(recordFile(id).path) != 0, errno != ENOENT { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        damagedRecords.remove(id)
    }

    /// Undoes the creation of a board.
    func forget(_ id: String) throws { try FileManager.default.removeItem(at: boardFolder(id)) }

    func meta(_ id: String) -> JSONValue? { (try? json(metaFile(id))) ?? nil }

    func writeMeta(_ id: String, _ meta: JSONObject) throws {
        try FileManager.default.createDirectory(at: boardFolder(id), withIntermediateDirectories: true)
        var meta = meta
        meta["id"] = .string(id)
        try Self.replace(metaFile(id)) { try $0(JSONValue.object(meta).data()) }
    }

    /// The first bytes of a board's file hold the ids of the files it uses, written with it: that spares reading it all.
    func assetIds(_ id: String) -> Set<String>? {
        guard let data = try? Data(contentsOf: recordFile(id), options: .mappedIfSafe) else { return nil }
        let head = Data(#"{"assetIds":["#.utf8)
        if data.prefix(head.count) == head {
            var i = head.count
            var quoted = false
            while i < data.count, i < 1 << 24 {
                let b = data[i]
                if quoted, b == 0x5C { i += 1 } else if b == 0x22 { quoted.toggle() } else if !quoted, b == 0x5D {
                    if case .array(let ids)? = try? JSONValue(parsing: data[(head.count - 1)...i]) { return Set(ids.compactMap(\.stringValue)) }
                    break
                }
                i += 1
            }
        }
        return (try? JSONValue(parsing: data)).flatMap(LocalBoards.recordAssetIds)
    }

    // MARK: Assets

    struct Stored: Sendable, Equatable {
        let id: String
        /// ms since the epoch; 0 when unknown.
        let storedAt: Double
    }

    func hasAsset(_ id: String) -> Bool {
        access(assetFile(id).path, F_OK) == 0 && access(infoFile(id).path, F_OK) == 0
    }

    func writeAsset(_ asset: Asset, _ now: Double) throws {
        try Self.replace(assetFile(asset.id)) { try $0(asset.data) }
        let info: JSONValue = ["id": .string(asset.id), "mime": .string(asset.mime), "name": .string(asset.name), "storedAt": .number(now)]
        try Self.replace(infoFile(asset.id)) { try $0(info.data()) }
    }

    /// nil when it is not there. The bytes stay on disk until they are looked at.
    func asset(_ id: String) -> Asset? {
        guard let info = (try? json(infoFile(id))) ?? nil, info["id"]?.stringValue == id, let data = try? Data(contentsOf: assetFile(id), options: .mappedIfSafe) else {
            return nil
        }
        return Asset(id: id, data: data, mime: info["mime"]?.stringValue ?? "application/octet-stream", name: info["name"]?.stringValue ?? "file")
    }

    func storedAssets() throws -> [Stored] {
        try FileManager.default.contentsOfDirectory(at: files, includingPropertiesForKeys: nil, options: .skipsHiddenFiles).compactMap { url in
            guard url.pathExtension == "json", let info = (try? json(url)) ?? nil, let id = info["id"]?.stringValue else { return nil }
            let at = info["storedAt"]?.doubleValue ?? 0
            return Stored(id: id, storedAt: at.isFinite ? at : 0)
        }
    }

    func deleteAsset(_ id: String) {
        // The bytes last: a file without its description does not count and goes with the leftovers.
        unlink(infoFile(id).path)
        unlink(assetFile(id).path)
    }

    /// What a crash in the middle of writing left behind, once it is older than `age` ms.
    func removeLeftovers(_ now: Double, _ age: Double) {
        let manager = FileManager.default
        func old(_ url: URL) -> Bool {
            guard let date = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate else { return false }
            return now - date.timeIntervalSince1970 * 1000 > age
        }
        let folders = [files] + ((try? manager.contentsOfDirectory(at: boards, includingPropertiesForKeys: nil)) ?? [])
        for dir in folders {
            for url in (try? manager.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
                let name = url.lastPathComponent
                let lone = dir == files && !name.hasPrefix(".") && url.pathExtension != "json" && access(url.path + ".json", F_OK) != 0
                if name.hasPrefix(Self.temporary) || lone, old(url) { unlink(url.path) }
            }
        }
    }
}
