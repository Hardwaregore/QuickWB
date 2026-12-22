import AppKit
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// src/io/clipboard.ts, on a pasteboard of its own: the user's clipboard is never touched.
@MainActor final class IOClipboardTests: XCTestCase {
    private var board: NSPasteboard!
    private var real = 0

    override func setUp() async throws {
        ShellTestSupport.prepare()
        board = NSPasteboard(name: .init("quickwb-test-\(UUID().uuidString)"))
        ClipboardIO.pasteboard = board
        ClipboardIO.webOrigin = { "https://quickwb.example.test" }
    }

    override func tearDown() async throws { board.releaseGlobally() }

    private func select(_ store: Store, _ els: [WBElement]) {
        store.addElements(els, select: true)
        store.commit()
    }

    func testCopyAndPasteCascade() async throws {
        let a = IOBoard()
        a.tools.pointer = Point(500, 300)
        select(a.store, [IOTest.rect("r", 10, 20, 100, 50), Elements.createText(Point(0, 100), "words", Elements.defaultPrefs())])
        ClipboardIO.copySelection(a.app)
        XCTAssertEqual(board.string(forType: .string), "words")
        XCTAssertTrue(ClipboardIO.canPaste())
        await ClipboardIO.paste(a.app)
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(a.store.elements.count, 6)
        XCTAssertEqual(Set(a.store.elements.map(\.id)).count, 6, "new ids")
        let box = { (i: Int) in Elements.elementsAABB(Array(a.store.elements[i..<(i + 2)]))! }
        XCTAssertEqual(box(2).x + box(2).w / 2, 500, accuracy: 1e-9)
        XCTAssertEqual(box(2).y + box(2).h / 2, 300, accuracy: 1e-9)
        XCTAssertEqual(box(4).x, box(2).x + 16, accuracy: 1e-9)
        XCTAssertEqual(a.store.selection.count, 2)
        XCTAssertEqual(a.store.tool, .select)
        // Not over the board: the middle of the view. Copied again: the cascade starts anew.
        a.tools.pointer = nil
        ClipboardIO.copySelection(a.app)
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(box(6).x + box(6).w / 2, 600, accuracy: 1e-9)
        a.store.setCamera(Camera(x: 0, y: 0, z: 4))
        await ClipboardIO.paste(a.app, Point(1, 2))
        XCTAssertEqual(box(8).x + box(8).w / 2, 5, accuracy: 1e-9, "16 points on screen")
    }

    func testCut() async throws {
        let a = IOBoard()
        select(a.store, [IOTest.rect("r")])
        ClipboardIO.cutSelection(a.app)
        XCTAssertEqual(a.store.elements.count, 0)
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(a.store.elements.count, 1)
        // Nothing selected: what was copied stays.
        a.store.setSelection([])
        let count = board.changeCount
        XCTAssertFalse(ClipboardIO.copySelection(a.app))
        XCTAssertEqual(board.changeCount, count)
        XCTAssertNil(board.string(forType: .string), "no text, no empty string for other apps")
    }

    func testIgnoredWhileEditingAndExporting() async throws {
        let a = IOBoard()
        select(a.store, [IOTest.rect("r")])
        ClipboardIO.copySelection(a.app)
        ExportIO.beginExport(a.store)
        await ClipboardIO.paste(a.app)
        XCTAssertFalse(ClipboardIO.copySelection(a.app))
        XCTAssertEqual(a.store.elements.count, 1)
        ExportIO.endExport(a.store)
        a.store.setAccess(.view)
        await ClipboardIO.paste(a.app)
        ClipboardIO.cutSelection(a.app)
        XCTAssertEqual(a.store.elements.count, 1)
        XCTAssertEqual(a.toasts, [LiveStatus.viewOnlyMessage])
        XCTAssertTrue(ClipboardIO.copySelection(a.app), "a viewer may copy")
    }

    /// To another window of this app: with every file. To another copy of the app: with files up to 5 MB together.
    func testPicturesTravel() async throws {
        let a = IOBoard(), b = IOBoard()
        a.store.assets.put(IOTest.asset("small"))
        a.store.assets.put(Asset(id: "huge", data: Data(repeating: 1, count: 6_000_000), mime: "image/png", name: "h.png"))
        select(a.store, [IOTest.image("small"), IOTest.image("huge")])
        ClipboardIO.copySelection(a.app)
        await ClipboardIO.paste(b.app)
        XCTAssertEqual(b.store.elements.count, 2)
        XCTAssertEqual(b.store.assets.get("huge")?.data.count, 6_000_000)

        func again(_ target: IOBoard) async throws {
            // As if it had been copied by somebody else.
            let types = board.types ?? [], data = types.map { board.data(forType: $0) }
            board.clearContents()
            for (t, d) in zip(types, data) { if let d { board.setData(d, forType: t) } }
            await ClipboardIO.paste(target.app)
        }
        let c = IOBoard()
        try await again(c)
        XCTAssertEqual(c.store.elements.count, 0)
        XCTAssertEqual(c.toasts, ["2 copied images or files could not be pasted: the data is not available here."])

        a.store.setSelection([a.store.elements[0].id])
        ClipboardIO.copySelection(a.app)
        let d = IOBoard()
        try await again(d)
        XCTAssertEqual(d.store.elements.count, 1)
        XCTAssertEqual(d.store.assets.get("small")?.data, Data("bytes".utf8))
        XCTAssertEqual(d.toasts, [])
    }

