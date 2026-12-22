import AppKit
import CoreGraphics
import Foundation
import ImageIO
import SwiftUI
import XCTest
@testable import QuickWB

/// tests/handwriting.test.ts (the session), the pictures that are sent, the Solve card and the thinking panel, and their wiring.
@MainActor final class SolveSessionBoardTests: XCTestCase {
    typealias T = SolveSessionSupport
    private typealias HMsg = Handwriting.Msg

    override func setUp() async throws {
        ShellTestSupport.prepare()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
        _ = MathEngine.loadMathNow()
    }

    override func tearDown() async throws {
        TextMetrics.setMeasurer(nil)
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
    }

    // MARK: Handwriting

    private static func stroke(_ id: String, _ points: [(Double, Double)], width: Double = 3, highlighter: Bool = false) -> WBElement {
        var style = Elements.defaultPrefs()
        style.strokeWidth = width
        return Elements.createPath(points.map { Point($0.0, $0.1) }, style, highlighter).with { $0.id = id }
    }

    @MainActor private final class Hand {
        let board = SolveBoardHarness()
        var store: Store { board.store }
        var toasts: [String] { board.toasts }
        private(set) var session: HandwritingSession!
        var captured: [[WBElement]] = []
        var requests: [(req: HandwritingRequest, done: SolveDeferred<HandwritingResult>)] = []

        init(settings: SolveSettings = T.own, signedIn: Bool = true, disabled: [AiTool] = []) {
            store.addElements([
                SolveSessionBoardTests.stroke("a", [(100, 100), (140, 130)]), SolveSessionBoardTests.stroke("b", [(150, 100), (190, 140)]),
                SolveSessionBoardTests.stroke("marker", [(0, 0), (50, 0)], highlighter: true), SolveBoardHarness.box("box", 300, 300),
            ])
            store.commit()
            store.setSelection(["a", "b", "marker"])
            var deps = HandwritingDeps()
            deps.loadSettings = { settings }
            deps.signedIn = { signedIn }
            deps.capture = { [unowned self] _, strokes in
                captured.append(strokes)
                return HandwritingCapture(imageBase64: "AAAA", width: 10, height: 10)
            }
            deps.request = { [unowned self] req in
                let d = SolveDeferred<HandwritingResult>()
                requests.append((req, d))
                return try await d.value()
            }
            deps.prepareMath = { _ in }
            deps.timers = board.clock.timers
            session = HandwritingSession(board.app, disabledTools: { disabled }, boardId: { "board-1" }, deps: deps)
        }

        func toRequest() async -> (started: Task<Void, Never>, done: SolveDeferred<HandwritingResult>) {
            let started = session.start()
            await SolveBoardHarness.flush()
            return (started, requests[requests.count - 1].done)
        }

        func read(_ latex: String, _ confident: Bool = true) async {
            let (started, done) = await toRequest()
            done.resolve(HandwritingResult(latex: latex, confident: confident))
            await started.value
        }
    }

