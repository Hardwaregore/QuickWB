import Foundation

/// JavaScript's number <-> text rules, which tick labels, slider values and view windows depend on.
enum GraphNumber {
    /// Math.round: halves go up, also below zero.
    static func round(_ x: Double) -> Double {
        let f = x.rounded(.down)
        guard x - f >= 0.5 else { return f }
        let up = f + 1
        return up == 0 && x < 0 ? -0.0 : up
    }

    /// Number(text) of a plain decimal number ("2.", ".5", "1e400" = infinity).
    static func parse(_ text: String) -> Double { Double(text) ?? .nan }

    /// integer x 10^exponent without float noise: Number(`${n}e${exponent}`).
    static func scaled(_ n: Double, _ exponent: Int) -> Double { parse("\(plain(n))e\(exponent)") }

    /// Number.prototype.toFixed (0...100 decimals): ties go away from zero.
    static func toFixed(_ x: Double, _ decimals: Int) -> String {
        guard x.isFinite, abs(x) < 1e21 else { return string(x) }
        let v = abs(x)
        let digits = rounded(format("%.*f", decimals + guardDigits, v), keep: decimals) { format("%.*f", 1100, v) }
        return (x < 0 ? "-" : "") + digits
    }

    /// Number.prototype.toExponential, e.g. "1.5e+6".
    static func toExponential(_ x: Double, _ decimals: Int) -> String {
        guard x.isFinite else { return string(x) }
        let (digits, exponent) = significant(abs(x), decimals + 1)
        let mantissa = digits.count > 1 ? "\(digits.prefix(1)).\(digits.dropFirst())" : digits
        return "\(x < 0 ? "-" : "")\(mantissa)e\(exponent < 0 ? "-" : "+")\(abs(exponent))"
    }

    /// Number(x.toPrecision(precision)).
    static func rounded(_ x: Double, precision: Int) -> Double {
        guard x.isFinite, x != 0 else { return x == 0 ? 0 : x }
        return parse(toExponential(x, precision - 1))
    }

    /// Number(x.toFixed(decimals)).
    static func rounded(_ x: Double, decimals: Int) -> Double { x.isFinite ? parse(toFixed(x, decimals)) : x }

    /// String(x): the shortest digits that read back as x, laid out as JavaScript does.
    static func string(_ x: Double) -> String {
        if x.isNaN { return "NaN" }
        if x.isInfinite { return x > 0 ? "Infinity" : "-Infinity" }
        if x == 0 { return "0" }
        let sign = x < 0 ? "-" : ""
        // Swift writes the same shortest digits, only the layout differs.
        var digits: [Character] = []
        var exponent = 0
        var point: Int?
        let text = abs(x).description
        var rest = text.startIndex
        while rest < text.endIndex {
            let c = text[rest]
            if c == "e" || c == "E" {
                exponent = Int(text[text.index(after: rest)...]) ?? 0
                break
            }
            if c == "." { point = digits.count } else { digits.append(c) }
            rest = text.index(after: rest)
        }
        // value = 0.digits x 10^n
        var n = (point ?? digits.count) + exponent
        while let first = digits.first, first == "0" { digits.removeFirst(); n -= 1 }
        while let last = digits.last, last == "0" { digits.removeLast() }
        let k = digits.count
        let body = String(digits)
        if k <= n && n <= 21 { return sign + body + String(repeating: "0", count: n - k) }
        if 0 < n && n <= 21 { return sign + body.prefix(n) + "." + body.dropFirst(n) }
        if -6 < n && n <= 0 { return sign + "0." + String(repeating: "0", count: -n) + body }
        let e = n - 1
        let mantissa = k == 1 ? body : "\(body.prefix(1)).\(body.dropFirst())"
        return "\(sign)\(mantissa)e\(e < 0 ? "-" : "+")\(abs(e))"
    }

    // MARK: - Digits

    /// Digits looked at past the wanted ones; only when these say "exactly half" is the whole expansion read.
    private static let guardDigits = 25

    private static func plain(_ n: Double) -> String {
        n.isFinite && abs(n) < 9e18 ? String(Int64(n)) : string(n)
    }

    private static func format(_ spec: String, _ precision: Int, _ v: Double) -> String {
        withVaList([Int32(precision), v]) { args in
            var buffer = [CChar](repeating: 0, count: precision + 340)
            let n = vsnprintf(&buffer, buffer.count, spec, args)
            // The decimal point is the process locale's.
            let digits = buffer.prefix(max(0, min(Int(n), buffer.count - 1))).map { $0 == 0x2C ? 0x2E : UInt8(bitPattern: $0) }
            return String(decoding: digits, as: UTF8.self)
        }
    }

    /// "ddd.ddddd" cut to `keep` decimals, halves up. `exact` is the full expansion.
    private static func rounded(_ text: String, keep: Int, exact: () -> String) -> String {
        var bytes = Array(text.utf8)
        guard let dot = bytes.firstIndex(of: 0x2E) else { return text }
        func isHalf(_ b: [UInt8]) -> Bool {
            b[dot + 1 + keep] == 0x35 && b[(dot + 2 + keep)...].allSatisfy { $0 == 0x30 }
        }
        if isHalf(bytes) { bytes = Array(exact().utf8) }
        let up = bytes[dot + 1 + keep] >= 0x35
        var kept = Array(bytes[..<(keep > 0 ? dot + 1 + keep : dot)])
        if up { increment(&kept) }
        return String(decoding: kept, as: UTF8.self)
    }

    /// The `count` leading digits (halves up) of v >= 0 and its decimal exponent.
    private static func significant(_ v: Double, _ count: Int) -> (String, Int) {
        func parts(_ text: String) -> ([UInt8], Int) {
            let halves = text.split(separator: "e")
            return (halves[0].utf8.filter { $0 != 0x2E }, Int(halves[1]) ?? 0)
        }
        if v == 0 { return (String(repeating: "0", count: count), 0) }
        var (digits, exponent) = parts(format("%.*e", count - 1 + guardDigits, v))
        if digits[count] == 0x35, digits[(count + 1)...].allSatisfy({ $0 == 0x30 }) {
            (digits, exponent) = parts(format("%.*e", 800, v))
        }
        let up = digits[count] >= 0x35
        var kept = Array(digits[..<count])
        if up {
            increment(&kept)
            if kept.count > count {
                kept.removeLast()
                exponent += 1
            }
        }
        return (String(decoding: kept, as: UTF8.self), exponent)
    }

    /// Adds one to the last place of a string of digits (a "." is skipped).
    private static func increment(_ digits: inout [UInt8]) {
        var i = digits.count - 1
        while i >= 0 {
            if digits[i] == 0x2E { i -= 1; continue }
            if digits[i] < 0x39 { digits[i] += 1; return }
            digits[i] = 0x30
            i -= 1
        }
        digits.insert(0x31, at: 0)
    }
}
