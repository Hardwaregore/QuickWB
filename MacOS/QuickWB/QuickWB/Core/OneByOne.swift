import os

/// For work whose result is kept and that several threads want at the same time, as the bands of a frame do: one of them does
/// it and the others wait, instead of each for itself. `work` looks first if it is done, and must not come back here.
struct OneByOne: Sendable {
    private let locks = (0..<32).map { _ in OSAllocatedUnfairLock() }

    /// `key`: the same for the same work. Now and then two different ones wait for each other as well.
    func with<T>(_ key: Int, _ work: () -> T) -> T {
        locks[Int(UInt(bitPattern: key) % 32)].withLockUnchecked(work)
    }
}
