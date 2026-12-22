import CoreGraphics
import Foundation
import XCTest
@testable import QuickWB

/// Fixtures/io.json: what the web app's src/io, src/home/localboards.ts and src/pdf/export.ts answer (Tools/golden/io.gen.mjs).
@MainActor final class IOGoldenTests: XCTestCase {
    private static var loaded: JSONValue?
    private func golden(_ key: String) throws -> [JSONValue] {
        if Self.loaded == nil { Self.loaded = try Fixtures.json("io") }
        return try XCTUnwrap(Self.loaded?[key]?.arrayValue)
    }

    override func setUp() async throws { TextMetrics.setMeasurer(TestSupport.fixedMeasurer) }
    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    private func num(_ v: JSONValue?) -> Double {
        if let d = v?.doubleValue { return d }
        switch v?.stringValue {
        case "Infinity": return .infinity
        case "-Infinity": return -.infinity
        default: return .nan
        }
    }
    private func bytes(_ v: JSONValue?) -> Data { Data(base64Encoded: v?.stringValue ?? "") ?? Data() }
    private func rect(_ v: JSONValue?) -> Rect { Rect(x: num(v?["x"]), y: num(v?["y"]), w: num(v?["w"]), h: num(v?["h"])) }
    private func camera(_ v: JSONValue?) -> Camera { Camera(x: num(v?["x"]), y: num(v?["y"]), z: num(v?["z"])) }
    private func ids(_ v: JSONValue?) -> [String] { v?.arrayValue?.compactMap(\.stringValue) ?? [] }
    private func close(_ a: Rect?, _ b: Rect?, _ message: String) {
        guard let a, let b else { return XCTAssertTrue(a == nil && b == nil, message) }
        for (p, q) in [(a.x, b.x), (a.y, b.y), (a.w, b.w), (a.h, b.h)] { XCTAssertTrue(TestSupport.close(p, q), "\(message): \(a) \(b)") }
    }
    private func close(_ a: Camera, _ b: Camera, _ message: String) {
        for (p, q) in [(a.x, b.x), (a.y, b.y), (a.z, b.z)] { XCTAssertTrue(TestSupport.close(p, q), "\(message): \(a) \(b)") }
    }
    private func close(_ a: UnitRect?, _ b: JSONValue?, _ message: String) {
        guard let b, b != .null else { return XCTAssertNil(a, message) }
        for (p, q) in [(a?.u0, b["u0"]), (a?.v0, b["v0"]), (a?.u1, b["u1"]), (a?.v1, b["v1"])] {
            XCTAssertEqual(p ?? .nan, num(q), accuracy: 1e-9, message)
        }
    }

    func testDecodeTextBytes() throws {
        for (i, c) in try golden("decode").enumerated() {
            let expected: [UInt16]? = c["text"] == .null ? nil : {
                let b = [UInt8](bytes(c["text"]))
                return stride(from: 0, to: b.count, by: 2).map { UInt16(b[$0]) | UInt16(b[$0 + 1]) << 8 }
            }()
            XCTAssertEqual(TextDecoding.decodeTextBytes(bytes(c["bytes"])).map { Array($0.utf16) }, expected, "case \(i): \(Array(bytes(c["bytes"])))")
            // The same from the middle of something.
            XCTAssertEqual(TextDecoding.decodeTextBytes((Data([1, 2]) + bytes(c["bytes"])).dropFirst(2)).map { Array($0.utf16) }, expected, "slice \(i)")
        }
    }

    func testSanitizeFilename() throws {
        for c in try golden("names") { XCTAssertEqual(Download.sanitizeFilename(c["name"]?.stringValue ?? ""), c["clean"]?.stringValue) }
        let date = try XCTUnwrap(Calendar(identifier: .gregorian).date(from: DateComponents(year: 2026, month: 1, day: 31, hour: 5, minute: 2)))
        XCTAssertEqual(Download.timestampedName("board", date), "board-2026-01-31-0502")
    }

    func testExportSizes() throws {
        for c in try golden("sizes") {
            let crop = Rect(x: 0, y: 0, w: num(c["w"]), h: num(c["h"])), z = num(c["z"])
            let got = ExportIO.exportPixelSize(crop, z), px = c["px"]
            XCTAssertEqual(Double(got.width), num(px?["width"]), "\(c)")
            XCTAssertEqual(Double(got.height), num(px?["height"]), "\(c)")
            XCTAssertEqual(got.limited, px?["limited"]?.boolValue, "\(c)")
            XCTAssertTrue(TestSupport.close(got.scale, num(px?["scale"])), "\(c)")
            let pt = ExportIO.pdfPageSize(crop, z.isFinite ? z : 1)
            XCTAssertTrue(TestSupport.close(pt.widthPt, num(c["pt"]?["widthPt"])), "\(c) \(pt)")
            XCTAssertTrue(TestSupport.close(pt.heightPt, num(c["pt"]?["heightPt"])), "\(c) \(pt)")
        }
    }

