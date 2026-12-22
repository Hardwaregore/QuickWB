import CoreGraphics
import Foundation
import os

/// What a SolveSession calls; tests put their own in.
@MainActor struct SolveDeps {
    typealias Layout = @MainActor (_ result: SolveResult, _ region: Rect, _ existing: [WBElement], _ zoom: Double, _ context: SolveLayoutContext) -> SolveBlock

    var capture: @MainActor (BoardApp, Rect) async throws -> SolveCapture = SolveCapturing.captureRegion
    var request: @MainActor (SolveRequest) async throws -> SolveResult = { try await SolveClient.requestSolve($0) }
    var loadSettings: @MainActor () -> SolveSettings = SolveSettingsStore.loadSolveSettings
    /// `context` carries the picture (for writing on it) and the compiled figures.
    var layout: Layout = { SolveLayout.layoutSolveResult($0, $1, $2, $3, $4) }
    /// For a question without a region: `region` is the view.
    var layoutInView: Layout = { SolveLayout.layoutSolveResultInView($0, $1, $3, $2, $4) }
    /// AI tools switched off where the solve runs (the board's aiOff, the organization's policy), read at the start of
    /// every run. .solve refuses the run, .annotate keeps the model off the picture, .figures offers no LaTeX figures.
    var disabledTools: @MainActor () -> [AiTool] = { [] }
    /// Compiles a LaTeX figure to a PDF (Api.latex). nil: no figures are offered. A compile error is an ApiFailure with the
    /// code "latex_error" (or an error without a code) whose message is pdflatex's error: that figure is then sent back to
    /// the model once for repair. Other failures drop the figure.
    var renderLatex: ((String) async throws -> Data)?
    /// Asks the model once for a corrected figure.
    var repairFigure: @MainActor (FigureRepairRequest) async throws -> String = { try await SolveClient.requestFigureRepair($0) }
    /// Size of a PDF's first page in points.
    var measurePdf: @MainActor (Data) async throws -> PageSize = { pdf in
        try await Task.detached { try PdfSource(pdf).pageSize(1) }.value
    }
    /// Load the typesetting engine, for a reply with maths.
    var loadMath: @MainActor () async -> Void = { if !MathEngine.mathReady() { _ = await MathEngine.loadMath() } }
    var timers: SolveTimers = .real
}

/// src/solve/session.ts: runs a solve from highlight to inserted answer and owns `store.solve` while it is .working. One
/// solve at a time.
///
/// THE RUN: refuse what cannot be solved (another run, the tool off, nothing in the region, no key) with a toast; show the
/// highlight as .working; capture; request (its stages are the message); compile the figures; wait until no gesture runs and
/// no text is edited; insert the answer as ONE undo step, together with what the model changed on the board; bring it into
/// view. When the board is free already, the answer is inserted in the same turn as the result arrives.
///
/// INSERTING: with the select or the solve tool the answer is selected and brought into view. A LOCKED solve tool ("keep tool
/// active") stays: the answer is added without being selected and still brought into view. Otherwise (the user moved on to
/// drawing, or is exporting) it is added without touching selection, tool or camera.
///
/// QUESTIONS (SolveQuestion): start() takes the question the solve tool armed. With one, an empty region is not refused and
/// the question is asked without a picture. ask() is the same run with no region: the picture is what is in view, and the
/// answer is laid out in the view. The typed question is cleared once it is answered.
///
/// THINKING (ThinkingLog) takes the streamed summary. It stays after the run, unless nothing had arrived when the run failed
/// or was cancelled; a replaced board drops it.
///
/// OWNERSHIP: each start() that gets past the checks is a Run object, and `run` is the one that owns store.solve. cancel() and
/// a board replacement disown the run before anything else, so whatever a disowned run's work does later is ignored. Every wait
/// also ends as soon as the run's signal fires, so start() returns promptly after cancel() even when a dependency ignores it.
@MainActor final class SolveSession {
    /// How often a finished answer looks whether the board is free again.
    nonisolated static let solveIdlePollMs = 100.0
    /// Screen points kept around the answer when the camera has to move to show it.
    private static let revealPaddingPx = 48.0
    /// Revealing an answer never zooms out below this share of the current zoom just to show more of it: it must stay readable.
    nonisolated static let revealMinZoomShare = 0.7