    func testStrokesBecomeOneText() async {
        let h = Hand()
        let before = h.store.elements
        let (started, done) = await h.toRequest()
        XCTAssertEqual(h.captured.map { $0.map(\.id) }, [["a", "b"]])
        XCTAssertEqual(h.requests[0].req.settings, T.own)
        XCTAssertEqual(h.requests[0].req.boardId, "board-1")
        XCTAssertTrue(h.session.busy)
        XCTAssertEqual(h.session.status, HMsg.reading)
        done.resolve(HandwritingResult(latex: "x^2", confident: true))
        await started.value
        let texts = h.store.elements.filter { $0.type == .text }
        XCTAssertEqual(texts.map(\.text), ["$$x^2$$"])
        XCTAssertEqual(h.board.ids, ["q", texts[0].id, "marker", "box"], "the topmost stroke's place")
        XCTAssertEqual(h.store.selection, ["marker", texts[0].id])
        XCTAssertEqual(h.toasts, [HMsg.done])
        XCTAssertNil(h.session.status)
        XCTAssertFalse(h.session.busy)
        h.store.undo()
        XCTAssertTrue(h.store.elements === before)

        let unsure = Hand()
        await unsure.read("x", false)
        XCTAssertEqual(unsure.toasts, [HMsg.unsure])
        XCTAssertNil(unsure.store.getElement("a"))
        let words = Hand()
        await words.read(#"\text{Hello there}"#)
        XCTAssertEqual(words.store.elements.first { $0.type == .text }?.text, "Hello there")
    }

    func testHandwritingCannotRun() async {
        for (h, reason) in [(Hand(settings: SolveSettings()), HMsg.noKey), (Hand(signedIn: false), HMsg.signIn), (Hand(disabled: [.handwriting]), HMsg.off)] {
            XCTAssertEqual(h.session.unavailableReason(), reason)
            await h.session.start().value
            XCTAssertEqual(h.toasts, ["! " + reason])
            XCTAssertEqual(h.captured.count, 0)
        }
        let h = Hand()
        XCTAssertNil(h.session.unavailableReason())
        h.store.setSelection(["marker"])
        await h.session.start().value
        XCTAssertEqual(h.toasts, [HMsg.noStrokes])
        XCTAssertEqual(h.captured.count, 0)
    }

    func testHandwritingFailuresChangeNothing() async {
        for (error, message) in [
            (SolveError(.refusal, "The model declined to read this handwriting."), "The model declined to read this handwriting."), (URLError(.badURL), HMsg.failed),
        ] as [(any Error, String)] {
            let h = Hand()
            let before = h.store.elements
            let (started, done) = await h.toRequest()
            done.reject(error)
            await started.value
            XCTAssertTrue(h.store.elements === before)
            XCTAssertEqual(h.toasts, ["! " + message])
            XCTAssertFalse(h.session.busy)
        }
        let h = Hand()
        let before = h.store.elements
        await h.read("")
        XCTAssertTrue(h.store.elements === before)
        XCTAssertEqual(h.toasts, ["! " + HMsg.unreadable])
    }

    func testHandwritingLeavesAChangedBoardAlone() async {
        let edited = Hand()
        var run = await edited.toRequest()
        edited.store.updateElements([edited.store.getElement("a")!.with { $0.x += 10 }])
        edited.store.commit()
        run.done.resolve(HandwritingResult(latex: "x", confident: true))
        await run.started.value
        XCTAssertEqual(edited.toasts, ["! " + HMsg.strokesChanged])
        XCTAssertFalse(edited.store.elements.contains { $0.type == .text })

        let reselected = Hand()
        run = await reselected.toRequest()
        reselected.store.setSelection(["box"])
        run.done.resolve(HandwritingResult(latex: "x", confident: true))
        await run.started.value
        XCTAssertEqual(reselected.toasts, ["! " + HMsg.selectionChanged])

        let replaced = Hand()
        run = await replaced.toRequest()
        replaced.store.loadDocument(DocumentData(elements: [], camera: nil))
        await run.started.value
        XCTAssertEqual(replaced.toasts, [HMsg.boardChanged])
        XCTAssertEqual(replaced.requests[0].req.signal?.aborted, true)
        XCTAssertNil(replaced.session.status)
    }

    func testHandwritingWaitsAndCancels() async {
        let h = Hand()
        h.board.tools.busy = true
        let (started, done) = await h.toRequest()
        done.resolve(HandwritingResult(latex: "x", confident: true))
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.session.status, HMsg.waiting)
        XCTAssertNotNil(h.store.getElement("a"))
        h.board.tools.busy = false
        await h.board.clock.advance(150)
        await started.value
        XCTAssertNil(h.store.getElement("a"))

        let c = Hand()
        let run = await c.toRequest()
        await c.session.start().value
        XCTAssertEqual(c.toasts, [HMsg.busy])
        c.session.cancel()
        XCTAssertEqual(c.requests[0].req.signal?.aborted, true)
        await run.started.value
        run.done.resolve(HandwritingResult(latex: "x", confident: true))
        await SolveBoardHarness.flush()
        XCTAssertEqual(c.toasts, [HMsg.busy, HMsg.cancelled])
        XCTAssertNotNil(c.store.getElement("a"))
        XCTAssertNil(c.session.status)
    }

    // MARK: Pictures

    private struct Picture {
        let width: Int, height: Int
        private let bytes: [UInt8]