    func testTextAndPictures() async throws {
        let a = IOBoard()
        let paste = { (text: String) in
            self.board.clearContents()
            self.board.setString(text, forType: .string)
            await ClipboardIO.paste(a.app)
        }
        await paste("  \r\n\r\n  indented\r\nnext\r   \n")
        XCTAssertEqual(a.store.elements.first?.text, "  indented\nnext")
        await paste(" \n \n")
        XCTAssertEqual(a.store.elements.count, 1)
        XCTAssertEqual(a.toasts, ["There is nothing to paste."])
        await paste(String(repeating: "é", count: 20005))
        XCTAssertEqual(a.store.elements[1].text?.utf16.count, 20000)

        // A screenshot.
        let pixels = try XCTUnwrap(PixelBuffer(20, 10, opaque: true)?.image)
        board.clearContents()
        board.setData(try XCTUnwrap(FileImport.encode(pixels, .tiff)), forType: .tiff)
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(a.store.elements[2].type, .image)
        XCTAssertEqual(a.store.assets.all().first?.name, "image.png")
        XCTAssertEqual(a.store.assets.all().first?.mime, "image/png")

        // Cells of a spreadsheet: text and a picture of it.
        board.clearContents()
        board.setData(try XCTUnwrap(FileImport.encode(pixels, .png)), forType: .png)
        board.setData(Data("{\\rtf1 a}".utf8), forType: .rtf)
        board.setString("a\tb", forType: .string)
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(a.store.elements[3].text, "a\tb")
    }

    func testFilesCopiedInFinder() async throws {
        let dir = try IOTest.folder("paste")
        defer { try? FileManager.default.removeItem(at: dir) }
        let urls = try ["a.txt", "b.txt"].map { name -> URL in
            let url = dir.appending(path: name)
            try Data(name.utf8).write(to: url)
            return url
        }
        board.clearContents()
        board.writeObjects(urls.map { $0 as NSURL })
        let a = IOBoard()
        await ClipboardIO.paste(a.app)
        XCTAssertEqual(a.store.elements.map(\.text), ["a.txt", "b.txt"], "the files, not their names")
    }

    // MARK: What browsers put there

    /// Bytes as Safari wrote them (macOS 26), and as Chromium's and Firefox's sources lay them out.
    func testFormats() throws {
        let json = "{\"a\":\"é漢\"}"
        XCTAssertEqual(
            WebClipboard.webkitData(ClipboardIO.clipboardMime, json, origin: "https://quickwb.example.test").map { String($0 >> 4, radix: 16) + String($0 & 15, radix: 16) }.joined(),
            "010000001c0000000168747470733a2f2f717569636b77622e6578616d706c652e74657374020000000000000015000000016170706c69636174696f6e2f782d717569636b77620a000000007b002200610022003a002200e900226f22007d000a00000001746578742f706c61696effffffff020000000000000015000000016170706c69636174696f6e2f782d717569636b77620a00000001746578742f706c61696e")
        let odd = [("t", "v"), ("application/x-quickwb", json), ("type", ""), ("e", "😀")]
        for (type, value) in odd {
            XCTAssertEqual(WebClipboard.readChromium(WebClipboard.chromiumData(type, value), type), value)
            XCTAssertEqual(WebClipboard.readWebkit(WebClipboard.webkitData(type, value, origin: "x"), type), value)
            XCTAssertEqual(WebClipboard.readFirefox(WebClipboard.firefoxData(type, value), type), value)
            XCTAssertNil(WebClipboard.readChromium(WebClipboard.chromiumData(type, value), "other"))
        }
        // uint32 size, uint32 count, then length and units, padded.
        XCTAssertEqual(
            [UInt8](WebClipboard.chromiumData("abc", "de")),
            [24, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 97, 0, 98, 0, 99, 0, 0, 0, 2, 0, 0, 0, 100, 0, 101, 0].enumerated().map { $0.offset == 0 ? 24 : $0.element })
        XCTAssertEqual([UInt8](WebClipboard.firefoxData("a", "b")), [0, 0, 0, 1, 0, 0, 0, 2, 97, 0, 0, 0, 0, 2, 98, 0, 0, 0, 0, 0])

        // Damaged in every place: nil or something, never a crash.
        for data in [WebClipboard.chromiumData("abc", json), WebClipboard.webkitData("abc", json, origin: "https://x"), WebClipboard.firefoxData("abc", json)] {
            for i in data.indices {
                for v in [UInt8(0), 0x7F, 0xFF] {
                    var bad = data
                    bad[i] = v
                    for cut in [bad, bad.prefix(i), bad.dropFirst(i)] {
                        _ = WebClipboard.readChromium(cut, "abc")
                        _ = WebClipboard.readWebkit(cut, "abc")
                        _ = WebClipboard.readFirefox(cut, "abc")
                    }
                }
            }
        }
    }

    func testGarbageFromAPage() async throws {
        let a = IOBoard()
        for json in ["", "nope", "[]", "{}", "{\"elements\":7}", "{\"elements\":[{\"type\":\"rect\"},null,{\"type\":\"image\",\"assetId\":\"x\"}],\"assets\":[{\"id\":\"x\"}]}"] {
            board.clearContents()
            board.setData(WebClipboard.chromiumData(ClipboardIO.clipboardMime, json), forType: WebClipboard.chromium)
            await ClipboardIO.paste(a.app)
        }
        XCTAssertLessThanOrEqual(a.store.elements.count, 1)
    }
}
