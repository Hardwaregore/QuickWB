import Foundation

/// What a Claude API call can end with, sorted the way the official SDK's error classes are.
enum ClaudeError: Error {
    /// The caller stopped it.
    case userAbort
    /// No answer, or nothing new in an open stream, within the time limit.
    case timeout
    /// No connection, or it was lost before the message was complete.
    case connection((any Error)?)
    case api(ClaudeAPIError)
    /// An answer that is not what the API promises.
    case broken(String)
}

/// An error the API reported: with a status, or (status nil) as an `error` event inside an open stream.
struct ClaudeAPIError: Error, Equatable, Sendable {
    var status: Int?
    /// "overloaded_error", "rate_limit_error" ...
    var type: String?
    /// The API's own sentence.
    var apiMessage: String?
    /// All there is to say about it, led by the status.
    var message: String

    init(status: Int?, type: String?, apiMessage: String?, message: String) {
        self.status = status
        self.type = type
        self.apiMessage = apiMessage
        self.message = message
    }

    /// `text`: the body of the answer, or the data of the event. `path`: of the request.
    init(status: Int?, text: String, requestId: String?, path: String) {
        var body: JSONValue? = try? JSONValue(parsing: text)
        // The data of an event that is no JSON is quoted as what it is.
        let quoted = status == nil && body == nil && !text.isEmpty
        // What JavaScript counts as nothing.
        if body == .null || body == .bool(false) || body == .number(0) || body == .string("") { body = nil }
        let inner = body?["error"]
        apiMessage = inner?["message"]?.stringValue
        type = inner?["type"]?.stringValue
        self.status = status

        let msg: String
        if let own = apiMessage, !own.isEmpty { msg = own }
        else if let outer = body?["message"]?.stringValue, !outer.isEmpty { msg = outer }
        else { msg = quoted ? SolveText.quoted(text) : body == nil ? text : Self.compact(text) }
        let known: [(String, String?)] = [
            ("error_code", inner?["details"]?["error_code"]?.stringValue), ("request_id", requestId ?? body?["request_id"]?.stringValue),
            ("path", path), ("type", type),
        ]
        let facts = known.compactMap { name, value in value.flatMap { $0.isEmpty ? nil : "\(name): \($0)" } }
        let suffix = facts.isEmpty ? "" : " (\(facts.joined(separator: ", ")))"
        if let status {
            message = msg.isEmpty ? "\(status) status code (no body)\(suffix)" : "\(status) \(msg)\(suffix)"
        } else {
            message = msg.isEmpty ? "(no status code or body)\(suffix)" : msg + suffix
        }
    }

    /// JSON text without the space between its parts (JSON.stringify of what it says).
    private static func compact(_ text: String) -> String {
        var out: [UInt8] = []
        var inString = false, escaped = false
        for b in text.utf8 {
            if inString {
                out.append(b)
                if escaped { escaped = false } else if b == 0x5C { escaped = true } else if b == 0x22 { inString = false }
            } else if b != 0x20, b != 0x0A, b != 0x0D, b != 0x09 {
                out.append(b)
                inString = b == 0x22
            }
        }
        return String(decoding: out, as: UTF8.self)
    }
}
