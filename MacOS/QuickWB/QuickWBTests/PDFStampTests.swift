import AppKit
import CoreGraphics
import PDFKit
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// src/pdf/export.ts on PDFs of many writers (Fixtures/iopdf.json, Tools/golden/iopdf.gen.mjs). With IO_OUT=<folder> the files
/// are kept there for Tools/golden/iocheck.mjs, which reads them with pdf.js and pdf-lib.
@MainActor final class PDFStampTests: XCTestCase {
    nonisolated static let part = UnitRect(u0: 0.1, v0: 0.2, u1: 0.4, v1: 0.7)

    static var out: URL? { ProcessInfo.processInfo.environment["IO_OUT"].map { URL(filePath: $0, directoryHint: .isDirectory) } }

    private func file(_ name: String) throws -> Data {
        try XCTUnwrap(try Fixtures.json("iopdf")["files"]?[name]?.stringValue.flatMap { Data(base64Encoded: $0) })
    }

    private func page(_ n: Int, _ asset: String = "pdf") -> WBElement {
        Elements.createImage(asset, Rect(x: 0, y: Double(n - 1) * 300, w: 300, h: 200), Elements.defaultPrefs(), page: n)
    }

    private func stamp(_ n: Int, _ part: UnitRect = part, highlighter: Bool = false, copy: Bool = false) -> AnnotatedPDF.PageStamp {
        .init(page: n, copy: copy, element: page(n), overlays: [.init(highlighter: highlighter, elements: [], part: part)])
    }

