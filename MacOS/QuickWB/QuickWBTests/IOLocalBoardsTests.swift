import Foundation
import XCTest
@testable import QuickWB

/// tests/home.test.ts (boards of this browser, unused files), and the folder itself.
final class IOLocalBoardsTests: XCTestCase {
    typealias Entry = LocalDatabase.Entry
    private var storage: URL!

    override func setUpWithError() throws { storage = try IOTest.folder("boards") }
    override func tearDown() { try? FileManager.default.removeItem(at: storage) }

    private func record(_ elements: [WBElement], camera: Camera? = nil) -> JSONValue {
        LocalBoards.record(DocumentData(elements: elements, camera: camera), Elements.defaultPrefs(), .dark)
    }

    // MARK: Catalog

    private let catalog = LocalBoards.readCatalog([
        Entry(id: "first", savedAt: 5, meta: nil, damaged: false),
        Entry(id: "b", savedAt: 9, meta: ["name": "  Physics  "], damaged: false),
        Entry(id: "c", savedAt: 7, meta: ["deleted": true], damaged: false),
    ])

    func testListsBoardsNewestFirstWithoutTheDeletedOnes() {
        XCTAssertEqual(catalog.boards.map(\.id), ["b", "first"])
        XCTAssertEqual(catalog.boards.map(\.name), ["Physics", "My board"])
        XCTAssertEqual(catalog.boards.map(\.customName), ["Physics", nil])
        XCTAssertEqual(catalog.deleted, ["c"])
        let long = LocalBoards.readCatalog([Entry(id: "x", savedAt: .nan, meta: ["name": .string(String(repeating: "n", count: 300))], damaged: false)])
        XCTAssertEqual(long.boards[0].name.count, 120)
        XCTAssertEqual(long.boards[0].updatedAt, 0)
        XCTAssertEqual(LocalBoards.readCatalog([Entry(id: "x", savedAt: 1, meta: ["name": "  "], damaged: false)]).boards[0].name, "Untitled board")
    }

    func testPicksTheBoardToOpen() {
        XCTAssertEqual(LocalBoards.pickBoard(catalog, "first", nil), "first")
        XCTAssertNil(LocalBoards.pickBoard(catalog, "c", "first"), "deleted")
        XCTAssertNil(LocalBoards.pickBoard(catalog, "nope", nil))
        XCTAssertEqual(LocalBoards.pickBoard(catalog, nil, "first"), "first")
        XCTAssertEqual(LocalBoards.pickBoard(catalog, nil, "c"), "b", "the newest")
        let none = LocalBoards.readCatalog([])
        XCTAssertEqual(LocalBoards.pickBoard(none, nil, nil), "first")
        XCTAssertEqual(LocalBoards.pickBoard(none, "first", nil), "first")
        let gone = LocalBoards.readCatalog([Entry(id: "first", savedAt: nil, meta: ["deleted": true], damaged: false)])
        XCTAssertNil(LocalBoards.pickBoard(gone, nil, nil))
    }

    func testFindsAFreeName() {
        XCTAssertEqual(LocalBoards.freeName([]), "Untitled board")
        XCTAssertEqual(LocalBoards.freeName(["Untitled board", "Untitled board 2"]), "Untitled board 3")
        XCTAssertEqual(LocalBoards.freeName(["From this Mac"], "From this Mac"), "From this Mac 2")
    }

    // MARK: Unused files

    private let stored = [LocalDatabase.Stored(id: "a", storedAt: 0), .init(id: "b", storedAt: 0), .init(id: "c", storedAt: 900)]

    func testKeepsWhatAnyBoardUses() {
        let used: [Set<String>?] = [["a"], ["b"]]
        XCTAssertEqual(LocalBoards.orphanedAssets(used, stored, now: 1000), ["c"])
        XCTAssertEqual(LocalBoards.orphanedAssets(used, stored, now: 1000, minAge: 500), [])
        XCTAssertEqual(LocalBoards.orphanedAssets(used, stored, now: 1000, minAge: 500, left: ["a", "c"]), ["c"], "left by a deleted board")
        XCTAssertEqual(LocalBoards.orphanedAssets([[]], stored, now: 1000, minAge: 500), ["a", "b"])
    }

    func testRemovesNothingWhileABoardCannotBeRead() {
        XCTAssertEqual(LocalBoards.orphanedAssets([[], nil], stored, now: 1000), [])
        XCTAssertNil(LocalBoards.recordAssetIds(["document": "broken"]))
        XCTAssertNil(LocalBoards.recordAssetIds(nil))
        // An element this version cannot read keeps its file.
        XCTAssertEqual(LocalBoards.recordAssetIds(["document": ["elements": [["type": "hologram", "assetId": "a"]]]]), ["a"])
    }