    func testExportSessions() throws {
        for (i, c) in try golden("sessions").enumerated() {
            let store = Store()
            store.setViewport(Viewport(w: num(c["viewport"]?["w"]), h: num(c["viewport"]?["h"])))
            let elements = Serialize.sanitizeElements(c["elements"])
            store.loadDocument(DocumentData(elements: elements, camera: nil))
            store.setCamera(camera(c["camera"]))
            close(ExportIO.autoCrop(elements), c["auto"] == .null ? nil : rect(c["auto"]), "auto \(i)")
            let before = store.camera
            ExportIO.beginExport(store)
            XCTAssertEqual(store.mode, .export)
            close(store.crop, rect(c["crop"]), "crop \(i)")
            close(store.camera, camera(c["during"]), "camera \(i)")
            XCTAssertTrue(TestSupport.close(ExportIO.exportBaseScale(store), num(c["base"])))
            // Asked again while it runs: nothing changes.
            store.setCamera(Camera(x: 1, y: 2, z: 3))
            ExportIO.beginExport(store)
            ExportIO.endExport(store)
            XCTAssertEqual(store.mode, .board)
            XCTAssertEqual(store.camera, before)
            close(store.camera, camera(c["after"]), "after \(i)")
            XCTAssertTrue(TestSupport.close(ExportIO.exportBaseScale(store), num(c["base"])))
        }
    }

    func testTwoWindowsExportOnTheirOwn() {
        let a = Store(), b = Store()
        for s in [a, b] { s.setViewport(Viewport(w: 800, h: 600)) }
        a.setCamera(Camera(x: 0, y: 0, z: 2))
        b.setCamera(Camera(x: 5, y: 5, z: 8))
        ExportIO.beginExport(a)
        ExportIO.beginExport(b)
        XCTAssertEqual(ExportIO.exportBaseScale(a), 2)
        XCTAssertEqual(ExportIO.exportBaseScale(b), 8)
        ExportIO.endExport(b)
        ExportIO.endExport(a)
        XCTAssertEqual(a.camera, Camera(x: 0, y: 0, z: 2))
        XCTAssertEqual(b.camera, Camera(x: 5, y: 5, z: 8))
    }

    /// Everything of the file but the packed pixels (another deflate) is the same.
    func testImageToPdf() throws {
        for c in try golden("pdfs") {
            let rgba = bytes(c["rgba"]), width = Int(num(c["width"])), height = Int(num(c["height"]))
            let bg = c["background"]?.arrayValue?.map { Int(num($0)) } ?? []
            let mine = try rgba.withUnsafeBytes { raw in
                try ImagePdf.imageToPdf(
                    ImagePdf.Pixels(base: raw.baseAddress!, width: width, height: height, bytesPerRow: width * 4, order: .rgba), widthPt: num(c["widthPt"]),
                    heightPt: num(c["heightPt"]), title: c["title"]?.stringValue ?? "", background: (bg[0], bg[1], bg[2]))
            }
            let (a, b) = (try IOPdfParts(mine), try IOPdfParts(bytes(c["pdf"])))
            XCTAssertEqual(a.outside, b.outside)
            XCTAssertEqual(a.pixels, b.pixels)
            XCTAssertEqual(a.pixels.count, width * height * 3)
            let page = try XCTUnwrap(CGDataProvider(data: mine as CFData).flatMap { CGPDFDocument($0) }?.page(at: 1))
            XCTAssertEqual(page.getBoxRect(.mediaBox).width, CGFloat(a.box[2]), accuracy: 1e-3)
        }
        for c in try golden("strings") { XCTAssertEqual(ImagePdf.pdfString(c["s"]?.stringValue ?? ""), c["pdf"]?.stringValue) }
    }

    func testPlanStamps() throws {
        for (i, c) in try golden("boards").enumerated() {
            let elements = Serialize.sanitizeElements(c["elements"])
            let plan = AnnotatedPDF.planStamps(elements, "as1"), expected = c["plan"]?.arrayValue ?? []
            XCTAssertEqual(plan.count, expected.count, "board \(i)")
            for (s, e) in zip(plan, expected) {
                XCTAssertEqual(Double(s.page), num(e["page"]))
                XCTAssertEqual(s.copy, e["copy"]?.boolValue)
                XCTAssertEqual(s.element.id, e["element"]?.stringValue)
                let overlays = e["overlays"]?.arrayValue ?? []
                XCTAssertEqual(s.overlays.map { $0.elements.map(\.id) }, overlays.map { ids($0["ids"]) }, "board \(i)")
                XCTAssertEqual(s.overlays.map(\.highlighter), overlays.map { $0["highlighter"]?.boolValue })
                for (o, p) in zip(s.overlays, overlays) { close(o.part, p["part"], "board \(i)") }
            }
            let store = Store()
            store.loadDocument(DocumentData(elements: elements, camera: nil))
            store.assets.put(IOTest.asset("as1"))
            if i % 2 == 0 { store.assets.put(IOTest.asset("as2")) }
            for s in c["selected"]?.arrayValue ?? [] {
                store.setSelection(ids(s["ids"]))
                // Groups are selected as a whole here.
                guard Set(store.selectedElements().map(\.id)) == Set(ids(s["ids"])) else { continue }
                XCTAssertEqual(AnnotatedPDF.selectedPdfAsset(store), s["asset"]?.stringValue, "board \(i)")
            }
            for p in c["at"]?.arrayValue ?? [] {
                XCTAssertEqual(AnnotatedPDF.pdfPageAt(elements, Point(num(p["x"]), num(p["y"])), 4)?.id, p["id"]?.stringValue, "board \(i)")
            }
        }
        for c in try golden("parts") {
            let page = try XCTUnwrap(Serialize.sanitizeElements([c["page"] ?? .null]).first)
            close(AnnotatedPDF.partOnPage(page, rect(c["bounds"])), c["part"], "\(c)")
        }
    }

