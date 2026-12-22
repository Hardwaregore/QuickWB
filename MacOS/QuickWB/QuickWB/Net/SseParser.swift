import Foundation

struct SseFrame: Equatable, Sendable {
    /// The `event:` field, 'message' when there is none.
    var event: String
    var data: String
    init(event: String, data: String) { self.event = event; self.data = data }
}

/// Incremental text/event-stream parser (createSseParser of src/account/api-live.ts: the WHATWG format; `id` and
/// `retry` are ignored). Works on bytes, so a character may be split between chunks like everything else.
struct SseParser {
    /// A relayed batch is at most liveMaxBatchBytes of JSON; allow some framing on top. Counted in UTF-16 units.
    static let maxFrameChars = Contract.liveMaxBatchBytes + 64 * 1024

    private var line: [UInt8] = []
    /// UTF-16 units in `line`.
    private var lineSize = 0
    private var event = ""
    private var data: [String] = []
    private var size = 0
    private var first = true
    /// The last chunk ended in CR: a LF that starts the next one belongs to it.
    private var afterCR = false

    /// Calls onFrame for every completed frame. Throws bad_response on an oversized frame, and whatever onFrame throws.
    mutating func push(_ chunk: Data, _ onFrame: (SseFrame) throws -> Void) throws {
        try chunk.withUnsafeBytes { raw in try push(raw.bindMemory(to: UInt8.self), onFrame) }
    }

    /// The stream ended: an unfinished frame is dropped (as the format says).
    mutating func end() { self = SseParser() }

    private mutating func push(_ bytes: UnsafeBufferPointer<UInt8>, _ onFrame: (SseFrame) throws -> Void) throws {
        var start = 0
        var i = 0
        let n = bytes.count
        if afterCR, n > 0 {
            afterCR = false
            if bytes[0] == 0x0A { start = 1; i = 1 }
        }
        while i < n {
            let c = bytes[i]
            guard c == 0x0A || c == 0x0D else { i += 1; continue }
            let piece = UnsafeBufferPointer(rebasing: bytes[start..<i])
            i += 1
            if c == 0x0D {
                if i == n { afterCR = true } else if bytes[i] == 0x0A { i += 1 }
            }
            start = i
            if line.isEmpty {
                try take(piece, onFrame)
            } else {
                line.append(contentsOf: piece)
                let whole = line
                line = []
                lineSize = 0
                try whole.withUnsafeBufferPointer { try take($0, onFrame) }
            }
        }
        if start < n {
            let rest = UnsafeBufferPointer(rebasing: bytes[start..<n])
            line.append(contentsOf: rest)
            for b in rest where b & 0xC0 != 0x80 { lineSize += b >= 0xF0 ? 2 : 1 }
            if lineSize > SseParser.maxFrameChars { throw ApiFailure.badResponse(200) }
        }
    }

    private mutating func take(_ whole: UnsafeBufferPointer<UInt8>, _ onFrame: (SseFrame) throws -> Void) throws {
        var text = whole[...]
        if first {
            first = false
            if text.starts(with: [0xEF, 0xBB, 0xBF]) { text = text.dropFirst(3) }
        }
        if text.isEmpty {
            let frame = data.isEmpty ? nil : SseFrame(event: event.isEmpty ? "message" : event, data: data.joined(separator: "\n"))
            event = ""
            data = []
            size = 0
            if let frame { try onFrame(frame) }
            return
        }
        if text.first == 0x3A { return }  // comment
        let colon = text.firstIndex(of: 0x3A) ?? text.endIndex
        var value = text[colon...].dropFirst()
        if value.first == 0x20 { value = value.dropFirst() }
        let field = text[..<colon]
        if field.elementsEqual("data".utf8) {
            let string = String(decoding: value, as: UTF8.self)
            size += string.utf16.count + 1
            if size > SseParser.maxFrameChars { throw ApiFailure.badResponse(200) }
            data.append(string)
        } else if field.elementsEqual("event".utf8) {
            event = String(decoding: value, as: UTF8.self)
        }
    }
}
