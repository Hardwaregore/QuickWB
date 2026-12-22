import Foundation

/// The text/event-stream of the Messages API, read as the official SDK reads it (which is not quite the WHATWG way of
/// Net/SseParser: a frame knows whether it had an event name, and one that is empty but named still counts).
struct ClaudeEventParser {
    struct Frame: Equatable {
        /// nil: there was no `event:` line.
        var event: String?
        var data: String
    }

    /// No event of a reply is near this size; it bounds a stream that never ends a line.
    static let maxLineBytes = 64 * 1024 * 1024

    private var pending: [UInt8] = []
    private var event: String?
    private var data: [String] = []
    /// The last chunk ended in CR: a LF that starts the next one belongs to it.
    private var afterCR = false

    mutating func push(_ chunk: Data) throws -> [Frame] {
        var frames: [Frame] = []
        for b in chunk {
            if afterCR {
                afterCR = false
                if b == 0x0A { continue }
            }
            if b == 0x0A || b == 0x0D {
                afterCR = b == 0x0D
                if let frame = takeLine() { frames.append(frame) }
            } else {
                pending.append(b)
            }
        }
        if pending.count > Self.maxLineBytes { throw ClaudeError.broken("a line of the stream is too long") }
        return frames
    }

    /// The stream ended: what is left counts as a line (a frame still needs its empty line).
    mutating func end() -> [Frame] { pending.isEmpty ? [] : takeLine().map { [$0] } ?? [] }

    private mutating func takeLine() -> Frame? {
        var line = pending[...]
        if line.starts(with: [0xEF, 0xBB, 0xBF]) { line = line.dropFirst(3) }
        defer { pending.removeAll(keepingCapacity: true) }
        if line.isEmpty {
            if (event ?? "").isEmpty && data.isEmpty { return nil }
            defer { event = nil; data = [] }
            return Frame(event: event, data: data.joined(separator: "\n"))
        }
        let colon = line.firstIndex(of: 0x3A) ?? line.endIndex
        var value = line[colon...].dropFirst()
        if value.first == 0x20 { value = value.dropFirst() }
        let field = line[..<colon]
        if field.elementsEqual("event".utf8) {
            event = String(decoding: value, as: UTF8.self)
        } else if field.elementsEqual("data".utf8) {
            data.append(String(decoding: value, as: UTF8.self))
        }
        return nil
    }
}