        init(_ base64: String) throws {
            let data = try XCTUnwrap(Data(base64Encoded: base64))
            let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
            XCTAssertEqual(CGImageSourceGetType(source) as String?, "public.png")
            let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            (width, height) = (image.width, image.height)
            var bytes = [UInt8](repeating: 0, count: width * height * 4)
            bytes.withUnsafeMutableBytes { p in
                let ctx = CGContext(
                    data: p.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            }
            self.bytes = bytes
        }

        /// Row 0 is the top.
        func pixel(_ x: Double, _ y: Double) -> [Int] {
            let i = (min(height - 1, max(0, Int(y))) * width + min(width - 1, max(0, Int(x)))) * 4
            return bytes[i..<i + 4].map(Int.init)
        }
        func isDark(_ x: Double, _ y: Double) -> Bool { pixel(x, y)[0...2].allSatisfy { $0 < 110 } }
        func isWhite(_ x: Double, _ y: Double) -> Bool { pixel(x, y) == [255, 255, 255, 255] }
    }

    func testCapturedRegion() async throws {
        let board = SolveBoardHarness()
        // Dark theme, zoomed and moved: the picture is of the region in the light theme all the same.
        board.store.setTheme(.dark)
        board.store.setCamera(Camera(x: 900, y: 900, z: 2))
        var filled = Elements.defaultPrefs()
        filled.fill = "ink"
        let mark = Elements.createShape(.rect, Rect(x: 10, y: 10, w: 40, h: 20), filled)
        board.store.setElements([mark, Elements.createText(Point(150, 80), "2 + 2", Elements.defaultPrefs())])
        let c = try await SolveCapturing.captureRegion(board.app, Rect(x: 0, y: 0, w: 300, h: 200))
        let picture = try Picture(c.imageBase64)
        XCTAssertEqual(picture.width, Int(c.width))
        XCTAssertEqual(picture.height, Int(c.height))
        XCTAssertEqual(c.typedText, ["2 + 2"])
        let world = try XCTUnwrap(c.worldRect)
        let scale = c.width / world.w
        func at(_ x: Double, _ y: Double) -> (Double, Double) { ((x - world.x) * scale, (y - world.y) * scale) }
        let inside = at(30, 20), mirrored = at(30, 180), corner = at(1, 1)
        XCTAssertTrue(picture.isDark(inside.0, inside.1), "\(picture.pixel(inside.0, inside.1))")
        XCTAssertTrue(picture.isWhite(mirrored.0, mirrored.1))
        XCTAssertTrue(picture.isWhite(corner.0, corner.1))
        do {
            _ = try await SolveCapturing.captureRegion(board.app, Rect(x: 0, y: 0, w: .nan, h: 1))
            XCTFail("it went through")
        } catch {
            XCTAssertEqual((error as? SolveError)?.kind, .invalid)
            XCTAssertEqual((error as? SolveError)?.message, "Could not read that part of the board. (unusable region)")
        }
    }

