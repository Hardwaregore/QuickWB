import Foundation
import XCTest
@testable import QuickWB

/// The request the web client sends, what it makes of the API's answers, and the pure parts, against
/// Tools/golden/solvesession.gen.mjs.
@MainActor final class SolveSessionGoldenTests: XCTestCase {
    typealias T = SolveSessionSupport

    override func setUp() async throws {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        SolveSettingsStore.forgetAccount()
        _ = MathEngine.loadMathNow()
    }

    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    private func capture(_ v: JSONValue) -> SolveCapture {
        SolveCapture(
            imageBase64: v["imageBase64"]!.stringValue!, width: v["width"]!.doubleValue!, height: v["height"]!.doubleValue!,
            typedText: v["typedText"]?.arrayValue?.compactMap(\.stringValue) ?? [], question: v["question"]?.stringValue,
            worldRect: v["worldRect"].map { Rect(solveTest: $0) },
            editable: v["editable"]?.arrayValue?.map { e in
                SolveEditable(
                    ref: e["ref"]!.stringValue!, kind: e["kind"]!.stringValue!, left: e["left"]!.doubleValue!, top: e["top"]!.doubleValue!,
                    right: e["right"]!.doubleValue!, bottom: e["bottom"]!.doubleValue!, text: e["text"]!.stringValue!)
            })
    }

    private func handwritingCapture(_ v: JSONValue) -> HandwritingCapture {
        HandwritingCapture(imageBase64: v["imageBase64"]!.stringValue!, width: v["width"]!.doubleValue!, height: v["height"]!.doubleValue!)
    }

    private func run(_ kind: String, _ input: JSONValue, _ factory: @escaping SolveClientFactory) async throws {
        let settings = SolveSettingsStore.sanitizeSolveSettings(input["settings"])
        let board = input["boardId"]?.stringValue
        switch kind {
        case "solve":
            let offer = input["offer"].map { SolveOffer(annotate: $0["annotate"] == .bool(true), figures: $0["figures"] == .bool(true)) }
            _ = try await SolveClient.requestSolve(SolveRequest(capture: capture(input["capture"]!), settings: settings, offer: offer, boardId: board), factory)
        case "repair":
            let req = FigureRepairRequest(source: input["source"]!.stringValue!, error: input["error"]!.stringValue!, settings: settings, boardId: board)
            _ = try await SolveClient.requestFigureRepair(req, factory)
        default:
            _ = try await Handwriting.requestHandwriting(HandwritingRequest(capture: handwritingCapture(input["capture"]!), settings: settings, boardId: board), factory)
        }
    }

    func testRequestsAreTheWebClients() async throws {
        let fixture = try Fixtures.json("solvesession-wire")
        let strings = fixture["strings"]!.arrayValue!.map { $0.stringValue! }
        let wire = fixture["wire"]!.arrayValue!
        XCTAssertGreaterThan(wire.count, 20)
        // What only says that the caller is the SDK in a browser.
        let ofTheSdk = try NSRegularExpression(pattern: "^(user-agent|anthropic-dangerous-direct-browser-access|x-stainless-(arch|helper-method|lang|os|package-version|runtime|runtime-version))$")
        for (n, sent) in wire.enumerated() {
            let script = SolveScript([.init(T.reply("{}"))])
            // The answer does not fit every kind of request; only what was sent counts.
            try? await run(sent["kind"]!.stringValue!, sent["input"]!, T.factory(script))
            let r = try XCTUnwrap(script.requests.first, "\(n)")
            XCTAssertEqual(r.url?.absoluteString, sent["url"]!.stringValue, "\(n)")
            XCTAssertEqual(r.httpMethod, sent["method"]!.stringValue)
            var expected = sent["body"]!.stringValue!
            for (i, s) in strings.enumerated() { expected = expected.replacingOccurrences(of: "§\(i)§", with: s) }
            let body = String(decoding: r.httpBody ?? Data(), as: UTF8.self)
            if !SolveText.same(body, expected) {
                let common = body.commonPrefix(with: expected).count
                XCTFail("\(n): differs at \(common): \(body.dropFirst(max(0, common - 40)).prefix(120)) / \(expected.dropFirst(max(0, common - 40)).prefix(120))")
            }
            let headers = sent["headers"]!.objectValue!.filter { ofTheSdk.firstMatch(in: $0.key, range: NSRange(0..<$0.key.utf16.count)) == nil }
            let own = Dictionary(uniqueKeysWithValues: (r.allHTTPHeaderFields ?? [:]).map { ($0.key.lowercased(), $0.value) })
            XCTAssertEqual(own, headers.compactMapValues(\.stringValue), "\(n)")
        }
    }

