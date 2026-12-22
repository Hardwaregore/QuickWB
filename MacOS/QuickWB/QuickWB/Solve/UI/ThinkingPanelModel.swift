import Foundation

/// When the side panel with the thinking summary is open (the logic of src/ui/thinkingpanel.ts). It opens by itself when a
/// solve starts streaming a summary, in windows at least 640 points wide, and closes again when that solve ends, unless the user
/// opened, closed or touched it meanwhile. The solve bar's "Show thinking" button opens it until the next solve, or until it is
/// dismissed there.
@MainActor @Observable final class ThinkingPanelModel {
    nonisolated static let waiting = "Waiting for the model’s thinking…"
    nonisolated static let empty = "The model returned no thinking summary."
    /// Below this width the panel covers much of the board, so it only opens on request.
    nonisolated static let autoOpenMinWidth = 640.0

    private(set) var isOpen = false

    @ObservationIgnored private unowned let app: BoardApp
    @ObservationIgnored private let log: ThinkingLog
    /// The user has had a say since this solve started: leave the panel as it is.
    @ObservationIgnored private var held = false
    @ObservationIgnored private var last: ThinkingStatus
    @ObservationIgnored private var epoch: Int
    @ObservationIgnored private var unsubscribe: [@MainActor () -> Void] = []
    @ObservationIgnored var onChange: () -> Void = {}
    /// The user closed it (its ×, Escape, or "Add to board").
    @ObservationIgnored var onDismiss: () -> Void = {}

    init(_ app: BoardApp, _ log: ThinkingLog) {
        self.app = app
        self.log = log
        last = log.status
        epoch = app.store.documentEpoch
        unsubscribe = [
            log.subscribe { [weak self] in self?.sync() },
            app.store.subscribe { [weak self] _ in
                guard let self, self.app.store.documentEpoch != self.epoch else { return }
                self.epoch = self.app.store.documentEpoch
                // Another board: the summary was about the old one.
                self.log.clear()
            },
        ]
    }

    func dispose() {
        for stop in unsubscribe { stop() }
        unsubscribe = []
    }

    // MARK: What it shows

    var status: ThinkingStatus { log.status }
    var text: String { ThinkingBoard.stripMarkdown(log.text) }
    var canAdd: Bool { log.status == .done && !log.text.isEmpty }

    // MARK: What the user does

    /// The user opens or closes it.
    func toggle() {
        held = true
        setOpen(!isOpen)
    }

    /// The user pressed, scrolled or read in it.
    func hold() { held = true }

    func close() {
        held = true
        setOpen(false)
        onDismiss()
    }

    /// "Add to board": the summary as a text next to its answer.
    func addToBoard() {
        let app = app
        let added = ThinkingBoard.addThinkingToBoard(
            app.store, log, isBusy: app.tools?.isBusy() ?? false, visibleArea: { _ in SolveSession.visibleArea(app) },
            revealBlock: { _, question, block in Task { await SolveSession.revealAdded(app, question, block) } })
        if added { close() }
    }

    private func setOpen(_ next: Bool) {
        if isOpen == next { return }
        isOpen = next
        onChange()
    }

    private func sync() {
        let previous = last
        last = log.status
        switch log.status {
        case .none:
            held = false
            setOpen(false)
        case .live:
            // A new solve: what the user decided was about the previous one.
            if previous != .live { held = false }
            if !held { setOpen(!log.text.isEmpty && app.store.viewport.w >= Self.autoOpenMinWidth) }
        case .done:
            if previous == .live, !held { setOpen(false) }
        }
        onChange()
    }
}