    nonisolated enum Msg {
        static let busy = "Still solving the previous question."
        static let nothing = "Nothing to solve there. Write or draw a question, then drag over it."
        static let noKey = "Add your Claude API key in the Solve settings of your account."
        static let cancelled = "Solve cancelled."
        static let boardChanged = "The board changed, so the answer was dropped."
        static let solved = "Solved."
        static let empty = "There was nothing to draw for that."
        static let failed = "Something went wrong while solving."
        static let reading = "Reading the board…"
        static let figures = "Drawing the figures…"
        static let waiting = "Answer ready. Finish what you are doing…"
    }

    nonisolated static func stageMessage(_ stage: SolveStage) -> String {
        switch stage {
        case .sending: return "Sending…"
        case .thinking: return "Thinking…"
        case .writing: return "Writing the answer…"
        }
    }

    private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "QuickWB", category: "solve")

    /// One start() call. Identity is the ownership token.
    private final class Run {
        let rect: Rect
        let epoch: Int
        let signal = SolveAbort()
        /// True once it shows as working.
        var working = false
        /// What the request reports still counts.
        var streaming = false
        init(_ rect: Rect, _ epoch: Int) { self.rect = rect; self.epoch = epoch }
    }

    /// A figure compiled and ready for layout; the asset goes into the store only with the answer.
    private struct CompiledFigure {
        let asset: Asset
        let image: SolveFigureImage
    }

    private unowned let app: BoardApp
    private let deps: SolveDeps
    private let thinking: ThinkingLog
    private let question: SolveQuestion
    private let boardId: () -> String?
    private let offReason: (AiTool) -> String?
    /// The run that owns store.solve, or nil when idle.
    private var run: Run?

    /// `boardId`: the board being solved on (told to the AI proxy with an organization's keys). `offReason`: why a disabled
    /// tool is off, when "Solve is turned off for this board." is not the reason (BoardAi.offReason).
    init(_ app: BoardApp, thinking: ThinkingLog? = nil, boardId: @escaping () -> String? = { nil }, offReason: @escaping (AiTool) -> String? = { _ in nil }, deps: SolveDeps? = nil) {
        self.app = app
        self.deps = deps ?? SolveDeps()
        self.thinking = thinking ?? ThinkingLog.of(app)
        question = SolveQuestion.of(app)
        self.boardId = boardId
        self.offReason = offReason
        question.registerAsker { [weak self] in _ = self?.ask($0) }
    }

    /// True while a run shows as working.
    var busy: Bool { run?.working ?? false }

    /// Solve what is inside `region` (world). The highlight shows as working when this returns.
    @discardableResult
    func start(_ region: Rect) -> Task<Void, Never> {
        // Taken even when this call is dropped: it belongs to this region only.
        let asked = question.takeArmedQuestion()
        return Task.immediate { @MainActor in await self.execute(region, asked) }
    }

    /// A typed question on its own, with no region.
    @discardableResult
    func ask(_ question: String) -> Task<Void, Never> {
        let trimmed = SolveText.trim(question)
        return Task.immediate { @MainActor in if !trimmed.isEmpty { await self.execute(nil, trimmed) } }
    }

    /// Stop the running solve. No-op when idle.
    func cancel() {
        guard let run else { return }
        let hadStarted = run.working
        disown(run)
        if hadStarted { endThinking(run.rect) }
        app.toast(Msg.cancelled)
    }

    /// The board is left: stop without a word.
    func dispose() { if let run { disown(run) } }

    /// A run that failed or was cancelled keeps what had been streamed, to be read.
    private func endThinking(_ rect: Rect) {
        guard thinking.status == .live else { return }
        if thinking.text.isEmpty { thinking.clear() } else { thinking.finish(rect) }
    }

    // MARK: The run

    private func execute(_ region: Rect?, _ question: String) async {
        let store = app.store
        if run != nil { return app.toast(Msg.busy) }
        let disabled = deps.disabledTools()
        if disabled.contains(.solve) {
            clearSelecting()
            return app.toast(offReason(.solve) ?? SolveAvailability.solveOffNote)
        }
        // Without a region the question sits at the centre of the view.
        let view = region == nil ? Self.visibleArea(app) : nil
        guard let rect = view.map({ Rect(x: $0.x + $0.w / 2, y: $0.y + $0.h / 2, w: 0, h: 0) }) ?? SolveCapturing.normalizeRegion(region) else {
            return clearSelecting()
        }
        // A typed question needs nothing on the board; otherwise the region is the question.
        if question.isEmpty, SolveCapturing.elementsInRegion(store.elements, rect).isEmpty {
            clearSelecting()
            return app.toast(Msg.nothing)
        }

        let run = Run(rect, store.documentEpoch)
        self.run = run
        // Another board was opened: the region means nothing there. Stop now instead of leaving the highlight on the new board
        // until the answer arrives.
        let stopWatching = store.subscribe { [weak self, weak run] _ in
            guard let self, let run, self.run === run, self.app.store.documentEpoch != run.epoch else { return }
            let hadStarted = run.working
            self.disown(run)
            if hadStarted {
                self.thinking.clear()
                self.app.toast(Msg.boardChanged)
            }
        }
        defer {
            stopWatching()
            release(run)
        }
        do {
            try await solve(run, region, view, question, disabled)
        } catch {
            // Cancelled, or the board was replaced: already reported by whoever disowned the run.
            if self.run !== run { return }
            release(run)
            if run.working { endThinking(rect) }
            let failure = error as? SolveError ?? SolveError(.api, Msg.failed, cause: error)
            if failure.kind == .aborted { return }
            // An expected outcome that the toast reports (a rejected key, a busy API, a refusal ...) is only a notice.
            Self.log.notice("Solve failed: \(failure.kind.rawValue, privacy: .public)")
            app.toast(failure.message.isEmpty ? Msg.failed : failure.message, .error)
        }
    }

    private func solve(_ run: Run, _ region: Rect?, _ view: Rect?, _ question: String, _ disabled: [AiTool]) async throws {
        let store = app.store
        let deps = deps
        let app = app
        let rect = run.rect
        let signal = run.signal

        let settings = deps.loadSettings()
        guard KeySources.keySourceOf(settings) != nil else {
            release(run)
            return app.toast(KeySources.keySourceProblem(settings) ?? Msg.noKey, .error)
        }
        run.working = true
        let zoom = store.camera.z
        setMessage(run, Msg.reading)

        let options = SolveTypes.solveOptions(settings)
        if options.showThinking { thinking.begin() } else { thinking.clear() }

        // Without a region the picture is what is in view. A question over blank board is sent without a picture.
        let seeing = view ?? rect
        let blank = !question.isEmpty && SolveCapturing.elementsInRegion(store.elements, seeing).isEmpty
        var capture = blank
            ? SolveCapture(imageBase64: "", width: 0, height: 0)
            : try await signal.race(Msg.cancelled) { try await deps.capture(app, seeing) }
        if self.run !== run { return }
        let offer = SolveOffer(
            annotate: options.annotate && !disabled.contains(.annotate) && !capture.imageBase64.isEmpty,
            figures: options.visuals && !disabled.contains(.figures) && deps.renderLatex != nil)
        // What the model may change or remove by name (SolveEdits); only when it may write on the board at all.
        let picture = offer.annotate ? SolveVision.solvePicture(capture.width, capture.height, capture.worldRect) : nil
        let targets = SolveEdits.editablesOf(store.elements.items, picture)
        if !question.isEmpty { capture.question = question }
        if !targets.listed.isEmpty { capture.editable = targets.listed }

        run.streaming = true
        var request = SolveRequest(capture: capture, settings: settings, signal: signal, offer: offer, boardId: boardId())
        request.onStage = { [weak self] stage in if run.streaming { self?.setMessage(run, Self.stageMessage(stage)) } }
        request.onThinking = { [weak self] delta in
            if run.streaming, let self, self.run === run, options.showThinking { self.thinking.append(delta) }
        }
        let result: SolveResult
        do {
            defer { run.streaming = false }
            let request = request
            result = try await signal.race(Msg.cancelled) { try await deps.request(request) }
        }
        if self.run !== run { return }

        if Self.texts(of: result).contains(where: MathSegments.hasMathMarkup) {
            try await signal.race(Msg.cancelled) { await deps.loadMath() }
            if self.run !== run { return }
        }
        let figures = offer.figures ? try await compileFigures(run, result.figures, settings) : (compiled: [], dropped: 0)
        if self.run !== run { return }
        if !boardIsFree() {
            setMessage(run, Msg.waiting)
            await solveUntilFree(signal, every: Self.solveIdlePollMs, deps.timers) { [weak self] in self?.boardIsFree() ?? true }
            if self.run !== run { return }
        }
        if store.documentEpoch != run.epoch {
            thinking.clear()
            return app.toast(Msg.boardChanged)
        }

        let context = SolveLayoutContext(picture: picture, figures: figures.compiled.map(\.image))
        // The changes to the board come first: the answer is laid out around what is left.
        let changes = SolveEdits.applyEdits(result.edits, store.elements.items, picture, targets)
        let board = SolveEdits.afterEdits(store.elements.items, changes)
        let block = region != nil
            ? deps.layout(result, rect, board, zoom, context)
            : deps.layoutInView(result, Self.visibleArea(app), board, store.camera.z, context)
        let reveal = insert(block, figures.compiled, changes)
        let drawn = !block.elements.isEmpty
        let answered = drawn || !changes.updated.isEmpty || !changes.removed.isEmpty
        if options.showThinking { thinking.finish(!drawn ? rect : region != nil ? Geometry.unionRects(rect, block.bounds) : block.bounds) }
        if answered { self.question.settleQuestion(question) }
        // The highlight goes in the same turn as the answer appears.
        release(run)
        if let note = block.skipped.first {
            app.toast(block.skipped.count > 1 ? "\(note) (+\(block.skipped.count - 1) more)" : note, .error)
        } else if !answered {
            app.toast(Msg.empty, .error)
        } else if !drawn {
            app.toast(Self.changedNote(changes))
        } else {
            app.toast(figures.dropped > 0 ? "\(Msg.solved) \(Self.figureNote(figures.dropped))" : Msg.solved)
        }
        if reveal { await Self.revealAdded(app, region != nil ? rect : block.bounds, block.bounds) }
    }

    /// Returns true when the user is waiting for this answer, so it should be brought into view. The figures' PDFs the block
    /// shows are stored first (assets are not part of the history); the elements, picture marks and all, are ONE undo step,
    /// together with what the model changed or removed on the board.
    private func insert(_ block: SolveBlock, _ figures: [CompiledFigure], _ changes: EditOutcome) -> Bool {
        let store = app.store
        let edited = !changes.updated.isEmpty || !changes.removed.isEmpty
        if block.elements.isEmpty && !edited { return false }
        if edited {
            // Transient until the commit below: the changes and the answer undo together.
            store.updateElements(changes.updated)
            store.removeElements(changes.removed)
        }
        if block.elements.isEmpty {
            store.commit()
            return false
        }
        let shown = Set(block.elements.compactMap { $0.type == .image ? $0.assetId : nil })
        for figure in figures where shown.contains(figure.asset.id) { store.assets.put(figure.asset) }
        let onBoard = store.mode == .board
        // "Keep tool active": the solve tool stays for the next question.
        let keepSolving = onBoard && store.tool == .solve && store.toolLocked
        let takeOver = onBoard && !keepSolving && (store.tool == .solve || store.tool == .select)
        // setTool first: only the select tool may hold a selection, and the history step should record it.
        if takeOver { store.setTool(.select) }
        store.addElements(block.elements, select: takeOver)
        store.commit()
        return takeOver || keepSolving
    }

    // MARK: Texts

    /// What a reply that only changed the board did, for the toast.
    nonisolated private static func changedNote(_ changes: EditOutcome) -> String {
        func count(_ n: Int) -> String { "\(n) element\(n == 1 ? "" : "s")" }
        let parts = [
            changes.updated.isEmpty ? nil : "changed \(count(changes.updated.count))", changes.removed.isEmpty ? nil : "removed \(count(changes.removed.count))",
        ].compactMap { $0 }
        let text = parts.joined(separator: " and ")
        return "\(text.prefix(1).uppercased())\(text.dropFirst())."
    }

    /// Said after "Solved." when figures had to be left out.
    nonisolated private static func figureNote(_ dropped: Int) -> String {
        dropped == 1 ? "One figure could not be drawn." : "\(dropped) figures could not be drawn."
    }

    /// Every string of a result that is drawn as text, to see whether the maths engine is needed.
    nonisolated private static func texts(of result: SolveResult) -> [String] {
        [result.problem, result.answer] + result.steps.flatMap { [$0.title, $0.text, $0.math.isEmpty ? "" : "$$\($0.math)$$"] }
            + result.annotations.map(\.text) + result.drawings.map(\.text)
    }

    // MARK: Figures

    /// Longest LaTeX error text kept for the repair request.
    private static let latexErrorMaxChars = 2000

    /// Is a renderLatex failure a compile error, worth one repair? A failure that says so ("latex_error", 422), or one that
    /// says nothing. Not: no LaTeX on the server, a rate limit, a time-out, no connection.
    nonisolated private static func isCompileError(_ error: any Error) -> Bool {
        guard let failure = error as? ApiFailure else { return true }
        return failure.code.isEmpty ? failure.status == 422 : failure.code == "latex_error"
    }

    /// Compile the figures side by side. One that fails to compile is sent back to the model once with pdflatex's error; one
    /// that still fails, or cannot be measured, is dropped and counted. Throws only when the run is aborted.
    private func compileFigures(_ run: Run, _ figures: [SolveFigure], _ settings: SolveSettings) async throws -> (compiled: [CompiledFigure], dropped: Int) {
        let wanted = figures.prefix(SolveLimits.figures)
        guard let render = deps.renderLatex, !wanted.isEmpty else { return ([], 0) }
        setMessage(run, Msg.figures)
        let work = wanted.map { figure in Task.immediate { @MainActor in try await self.compileFigure(figure, render, settings, run.signal) } }
        var compiled: [CompiledFigure] = []
        var failure: (any Error)?
        for task in work {
            do { if let figure = try await task.value { compiled.append(figure) } } catch { failure = error }
        }
        if let failure { throw failure }
        return (compiled, wanted.count - compiled.count)
    }

    private func compileFigure(
        _ figure: SolveFigure, _ render: @escaping (String) async throws -> Data, _ settings: SolveSettings, _ signal: SolveAbort
    ) async throws -> CompiledFigure? {
        /// The outcome of `work`; an abort always throws.
        func attempt<T: Sendable>(_ work: @escaping @MainActor () async throws -> T) async throws -> Result<T, any Error> {
            do { return .success(try await signal.race(Msg.cancelled, work)) } catch {
                if signal.aborted { throw error }
                return .failure(error)
            }
        }
        let deps = deps
        var pdf = try await attempt { try await render(figure.tikz) }
        if case .failure(let error) = pdf {
            guard Self.isCompileError(error) else {
                Self.log.notice("A figure could not be compiled")
                return nil
            }
            let said = (error as? ApiFailure)?.message ?? (error as? LocalizedError)?.errorDescription ?? ""
            let repair = FigureRepairRequest(
                source: figure.tikz, error: SolveText.cut(said, Self.latexErrorMaxChars), settings: settings, signal: signal, boardId: boardId())
            guard case .success(let fixed) = try await attempt({ try await deps.repairFigure(repair) }), !SolveText.trim(fixed).isEmpty else { return nil }
            pdf = try await attempt { try await render(fixed) }
        }
        guard case .success(let data) = pdf else {
            Self.log.notice("A repaired figure still did not compile")
            return nil
        }
        guard !data.isEmpty, case .success(let size) = try await attempt({ try await deps.measurePdf(data) }), size.width > 0, size.height > 0 else { return nil }
        let asset = AssetStore.assetFromBlob(data, "\(figure.title.isEmpty ? "Figure" : figure.title).pdf", "application/pdf")
        return CompiledFigure(asset: asset, image: SolveFigureImage(assetId: asset.id, title: figure.title, width: size.width, height: size.height))
    }

    // MARK: Ownership

    /// End `run` normally: give up the highlight if it is still this run's.
    private func release(_ run: Run) {
        guard self.run === run else { return }
        self.run = nil
        app.store.setSolve(nil)
    }

    /// End `run` from outside (cancel, board replaced): disown first, then stop whatever it is waiting for.
    private func disown(_ run: Run) {
        release(run)
        run.signal.abort()
    }

    private func setMessage(_ run: Run, _ message: String) {
        guard self.run === run, run.working else { return }
        app.store.setSolve(SolveState(rect: run.rect, phase: .working, message: message))
    }

    /// A highlight left by the gesture for a solve that never became a run.
    private func clearSelecting() {
        if let phase = app.store.solve?.phase, phase != .working { app.store.setSolve(nil) }
    }

    private func boardIsFree() -> Bool { !(app.tools?.isBusy() ?? false) && app.store.editingId == nil }

    // MARK: Showing

    /// The part of the board that no chrome covers, world units.
    static func visibleArea(_ app: BoardApp) -> Rect {
        let area = app.actions.freeArea
        let camera = app.store.camera
        let origin = CameraMath.screenToWorld(camera, Point(area.x, area.y))
        return Rect(x: origin.x, y: origin.y, w: area.w / camera.z, h: area.h / camera.z)
    }

    /// revealBlock for elements just put on the board: the style panel opens for the new selection, and the free area is measured
    /// with it.
    static func revealAdded(_ app: BoardApp, _ region: Rect, _ bounds: Rect) async {
        let epoch = app.store.documentEpoch
        await app.layoutChrome()
        if app.store.documentEpoch == epoch { revealBlock(app, region, bounds) }
    }

    /// Pan (or zoom out a little, never in) so a new block is in view, with what it answers (`region`) when both fit at a
    /// readable size; unless the block already is in view.
    static func revealBlock(_ app: BoardApp, _ region: Rect, _ bounds: Rect) {
        let store = app.store
        let vp = store.viewport
        guard vp.w > 0, vp.h > 0, store.mode == .board, SolveText.isFinite(bounds) else { return }
        let area = app.actions.freeArea
        let s = CameraMath.worldRectToScreen(store.camera, bounds)
        if s.x >= area.x && s.y >= area.y && s.x + s.w <= area.x + area.w && s.y + s.h <= area.y + area.h { return }
        let pad = min(revealPaddingPx, area.w / 8, area.h / 8)
        let view = Viewport(w: area.w, h: area.h)
        /// `camera` frames something in a viewport the size of the free area; shift it to where that area is.
        func show(_ camera: Camera) { store.setCamera(Camera(x: camera.x - area.x / camera.z, y: camera.y - area.y / camera.z, z: camera.z)) }
        let zoom = store.camera.z
        let readable = zoom * revealMinZoomShare

        let both = CameraMath.fitRect(Geometry.unionRects(region, bounds), view, pad, maxZoom: zoom)
        if both.z >= readable { return show(both) }
        // Too far apart, or too much, to show together at a readable size: the answer comes first.
        let answer = CameraMath.fitRect(bounds, view, pad, maxZoom: zoom)
        if answer.z >= readable { return show(answer) }
        // Even the answer alone is too long. Fit its width and start reading at the top, from the question when that is right above.
        let side = min(pad, area.w / 16)
        let z = CameraMath.clampZoom(max(answer.z, min(readable, (area.w - 2 * side) / bounds.w)))
        let lead = bounds.y - region.y
        let top = lead > 0 && lead * z <= area.h / 3 ? region.y : bounds.y
        show(Camera(x: bounds.x + bounds.w / 2 - area.w / (2 * z), y: top - pad / z, z: z))
    }
}
