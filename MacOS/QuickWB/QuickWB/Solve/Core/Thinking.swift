import Foundation
import Observation

/// 'none': nothing to show. 'live': a solve is streaming into it. 'done': kept until the next solve or dismissal.
enum ThinkingStatus: String, Sendable { case none, live, done }

/// src/solve/thinking.ts: the model's thinking summary for the latest solve: written by the solve session as it
/// streams, shown by ThinkingPanel. It is not part of the board; ThinkingBoard copies it there when the user asks.
/// One per board (`ThinkingLog.of(app)`).
@MainActor @Observable final class ThinkingLog {
    /// Longest summary that is kept (a summary is far shorter; this bounds a runaway one). UTF-16 units.
    static let thinkingMaxChars = 60_000

    private(set) var status = ThinkingStatus.none
    private(set) var text = ""
    /// Where on the board it belongs (the question and its answer), once 'done'.
    private(set) var anchor: Rect?
    @ObservationIgnored private var length = 0
    @ObservationIgnored private var full = false
    @ObservationIgnored private let listeners = Listeners()

    init() {}

    /// The one that belongs to `board` (its BoardApp); it lives as long as the board does.
    static func of(_ board: AnyObject) -> ThinkingLog { PerBoard.value(board, &key) { ThinkingLog() } }
    private static var key: UInt8 = 0

    /// A solve starts: drop the previous summary.
    func begin() { set(.live) }

    func append(_ delta: String) {
        if status != .live || full || delta.isEmpty { return }
        let added = delta.utf16.count
        if length + added > Self.thinkingMaxChars {
            text += SolveText.cut(delta, Self.thinkingMaxChars - length) + "…"
            full = true
        } else {
            text += delta
        }
        length += added
        listeners.call()
    }

    func finish(_ anchor: Rect) {
        if status == .none { return }
        status = .done
        self.anchor = anchor
        listeners.call()
    }

    func clear() { if status != .none { set(.none) } }

    /// Returns an unsubscribe function.
    func subscribe(_ listener: @escaping @MainActor () -> Void) -> @MainActor () -> Void { listeners.add(listener) }

    private func set(_ status: ThinkingStatus) {
        self.status = status
        text = ""
        length = 0
        anchor = nil
        full = false
        listeners.call()
    }
}

/// src/solve/thinkingboard.ts: "Add to board" in the thinking panel: the summary as a text block next to its answer.
enum ThinkingBoard {
    static let heading = "Model’s thinking (summary)"
    /// A board text, not a document: a longer summary is cut here.
    static let maxBoardChars = 8000

    private static let reBold = SolveText.regex(#"\*\*([^*\n]+)\*\*"#)
    private static let reHeading = SolveText.regex(#"(?<![^\n\r\u2028\u2029])#{1,6} +"#)

    /// Markdown emphasis and headings mean nothing in a text element, or in the panel.
    static func stripMarkdown(_ text: String) -> String { SolveText.replace(reHeading, SolveText.replace(reBold, text, "$1"), "") }

    /// The summary as it goes onto the board.
    static func plainThinking(_ text: String) -> String {
        let plain = SolveText.trim(stripMarkdown(text))
        return plain.utf16.count <= maxBoardChars ? plain : SolveText.trimEnd(SolveText.cut(plain, maxBoardChars)) + "…"
    }

    /// Returns false when there is nothing to add (or the board cannot take it now). `isBusy`: a gesture is running;
    /// `visibleArea` and `revealBlock` are the solve session's.
    @MainActor static func addThinkingToBoard(
        _ store: Store, _ log: ThinkingLog, isBusy: Bool, visibleArea: (Store) -> Rect, revealBlock: (Store, _ question: Rect, _ block: Rect) -> Void
    ) -> Bool {
        let body = plainThinking(log.text)
        if body.isEmpty || store.mode != .board || isBusy || store.editingId != nil { return false }
        let anchor = log.anchor ?? visibleArea(store)
        let block = SolveLayout.layoutNote(heading, body, anchor, store.elements, store.camera.z)
        if block.elements.isEmpty { return false }
        // As for an answer: only the select tool holds a selection, and a locked solve tool stays.
        let select = store.tool == .select || (store.tool == .solve && !store.toolLocked)
        if select { store.setTool(.select) }
        store.addElements(block.elements, select: select)
        store.commit()
        revealBlock(store, anchor, block.bounds)
        return true
    }
}
