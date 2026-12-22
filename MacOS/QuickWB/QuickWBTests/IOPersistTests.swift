import AppKit
import XCTest
@testable import QuickWB

/// src/io/persist.ts: what tests/ and e2e (two tabs, autosave) check of it in the web app.
@MainActor final class IOPersistTests: XCTestCase {
    private var storage: URL!
    private var open: [LocalPersistence] = []

    override func setUp() async throws {
        ShellTestSupport.prepare()
        storage = try IOTest.folder("persist")
    }

    override func tearDown() async throws {
        for p in open { p.dispose() }
        open = []
        try? FileManager.default.removeItem(at: storage)
    }

    private func window(_ boardId: String? = nil, remembered: String? = nil) async -> (Store, LocalPersistence) {
        let store = Store()
        let p = await LocalPersistence.initPersistence(store, boardId: boardId, remembered: remembered, storage: storage)
        open.append(p)
        return (store, p)
    }

    private func saved(_ id: String = "first") async throws -> [String] {
        let db = try await LocalBoards.openDb(storage)
        let record = try await db.run { try $0.record(id) }
        return record?["document"]?["elements"]?.arrayValue?.compactMap { $0["id"]?.stringValue } ?? []
    }

    func testAutosaveAndRestore() async throws {
        let (a, p) = await window()
        XCTAssertEqual(p.boardId, "first")
        XCTAssertFalse(p.restored)
        XCTAssertFalse(p.otherTabOpen)
        XCTAssertEqual(p.status, .saved)
        XCTAssertFalse(p.unsaved)
        var seen: [LocalSaveStatus] = []
        p.watch { seen.append($0) }
        a.assets.put(IOTest.asset("pic"))
        a.addElements([IOTest.rect("r"), IOTest.image("pic")])
        a.commit()
        a.setTheme(.dark)
        a.setCamera(Camera(x: 5, y: 6, z: 2))
        a.setPrefs(StylePatch(stroke: "#e03131", cornerRadius: 0.25))
        XCTAssertTrue(p.unsaved)
        XCTAssertEqual(p.status, .saving)
        try await IOTest.until("saved") { p.status == .saved }
        XCTAssertFalse(p.unsaved)
        XCTAssertEqual(seen, [.saved, .saving, .saved])
        try await p.rename("Physics")
        p.dispose()

        let (b, q) = await window()
        XCTAssertTrue(q.restored)
        XCTAssertFalse(q.otherTabOpen, "the first window gave the board back")
        XCTAssertEqual(q.name, "Physics")
        XCTAssertEqual(b.elements.map(\.id), ["r", "pic"].map { id in id == "pic" ? a.elements[1].id : id })
        XCTAssertEqual(b.assets.get("pic")?.data, Data("bytes".utf8))
        XCTAssertEqual(b.theme, .dark)
        XCTAssertEqual(b.camera, Camera(x: 5, y: 6, z: 2))
        XCTAssertEqual(b.prefs, a.prefs)
        XCTAssertFalse(b.canUndo)
        XCTAssertFalse(q.unsaved)
    }

