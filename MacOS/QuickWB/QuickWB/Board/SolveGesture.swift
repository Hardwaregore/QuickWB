import Foundation

/// The solve tool's gesture (src/tools/solve.ts): drag a highlight over the question.
///
///  - While dragging, store.solve is the highlight ('selecting') once the pointer has moved minPx from the press.
///  - Release: a highlight smaller than minPx on either side is cleared, with a hint. With nothing typed in the solve
///    card, the area stays as the selection ('ready') and the card asks for the question. With a question typed, unless
///    the tool is kept active, the select tool comes back, then the solve session takes over (it owns store.solve).
///  - cancel clears the highlight, only while the drag is still running: after the release it belongs to the session.
///  - Never touches a 'working' highlight.
@MainActor final class SolveGesture: Gesture {
    static let minPx = 8.0
    private static let stillSolving = "Still solving the previous question."

    private let app: BoardApp
    private let store: Store
    private let question: SolveQuestion
    private let start: PointerSample
    private var active = false
    private var ended = false
    /// The highlight as last drawn by this gesture.
    private var rect: Rect?

    /// Nil while a question is being solved.
    init?(_ ctx: ToolContext, _ p: PointerSample) {
        app = ctx.app
        store = ctx.store
        question = SolveQuestion.of(ctx.app)
        start = p
        if store.solve?.phase == .working {
            app.toast(Self.stillSolving)
            return nil
        }
    }

    private func clear() {
        guard store.solve?.phase == .selecting else { return }
        // Back to the selection the gesture drew over, if there was one.
        store.setSolve(question.pendingSelection.map { SolveState(rect: $0, phase: .ready) })
    }

    func move(_ s: PointerSample) {
        if !active, Geometry.distance(s.screen, start.screen) < Self.minPx { return }
        active = true
        let next = Geometry.rectFromPoints(start.world, s.world)
        guard next.x.isFinite, next.y.isFinite, next.w.isFinite, next.h.isFinite, store.solve?.phase != .working else { return }
        rect = next
        store.setSolve(SolveState(rect: next, phase: .selecting))
    }

    func up(_ s: PointerSample) {
        move(s)
        ended = true
        if store.solve?.phase == .working { return app.toast(Self.stillSolving) }
        // Measured on the highlight itself (not the pointer travel) so zooming or panning mid-drag counts.
        let z = store.camera.z
        guard let rect, rect.w * z >= Self.minPx, rect.h * z >= Self.minPx else {
            clear()
            return app.toast("Drag over the board to select an area.")
        }
        // Nothing typed yet: keep the selection and let the card ask for the question.
        if question.questionDraft.allSatisfy(\.isWhitespace) {
            question.setPendingSelection(rect)
            store.setSolve(SolveState(rect: rect, phase: .ready))
            return
        }
        question.setPendingSelection(nil)
        // Before the hand-over: a tool change cancels the running gesture, and from solveRegion on the highlight is the
        // session's to keep or clear.
        if !store.toolLocked { store.setTool(.select) }
        question.armQuestion()
        app.actions.solveRegion(rect)
    }

    func cancel() {
        if ended { return }
        ended = true
        clear()
    }

    var cursor: BoardCursor? { .init(.crosshair) }
}