    func testLocalBoards() throws {
        for c in try golden("records") {
            let got = LocalBoards.recordAssetIds(c["record"])
            XCTAssertEqual(got?.sorted(), c["ids"] == .null ? nil : ids(c["ids"]), "\(c)")
        }
        for c in try golden("orphans") {
            let used = (c["records"]?.arrayValue ?? []).map { LocalBoards.recordAssetIds($0) }
            let stored = (c["stored"]?.arrayValue ?? []).map { LocalDatabase.Stored(id: $0["id"]?.stringValue ?? "", storedAt: num($0["storedAt"])) }
            XCTAssertEqual(LocalBoards.orphanedAssets(used, stored, now: 1000), ids(c["all"]))
            XCTAssertEqual(LocalBoards.orphanedAssets(used, stored, now: 1000, minAge: 400), ids(c["old"]))
        }
        for c in try golden("fresh") {
            var n = -1
            let taken = Set(ids(c["taken"]))
            let out = LocalBoards.withFreshAssetIds(c["record"] ?? .null, ids(c["ids"]).map { IOTest.asset($0) }, taken.contains) { n += 1; return "new\(n)" }
            XCTAssertEqual(out.assets.map(\.id), ids(c["out"]?["ids"]))
            XCTAssertEqual(out.record, c["out"]?["record"])
        }
        for c in try golden("free") { XCTAssertEqual(LocalBoards.freeName(ids(c["taken"])), c["name"]?.stringValue) }
    }
}

/// A file of ImagePdf taken apart, with what depends on the size of the packed pixels left out.
struct IOPdfParts {
    let outside: String
    let pixels: Data
    let box: [Double]

    init(_ file: Data) throws {
        let text = String(decoding: file.map { $0 < 0x80 ? $0 : 0x3F }, as: UTF8.self)
        let bytes = Data(file)
        let start = try XCTUnwrap(bytes.range(of: Data("/Filter /FlateDecode /Length ".utf8)))
        let stream = try XCTUnwrap(bytes.range(of: Data("stream\n".utf8), in: start.upperBound..<bytes.count))
        let digits = String(decoding: bytes[start.upperBound..<stream.lowerBound], as: UTF8.self).prefix { $0.isNumber }
        let length = try XCTUnwrap(Int(digits))
        pixels = try XCTUnwrap(Flate.inflated(Data(bytes[stream.upperBound..<(stream.upperBound + length)])))
        XCTAssertTrue(bytes[(stream.upperBound + length)...].starts(with: Data("\nendstream\nendobj\n".utf8)))
        // Every entry of the table leads to its object.
        let xref = try XCTUnwrap(bytes.range(of: Data("\nxref\n0 7\n".utf8)))
        for n in 1..<7 {
            let at = xref.upperBound + n * 20
            let offset = try XCTUnwrap(Int(String(decoding: bytes[at..<(at + 10)], as: UTF8.self)))
            XCTAssertTrue(bytes[offset...].starts(with: Data("\(n) 0 obj\n".utf8)))
        }
        XCTAssertTrue(bytes.suffix(40).range(of: Data("startxref\n\(xref.lowerBound + 1)\n%%EOF\n".utf8)) != nil)
        let before = String(decoding: bytes[..<start.upperBound].map { $0 < 0x80 ? $0 : 0x3F }, as: UTF8.self)
        let after = String(decoding: bytes[(stream.upperBound + length)..<xref.lowerBound], as: UTF8.self)
        let trailer = try XCTUnwrap(text.range(of: "trailer\n"))
        outside = before + after + String(text[trailer.lowerBound...].prefix { $0 != ">" })
        let media = try XCTUnwrap(text.range(of: "/MediaBox ["))
        box = text[media.upperBound...].prefix { $0 != "]" }.split(separator: " ").compactMap { Double($0) }
    }
}
