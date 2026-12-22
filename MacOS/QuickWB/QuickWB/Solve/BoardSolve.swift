import Foundation

/// Solve and "Turn handwriting into LaTeX" of one board: the sessions, what may be used on this board, the hooks of Actions, and the
/// state of what SolveChrome shows (the Solve wiring of src/main.ts). The board screen makes one per BoardApp and calls dispose() when
/// it leaves the board.
@MainActor @Observable final class BoardSolve {
    @ObservationIgnored let app: BoardApp
    @ObservationIgnored let bar: SolveBarModel
    @ObservationIgnored private(set) var session: SolveSession!
    @ObservationIgnored private(set) var handwriting: HandwritingSession!
    /// The tools off on this board, and those the chosen organization's shared keys do not allow.
    private(set) var ai: BoardAi
    @ObservationIgnored private let latex: ((String) async throws -> Data)?
    @ObservationIgnored private var announced = ""

    /// `boardId`: the board in the account (nil for a local one). `aiOff`: BoardRecord.aiOff. `latex`: BoardSolve.latex(for: visit).
    /// `deps` are for tests.
    init(
        _ app: BoardApp, boardId: @escaping () -> String? = { nil }, aiOff: [AiTool] = [], latex: ((String) async throws -> Data)? = nil,
        solveDeps: SolveDeps? = nil, handwritingDeps: HandwritingDeps? = nil
    ) {
        self.app = app
        self.latex = latex
        ai = KeySources.boardAi(aiOff: aiOff, latex: latex)
        bar = SolveBarModel(app)
        let disabledTools: @MainActor () -> [AiTool] = { [weak self] in self?.ai.disabledTools() ?? [] }
        let offReason: @MainActor (AiTool) -> String? = { [weak self] in self?.ai.offReason($0) }
        var deps = solveDeps ?? SolveDeps()
        deps.disabledTools = disabledTools
        deps.renderLatex = latex
        let session = SolveSession(app, boardId: boardId, offReason: offReason, deps: deps)
        let handwriting = HandwritingSession(app, disabledTools: disabledTools, offReason: offReason, boardId: boardId, deps: handwritingDeps)
        self.session = session
        self.handwriting = handwriting

        let actions = app.actions!
        actions.solveSignedIn = { SolveSettingsStore.solveAvailable() }
        actions.solveOffReason = { [weak self] in self.flatMap { SolveAvailability.offReason($0.ai) } }
        actions.startSolve = { [weak session] in _ = session?.start($0) }
        actions.cancelSolveSession = { [weak session] in session?.cancel() }
        actions.setPendingSelection = { [question = bar.question] in question.setPendingSelection($0) }
        actions.startHandwriting = { [weak handwriting] in _ = handwriting?.start() }
        actions.handwritingUnavailableReason = { [weak handwriting] in handwriting?.unavailableReason() }
    }

    /// Api.latex, when signed in on a server that can compile figures; else nil (no figures are offered).
    static func latex(for visit: Visit) -> ((String) async throws -> Data)? {
        guard case .user = visit.startup, visit.features.latex else { return nil }
        let api = visit.api
        return { try await api.latex($0) }
    }

    /// The board's record was read again: its organization's AI tools may have changed.
    func update(aiOff: [AiTool]) { ai = KeySources.boardAi(aiOff: aiOff, latex: latex) }

    /// The chosen organization's shared keys may be gone (left it, no keys any more): say so, and what is used instead. Call it once the
    /// board is up, when signed in.
    func checkKeySource(_ api: Api) {
        Task { [weak self] in
            if let note = await KeySources.checkKeySource(api, SolveSettingsStore.loadSolveSettings()) { self?.app.toast(note) }
        }
    }

    /// The handwriting progress, for VoiceOver.
    func announce(_ status: String?) { SolveBarModel.announce(status ?? "", &announced) }

    /// The board is left: stops what runs and lets go of the board.
    func dispose() {
        session.dispose()
        handwriting.dispose()
        bar.dispose()
        let actions = app.actions!
        (actions.startSolve, actions.cancelSolveSession, actions.setPendingSelection, actions.startHandwriting) = (nil, nil, nil, nil)
    }
}
