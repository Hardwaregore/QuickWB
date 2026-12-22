import Foundation

/// Timers that a test can drive.
@MainActor
protocol LiveTimers: AnyObject {
    func setTimeout(_ fn: @escaping @MainActor () -> Void, _ ms: Double) -> Int
    func clearTimeout(_ handle: Int)
}

/// Timers on the main queue: they also fire while a menu, a modal session or a drag has the run loop.
@MainActor
final class SystemTimers: LiveTimers {
    nonisolated static let shared = SystemTimers()
    private var waiting: [Int: DispatchWorkItem] = [:]
    private var last = 0

    func setTimeout(_ fn: @escaping @MainActor () -> Void, _ ms: Double) -> Int {
        last += 1
        let id = last
        let item = DispatchWorkItem {
            MainActor.assumeIsolated {
                guard SystemTimers.shared.waiting.removeValue(forKey: id) != nil else { return }
                fn()
            }
        }
        waiting[id] = item
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, ms) / 1000, execute: item)
        return id
    }

    func clearTimeout(_ handle: Int) { waiting.removeValue(forKey: handle)?.cancel() }
    private nonisolated init() {}

    /// Milliseconds that never jump (Date.now() of the web client, which only measures spans with it).
    nonisolated static func now() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
}
