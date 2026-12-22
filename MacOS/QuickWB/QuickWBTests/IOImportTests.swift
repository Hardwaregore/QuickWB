import AppKit
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// src/io/files.ts: against the web app (Fixtures/ioimport.json, Tools/golden/ioimport.gen.mjs), and what is the Mac's own.
@MainActor final class IOImportTests: XCTestCase {
    override func setUp() async throws { TextMetrics.setMeasurer(TestSupport.fixedMeasurer) }
    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    private func num(_ v: JSONValue?) -> Double { v?.doubleValue ?? .nan }

    /// The same files on the same view give the same board, camera and message.
    func testAsTheWebApp() async throws {
        let golden = try Fixtures.json("ioimport")
        for (i, c) in try XCTUnwrap(golden["scenarios"]?.arrayValue).enumerated() {
            let board = IOBoard(Viewport(w: num(c["viewport"]?["w"]), h: num(c["viewport"]?["h"])))
            let store = board.store
            let names = c["files"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let what = "\(i) \(names)"
            store.setPrefs(StylePatch(Serialize.sanitizeStyle(c["prefs"], Elements.defaultPrefs())))
            let before = Camera(x: num(c["camera"]?["x"]), y: num(c["camera"]?["y"]), z: num(c["camera"]?["z"]))
            store.setCamera(before)
            for (k, piece) in (c["chrome"]?.arrayValue ?? []).enumerated() {
                board.app.chrome.report("\(k)", piece["kind"] == "panel" ? .panel : .bar, Rect(x: num(piece["x"]), y: num(piece["y"]), w: num(piece["w"]), h: num(piece["h"])))
            }
            let files = names.map { name -> ImportedFile in
                let f = golden["files"]?[name]
                return .data(Data(base64Encoded: f?["data"]?.stringValue ?? "")!, name: f?["name"]?.stringValue ?? "", mime: f?["type"]?.stringValue ?? "")
            }
            await FileImport.importFiles(board.app, files, c["at"].map { Point(num($0["x"]), num($0["y"])) })

            let expected = Serialize.sanitizeElements(c["elements"])
            XCTAssertEqual(store.elements.count, expected.count, what)
            let webAssets = Dictionary(uniqueKeysWithValues: (c["assets"]?.arrayValue ?? []).map { ($0["id"]?.stringValue ?? "", $0) })
            for (a, b) in zip(store.elements, expected) {
                XCTAssertEqual(a.type, b.type, what)
                for (p, q) in [(a.x, b.x), (a.y, b.y), (a.w, b.w), (a.h, b.h)] {
                    XCTAssertEqual(p, q, accuracy: max(abs(q) * 1e-9, 1e-12 / before.z), "\(what) \(a.type)")
                }
                XCTAssertEqual(a.style, b.style, what)
                XCTAssertEqual(a.text, b.text, what)
                XCTAssertEqual(Elements.newId().count, a.id.count)
                switch (a.content, b.content) {
                case (.image(let x, let p), .image(let y, let q)):
                    XCTAssertEqual(p, q, what)
                    check(store.assets.get(x), webAssets[y], what)
                case (.file(let x, let name, let mime, let size), .file(let y, let name2, let mime2, let size2)):
                    XCTAssertEqual(name, name2)
                    XCTAssertEqual(mime, mime2, what)
                    XCTAssertEqual(size, size2)
                    check(store.assets.get(x), webAssets[y], what)
                default: break
                }
            }
            XCTAssertEqual(store.assets.all().count, webAssets.count, what)
            XCTAssertEqual(store.selection.count, expected.count, what)
            for (p, q) in [(store.camera.x, num(c["after"]?["x"])), (store.camera.y, num(c["after"]?["y"]))] {
                XCTAssertEqual(p, q, accuracy: max(abs(q) * 1e-9, 1e-6 / before.z), what)
            }
            XCTAssertEqual(store.camera.z, num(c["after"]?["z"]), accuracy: before.z * 1e-9, what)
            XCTAssertEqual(board.toasts, c["toasts"]?.arrayValue?.compactMap { $0.arrayValue?.first?.stringValue }, what)
            store.undo()
            XCTAssertEqual(store.elements.count, 0, "one undo step")
        }
    }

    private func check(_ asset: Asset?, _ web: JSONValue?, _ what: String) {
        XCTAssertEqual(asset?.mime, web?["mime"]?.stringValue, what)
        XCTAssertEqual(asset?.name, web?["name"]?.stringValue, what)
        XCTAssertEqual(Double(asset?.data.count ?? -1), num(web?["size"]), what)
    }

    // MARK: Files on disk

    func testFilesFromDisk() async throws {
        let dir = try IOTest.folder("import")
        defer { try? FileManager.default.removeItem(at: dir) }
        func file(_ name: String, _ data: Data) throws -> ImportedFile {
            let url = dir.appending(path: name)
            try data.write(to: url)
            return .url(url)
        }
        let folder = dir.appending(path: "a folder", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        let png = try picture(30, 20, .png)
        let board = IOBoard()
        await FileImport.importFiles(board.app, [
            try file("a.png", png), try file("b.md", Data("# hi".utf8)), try file("c.ts", Data("let a = 1\n".utf8)), try file("d", Data([1, 2])),
            try file("e.docx", Data([3])), try file("f.csv", Data("a,b\n1,2".utf8)), try file("Notes.PDF", Data("no".utf8)),
        ])
        let els = Array(board.store.elements)
        XCTAssertEqual(els.map(\.type), [.image, .text, .text, .file, .file, .text, .file])
        XCTAssertEqual(els[1].style.fontFamily, .sans)
        XCTAssertEqual(els[2].style.fontFamily, .mono)
        XCTAssertEqual(els[5].style.fontFamily, .mono)
        XCTAssertEqual(board.store.assets.all().map(\.mime), [
            "image/png", "application/octet-stream", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/pdf",
        ])
        XCTAssertEqual(board.toasts, ["Could not render Notes.PDF; added it as a file."])

        board.clearToasts()
        await FileImport.importFiles(board.app, [.url(folder)])
        XCTAssertEqual(board.toasts, ["a folder is a folder; only files can be added."])
        board.clearToasts()
        await FileImport.importFiles(board.app, [.url(dir.appending(path: "gone.txt")), .url(folder)])
        XCTAssertEqual(board.toasts, ["Could not add gone.txt. (+1 more)"])

        // 50 MB and one byte: refused without being read.
        let big = dir.appending(path: "big.zip")
        FileManager.default.createFile(atPath: big.path, contents: nil)
        let handle = try FileHandle(forWritingTo: big)
        try handle.truncate(atOffset: UInt64(FileImport.maxFileBytes + 1))
        board.clearToasts()
        let count = board.store.elements.count
        await FileImport.importFiles(board.app, [.url(big)])
        XCTAssertEqual(board.toasts, ["big.zip is too large (max 50 MB)."])
        XCTAssertEqual(board.store.elements.count, count)
        try handle.truncate(atOffset: UInt64(FileImport.maxFileBytes))
        await FileImport.importFiles(board.app, [.url(big)])
        XCTAssertEqual(board.store.elements.count, count + 1)
    }

    func testAViewerIsTold() async {
        let board = IOBoard()
        board.store.setAccess(.view)
        await FileImport.importFiles(board.app, [.data(Data("x".utf8), name: "a.txt", mime: "text/plain")])
        XCTAssertEqual(board.store.elements.count, 0)
        XCTAssertEqual(board.toasts, [LiveStatus.viewOnlyMessage])
    }

    // MARK: Pictures

    private func picture(_ w: Int, _ h: Int, _ type: UTType, alpha: Bool = false, orientation: Int = 1) throws -> Data {
        let buffer = try XCTUnwrap(PixelBuffer(w, h, opaque: !alpha))
        let cg = try XCTUnwrap(buffer.context())
        cg.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        cg.fill(CGRect(x: 0, y: 0, width: alpha ? w / 2 : w, height: h))
        // The top row of the picture as it is stored.
        cg.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        cg.fill(CGRect(x: 0, y: h - h / 4, width: alpha ? w / 2 : w, height: h / 4))
        let out = NSMutableData()
        let to = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil), type.identifier)
        CGImageDestinationAddImage(to, try XCTUnwrap(buffer.image), [kCGImagePropertyOrientation: orientation] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(to), type.identifier)
        return out as Data
    }

