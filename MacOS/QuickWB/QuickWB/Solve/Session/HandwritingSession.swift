import Foundation
import os

@MainActor struct HandwritingDeps {
    var loadSettings: @MainActor () -> SolveSettings = SolveSettingsStore.loadSolveSettings
    /// Signed in (AI tools need an account).
    var signedIn: @MainActor () -> Bool = SolveSettingsStore.solveAvailable
    var capture: @MainActor (BoardApp, [WBElement]) async throws -> HandwritingCapture = Handwriting.captureStrokes
    var request: @MainActor (HandwritingRequest) async throws -> HandwritingResult = { try await Handwriting.requestHandwriting($0) }
    /// Load the typesetting engine when the elements need it (before measuring).
    var prepareMath: @MainActor ([WBElement]) async -> Void = { await MathSync.ensureMathReady($0) }
    var timers: SolveTimers = .real
}

/// Runs "Turn handwriting into LaTeX", one at a time. The strokes are remembered as the objects they are (any edit makes a new
/// one), with the selection and the document epoch; the board stays usable. If the board was replaced, a stroke was edited or the
/// selection changed by the time the reading is there, the board is left alone. Failures are toasted and change nothing.
@MainActor @Observable final class HandwritingSession {
    /// How often the run looks whether the board is free for the replacement.
    nonisolated static let handwritingIdlePollMs = 100.0

    typealias Msg = Handwriting.Msg

    private final class Run {
        let strokes: [WBElement]
        let selection: Set<String>
        let epoch: Int
        let signal = SolveAbort()
        init(_ strokes: [WBElement], _ selection: Set<String>, _ epoch: Int) { self.strokes = strokes; self.selection = selection; self.epoch = epoch }
    }

    /// Progress while a run is on, nil when it ends (HandwritingStatusView shows it).
    private(set) var status: String?

    @ObservationIgnored private unowned let app: BoardApp
    @ObservationIgnored private let deps: HandwritingDeps
    @ObservationIgnored private let disabledTools: () -> [AiTool]
    @ObservationIgnored private let offReason: (AiTool) -> String?
    @ObservationIgnored private let boardId: () -> String?
    @ObservationIgnored private var run: Run?
    private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "QuickWB", category: "handwriting")

    /// `disabledTools`: the board's AI tools that are off, plus what an organization's keys do not allow. `offReason`: why, when
    /// the board wording does not fit (BoardAi). `boardId`: for the pooled-key proxy.
    init(
        _ app: BoardApp, disabledTools: @escaping () -> [AiTool] = { [] }, offReason: @escaping (AiTool) -> String? = { _ in nil },
        boardId: @escaping () -> String? = { nil }, deps: HandwritingDeps? = nil
    ) {
        self.app = app
        self.deps = deps ?? HandwritingDeps()
        self.disabledTools = disabledTools
        self.offReason = offReason
        self.boardId = boardId
    }

    var busy: Bool { run != nil }

    /// Why the action cannot run now (whatever is selected), or nil.
    func unavailableReason() -> String? {
        Handwriting.unavailableReason(deps.signedIn(), disabledTools(), deps.loadSettings(), offReason(.handwriting))
    }

    /// Transcribe the selected pen strokes.
    @discardableResult
    func start() -> Task<Void, Never> { Task.immediate { @MainActor in await self.execute() } }

    func cancel() {
        guard let run else { return }
        disown(run)
        app.toast(Msg.cancelled)
    }

    /// The board is left: stop without a word.
    func dispose() { if let run { disown(run) } }

    private func execute() async {
        let store = app.store
        if run != nil { return app.toast(Msg.busy) }
        let strokes = Handwriting.selectedStrokes(store)
        if strokes.isEmpty { return app.toast(Msg.noStrokes) }
        let settings = deps.loadSettings()
        if let reason = Handwriting.unavailableReason(deps.signedIn(), disabledTools(), settings, offReason(.handwriting)) {
            return app.toast(reason, .error)
        }

        let run = Run(strokes, store.selection, store.documentEpoch)
        self.run = run
        status = Msg.reading
        // Another board was opened: these strokes are gone with it.
        let stopWatching = store.subscribe { [weak self, weak run] _ in
            guard let self, let run, self.run === run, self.app.store.documentEpoch != run.epoch else { return }
            self.disown(run)
            self.app.toast(Msg.boardChanged)
        }
        defer {
            stopWatching()
            release(run)
        }
        do {
            try await read(run, settings)
        } catch {
            if self.run !== run { return }
            release(run)
            let failure = error as? SolveError ?? SolveError(.api, Msg.failed, cause: error)
            if failure.kind == .aborted { return }
            Self.log.notice("Handwriting to LaTeX failed: \(failure.kind.rawValue, privacy: .public)")
            app.toast(failure.message.isEmpty ? Msg.failed : failure.message, .error)
        }
    }

    private func read(_ run: Run, _ settings: SolveSettings) async throws {
        let store = app.store
        let (deps, app, signal) = (deps, app, run.signal)
        let capture = try await signal.race(Msg.cancelled) { try await deps.capture(app, run.strokes) }
        if self.run !== run { return }
        let request = HandwritingRequest(capture: capture, settings: settings, signal: signal, boardId: boardId())
        let result = try await signal.race(Msg.cancelled) { try await deps.request(request) }
        if self.run !== run { return }
        let text = result.latex.isEmpty ? "" : Handwriting.latexToText(result.latex)
        if text.isEmpty {
            release(run)
            return app.toast(Msg.unreadable, .error)
        }
        // Measured as it will be drawn.
        let probe = Elements.createText(Point(0, 0), text, Elements.styleForTool(store.prefs, 1, .text))
        try await signal.race(Msg.cancelled) { await deps.prepareMath([probe]) }
        if self.run !== run { return }
        if !boardIsFree() {
            status = Msg.waiting
            await solveUntilFree(signal, every: Self.handwritingIdlePollMs, deps.timers) { [weak self] in self?.boardIsFree() ?? true }
            if self.run !== run { return }
        }
        release(run)
        if store.documentEpoch != run.epoch { return app.toast(Msg.boardChanged) }
        let element = Handwriting.buildLatexElement(text, run.strokes, store.prefs, store.camera.z)
        switch Handwriting.replaceStrokes(store, run.strokes, run.selection, element) {
        case .strokesChanged: app.toast(Msg.strokesChanged, .error)
        case .selectionChanged: app.toast(Msg.selectionChanged, .error)
        case .replaced: app.toast(result.confident ? Msg.done : Msg.unsure)
        }
    }

    private func release(_ run: Run) {
        guard self.run === run else { return }
        self.run = nil
        status = nil
    }

    private func disown(_ run: Run) {
        release(run)
        run.signal.abort()
    }

    private func boardIsFree() -> Bool { !(app.tools?.isBusy() ?? false) && app.store.editingId == nil }
}
