import Foundation
import Synchronization

/// One holder at a time, among the windows of this process and any other copy of the app (the web app's Web Locks).
/// Released by `release()`, or when it goes away.
final class LocalLock: Sendable {
    let name: String
    private let table: LocalLocks
    private let file: Mutex<Int32?>

    fileprivate init(_ name: String, _ file: Int32, _ table: LocalLocks) {
        self.name = name
        self.table = table
        self.file = Mutex(file)
    }

    func release() {
        guard let fd = file.withLock({ fd -> Int32? in defer { fd = nil }; return fd }) else { return }
        // Closing the file gives up its flock.
        close(fd)
        table.released(name)
    }

    deinit { release() }
}

/// The locks of a folder of boards: a file each, held with flock(2), which the system gives up when a process ends
/// however it ends.
final class LocalLocks: Sendable {
    private struct State {
        var held: Set<String> = []
        var waiting: [String: [Int: CheckedContinuation<Void, Never>]] = [:]
        var last = 0
    }

    private let folder: URL
    private let state = Mutex(State())
    /// How often a lock that another process holds is tried again.
    private static let retry = Duration.seconds(1)

    init(_ folder: URL) { self.folder = folder }

    private func file(_ name: String) -> URL { folder.appending(path: LocalDatabase.fileKey(name) + ".lock", directoryHint: .notDirectory) }

    /// The lock if it is free right now, else nil.
    func tryLock(_ name: String) -> LocalLock? {
        guard state.withLock({ $0.held.insert(name).inserted }) else { return nil }
        let fd = open(file(name).path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        if fd >= 0, flock(fd, LOCK_EX | LOCK_NB) == 0 { return LocalLock(name, fd, self) }
        if fd >= 0 { close(fd) }
        released(name)
        return nil
    }

    /// Waits for the lock. Throws only when the task is cancelled.
    func request(_ name: String) async throws -> LocalLock {
        while true {
            try Task.checkCancellation()
            if let lock = tryLock(name) { return lock }
            if state.withLock({ $0.held.contains(name) }) {
                await turn(name)
            } else {
                try await Task.sleep(for: Self.retry)
            }
        }
    }

    /// Whether anybody holds a lock whose name starts with `prefix`.
    func anyHeld(_ prefix: String, among names: some Sequence<String>) -> Bool {
        if state.withLock({ $0.held.contains { $0.hasPrefix(prefix) } }) { return true }
        // Another process: its locks can only be tried.
        for name in names where FileManager.default.fileExists(atPath: file(name).path) {
            guard let lock = tryLock(name) else { return true }
            lock.release()
        }
        return false
    }

    fileprivate func released(_ name: String) {
        let waiting = state.withLock { s -> [CheckedContinuation<Void, Never>] in
            s.held.remove(name)
            return s.waiting.removeValue(forKey: name).map { Array($0.values) } ?? []
        }
        for k in waiting { k.resume() }
    }

    /// Until the holder in this process lets go, or the task is cancelled.
    private func turn(_ name: String) async {
        let id = state.withLock { s -> Int in s.last += 1; return s.last }
        await withTaskCancellationHandler {
            await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
                let now = state.withLock { s -> Bool in
                    if !s.held.contains(name) || Task.isCancelled { return true }
                    s.waiting[name, default: [:]][id] = k
                    return false
                }
                if now { k.resume() }
            }
        } onCancel: {
            state.withLock { $0.waiting[name]?.removeValue(forKey: id) }?.resume()
        }
    }
}