    /// HEIC and the like become what every browser shows.
    func testPicturesBrowsersCannotShow() async throws {
        let cases: [(String, UTType, Bool, Int, String, String)] = [
            ("IMG_1.HEIC", .heic, false, 1, "IMG_1.jpg", "image/jpeg"), ("turned.heic", .heic, false, 6, "turned.jpg", "image/jpeg"),
            ("clear.heic", .heic, true, 1, "clear.png", "image/png"), ("scan.tiff", .tiff, false, 1, "scan.png", "image/png"),
            ("two.words.tif", .tiff, true, 1, "two.words.png", "image/png"), ("wrong.png", .heic, false, 1, "wrong.jpg", "image/jpeg"),
        ]
        for (name, type, alpha, orientation, shown, mime) in cases {
            let board = IOBoard()
            let data = try picture(80, 40, type, alpha: alpha, orientation: orientation)
            await FileImport.importFiles(board.app, [.data(data, name: name, mime: UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "")])
            let el = try XCTUnwrap(board.store.elements.first, name)
            guard case .image(let id, nil) = el.content else { XCTFail(name); continue }
            let asset = try XCTUnwrap(board.store.assets.get(id))
            XCTAssertEqual(asset.name, shown)
            XCTAssertEqual(asset.mime, mime)
            XCTAssertTrue(asset.data.starts(with: mime == "image/png" ? [0x89, 0x50, 0x4E, 0x47] : [0xFF, 0xD8, 0xFF]))
            XCTAssertEqual([el.w, el.h], orientation == 6 ? [40, 80] : [80, 40], name)
            let pixels = try XCTUnwrap(try ImageDecoder(asset.data).level(0))
            // Orientation 6: the stored top is at the right.
            let blue = orientation == 6 ? pixels.color(38, 40) : pixels.color(10, 3), red = orientation == 6 ? pixels.color(5, 40) : pixels.color(10, 30)
            XCTAssertGreaterThan(blue.components![2], 0.9, name)
            XCTAssertGreaterThan(red.components![0], 0.9, name)
            if alpha { XCTAssertLessThan(pixels.color(70, 20).alpha, 0.05, name) }
            XCTAssertEqual(board.toasts, [])
        }
        // What browsers show stays as it is, byte for byte.
        for type in [UTType.png, .jpeg, .gif, .bmp] {
            let data = try picture(8, 8, type)
            XCTAssertNil(FileImport.converted(.init(name: "x", mime: "", data: data)), type.identifier)
        }
        XCTAssertNil(FileImport.converted(.init(name: "x.heic", mime: "", data: Data([1, 2, 3]))))
        // A picture format that nothing here can read stays a file.
        let board = IOBoard()
        await FileImport.importFiles(board.app, [.data(Data([1, 2, 3]), name: "x.heic", mime: "image/heic")])
        XCTAssertEqual(board.store.elements.first?.type, .file)
    }

