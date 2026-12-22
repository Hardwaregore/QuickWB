import AppKit
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// Drag and drop onto the board, with pasteboards of its own.
@MainActor final class IODropTests: XCTestCase {
    private var pasteboard: NSPasteboard!
    private var dir: URL!

    override func setUp() async throws {
        pasteboard = NSPasteboard(name: .init("quickwb-test-\(UUID().uuidString)"))
        pasteboard.clearContents()
        dir = try IOTest.folder("drop")
    }
    override func tearDown() async throws {
        pasteboard.releaseGlobally()
        try? FileManager.default.removeItem(at: dir)
    }

    private final class Drag: NSObject, NSDraggingInfo {
        nonisolated(unsafe) let draggingPasteboard: NSPasteboard
        var draggingSource: Any?
        var draggingSourceOperationMask: NSDragOperation = .copy
        nonisolated init(_ board: NSPasteboard) { draggingPasteboard = board }
        var draggingDestinationWindow: NSWindow? { nil }
        var draggingLocation: NSPoint { .zero }
        var draggedImageLocation: NSPoint { .zero }
        var draggedImage: NSImage? { nil }
        var draggingSequenceNumber: Int { 1 }
        func slideDraggedImage(to screenPoint: NSPoint) {}
        var draggingFormation = NSDraggingFormation.default
        var animatesToDestination = false
        var numberOfValidItemsForDrop = 1
        func enumerateDraggingItems(
            options: NSDraggingItemEnumerationOptions, for view: NSView?, classes: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any],
            using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void
        ) {}
        var springLoadingHighlight: NSSpringLoadingHighlight { .none }
        func resetSpringLoading() {}
    }

    func testFiles() async throws {
        let board = IOBoard()
        board.store.setCamera(Camera(x: 100, y: 200, z: 2))
        let drop = FileDrop(board.app)
        let file = dir.appending(path: "a b.txt")
        try Data("hello".utf8).write(to: file)
        pasteboard.writeObjects([file as NSURL])
        let info = Drag(pasteboard)
        XCTAssertEqual(drop.dropUpdated(info, at: Point(1, 1)), .copy)
        XCTAssertEqual(drop.hint, "Drop files to add them")
        XCTAssertTrue(drop.performDrop(info, at: Point(300, 100)))
        XCTAssertNil(drop.hint)
        try await IOTest.until("the file") { board.store.elements.count == 1 }
        let el = board.store.elements[0]
        XCTAssertEqual(el.text, "hello")
        XCTAssertEqual(el.x + el.w / 2, 250, accuracy: 1e-9)
        XCTAssertEqual(el.y + el.h / 2, 250, accuracy: 1e-9)
    }

    func testTextAndPictures() async throws {
        let board = IOBoard()
        let drop = FileDrop(board.app)
        pasteboard.setString("some text", forType: .string)
        XCTAssertEqual(drop.dropUpdated(Drag(pasteboard), at: Point(1, 1)), .copy)
        XCTAssertEqual(drop.hint, "Drop text to add it")
        drop.dropEnded()
        XCTAssertNil(drop.hint)
        XCTAssertTrue(drop.performDrop(Drag(pasteboard), at: Point(1, 1)))
        try await IOTest.until("the text") { board.store.elements.count == 1 }
        XCTAssertEqual(board.store.elements[0].text, "some text")
        let image = try XCTUnwrap(PixelBuffer(12, 8, opaque: true)?.image)
        pasteboard.clearContents()
        pasteboard.setData(try XCTUnwrap(FileImport.encode(image, .tiff)), forType: .tiff)
        pasteboard.setString("https://example.com/a.png", forType: .string)
        XCTAssertEqual(drop.dropUpdated(Drag(pasteboard), at: Point(1, 1)), .copy)
        XCTAssertEqual(drop.hint, "Drop files to add them")
        XCTAssertTrue(drop.performDrop(Drag(pasteboard), at: Point(1, 1)))
        try await IOTest.until("the picture") { board.store.elements.count == 2 }
        XCTAssertEqual([board.store.elements[1].w, board.store.elements[1].h], [12, 8])
    }

    func testNotForTheBoard() async throws {
        let board = IOBoard()
        let drop = FileDrop(board.app)
        XCTAssertEqual(drop.dropUpdated(Drag(pasteboard), at: Point(1, 1)), [], "nothing on it")
        pasteboard.setString("x", forType: .string)
        let own = Drag(pasteboard)
        own.draggingSource = NSTextView()
        XCTAssertEqual(drop.dropUpdated(own, at: Point(1, 1)), [])
        XCTAssertFalse(drop.performDrop(own, at: Point(1, 1)))
        let move = Drag(pasteboard)
        move.draggingSourceOperationMask = .move
        XCTAssertEqual(drop.dropUpdated(move, at: Point(1, 1)), [])
        async let asked = board.app.confirm(title: "?", message: "", confirmLabel: "OK")
        try await IOTest.until("a dialog") { board.window.hasModal }
        XCTAssertEqual(drop.dropUpdated(Drag(pasteboard), at: Point(1, 1)), [])
        _ = try await board.answer(false)
        _ = await asked
        XCTAssertNil(drop.hint)
        // On a view-only board nothing is added, and it says so.
        board.store.setAccess(.view)
        XCTAssertTrue(drop.performDrop(Drag(pasteboard), at: Point(1, 1)))
        try await IOTest.until("a message") { !board.toasts.isEmpty }
        XCTAssertEqual(board.toasts, [LiveStatus.viewOnlyMessage])
        XCTAssertEqual(board.store.elements.count, 0)
    }

    func testABoardFile() async throws {
        let board = IOBoard()
        let file = dir.appending(path: "a.qwb")
        try Serialize.writeBoard(DocumentData(elements: [IOTest.rect("r")], camera: nil), [], to: file)
        pasteboard.writeObjects([file as NSURL])
        XCTAssertTrue(FileDrop(board.app).performDrop(Drag(pasteboard), at: Point(1, 1)))
        try await IOTest.until("the board") { board.store.elements.map(\.id) == ["r"] }
    }

    /// The system keeps promises only during a real drag: this stands in for its side.
    private final class Receiver: NSFilePromiseReceiver {
        var gives: [(name: String, text: String?)] = []
        var delay = 0.02
        private var called = false
        override var fileNames: [String] { called ? gives.map(\.name) : [] }
        override func receivePromisedFiles(
            atDestination destinationDir: URL, options: [AnyHashable: Any] = [:], operationQueue: OperationQueue, reader: @escaping (URL, (any Error)?) -> Void
        ) {
            called = true
            for (i, file) in gives.enumerated() {
                let url = destinationDir.appending(path: file.name)
                DispatchQueue.global().asyncAfter(deadline: .now() + delay * Double(i)) {
                    if let text = file.text { try? Data(text.utf8).write(to: url) }
                    operationQueue.addOperation { reader(url, file.text == nil ? CocoaError(.fileNoSuchFile) : nil) }
                }
            }
        }
    }

    func testPromisedFiles() async throws {
        // One promise of several files, one that fails, one of a single file: in order, without the failed one.
        let several = Receiver(), failed = Receiver(), one = Receiver()
        several.gives = [("a.txt", "a"), ("b.txt", "b"), ("c.txt", "c")]
        failed.gives = [("d.txt", nil)]
        one.gives = [("e.txt", "e")]
        let got = await PasteboardFiles.receive([several, failed, one])
        XCTAssertEqual(got.files.map(\.lastPathComponent), ["a.txt", "b.txt", "c.txt", "e.txt"])
        XCTAssertEqual(try got.files.map { try String(contentsOf: $0, encoding: .utf8) }, ["a", "b", "c", "e"])
        try FileManager.default.removeItem(at: try XCTUnwrap(got.folder))
        // One that never comes: the rest is not lost.
        let late = Receiver()
        late.gives = [("now.txt", "x"), ("late.txt", "y")]
        late.delay = 30
        let some = await PasteboardFiles.receive([late], timeout: .milliseconds(300))
        XCTAssertEqual(some.files.map(\.lastPathComponent), ["now.txt"])
        try FileManager.default.removeItem(at: try XCTUnwrap(some.folder))
        // The types they come under are ones the canvas registers for.
        let drop = FileDrop(IOBoard().app)
        XCTAssertTrue(pasteboard.writeObjects([NSFilePromiseProvider(fileType: UTType.plainText.identifier, delegate: Named.shared)]))
        XCTAssertNotNil(pasteboard.availableType(from: drop.dropTypes))
        XCTAssertEqual(pasteboard.readObjects(forClasses: [NSFilePromiseReceiver.self])?.count, 1)
    }

    private final class Named: NSObject, NSFilePromiseProviderDelegate {
        static let shared = Named()
        func filePromiseProvider(_ provider: NSFilePromiseProvider, fileNameForType fileType: String) -> String { "promised.txt" }
        func filePromiseProvider(_ provider: NSFilePromiseProvider, writePromiseTo url: URL, completionHandler: @escaping ((any Error)?) -> Void) { completionHandler(nil) }
    }

    /// RENDER_DIR=<folder>: the hint and the notice, to look at.
    func testPictures() async throws {
        guard ProcessInfo.processInfo.environment["RENDER_DIR"] != nil else { throw XCTSkip("only with RENDER_DIR") }
        ShellTestSupport.prepare()
        try await ShellRenderTests.render("io-drop", width: 700, height: 420, DropHintView.Card(text: "Drop files to add them"))
        try await ShellRenderTests.render("io-notice", width: 700, height: 160, VStack(spacing: 24) {
            LocalNoticeView.Pill(text: LocalPersistence.otherTabNotice) {}
            LocalNoticeView.Pill(text: LocalPersistence.unreadableNote) {}
        }.frame(maxHeight: .infinity))
    }
}