    func testAnswersMeanWhatTheyMeanToTheWebClient() async throws {
        let replies = try Fixtures.json("solvesession-replies")["replies"]!.arrayValue!
        XCTAssertGreaterThan(replies.count, 90)
        for r in replies {
            let name = r["name"]!.stringValue!
            let script = SolveScript(r["script"]!.arrayValue!.map(SolveScript.Step.init))
            let settings = SolveSettingsStore.sanitizeSolveSettings(r["settings"])
            let factory = T.factory(script)
            var stages: [String] = [], thinking: [String] = []
            do {
                switch r["tool"]!.stringValue! {
                case "solve":
                    var req = SolveRequest(capture: T.capture, settings: settings)
                    req.capture.worldRect = nil
                    req.onStage = { stages.append($0.rawValue) }
                    req.onThinking = { thinking.append($0) }
                    let result = try await SolveClient.requestSolve(req, factory)
                    XCTAssertEqual(result, SolveSchema.sanitizeSolveResult(r["result"]), name)
                case "repair":
                    let fixed = try await SolveClient.requestFigureRepair(FigureRepairRequest(source: "x", error: "y", settings: settings), factory)
                    XCTAssertEqual(fixed, r["result"]?.stringValue, name)
                default:
                    let read = try await Handwriting.requestHandwriting(HandwritingRequest(capture: .init(imageBase64: "AAAA", width: 1, height: 1), settings: settings), factory)
                    XCTAssertEqual(read.latex, r["result"]?["latex"]?.stringValue, name)
                    XCTAssertEqual(read.confident, r["result"]?["confident"]?.boolValue, name)
                }
                XCTAssertNil(r["error"], name)
            } catch {
                let e = try XCTUnwrap(error as? SolveError, name)
                XCTAssertEqual(e.kind.rawValue, r["error"]?["kind"]?.stringValue, name)
                XCTAssertEqual(e.message, r["error"]?["message"]?.stringValue, name)
            }
            XCTAssertEqual(script.requests.count, r["attempts"]!.intValue, name)
            XCTAssertEqual(script.requests.map { $0.value(forHTTPHeaderField: "x-stainless-retry-count") }, r["counts"]!.arrayValue!.map(\.stringValue), name)
            XCTAssertEqual(stages, r["stages"]!.arrayValue!.compactMap(\.stringValue), name)
            XCTAssertEqual(thinking, r["thinking"]!.arrayValue!.compactMap(\.stringValue), name)
        }
    }

    // MARK: Pure

    private func pure(_ key: String) throws -> [JSONValue] { try XCTUnwrap(Fixtures.json("solvesession-pure")[key]?.arrayValue) }

    func testSettings() throws {
        for (n, pair) in try pure("settings").enumerated() {
            let clean = SolveSettingsStore.sanitizeSolveSettings(pair.at(0))
            XCTAssertEqual(clean.account.json, pair.at(1), "\(n)")
            // Cleaning is done once.
            XCTAssertEqual(SolveSettingsStore.sanitizeSolveSettings(clean.account.json), clean, "\(n)")
        }
        for pair in try pure("masks") { XCTAssertEqual(SolveSettingsStore.maskApiKey(pair.at(0).stringValue!), pair.at(1).stringValue) }
    }

    private func close(_ a: Rect, _ b: JSONValue, _ note: String) {
        let e = Rect(solveTest: b)
        for (x, y) in [(a.x, e.x), (a.y, e.y), (a.w, e.w), (a.h, e.h)] { XCTAssertTrue(TestSupport.close(x, y), "\(note): \(a) \(e)") }
    }