    func testNoisyScanBecomesAJpeg() throws {
        let buffer = try XCTUnwrap(PixelBuffer(2600, 2000, opaque: true))
        var g = SystemRandomNumberGenerator()
        for y in 0..<buffer.height {
            let row = buffer.base.advanced(by: y * buffer.bytesPerRow).assumingMemoryBound(to: UInt32.self)
            for x in 0..<buffer.width { row[x] = g.next() }
        }
        let tiff = try XCTUnwrap(FileImport.encode(try XCTUnwrap(buffer.image), .tiff))
        let out = try XCTUnwrap(FileImport.converted(.init(name: "noise.tiff", mime: "image/tiff", data: tiff)))
        XCTAssertEqual(out.mime, "image/jpeg")
        XCTAssertLessThan(out.data.count, tiff.count)
    }

    // MARK: PDFs

    func testLockedAndLongPdfs() async throws {
        let out = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 100, height: 80)
        let consumer = try XCTUnwrap(CGDataConsumer(data: out))
        let cg = try XCTUnwrap(CGContext(consumer: consumer, mediaBox: &box, [kCGPDFContextUserPassword: "secret", kCGPDFContextOwnerPassword: "owner"] as CFDictionary))
        cg.beginPDFPage(nil)
        cg.endPDFPage()
        cg.closePDF()
        let board = IOBoard()
        await FileImport.importFiles(board.app, [.data(out as Data, name: "secret.pdf", mime: "application/pdf")])
        XCTAssertEqual(board.toasts, ["secret.pdf is password-protected; added it as a file."])
        guard case .file(_, "secret.pdf", "application/pdf", _)? = board.store.elements.first?.content else { return XCTFail() }

