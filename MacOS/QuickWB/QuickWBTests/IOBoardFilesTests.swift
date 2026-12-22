import AppKit
import XCTest
@testable import QuickWB

/// .qwb files and saved attachments (src/io/files.ts). With IO_OUT=<folder> the file written here is kept for
/// Tools/golden/iocheck.mjs, which opens it with the web app's code.
@MainActor final class IOBoardFilesTests: XCTestCase {
    private var dir: URL!
    override func setUp() async throws { dir = try IOTest.folder("qwb") }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir) }

    /// A file of the web app opens here with everything in it, and what is saved here is the same file.
    func testBothWays() async throws {
        let golden = try XCTUnwrap(try Fixtures.json("io")["qwb"])
        let file = try XCTUnwrap(golden["file"]?.stringValue.flatMap { Data(base64Encoded: $0) })
        let board = IOBoard()
        let source = dir.appending(path: "web.qwb")
        try file.write(to: source)
        let opened = await BoardFiles.openBoardFile(board.app, .url(source))
        XCTAssertTrue(opened)
        XCTAssertEqual(board.toasts, ["Board opened"])
        XCTAssertEqual(board.store.elements.map(\.json), golden["elements"]?.arrayValue)
        XCTAssertEqual(board.store.camera, Camera(x: -12.5, y: 1e-7, z: 3.25))
        XCTAssertEqual(board.store.assets.all().map(\.id), ["pic1", "doc1"])
        XCTAssertEqual(board.store.assets.get("pic1")?.name, "é \"quoted\".png")
        XCTAssertEqual(board.store.assets.get("pic1")?.data.count, 300)

        let saved = dir.appending(path: "mac.qwb")
        let asked = IOBoard.panels(save: saved)
        let ok = await BoardFiles.saveBoardFile(board.app)
        XCTAssertTrue(ok)
        XCTAssertNotNil(asked.names[0].wholeMatch(of: #/board-\d{4}-\d\d-\d\d-\d{4}\.qwb/#), asked.names[0])
        XCTAssertEqual(asked.types, [Constants.boardUTI])
        XCTAssertEqual(try JSONValue(parsing: Data(contentsOf: saved)), try JSONValue(parsing: file))
        if let out = PDFStampTests.out {
            try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: out.appending(path: "mac.qwb"))
            try FileManager.default.copyItem(at: saved, to: out.appending(path: "mac.qwb"))
            try file.write(to: out.appending(path: "web.qwb"))
        }
    }

    func testAsksBeforeItReplaces() async throws {
        let file = Serialize.serializeBoard(DocumentData(elements: [IOTest.rect("new", 5000, 5000)], camera: nil), [])
        let board = IOBoard()
        board.store.addElements([IOTest.rect("old")], select: true)
        board.store.commit()
        ExportIO.beginExport(board.store)
        async let first = BoardFiles.openBoardFile(board.app, .data(file, name: "a.qwb", mime: ""))
        let question = try await board.answer(false)
        XCTAssertEqual(question.title, "Open this board?")
        XCTAssertEqual(question.message, "Opening a board replaces everything on the current board.")
        XCTAssertTrue(question.danger)
        let refused = await first
        XCTAssertFalse(refused)
        XCTAssertEqual(board.store.elements.map(\.id), ["old"])
        XCTAssertEqual(board.store.mode, .export)
        async let second = BoardFiles.openBoardFile(board.app, .data(file, name: "a.qwb", mime: ""))
        _ = try await board.answer(true)
        let done = await second
        XCTAssertTrue(done)
        XCTAssertEqual(board.store.elements.map(\.id), ["new"])
        XCTAssertEqual(board.store.mode, .board)
        let shown = CameraMath.visibleWorldRect(board.store.camera, board.store.viewport)
        XCTAssertTrue(shown.x < 5000 && shown.y < 5000 && shown.x + shown.w > 5100 && shown.y + shown.h > 5050, "the file has no camera")
        // It became somebody else's board while the question was open.
        async let third = BoardFiles.openBoardFile(board.app, .data(Serialize.serializeBoard(DocumentData(elements: [], camera: nil), []), name: "a.qwb", mime: ""))
        try await IOTest.until("a question") { board.window.hasModal }
        board.store.setAccess(.live)
        _ = try await board.answer(true)
        let late = await third
        XCTAssertFalse(late)
        XCTAssertEqual(board.store.elements.map(\.id), ["new"])
    }

    func testRefusals() async throws {
        let good = Serialize.serializeBoard(DocumentData(elements: [], camera: nil), [])
        let newer = Data(#"{"app":"quickwb","version":99,"document":{"elements":[]}}"#.utf8)
        for (data, message) in [
            (Data("nope".utf8), "This file is not a QuickWB board."), (Data(), "This file is not a QuickWB board."), (Data(#"{"app":"x"}"#.utf8), "This file is not a QuickWB board."),
            (newer, "This board was saved by a newer version of QuickWB."),
        ] {
            let board = IOBoard()
            let ok = await BoardFiles.openBoardFile(board.app, .data(data, name: "a.qwb", mime: ""))
            XCTAssertFalse(ok)
            XCTAssertEqual(board.toasts, [message])
        }
        let gone = IOBoard()
        _ = await BoardFiles.openBoardFile(gone.app, .url(dir.appending(path: "gone.qwb")))
        XCTAssertEqual(gone.toasts, ["Could not open the board."])
        for (access, message) in [(BoardAccessMode.view, LiveStatus.viewOnlyMessage), (.live, Actions.sharedOpenNote)] {
            let board = IOBoard()
            board.store.setAccess(access)
            let ok = await BoardFiles.openBoardFile(board.app, .data(good, name: "a.qwb", mime: ""))
            XCTAssertFalse(ok)
            XCTAssertEqual(board.toasts, [message])
        }
    }

    func testCancelledAndFailedSaves() async throws {
        let board = IOBoard()
        _ = IOBoard.panels(save: nil)
        let cancelled = await BoardFiles.saveBoardFile(board.app)
        XCTAssertFalse(cancelled)
        XCTAssertEqual(board.toasts, [])
        _ = IOBoard.panels(save: URL(filePath: "/nonexistent/a.qwb"))
        let failed = await BoardFiles.saveBoardFile(board.app)
        XCTAssertFalse(failed)
        XCTAssertEqual(board.toasts, ["Could not save the board."])
        _ = IOBoard.panels(save: nil, open: [])
        await BoardFiles.openBoardDialog(board.app)
        XCTAssertEqual(board.toasts.count, 1)
    }

    func testSavingAnAttachment() async throws {
        let board = IOBoard()
        await FileImport.importFiles(board.app, [.data(Data([1, 0, 2]), name: "tool:x.command", mime: "")])
        let el = try XCTUnwrap(board.store.elements.first)
        let url = dir.appending(path: "tool_x.command")
        let asked = IOBoard.panels(save: url)
        await BoardFiles.downloadFileElement(board.app, el.id)
        XCTAssertEqual(asked.names, ["tool:x.command"])
        XCTAssertEqual(asked.types, [nil])
        XCTAssertEqual(try Data(contentsOf: url), Data([1, 0, 2]))
        XCTAssertNotNil(try url.resourceValues(forKeys: [.quarantinePropertiesKey]).quarantineProperties, "it came from elsewhere")
        board.store.assets.clear()
        await BoardFiles.downloadFileElement(board.app, el.id)
        XCTAssertEqual(board.toasts, ["The file data is missing."])
    }

    /// Every command of the board that IO answers for.
    func testHooks() async throws {
        let board = IOBoard()
        ClipboardIO.pasteboard = NSPasteboard(name: .init("quickwb-test-\(UUID().uuidString)"))
        defer { ClipboardIO.pasteboard.releaseGlobally() }
        _ = BoardIO.attach(board.app)
        let actions = try XCTUnwrap(board.app.actions)
        let text = dir.appending(path: "a.txt")
        try Data("hello".utf8).write(to: text)
        _ = IOBoard.panels(save: dir.appending(path: "b.qwb"), open: [text])
        actions.insertFiles()
        try await IOTest.until("the file") { board.store.elements.count == 1 }
        actions.copy()
        actions.paste()
        try await IOTest.until("the copy") { board.store.elements.count == 2 }
        actions.cut()
        XCTAssertEqual(board.store.elements.count, 1)
        actions.saveBoard()
        try await IOTest.until("the board file") { FileManager.default.fileExists(atPath: self.dir.appending(path: "b.qwb").path) }
        actions.startExport()
        XCTAssertEqual(board.store.mode, .export)
        actions.cancelExport()
        XCTAssertEqual(board.store.mode, .board)
    }
}