    func testGivesAnImportedFileANewIdRatherThanReplacingAnotherBoards() {
        let out = LocalBoards.withFreshAssetIds(
            record([IOTest.image("a"), IOTest.image("z")]), [IOTest.asset("a"), IOTest.asset("z")], { $0 == "a" }, { "new" })
        XCTAssertEqual(out.assets.map(\.id), ["new", "z"])
        XCTAssertEqual(out.record["document"]?["elements"]?.arrayValue?.map { $0["assetId"]?.stringValue }, ["new", "z"])
    }

    // MARK: On disk

    func testCreateReadRenameDelete() async throws {
        let db = try await LocalBoards.openDb(storage)
        let camera = Camera(x: 1.25, y: -3, z: 2)
        // Ids as the app makes them and as a file somebody sent may have them.
        let odd = "../../B/\u{0}ä"
        let first = try await LocalBoards.createLocalBoard(db, .init(
            name: "One", record: record([IOTest.rect("r"), IOTest.image("Aa"), IOTest.image("aa"), IOTest.image(odd)], camera: camera),
            assets: [IOTest.asset("Aa", "upper"), IOTest.asset("aa", "lower"), IOTest.asset(odd, "odd")]))
        XCTAssertEqual(first, "first")
        let second = try await LocalBoards.createLocalBoard(db, .init(name: String(repeating: "x", count: 200), record: record([IOTest.image("aa")]), assets: [IOTest.asset("aa", "other")]))
        XCTAssertEqual(second.count, 24)

        var boards = try await LocalBoards.loadCatalog(db).boards
        XCTAssertEqual(Set(boards.map(\.id)), ["first", second])
        XCTAssertEqual(boards.first { $0.id == second }?.name.count, 120)
        XCTAssertEqual(boards.first { $0.id == first }?.record?["theme"], "dark")
        XCTAssertLessThan(abs(boards[0].updatedAt - Date().timeIntervalSince1970 * 1000), 5000)

        let snapshot = try await LocalBoards.readSnapshot(db, first)
        XCTAssertFalse(snapshot.unreadable)
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: snapshot.assets.map { ($0.id, String(decoding: $0.data, as: UTF8.self)) }), ["Aa": "upper", "aa": "lower", odd: "odd"])
        XCTAssertEqual(snapshot.assets.first?.mime, "image/png")
        let doc = Serialize.sanitizeDocument(snapshot.saved?["document"])
        XCTAssertEqual(doc.elements.count, 4)
        XCTAssertEqual(doc.camera, camera)
        // The second board's picture did not replace the first one's.
        let other = try await LocalBoards.readSnapshot(db, second)
        XCTAssertEqual(other.assets.map { String(decoding: $0.data, as: UTF8.self) }, ["other"])
        XCTAssertNotEqual(other.assets[0].id, "aa")

        try await LocalBoards.renameLocalBoard(db, second, "Two")
        boards = try await LocalBoards.loadCatalog(db).boards
        XCTAssertEqual(boards.first { $0.id == second }?.name, "Two")

        // While a window has it open it stays.
        let lock = try XCTUnwrap(db.locks.tryLock(LocalBoards.lockName(first)))
        let refused = try await LocalBoards.deleteLocalBoard(db, first)
        XCTAssertEqual(refused, .open)
        lock.release()
        let done = try await LocalBoards.deleteLocalBoard(db, first)
        XCTAssertEqual(done, .deleted)
        let after = try await LocalBoards.loadCatalog(db)
        XCTAssertEqual(after.boards.map(\.id), [second])
        XCTAssertEqual(after.deleted, [first])
        XCTAssertEqual(Set(try db.storedAssets().map(\.id)), [other.assets[0].id], "its files went with it")
        let third = try await LocalBoards.createLocalBoard(db, .init(name: "Three", record: record([])))
        XCTAssertNotEqual(third, "first", "a used id is never given out again")
    }

    func testNothingOutsideTheFolderIsTouched() throws {
        for id in ["../x", "a/b", ".", "..", "", "A", "con", String(repeating: "a", count: 65), "\u{0}", "é"] {
            let key = LocalDatabase.fileKey(id)
            XCTAssertNotNil(key.range(of: "^[a-z0-9_-]{1,65}$", options: .regularExpression), id)
        }
        XCTAssertEqual(LocalDatabase.fileKey("first"), "first")
        XCTAssertNotEqual(LocalDatabase.fileKey("A"), LocalDatabase.fileKey("a"))
    }

    func testCleanupKeepsEverythingWhileABoardIsOpenOrUnreadable() async throws {
        let db = try await LocalBoards.openDb(storage)
        let old = LocalBoards.now() - 2 * LocalBoards.orphanGraceMs
        try db.writeAsset(IOTest.asset("old"), old)
        try db.writeAsset(IOTest.asset("fresh"), LocalBoards.now())
        try db.writeAsset(IOTest.asset("used"), old)
        let id = try await LocalBoards.createLocalBoard(db, .init(name: "a", record: record([IOTest.image("used")])))
        func ids() throws -> Set<String> { Set(try db.storedAssets().map(\.id)) }

        let lock = db.locks.tryLock(LocalBoards.lockName(id))
        await LocalBoards.removeOrphans(db)
        XCTAssertEqual(try ids(), ["old", "fresh", "used"], "a board is open")
        lock?.release()

        let file = db.recordFile(id), good = try Data(contentsOf: file)
        try Data("{ broken".utf8).write(to: file)
        await LocalBoards.removeOrphans(db)
        XCTAssertEqual(try ids(), ["old", "fresh", "used"], "a board cannot be read")
        try good.write(to: file)

        // Without the list at its start the whole file is read.
        try JSONValue.object(["zzz": true, "document": ["elements": [["type": "hologram", "assetId": "used"]]]]).data().write(to: file)
        await LocalBoards.removeOrphans(db)
        XCTAssertEqual(try ids(), ["fresh", "used"])
    }

    func testLeftoversOfACrash() async throws {
        let db = try await LocalBoards.openDb(storage)
        let id = try await LocalBoards.createLocalBoard(db, .init(name: "a", record: record([IOTest.image("k")]), assets: [IOTest.asset("k")]))
        // A write that never ended, bytes without their description, a board half deleted.
        let half = db.recordFile(id).deletingLastPathComponent().appending(path: ".quickwb-new-1")
        let lone = db.assetFile("lone")
        for url in [half, lone] {
            try Data("x".utf8).write(to: url)
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3 * 86400)], ofItemAtPath: url.path)
        }
        let recent = db.assetFile("recent")
        try Data("x".utf8).write(to: recent)
        try db.writeRecord("dead", savedAt: 1) { try $0(Data("{}".utf8)) }
        try db.writeMeta("dead", ["deleted": true])
        await LocalBoards.removeOrphans(db)
        let there = { (url: URL) in FileManager.default.fileExists(atPath: url.path) }
        XCTAssertFalse(there(half))
        XCTAssertFalse(there(lone))
        XCTAssertTrue(there(recent))
        XCTAssertFalse(there(db.recordFile("dead")))
        XCTAssertTrue(db.hasAsset("k"))
        let snapshot = try await LocalBoards.readSnapshot(db, id)
        XCTAssertEqual(snapshot.assets.map(\.id), ["k"])
    }

    func testAFailedCreationLeavesNothing() async throws {
        let db = try await LocalBoards.openDb(storage)
        let files = storage.appending(path: "Local/Files")
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: files.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: files.path) }
        do {
            _ = try await LocalBoards.createLocalBoard(db, .init(name: "a", record: record([IOTest.image("k")]), assets: [IOTest.asset("k")]))
            XCTFail("a folder that cannot be written")
        } catch {}
        let catalog = try await LocalBoards.loadCatalog(db)
        XCTAssertTrue(catalog.boards.isEmpty)
        XCTAssertTrue(catalog.used.isEmpty)
    }

    // MARK: Locks

    func testLocks() async throws {
        let db = try await LocalBoards.openDb(storage)
        let a = try XCTUnwrap(db.locks.tryLock("one"))
        XCTAssertNil(db.locks.tryLock("one"))
        XCTAssertTrue(db.locks.anyHeld("on", among: []))
        let waiting = Task { try await db.locks.request("one") }
        let cancelled = Task { try await db.locks.request("one") }
        try await Task.sleep(for: .milliseconds(30))
        cancelled.cancel()
        let result = await cancelled.result
        XCTAssertThrowsError(try result.get())
        a.release()
        a.release()
        let b = try await waiting.value
        XCTAssertNil(db.locks.tryLock("one"))
        b.release()
        XCTAssertNotNil(db.locks.tryLock("one"))
    }

    func testLocksOfAnotherProcess() async throws {
        let db = try await LocalBoards.openDb(storage)
        let name = LocalBoards.lockName("first")
        let file = storage.appending(path: "Local/Locks/\(LocalDatabase.fileKey(name)).lock")
        let other = Process()
        other.executableURL = URL(filePath: "/usr/bin/lockf")
        other.arguments = ["-k", file.path, "/bin/sleep", "30"]
        try other.run()
        defer { other.terminate() }
        for _ in 0..<200 {
            guard let lock = db.locks.tryLock(name) else { break }
            lock.release()
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNil(db.locks.tryLock(name))
        XCTAssertTrue(db.locks.anyHeld("quickwb-board", among: [name]))
        let deleted = try await LocalBoards.deleteLocalBoard(db, "first")
        XCTAssertEqual(deleted, .open)
    }
}