    /// Red in its upper half, blue below, half transparent at the right.
    private func picture(_ red: CGColor = CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)) throws -> PixelBuffer {
        let p = try XCTUnwrap(PixelBuffer(40, 40))
        let cg = try XCTUnwrap(p.context())
        cg.setFillColor(red)
        cg.fill(CGRect(x: 0, y: 20, width: 40, height: 20))
        cg.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        cg.fill(CGRect(x: 0, y: 0, width: 40, height: 20))
        cg.setBlendMode(.destinationIn)
        cg.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.5))
        cg.fill(CGRect(x: 20, y: 0, width: 20, height: 40))
        return p
    }

    private func shown(_ pdf: Data, _ n: Int, _ scale: Double = 2) throws -> (pixels: PixelBuffer, size: PageSize) {
        let source = try PdfSource(pdf)
        let size = try source.pageSize(n)
        let w = Int(size.width * scale), h = Int(size.height * scale)
        let image = try source.draw(n, scale, 0, 0, w, h)
        let out = try XCTUnwrap(PixelBuffer(w, h))
        try XCTUnwrap(out.context()).draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return (out, size)
    }

    private func rgb(_ p: PixelBuffer, _ u: Double, _ v: Double) -> [Double] {
        (p.color(Int(u * Double(p.width)), Int(v * Double(p.height))).components ?? []).prefix(3).map(Double.init)
    }

    private func same(_ a: [Double], _ b: [Double], _ message: String) {
        XCTAssertTrue(zip(a, b).allSatisfy { abs($0 - $1) < 0.03 }, "\(message): \(a) \(b)")
    }

    private func keep(_ name: String, _ data: Data, _ info: JSONValue? = nil) throws {
        guard let out = Self.out else { return }
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        try data.write(to: out.appending(path: name))
        if let info { try info.data().write(to: out.appending(path: name + ".json")) }
    }

    /// The picture lies where it was drawn and nothing else on any page changes, whatever /Rotate, the crop box, the way the
    /// file is written and what the page leaves behind.
    func testEveryKindOfFile() async throws {
        for (name, pages) in [
            ("tables", 8), ("streams", 8), ("nested", 3), ("crlf", 3), ("junk", 3), ("wrongtable", 3), ("notable", 3), ("packed", 1), ("hybrid", 1), ("updated", 3),
        ] {
            let original = try file(name)
            let drawn = try picture()
            // Every page but the second.
            let stamps = (1...pages).filter { $0 != 2 }.map { stamp($0) }
            let (data, rasterised) = try await AnnotatedPDF.buildAnnotatedPdf(original, stamps) { _, overlay, _ in .init(pixels: drawn, part: overlay.part) }
            XCTAssertFalse(rasterised, name)
            XCTAssertNotNil(data.range(of: original.suffix(from: original.range(of: Data("%PDF-".utf8))!.lowerBound)), "\(name): the original is in it as it was")
            try keep("\(name).after.pdf", data, ["pages": .array((1...pages).map { .number(Double($0)) }), "stamped": .array(stamps.map { .number(Double($0.page)) })])
            try keep("\(name).before.pdf", original)
            XCTAssertEqual(try PdfSource(data).numPages, pages)
            for n in 1...pages {
                let (before, size) = try shown(original, n), (after, size2) = try shown(data, n)
                XCTAssertEqual(size, size2)
                let what = "\(name) page \(n)"
                var outside = 0
                for y in stride(from: 0, to: before.height, by: 7) {
                    for x in stride(from: 0, to: before.width, by: 7) {
                        let u = Double(x) / Double(before.width), v = Double(y) / Double(before.height)
                        if n != 2, u > 0.09, u < 0.41, v > 0.19, v < 0.71 { continue }
                        if before.color(x, y) != after.color(x, y) { outside += 1 }
                    }
                }
                XCTAssertEqual(outside, 0, what)
                if n == 2 { continue }
                same(rgb(after, 0.17, 0.3), [1, 0, 0], what)
                same(rgb(after, 0.17, 0.6), [0, 0, 1], what)
                same(rgb(after, 0.11, 0.21), [1, 0, 0], what)
                same(rgb(after, 0.11, 0.69), [0, 0, 1], what)
                same(rgb(after, 0.35, 0.3), zip(rgb(before, 0.35, 0.3), [1, 0, 0]).map { ($0 + $1) / 2 }, what)
            }
            let a = try XCTUnwrap(PDFDocument(data: original)), b = try XCTUnwrap(PDFDocument(data: data))
            XCTAssertEqual(a.string, b.string)
            for n in 0..<pages {
                XCTAssertEqual(a.page(at: n)?.annotations.map(\.url), b.page(at: n)?.annotations.map(\.url), name)
                XCTAssertEqual(a.page(at: n)?.rotation, b.page(at: n)?.rotation)
                for kind in [PDFDisplayBox.mediaBox, .cropBox] { XCTAssertEqual(a.page(at: n)?.bounds(for: kind), b.page(at: n)?.bounds(for: kind)) }
            }
        }
    }

    /// A second set of annotations gets a copy of the page, behind it; highlighting multiplies.
    func testCopiesAndHighlighter() async throws {
        for name in ["tables", "streams", "nested", "hybrid"] {
            let original = try file(name)
            let count = try PdfSource(original).numPages
            let yellow = CGColor(srgbRed: 1, green: 1, blue: 0, alpha: 1)
            let drawn = try picture(yellow)
            let stamps = [stamp(1, highlighter: true), stamp(1, copy: true), stamp(1, copy: true)] + (count > 2 ? [stamp(3, copy: true)] : [])
            let (data, _) = try await AnnotatedPDF.buildAnnotatedPdf(original, stamps) { _, o, _ in .init(pixels: drawn, part: o.part) }
            let order = count > 2 ? [1, 1, 1, 2, 3, 3] + (4..<max(4, count + 1)) : [1, 1, 1]
            try keep("\(name)-copies.after.pdf", data, [
                "pages": .array(order.map { .number(Double($0)) }), "at": .array((count > 2 ? [1, 2, 3, 6] : [1, 2, 3]).map { .number(Double($0)) }), "multiply": true,
            ])
            try keep("\(name)-copies.before.pdf", original)
            XCTAssertEqual(try PdfSource(data).numPages, order.count, name)
            let (before, _) = try shown(original, 1), (first, _) = try shown(data, 1), (second, _) = try shown(data, 2)
            for (u, v, ink) in [(0.17, 0.3, [1.0, 1, 0]), (0.12, 0.42, [1, 1, 0]), (0.18, 0.55, [0, 0, 1])] {
                let under = rgb(before, u, v)
                same(rgb(first, u, v), zip(under, ink).map { $0 * $1 }, "\(name) multiplied")
                same(rgb(second, u, v), ink, "\(name) on top")
            }
            let doc = try XCTUnwrap(PDFDocument(data: data)), old = try XCTUnwrap(PDFDocument(data: original))
            for (i, n) in order.enumerated() {
                XCTAssertEqual(doc.page(at: i)?.string, old.page(at: n - 1)?.string)
                XCTAssertEqual(doc.page(at: i)?.annotations.map(\.url), old.page(at: n - 1)?.annotations.map(\.url))
                XCTAssertEqual(doc.page(at: i)?.bounds(for: .cropBox), old.page(at: n - 1)?.bounds(for: .cropBox))
            }
        }
    }

    /// The same page reached twice, a password for changes only, a file cut short: pictures of the pages.
    func testPicturesOfPages() async throws {
        let locked = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 300, height: 200)
        let cg = try XCTUnwrap(CGContext(consumer: XCTUnwrap(CGDataConsumer(data: locked)), mediaBox: &box, [kCGPDFContextOwnerPassword: "owner"] as CFDictionary))
        for _ in 0..<2 {
            cg.beginPDFPage(nil)
            cg.setFillColor(CGColor(srgbRed: 0.9, green: 0.8, blue: 0.2, alpha: 1))
            cg.fill(CGRect(x: 30, y: 40, width: 100, height: 60))
            cg.endPDFPage()
        }
        cg.closePDF()
        for (name, original) in [("twice", try file("twice")), ("owner", locked as Data)] {
            guard let source = try? PdfSource(original) else { XCTFail("\(name) does not open"); continue }
            let drawn = try picture()
            let (data, rasterised) = try await AnnotatedPDF.buildAnnotatedPdf(original, [stamp(2)]) { _, o, _ in .init(pixels: drawn, part: o.part) }
            XCTAssertTrue(rasterised, name)
            try keep("\(name).raster.pdf", data, ["pages": .number(Double(source.numPages))])
            XCTAssertEqual(try PdfSource(data).numPages, source.numPages)
            for n in 1...source.numPages {
                let (before, a) = try shown(original, n), (after, b) = try shown(data, n)
                XCTAssertEqual(a.width, b.width, accuracy: 0.01)
                XCTAssertEqual(a.height, b.height, accuracy: 0.01)
                if n != 2 { for p in [(0.2, 0.6), (0.9, 0.9), (0.5, 0.1)] { same(rgb(before, p.0, p.1), rgb(after, p.0, p.1), "\(name) \(n)") } }
            }
            same(rgb(try shown(data, 2).pixels, 0.17, 0.3), [1, 0, 0], name)
        }
        // Not a PDF, and one that needs a password: an error, for the message.
        do {
            _ = try await AnnotatedPDF.buildAnnotatedPdf(Data("not a pdf".utf8), [stamp(1)]) { _, _, _ in throw CancellationError() }
            XCTFail("no error")
        } catch PdfPageCache.PageError.unreadable {}
    }

    /// Files broken anywhere: an answer, never a crash or a hang.
    func testDamagedFiles() async throws {
        var g = SeededIORandom(state: 7)
        for name in ["nested", "packed", "hybrid", "updated", "tables"] {
            let original = try file(name)
            let drawn = try picture()
            for _ in 0..<60 {
                var data = original
                switch g.next() % 3 {
                case 0: data = data.prefix(Int(g.next() % UInt64(data.count)))
                case 1: for _ in 0..<6 { data[Int(g.next() % UInt64(data.count))] = UInt8(truncatingIfNeeded: g.next()) }
                default:
                    let at = Int(g.next() % UInt64(data.count)), n = min(data.count - at, Int(g.next() % 200))
                    data.removeSubrange(at..<(at + n))
                }
                guard let out = try? await AnnotatedPDF.buildAnnotatedPdf(Data(data), [stamp(1), stamp(1, copy: true)], draw: { _, o, _ in .init(pixels: drawn, part: o.part) })
                else { continue }
                XCTAssertGreaterThan(try PdfSource(out.data).numPages, 1, name)
            }
        }
    }

    // MARK: From a board

    private func pdfBoard(_ rotation: Double = 0) throws -> IOBoard {
        let board = IOBoard()
        let data = try file("tables")
        board.store.assets.put(Asset(id: "pdf", data: data, mime: "application/pdf", name: "Rich.pdf"))
        // Page 1 at twice its size, page 6 (turned and cropped: 150 x 200 pt) somewhere else.
        let one = WBElement(ElementData(id: "one", x: 1000, y: 500, w: 600, h: 400, rotation: rotation, style: Elements.defaultPrefs(), content: .image(assetId: "pdf", page: 1)))
        let six = Elements.createImage("pdf", Rect(x: 2000, y: 0, w: 75, h: 100), Elements.defaultPrefs(), page: 6)
        func turned(_ x: Double, _ y: Double) -> Point {
            let dx = x - 300, dy = y - 200
            return Point(1300 + dx * cos(rotation) - dy * sin(rotation), 700 + dx * sin(rotation) + dy * cos(rotation))
        }
        func box(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ fill: String, rotation r: Double) -> WBElement {
            let c = turned(x + w / 2, y + h / 2)
            var style = Elements.defaultPrefs()
            style.fill = fill
            style.stroke = fill
            return WBElement(ElementData(id: Elements.newId(), x: c.x - w / 2, y: c.y - h / 2, w: w, h: h, rotation: r, style: style, content: .shape(.rect, text: "")))
        }
        var small = Elements.defaultPrefs()
        small.fill = "#2f9e44"
        small.stroke = "#2f9e44"
        small.strokeWidth = 0.5
        board.store.loadDocument(DocumentData(elements: [
            one, six, box(400, 40, 120, 80, "#e03131", rotation: rotation), box(560, 300, 100, 60, "#1971c2", rotation: rotation),
            WBElement(ElementData(id: "g", x: 2010, y: 10, w: 20, h: 10, style: small, content: .shape(.rect, text: ""))),
        ], camera: nil))
        return board
    }

    func testFromABoard() async throws {
        let dir = try IOTest.folder("pdf")
        defer { try? FileManager.default.removeItem(at: dir) }
        for rotation in [0, 0.5, .pi / 2] {
            let board = try pdfBoard(rotation)
            let url = dir.appending(path: "out.pdf")
            let asked = IOBoard.panels(save: url)
            await AnnotatedPDF.exportAnnotatedPdf(board.app, "pdf")
            XCTAssertEqual(asked.names, ["Rich-annotated.pdf"])
            XCTAssertEqual(asked.types, ["com.adobe.pdf"])
            XCTAssertEqual(board.toasts.last, "Exported annotated PDF")
            let data = try Data(contentsOf: url)
            try keep("board-\(Int(rotation * 100)).pdf", data)
            XCTAssertEqual(try PdfSource(data).numPages, 8)
            let (one, _) = try shown(data, 1, 4), (six, size) = try shown(data, 6, 4)
            // The element is twice as large as the page.
            same(rgb(one, 460.0 / 600, 80.0 / 400), [0xE0 / 255.0, 0x31 / 255.0, 0x31 / 255.0], "red \(rotation)")
            same(rgb(one, 405.0 / 600, 45.0 / 400), [0xE0 / 255.0, 0x31 / 255.0, 0x31 / 255.0], "red corner \(rotation)")
            same(rgb(one, 515.0 / 600, 115.0 / 400), [0xE0 / 255.0, 0x31 / 255.0, 0x31 / 255.0], "red corner \(rotation)")
            same(rgb(one, 590.0 / 600, 330.0 / 400), [0x19 / 255.0, 0x71 / 255.0, 0xC2 / 255.0], "blue \(rotation)")
            same(rgb(one, 395.0 / 600, 30.0 / 400), [1, 1, 1], "beside it \(rotation)")
            XCTAssertEqual(size.width, 150)
            same(rgb(six, 20.0 / 75, 15.0 / 100), [0x2F / 255.0, 0x9E / 255.0, 0x44 / 255.0], "green")
            if let out = Self.out, let image = one.image, let png = FileImport.encode(image, .png) { try png.write(to: out.appending(path: "board-\(Int(rotation * 100)).png")) }
        }
    }

    func testMessages() async throws {
        let board = try pdfBoard()
        await AnnotatedPDF.exportAnnotatedPdf(board.app, "gone")
        XCTAssertEqual(board.toasts, ["The PDF’s data is missing."])
        board.clearToasts()
        // Cancelled: nothing is said.
        _ = IOBoard.panels(save: nil)
        await AnnotatedPDF.exportAnnotatedPdf(board.app, "pdf")
        XCTAssertEqual(board.toasts, [])
        // A place that cannot be written.
        _ = IOBoard.panels(save: URL(filePath: "/nonexistent/folder/a.pdf"))
        await AnnotatedPDF.exportAnnotatedPdf(board.app, "pdf")
        XCTAssertEqual(board.toasts.last, "Could not export the PDF.")
        board.store.assets.put(Asset(id: "bad", data: Data("%PDF-1.4".utf8), mime: "application/pdf", name: ".pdf"))
        let asked = IOBoard.panels(save: FileManager.default.temporaryDirectory.appending(path: "x-\(UUID().uuidString).pdf"))
        await AnnotatedPDF.exportAnnotatedPdf(board.app, "bad")
        XCTAssertEqual(board.toasts.last, "Could not export the PDF.")
        XCTAssertTrue(asked.names[0].hasPrefix("quickwb-20") && asked.names[0].hasSuffix("-annotated.pdf"), asked.names[0])
    }

    /// 500 pages with something on each.
    func testALongDocument() async throws {
        let long = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 600, height: 800)
        let cg = try XCTUnwrap(CGContext(consumer: XCTUnwrap(CGDataConsumer(data: long)), mediaBox: &box, nil))
        for i in 0..<500 {
            cg.beginPDFPage(nil)
            cg.fill(CGRect(x: 30, y: i, width: 100, height: 60))
            cg.endPDFPage()
        }
        cg.closePDF()
        let drawn = try picture()
        let start = ContinuousClock.now
        let (data, _) = try await AnnotatedPDF.buildAnnotatedPdf(long as Data, (1...500).flatMap { [stamp($0), stamp($0, copy: true)] }) { _, o, _ in
            .init(pixels: drawn, part: o.part)
        }
        XCTAssertEqual(try PdfSource(data).numPages, 1000)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(20))
        print("TIME 1000 stamps:", ContinuousClock.now - start)
    }
}

struct SeededIORandom: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        return state >> 16 ^ state << 24
    }
}
