import Foundation

/// A JSON value. Boards, live operations and API answers travel as JSON whose
/// unknown fields must survive (the live "shadow" keeps raw elements), so the
/// wire layers work on this instead of Codable types.
enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])
}

typealias JSONObject = [String: JSONValue]

extension JSONValue {
    var isNull: Bool { if case .null = self { return true } else { return false } }
    var boolValue: Bool? { if case .bool(let v) = self { return v } else { return nil } }
    /// Any number, also a non-finite one built in code (parsed JSON never holds those).
    var doubleValue: Double? { if case .number(let v) = self { return v } else { return nil } }
    /// The number when it is a whole one that fits.
    var intValue: Int? {
        guard case .number(let v) = self, v.isFinite, v.rounded() == v, abs(v) <= 9_007_199_254_740_992 else { return nil }
        return Int(v)
    }
    var stringValue: String? { if case .string(let v) = self { return v } else { return nil } }
    var arrayValue: [JSONValue]? { if case .array(let v) = self { return v } else { return nil } }
    var objectValue: JSONObject? { if case .object(let v) = self { return v } else { return nil } }

    /// Member of an object; nil when this is not an object or has no such key.
    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    init(_ v: Int) { self = .number(Double(v)) }
    init(_ v: [Double]) { self = .array(v.map(JSONValue.number)) }
    init(_ v: [String]) { self = .array(v.map(JSONValue.string)) }
    /// `null` for nil.
    init(_ v: String?) { self = v.map(JSONValue.string) ?? .null }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral
{
    init(stringLiteral value: String) { self = .string(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(integerLiteral value: Int) { self = .number(Double(value)) }
    init(floatLiteral value: Double) { self = .number(value) }
    init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    init(dictionaryLiteral elements: (String, JSONValue)...) {
        self = .object(Dictionary(elements, uniquingKeysWith: { _, last in last }))
    }
    init(nilLiteral: ()) { self = .null }
}

// MARK: - Writing

extension JSONValue {
    /// Compact UTF-8 JSON, numbers written so that they read back as the same Double.
    func data() -> Data {
        var out: [UInt8] = []
        out.reserveCapacity(256)
        write(to: &out)
        return Data(out)
    }

    func jsonString() -> String { String(decoding: data(), as: UTF8.self) }

    func write(to out: inout [UInt8]) {
        switch self {
        case .null: out.append(contentsOf: "null".utf8)
        case .bool(let v): out.append(contentsOf: (v ? "true" : "false").utf8)
        case .number(let v): JSONValue.write(v, to: &out)
        case .string(let v): JSONValue.write(v, to: &out)
        case .array(let items):
            out.append(0x5B)
            var first = true
            for item in items {
                if !first { out.append(0x2C) }
                first = false
                item.write(to: &out)
            }
            out.append(0x5D)
        case .object(let members):
            out.append(0x7B)
            var first = true
            // Sorted, so that the same value always gives the same bytes (batch sizes, hashes, tests).
            for key in members.keys.sorted() {
                if !first { out.append(0x2C) }
                first = false
                JSONValue.write(key, to: &out)
                out.append(0x3A)
                members[key]!.write(to: &out)
            }
            out.append(0x7D)
        }
    }

    private static func write(_ v: Double, to out: inout [UInt8]) {
        guard v.isFinite else {
            out.append(contentsOf: "null".utf8)
            return
        }
        if v.rounded() == v, abs(v) < 1e15 {
            out.append(contentsOf: String(Int64(v)).utf8)
        } else {
            out.append(contentsOf: v.description.utf8)
        }
    }

    private static func write(_ s: String, to out: inout [UInt8]) {
        let hex = Array("0123456789abcdef".utf8)
        out.append(0x22)
        for b in s.utf8 {
            switch b {
            case 0x22: out.append(contentsOf: [0x5C, 0x22])
            case 0x5C: out.append(contentsOf: [0x5C, 0x5C])
            case 0x0A: out.append(contentsOf: [0x5C, 0x6E])
            case 0x0D: out.append(contentsOf: [0x5C, 0x72])
            case 0x09: out.append(contentsOf: [0x5C, 0x74])
            case 0x00..<0x20:
                out.append(contentsOf: [0x5C, 0x75, 0x30, 0x30, hex[Int(b >> 4)], hex[Int(b & 15)]])
            default: out.append(b)
            }
        }
        out.append(0x22)
    }
}

// MARK: - Reading

extension JSONValue {
    struct ParseError: Error, Equatable {
        let offset: Int
        let reason: String
    }

    /// Lists and objects inside this many others are read (they have to be right) but come out as null. A value is read,
    /// compared, written and freed level by level, and a background thread has 512 KB of stack: in a debug build 128
    /// levels need 200 KB, 512 would need 800. Nothing the app knows is anywhere near as deep; the server and the web
    /// app take any depth, and the web app drops what it does not know.
    static let maxDepth = 128

    /// Strict JSON (RFC 8259). A repeated key keeps its last value, as in JavaScript.
    init(parsing data: Data) throws {
        self = try data.withUnsafeBytes { raw in
            var p = JSONParser(bytes: raw.bindMemory(to: UInt8.self))
            return try p.document()
        }
    }

    init(parsing text: String) throws { try self.init(parsing: Data(text.utf8)) }
}

private struct JSONParser {
    let bytes: UnsafeBufferPointer<UInt8>
    var i = 0

    init(bytes: UnsafeBufferPointer<UInt8>) { self.bytes = bytes }

    mutating func document() throws -> JSONValue {
        if bytes.count >= 3, bytes[0] == 0xEF, bytes[1] == 0xBB, bytes[2] == 0xBF { i = 3 }
        let v = try value(depth: 0)
        skipSpace()
        if i != bytes.count { throw fail("unexpected data after the value") }
        return v
    }

    func fail(_ reason: String) -> JSONValue.ParseError { .init(offset: i, reason: reason) }

    mutating func skipSpace() {
        while i < bytes.count {
            let b = bytes[i]
            guard b == 0x20 || b == 0x0A || b == 0x0D || b == 0x09 else { return }
            i += 1
        }
    }

    mutating func value(depth: Int) throws -> JSONValue {
        skipSpace()
        guard i < bytes.count else { throw fail("unexpected end") }
        if depth >= JSONValue.maxDepth, bytes[i] == 0x7B || bytes[i] == 0x5B { try skipNested(); return .null }
        switch bytes[i] {
        case 0x7B:
            i += 1
            var members: JSONObject = [:]
            skipSpace()
            if i < bytes.count, bytes[i] == 0x7D { i += 1; return .object(members) }
            while true {
                skipSpace()
                guard i < bytes.count, bytes[i] == 0x22 else { throw fail("expected a member name") }
                let key = try string()
                skipSpace()
                guard i < bytes.count, bytes[i] == 0x3A else { throw fail("expected ':'") }
                i += 1
                members[key] = try value(depth: depth + 1)
                skipSpace()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] == 0x2C { i += 1; continue }
                if bytes[i] == 0x7D { i += 1; return .object(members) }
                throw fail("expected ',' or '}'")
            }
        case 0x5B:
            i += 1
            var items: [JSONValue] = []
            skipSpace()
            if i < bytes.count, bytes[i] == 0x5D { i += 1; return .array(items) }
            while true {
                items.append(try value(depth: depth + 1))
                skipSpace()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] == 0x2C { i += 1; continue }
                if bytes[i] == 0x5D { i += 1; return .array(items) }
                throw fail("expected ',' or ']'")
            }
        case 0x22: return .string(try string())
        case 0x74: try literal("true"); return .bool(true)
        case 0x66: try literal("false"); return .bool(false)
        case 0x6E: try literal("null"); return .null
        default: return .number(try number())
        }
    }

    /// Reads past a list or an object without going down into it, however deep it is.
    mutating func skipNested() throws {
        var open: [UInt8] = []
        while true {
            skipSpace()
            guard i < bytes.count else { throw fail("unexpected end") }
            let start = bytes[i]
            if start == 0x7B || start == 0x5B {
                open.append(start)
                i += 1
                skipSpace()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] != start + 2 {
                    if start == 0x7B { try memberName() }
                    continue
                }
            } else {
                _ = try value(depth: 0)
            }
            // Behind a value, or before the end of an empty one.
            while let inside = open.last {
                skipSpace()
                guard i < bytes.count else { throw fail("unexpected end") }
                if bytes[i] == inside + 2 {
                    i += 1
                    open.removeLast()
                } else if bytes[i] == 0x2C {
                    i += 1
                    if inside == 0x7B { try memberName() }
                    break
                } else {
                    throw fail(inside == 0x7B ? "expected ',' or '}'" : "expected ',' or ']'")
                }
            }
            if open.isEmpty { return }
        }
    }

