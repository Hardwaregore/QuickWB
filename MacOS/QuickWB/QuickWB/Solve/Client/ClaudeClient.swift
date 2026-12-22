import Foundation

/// The events of a streamed reply that anyone listens to.
enum ClaudeEvent: Equatable, Sendable {
    /// A content block of this type began ("thinking", "text", "fallback" ...).
    case blockStart(String)
    case thinkingDelta(String)
}

/// What is read of a finished API message.
struct SolveMessage: Equatable, Sendable {
    struct Block: Equatable, Sendable {
        var type: String
        var text: String?
        init(_ type: String, _ text: String? = nil) { self.type = type; self.text = text }
    }
    var stopReason: String?
    var content: [Block]
    init(stopReason: String? = "end_turn", content: [Block]) { self.stopReason = stopReason; self.content = content }
}

/// Where requests go and the headers that go with them (KeySources.clientOptionsFor). The headers may hold the
/// user's key: never print this.
struct ClaudeOptions: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    var baseURL: URL
    var headers: [String: String]

    var description: String { "ClaudeOptions(\(baseURL.absoluteString))" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["baseURL": baseURL]) }
}

/// The time limits and the waiting of ClaudeClient (milliseconds); tests make them short.
struct ClaudeTiming: Sendable {
    /// Until an attempt is answered.
    var attempt = 10 * 60_000.0
    /// Without anything new in an open stream.
    var idle = 5 * 60_000.0
    var sleep: @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .milliseconds($0)) }
    var random: @Sendable () -> Double = { Double.random(in: 0..<1) }
    /// Since 1970, for a Retry-After that names a date.
    var now: @Sendable () -> Double = { Date().timeIntervalSince1970 * 1000 }
}

/// POST /v1/messages, streamed: `client.beta.messages.stream(params, { signal }).finalMessage()` of the official SDK
/// (@anthropic-ai/sdk 1.20), as far as this app uses it. The same request, retries, time limits and errors.
struct ClaudeClient: Sendable {
    let options: ClaudeOptions
    let transport: any HTTPTransport
    var maxRetries = 2
    var timing = ClaudeTiming()

    static let apiVersion = "2026-10-21"
    static let path = "/v1/messages"
    /// Largest error body that is read.
    private static let errorBytes = 1 << 20

    /// Throws ClaudeError only. `onEvent` is called in order, and never after this has returned.
    func stream(_ params: SolveParams, signal: SolveAbort? = nil, onEvent: @escaping @MainActor (ClaudeEvent) -> Void = { _ in }) async throws -> SolveMessage {
        let work = Task.detached { try await run(params, onEvent) }
        let off = signal?.onAbort { work.cancel() }
        defer { off?() }
        do {
            return try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
        } catch {
            if work.isCancelled { throw ClaudeError.userAbort }
            throw error as? ClaudeError ?? .connection(error)
        }
    }

    // MARK: The request