    func testTheOldBoardStaysWhenNothingChanged() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("r")])
        a.commit()
        await p.flush()
        p.dispose()
        let db = try await LocalBoards.openDb(storage)
        let before = try await LocalBoards.loadCatalog(db).boards[0].updatedAt
        try await Task.sleep(for: .milliseconds(20))
        let (_, q) = await window()
        await q.ensureSaved()
        let after = try await LocalBoards.loadCatalog(db).boards[0].updatedAt
        XCTAssertEqual(before, after, "looking at a board does not make it newer")
    }

    func testEnsureSavedStoresABoardThatWasNeverSaved() async throws {
        let (_, p) = await window()
        await p.flush()
        let db = try await LocalBoards.openDb(storage)
        var boards = try await LocalBoards.loadCatalog(db).boards
        XCTAssertTrue(boards.isEmpty)
        await p.ensureSaved()
        boards = try await LocalBoards.loadCatalog(db).boards
        XCTAssertEqual(boards.map(\.name), ["My board"])
    }

    func testWhichBoard() async throws {
        let db = try await LocalBoards.openDb(storage)
        let one = try await LocalBoards.createLocalBoard(db, .init(name: "One", record: LocalBoards.record(DocumentData(elements: [IOTest.rect("a")]), Elements.defaultPrefs(), .light)))
        try await Task.sleep(for: .milliseconds(5))
        let two = try await LocalBoards.createLocalBoard(db, .init(name: "Two", record: LocalBoards.record(DocumentData(elements: [IOTest.rect("b")]), Elements.defaultPrefs(), .light)))
        let (store, p) = await window(one)
        XCTAssertEqual(store.elements.map(\.id), ["a"])
        XCTAssertEqual(p.name, "One")
        let (_, missing) = await window("nope")
        XCTAssertTrue(missing.missing)
        XCTAssertEqual(missing.status, .off)
        XCTAssertFalse(missing.unsaved)
        let (_, remembered) = await window(nil, remembered: two)
        XCTAssertEqual(remembered.boardId, two)
        for board in open { board.dispose() }
        try await Task.sleep(for: .milliseconds(50))
        for id in [one, two] { _ = try await LocalBoards.deleteLocalBoard(db, id) }
        let (_, new) = await window(nil, remembered: one)
        XCTAssertFalse(new.missing, "every board was deleted: a new one")
        XCTAssertEqual(new.name, "Untitled board")
    }

    func testTwoWindows() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        await p.flush()
        let (b, q) = await window()
        XCTAssertTrue(q.otherTabOpen)
        XCTAssertEqual(q.status, .off)
        XCTAssertEqual(b.elements.map(\.id), ["1"], "the second window loads the saved board")
        var began = false
        q.whenAutosaving { began = true }
        b.setCamera(Camera(x: 77, y: 0, z: 1))
        XCTAssertFalse(q.unsaved, "looking around is not an edit")

        a.addElements([IOTest.rect("2")])
        a.commit()
        await p.flush()
        XCTAssertFalse(began)
        p.dispose()
        try await IOTest.until("taken over") { !q.otherTabOpen && q.status == .saved }
        XCTAssertTrue(began)
        XCTAssertEqual(b.elements.map(\.id), ["1", "2"], "what the first window saved last")
        XCTAssertEqual(b.camera.x, 77)
        b.addElements([IOTest.rect("3")])
        b.commit()
        try await IOTest.until("saved") { q.status == .saved && !q.unsaved }
        let ids = try await saved()
        XCTAssertEqual(ids, ["1", "2", "3"])
    }

    func testASecondWindowWithEditsKeepsThem() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        await p.flush()
        let (b, q) = await window()
        b.addElements([IOTest.rect("mine")])
        b.commit()
        XCTAssertTrue(q.unsaved)
        try await Task.sleep(for: .milliseconds(250))
        var ids = try await saved()
        XCTAssertEqual(ids, ["1"], "the first window still owns the save")
        p.dispose()
        try await IOTest.until("taken over") { !q.otherTabOpen && !q.unsaved }
        ids = try await saved()
        XCTAssertEqual(ids, ["1", "mine"])
    }

    func testTheBoardIsDeletedWhileAWindowWaitsForIt() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        await p.flush()
        let (b, q) = await window()
        let db = try await LocalBoards.openDb(storage)
        try await db.run { try $0.writeMeta("first", ["deleted": true]); try $0.deleteRecord("first") }
        p.dispose()
        try await IOTest.until("noticed") { q.status == .failed }
        XCTAssertEqual(b.elements.count, 1)
        b.addElements([IOTest.rect("2")])
        b.commit()
        await q.ensureSaved()
        XCTAssertTrue(q.unsaved, "leaving asks")
        let boards = try await LocalBoards.loadCatalog(db).boards
        XCTAssertTrue(boards.isEmpty)
    }

    func testAnUnreadableBoardIsKept() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        await p.flush()
        p.dispose()
        let db = try await LocalBoards.openDb(storage)
        for (n, text) in [#"{"assetIds":[],"savedAt":1,"document":{"elem"#, #"{"document":"broken"}"#].enumerated() {
            let bad = Data(text.utf8)
            try bad.write(to: db.recordFile("first"))
            let (b, q) = await window()
            XCTAssertFalse(q.restored)
            XCTAssertNotNil(q.problem)
            XCTAssertEqual(b.elements.count, 0)
            XCTAssertEqual(try Data(contentsOf: db.recordFile("first")), bad, "opening it changes nothing")
            b.addElements([IOTest.rect("new\(n)")])
            b.commit()
            try await IOTest.until("saved") { q.status == .saved && !q.unsaved }
            let folder = db.recordFile("first").deletingLastPathComponent()
            let kept = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).filter { $0.lastPathComponent.hasPrefix("unreadable-") }
            XCTAssertTrue(try kept.contains { try Data(contentsOf: $0) == bad })
            let ids = try await saved()
            XCTAssertEqual(ids, ["new\(n)"])
            q.dispose()
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    func testAFolderThatCannotBeWritten() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        await p.flush()
        let folder = storage.appending(path: "Local/Boards/first")
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        a.addElements([IOTest.rect("2")])
        a.commit()
        try await IOTest.until("failed") { p.status == .failed }
        XCTAssertTrue(p.unsaved)
        await p.ensureSaved()
        XCTAssertTrue(p.unsaved)
        var ids = try await saved()
        XCTAssertEqual(ids, ["1"], "the old one is as it was")
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        a.addElements([IOTest.rect("3")])
        a.commit()
        XCTAssertEqual(p.status, .failed, "until it worked")
        try await IOTest.until("saved") { p.status == .saved }
        ids = try await saved()
        XCTAssertEqual(ids, ["1", "2", "3"])
    }

    func testAPictureThatDoesNotFitDoesNotStopTheBoard() async throws {
        let (a, p) = await window()
        await p.ensureSaved()
        let files = storage.appending(path: "Local/Files")
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: files.path)
        a.assets.put(IOTest.asset("pic"))
        a.addElements([IOTest.image("pic"), IOTest.rect("r")])
        a.commit()
        try await IOTest.until("failed") { p.status == .failed }
        var ids = try await saved()
        XCTAssertEqual(ids.count, 2)
        XCTAssertTrue(p.unsaved)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: files.path)
        await p.flush()
        XCTAssertEqual(p.status, .saved)
        ids = try LocalDatabase.open(storage.appending(path: "Local", directoryHint: .isDirectory)).storedAssets().map(\.id)
        XCTAssertEqual(ids, ["pic"])
    }

    func testNoStorage() async throws {
        let file = storage.appending(path: "file")
        try Data().write(to: file)
        let store = Store()
        let p = await LocalPersistence.initPersistence(store, storage: file)
        XCTAssertEqual(p.status, .off)
        XCTAssertFalse(p.otherTabOpen)
        XCTAssertFalse(p.missing)
        XCTAssertFalse(p.canRename)
        XCTAssertFalse(p.unsaved)
        store.addElements([IOTest.rect()])
        store.commit()
        await p.ensureSaved()
        XCTAssertTrue(p.unsaved)
    }

    func testQuitting() async throws {
        let (a, p) = await window()
        a.addElements([IOTest.rect("1")])
        a.commit()
        NotificationCenter.default.post(name: NSApplication.willTerminateNotification, object: nil)
        XCTAssertFalse(p.unsaved)
        let ids = try await saved()
        XCTAssertEqual(ids, ["1"])
    }

    /// A real full disk: IO_SMALL_DISK=<folder on a volume of about 2 MB>.
    /// 20 000 strokes: how long the main thread is held while they are saved.
    func testALargeBoard() async throws {
        let dir = try IOTest.folder("large")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = Store()
        let p = await LocalPersistence.initPersistence(store, storage: dir)
        open.append(p)
        let points = (0..<120).map { Double($0) * 1.37 }
        store.addElements((0..<20000).map { i in
            WBElement(ElementData(id: "s\(i)", x: Double(i), y: 0, w: 100, h: 100, style: Elements.defaultPrefs(), content: .path(points: points, highlighter: false, widths: nil)))
        })
        store.commit()
        // The shortest of three: a Mac that is busy with other things holds the main thread up now and then, not every time.
        var held = Duration.seconds(60), took = held
        for n in 0..<3 where held >= .milliseconds(150) {
            if n > 0 {
                store.updateElements([store.elements[0].with { $0.x -= 1 }])
                store.commit()
            }
            let watching = Task { @MainActor in
                var longest = Duration.zero, last = ContinuousClock.now
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(1))
                    let now = ContinuousClock.now
                    longest = max(longest, now - last)
                    last = now
                }
                return longest
            }
            let start = ContinuousClock.now
            await p.flush()
            took = ContinuousClock.now - start
            watching.cancel()
            held = min(held, await watching.value)
            XCTAssertEqual(p.status, .saved)
        }
        XCTAssertLessThan(held, .milliseconds(150))
        let again = Store()
        let opened = ContinuousClock.now
        let q = await LocalPersistence.initPersistence(again, storage: dir)
        open.append(q)
        XCTAssertEqual(again.elements.count, 20000)
        print("TIME saving 20k strokes:", took, "main thread held", held, "opening", ContinuousClock.now - opened)
    }

    func testAFullDisk() async throws {
        guard let path = ProcessInfo.processInfo.environment["IO_SMALL_DISK"] else { throw XCTSkip("only with IO_SMALL_DISK") }
        let disk = URL(filePath: path).appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: disk, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: disk) }
        let store = Store()
        let p = await LocalPersistence.initPersistence(store, storage: disk)
        open.append(p)
        store.addElements([IOTest.rect("1")])
        store.commit()
        await p.flush()
        XCTAssertEqual(p.status, .saved)
        store.assets.put(Asset(id: "huge", data: Data(repeating: 7, count: 30_000_000), mime: "image/png", name: "huge.png"))
        store.addElements([IOTest.image("huge"), IOTest.rect("2")])
        store.commit()
        await p.flush()
        XCTAssertEqual(p.status, .failed)
        XCTAssertTrue(p.unsaved)
        let db = try await LocalBoards.openDb(disk)
        let record = try await db.run { try $0.record("first") }
        XCTAssertEqual(record?["document"]?["elements"]?.arrayValue?.count, 3, "the drawing is safe")
        XCTAssertFalse(db.hasAsset("huge"))
        let names = try FileManager.default.contentsOfDirectory(atPath: disk.appending(path: "Local/Files").path)
        XCTAssertEqual(names, [], "nothing half written is left")
    }
}