    /// `"name":`
    private mutating func memberName() throws {
        skipSpace()
        guard i < bytes.count, bytes[i] == 0x22 else { throw fail("expected a member name") }
        _ = try string()
        skipSpace()
        guard i < bytes.count, bytes[i] == 0x3A else { throw fail("expected ':'") }
        i += 1
    }

    mutating func literal(_ word: StaticString) throws {
        let n = word.utf8CodeUnitCount
        guard i + n <= bytes.count else { throw fail("unexpected end") }
        for k in 0..<n where bytes[i + k] != word.utf8Start[k] { throw fail("unexpected character") }
        i += n
    }

    mutating func number() throws -> Double {
        let start = i
        var negative = false
        if i < bytes.count, bytes[i] == 0x2D { negative = true; i += 1 }
        var mantissa: UInt64 = 0
        var digits = 0
        var scale = 0
        let intStart = i
        while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 {
            if digits < 18 { mantissa = mantissa &* 10 &+ UInt64(bytes[i] - 0x30) }
            if mantissa > 0 || digits > 0 { digits += 1 }
            i += 1
        }
        let intDigits = i - intStart
        if intDigits == 0 { throw fail("unexpected character") }
        if intDigits > 1, bytes[intStart] == 0x30 { throw fail("leading zero") }
        if i < bytes.count, bytes[i] == 0x2E {
            i += 1
            let fracStart = i
            while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 {
                if digits < 18 { mantissa = mantissa &* 10 &+ UInt64(bytes[i] - 0x30); scale -= 1 }
                if mantissa > 0 || digits > 0 { digits += 1 }
                i += 1
            }
            if i == fracStart { throw fail("expected a digit") }
        }
        var exponent = 0
        if i < bytes.count, bytes[i] == 0x65 || bytes[i] == 0x45 {
            i += 1
            var down = false
            if i < bytes.count, bytes[i] == 0x2B || bytes[i] == 0x2D { down = bytes[i] == 0x2D; i += 1 }
            let expStart = i
            while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 {
                if exponent < 10_000 { exponent = exponent * 10 + Int(bytes[i] - 0x30) }
                i += 1
            }
            if i == expStart { throw fail("expected a digit") }
            if down { exponent = -exponent }
        }
        // Exact when both the mantissa and the power of ten are (Clinger's fast path).
        let e = scale + exponent
        if digits <= 15, abs(e) <= 22 {
            let m = Double(mantissa)
            let v = e < 0 ? m / Self.pow10[-e] : m * Self.pow10[e]
            return negative ? -v : v
        }
        let text = String(decoding: UnsafeBufferPointer(rebasing: bytes[start..<i]), as: UTF8.self)
        guard let v = Double(text) else { throw fail("bad number") }
        return v
    }

