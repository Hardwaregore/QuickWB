import Foundation

/// src/solve/json.ts: reads the JSON object a model wrote as plain text. The answer is not held to its schema by
/// the API, so the text may be JSON with small faults: a code fence or a sentence around it, a LaTeX backslash
/// that was not doubled, a raw line break inside a string. Those are repaired here; what the values are worth is
/// decided by the sanitizers afterwards.
enum SolveJSON {
    private static let quote = UInt8(ascii: "\""), backslash = UInt8(ascii: "\\")

    private static func isEscape(_ b: UInt8) -> Bool {
        switch b {
        case quote, backslash, UInt8(ascii: "/"), UInt8(ascii: "b"), UInt8(ascii: "f"), UInt8(ascii: "n"), UInt8(ascii: "r"), UInt8(ascii: "t"):
            return true
        default: return false
        }
    }

    /// The UTF-16 unit of the `\uXXXX` at `i`, or nil.
    private static func unit(_ s: [UInt8], _ i: Int) -> UInt16? {
        guard i + 5 < s.count, s[i] == backslash, s[i + 1] == UInt8(ascii: "u") else { return nil }
        var v: UInt16 = 0
        for b in s[(i + 2)...(i + 5)] {
            switch b {
            case 0x30...0x39: v = v << 4 | UInt16(b - 0x30)
            case 0x41...0x46: v = v << 4 | UInt16(b - 0x41 + 10)
            case 0x61...0x66: v = v << 4 | UInt16(b - 0x61 + 10)
            default: return nil
            }
        }
        return v
    }

    /// `source` with every string literal made valid JSON: a backslash that starts no JSON escape is doubled (so
    /// "\sqrt" reads as \sqrt), raw line breaks and tabs are escaped, other control characters are dropped. Text
    /// outside strings is left alone.
    static func repairJsonStrings(_ source: String) -> String { String(decoding: repaired(Array(source.utf8)), as: UTF8.self) }

    private static func repaired(_ s: [UInt8]) -> [UInt8] {
        var out: [UInt8] = []
        out.reserveCapacity(s.count + 64)
        var inString = false
        var i = 0
        while i < s.count {
            let c = s[i]
            if c == quote {
                inString.toggle()
            } else if inString {
                if c == backslash {
                    if i + 1 < s.count, isEscape(s[i + 1]) {
                        out.append(c)
                        i += 1
                    } else if unit(s, i) != nil {
                        out.append(contentsOf: s[i...(i + 4)])
                        i += 5
                    } else {
                        out.append(c)
                    }
                } else if c < 0x20 {
                    if c == 0x0A { out.append(contentsOf: [backslash, UInt8(ascii: "n")]) }
                    if c == 0x09 { out.append(contentsOf: [backslash, UInt8(ascii: "t")]) }
                    i += 1
                    continue
                }
            }
            out.append(s[i])
            i += 1
        }
        return out
    }

    /// Without the `\ud83d` escapes that stand alone: half a character has no Swift string (the parser would leave
    /// a replacement character, which the sanitizers could not tell from one the model meant).
    private static func withoutHalves(_ s: [UInt8]) -> [UInt8] {
        var out: [UInt8] = []
        out.reserveCapacity(s.count)
        var i = 0
        while i < s.count {
            guard s[i] == backslash, i + 1 < s.count else {
                out.append(s[i])
                i += 1
                continue
            }
            var length = 2
            if let first = unit(s, i) {
                length = 6
                if UTF16.isLeadSurrogate(first), let second = unit(s, i + 6), UTF16.isTrailSurrogate(second) {
                    length = 12
                } else if UTF16.isSurrogate(first) {
                    i += 6
                    continue
                }
            }
            out.append(contentsOf: s[i..<(i + length)])
            i += length
        }
        return out
    }

    /// The value of the JSON in `text`, or nil when there is none: the text as it is, else what lies between its
    /// first "{" and its last "}", each also tried repaired.
    static func parseModelJson(_ text: String) -> JSONValue? {
        let whole = Array(SolveText.trim(text).utf8)
        var candidates = [whole]
        if let start = whole.firstIndex(of: UInt8(ascii: "{")), let end = whole.lastIndex(of: UInt8(ascii: "}")), end > start,
            start > 0 || end < whole.count - 1
        {
            candidates.append(Array(whole[start...end]))
        }
        for candidate in candidates where !candidate.isEmpty {
            if let value = try? JSONValue(parsing: Data(withoutHalves(candidate))) { return value }
            if let value = try? JSONValue(parsing: Data(withoutHalves(repaired(candidate)))) { return value }
        }
        return nil
    }
}