    func request(_ params: SolveParams, _ body: Data, retry: Int) -> URLRequest {
        let base = options.baseURL.absoluteString
        let address = (base.hasSuffix("/") ? String(base.dropLast()) : base) + Self.path
        var r = URLRequest(url: URL(string: address) ?? options.baseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 24 * 60 * 60)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "accept")
        r.setValue("application/json", forHTTPHeaderField: "content-type")
        r.setValue(Self.apiVersion, forHTTPHeaderField: "anthropic-version")
        r.setValue(String(retry), forHTTPHeaderField: "x-stainless-retry-count")
        r.setValue(String(Int(timing.attempt / 1000)), forHTTPHeaderField: "x-stainless-timeout")
        if !params.betas.isEmpty { r.setValue(params.betas.joined(separator: ","), forHTTPHeaderField: "anthropic-beta") }
        for (name, value) in options.headers { r.setValue(value, forHTTPHeaderField: name) }
        r.httpBody = body
        return r
    }

    // MARK: Attempts

    private func run(_ params: SolveParams, _ onEvent: @escaping @MainActor (ClaudeEvent) -> Void) async throws -> SolveMessage {
        let body = params.body
        var done = 0
        while true {
            let answer: HTTPStream
            let r = request(params, body, retry: done)
            do {
                answer = try await limited(timing.attempt) { _ in try await transport.stream(for: r) }
            } catch {
                try Task.checkCancellation()
                guard done < maxRetries else { throw Self.connectionError(error) }
                try await timing.sleep(retryDelay(nil, done))
                done += 1
                continue
            }
            let http = answer.response
            if (200...299).contains(http.statusCode) {
                defer { answer.cancel() }
                do {
                    return try await read(answer, r.url?.path() ?? Self.path, onEvent)
                } catch let error as ClaudeError {
                    throw error
                } catch {
                    try Task.checkCancellation()
                    throw Self.connectionError(error)
                }
            }
            if done < maxRetries, Self.shouldRetry(http) {
                answer.cancel()
                try await timing.sleep(retryDelay(http, done))
                done += 1
                continue
            }
            let text = (try? await limited(timing.idle) { _ in try await answer.collect(limit: Self.errorBytes) }) ?? Data()
            answer.cancel()
            try Task.checkCancellation()
            throw ClaudeError.api(ClaudeAPIError(
                status: http.statusCode, text: String(decoding: text, as: UTF8.self), requestId: http.value(forHTTPHeaderField: "request-id"),
                path: r.url?.path() ?? Self.path))
        }
    }

    private static func connectionError(_ error: any Error) -> ClaudeError {
        if let error = error as? ClaudeError { return error }
        return (error as? URLError)?.code == .timedOut ? .timeout : .connection(error)
    }

    static func shouldRetry(_ answer: HTTPURLResponse) -> Bool {
        // If the server says whether to try again, obey.
        switch answer.value(forHTTPHeaderField: "x-should-retry") {
        case "true": return true
        case "false": return false
        default: return [408, 409, 429].contains(answer.statusCode) || answer.statusCode >= 500
        }
    }

    /// Milliseconds before the next attempt, `done` retries into it: what the server asks for, else a growing wait.
    func retryDelay(_ answer: HTTPURLResponse?, _ done: Int) -> Double {
        var ms = answer?.value(forHTTPHeaderField: "retry-after-ms").flatMap(Self.leadingNumber) ?? 0
        if ms == 0, let after = answer?.value(forHTTPHeaderField: "retry-after"), !after.isEmpty {
            ms = Self.leadingNumber(after).map { $0 * 1000 } ?? Self.httpDate(after).map { $0 - timing.now() } ?? 0
        }
        if ms > 0, ms <= 2_147_483_647 { return ms }
        return min(0.5 * pow(2, Double(done)), 8) * (1 - timing.random() * 0.25) * 1000
    }

    private static let reNumber = SolveText.regex(#"^[\#(SolveText.space)]*([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"#)

    /// parseFloat
    private static func leadingNumber(_ s: String) -> Double? {
        let ns = s as NSString
        return reNumber.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)).flatMap { Double(ns.substring(with: $0.range(at: 1))) }
    }

    private static func httpDate(_ s: String) -> Double? {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "GMT")
        f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return f.date(from: s).map { $0.timeIntervalSince1970 * 1000 }
    }

    // MARK: The reply

    private func read(_ answer: HTTPStream, _ path: String, _ onEvent: @escaping @MainActor (ClaudeEvent) -> Void) async throws -> SolveMessage {
        try await limited(timing.idle) { alive in
            var parser = ClaudeEventParser()
            var reply = ClaudeReply()
            func take(_ frames: [ClaudeEventParser.Frame]) async throws {
                for frame in frames {
                    guard let name = frame.event, name != "ping" else { continue }
                    if name == "error" {
                        throw ClaudeError.api(ClaudeAPIError(
                            status: nil, text: frame.data, requestId: answer.response.value(forHTTPHeaderField: "request-id"), path: path))
                    }
                    if frame.data.isEmpty { continue }
                    guard let event = try? JSONValue(parsing: frame.data) else { throw ClaudeError.broken("an event is not JSON") }
                    if let news = try reply.add(event) {
                        try Task.checkCancellation()
                        await onEvent(news)
                    }
                }
            }
            for try await piece in answer.body {
                alive.touch()
                try await take(parser.push(piece))
            }
            // A cancelled stream just ends.
            try Task.checkCancellation()
            try await take(parser.end())
            return try reply.finished()
        }
    }

    /// `work`, or ClaudeError.timeout when it goes `ms` without `touch`.
    private func limited<T: Sendable>(_ ms: Double, _ work: @escaping @Sendable (Alive) async throws -> T) async throws -> T {
        let alive = Alive()
        return try await withThrowingTaskGroup(of: T.self) { group in
            defer { group.cancelAll() }
            group.addTask { try await work(alive) }
            group.addTask {
                while true {
                    let left = ms - alive.quietMs
                    if left <= 0 { throw ClaudeError.timeout }
                    try await Task.sleep(for: .milliseconds(left))
                }
            }
            guard let first = try await group.next() else { throw CancellationError() }
            return first
        }
    }

    private final class Alive: @unchecked Sendable {
        private let lock = NSLock()
        private var last = ContinuousClock.now
        func touch() { lock.withLock { last = .now } }
        var quietMs: Double { lock.withLock { last.duration(to: .now) / .milliseconds(1) } }
    }
}