    static let pow10: [Double] = (0...22).map { k in (0..<k).reduce(1.0) { v, _ in v * 10 } }

    mutating func string() throws -> String {
        i += 1
        let start = i
        while i < bytes.count, bytes[i] != 0x22, bytes[i] != 0x5C {
            if bytes[i] < 0x20 { throw fail("control character in a string") }
            i += 1
        }
        guard i < bytes.count else { throw fail("unexpected end") }
        if bytes[i] == 0x22 {
            defer { i += 1 }
            return String(decoding: UnsafeBufferPointer(rebasing: bytes[start..<i]), as: UTF8.self)
        }
        var out = Array(bytes[start..<i])
        while true {
            guard i < bytes.count else { throw fail("unexpected end") }
            let b = bytes[i]
            if b == 0x22 { i += 1; return String(decoding: out, as: UTF8.self) }
            if b < 0x20 { throw fail("control character in a string") }
            i += 1
            if b != 0x5C { out.append(b); continue }
            guard i < bytes.count else { throw fail("unexpected end") }
            let e = bytes[i]
            i += 1
            switch e {
            case 0x22, 0x5C, 0x2F: out.append(e)
            case 0x62: out.append(0x08)
            case 0x66: out.append(0x0C)
            case 0x6E: out.append(0x0A)
            case 0x72: out.append(0x0D)
            case 0x74: out.append(0x09)
            case 0x75:
                var unit = UInt32(try hex4())
                if (0xD800..<0xDC00).contains(unit), i + 1 < bytes.count, bytes[i] == 0x5C, bytes[i + 1] == 0x75 {
                    let back = i
                    i += 2
                    let low = UInt32(try hex4())
                    if (0xDC00..<0xE000).contains(low) {
                        unit = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
                    } else {
                        i = back
                    }
                }
                // A lone surrogate has no Swift string: U+FFFD.
                out.append(contentsOf: String(Character(Unicode.Scalar(unit) ?? "\u{FFFD}")).utf8)
            default: throw fail("bad escape")
            }
        }
    }

    mutating func hex4() throws -> UInt16 {
        guard i + 4 <= bytes.count else { throw fail("unexpected end") }
        var v: UInt16 = 0
        for _ in 0..<4 {
            let b = bytes[i]
            let d: UInt8
            switch b {
            case 0x30...0x39: d = b - 0x30
            case 0x41...0x46: d = b - 0x41 + 10
            case 0x61...0x66: d = b - 0x61 + 10
            default: throw fail("bad escape")
            }
            v = v << 4 | UInt16(d)
            i += 1
        }
        return v
    }
}
