import CoreGraphics
import Foundation
import XCTest
@testable import QuickWB

/// A result a test hands out when it wants to.
@MainActor final class SolveDeferred<T: Sendable> {
    private var outcome: Result<T, any Error>?
    private var waiting: [CheckedContinuation<T, any Error>] = []

    func settle(_ result: Result<T, any Error>) {
        guard outcome == nil else { return }
        outcome = result
        for w in waiting { w.resume(with: result) }
        waiting = []
    }

    func resolve(_ value: T) { settle(.success(value)) }
    func reject(_ error: any Error) { settle(.failure(error)) }

    /// Does not end when its task is cancelled: a dependency that ignores the signal.
    func value() async throws -> T {
        if let outcome { return try outcome.get() }
        return try await withCheckedThrowingContinuation { waiting.append($0) }
    }
}

/// Timers a test moves on by hand.
@MainActor final class SolveClock {
    private var now = 0.0
    private var next = 0
    private var pending: [(id: Int, at: Double, call: @MainActor () -> Void)] = []
    var count: Int { pending.count }

    var timers: SolveTimers {
        SolveTimers { [self] ms, call in
            next += 1
            let id = next
            pending.append((id, now + ms, call))
            return { self.pending.removeAll { $0.id == id } }
        }
    }

    func advance(_ ms: Double) async {
        let end = now + ms
        while let due = pending.filter({ $0.at <= end }).min(by: { ($0.at, $0.id) < ($1.at, $1.id) }) {
            now = due.at
            pending.removeAll { $0.id == due.id }
            due.call()
            await SolveBoardHarness.flush()
        }
        now = end
    }
}

@MainActor final class SolveFakeTools: ToolsApi {
    var busy = false
    func cancelGesture() -> Bool { false }
    func isBusy() -> Bool { busy }
    func pointerWorld() -> Point? { nil }
}

/// A board with one question ('q') on it, in a window nobody sees.
@MainActor final class SolveBoardHarness {
    let window: WindowModel
    let app: BoardApp
    let tools = SolveFakeTools()
    let clock = SolveClock()
    var store: Store { app.store }

    init() {
        ShellTestSupport.prepare()
        window = WindowModel(route: .home)
        app = BoardApp(window: window)
        app.tools = tools
        window.board = app
        store.setViewport(Viewport(w: 1000, h: 800))
        store.addElements([Self.box("q", 20, 20, 120, 40, "2x + 3 = 11")])
        store.commit()
    }

    static func box(_ id: String, _ x: Double, _ y: Double, _ w: Double = 100, _ h: Double = 50, _ text: String = "") -> WBElement {
        Elements.createShape(.rect, Rect(x: x, y: y, w: w, h: h), Elements.defaultPrefs()).with {
            $0.id = id
            $0.content = .shape(.rect, text: text)
        }
    }

    var ids: [String] { store.elements.map(\.id) }
    /// "message" or "! message" for an error.
    var toasts: [String] { window.toasts.map { $0.kind == .error ? "! \($0.message)" : $0.message } }

    /// Let everything that can go on go on (no timers involved).
    static func flush() async { for _ in 0..<60 { await Task.yield() } }
}
