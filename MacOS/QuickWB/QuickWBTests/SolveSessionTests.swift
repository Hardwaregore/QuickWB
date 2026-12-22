import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// tests/solvesession.test.ts, tests/solvefigures.test.ts (the session) and the typed questions of tests/solveoptions.test.ts.
@MainActor final class SolveSessionTests: XCTestCase {
    typealias T = SolveSessionSupport
    typealias Msg = SolveSession.Msg
    nonisolated private static let region = Rect(x: 0, y: 0, w: 200, h: 100)
    nonisolated private static let capture = SolveCapture(imageBase64: "AAAA", width: 10, height: 10, typedText: ["2x + 3 = 11"])
    /// A picture of the region grown a little: 2 px per world unit.
    private static let picture = SolveCapture(imageBase64: "AAAA", width: 416, height: 216, typedText: [], worldRect: Rect(x: -4, y: -4, w: 208, h: 108))
    nonisolated private static let result = SolveResult(problem: "Solve 2x + 3 = 11", steps: [SolveStep(title: "", text: "", math: #"2x = 8 \\ x = 4"#)], answer: "x = 4")
    private static let tikz = #"\begin{tikzpicture}\draw (0,0) -- (1,1);\end{tikzpicture}"#
    private static let fixed = #"\begin{tikzpicture}\draw (0,0) -- (2,1);\end{tikzpicture}"#

    override func setUp() async throws {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        SolveSettingsStore.forgetAccount()
        _ = MathEngine.loadMathNow()
    }

    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    @MainActor private final class Harness {
        let board = SolveBoardHarness()
        var store: Store { board.store }
        var toasts: [String] { board.toasts }
        private(set) var session: SolveSession!
        var captures: [SolveDeferred<SolveCapture>] = []
        var seen: [Rect] = []
        var requests: [(req: SolveRequest, done: SolveDeferred<SolveResult>)] = []
        var layouts: [(region: Rect, existing: [WBElement], zoom: Double, context: SolveLayoutContext, bounds: Rect)] = []
        var inView: [Rect] = []
        var messages: [String] = []
        var settingsRead = 0
        private var made = 0

        init(settings: SolveSettings = T.own, autoCapture: SolveCapture? = SolveSessionTests.capture, realLayout: Bool = false,
             offReason: @escaping (AiTool) -> String? = { _ in nil }, _ change: (inout SolveDeps) -> Void = { _ in }, layout: SolveDeps.Layout? = nil) {
            var deps = SolveDeps()
            deps.capture = { [unowned self] _, rect in
                let d = SolveDeferred<SolveCapture>()
                captures.append(d)
                seen.append(rect)
                if let autoCapture { d.resolve(autoCapture) }
                return try await d.value()
            }
            deps.request = { [unowned self] req in
                let d = SolveDeferred<SolveResult>()
                requests.append((req, d))
                return try await d.value()
            }
            deps.loadSettings = { [unowned self] in
                settingsRead += 1
                return settings
            }
            if !realLayout {
                deps.layout = { [unowned self] result, region, existing, zoom, context in
                    let block = layout?(result, region, existing, zoom, context) ?? fake(result, region, zoom)
                    layouts.append((region, existing, zoom, context, block.bounds))
                    return block
                }
            }
            deps.layoutInView = { [unowned self] result, view, _, zoom, _ in
                inView.append(view)
                return fake(result, view, zoom)
            }
            deps.measurePdf = { _ in PageSize(width: 144, height: 108) }
            deps.repairFigure = { _ in throw URLError(.badURL) }
            deps.timers = board.clock.timers
            change(&deps)
            session = SolveSession(board.app, boardId: { "b1" }, offReason: offReason, deps: deps)
            _ = board.store.subscribe { [unowned self] _ in
                if let m = store.solve?.message, m != messages.last { messages.append(m) }
            }
        }

        /// Two small boxes just below the region, sized in screen points.
        private func fake(_ result: SolveResult, _ region: Rect, _ zoom: Double) -> SolveBlock {
            made += 1
            let size = 20 / zoom, y = region.y + region.h + 30 / zoom
            return SolveBlock(
                elements: (0..<2).map { SolveBoardHarness.box("ans\(made)-\($0)", region.x + Double($0) * 2 * size, y, size, size, result.answer) },
                bounds: Rect(x: region.x, y: y, w: 3 * size, h: size), skipped: [])
        }

        func toRequest(_ region: Rect = SolveSessionTests.region, line: UInt = #line) async -> (started: Task<Void, Never>, req: SolveRequest, done: SolveDeferred<SolveResult>) {
            let before = requests.count
            let started = session.start(region)
            await SolveBoardHarness.flush()
            XCTAssertEqual(requests.count, before + 1, line: line)
            let last = requests[requests.count - 1]
            return (started, last.req, last.done)
        }

        /// A whole solve that answers `result`.
        func solve(_ result: SolveResult = SolveSessionTests.result, region: Rect = SolveSessionTests.region) async {
            let (started, _, done) = await toRequest(region)
            done.resolve(result)
            await started.value
        }
    }

    /// An answer whose top is `dy` below the region's top.
    private static func answer(_ dy: Double, _ w: Double, _ h: Double, skipped: [String] = [], count: Int = 1) -> SolveDeps.Layout {
        { result, region, _, _, _ in
            let box = Rect(x: region.x, y: region.y + dy, w: w, h: h)
            return SolveBlock(elements: count == 0 ? [] : [SolveBoardHarness.box("block", box.x, box.y, w, h, result.answer)], bounds: box, skipped: skipped)
        }
    }

    // MARK: The happy path

    func testCapturesAsksAndInsertsAsOneUndoStep() async {
        let h = Harness()
        let store = h.store
        let before = store.elements
        store.setCamera(Camera(x: -50, y: -50, z: 2))
        let started = h.session.start(Self.region)
        // Shown as working before start() returns.
        XCTAssertTrue(h.session.busy)
        XCTAssertEqual(store.solve, SolveState(rect: Self.region, phase: .working, message: Msg.reading))
        XCTAssertEqual(h.captures.count, 1)
        await SolveBoardHarness.flush()

        let (req, done) = h.requests[0]
        XCTAssertEqual(req.capture, Self.capture)
        XCTAssertEqual(req.settings, T.own)
        XCTAssertEqual(req.offer, SolveOffer(annotate: true, figures: false))
        XCTAssertEqual(req.boardId, "b1")
        XCTAssertEqual(req.signal?.aborted, false)
        for (stage, message) in [(SolveStage.sending, "Sending…"), (.thinking, "Thinking…"), (.writing, "Writing the answer…")] {
            req.onStage?(stage)
            XCTAssertEqual(store.solve, SolveState(rect: Self.region, phase: .working, message: message))
        }
        XCTAssertTrue(store.elements === before)
        done.resolve(Self.result)
        await started.value

        XCTAssertEqual(h.layouts.count, 1)
        // The capture has no world rect: there is no picture to write on.
        XCTAssertEqual(h.layouts[0].context, SolveLayoutContext())
        XCTAssertEqual(h.layouts[0].region, Self.region)
        XCTAssertEqual(h.layouts[0].zoom, 2)
        XCTAssertEqual(h.board.ids, ["q", "ans1-0", "ans1-1"])
        XCTAssertEqual(store.selection, ["ans1-0", "ans1-1"])
        XCTAssertEqual(store.tool, .select)
        XCTAssertFalse(store.hasUncommitted)
        XCTAssertNil(store.solve)
        XCTAssertFalse(h.session.busy)
        XCTAssertEqual(h.toasts, ["Solved."])
        store.undo()
        XCTAssertTrue(store.elements === before)
        XCTAssertTrue(store.canUndo)
        store.redo()
        XCTAssertEqual(h.board.ids, ["q", "ans1-0", "ans1-1"])
        XCTAssertEqual(store.selection, ["ans1-0", "ans1-1"])
        XCTAssertFalse(store.canRedo)
    }

    func testToolAfterTheAnswer() async {
        let h = Harness()
        h.store.setTool(.solve)
        await h.solve()
        XCTAssertEqual(h.store.tool, .select)
        XCTAssertEqual(h.store.selection.count, 2)

        // A locked tool stays: added unselected, as one step, and still revealed.
        let locked = Harness()
        locked.store.setToolLocked(true)
        locked.store.setTool(.solve)
        locked.store.setCamera(Camera(x: 0, y: -720, z: 1))
        let before = locked.store.elements
        await locked.solve()
        XCTAssertEqual(locked.store.tool, .solve)
        XCTAssertEqual(locked.store.selection, [])
        XCTAssertEqual(locked.store.elements.count, before.count + 2)
        XCTAssertNotEqual(locked.store.camera, Camera(x: 0, y: -720, z: 1))
        XCTAssertLessThanOrEqual(locked.store.camera.z, 1)
        locked.store.undo()
        XCTAssertTrue(locked.store.elements === before)
    }

    func testZoomAndRegionAreThoseOfTheStart() async {
        let h = Harness()
        h.store.setCamera(Camera(x: 0, y: 0, z: 2))
        let (started, _, done) = await h.toRequest(Rect(x: 200, y: 100, w: -200, h: -100))
        XCTAssertEqual(h.store.solve?.rect, Self.region)
        h.store.setCamera(Camera(x: 0, y: 0, z: 8))
        done.resolve(Self.result)
        await started.value
        XCTAssertEqual(h.layouts[0].zoom, 2)
        XCTAssertEqual(h.layouts[0].region, Self.region)
    }

    // MARK: Bringing it into view

    private func onScreen(_ store: Store, _ r: Rect) -> Bool {
        let s = CameraMath.worldRectToScreen(store.camera, r)
        return s.x >= 0 && s.y >= 0 && s.x + s.w <= store.viewport.w && s.y + s.h <= store.viewport.h
    }

    private func solved(_ layout: @escaping SolveDeps.Layout) async -> Harness {
        let h = Harness(layout: layout)
        h.store.setCamera(Camera(x: -10, y: -10, z: 1))
        await h.solve()
        return h
    }

    func testReveal() async {
        let seen = Harness()
        let camera = seen.store.camera
        await seen.solve()
        XCTAssertEqual(seen.store.camera, camera, "already visible")

        // A little smaller, to show both.
        var h = await solved(Self.answer(100, 300, 800))
        XCTAssertLessThan(h.store.camera.z, 1)
        XCTAssertGreaterThanOrEqual(h.store.camera.z, SolveSession.revealMinZoomShare)
        XCTAssertTrue(onScreen(h.store, Self.region))
        XCTAssertTrue(onScreen(h.store, Rect(x: 0, y: 100, w: 300, h: 800)))
        // Far away: only the answer, at the same size.
        h = await solved(Self.answer(5000, 300, 200))
        XCTAssertEqual(h.store.camera.z, 1)
        XCTAssertTrue(onScreen(h.store, Rect(x: 0, y: 5000, w: 300, h: 200)))
        // Very long: its width, from the question on.
        h = await solved(Self.answer(100, 300, 4000))
        XCTAssertEqual(h.store.camera.z, SolveSession.revealMinZoomShare, accuracy: 1e-10)
        XCTAssertTrue(onScreen(h.store, Self.region))
        var top = CameraMath.worldRectToScreen(h.store.camera, Rect(x: 0, y: 100, w: 300, h: 4000))
        XCTAssertTrue(top.x >= 0 && top.x + top.w <= 1000 && top.y > 0 && top.y < 400)
        // Very long and far from the question: from its own top on.
        h = await solved(Self.answer(3000, 300, 4000))
        XCTAssertEqual(h.store.camera.z, SolveSession.revealMinZoomShare, accuracy: 1e-10)
        top = CameraMath.worldRectToScreen(h.store.camera, Rect(x: 0, y: 3000, w: 300, h: 4000))
        XCTAssertTrue(top.y > 0 && top.y < 100)
        // Wider than the view.
        h = await solved(Self.answer(100, 4000, 3000))
        XCTAssertLessThan(h.store.camera.z, 0.3)
        top = CameraMath.worldRectToScreen(h.store.camera, Rect(x: 0, y: 100, w: 4000, h: 3000))
        XCTAssertTrue(top.x >= 0 && top.x + top.w <= 1000)
    }

    /// The style panel opens for the answer, and the answer is shown beside it, not under it.
    func testRevealBesideThePanelThatOpens() async throws {
        let h = Harness(layout: Self.answer(100, 300, 200)), app = h.board.app
        h.store.setTool(.solve)
        h.store.setCamera(Camera(x: -100, y: -200, z: 1))
        let window = try await NSWindow.offscreen(1000, 800, BoardChromeView(app: app))
        app.window.nsWindow = window
        defer { app.window.nsWindow = nil; window.close() }
        XCTAssertEqual(app.actions.freeArea.x, 0)
        await h.solve()
        let area = app.actions.freeArea, shown = CameraMath.worldRectToScreen(h.store.camera, Rect(x: 0, y: 100, w: 300, h: 200))
        XCTAssertGreaterThan(area.x, 200)
        XCTAssertGreaterThanOrEqual(shown.x, area.x)
        XCTAssertGreaterThanOrEqual(CameraMath.worldRectToScreen(h.store.camera, Self.region).x, area.x)
    }

    func testTheSummaryIsShownBesideThePanelThatOpens() async throws {
        let h = Harness(), app = h.board.app
        h.store.setCamera(Camera(x: -100, y: -100, z: 1))
        let window = try await NSWindow.offscreen(1000, 800, BoardChromeView(app: app))
        app.window.nsWindow = window
        defer { app.window.nsWindow = nil; window.close() }
        let log = ThinkingLog(), panel = ThinkingPanelModel(app, log)
        log.begin()
        log.append("Two things.")
        // Left of where the style panel will be.
        log.finish(Rect(x: -90, y: 0, w: 100, h: 100))
        panel.addToBoard()
        XCTAssertEqual(h.store.selection.count, 2)
        await T.wait("moved") { h.store.camera.x < -200 }
        let note = try XCTUnwrap(h.store.elements.last)
        XCTAssertGreaterThanOrEqual(CameraMath.worldRectToScreen(h.store.camera, Rect(x: note.x, y: note.y, w: note.w, h: note.h)).x, app.actions.freeArea.x)
        panel.dispose()
    }

    func testRevealPansOnlyAtAnyDepth() async {
        let h = Harness()
        h.store.setCamera(Camera(x: 40000, y: 40000, z: 1))
        await h.solve()
        XCTAssertEqual(h.store.camera.z, 1)
        XCTAssertTrue(onScreen(h.store, Self.region))
        XCTAssertTrue(onScreen(h.store, h.layouts[0].bounds))

        let z = 1e9
        let deep = Harness()
        deep.store.setCamera(Camera(x: 20 + 9000 / z, y: 20 + 9000 / z, z: z))
        await deep.solve(region: Rect(x: 20, y: 20, w: 200 / z, h: 100 / z))
        XCTAssertEqual(deep.store.camera.z, z)
        XCTAssertTrue(onScreen(deep.store, deep.layouts[0].bounds))
    }

    // MARK: Early exits

    func testRefusals() async {
        let h = Harness()
        let first = await h.toRequest()
        let working = h.store.solve
        await h.session.start(Rect(x: 500, y: 500, w: 50, h: 50)).value
        XCTAssertEqual(h.toasts, [Msg.busy])
        XCTAssertEqual(h.store.solve, working)
        XCTAssertEqual(h.requests.count, 1)
        first.done.resolve(Self.result)
        await first.started.value
        XCTAssertEqual(h.toasts, [Msg.busy, "Solved."])

        let bad = Harness()
        for region in [Rect(x: 0, y: 0, w: 0, h: 50), Rect(x: .nan, y: 0, w: 10, h: 10), Rect(x: 0, y: 0, w: .infinity, h: 10)] {
            bad.store.setSolve(SolveState(rect: Self.region, phase: .selecting))
            await bad.session.start(region).value
            XCTAssertNil(bad.store.solve)
        }
        XCTAssertEqual(bad.toasts, [])
        let empty = Rect(x: 600, y: 600, w: 100, h: 100)
        bad.store.setSolve(SolveState(rect: empty, phase: .selecting))
        await bad.session.start(empty).value
        XCTAssertNil(bad.store.solve)
        XCTAssertEqual(bad.toasts, [Msg.nothing])
        XCTAssertEqual(bad.settingsRead, 0)
        XCTAssertEqual(bad.captures.count, 0)
        XCTAssertFalse(bad.session.busy)
    }

    func testLockedElementsAreAQuestionToo() async {
        let h = Harness()
        h.store.setElements([SolveBoardHarness.box("sheet", 20, 20, 120, 40, "worksheet").with { $0.locked = true }])
        h.store.commit()
        await h.solve()
        XCTAssertEqual(h.toasts, ["Solved."])
    }

    func testWithoutAKey() async {
        let h = Harness(settings: SolveSettings())
        h.store.setSolve(SolveState(rect: Self.region, phase: .ready))
        await h.session.start(Self.region).value
        XCTAssertNil(h.store.solve)
        XCTAssertEqual(h.toasts, ["! " + Msg.noKey])
        XCTAssertEqual(h.captures.count + h.requests.count, 0)
        XCTAssertFalse(h.session.busy)
    }

    func testTurnedOff() async {
        let h = Harness(offReason: { $0 == .solve ? "Because." : nil }, { $0.disabledTools = { [.solve] } })
        h.store.setSolve(SolveState(rect: Self.region, phase: .selecting))
        await h.session.start(Self.region).value
        await h.session.ask("What is 2 + 2?").value
        XCTAssertEqual(h.toasts, ["Because.", "Because."])
        XCTAssertEqual(h.captures.count + h.requests.count, 0)
        XCTAssertNil(h.store.solve)
        let plain = Harness({ $0.disabledTools = { [.solve] } })
        await plain.session.start(Self.region).value
        XCTAssertEqual(plain.toasts, ["Solve is turned off for this board."])
    }

    func testWhatIsOffered() async {
        let render: (String) async throws -> Data = { _ in Data() }
        var noNotes = T.own, noVisuals = T.own
        noNotes.annotate = false
        noVisuals.visuals = false
        for (settings, disabled, latex, annotate, figures) in [
            (T.own, [], false, true, false), (T.own, [], true, true, true), (T.own, [AiTool.annotate], true, false, true), (noNotes, [], false, false, false),
            (T.own, [.figures], true, true, false), (noVisuals, [], true, true, false), (T.own, [.handwriting], false, true, false),
        ] as [(SolveSettings, [AiTool], Bool, Bool, Bool)] {
            let h = Harness(settings: settings, { deps in
                deps.disabledTools = { disabled }
                if latex { deps.renderLatex = render }
            })
            let (_, req, _) = await h.toRequest()
            XCTAssertEqual(req.offer, SolveOffer(annotate: annotate, figures: figures))
            h.session.cancel()
        }
    }

    // MARK: Cancel

    func testCancelWhenIdleDuringCaptureAndRequest() async {
        let h = Harness(autoCapture: nil)
        h.session.cancel()
        XCTAssertEqual(h.toasts, [])
        let started = h.session.start(Self.region)
        await SolveBoardHarness.flush()
        h.session.cancel()
        XCTAssertNil(h.store.solve)
        XCTAssertFalse(h.session.busy)
        await started.value
        h.captures[0].resolve(Self.capture)
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.requests.count, 0)
        XCTAssertEqual(h.toasts, [Msg.cancelled])

        let b = Harness()
        let run = await b.toRequest()
        b.session.cancel()
        XCTAssertEqual(run.req.signal?.aborted, true)
        XCTAssertNil(b.store.solve)
        // Ends though the request never does; an answer that comes anyway changes nothing.
        await run.started.value
        run.done.resolve(Self.result)
        await SolveBoardHarness.flush()
        XCTAssertEqual(b.board.ids, ["q"])
        XCTAssertEqual(b.layouts.count, 0)
        XCTAssertEqual(b.toasts, [Msg.cancelled])
    }

    func testCancelWhileWaitingForTheBoard() async {
        let h = Harness()
        h.board.tools.busy = true
        let (started, req, done) = await h.toRequest()
        done.resolve(Self.result)
        await SolveBoardHarness.flush()
        XCTAssertTrue(h.session.busy)
        XCTAssertEqual(h.store.solve?.message, Msg.waiting)
        XCTAssertEqual(h.board.clock.count, 1)
        // A stage that is reported after the answer says nothing.
        req.onStage?(.thinking)
        XCTAssertEqual(h.store.solve?.message, Msg.waiting)
        h.session.cancel()
        await started.value
        XCTAssertEqual(h.board.clock.count, 0)
        h.board.tools.busy = false
        await h.board.clock.advance(1000)
        XCTAssertEqual(h.board.ids, ["q"])
        XCTAssertEqual(h.toasts, [Msg.cancelled])
    }

    func testACancelledRunDoesNotTouchTheNext() async {
        let h = Harness()
        let a = await h.toRequest()
        h.session.cancel()
        await a.started.value
        let b = await h.toRequest()
        XCTAssertEqual(b.req.signal?.aborted, false)
        let working = h.store.solve
        a.req.onStage?(.writing)
        a.done.resolve(Self.result)
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.store.solve, working)
        XCTAssertTrue(h.session.busy)
        XCTAssertEqual(h.board.ids, ["q"])
        b.done.resolve(Self.result)
        await b.started.value
        XCTAssertEqual(h.store.elements.count, 3)
        XCTAssertEqual(h.layouts.count, 1)
        XCTAssertEqual(h.toasts, [Msg.cancelled, "Solved."])

        let c = Harness()
        let c1 = await c.toRequest()
        c.session.cancel()
        let c2 = await c.toRequest()
        c1.done.reject(SolveError(.network, "offline"))
        await SolveBoardHarness.flush()
        XCTAssertTrue(c.session.busy)
        XCTAssertEqual(c.toasts, [Msg.cancelled])
        c2.done.resolve(Self.result)
        await c2.started.value
    }

    func testDisposeIsSilent() async {
        let h = Harness()
        let (started, req, _) = await h.toRequest()
        h.session.dispose()
        await started.value
        XCTAssertEqual(req.signal?.aborted, true)
        XCTAssertEqual(h.toasts, [])
        XCTAssertNil(h.store.solve)
    }

    // MARK: The board meanwhile

    func testAnotherBoardWasOpened() async {
        let h = Harness()
        let (started, req, done) = await h.toRequest()
        h.store.loadDocument(DocumentData(elements: [SolveBoardHarness.box("other", 0, 0)], camera: nil))
        XCTAssertNil(h.store.solve)
        XCTAssertEqual(req.signal?.aborted, true)
        XCTAssertFalse(h.session.busy)
        XCTAssertEqual(h.toasts, [Msg.boardChanged])
        done.resolve(Self.result)
        await started.value
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.board.ids, ["other"])
        XCTAssertFalse(h.store.canUndo)
        XCTAssertEqual(h.toasts, [Msg.boardChanged])
        XCTAssertEqual(ThinkingLog.of(h.board.app).status, .none)
    }

