import Foundation
import XCTest
@testable import QuickWB

/// An API that plays a script: one step per attempt.
final class SolveScript: HTTPTransport, @unchecked Sendable {
    struct Step {
        var status = 200
        var headers: [String: String] = [:]
        var body = Data()
        /// Bytes per piece (0: all at once).
        var pieces = 0
        /// The connection breaks after the body.
        var cut = false
        /// There is no connection at all.
        var fail = false
        /// The stream stays open after the body.
        var hang = false

        init(_ body: String = "", status: Int = 200, headers: [String: String] = [:], hang: Bool = false, fail: Bool = false) {
            (self.body, self.status, self.headers, self.hang, self.fail) = (Data(body.utf8), status, headers, hang, fail)
        }

        init(_ v: JSONValue) {
            status = v["status"]?.intValue ?? 200
            headers = v["headers"]?.objectValue?.compactMapValues(\.stringValue) ?? [:]
            body = Data((v["body"]?.stringValue ?? "").utf8)
            pieces = v["pieces"]?.intValue ?? 0
            cut = v["cut"]?.boolValue ?? false
            fail = v["fail"]?.boolValue ?? false
        }
    }

    private let lock = NSLock()
    private var seen: [URLRequest] = []
    private var closed = 0
    let steps: [Step]

    init(_ steps: [Step]) { self.steps = steps }

    var requests: [URLRequest] { lock.withLock { seen } }
    /// Streams the client let go of before their end.
    var dropped: Int { lock.withLock { closed } }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let answer = try await stream(for: request)
        return (try await answer.collect(), answer.response)
    }

    func stream(for request: URLRequest) async throws -> HTTPStream {
        let step = lock.withLock {
            seen.append(request)
            return steps[min(seen.count, steps.count) - 1]
        }
        if step.fail { throw URLError(.cannotConnectToHost) }
        let headers = step.headers.merging(["request-id": "req_1"]) { own, _ in own }
        let response = HTTPURLResponse(url: request.url!, statusCode: step.status, httpVersion: "HTTP/1.1", headerFields: headers)!
        let (body, feed) = AsyncThrowingStream<Data, any Error>.makeStream()
        feed.onTermination = { [weak self] why in
            if case .cancelled = why { self?.drop() }
        }
        var rest = step.body[...]
        while !rest.isEmpty {
            let n = step.pieces == 0 ? rest.count : min(step.pieces, rest.count)
            feed.yield(Data(rest.prefix(n)))
            rest = rest.dropFirst(n)
        }
        if step.cut { feed.finish(throwing: URLError(.networkConnectionLost)) } else if !step.hang { feed.finish() }
        return HTTPStream(response: response, body: body, cancel: {})
    }

    private func drop() { lock.withLock { closed += 1 } }
}

@MainActor enum SolveSessionSupport {
    nonisolated static let own = SolveSettings(apiKey: "sk-ant-test-key")
    static let page = URL(string: "http://127.0.0.1:8080/sub/")!

    static let answer: JSONValue = [
        "problem": "Solve 2x + 3 = 11", "steps": [["title": "Subtract 3", "text": "", "math": "2x = 8"], ["title": "Halve", "text": "", "math": "x = 4"]], "answer": "x = 4",
        "annotations": [], "edits": [], "drawings": [], "graphs": [], "diagrams": [], "figures": [],
    ]
    static var result: SolveResult { SolveSchema.sanitizeSolveResult(answer) }
    static let capture = SolveCapture(imageBase64: "iVBORw0KGgo=", width: 640, height: 480, typedText: ["2x + 3 = 11"], worldRect: Rect(x: 0, y: 0, w: 640, h: 480))

    /// Every route over `transport`, waiting next to nothing between attempts.
    static func factory(_ transport: any HTTPTransport, timing: ClaudeTiming? = nil) -> SolveClientFactory {
        { route in
            var client = ClaudeClient(options: KeySources.clientOptionsFor(route, page), transport: transport)
            client.timing = timing ?? quick
            return { try await client.stream($0, signal: $1, onEvent: $2) }
        }
    }

    static var quick: ClaudeTiming {
        var t = ClaudeTiming()
        t.sleep = { _ in try Task.checkCancellation() }
        return t
    }

    static func event(_ v: JSONValue) -> String { "event: \(v["type"]!.stringValue!)\ndata: \(v.jsonString())\n\n" }

    /// The events of a reply that thinks, then writes `text`.
    static func reply(_ text: String, stop: String = "end_turn", thinking: String = "Hm.") -> String {
        ([
            ["type": "message_start", "message": ["id": "m", "content": [], "stop_reason": nil, "usage": ["input_tokens": 1]]],
            ["type": "content_block_start", "index": 0, "content_block": ["type": "thinking", "thinking": ""]],
            ["type": "content_block_delta", "index": 0, "delta": ["type": "thinking_delta", "thinking": .string(thinking)]],
            ["type": "content_block_stop", "index": 0], ["type": "content_block_start", "index": 1, "content_block": ["type": "text", "text": ""]],
            ["type": "content_block_delta", "index": 1, "delta": ["type": "text_delta", "text": .string(text)]], ["type": "content_block_stop", "index": 1],
            ["type": "message_delta", "delta": ["stop_reason": .string(stop)], "usage": ["output_tokens": 1]], ["type": "message_stop"],
        ] as [JSONValue]).map(event).joined()
    }

    static func wait(_ what: String = "", seconds: Double = 5, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !done() {
            if Date() > end { return XCTFail("waited in vain \(what)", file: file, line: line) }
            try? await Task.sleep(for: .milliseconds(2))
        }
    }
}

extension Rect {
    init(solveTest v: JSONValue) {
        self.init(x: v["x"]!.doubleValue!, y: v["y"]!.doubleValue!, w: v["w"]!.doubleValue!, h: v["h"]!.doubleValue!)
    }
}