/// Puts the streamed events together into the message (accumulateMessage of the SDK).
struct ClaudeReply {
    private var message: SolveMessage?
    private var complete: SolveMessage?

    /// The event to pass on, or nil. Events before the message began mean nothing.
    mutating func add(_ event: JSONValue) throws -> ClaudeEvent? {
        let type = event["type"]?.stringValue
        if type == "message_start" {
            if message != nil { throw ClaudeError.broken("a message began inside another") }
            guard let started = event["message"], started.objectValue != nil else { return nil }
            message = SolveMessage(stopReason: started["stop_reason"]?.stringValue, content: (started["content"]?.arrayValue ?? []).map(Self.block))
            return nil
        }
        guard message != nil else { return nil }
        switch type {
        case "message_stop":
            complete = message
        case "message_delta":
            guard let delta = event["delta"]?.objectValue, event["usage"]?.objectValue != nil else { throw ClaudeError.broken("message_delta") }
            message?.stopReason = delta["stop_reason"]?.stringValue
        case "content_block_start":
            guard let raw = event["content_block"], raw.objectValue != nil else { throw ClaudeError.broken("content_block_start") }
            let block = Self.block(raw)
            message?.content.append(block)
            return .blockStart(block.type)
        case "content_block_delta":
            guard let delta = event["delta"], delta.objectValue != nil, !(message?.content.isEmpty ?? true) else {
                throw ClaudeError.broken("content_block_delta")
            }
            if delta["type"]?.stringValue == "text_delta", let i = event["index"]?.intValue, let content = message?.content, content.indices.contains(i),
                content[i].type == "text"
            {
                message?.content[i].text = (content[i].text ?? "") + (delta["text"]?.stringValue ?? "")
            }
            if delta["type"]?.stringValue == "thinking_delta" { return .thinkingDelta(delta["thinking"]?.stringValue ?? "") }
        default:
            break
        }
        return nil
    }

    func finished() throws -> SolveMessage {
        guard message != nil else { throw ClaudeError.broken("the request ended without a message") }
        guard let complete else { throw ClaudeError.broken("the stream ended before the message was complete") }
        return complete
    }

    private static func block(_ v: JSONValue) -> SolveMessage.Block { .init(v["type"]?.stringValue ?? "", v["text"]?.stringValue) }
}
