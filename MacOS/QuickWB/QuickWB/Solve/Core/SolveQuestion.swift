import Foundation
import Observation
import ObjectiveC

/// src/solve/question.ts: the question the user types for the solver ("What is the slope here?"). The solve bar edits
/// the draft; the solve tool arms it for the region it hands over, and Enter in the field asks it on its own.
///
/// One per board (`SolveQuestion.of(app)`): several boards may be open here, where the web app has one per page.
@MainActor @Observable final class SolveQuestion {
    /// What is typed in the field.
    private(set) var questionDraft = ""
    /// The area chosen for the next question (world units), or nil: then the question is about what is in view.
    private(set) var pendingSelection: Rect?
    @ObservationIgnored private var armed = ""
    @ObservationIgnored private let listeners = Listeners()
    @ObservationIgnored private var asker: ((String) -> Void)?

    /// The one that belongs to `board` (its BoardApp); it lives as long as the board does.
    static func of(_ board: AnyObject) -> SolveQuestion { PerBoard.value(board, &key) { SolveQuestion() } }
    private static var key: UInt8 = 0

    func setPendingSelection(_ rect: Rect?) {
        if rect == pendingSelection { return }
        pendingSelection = rect
        listeners.call()
    }

    func setQuestionDraft(_ value: String) {
        let next = SolveText.cut(value, SolveTypes.questionMaxChars)
        if SolveText.same(next, questionDraft) { return }
        questionDraft = next
        listeners.call()
    }

    /// Called when the draft or the pending selection changes. Returns an unsubscribe function.
    func subscribeQuestion(_ listener: @escaping @MainActor () -> Void) -> @MainActor () -> Void { listeners.add(listener) }

    /// The draft goes with the region that is about to be solved (called by the solve tool).
    func armQuestion() { armed = SolveText.trim(questionDraft) }

    /// The armed question, once ('' when there is none).
    func takeArmedQuestion() -> String {
        defer { armed = "" }
        return armed
    }

    /// `question` was answered: empty the field, unless something else has been typed since.
    func settleQuestion(_ question: String) {
        if !question.isEmpty && SolveText.same(SolveText.trim(questionDraft), question) { setQuestionDraft("") }
    }

    /// The solve session registers how to ask a question that has no region.
    func registerAsker(_ ask: @escaping (String) -> Void) { asker = ask }

    func askQuestion(_ question: String) { asker?(question) }
}

/// Listeners in the order they were added; one that unsubscribes while they are called is still called this time.
@MainActor final class Listeners {
    private var all: [(id: Int, call: @MainActor () -> Void)] = []
    private var next = 0

    func add(_ listener: @escaping @MainActor () -> Void) -> @MainActor () -> Void {
        next += 1
        let id = next
        all.append((id, listener))
        return { [weak self] in self?.all.removeAll { $0.id == id } }
    }

    func call() { for listener in all { listener.call() } }
}

/// Values that belong to an object without it knowing of them (the web app's WeakMap).
@MainActor enum PerBoard {
    static func value<T: AnyObject>(_ owner: AnyObject, _ key: UnsafeRawPointer, _ make: () -> T) -> T {
        if let known = objc_getAssociatedObject(owner, key) as? T { return known }
        let made = make()
        objc_setAssociatedObject(owner, key, made, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return made
    }
}
