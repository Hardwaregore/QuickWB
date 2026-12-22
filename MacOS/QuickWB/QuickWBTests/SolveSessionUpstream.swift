import Foundation
import Network
@testable import QuickWB

/// A stand-in for the Claude API on 127.0.0.1, over a real socket: HTTP/1.1, one request per connection.
final class SolveUpstream: @unchecked Sendable {
    struct Request: Sendable {
        var line: String
        /// Lower-case names.
        var headers: [String: String]
        var body: Data
    }

    /// The connection of one request, to answer on.
    final class Reply: @unchecked Sendable {
        fileprivate let connection: NWConnection
        private let lock = NSLock()
        private var isGone = false
        /// The client closed it.
        var gone: Bool { lock.withLock { isGone } }

        fileprivate init(_ connection: NWConnection) { self.connection = connection }
        fileprivate func leave() { lock.withLock { isGone = true } }

        private func raw(_ data: Data) async {
            await withCheckedContinuation { done in connection.send(content: data, completion: .contentProcessed { _ in done.resume() }) }
        }

        func head(_ status: Int = 200, _ type: String = "text/event-stream", _ more: [String] = []) async {
            let lines = ["HTTP/1.1 \(status) X", "content-type: \(type)", "request-id: req_fake", "connection: close", "transfer-encoding: chunked"] + more
            await raw(Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8))
        }

        func send(_ text: String) async {
            var chunk = Data("\(String(text.utf8.count, radix: 16))\r\n".utf8)
            chunk.append(Data((text + "\r\n").utf8))
            await raw(chunk)
        }

        func end() async { await raw(Data("0\r\n\r\n".utf8)) }
        /// The connection breaks.
        func cut() { connection.forceCancel() }

        func wait(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }
    }

    private let listener: NWListener
    private let lock = NSLock()
    private var seen: [Request] = []
    private var open: [NWConnection] = []
    private let answer: @Sendable (Int, Request, Reply) async -> Void
    private(set) var url = URL(string: "http://127.0.0.1:1")!

    var requests: [Request] { lock.withLock { seen } }

    /// `answer` gets the number of the request (from 0).
    init(port: UInt16 = 0, _ answer: @escaping @Sendable (Int, Request, Reply) async -> Void) async throws {
        self.answer = answer
        let options = NWParameters.tcp
        options.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port == 0 ? .any : NWEndpoint.Port(rawValue: port)!)
        options.allowLocalEndpointReuse = true
        listener = try NWListener(using: options)
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        let ready: UInt16 = try await withCheckedThrowingContinuation { c in
            let once = NSLock()
            nonisolated(unsafe) var waiting: CheckedContinuation<UInt16, any Error>? = c
            listener.stateUpdateHandler = { [listener] state in
                let c = once.withLock {
                    switch state {
                    case .ready, .failed: defer { waiting = nil }; return waiting
                    default: return nil
                    }
                }
                if case .failed(let error) = state { c?.resume(throwing: error) } else { c?.resume(returning: listener.port?.rawValue ?? 0) }
            }
            listener.start(queue: .global())
        }
        url = URL(string: "http://127.0.0.1:\(ready)")!
    }

    func stop() {
        listener.cancel()
        for c in lock.withLock({ open }) { c.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        lock.withLock { open.append(connection) }
        connection.start(queue: .global())
        read(connection, Data())
    }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            guard let self else { return }
            let all = before + (data ?? Data())
            guard let request = Self.parse(all) else {
                if !done, error == nil { self.read(connection, all) }
                return
            }
            let number = self.lock.withLock {
                self.seen.append(request)
                return self.seen.count - 1
            }
            let reply = Reply(connection)
            self.watch(connection, reply)
            Task { await self.answer(number, request, reply) }
        }
    }

    /// Nothing more is expected of the client but that it leaves.
    private func watch(_ connection: NWConnection, _ reply: Reply) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1024) { _, _, done, error in if done || error != nil { reply.leave() } }
    }

    private static func parse(_ data: Data) -> Request? {
        guard let split = data.firstRange(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: data[..<split.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let body = data[split.upperBound...]
        guard body.count >= Int(headers["content-length"] ?? "0") ?? 0 else { return nil }
        return Request(line: lines[0], headers: headers, body: Data(body))
    }
}
