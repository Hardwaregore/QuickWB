import Foundation

/// A PDF object as it stands in a file (ISO 32000-1, 7.3). Numbers and strings keep their spelling, so that writing one
/// again changes nothing.
indirect enum PdfObject {
    case null
    case bool(Bool)
    case number(String)
    /// With its delimiters.
    case string(Data)
    /// Decoded, without the slash.
    case name(Data)
    case array([PdfObject])
    case dict(PdfDict)
    case ref(Int, Int)
    /// The dictionary, and where in the file the data starts.
    case stream(PdfDict, Int)

    static func name(_ s: String) -> PdfObject { .name(Data(s.utf8)) }
    static func number(_ n: Int) -> PdfObject { .number(String(n)) }

    var dict: PdfDict? {
        switch self {
        case .dict(let d), .stream(let d, _): d
        default: nil
        }
    }
    var array: [PdfObject]? { if case .array(let a) = self { a } else { nil } }
    var double: Double? { if case .number(let s) = self { Double(s) } else { nil } }
    var int: Int? {
        guard case .number(let s) = self else { return nil }
        // Not so large that adding to it overflows.
        return Double(s).flatMap { abs($0) < 1e15 ? Int(s) ?? Int($0) : nil }
    }
    func isName(_ s: String) -> Bool { if case .name(let n) = self { n == Data(s.utf8) } else { false } }

    func write(to out: inout Data) {
        switch self {
        case .null: out.append(contentsOf: "null".utf8)
        case .bool(let b): out.append(contentsOf: (b ? "true" : "false").utf8)
        case .number(let s): out.append(contentsOf: s.utf8)
        case .string(let raw): out.append(raw)
        case .name(let n): Self.writeName(n, to: &out)
        case .ref(let n, let g): out.append(contentsOf: "\(n) \(g) R".utf8)
        case .array(let items):
            out.append(0x5B)
            for (i, item) in items.enumerated() {
                if i > 0 { out.append(0x20) }
                item.write(to: &out)
            }
            out.append(0x5D)
        case .dict(let d), .stream(let d, _): d.write(to: &out)
        }
    }

    static func writeName(_ n: Data, to out: inout Data) {
        out.append(0x2F)
        let hex = Array("0123456789ABCDEF".utf8)
        for b in n {
            if b > 0x20, b < 0x7F, b != 0x23, !PdfLexer.isDelimiter(b) { out.append(b) } else {
                out.append(contentsOf: [0x23, hex[Int(b >> 4)], hex[Int(b & 15)]])
            }
        }
    }
}

/// A dictionary that keeps its order.
struct PdfDict {
    private(set) var keys: [Data] = []
    private var values: [Data: PdfObject] = [:]

    init() {}
    init(_ items: KeyValuePairs<String, PdfObject>) { for (k, v) in items { self[k] = v } }

    subscript(_ key: Data) -> PdfObject? {
        get { values[key] }
        set {
            if let newValue {
                if values.updateValue(newValue, forKey: key) == nil { keys.append(key) }
            } else if values.removeValue(forKey: key) != nil {
                keys.removeAll { $0 == key }
            }
        }
    }
    subscript(_ key: String) -> PdfObject? {
        get { values[Data(key.utf8)] }
        set { self[Data(key.utf8)] = newValue }
    }

    func write(to out: inout Data) {
        out.append(contentsOf: "<<".utf8)
        for key in keys {
            PdfObject.writeName(key, to: &out)
            out.append(0x20)
            values[key]?.write(to: &out)
            out.append(0x0A)
        }
        out.append(contentsOf: ">>".utf8)
    }
}

/// Why a document cannot be edited.
enum PdfEditFailure: Error { case damaged, encrypted, unsupported, missingPages }

/// Reads PDF syntax. Never trusts it: everything is checked against the end of the data, and nesting is limited.
struct PdfLexer {
    /// Starts at index 0.
    let bytes: Data
    var at: Int
    private let count: Int
    /// Objects read, each part of one counted, and how many there may be.
    private(set) var made = 0
    private let most: Int

    init(_ bytes: Data, _ at: Int = 0, most: Int = .max) {
        self.bytes = bytes
        self.most = most
        count = bytes.count
        // Places come from the file: before its start is as good as after its end.
        self.at = at < 0 ? count : at
    }

    static func isSpace(_ b: UInt8) -> Bool { b == 0x20 || b == 0x0A || b == 0x0D || b == 0x09 || b == 0x0C || b == 0 }
    static func isDelimiter(_ b: UInt8) -> Bool {
        switch b {
        case 0x28, 0x29, 0x3C, 0x3E, 0x5B, 0x5D, 0x7B, 0x7D, 0x2F, 0x25: true
        default: false
        }
    }
    private static func isRegular(_ b: UInt8) -> Bool { !isSpace(b) && !isDelimiter(b) }

