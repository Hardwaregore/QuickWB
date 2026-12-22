import AppKit
import Observation

/// What a board kept on the server does around its engine, whoever has it open (the parts src/account/signedin.ts and
/// src/collab/guestboard.ts have in common): waiting for a good moment to ask something, saving before the board is left,
/// saving when the app goes out of sight and reconnecting when the Mac wakes up or the network changes.
@MainActor class BoardSession {
    let app: BoardApp
    let window: WindowModel
    var store: Store { app.store }
    /// Saves the board to a file the user picks; false when they did not.
    let saveToFile: @MainActor () async -> Bool
    let timers: any LiveTimers
    private let watch: ConnectionWatch
    /// The board was left, or thrown away on purpose: nothing more is asked or said.
    private(set) var disposed = false
    private var stops: [@MainActor () -> Void] = []

    static let idlePollMs = 400.0
    static let busyDelayMs = 250.0
    /// Failures that were said already.
    private var announced = ""

    init(_ app: BoardApp, saveToFile: @escaping @MainActor () async -> Bool, timers: any LiveTimers, watch: ConnectionWatch) {
        self.app = app
        window = app.window
        self.saveToFile = saveToFile
        self.timers = timers
        self.watch = watch
        stops.append(watch.listen { [weak self] in self?.connection($0) })
    }

    /// The engine of the moment.
    var saver: any BoardSaver { fatalError("a subclass has one") }
    var live: LiveBoard? { nil }

    /// Without any network there is no use in waiting for the server (unless it runs on this Mac).
    func isOffline(_ server: URL?) -> Bool {
        let host = server?.host() ?? ""
        return !watch.online && !["localhost", "127.0.0.1", "::1", "[::1]"].contains(host) && !host.hasSuffix(".localhost")
    }

    /// Once the tools are there: the others see where this person's mouse or pen is, also while it only hovers.
    func reportPointer(of tools: ToolController) {
        let stop = tools.onPointerMove { [weak self] in self?.live?.pointerMoved($0) }
        stopLater { stop() }
    }

    func stopLater(_ stop: @escaping @MainActor () -> Void) { stops.append(stop) }

    /// Runs `body` once no gesture, text edit or dialog would be interrupted by it (and `ready` agrees).
    func whenIdle(_ ready: @escaping @MainActor () -> Bool = { true }, _ body: @escaping @MainActor () -> Void) {
        if disposed { return }
        if ready(), app.tools?.isBusy() != true, store.editingId == nil, !window.hasModal { return body() }
        _ = timers.setTimeout({ [weak self] in self?.whenIdle(ready, body) }, Self.idlePollMs)
    }

    func pause(_ ms: Double) async { await withCheckedContinuation { done in _ = timers.setTimeout({ done.resume() }, ms) } }

    func waitForIdle() async {
        while !disposed, app.tools?.isBusy() == true || store.editingId != nil || window.hasModal { await pause(Self.idlePollMs) }
    }

    /// A failure is said once.
    func announce(_ status: SyncStatus, _ message: String) {
        guard status == .toolarge || status == .failed, !message.isEmpty, message != announced else { return }
        announced = message
        app.toast(message, .error)
    }

    // MARK: saving

    func flushNow() { Task { await saver.flush() } }

    private func connection(_ event: ConnectionWatch.Event) {
        if disposed { return }
        if event == .back {
            // The stream may be dead without having ended.
            if let live { live.reconnect() } else if saver.status == .retrying { saver.resume() }
        }
        flushNow()
    }

    /// Asks before changes that could not be saved are lost.
    func confirmLoss() async -> Bool {
        await window.confirm(
            title: "Some changes are not saved", message: "\(saver.message.isEmpty ? "The server does not have them." : saver.message) If you continue they are lost.",
            confirmLabel: "Lose changes", danger: true)
    }

    /// Runs `work`, behind a dialog when it takes longer than a moment (a sheet that only flashes is worse than none).
    func busy<T>(_ title: String, _ work: () async -> T) async -> T {
        var dialog: ModalHandle?
        let timer = timers.setTimeout({ [window] in dialog = window.busy(title) }, Self.busyDelayMs)
        defer {
            timers.clearTimeout(timer)
            dialog?.close()
        }
        return await work()
    }

    // MARK: what is lost is offered as a file

    private var goneShown = false

    /// Access ended. `home`: what the way out is called. True when the board is to be left now. No answer (Escape, or the app
    /// quits, which asks about the changes itself) leaves it on screen, view only; a press on its status asks again.
    func offerGone(_ message: String, home: String) async -> Bool {
        if goneShown || disposed { return false }
        goneShown = true
        defer { goneShown = false }
        let rest = saver.unsaved ? "Your latest changes could not be saved: save a copy to a file to keep them." : "You can save a copy to a file before you go."
        while !disposed {
            guard let file = await window.choice(
                title: "This board is not available any more", message: "\(message) \(rest)",
                choices: [Choice(true, "Save to a file"), Choice(false, home, .primary)]) else { return false }
            // Not saved after all: ask again rather than lose it.
            if !file { break }
            if await saveToFile() { break }
        }
        return !disposed
    }

    /// An editor was made a viewer with unsaved work on the board.
    func offerLostEdits(_ message: String) async {
        await waitForIdle()
        var saved = false
        while !saved, !disposed {
            saved = true
            await window.lostEditsDialog(message) { [self] in
                // Closed because the board was left: that was asked about already.
                if !disposed { saved = await saveToFile() }
            }
        }
    }

    // MARK: the end

    func dispose() {
        if disposed { return }
        disposed = true
        for stop in stops { stop() }
        stops = []
    }
}
