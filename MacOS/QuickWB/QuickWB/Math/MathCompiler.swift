import Foundation
import JavaScriptCore
import os

/// The JavaScript side of MathEngine. The context lives on a thread of its own: one formula at a time, and
/// enough stack for deeply nested ones (JavaScriptCore throws a RangeError when it runs out, but only the
/// 512 KB of an ordinary background thread would make that happen earlier than in a browser).
final class MathCompiler: @unchecked Sendable {
    private static let stackSize = 16 << 20
    private static let cacheLimit = 500
    /// Different glyph outlines kept parsed.
    private static let glyphLimit = 2000

    /// Used on the engine's thread only.
    private var function: JSValue?
    private let glyphs = BoundedCache<String, MathOutline>(limit: MathCompiler.glyphLimit)

    private let queue = Jobs()
    private let cache = BoundedCache<Key, MathEngine.Typeset>(limit: MathCompiler.cacheLimit)

    private static let one = OSAllocatedUnfairLock<MathCompiler?>(uncheckedState: nil)

    /// The app's compiler, made on first use; nil when the bundle cannot be read (then the next call tries again).
    static func shared() -> MathCompiler? {
        one.withLockUnchecked { known in
            if let known { return known }
            guard let source = AppResources.string("mathjax-bundle.js"), let made = MathCompiler(source: source) else {
                NSLog("The math engine could not be loaded")
                return nil
            }
            known = made
            return made
        }
    }

    init?(source: String) {
        let queue = queue
        let thread = Thread { queue.run() }
        thread.name = "QuickWB math"
        thread.stackSize = Self.stackSize
        // Drawing waits for it.
        thread.qualityOfService = .userInteractive
        thread.start()
        let ok = queue.sync { [unowned self] in
            guard let context = JSContext() else { return false }
            context.name = "MathJax"
            context.evaluateScript(source)
            guard context.exception == nil, let f = context.objectForKeyedSubscript("quickwbTypeset"), f.isObject else { return false }
            function = f
            return true
        }
        if !ok {
            queue.close()
            return nil
        }
    }

    deinit { queue.close() }

    func typeset(_ tex: String, _ display: Bool) -> MathEngine.Typeset {
        let key = Key(tex, display)
        if let hit = cache[key] { return hit }
        return queue.sync { [self] in
            // Another thread may have asked for it in the meantime.
            if let hit = cache[key] { return hit }
            let result = autoreleasepool { compile(tex, display) }
            cache[key] = result
            return result
        }
    }

    private func compile(_ tex: String, _ display: Bool) -> MathEngine.Typeset {
        guard let function, let context = function.context else { return .error("Could not typeset this formula") }
        context.exception = nil
        let answer = function.call(withArguments: [tex, display])
        guard context.exception == nil, let answer, answer.isString, let json = answer.toString(), let v = try? JSONValue(parsing: json)
        else {
            context.exception = nil
            return .error("Formula is too complex")
        }
        let steps = v["steps"]?.doubleValue.flatMap { Int(exactly: $0) } ?? 0
        if let message = v["error"]?.stringValue { return .error(message, steps: steps) }
        guard let g = v["graphic"], let graphic = MathGraphic.decode(g, outline: glyph) else { return .error("Could not typeset this formula") }
        return .graphic(graphic, steps: steps)
    }

    private func glyph(_ d: String) -> MathOutline {
        if let known = glyphs[d] { return known }
        let made = MathOutline(d)
        glyphs[d] = made
        return made
    }

    /// Exactly the source: Swift strings that differ only in normalisation are equal, formulas are not.
    private struct Key: Hashable {
        let bytes: [UInt8]
        init(_ tex: String, _ display: Bool) { bytes = [display ? 0x44 : 0x49] + Array(tex.utf8) }
    }

    /// The work of the engine's thread, one job at a time.
    private final class Jobs: @unchecked Sendable {
        private let condition = NSCondition()
        private var jobs: [() -> Void] = []
        private var closed = false

        func run() {
            while true {
                condition.lock()
                while jobs.isEmpty && !closed { condition.wait() }
                guard !jobs.isEmpty else { return condition.unlock() }
                let job = jobs.removeFirst()
                condition.unlock()
                autoreleasepool { job() }
            }
        }

        func sync<T>(_ work: @escaping () -> T) -> T {
            let done = DispatchSemaphore(value: 0)
            var result: T?
            condition.lock()
            jobs.append {
                result = work()
                done.signal()
            }
            condition.signal()
            condition.unlock()
            done.wait()
            return result!
        }

        func close() {
            condition.lock()
            closed = true
            condition.signal()
            condition.unlock()
        }
    }
}