    func testCaptureGeometry() throws {
        for (n, c) in try pure("captures").enumerated() {
            let rect = SolveCapturing.normalizeRegion(Rect(solveTest: c["region"]!))
            guard let expected = c["rect"], !expected.isNull else { XCTAssertNil(rect, "\(n)"); continue }
            close(try XCTUnwrap(rect), expected, "\(n)")
            let g = SolveCapturing.captureGeometry(rect!, c["zoom"]?.doubleValue ?? .nan)
            XCTAssertEqual(g.width, c["g"]!["width"]!.doubleValue, "\(n)")
            XCTAssertEqual(g.height, c["g"]!["height"]!.doubleValue, "\(n)")
            XCTAssertTrue(TestSupport.close(g.scale, c["g"]!["scale"]!.doubleValue!), "\(n)")
            close(g.rect, c["g"]!["rect"]!, "\(n)")
            close(SolveCapturing.capturedRect(g), c["seen"]!, "\(n)")
        }
    }

    func testRegionText() throws {
        var found = 0
        for (n, c) in try pure("texts").enumerated() {
            let els = Serialize.sanitizeElements(c["els"])
            let region = Rect(solveTest: c["region"]!)
            XCTAssertEqual(SolveCapturing.elementsInRegion(els, region).map(\.id), c["inside"]!.arrayValue!.compactMap(\.stringValue), "\(n)")
            XCTAssertEqual(SolveCapturing.regionText(els, region), c["text"]!.arrayValue!.compactMap(\.stringValue), "\(n)")
            found += c["text"]!.arrayValue!.count
        }
        XCTAssertGreaterThan(found, 50)
    }

    func testLatex() throws {
        for pair in try pure("latex") { XCTAssertEqual(Handwriting.cleanLatex(pair.at(0).stringValue!), pair.at(1).stringValue, pair.at(0).jsonString()) }
        for pair in try pure("words") { XCTAssertEqual(Handwriting.latexToText(pair.at(0).stringValue!), pair.at(1).stringValue, pair.at(0).jsonString()) }
    }

    func testStrokes() throws {
        for (n, c) in try pure("strokes").enumerated() {
            let els = Serialize.sanitizeElements(c["els"])
            XCTAssertEqual(els.count, c["els"]!.arrayValue!.count)
            let g = Handwriting.strokeCaptureGeometry(try XCTUnwrap(Elements.contentBounds(els)))
            XCTAssertEqual([g.width, g.height], [c["g"]!["width"]!.doubleValue!, c["g"]!["height"]!.doubleValue!], "\(n)")
            XCTAssertTrue(TestSupport.close(g.scale, c["g"]!["scale"]!.doubleValue!), "\(n)")
            close(g.rect, c["g"]!["rect"]!, "\(n)")
            for (copy, expected) in zip(Handwriting.captureCopies(els, g.scale), c["copies"]!.arrayValue!) {
                XCTAssertEqual(copy.style.stroke, "ink")
                XCTAssertEqual(copy.style.opacity, 1)
                XCTAssertEqual(copy.style.dash, .solid)
                XCTAssertTrue(TestSupport.close(copy.style.strokeWidth, expected["style"]!["strokeWidth"]!.doubleValue!), "\(n)")
                let widths = expected["widths"]?.arrayValue?.compactMap(\.doubleValue)
                XCTAssertEqual(copy.widths?.count, widths?.count, "\(n)")
                for (a, b) in zip(copy.widths ?? [], widths ?? []) { XCTAssertTrue(TestSupport.close(a, b), "\(n)") }
            }
            let ink = Handwriting.dominantInk(els)
            XCTAssertEqual(ink.stroke, c["ink"]!["stroke"]!.stringValue, "\(n)")
            XCTAssertEqual(ink.opacity, c["ink"]!["opacity"]!.doubleValue, "\(n)")
            let made = Handwriting.buildLatexElement(c["text"]!.stringValue!, els, Elements.defaultPrefs(), c["zoom"]!.doubleValue!)
            close(made.box, c["made"]!, "\(n)")
            XCTAssertTrue(TestSupport.close(made.style.fontSize, c["made"]!["style"]!["fontSize"]!.doubleValue!), "\(n)")
            XCTAssertEqual(made.style.stroke, c["made"]!["style"]!["stroke"]!.stringValue)
            XCTAssertEqual(made.text, c["text"]!.stringValue)
        }
    }
}

private extension JSONValue {
    func at(_ i: Int) -> JSONValue { arrayValue![i] }
}