        let long = NSMutableData()
        let pages = try XCTUnwrap(CGContext(consumer: try XCTUnwrap(CGDataConsumer(data: long)), mediaBox: &box, nil))
        for _ in 0..<503 {
            pages.beginPDFPage(nil)
            pages.endPDFPage()
        }
        pages.closePDF()
        let second = IOBoard()
        await FileImport.importFiles(second.app, [.data(long as Data, name: "long.pdf", mime: "")])
        XCTAssertEqual(second.toasts, ["Only the first 500 of 503 pages of long.pdf were added."])
        XCTAssertEqual(second.store.elements.count, 500)
        XCTAssertEqual(second.store.assets.all().count, 1)
        if case .image(_, let page) = second.store.elements[499].content { XCTAssertEqual(page, 500) }
    }

    /// The style panel opens for what was added, and the picture is framed beside it.
    func testFramesBesideAPanelThatOpens() async throws {
        let board = IOBoard()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: IOPanelBoard(app: board.app))
        board.window.nsWindow = window
        window.contentView?.layoutSubtreeIfNeeded()
        let data = try picture(1150, 900, .png)
        await FileImport.importFiles(board.app, [.data(data, name: "a.png", mime: "image/png"), .data(data, name: "b.png", mime: "image/png")])
        let area = board.app.chrome.freeArea(1200, 800)
        XCTAssertEqual(area.x, 268)
        let shown = CameraMath.worldRectToScreen(board.store.camera, try XCTUnwrap(Elements.contentBounds(board.store.elements)))
        XCTAssertGreaterThanOrEqual(shown.x, 268)
        XCTAssertLessThanOrEqual(shown.x + shown.w, 1200)
        board.window.nsWindow = nil
    }

    // MARK: Taking what is opened or dropped

    func testBoardFilesOpenAndTheRestIsAdded() async throws {
        let dir = try IOTest.folder("take")
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appending(path: "my.QWB")
        try Serialize.writeBoard(DocumentData(elements: [IOTest.rect("r", 100, 100)], camera: nil), [], to: file)
        let board = IOBoard()
        await FileImport.take(board.app, [.data(Data("note".utf8), name: "a.txt", mime: "text/plain"), .url(file)], Point(0, 0))
        XCTAssertEqual(board.store.elements.map(\.type), [.rect, .text])
        XCTAssertEqual(board.toasts, ["Board opened"])
    }
}

import SwiftUI

/// Reports a panel at the left once something is selected, as the style panel does.
private struct IOPanelBoard: View {
    let app: BoardApp

    var body: some View {
        ZStack(alignment: .topLeading) {
            SwiftUI.Color.clear
            if !app.state.selection.isEmpty {
                SwiftUI.Color.gray.frame(width: 248, height: 500).padding(.leading, 12).padding(.top, 60)
                    .overlay(alignment: .topLeading) {
                        SwiftUI.Color.clear.frame(width: 248, height: 500).reportsChrome("panel", .panel, in: app.chrome).padding(.leading, 12).padding(.top, 60)
                    }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .coordinateSpace(.named(ChromeLayout.space))
    }
}
