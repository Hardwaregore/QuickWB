import Foundation
import XCTest
@testable import QuickWB

/// Shared by the tests of Core.
enum Build {
    static let style = Style(
        stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 20, fontFamily: .sans,
        textAlign: .left, arrowStart: .none, arrowEnd: .none, cornerRadius: nil)

    static func rect(_ id: String, _ x: Double = 0, _ y: Double = 0, _ w: Double = 10, _ h: Double = 10, _ text: String = "") -> WBElement {
        WBElement(ElementData(id: id, x: x, y: y, w: w, h: h, style: style, content: .shape(.rect, text: text)))
    }

    static func element(_ json: JSONValue) throws -> WBElement {
        try XCTUnwrap(Serialize.sanitizeElements([json]).first, "not an element: \(json.jsonString().prefix(200))")
    }
}

final class SerializeTests: XCTestCase {
    private func fixture() throws -> JSONValue { try Fixtures.json("serialize") }

    func testElementsMatchTheWeb() throws {
        let cases = try XCTUnwrap(fixture()["elements"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 90)
        var kept = 0
        for (n, c) in cases.enumerated() {
            let input = try JSONValue(parsing: XCTUnwrap(c["in"]?.stringValue))
            let out = Serialize.sanitizeElements(input)
            let want = try XCTUnwrap(c["out"]?.arrayValue)
            XCTAssertEqual(out.count, want.count, "case \(n)")
            XCTAssertEqual(Set(out.map(\.id)).count, out.count, "case \(n): repeated ids")
            for (i, (el, expected)) in zip(out, want).enumerated() {
                var json = try XCTUnwrap(el.json.objectValue)
                if expected["id"]?.isNull == true {
                    XCTAssertEqual(el.id.utf8.count, 24)
                    json["id"] = .null
                }
                XCTAssertEqual(.object(json), expected, "case \(n).\(i)")
                XCTAssertEqual(el.fieldNames.joined(separator: " "), c["keys"]?.arrayValue?[i].stringValue, "case \(n).\(i)")
                // Reading back what was written changes nothing.
                XCTAssertTrue(try Build.element(el.json).same(as: el), "case \(n).\(i)")
                kept += 1
            }
        }
        XCTAssertGreaterThan(kept, 200)
    }

    func testStylesColoursAndDocumentsMatchTheWeb() throws {
        let f = try fixture()
        for (n, c) in try XCTUnwrap(f["styles"]?.arrayValue).enumerated() {
            let fallback = Serialize.sanitizeStyle(c["fallback"], Build.style)
            XCTAssertEqual(fallback.json, c["fallback"])
            XCTAssertEqual(Serialize.sanitizeStyle(c["in"], fallback).json, c["out"], "style \(n)")
        }
        for c in try XCTUnwrap(f["colors"]?.arrayValue) {
            let pair = try XCTUnwrap(c.arrayValue)
            XCTAssertEqual(Serialize.isValidColor(pair[0]), pair[1].boolValue, pair[0].jsonString())
        }
        for (n, c) in try XCTUnwrap(f["docs"]?.arrayValue).enumerated() {
            XCTAssertEqual(Serialize.sanitizeDocument(c["in"]).json, c["out"], "document \(n)")
        }
    }

    private func check(_ assets: [Asset], _ want: JSONValue?, _ message: String) {
        XCTAssertEqual(.array(assets.map { Serialize.assetToRecord($0).json }), want, message)
    }

    func testFilesMatchTheWeb() throws {
        let f = try fixture()
        for (n, c) in try XCTUnwrap(f["files"]?.arrayValue).enumerated() {
            let data = Data(try XCTUnwrap(c["in"]?.stringValue).utf8)
            if let message = c["error"]?.stringValue {
                XCTAssertThrowsError(try Serialize.deserializeBoard(data), "file \(n)") {
                    XCTAssertEqual($0.localizedDescription, message, "file \(n)")
                }
                continue
            }
            let (doc, assets) = try Serialize.deserializeBoard(data)
            XCTAssertEqual(doc.json, c["doc"], "file \(n)")
            check(assets, c["assets"], "file \(n)")
        }
        for (n, c) in try XCTUnwrap(f["records"]?.arrayValue).enumerated() {
            check(Serialize.sanitizeAssetRecords(c["in"], ["a", "c"]), c["out"], "records \(n)")
        }
    }

    func testWrittenFilesHoldWhatTheWebWrites() throws {
        let cases = try XCTUnwrap(fixture()["written"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 10)
        for (n, c) in cases.enumerated() {
            let assets = try XCTUnwrap(c["assets"]?.arrayValue).map { a in
                Asset(id: a["id"]?.stringValue ?? "", data: try XCTUnwrap(Data(base64Encoded: a["data"]?.stringValue ?? "")),
                    mime: a["mime"]?.stringValue ?? "", name: a["name"]?.stringValue ?? "")
            }
            let doc = Serialize.sanitizeDocument(c["doc"])
            let file = try JSONValue(parsing: Serialize.serializeBoard(doc, assets))
            XCTAssertEqual(file, try JSONValue(parsing: XCTUnwrap(c["file"]?.stringValue)), "file \(n)")
        }
    }

    func testEveryTruncationOfAFileIsRefused() throws {
        let image = WBElement(ElementData(id: "i", x: 0, y: 0, w: 1, h: 1, style: Build.style, content: .image(assetId: "a", page: 2)))
        let file = Serialize.serializeBoard(
            DocumentData(elements: [image], camera: Camera(x: 1, y: 2, z: 3)), [Asset(id: "a", data: Data([1, 2, 3, 4]), mime: "image/png", name: "a\"\\b")])
        XCTAssertNoThrow(try Serialize.deserializeBoard(file))
        for n in 0..<file.count {
            XCTAssertThrowsError(try Serialize.deserializeBoard(file.prefix(n)), "\(n) bytes") { XCTAssertEqual($0 as? BoardFileError, .notABoard) }
        }
    }

    /// The files in a board are most of it, so looking through them has to be quick in a debug build too.
    func testABigFile() throws {
        var data = Data(count: 60 << 20)
        data.withUnsafeMutableBytes { bytes in for i in stride(from: 0, to: bytes.count, by: 1000) { bytes[i] = UInt8(truncatingIfNeeded: i / 1000) } }
        let image = WBElement(ElementData(id: "i", x: 0, y: 0, w: 1, h: 1, style: Build.style, content: .image(assetId: "a", page: 2)))
        let file = Serialize.serializeBoard(DocumentData(elements: [image]), [Asset(id: "a", data: data, mime: "image/png", name: "a")])
        let start = ContinuousClock.now
        XCTAssertTrue(try Serialize.deserializeBoard(file).assets.first?.data == data)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(4), "\(file.count) bytes")
    }

    func testBase64IsStrict() {
        for (text, bytes) in [("", []), ("AAEC", [0, 1, 2]), ("AAE=", [0, 1]), ("AA==", [0]), ("/+8=", [255, 239])] as [(String, [UInt8])] {
            XCTAssertEqual(Serialize.fromBase64(text), Data(bytes), text)
        }
        for text in ["A", "AA", "AAE", "A===", "====", "AA=A", "AA==AAEC", "AAEC=", "AAEC==", "AA E", "AAE\n", "AAEC\n\n\n\n", "_-8=", "AAE\u{e9}", "AAE\0"] {
            XCTAssertNil(Serialize.fromBase64(text), text.debugDescription)
        }
        // A character that no JSON string may hold makes the whole file a broken one.
        func file(_ data: String) -> Data { Data(#"{"app":"quickwb","version":1,"document":{"elements":[]},"assets":[{"id":"a","data":"\#(data)"}]}"#.utf8) }
        for data in ["AAEC", "no base64", #"AA\u0045C"#, #"\\"#] { XCTAssertNoThrow(try Serialize.deserializeBoard(file(data)), data) }
        for data in ["AAE\n", "\u{1f}", #"\"#, #"\x"#] { XCTAssertThrowsError(try Serialize.deserializeBoard(file(data)), data.debugDescription) }
    }

    func testNonFiniteNumbersBuiltInCode() {
        let base: JSONObject = ["id": "a", "type": "rect", "x": 1, "y": 2, "w": 3, "h": 4]
        for key in ["x", "y", "w", "h"] {
            for v in [Double.nan, .infinity, -.infinity] {
                var o = base
                o[key] = .number(v)
                XCTAssertTrue(Serialize.sanitizeElements([.object(o)]).isEmpty)
            }
        }
        var o = base
        o["rotation"] = .number(.nan)
        o["style"] = ["opacity": .number(.nan), "fontSize": .number(.infinity), "cornerRadius": .number(.nan)]
        let el = Serialize.sanitizeElements([.object(o)]).first
        XCTAssertEqual(el?.rotation, 0)
        XCTAssertEqual(el?.style.opacity, 1)
        XCTAssertEqual(el?.style.fontSize, 24)
        XCTAssertNil(el?.style.cornerRadius)
        o["type"] = "path"
        o["points"] = [0, 0, 1, 1]
        o["widths"] = [.number(1), .number(.nan)]
        XCTAssertEqual(Serialize.sanitizeElements([.object(o)]).first?.points, [0, 0, 1, 1])
        XCTAssertNil(Serialize.sanitizeElements([.object(o)]).first?.widths)
    }

    func testAbsurdSizes() {
        func one(_ more: JSONObject) -> WBElement? {
            let base: JSONObject = ["id": "a", "x": 1, "y": 2, "w": 3, "h": 4]
            return Serialize.sanitizeElements([.object(base.merging(more) { _, b in b })]).first
        }
        XCTAssertNil(one(["type": "path", "points": .array(Array(repeating: 0, count: 4_000_002))]))
        let long = String(repeating: "x", count: 1_000_001)
        XCTAssertNil(one(["type": "file", "assetId": "x", "name": .string(long), "mime": "a", "size": 1]))
        XCTAssertEqual(one(["type": "text", "text": .string(long)])?.text?.utf16.count, Serialize.maxTextChars)
        // Counted in UTF-16 units, and never half a surrogate pair at the cut.
        let accents = String(repeating: "é", count: 1_000_000)
        XCTAssertEqual(one(["type": "text", "text": .string(accents)])?.text, accents)
        let emoji = String(repeating: "x", count: Serialize.maxTextChars - 1) + "😀tail"
        XCTAssertEqual(one(["type": "text", "text": .string(emoji)])?.text, String(repeating: "x", count: Serialize.maxTextChars - 1))
    }

    func testBoardsRoundTrip() throws {
        func image(_ asset: String) -> WBElement {
            WBElement(ElementData(id: "i" + asset, x: 0, y: 0, w: 1, h: 1, style: Build.style, content: .image(assetId: asset, page: nil)))
        }
        for n in [0, 1, 2, 3, 4, 32766, 786_431, 786_432, 786_433, 2_000_003] {
            let bytes = Data((0..<n).map { UInt8(truncatingIfNeeded: $0 * 31 + 7) })
            // A slice, whose indices do not start at 0.
            let slice = (Data([9, 9]) + bytes).dropFirst(2)
            let assets = [
                Asset(id: "x", data: slice, mime: "image/png", name: "naïve \"x\".png"),
                Asset(id: "unused", data: bytes, mime: "image/png", name: "u"),
                Asset(id: "pdf", data: Data("%PDF".utf8), mime: "application/pdf", name: "a.pdf"),
            ]
            let doc = DocumentData(elements: [Build.rect("r", 1.5, 1e-9, 1e12), image("x"), image("pdf")], camera: Camera(x: 1, y: 2, z: 3))
            let read = try Serialize.deserializeBoard(Serialize.serializeBoard(doc, assets))
            XCTAssertEqual(read.doc.json, doc.json)
            XCTAssertEqual(read.assets.map(\.id), ["x", "pdf"])
            XCTAssertEqual(read.assets[0].data, bytes)
            XCTAssertEqual(read.assets[0].name, "naïve \"x\".png")
            XCTAssertEqual(read.assets.map(\.mime), ["image/png", "application/octet-stream"])
        }
        let empty = try Serialize.deserializeBoard(Serialize.serializeBoard(DocumentData(elements: []), []))
        XCTAssertTrue(empty.doc.elements.isEmpty && empty.assets.isEmpty && empty.doc.camera == nil)
    }

    func testBoardFilesOnDisk() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("My board.qwb")
        for name in ["a", "b"] {
            try Serialize.writeBoard(DocumentData(elements: [Build.rect(name)]), [], to: url)
            XCTAssertEqual(try Serialize.readBoard(url).doc.elements.map(\.id), [name])
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), ["My board.qwb"])
    }

    func testSingleFields() throws {
        let path = WBElement(ElementData(
            id: "p", x: 1, y: 2, w: 3, h: 4, style: Build.style, content: .path(points: [0, 0, 3, 4], highlighter: false, widths: [1, 2])))
        XCTAssertEqual(path.fieldValue("widths"), [1, 2])
        XCTAssertEqual(path.fieldValue("style.fill"), "transparent")
        XCTAssertNil(path.fieldValue("style.cornerRadius"))
        XCTAssertNil(path.fieldValue("group"))
        XCTAssertNil(path.fieldValue("text"))
        XCTAssertTrue(path.hasField("points") && path.hasField("style.dash") && !path.hasField("locked") && !path.hasField("style.cornerRadius"))

        let longer = path.with { $0.content = .path(points: [0, 0, 3, 4, 5, 5], highlighter: false, widths: nil) }
        XCTAssertFalse(path.sameField("points", as: longer))
        XCTAssertFalse(path.sameField("widths", as: longer))
        XCTAssertTrue(path.sameField("highlighter", as: longer))
        XCTAssertTrue(path.sameField("text", as: longer), "both lack it")
        // In whatever order the fields come, widths stay with the points they belong to.
        XCTAssertTrue(longer.taking(["widths", "points"], from: path).same(as: path))
        XCTAssertTrue(path.taking(["widths", "points"], from: longer).same(as: longer))
        XCTAssertNil(path.taking(["points"], from: longer).widths)
        XCTAssertTrue(path.taking(["highlighter", "x", "id"], from: longer) === path)
        XCTAssertTrue(path.taking(["text", "page", "nonsense"], from: Build.rect("r", 0, 0, 1, 1, "t")) === path)

        let rect = Build.rect("r", 9, 9, 9, 9, "e\u{301}").with { $0.group = "g"; $0.locked = true; $0.style.cornerRadius = 0.2 }
        let plain = Build.rect("r", 9, 9, 9, 9, "\u{e9}")
        XCTAssertFalse(rect.sameField("text", as: plain), "JavaScript tells these apart")
        XCTAssertTrue(rect.taking(["text", "group", "locked", "style.cornerRadius"], from: plain).same(as: plain))
        XCTAssertFalse(rect.same(as: plain))
        // "type" takes the whole content.
        XCTAssertEqual(rect.taking(["type"], from: path).points, [0, 0, 3, 4])
        XCTAssertEqual(rect.taking(["type"], from: path).id, "r")
    }

    /// sameField agrees with comparing the JSON, and taking every field turns one element into another.
    func testFieldsOverRandomElements() throws {
        var all: [WBElement] = []
        for c in try XCTUnwrap(fixture()["elements"]?.arrayValue) {
            all += Serialize.sanitizeElements(try JSONValue(parsing: XCTUnwrap(c["in"]?.stringValue)))
        }
        for (i, a) in all.enumerated() {
            for b in [all[(i + 1) % all.count], all[(i + 40) % all.count], try Build.element(a.json)] {
                var names = a.fieldNames
                for name in b.fieldNames where !names.contains(name) { names.append(name) }
                for name in names + a.style.fieldNames.map({ "style." + $0 }) + ["style.cornerRadius"] {
                    XCTAssertEqual(a.sameField(name, as: b), a.fieldValue(name) == b.fieldValue(name), "\(a.type) \(b.type) \(name)")
                    XCTAssertEqual(a.hasField(name), a.fieldValue(name) != nil, "\(a.type) \(name)")
                }
                XCTAssertTrue(a.taking(names, from: b).same(as: b.with { $0.id = a.id }), "\(a.type) to \(b.type)")
            }
        }
    }
}