    func testEditsMeanwhile() async {
        let h = Harness()
        let (started, _, done) = await h.toRequest()
        h.store.addElements([SolveBoardHarness.box("later", 600, 600)])
        h.store.commit()
        done.resolve(Self.result)
        await started.value
        XCTAssertEqual(Array(h.board.ids.prefix(2)), ["q", "later"])
        XCTAssertEqual(h.layouts[0].existing.count, 2)
        h.store.undo()
        XCTAssertEqual(h.board.ids, ["q", "later"])
    }

    func testTheUserMovedOn() async {
        let h = Harness(layout: Self.answer(5000, 300, 200))
        let (started, _, done) = await h.toRequest()
        h.store.setTool(.pen)
        let (camera, before) = (h.store.camera, h.store.elements)
        done.resolve(Self.result)
        await started.value
        XCTAssertEqual(h.board.ids, ["q", "block"])
        XCTAssertEqual(h.store.tool, .pen)
        XCTAssertEqual(h.store.selection, [])
        XCTAssertEqual(h.store.camera, camera)
        XCTAssertFalse(h.store.hasUncommitted)
        XCTAssertEqual(h.toasts, ["Solved."])
        h.store.undo()
        XCTAssertTrue(h.store.elements === before)

        let exporting = Harness()
        let run = await exporting.toRequest()
        exporting.store.setMode(.export)
        run.done.resolve(Self.result)
        await run.started.value
        XCTAssertEqual(exporting.store.elements.count, 3)
        XCTAssertEqual(exporting.store.selection, [])
        XCTAssertEqual(exporting.store.mode, .export)
    }

