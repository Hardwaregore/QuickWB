import AppKit
import SwiftUI

/// The state of the Solve card under the toolbar (the logic of src/ui/solvebar.ts).
///
/// While the Solve tool is active and nothing is being solved: a question field, "Add selection" (an area picked by dragging, or
/// what was selected when the tool was chosen; shown as a removable "Selection" while there is one), the quick settings and Send.
/// Send / Return asks: about the selection when there is one (with or without a question), else about what is in view (a question is
/// needed). Escape empties the field, then drops the selection, then leaves the field.
///
/// While a solve runs: its message and Cancel. While there is a thinking summary: "Show thinking" and, once the solve is over, a
/// button that dismisses it. The summary also goes by itself: 10 s after the solve, or 2 s after the panel was closed, unless the
/// panel is open or the card is under the mouse or has keyboard focus.
@MainActor @Observable final class SolveBarModel {
    nonisolated static let solveQuestionLabel = "Ask a question"
    nonisolated static let workingFallback = "Solving…"
    /// How long a finished thinking summary is offered: untouched, and once the panel was closed.
    nonisolated static let thinkingIdleMs = 10_000.0
    nonisolated static let thinkingClosedMs = 2_000.0

    let app: BoardApp
    let question: SolveQuestion
    let thinking: ThinkingLog
    let panel: ThinkingPanelModel
    /// Goes up when the question field should take the keyboard.
    private(set) var focusRequests = 0
    /// The request the field has answered: one that comes up again later leaves the keyboard where it is.
    @ObservationIgnored private(set) var focusAnswered = 0

    @ObservationIgnored var hovered = false { didSet { if hovered != oldValue { arm() } } }
    /// Something in the card has the keyboard.
    @ObservationIgnored var focused = false { didSet { if focused != oldValue { arm() } } }

    @ObservationIgnored private let timers: SolveTimers
    @ObservationIgnored private var stopExpiry: (@MainActor () -> Void)?
    @ObservationIgnored private var expiryDelay = thinkingIdleMs
    @ObservationIgnored private var expiryState: (ThinkingStatus, Bool) = (.none, false)
    @ObservationIgnored private var heldSelection: Rect?
    @ObservationIgnored private var announced = ""
    @ObservationIgnored private var unsubscribe: [@MainActor () -> Void] = []
    @ObservationIgnored private var dialog: ModalHandle?

    init(_ app: BoardApp, timers: SolveTimers? = nil) {
        self.app = app
        self.timers = timers ?? .real
        question = SolveQuestion.of(app)
        thinking = ThinkingLog.of(app)
        panel = ThinkingPanelModel(app, thinking)
        panel.onChange = { [weak self] in self?.sync() }
        panel.onDismiss = { [weak self] in
            self?.expiryDelay = Self.thinkingClosedMs
            self?.arm()
        }
        unsubscribe = [
            question.subscribeQuestion { [weak self] in self?.syncDraft() },
            app.store.subscribe { [weak self] changed in
                guard let self else { return }
                let store = self.app.store
                // Leaving the Solve tool drops a selection nobody is going to ask about.
                if changed.contains(.tool), store.tool != .solve, self.question.pendingSelection != nil, store.solve?.phase != .working {
                    self.question.setPendingSelection(nil)
                }
                if changed.contains(.tool) || changed.contains(.solve) || changed.contains(.mode) { self.sync() }
            },
        ]
        syncDraft()
        sync()
    }

    func dispose() {
        for stop in unsubscribe { stop() }
        unsubscribe = []
        panel.dispose()
        stopExpiry?()
        stopExpiry = nil
        dialog?.close()
    }

    // MARK: What it shows

    private var state: StoreState { app.state }
    var working: Bool { state.solve?.phase == .working }
    var solving: Bool { state.tool == .solve }
    var hasThinking: Bool { thinking.status != .none }
    /// The card is hidden while exporting and when there is nothing to say.
    var isShown: Bool { state.mode != .export && (working || solving || hasThinking) }
    /// Just a status (working, or the thinking toggle): the small pill, not the card with the question.
    var isPill: Bool { working || !solving }
    /// What the running solve is doing.
    var message: String {
        guard working else { return "" }
        let said = SolveText.trim(state.solve?.message ?? "")
        return said.isEmpty ? Self.workingFallback : said
    }
    var hasSelection: Bool { question.pendingSelection != nil }