    func testCapturedPicturesAreDecodedFirst() async throws {
        let board = SolveBoardHarness()
        let red = try SolveCapturing.png(60, 40) { ctx in
            ctx.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: 60, height: 20))
        }
        let pdf = NSMutableData()
        var page = CGRect(x: 0, y: 0, width: 60, height: 40)
        let ctx = try XCTUnwrap(CGContext(consumer: XCTUnwrap(CGDataConsumer(data: pdf)), mediaBox: &page, nil))
        ctx.beginPDFPage(nil)
        ctx.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 20, width: 60, height: 20))
        ctx.endPDFPage()
        ctx.closePDF()
        let assets = [AssetStore.assetFromBlob(red, "a.png", "image/png"), AssetStore.assetFromBlob(pdf as Data, "a.pdf", "application/pdf")]
        for asset in assets { board.store.assets.put(asset) }
        board.store.setElements([
            Elements.createImage(assets[0].id, Rect(x: 0, y: 0, w: 60, h: 40), Elements.defaultPrefs()),
            Elements.createImage(assets[1].id, Rect(x: 100, y: 0, w: 60, h: 40), Elements.defaultPrefs(), page: 1),
        ])
        let c = try await SolveCapturing.captureRegion(board.app, Rect(x: 0, y: 0, w: 160, h: 40))
        let picture = try Picture(c.imageBase64), world = try XCTUnwrap(c.worldRect)
        func at(_ x: Double, _ y: Double) -> [Int] { picture.pixel((x - world.x) * c.width / world.w, (y - world.y) * c.width / world.w) }
        // The coloured half is the upper one of both.
        XCTAssertTrue(at(30, 10)[0] > 200 && at(30, 10)[1] < 80, "\(at(30, 10))")
        XCTAssertTrue(at(130, 10)[2] > 200 && at(130, 10)[1] < 80, "\(at(130, 10))")
        XCTAssertGreaterThan(at(30, 32)[1], 240)
        XCTAssertGreaterThan(at(130, 32)[1], 240)
    }

    func testCapturedStrokes() async throws {
        let board = SolveBoardHarness()
        // A faint coloured stroke is dark in the picture, and nothing else of the board is in it.
        let faint = Self.stroke("s", [(0, 0), (100, 0)], width: 1).with { $0.style.stroke = "#ffec99"; $0.style.opacity = 0.2 }
        let second = Self.stroke("t", [(0, 40), (50, 40)], width: 1)
        board.store.addElements([SolveBoardHarness.box("under", 40, 10, 20, 20, "x"), faint, second])
        let c = try await Handwriting.captureStrokes(board.app, [faint, second])
        let picture = try Picture(c.imageBase64)
        XCTAssertEqual([picture.width, picture.height], [Int(c.width), Int(c.height)])
        let g = Handwriting.strokeCaptureGeometry(try XCTUnwrap(Elements.contentBounds([faint, second])))
        func at(_ x: Double, _ y: Double) -> (Double, Double) { ((x - g.rect.x) * g.scale, (y - g.rect.y) * g.scale) }
        let top = at(80, 0), low = at(25, 40), empty = at(80, 40), under = at(50, 20)
        XCTAssertTrue(picture.isDark(top.0, top.1))
        XCTAssertTrue(picture.isDark(low.0, low.1))
        XCTAssertTrue(picture.isWhite(empty.0, empty.1))
        XCTAssertTrue(picture.isWhite(under.0, under.1))
    }

    // MARK: The card

    @MainActor private final class Card {
        let board = SolveBoardHarness()
        let bar: SolveBarModel
        var regions: [Rect] = []
        var asked: [String] = []
        var store: Store { board.store }

        init() {
            bar = SolveBarModel(board.app, timers: board.clock.timers)
            board.app.actions.startSolve = { [unowned self] in regions.append($0) }
            board.app.actions.solveSignedIn = { true }
            bar.question.registerAsker { [unowned self] in asked.append($0) }
        }
    }

    func testWhatTheCardShows() {
        let c = Card(), bar = c.bar
        XCTAssertFalse(bar.isShown)
        c.store.setTool(.solve)
        XCTAssertTrue(bar.isShown)
        XCTAssertFalse(bar.isPill)
        XCTAssertNil(bar.blocked)
        XCTAssertEqual(bar.keyProblem, SolveSession.Msg.noKey)
        SolveSettingsStore.saveSolveSettings(T.own)
        XCTAssertNil(bar.keyProblem)
        c.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working, message: nil))
        XCTAssertTrue(bar.isPill)
        XCTAssertEqual(bar.message, "Solving…")
        c.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working, message: "Thinking…"))
        XCTAssertEqual(bar.message, "Thinking…")
        c.store.setMode(.export)
        XCTAssertFalse(bar.isShown)
        c.store.setMode(.board)
        c.store.setSolve(nil)
        c.store.setTool(.select)
        XCTAssertFalse(bar.isShown)
        c.board.app.actions.solveSignedIn = { false }
        XCTAssertEqual(bar.blocked, SolveSettingsStore.solveSignInNote)
    }

    /// The card fades out and still says where it is: what is brought into view now does not keep clear of it.
    func testACardThatFadesCoversNothing() {
        let c = Card(), chrome = c.board.app.chrome, working = SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working)
        c.store.setSolve(working)
        chrome.report(SolveChrome.cardId, .bar, Rect(x: 400, y: 52, w: 200, h: 36))
        XCTAssertEqual(chrome.freeArea(1000, 800).y, 96)
        c.store.setSolve(nil)
        XCTAssertEqual(chrome.freeArea(1000, 800).y, 0)
        c.store.setSolve(working)
        XCTAssertEqual(chrome.freeArea(1000, 800).y, 96)
        c.bar.dispose()
    }

    func testAskingFromTheCard() {
        let c = Card(), bar = c.bar
        c.store.setTool(.solve)
        bar.send()
        XCTAssertEqual(c.board.toasts, ["Type a question, or drag over the board to add a selection."])
        bar.question.setQuestionDraft("  What is 2 + 2? ")
        bar.send()
        XCTAssertEqual(c.asked, ["What is 2 + 2?"])
        XCTAssertEqual(c.regions, [])

        // With an area: the question goes with it, and the tool is done.
        let area = Rect(x: 1, y: 2, w: 30, h: 40)
        let focus = bar.focusRequests
        bar.question.setPendingSelection(area)
        XCTAssertEqual(c.store.solve, SolveState(rect: area, phase: .ready))
        XCTAssertEqual(bar.focusRequests, focus + 1)
        XCTAssertTrue(bar.hasSelection)
        bar.send()
        XCTAssertEqual(c.regions, [area])
        XCTAssertEqual(bar.question.takeArmedQuestion(), "What is 2 + 2?")
        XCTAssertNil(c.store.solve)
        XCTAssertEqual(c.store.tool, .select)
        XCTAssertFalse(bar.hasSelection)

        // A locked tool stays.
        c.store.setToolLocked(true)
        c.store.setTool(.solve)
        bar.question.setPendingSelection(area)
        bar.send()
        XCTAssertEqual(c.store.tool, .solve)
        XCTAssertEqual(c.regions.count, 2)
    }

    func testEscapeAndTheSelectionButton() {
        let c = Card(), bar = c.bar
        c.store.setTool(.solve)
        bar.pressSelection()
        XCTAssertEqual(c.board.toasts, ["Drag over the board to add a selection."])
        let area = Rect(x: 1, y: 2, w: 30, h: 40)
        bar.question.setQuestionDraft("Why?")
        bar.question.setPendingSelection(area)
        bar.escape()
        XCTAssertEqual(bar.question.questionDraft, "")
        XCTAssertTrue(bar.hasSelection)
        bar.escape()
        XCTAssertFalse(bar.hasSelection)
        XCTAssertNil(c.store.solve)
        bar.escape()
        XCTAssertEqual(c.store.tool, .solve)
        bar.question.setPendingSelection(area)
        bar.pressSelection()
        XCTAssertFalse(bar.hasSelection)
        // Leaving the tool drops it too.
        bar.question.setPendingSelection(area)
        c.store.setTool(.pen)
        XCTAssertFalse(bar.hasSelection)
        XCTAssertNil(c.store.solve)
    }

    func testTheSummaryGoesByItself() async {
        let c = Card(), bar = c.bar, log = bar.thinking
        let rect = Rect(x: 0, y: 0, w: 10, h: 10)
        func finish() {
            log.begin()
            log.append("Hm.")
            log.finish(rect)
        }
        finish()
        XCTAssertTrue(bar.isShown && bar.isPill && bar.hasThinking)
        await c.board.clock.advance(9_999)
        XCTAssertTrue(bar.hasThinking)
        await c.board.clock.advance(1)
        XCTAssertFalse(bar.hasThinking)
        XCTAssertFalse(bar.isShown)

        // Not while the panel is open, or the card is in use; soon after the panel was closed.
        finish()
        bar.panel.toggle()
        await c.board.clock.advance(60_000)
        XCTAssertTrue(bar.hasThinking)
        bar.panel.close()
        bar.hovered = true
        await c.board.clock.advance(60_000)
        XCTAssertTrue(bar.hasThinking)
        bar.hovered = false
        await c.board.clock.advance(1_999)
        XCTAssertTrue(bar.hasThinking)
        await c.board.clock.advance(1)
        XCTAssertFalse(bar.hasThinking)

        finish()
        bar.dismissThinking()
        XCTAssertFalse(bar.hasThinking)
        XCTAssertEqual(c.board.clock.count, 0)
        finish()
        bar.dispose()
        XCTAssertEqual(c.board.clock.count, 0)
    }

    // MARK: The thinking panel

    func testThePanelOpensAndClosesWithASolve() {
        let c = Card(), panel = c.bar.panel, log = c.bar.thinking
        let rect = Rect(x: 0, y: 0, w: 10, h: 10)
        log.begin()
        XCTAssertFalse(panel.isOpen, "not before there is something to read")
        log.append("**Reading** the board.")
        XCTAssertTrue(panel.isOpen)
        XCTAssertEqual(panel.text, "Reading the board.")
        XCTAssertFalse(panel.canAdd)
        log.finish(rect)
        XCTAssertFalse(panel.isOpen)
        panel.toggle()
        XCTAssertTrue(panel.isOpen)
        XCTAssertTrue(panel.canAdd)
        // The next solve: as if untouched, but what the user does now holds.
        log.begin()
        log.append("a")
        XCTAssertTrue(panel.isOpen)
        panel.hold()
        log.finish(rect)
        XCTAssertTrue(panel.isOpen)
        log.begin()
        log.append("a")
        panel.close()
        log.append("b")
        XCTAssertFalse(panel.isOpen)
        log.clear()

        c.store.setViewport(Viewport(w: 600, h: 800))
        log.begin()
        log.append("a")
        XCTAssertFalse(panel.isOpen, "a narrow window")
        panel.toggle()
        c.store.loadDocument(DocumentData(elements: [], camera: nil))
        XCTAssertFalse(panel.isOpen, "another board")
        XCTAssertEqual(log.status, .none)
    }

    func testTheSummaryOnTheBoard() {
        let c = Card(), log = c.bar.thinking
        log.begin()
        log.append("**Two** things.")
        log.finish(Rect(x: 0, y: 0, w: 100, h: 100))
        c.bar.panel.toggle()
        let before = c.store.elements.count
        c.board.tools.busy = true
        c.bar.panel.addToBoard()
        XCTAssertEqual(c.store.elements.count, before, "not in the middle of a gesture")
        XCTAssertTrue(c.bar.panel.isOpen)
        c.board.tools.busy = false
        c.bar.panel.addToBoard()
        XCTAssertEqual(c.store.elements.count, before + 2, "a heading and the text")
        XCTAssertTrue(c.store.elements.last?.text?.contains("Two things.") ?? false)
        XCTAssertFalse(c.bar.panel.isOpen)
        XCTAssertFalse(c.store.hasUncommitted)
    }

    // MARK: Wiring

    func testBoardSolve() async {
        let board = SolveBoardHarness()
        var requests: [SolveRequest] = []
        var deps = SolveDeps()
        deps.request = { requests.append($0); return T.result }
        let solve = BoardSolve(board.app, boardId: { "b1" }, aiOff: [.annotate], latex: { _ in Data() }, solveDeps: deps)
        let actions = board.app.actions!
        // Signed out: no key goes anywhere.
        XCTAssertEqual(actions.solveBlock()?.kind, .signin)
        XCTAssertEqual(actions.handwritingUnavailable(), HMsg.signIn)
        let attached = SolveSettingsStore.useAccountSettings(T.own.account) { _ in }
        XCTAssertNil(actions.solveBlock())
        XCTAssertNil(actions.handwritingUnavailable())

        // A whole run with the real capture and layout.
        solve.bar.question.setQuestionDraft("What is x?")
        board.store.setTool(.solve)
        solve.bar.question.setPendingSelection(Rect(x: 0, y: 0, w: 200, h: 100))
        solve.bar.send()
        await T.wait("answer") { !solve.session.busy && board.store.elements.count > 1 }
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].offer, SolveOffer(annotate: false, figures: true))
        XCTAssertEqual(requests[0].boardId, "b1")
        XCTAssertEqual(requests[0].capture.question, "What is x?")
        XCTAssertFalse(requests[0].capture.imageBase64.isEmpty)
        XCTAssertEqual(board.toasts, ["Solved."])
        XCTAssertEqual(solve.bar.question.questionDraft, "")

        // The board's switches change while it is open.
        solve.update(aiOff: [.solve, .handwriting])
        XCTAssertEqual(actions.solveBlock()?.kind, .off)
        XCTAssertEqual(solve.bar.blocked, SolveAvailability.solveOffNote)
        XCTAssertEqual(actions.handwritingUnavailable(), HMsg.off)
        attached.detach()
        XCTAssertEqual(actions.solveBlock()?.kind, .signin)
        solve.dispose()
        XCTAssertNil(actions.startSolve)
        XCTAssertNil(actions.startHandwriting)
    }

    func testNothingKeepsTheBoardAlive() async {
        weak var board: BoardApp?
        weak var solve: BoardSolve?
        weak var session: SolveSession?
        do {
            let h = SolveBoardHarness()
            let s = BoardSolve(h.app)
            (board, solve, session) = (h.app, s, s.session)
            s.bar.thinking.begin()
            s.bar.thinking.append("x")
            s.bar.thinking.finish(Rect(x: 0, y: 0, w: 1, h: 1))
            s.dispose()
            h.window.board = nil
            h.app.dispose()
        }
        await SolveBoardHarness.flush()
        XCTAssertNil(solve)
        XCTAssertNil(session)
        XCTAssertNil(board)
    }

    // MARK: On the board

    private func show(_ view: some View, _ size: NSSize) -> (NSWindow, NSView) {
        let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame.size = size
        host.layoutSubtreeIfNeeded()
        return (window, host)
    }

    func testTypingInTheField() async throws {
        let c = Card(), question = c.bar.question
        c.store.setTool(.solve)
        let (window, host) = show(SolveBarView(model: c.bar), NSSize(width: 500, height: 300))
        c.board.window.nsWindow = window
        let field = try XCTUnwrap(host.solveTestFind { $0 is NSTextView } as? NSTextView)
        // A new selection asks for its question.
        question.setPendingSelection(Rect(x: 0, y: 0, w: 5, h: 5))
        await T.wait("focus") { window.firstResponder === field }
        await T.wait("told") { c.bar.focused }
        field.insertText("What is it?", replacementRange: field.selectedRange())
        XCTAssertEqual(question.questionDraft, "What is it?")
        let height = field.enclosingScrollView!.frame.height
        field.doCommand(by: #selector(NSResponder.insertLineBreak(_:)))
        XCTAssertEqual(question.questionDraft, "What is it?\n")
        await T.wait("two lines") { host.layoutSubtreeIfNeeded(); return field.enclosingScrollView!.frame.height > height }
        // While an input method composes, nothing is taken over.
        field.setMarkedText("k", selectedRange: NSRange(location: 1, length: 0), replacementRange: field.selectedRange())
        XCTAssertEqual(question.questionDraft, "What is it?\n")
        field.insertText("か", replacementRange: field.markedRange())
        XCTAssertEqual(question.questionDraft, "What is it?\nか")
        field.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        XCTAssertEqual(c.regions, [Rect(x: 0, y: 0, w: 5, h: 5)])
        XCTAssertEqual(question.takeArmedQuestion(), "What is it?\nか")
        XCTAssertFalse(window.firstResponder === field)

        c.store.setTool(.solve)
        question.setPendingSelection(Rect(x: 0, y: 0, w: 5, h: 5))
        await T.wait("the field again") { (window.firstResponder as? NSTextView)?.accessibilityIdentifier() == "solve-question" }
        let again = try XCTUnwrap(window.firstResponder as? NSTextView)
        XCTAssertEqual(again.string, "What is it?\nか")
        for _ in 0..<2 { again.doCommand(by: #selector(NSResponder.cancelOperation(_:))) }
        XCTAssertEqual(question.questionDraft, "")
        XCTAssertFalse(c.bar.hasSelection)
        await T.wait("emptied") { again.string.isEmpty }
        again.doCommand(by: #selector(NSResponder.cancelOperation(_:)))
        XCTAssertFalse(window.firstResponder === again)

        // The field comes back after a solve of a locked tool, or with the tool: only a new selection gives it the keyboard.
        func shownField() -> NSTextView? { host.solveTestFind { $0 is NSTextView } as? NSTextView }
        for leave in [{ c.store.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 5, h: 5), phase: .working)) }, { c.store.setTool(.select) }] {
            leave()
            await T.wait("no field") { host.layoutSubtreeIfNeeded(); return shownField() == nil }
            c.store.setSolve(nil)
            c.store.setTool(.solve)
            await T.wait("the field") { host.layoutSubtreeIfNeeded(); return shownField() != nil }
            try await Task.sleep(for: .milliseconds(40))
            XCTAssertFalse(window.firstResponder is NSTextView)
        }
        c.bar.dispose()
    }

    func testTheSummaryIsFollowedWhileItGrows() async throws {
        let c = Card(), log = c.bar.thinking
        log.begin()
        log.append("Start. ")
        let (_, host) = show(ThinkingPanelView(panel: c.bar.panel).frame(width: 340, height: 300, alignment: .top), NSSize(width: 340, height: 300))
        let scroll = try XCTUnwrap(host.solveTestFind { $0 is NSTextView }?.enclosingScrollView)
        let text = try XCTUnwrap(scroll.documentView as? NSTextView)
        func atEnd() -> Bool { text.frame.maxY - scroll.contentView.bounds.maxY < 2 }
        for i in 0..<40 { log.append("Line \(i) of the thinking, long enough to be broken into two of them.\n") }
        await T.wait("the end") { host.layoutSubtreeIfNeeded(); return text.frame.height > 1000 && atEnd() }
        // Read from further up: it stays there.
        XCTAssertEqual(text.frame.minY, 0)
        text.scroll(NSPoint(x: 0, y: 100))
        log.append("One more.\n")
        await T.wait("the text") { host.layoutSubtreeIfNeeded(); return text.string.hasSuffix("One more.\n") }
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(scroll.contentView.bounds.minY, 100, accuracy: 1)
        c.bar.dispose()
    }

    /// Only the cards take clicks, and they stay clear of the panels.
    func testClicksBesideTheCards() async throws {
        let c = SolveBoardHarness()
        let attached = SolveSettingsStore.useAccountSettings(T.own.account) { _ in }
        defer { attached.detach() }
        let solve = BoardSolve(c.app)
        c.store.setTool(.solve)
        let size = NSSize(width: 1000, height: 700)
        let host = NSHostingView(rootView: ZStack {
            SolveTestCanvas()
            SolveChrome(solve: solve, leading: 300)
        }.coordinateSpace(.named(ChromeLayout.space)).frame(width: size.width, height: size.height))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.frame.size = size
        host.layoutSubtreeIfNeeded()
        await T.wait("the card") { c.app.actions.freeArea.y > 0 }
        host.layoutSubtreeIfNeeded()
        // AppKit's y goes up.
        func hit(_ x: Double, _ y: Double) -> NSView? { host.hitTest(NSPoint(x: x, y: size.height - y)) }
        let field = try XCTUnwrap(host.solveTestFind { $0 is NSTextView })
        let box = field.convert(field.bounds, to: host)
        XCTAssertGreaterThan(box.minX, 308)
        let y = host.isFlipped ? box.midY : size.height - box.midY
        XCTAssertFalse(hit(box.midX, y) is SolveTestCanvas.Canvas)
        for (x, y) in [(150.0, y), (950.0, y), (500.0, 500.0), (500.0, 20.0)] { XCTAssertTrue(hit(x, y) is SolveTestCanvas.Canvas, "\(x) \(y)") }
        // The free area starts under the card.
        XCTAssertGreaterThan(c.app.actions.freeArea.y, 100)
        solve.dispose()
    }
}

/// Stands for the board under the cards.
struct SolveTestCanvas: NSViewRepresentable {
    final class Canvas: NSView {}
    func makeNSView(context: Context) -> Canvas { Canvas() }
    func updateNSView(_ view: Canvas, context: Context) {}
}

extension NSView {
    func solveTestFind(_ matches: (NSView) -> Bool) -> NSView? {
        if matches(self) { return self }
        for v in subviews { if let found = v.solveTestFind(matches) { return found } }
        return nil
    }
}