    func testWaitsForAGestureAndForTheTextEditor() async {
        let h = Harness()
        let (started, _, done) = await h.toRequest()
        h.board.tools.busy = true
        done.resolve(Self.result)
        await SolveBoardHarness.flush()
        await h.board.clock.advance(5 * SolveSession.solveIdlePollMs)
        XCTAssertEqual(h.board.ids, ["q"])
        XCTAssertEqual(h.layouts.count, 0)
        h.board.tools.busy = false
        await h.board.clock.advance(SolveSession.solveIdlePollMs)
        await started.value
        XCTAssertEqual(h.store.elements.count, 3)
        XCTAssertEqual(h.board.clock.count, 0)
        XCTAssertEqual(h.toasts, ["Solved."])

        let e = Harness()
        let store = e.store
        let run = await e.toRequest()
        store.setEditing("q")
        run.done.resolve(Self.result)
        await SolveBoardHarness.flush()
        await e.board.clock.advance(3 * SolveSession.solveIdlePollMs)
        XCTAssertEqual(store.elements.count, 1)
        store.updateElements([SolveBoardHarness.box("q", 20, 20, 120, 40, "2x + 3 = 13")])
        store.commit()
        store.setEditing(nil)
        let edited = store.elements
        XCTAssertEqual(store.elements.count, 1, "not from inside the notification")
        await e.board.clock.advance(SolveSession.solveIdlePollMs)
        await run.started.value
        XCTAssertEqual(store.elements.count, 3)
        XCTAssertTrue(e.layouts[0].existing.first === edited[0])
        store.undo()
        XCTAssertTrue(store.elements === edited)
    }