    /// Why a question cannot be asked here at all (the tool was switched off while it was active), or nil.
    var blocked: String? { app.actions.solveUnavailable() }
    /// There is no key to ask with: what to do about it. The question can still be typed.
    var keyProblem: String? {
        let settings = SolveSettingsStore.loadSolveSettings()
        return KeySources.keySourceOf(settings) == nil ? KeySources.keySourceProblem(settings) ?? SolveSession.Msg.noKey : nil
    }

    // MARK: What the user does

    func send() {
        let asked = SolveText.trim(question.questionDraft)
        let store = app.store
        if let selected = question.pendingSelection {
            // The question (maybe none) goes with the selection.
            question.armQuestion()
            question.setPendingSelection(nil)
            store.setSolve(nil)
            // The field is hidden while the answer is on its way.
            leaveField()
            if !store.toolLocked { store.setTool(.select) }
            return app.actions.solveRegion(selected)
        }
        if asked.isEmpty { return app.toast("Type a question, or drag over the board to add a selection.") }
        leaveField()
        question.askQuestion(asked)
    }

    /// "Add selection", or removing the one there is.
    func pressSelection() {
        if hasSelection {
            question.setPendingSelection(nil)
            focusRequests += 1
            return
        }
        // Nothing is selected while the Solve tool is active, so the area is dragged out on the board.
        leaveField()
        app.toast("Drag over the board to add a selection.")
    }

    /// Escape in the question field.
    func escape() {
        if !question.questionDraft.isEmpty { question.setQuestionDraft("") }
        else if hasSelection { question.setPendingSelection(nil) }
        else { leaveField() }
    }

    /// The question field took the keyboard.
    func answerFocus() { focusAnswered = focusRequests }

    func cancel() { app.actions.cancelSolve() }

    func dismissThinking() {
        thinking.clear()
        // The button is gone with the summary.
        if isShown, !isPill { focusRequests += 1 }
    }

    /// Back to the board, which then takes the keys.
    private func leaveField() {
        guard let window = app.window.nsWindow else { return }
        window.makeFirstResponder(app.canvasView)
    }

    /// The switches that change with every question; the rest of Solve's settings are on the account page.
    func openQuickSettings() {
        if dialog?.isOpen ?? false { return }
        let actions = app.actions!
        dialog = app.window.present("solve-settings", onClosed: { [weak self] in self?.dialog = nil }) { handle in
            SolveQuickSettings(openAccount: { handle.close(); actions.openSolveSettings() }, done: { handle.close() })
        }
    }

    // MARK: Keeping up

    private func syncDraft() {
        let store = app.store
        let selected = question.pendingSelection
        // The selection is drawn on the board, as long as nothing else owns the highlight.
        if let selected {
            if store.solve == nil || store.solve?.phase == .ready { store.setSolve(SolveState(rect: selected, phase: .ready)) }
        } else if store.solve?.phase == .ready {
            store.setSolve(nil)
        }
        // A new selection asks for its question.
        if let selected, selected != heldSelection, store.mode != .export, store.tool == .solve { focusRequests += 1 }
        heldSelection = selected
    }

    private func sync() {
        let store = app.store
        if store.tool != .solve { answerFocus() }
        let isWorking = store.solve?.phase == .working
        let said = isWorking ? SolveText.trim(store.solve?.message ?? "") : ""
        Self.announce(isWorking && said.isEmpty ? Self.workingFallback : said, &announced)

        let shown = store.mode != .export && (isWorking || store.tool == .solve || thinking.status != .none)
        app.chrome.setLeaving(SolveChrome.cardId, !shown)
        let now = (thinking.status, panel.isOpen)
        if now != expiryState {
            expiryState = now
            expiryDelay = Self.thinkingIdleMs
            // A hidden card is not told that the mouse left it.
            if !shown { hovered = false }
            arm()
        }
    }

    /// (Re)start the countdown to dropping the summary, or stop it while it is in use.
    private func arm() {
        stopExpiry?()
        stopExpiry = nil
        if thinking.status != .done || panel.isOpen || hovered || focused { return }
        stopExpiry = timers.after(expiryDelay) { [weak self] in self?.thinking.clear() }
    }

    /// Say `message` to VoiceOver when it is new, without interrupting it.
    static func announce(_ message: String, _ last: inout String) {
        if message == last { return }
        last = message
        if message.isEmpty { return }
        var text = AttributedString(message)
        text.accessibilitySpeechAnnouncementPriority = .low
        AccessibilityNotification.Announcement(text).post()
    }
}
