import Foundation
import os

/// Loading and caching around the math engine (src/math/engine.ts + mathjax.ts): the web app's own compiler
/// (Resources/mathjax-bundle.js) in JavaScriptCore, so a formula has the same size and glyphs everywhere.
/// Until it is loaded, typeset() answers nil and callers show the source.
///
/// Everything here may be called from any thread. The engine becomes ready ON THE MAIN THREAD, so code there
/// never sees mathReady() turn true between a test and an onMathReady().
enum MathEngine {
    enum Typeset: Sendable {
        /// `steps`: the work it took (src/math/budget.ts).
        case graphic(MathGraphic, steps: Int = 0)
        case error(String, steps: Int = 0)

        var graphic: MathGraphic? { if case .graphic(let g, _) = self { return g } else { return nil } }
        var error: String? { if case .error(let e, _) = self { return e } else { return nil } }
        var steps: Int { switch self { case .graphic(_, let steps), .error(_, let steps): return steps } }
    }

    static func mathReady() -> Bool { state.withLock { $0.compiler != nil } }

    /// Changes once, when the engine arrives: layouts computed before are stale.
    static func mathGeneration() -> Int { state.withLock { $0.generation } }

    /// Called on the main thread once the engine is ready (not at all if it already is). Returns an unsubscribe function.
    @discardableResult
    static func onMathReady(_ listener: @escaping @MainActor @Sendable () -> Void) -> @Sendable () -> Void {
        let id = state.withLock { s in
            s.nextListener += 1
            s.listeners.append((s.nextListener, listener))
            return s.nextListener
        }
        return { state.withLock { s in s.listeners.removeAll { $0.id == id } } }
    }

    /// Loads the engine (once). false when it cannot be loaded; a later call tries again.
    @discardableResult
    static func loadMath() async -> Bool {
        await withCheckedContinuation { done in load { done.resume(returning: $0) } }
    }

    /// Starts loading, for launch: nothing waits for it.
    static func preload() { load { _ in } }

    /// Loads the engine before returning (some 60 ms, once): tests, and work that cannot wait for a callback.
    @discardableResult
    static func loadMathNow() -> Bool {
        if mathReady() { return true }
        guard let compiler = MathCompiler.shared() else { return false }
        publish(compiler)
        return true
    }

    /// nil until the engine is loaded.
    static func typeset(_ tex: String, _ display: Bool) -> Typeset? {
        guard let compiler = state.withLock({ $0.compiler }) else { return nil }
        if tex.utf16.count > MathSegments.maxTexLength { return .error("Formula is too long") }
        return compiler.typeset(tex, display)
    }

    /// Back to "not loaded", for tests of that state.
    static func unload() { state.withLock { $0.compiler = nil } }

    // MARK: -

    private struct State {
        var compiler: MathCompiler?
        var generation = 0
        var listeners: [(id: Int, run: @MainActor @Sendable () -> Void)] = []
        var nextListener = 0
    }
    private static let state = OSAllocatedUnfairLock(uncheckedState: State())

    private static func load(_ done: @escaping @Sendable (Bool) -> Void) {
        if mathReady() { return done(true) }
        DispatchQueue.global(qos: .userInitiated).async {
            let compiler = MathCompiler.shared()
            DispatchQueue.main.async {
                if let compiler { publish(compiler) }
                done(compiler != nil)
            }
        }
    }

    private static func publish(_ compiler: MathCompiler) {
        let first = state.withLock { s in
            if s.compiler != nil { return false }
            s.compiler = compiler
            s.generation += 1
            return true
        }
        guard first else { return }
        let notify: @MainActor @Sendable () -> Void = {
            for listener in state.withLock({ $0.listeners }) { listener.run() }
        }
        if Thread.isMainThread { MainActor.assumeIsolated(notify) } else { DispatchQueue.main.async(execute: notify) }
    }
}