    var peek: UInt8? { at >= 0 && at < count ? bytes[at] : nil }

    mutating func skipSpace() {
        while let b = peek {
            if Self.isSpace(b) { at += 1 } else if b == 0x25 {
                while let c = peek, c != 0x0A, c != 0x0D { at += 1 }
            } else {
                return
            }
        }
    }

    mutating func keyword(_ word: String) -> Bool {
        skipSpace()
        let w = Array(word.utf8)
        guard at + w.count <= count, bytes[at..<(at + w.count)].elementsEqual(w) else { return false }
        if at + w.count < count, Self.isRegular(bytes[at + w.count]) { return false }
        at += w.count
        return true
    }

    /// A whole number, not negative.
    mutating func integer() -> Int? {
        skipSpace()
        var n = 0
        let start = at
        while let b = peek, (0x30...0x39).contains(b) {
            guard n < 1 << 50 else { return nil }
            n = n * 10 + Int(b - 0x30)
            at += 1
        }
        return at > start ? n : nil
    }

    private mutating func token() -> String {
        let start = at
        while let b = peek, Self.isRegular(b), at - start < 256 { at += 1 }
        return String(decoding: bytes[start..<at], as: UTF8.self)
    }

    mutating func object(_ depth: Int = 0) throws -> PdfObject {
        made += 1
        guard depth < 64, made <= most else { throw PdfEditFailure.damaged }
        skipSpace()
        guard let b = peek else { throw PdfEditFailure.damaged }
        switch b {
        case 0x2F: return .name(name())
        case 0x28: return .string(try literal())
        case 0x5B:
            at += 1
            var items: [PdfObject] = []
            while true {
                skipSpace()
                guard let c = peek else { throw PdfEditFailure.damaged }
                if c == 0x5D { break }
                items.append(try object(depth + 1))
            }
            at += 1
            return .array(items)
        case 0x3C:
            guard at + 1 < count, bytes[at + 1] == 0x3C else {
                let start = at
                while let c = peek, c != 0x3E { at += 1 }
                guard peek != nil else { throw PdfEditFailure.damaged }
                at += 1
                return .string(Data(bytes[start..<at]))
            }
            at += 2
            var d = PdfDict()
            while true {
                skipSpace()
                guard let c = peek else { throw PdfEditFailure.damaged }
                if c == 0x3E {
                    at += 1
                    guard peek == 0x3E else { throw PdfEditFailure.damaged }
                    at += 1
                    return .dict(d)
                }
                guard c == 0x2F else { throw PdfEditFailure.damaged }
                let key = name()
                d[key] = try object(depth + 1)
            }
        case 0x30...0x39, 0x2B, 0x2D, 0x2E:
            let text = token()
            // "12 0 R"
            if let n = Int(text), n >= 0, b != 0x2B {
                let back = at
                if let g = integer(), g < 1 << 20, keyword("R") { return .ref(n, g) }
                at = back
            }
            // Also "--5" and "1.2.3", which some writers produce: what they mean is up to the reader.
            guard text.utf8.allSatisfy({ (0x30...0x39).contains($0) || $0 == 0x2B || $0 == 0x2D || $0 == 0x2E }) else { throw PdfEditFailure.damaged }
            return .number(text)
        default:
            switch token() {
            case "true": return .bool(true)
            case "false": return .bool(false)
            case "null": return .null
            default: throw PdfEditFailure.damaged
            }
        }
    }

    private mutating func name() -> Data {
        at += 1
        var out = Data()
        func hex(_ i: Int) -> UInt8? {
            guard i < count else { return nil }
            switch bytes[i] {
            case let c where (0x30...0x39).contains(c): return c - 0x30
            case let c where (0x41...0x46).contains(c): return c - 0x41 + 10
            case let c where (0x61...0x66).contains(c): return c - 0x61 + 10
            default: return nil
            }
        }
        while let b = peek, Self.isRegular(b) {
            if b == 0x23, let h = hex(at + 1), let l = hex(at + 2) {
                out.append(h << 4 | l)
                at += 3
            } else {
                out.append(b)
                at += 1
            }
        }
        return out
    }

    private mutating func literal() throws -> Data {
        let start = at
        var depth = 0
        while let b = peek {
            at += 1
            if b == 0x5C { at += 1 } else if b == 0x28 { depth += 1 } else if b == 0x29 {
                depth -= 1
                if depth == 0 { return Data(bytes[start..<min(at, count)]) }
            }
        }
        throw PdfEditFailure.damaged
    }
}
