import Foundation

/// The web's AbortController and its signal in one: fires once, from any thread, and calls each listener once.
final class SolveAbort: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false
    private var next = 0
    private var listeners: [Int: @Sendable () -> Void] = [:]

    var aborted: Bool { lock.withLock { fired } }

    func abort() {
        let calls: [@Sendable () -> Void] = lock.withLock {
            if fired { return [] }
            fired = true
            defer { listeners.removeAll() }
            return listeners.sorted { $0.key < $1.key }.map(\.value)
        }
        for call in calls { call() }
    }

    /// Calls `listener` when the signal fires (at once when it has); the result takes the listener away again.
    @discardableResult
    func onAbort(_ listener: @escaping @Sendable () -> Void) -> @Sendable () -> Void {
        let id: Int? = lock.withLock {
            if fired { return nil }
            next += 1
            listeners[next] = listener
            return next
        }
        guard let id else {
            listener()
            return {}
        }
        return { [weak self] in
            guard let self else { return }
            self.lock.withLock { _ = self.listeners.removeValue(forKey: id) }
        }
    }
}

/// What a session waits with; tests drive it by hand.
@MainActor struct SolveTimers {
    /// Calls the closure once after `ms`; the result cancels it.
    var after: (_ ms: Double, _ call: @escaping @MainActor () -> Void) -> @MainActor () -> Void

    static let real = SolveTimers { ms, call in
        let task = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(ms))
            if !Task.isCancelled { call() }
        }
        return { task.cancel() }
    }
}

extension SolveAbort {
    /// What `work` gives, or SolveError(.aborted) as soon as the signal fires, whichever comes first. `work` starts
    /// before this returns to the run loop, and its task is cancelled by the signal; a late outcome is dropped.
    @MainActor func race<T: Sendable>(_ message: String, _ work: @escaping @MainActor () async throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { (waiting: CheckedContinuation<T, any Error>) in
            let gate = Gate(waiting)
            let task = Task.immediate { @MainActor in
                do { gate.settle(.success(try await work())) } catch { gate.settle(.failure(error)) }
            }
            let off = onAbort {
                gate.settle(.failure(SolveError(.aborted, message)))
                task.cancel()
            }
            gate.then(off)
        }
    }

    private final class Gate<T: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var waiting: CheckedContinuation<T, any Error>?
        private var cleanUp: (@Sendable () -> Void)?

        init(_ waiting: CheckedContinuation<T, any Error>) { self.waiting = waiting }

        func settle(_ result: Result<T, any Error>) {
            let (c, clean) = lock.withLock {
                defer { waiting = nil; cleanUp = nil }
                return (waiting, cleanUp)
            }
            clean?()
            c?.resume(with: result)
        }

        /// Runs when the outcome is in, or now when it is.
        func then(_ call: @escaping @Sendable () -> Void) {
            let now = lock.withLock {
                if waiting == nil { return true }
                cleanUp = call
                return false
            }
            if now { call() }
        }
    }
}

/// Resolves once `isFree()`, or when the signal fires. Polls on a timer (never from a store notification): by the time
/// a timer runs, a gesture or the text editor has finished its own commit or rollback.
@MainActor func solveUntilFree(_ signal: SolveAbort, every ms: Double, _ timers: SolveTimers, _ isFree: @escaping @MainActor () -> Bool) async {
    if signal.aborted { return }
    await withCheckedContinuation { SolvePoll($0, ms, timers, isFree).start(signal) }
}

@MainActor private final class SolvePoll {
    private var waiting: CheckedContinuation<Void, Never>?
    private let ms: Double
    private let timers: SolveTimers
    private let isFree: @MainActor () -> Bool
    private var cancelTimer: (@MainActor () -> Void)?
    private var off: (@Sendable () -> Void)?

    init(_ waiting: CheckedContinuation<Void, Never>, _ ms: Double, _ timers: SolveTimers, _ isFree: @escaping @MainActor () -> Bool) {
        self.waiting = waiting
        self.ms = ms
        self.timers = timers
        self.isFree = isFree
    }

    func start(_ signal: SolveAbort) {
        arm()
        off = signal.onAbort { [self] in
            if Thread.isMainThread { MainActor.assumeIsolated { done() } } else { Task { @MainActor in self.done() } }
        }
    }

    private func arm() {
        cancelTimer = timers.after(ms) { [self] in if isFree() { done() } else { arm() } }
    }

    private func done() {
        cancelTimer?()
        cancelTimer = nil
        off?()
        off = nil
        waiting?.resume()
        waiting = nil
    }
}