    // MARK: Failures

    func testFailures() async {
        for kind in [SolveErrorKind.auth, .rateLimit, .overloaded, .network, .refusal, .truncated, .invalid, .api, .budget] {
            let h = Harness()
            let (started, _, done) = await h.toRequest()
            done.reject(SolveError(kind, "message for \(kind)"))
            await started.value
            XCTAssertEqual(h.toasts, ["! message for \(kind)"])
            XCTAssertNil(h.store.solve)
            XCTAssertFalse(h.session.busy)
            XCTAssertEqual(h.board.ids, ["q"])
            XCTAssertEqual(h.requests.count, 1)
            // The next one works.
            await h.solve()
            XCTAssertEqual(h.store.elements.count, 3)
        }
        let h = Harness()
        var run = await h.toRequest()
        run.done.reject(SolveError(.aborted, "Solve cancelled."))
        await run.started.value
        XCTAssertEqual(h.toasts, [], "aborted without a cancel")
        run = await h.toRequest()
        run.done.reject(URLError(.badURL))
        await run.started.value
        XCTAssertEqual(h.toasts, ["! Something went wrong while solving."])

        let c = Harness(autoCapture: nil)
        let started = c.session.start(Self.region)
        await SolveBoardHarness.flush()
        c.captures[0].reject(SolveError(.invalid, "Could not read that part of the board."))
        await started.value
        XCTAssertEqual(c.toasts, ["! Could not read that part of the board."])
        XCTAssertEqual(c.requests.count, 0)
    }

