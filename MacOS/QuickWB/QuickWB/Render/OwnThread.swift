import CryptoKit
import Foundation

/// For what the system does with a file that somebody else made: opening and drawing a PDF, drawing an SVG. It is done in one
/// go that nobody can stop. It may never end (ten forms, each of them ten times in the next), and it may go deeper than the
/// stack of a background thread (a page tree of some thousand levels), which ends the app. So each time it gets a thread of
/// its own, with stack enough, that is waited for only so long. What was given up is not tried again, not even when the file
/// is opened anew: its thread stays busy, and each try would cost another core.
enum OwnThread {
    struct GaveUp: Error {}

    /// The bytes of a file, known again by their hash.
    final class File: @unchecked Sendable {
        let data: Data
        private let lock = NSLock()
        private var known: SHA256Digest?
        init(_ data: Data) { self.data = data }
        fileprivate var digest: SHA256Digest {
            lock.withLock {
                let digest = known ?? SHA256.hash(data: data)
                known = digest
                return digest
            }
        }
    }

    /// An opened document. Letting go of it goes as deep as reading it did, so that has a thread as well.
    final class Kept<Object: AnyObject>: @unchecked Sendable {
        private let held: Unmanaged<Object>
        var object: Object { held.takeUnretainedValue() }
        init(_ object: Object) { held = .passRetained(object) }
        deinit {
            nonisolated(unsafe) let held = held
            OwnThread.thread { held.release() }.start()
        }
    }

    private struct Attempt: Hashable {
        let file: SHA256Digest
        let part: Int
    }

    /// Only the part that is used takes memory. A level of a page tree takes less than a kilobyte.
    private static let stack = 512 << 20
    /// With so many threads that do not come back nothing more is started.
    private static let maxLost = 4

    private static let lock = NSLock()
    // Guarded by `lock`.
    nonisolated(unsafe) private static var hopeless: Set<Attempt> = []
    nonisolated(unsafe) private static var lost = 0

    private static func thread(_ work: @escaping () -> Void) -> Thread {
        let thread = Thread { work() }
        thread.name = "quickwb.own"
        thread.stackSize = stack
        thread.qualityOfService = .userInitiated
        return thread
    }

    /// For work that goes on somewhere else: whether this was given up, and to say so.
    static func isHopeless(_ file: File, _ part: Int) -> Bool {
        !lock.withLock { hopeless.isEmpty } && lock.withLock { hopeless.contains(Attempt(file: file.digest, part: part)) }
    }
    static func giveUp(_ file: File, _ part: Int) {
        let attempt = Attempt(file: file.digest, part: part)
        lock.withLock { _ = hopeless.insert(attempt) }
    }

    /// Does `work`, which uses `part` of the file. Throws GaveUp when that takes longer than `seconds`, now or before.
    static func run<T>(_ file: File, _ part: Int, seconds: Double, _ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { k in start(file, part, seconds, work) { k.resume(with: $0) } }
    }

    /// The same for callers that cannot do anything else meanwhile.
    static func wait<T>(_ file: File, _ part: Int, seconds: Double, _ work: @escaping () throws -> T) throws -> T {
        let done = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var result: Result<T, Error> = .failure(GaveUp())
        start(file, part, seconds, work) {
            result = $0
            done.signal()
        }
        done.wait()
        return try result.get()
    }

    private static func start<T>(_ file: File, _ part: Int, _ seconds: Double, _ work: @escaping () throws -> T, _ answer: @escaping (Result<T, Error>) -> Void) {
        if lock.withLock({ lost >= maxLost }) || isHopeless(file, part) { return answer(.failure(GaveUp())) }
        // Guarded by `lock`; nil once there was an answer.
        nonisolated(unsafe) var waiting: ((Result<T, Error>) -> Void)? = answer
        nonisolated(unsafe) let work = work
        thread {
            let result = Result { try autoreleasepool { try work() } }
            let answer = lock.withLock {
                // (Back after all.)
                if waiting == nil { lost -= 1 }
                defer { waiting = nil }
                return waiting
            }
            answer?(result)
        }.start()
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + seconds) {
            if lock.withLock({ waiting == nil }) { return }
            let attempt = Attempt(file: file.digest, part: part)
            let answer = lock.withLock {
                if waiting != nil {
                    lost += 1
                    hopeless.insert(attempt)
                }
                defer { waiting = nil }
                return waiting
            }
            answer?(.failure(GaveUp()))
        }
    }
}
