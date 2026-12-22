import Foundation
@testable import QuickWB

/// An HTTPTransport whose answers a test makes up; every request is recorded.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
    struct Answer: Sendable {
        var status = 200
        var headers: [String: String] = ["content-type": "application/json"]
        var body = Data()

        static func json(_ v: JSONValue, _ status: Int = 200) -> Answer { Answer(status: status, body: v.data()) }
        static func text(_ s: String, _ status: Int = 200) -> Answer { Answer(status: status, body: Data(s.utf8)) }
        static func empty(_ status: Int = 204) -> Answer { Answer(status: status, headers: [:]) }
    }

    /// An event stream a test writes to.
    final class Stream: @unchecked Sendable {
        let body: AsyncThrowingStream<Data, Error>
        private let feed: AsyncThrowingStream<Data, Error>.Continuation
        private let lock = NSLock()
        private var isCancelled = false
        /// The client let go of it.
        var cancelled: Bool { lock.withLock { isCancelled } }
        init() {
            (body, feed) = AsyncThrowingStream<Data, Error>.makeStream()
            feed.onTermination = { [weak self] _ in self?.cancel() }
        }
        func send(_ data: Data) { feed.yield(data) }
        func send(_ text: String) { feed.yield(Data(text.utf8)) }
        func send(event: JSONValue) { send("event: \(event["type"]?.stringValue ?? "message")\ndata: \(event.jsonString())\n\n") }
        func end() { feed.finish() }
        func fail() { feed.finish(throwing: URLError(.networkConnectionLost)) }
        fileprivate func cancel() { lock.withLock { isCancelled = true } }
    }

    private let lock = NSLock()
    private var seen: [URLRequest] = []
    private let answer: @Sendable (URLRequest) async throws -> Answer
    private let live: (@Sendable (URLRequest) -> Stream?)?

    init(live: (@Sendable (URLRequest) -> Stream?)? = nil, _ answer: @escaping @Sendable (URLRequest) async throws -> Answer) {
        self.live = live
        self.answer = answer
    }

    var requests: [URLRequest] { lock.withLock { seen } }

    private func response(_ r: URLRequest, _ status: Int, _ headers: [String: String]) -> HTTPURLResponse {
        HTTPURLResponse(url: r.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    }

    func data(for r: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { seen.append(r) }
        let a = try await answer(r)
        return (a.body, response(r, a.status, a.headers))
    }

    func stream(for r: URLRequest) async throws -> HTTPStream {
        if let s = live?(r) {
            lock.withLock { seen.append(r) }
            return HTTPStream(response: response(r, 200, ["content-type": "text/event-stream; charset=utf-8"]), body: s.body, cancel: { s.cancel() })
        }
        let (data, response) = try await data(for: r)
        let body = AsyncThrowingStream<Data, Error> { c in
            c.yield(data)
            c.finish()
        }
        return HTTPStream(response: response, body: body)
    }
}

extension URLRequest {
    func header(_ name: String) -> String? { value(forHTTPHeaderField: name) }
    var json: JSONValue? { httpBody.flatMap { try? JSONValue(parsing: $0) } }
}

enum NetTest {
    static let base = URL(string: "http://host/sub/")!

    /// Any value of the contract as the JSON it stands for: field names as they are, nil and null left out.
    static func json(_ any: Any) -> JSONValue {
        switch any {
        case let v as JSONValue: return v.withoutNulls
        case let v as String: return .string(v)
        case let v as Bool: return .bool(v)
        case let v as Int: return .number(Double(v))
        case let v as Double: return .number(v)
        case let v as Data: return .string(String(decoding: v, as: UTF8.self))
        case let v as Point: return JSONValue([v.x, v.y])
        case let v as AiSwitches: return OrgPolicy.json(v)
        case let v as LiveOp: return v.json
        case let v as any RawRepresentable: return json(v.rawValue)
        default: break
        }
        let mirror = Mirror(reflecting: any)
        switch mirror.displayStyle {
        case .optional: return mirror.children.first.map { json($0.value) } ?? .null
        case .collection: return .array(mirror.children.map { json($0.value) })
        case .struct:
            var o: JSONObject = [:]
            for (name, value) in mirror.children {
                let v = json(value)
                if let name, !v.isNull { o[name] = v }
            }
            return .object(o)
        default: return .string("?\(any)")
        }
    }

    static func event(_ e: LiveEvent) -> JSONValue {
        switch e {
        case .hello(let h):
            var o = json(h).objectValue ?? [:]
            o["type"] = "hello"
            return .object(o)
        case .ops(let seq, let from, let ops): return ["type": "ops", "seq": JSONValue(seq), "from": .string(from), "ops": .array(ops.map(\.json))]
        case .ack(let seq, let batch, let ignored):
            return ["type": "ack", "seq": JSONValue(seq), "batch": .string(batch), "ignored": JSONValue(ignored)]
        case .saved(let seq): return ["type": "saved", "seq": JSONValue(seq)]
        case .asset(let id): return ["type": "asset", "id": .string(id)]
        case .join(let peer): return ["type": "join", "peer": json(peer)]
        case .leave(let peer): return ["type": "leave", "peer": .string(peer)]
        case .presence(let peer, let cursor, let selection):
            return ["type": "presence", "peer": .string(peer), "cursor": cursor.map { json($0) } ?? .null, "selection": JSONValue(selection)]
        case .meta(let name): return ["type": "meta", "name": .string(name)]
        case .access(let change): return ["type": "access", "change": .string(change.rawValue)]
        case .bye: return ["type": "bye"]
        }
    }
}

extension JSONValue {
    /// Without null members, everywhere: the app reads null and absent alike.
    var withoutNulls: JSONValue {
        switch self {
        case .array(let a): return .array(a.map(\.withoutNulls))
        case .object(let o): return .object(o.filter { !$0.value.isNull }.mapValues(\.withoutNulls))
        default: return self
        }
    }
}