    func testWhatCouldNotBeDrawn() async {
        for (skipped, toast) in [([#"Could not graph "y = foo(x)""#], #"! Could not graph "y = foo(x)""#), (["first", "second", "third"], "! first (+2 more)")] {
            let h = Harness(layout: Self.answer(100, 10, 10, skipped: skipped))
            await h.solve()
            XCTAssertEqual(h.store.elements.count, 2)
            XCTAssertEqual(h.toasts, [toast])
        }
        let h = Harness(layout: Self.answer(100, 10, 10, count: 0))
        let before = h.store.elements
        h.store.setTool(.solve)
        await h.solve()
        XCTAssertTrue(h.store.elements === before)
        XCTAssertFalse(h.store.canRedo)
        XCTAssertEqual(h.store.tool, .solve)
        XCTAssertEqual(h.toasts, ["! " + Msg.empty])
    }

    // MARK: Typed questions and the thinking summary

    func testTypedQuestionWithTheArea() async {
        let h = Harness()
        let question = SolveQuestion.of(h.board.app)
        question.setQuestionDraft("  Why?  ")
        question.armQuestion()
        let (started, req, done) = await h.toRequest()
        var expected = Self.capture
        expected.question = "Why?"
        XCTAssertEqual(req.capture, expected)
        req.onThinking?("Hmm.")
        done.resolve(Self.result)
        await started.value
        XCTAssertEqual(question.questionDraft, "")
        XCTAssertEqual(question.takeArmedQuestion(), "")
        let log = ThinkingLog.of(h.board.app)
        XCTAssertEqual(log.status, .done)
        XCTAssertEqual(log.text, "Hmm.")
        XCTAssertEqual(log.anchor, Geometry.unionRects(Self.region, h.layouts[0].bounds))
    }

    func testTypedQuestionWithoutAPictureOrARegion() async {
        let h = Harness()
        let question = SolveQuestion.of(h.board.app)
        question.setQuestionDraft("Anything?")
        question.armQuestion()
        await h.solve(region: Rect(x: 5000, y: 5000, w: 100, h: 100))
        XCTAssertEqual(h.requests[0].req.capture, SolveCapture(imageBase64: "", width: 0, height: 0, question: "Anything?"))
        XCTAssertEqual(h.captures.count, 0)
        XCTAssertEqual(h.requests[0].req.offer?.annotate, false)

        h.store.setCamera(Camera(x: 0, y: 0, z: 1))
        question.setQuestionDraft("And this?")
        question.askQuestion("And this?")
        await SolveBoardHarness.flush()
        // Something is in view: the picture is the view.
        XCTAssertEqual(h.seen, [Rect(x: 0, y: 0, w: 1000, h: 800)])
        XCTAssertEqual(h.requests[1].req.capture.question, "And this?")
        h.requests[1].done.resolve(Self.result)
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.inView, [Rect(x: 0, y: 0, w: 1000, h: 800)])
        XCTAssertEqual(question.questionDraft, "")
        await h.session.ask("   ").value
        XCTAssertEqual(h.requests.count, 2)
    }

    func testAFailedQuestionStays() async {
        let h = Harness()
        let question = SolveQuestion.of(h.board.app), log = ThinkingLog.of(h.board.app)
        question.setQuestionDraft("Why?")
        question.askQuestion("Why?")
        await SolveBoardHarness.flush()
        h.requests[0].req.onThinking?("Hmm.")
        h.requests[0].done.reject(SolveError(.network, "offline"))
        await SolveBoardHarness.flush()
        XCTAssertEqual(question.questionDraft, "Why?")
        XCTAssertEqual(log.status, .done)
        // Without a word of thinking there is nothing to keep.
        let (started, _, done) = await h.toRequest()
        XCTAssertEqual(log.status, .live)
        done.reject(SolveError(.network, "offline"))
        await started.value
        XCTAssertEqual(log.status, .none)
        // Cancelled with some: it can be read.
        let run = await h.toRequest()
        run.req.onThinking?("Well.")
        h.session.cancel()
        XCTAssertEqual(log.status, .done)
        run.req.onThinking?(" More.")
        XCTAssertEqual(log.text, "Well.")
    }

    func testNoSummaryWhenTurnedOff() async {
        var settings = T.own
        settings.showThinking = false
        let h = Harness(settings: settings)
        let (started, req, done) = await h.toRequest()
        req.onThinking?("x")
        done.resolve(Self.result)
        await started.value
        XCTAssertEqual(ThinkingLog.of(h.board.app).status, .none)
    }

    // MARK: Writing on the board

    func testMarksAndColumnAreOneStep() async {
        var answer = Self.result
        answer.annotations = [SolveAnnotation(kind: .note, text: "$x = 4$", color: .green, left: 40, top: 40, right: 260, bottom: 100, side: .right)]
        answer.drawings = [SolveDrawing(kind: .ellipse, frame: .picture, points: [30, 30, 270, 110], text: "", color: .red, size: .medium)]
        let h = Harness(autoCapture: Self.picture, realLayout: true)
        let before = h.store.elements
        await h.solve(answer)
        let added = h.store.elements.dropFirst(before.count)
        // Where its pixels are: 2 px per unit from (-4, -4).
        XCTAssertEqual(added.first { $0.shapeKind == .ellipse }?.box, Rect(x: 11, y: 11, w: 120, h: 40))
        XCTAssertTrue(added.contains { $0.type == .text })
        XCTAssertEqual(h.toasts, ["Solved."])
        h.store.undo()
        XCTAssertTrue(h.store.elements === before)
    }

    func testChangesToTheBoard() async {
        var answer = SolveResult()
        answer.edits = [SolveEdit(action: .delete, element: "e1")]
        let h = Harness(autoCapture: Self.picture, realLayout: true)
        let question = SolveQuestion.of(h.board.app)
        question.setQuestionDraft("Remove it")
        question.armQuestion()
        let (started, req, done) = await h.toRequest()
        XCTAssertEqual(req.capture.editable?.map(\.ref), ["e1"])
        let before = h.store.elements
        done.resolve(answer)
        await started.value
        XCTAssertEqual(h.board.ids, [])
        XCTAssertEqual(h.toasts, ["Removed 1 element."])
        XCTAssertEqual(question.questionDraft, "")
        h.store.undo()
        XCTAssertTrue(h.store.elements === before)
    }

    // MARK: Figures

    private static func withFigures(_ n: Int = 1) -> SolveResult {
        var r = result
        r.figures = (0..<n).map { SolveFigure(title: n == 1 ? "Line" : "\($0)", tikz: n == 1 ? tikz : "t\($0)") }
        return r
    }

    private func images(_ h: Harness) -> [WBElement] { h.store.elements.filter { $0.type == .image } }

    /// What the server says when pdflatex fails.
    nonisolated private static func latexError(_ message: String, _ code: String = "latex_error") -> ApiFailure {
        ApiFailure(code == "latex_error" ? 422 : 503, code, message)
    }

    private final class Rendered: @unchecked Sendable {
        private let lock = NSLock()
        private var all: [String] = []
        var sources: [String] { lock.withLock { all } }
        func add(_ s: String) { lock.withLock { all.append(s) } }
    }

    func testFigure() async {
        let rendered = Rendered()
        let h = Harness(autoCapture: Self.picture, realLayout: true, { $0.renderLatex = { rendered.add($0); return Data("%PDF".utf8) } })
        let before = h.store.elements
        await h.solve(Self.withFigures())
        XCTAssertEqual(rendered.sources, [Self.tikz])
        XCTAssertTrue(h.messages.contains("Drawing the figures…"))
        let image = images(h).first
        XCTAssertEqual(image?.page, 1)
        // 144 x 108 pt is 192 x 144 px, enlarged by 1.5 (zoom 1).
        XCTAssertEqual(image?.w ?? 0, 288, accuracy: 1e-6)
        XCTAssertEqual(image?.h ?? 0, 216, accuracy: 1e-6)
        let asset = h.store.assets.get(image?.assetId ?? "")
        XCTAssertEqual(asset?.mime, "application/pdf")
        XCTAssertEqual(asset?.name, "Line.pdf")
        XCTAssertEqual(h.toasts, ["Solved."])
        h.store.undo()
        XCTAssertTrue(h.store.elements === before)
    }

    func testFigureRepairs() async {
        let error = "! Undefined control sequence.\nl.3 \\drw"
        var rendered = Rendered()
        var repairs: [FigureRepairRequest] = []
        let h = Harness(realLayout: true, { [rendered] deps in
            deps.renderLatex = {
                rendered.add($0)
                if $0 == Self.tikz { throw Self.latexError(error) }
                return Data("%PDF".utf8)
            }
            deps.repairFigure = { repairs.append($0); return Self.fixed }
        })
        await h.solve(Self.withFigures())
        XCTAssertEqual(repairs.map(\.source), [Self.tikz])
        XCTAssertEqual(repairs.first?.error, error)
        XCTAssertEqual(repairs.first?.settings, T.own)
        XCTAssertEqual(repairs.first?.boardId, "b1")
        XCTAssertEqual(rendered.sources, [Self.tikz, Self.fixed])
        XCTAssertEqual(images(h).count, 1)

        // Each is repaired once, and no more.
        rendered = Rendered()
        repairs = []
        let two = Harness(realLayout: true, { [rendered] deps in
            deps.renderLatex = { rendered.add($0); throw Self.latexError("! Missing $ inserted.") }
            deps.repairFigure = { repairs.append($0); return Self.fixed }
        })
        await two.solve(Self.withFigures(2))
        XCTAssertEqual(repairs.count, 2)
        XCTAssertEqual(rendered.sources.count, 4)
        XCTAssertEqual(images(two).count, 0)
        XCTAssertTrue(two.store.assets.all().isEmpty)
        XCTAssertTrue(two.store.elements.contains { $0.text == "Answer: x = 4" })
        XCTAssertEqual(two.toasts, ["Solved. 2 figures could not be drawn."])
    }

    func testFiguresThatAreDropped() async {
        var repairs = 0
        let one = "Solved. One figure could not be drawn."
        let none = Harness(realLayout: true, { deps in
            deps.renderLatex = { _ in throw Self.latexError("LaTeX is not available on this server.", "latex_unavailable") }
            deps.repairFigure = { _ in repairs += 1; return Self.fixed }
        })
        await none.solve(Self.withFigures())
        XCTAssertEqual(repairs, 0)
        XCTAssertEqual(none.toasts, [one])

        let failing = Harness(realLayout: true, { $0.renderLatex = { if $0 == Self.tikz { throw URLError(.badURL) } else { return Data("%PDF".utf8) } } })
        await failing.solve(Self.withFigures())
        XCTAssertEqual(failing.toasts, [one])

        let odd = Harness(realLayout: true, { deps in
            deps.renderLatex = { _ in Data("%PDF".utf8) }
            deps.measurePdf = { _ in throw URLError(.badURL) }
        })
        await odd.solve(Self.withFigures())
        XCTAssertEqual(images(odd).count, 0)
        XCTAssertEqual(odd.toasts, [one])

        let off = Harness(realLayout: true)
        await off.solve(Self.withFigures())
        XCTAssertEqual(off.toasts, ["Solved."])

        let rendered = Rendered()
        let many = Harness(realLayout: true, { $0.renderLatex = { rendered.add($0); return Data("%PDF".utf8) } })
        await many.solve(Self.withFigures(5))
        XCTAssertEqual(rendered.sources.count, 3)
        XCTAssertEqual(images(many).count, 3)
    }

    func testCancelWhileFiguresCompile() async {
        let pdf = SolveDeferred<Data>()
        let h = Harness(realLayout: true, { $0.renderLatex = { _ in try await pdf.value() } })
        let before = h.store.elements
        let (started, _, done) = await h.toRequest()
        done.resolve(Self.withFigures())
        await SolveBoardHarness.flush()
        XCTAssertEqual(h.store.solve?.message, Msg.figures)
        h.session.cancel()
        pdf.resolve(Data("%PDF".utf8))
        await started.value
        XCTAssertTrue(h.store.elements === before)
        XCTAssertTrue(h.store.assets.all().isEmpty)
        XCTAssertEqual(h.toasts, [Msg.cancelled])
    }
}
