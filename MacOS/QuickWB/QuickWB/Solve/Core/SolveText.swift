import Foundation

/// JavaScript's string and number rules where the solve modules depend on them. Lengths and cuts are in UTF-16 units.
enum SolveText {
    /// `\s` of JavaScript, for use inside a character class (ICU's own differs).
    static let space = #"\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"#

    /// A fixed pattern. Write `\z` for the end: `$` also matches before a final line break here.
    static func regex(_ pattern: String) -> NSRegularExpression { try! NSRegularExpression(pattern: pattern) }

    /// "step" -> "[sS][tT][eE][pP]": ASCII letters in either case, as the `i` flag means in JavaScript.
    static func anyCase(_ word: String) -> String {
        word.map { $0.isASCII && $0.isLetter ? "[\($0.lowercased())\($0.uppercased())]" : String($0) }.joined()
    }

    /// `s.replace(re, '$1')` with the g flag; `template` as NSRegularExpression has it: a backslash is written twice.
    static func replace(_ re: NSRegularExpression, _ s: String, _ template: String) -> String {
        guard matches(re, s) else { return s }
        return re.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: s.utf16.count), withTemplate: template)
    }

    static func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(location: 0, length: s.utf16.count)) != nil
    }

    static func trim(_ s: String) -> String { Expr.trim(s) }

    static func trimEnd(_ s: String) -> String {
        var units = Array(s.utf16)[...]
        while let last = units.last, Expr.isSpace(last) { units.removeLast() }
        return Expr.string(units)
    }

    /// `s.slice(0, count)`, without the half of a surrogate pair the cut may leave.
    static func cut(_ s: String, _ count: Int) -> String {
        let units = s.utf16
        guard units.count > count else { return s }
        var kept = Array(units.prefix(Swift.max(0, count)))
        if let last = kept.last, UTF16.isLeadSurrogate(last) { kept.removeLast() }
        return Expr.string(kept)
    }

    /// `===` of two strings: unit by unit ("é" typed in two ways is two texts).
    static func same(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

    /// `s.includes(part)`, unit by unit.
    static func includes(_ s: String, _ part: String) -> Bool { s.utf8.firstRange(of: part.utf8) != nil }

    /// `s.replace(/\s+/g, ' ').trim()`
    static func collapse(_ s: String) -> String {
        var out: [UInt16] = []
        for u in s.utf16 {
            if !Expr.isSpace(u) { out.append(u) } else if let last = out.last, last != 0x20 { out.append(0x20) }
        }
        if out.last == 0x20 { out.removeLast() }
        return Expr.string(out)
    }

    /// `s.replace(/\r\n?/g, '\n')`
    static func unifyBreaks(_ s: String) -> String {
        guard s.utf8.contains(0x0D) else { return s }
        var out: [UInt8] = []
        out.reserveCapacity(s.utf8.count)
        var afterReturn = false
        for b in s.utf8 {
            if b == 0x0D { out.append(0x0A) } else if !(b == 0x0A && afterReturn) { out.append(b) }
            afterReturn = b == 0x0D
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// JSON.stringify of a string.
    static func quoted(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\0"..<" ": out += "\\u00" + (u.value < 16 ? "0" : "") + String(u.value, radix: 16)
            default: out.unicodeScalars.append(u)
            }
        }
        return out + "\""
    }

    // MARK: Numbers

    /// Math.max / Math.min: NaN when either is.
    static func max(_ a: Double, _ b: Double) -> Double { a.isNaN || b.isNaN ? .nan : Swift.max(a, b) }
    static func min(_ a: Double, _ b: Double) -> Double { a.isNaN || b.isNaN ? .nan : Swift.min(a, b) }

    static func isFinite(_ r: Rect) -> Bool { r.x.isFinite && r.y.isFinite && r.w.isFinite && r.h.isFinite }

    private static let reDecimal = regex(#"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\z"#)

    /// `Number(text)`: '' is 0, anything that is not a number NaN.
    static func number(_ text: String) -> Double {
        let s = trim(text)
        if s.isEmpty { return 0 }
        if matches(reDecimal, s) { return Double(s) ?? .nan }
        switch s {
        case "Infinity", "+Infinity": return .infinity
        case "-Infinity": return -.infinity
        default: break
        }
        guard s.utf8.first == UInt8(ascii: "0"), s.utf8.count > 2 else { return .nan }
        let radix: Double
        switch s.utf8[s.utf8.index(after: s.startIndex)] {
        case UInt8(ascii: "x"), UInt8(ascii: "X"): radix = 16
        case UInt8(ascii: "o"), UInt8(ascii: "O"): radix = 8
        case UInt8(ascii: "b"), UInt8(ascii: "B"): radix = 2
        default: return .nan
        }
        var v = 0.0
        for b in s.utf8.dropFirst(2) {
            guard let d = Character(Unicode.Scalar(b)).hexDigitValue, Double(d) < radix else { return .nan }
            v = v * radix + Double(d)
        }
        return v
    }
}
