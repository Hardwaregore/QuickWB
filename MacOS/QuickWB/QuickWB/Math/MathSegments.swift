import Foundation

/// Splits element text into plain text and LaTeX formulas (src/math/segments.ts).
///
///  - $...$      inline. The opening $ is not followed by a space, the closing $ is not preceded by a space nor
///               followed by a digit, and both are on the same line, so "$5 and $10" stays text.
///  - $$...$$    display (on its own line, centred).
///  - \( \)      inline.        \[ \]   display.
///  - \$         a literal dollar sign.
///  - a line that is nothing but LaTeX (a known command, no prose) needs no delimiters: `\int_0^1 x^2 dx`.
///    So does a \begin{…} … \end{…} block.
///
/// Every segment keeps its source (`src`), so joining the sources gives the input back.
enum MathSegments {
    enum Segment: Equatable, Sendable {
        /// `text` is what is shown (`\$` -> `$`).
        case text(src: String, text: String)
        case math(src: String, tex: String, display: Bool)

        var src: String {
            switch self {
            case .text(let src, _), .math(let src, _, _): return src
            }
        }
        var isMath: Bool { if case .math = self { return true } else { return false } }
        /// Plain text that is shown exactly as typed.
        var isLiteral: Bool { if case .text(let src, let text) = self { return src.utf8.elementsEqual(text.utf8) } else { return false } }
    }

    /// Longer "formulas" (and unclosed openers further apart than this) stay plain text. UTF-16 units.
    static let maxTexLength = 2000
    /// Formulas typeset per element; anything after that stays plain text.
    static let maxFormulas = 200

    /// Cheap test: can this text differ from plain text at all?
    static func hasMathMarkup(_ text: String) -> Bool {
        text.utf8.contains { $0 == Unit8.dollar || $0 == Unit8.backslash }
    }

    /// Words outside commands and braces that are not variables or differentials.
    static func hasProse(_ line: String) -> Bool { hasProse(Array(line.utf16)[...]) }

    static func parseMath(_ text: String) -> [Segment] {
        // Nothing to find: one text segment (none for ''), as the scan would give.
        if !hasMathMarkup(text) { return text.isEmpty ? [] : [.text(src: text, text: text)] }
        let t = Array(text.utf16)
        var out: [Segment] = []
        var plain = 0 // start of the pending plain run
        var formulas = 0
        var i = 0
        var ends: [ArraySlice<UInt16>: Int]?

        func string(_ from: Int, _ to: Int) -> String { String(decoding: t[from..<to], as: UTF16.self) }
        func flush(_ to: Int) {
            guard to > plain else { return }
            let s = string(plain, to)
            out.append(.text(src: s, text: s))
        }
        /// A formula from i to its end with the given delimiter lengths; false when it is not one.
        func formula(_ open: Int, _ close: Int, _ closeAt: Int, _ display: Bool) -> Bool {
            guard closeAt >= 0, formulas < maxFormulas, closeAt >= i + open else { return false }
            let tex = t[(i + open)..<closeAt]
            if tex.allSatisfy(isSpace) || tex.count > maxTexLength || hasBlankLine(tex) { return false }
            flush(i)
            out.append(.math(src: string(i, closeAt + close), tex: String(decoding: tex, as: UTF16.self), display: display))
            formulas += 1
            i = closeAt + close
            plain = i
            return true
        }

        while i < t.count {
            let c = t[i]
            let next: UInt16? = i + 1 < t.count ? t[i + 1] : nil
            // Only reached outside formulas, so a line start here is really plain text.
            if i == 0 || t[i - 1] == Unit.newline, formulas < maxFormulas {
                let end = bareEnd(t, i, &ends)
                if end >= 0 {
                    flush(i)
                    let src = t[i..<end]
                    let block = src.contains(Unit.newline)
                    let tex = String(decoding: trim(src), as: UTF16.self)
                    out.append(.math(src: string(i, end), tex: block ? tex : "\\displaystyle " + tex, display: block))
                    formulas += 1
                    i = end
                    plain = i
                    continue
                }
            }
            if c == Unit.backslash {
                if next == Unit.dollar {
                    flush(i)
                    out.append(.text(src: "\\$", text: "$"))
                    i += 2
                    plain = i
                } else if next == Unit.parenOpen {
                    if !formula(2, 2, findClose(t, i + 2, Unit.backslash, Unit.parenClose), false) { i += 2 }
                } else if next == Unit.bracketOpen {
                    if !formula(2, 2, findClose(t, i + 2, Unit.backslash, Unit.bracketClose), true) { i += 2 }
                } else {
                    i += next == Unit.backslash ? 2 : 1
                }
            } else if c == Unit.dollar {
                if next == Unit.dollar {
                    if !formula(2, 2, findClose(t, i + 2, Unit.dollar, Unit.dollar), true) { i += 2 }
                } else if next.map(isSpace) ?? true || !formula(1, 1, findInlineClose(t, i + 1), false) {
                    i += 1
                }
            } else {
                i += 1
            }
        }
        flush(t.count)
        return out
    }
}

// MARK: - Scanning (UTF-16 units, as in JavaScript)

extension MathSegments {
    enum Unit {
        static let newline: UInt16 = 0x0A, dollar: UInt16 = 0x24, parenOpen: UInt16 = 0x28, parenClose: UInt16 = 0x29
        static let colon: UInt16 = 0x3A, bracketOpen: UInt16 = 0x5B, backslash: UInt16 = 0x5C, bracketClose: UInt16 = 0x5D
        static let braceOpen: UInt16 = 0x7B, braceClose: UInt16 = 0x7D, space: UInt16 = 0x20, tab: UInt16 = 0x09, star: UInt16 = 0x2A
    }
    private enum Unit8 { static let dollar: UInt8 = 0x24, backslash: UInt8 = 0x5C }

    /// JavaScript's `\s` (also what `trim()` removes).
    static func isSpace(_ u: UInt16) -> Bool {
        switch u {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }
    static func isDigit(_ u: UInt16) -> Bool { u >= 0x30 && u <= 0x39 }
    /// [A-Za-z]
    static func isLetter(_ u: UInt16) -> Bool { (u >= 0x41 && u <= 0x5A) || (u >= 0x61 && u <= 0x7A) }

    /// `String.prototype.trim`.
    static func trim(_ s: ArraySlice<UInt16>) -> ArraySlice<UInt16> {
        guard let from = s.firstIndex(where: { !isSpace($0) }), let to = s.lastIndex(where: { !isSpace($0) }) else { return s.prefix(0) }
        return s[from...to]
    }
    static func trim(_ s: String) -> String { String(decoding: trim(Array(s.utf16)[...]), as: UTF16.self) }

    /// `\n[ \t]*\n`
    private static func hasBlankLine(_ s: ArraySlice<UInt16>) -> Bool {
        var open = false
        for u in s {
            if u == Unit.newline {
                if open { return true }
                open = true
            } else if u != Unit.space && u != Unit.tab {
                open = false
            }
        }
        return false
    }

    /// Index of the closing delimiter (two units) of a multi-line formula starting at `from`, or -1.
    private static func findClose(_ t: [UInt16], _ from: Int, _ a: UInt16, _ b: UInt16) -> Int {
        let end = min(t.count, from + maxTexLength + 1)
        var j = from
        while j < end {
            if t[j] == a, j + 1 < t.count, t[j + 1] == b { return j }
            if t[j] == Unit.backslash { j += 1 } // an escaped character (\$, \\) never closes
            j += 1
        }
        return -1
    }

    /// Index of the `$` closing inline math opened just before `from`, or -1.
    private static func findInlineClose(_ t: [UInt16], _ from: Int) -> Int {
        let end = min(t.count, from + maxTexLength + 1)
        var j = from
        while j < end {
            let c = t[j]
            if c == Unit.newline { return -1 }
            if c == Unit.backslash {
                if j + 1 < t.count, t[j + 1] == Unit.newline { return -1 }
                j += 1
            } else if c == Unit.dollar {
                // The first dollar sign decides: never pair across another one.
                return j > from && !isSpace(t[j - 1]) && !(j + 1 < t.count && isDigit(t[j + 1])) ? j : -1
            }
            j += 1
        }
        return -1
    }

    /// Commands that mark an undelimited line as a formula.
    private static let bareCommands: Set<[UInt16]> = {
        var all = """
            frac dfrac tfrac binom dbinom tbinom sqrt nt int iint iiint oint sum prod lim infty infinity partial nabla cdot times div pm mp \
            le leq ge geq ne neq approx equiv sim propto to leftarrow Leftarrow rightarrow Rightarrow leftrightarrow Leftrightarrow \
            mapsto in notin subset subseteq cup cap forall exists vec hat bar overline underline dot ddot tilde \
            mathbb mathbf mathrm mathcal left begin sec csc cot log ln exp det gcd max min \
            alpha beta gamma Gamma delta Delta epsilon varepsilon zeta eta theta Theta vartheta varTheta iota kappa lambda Lambda \
            mu nu xi Xi pi Pi rho sigma Sigma tau upsilon Upsilon phi Phi varphi varPhi chi psi Psi omega Omega
            """.split(separator: " ").map(String.init)
        for f in ["sin", "cos", "tan"] { all += [f, f + "h", "arc" + f, "arc" + f + "h"] }
        return Set(all.map { Array($0.utf16) })
    }()

    private static func hasBareCommand(_ s: ArraySlice<UInt16>) -> Bool {
        var i = s.startIndex
        while i < s.endIndex {
            guard s[i] == Unit.backslash else { i += 1; continue }
            var j = i + 1
            while j < s.endIndex, isLetter(s[j]) { j += 1 }
            if j > i + 1, bareCommands.contains(Array(s[(i + 1)..<j])) { return true }
            i = j
        }
        return false
    }

    /// Delimited math on the line (the scanner's job), or a Windows path.
    private static func isNotBare(_ s: ArraySlice<UInt16>) -> Bool {
        var run = 0 // backslashes just before i
        for i in s.indices {
            let u = s[i]
            if u == Unit.dollar { return true }
            if u == Unit.backslash {
                run += 1
                if i - 2 >= s.startIndex, s[i - 1] == Unit.colon, isLetter(s[i - 2]), i - 3 < s.startIndex || !isLetter(s[i - 3]) { return true }
                continue
            }
            if run % 2 == 1, u == Unit.parenOpen || u == Unit.parenClose || u == Unit.bracketOpen || u == Unit.bracketClose { return true }
            run = 0
        }
        return false
    }

    private static let shortWords: Set<[UInt16]> = Set(
        ["be", "do", "if", "in", "is", "it", "my", "of", "or", "so", "to", "we"].map { Array($0.utf16) })
    private static let beginName = Array("begin".utf16)
    private static let endName = Array("end".utf16)

    /// End of a `{…}` without braces inside that opens at `i`, or nil.
    private static func flatGroupEnd(_ s: ArraySlice<UInt16>, _ i: Int) -> Int? {
        guard i < s.endIndex, s[i] == Unit.braceOpen else { return nil }
        var j = i + 1
        while j < s.endIndex, s[j] != Unit.braceOpen, s[j] != Unit.braceClose { j += 1 }
        return j < s.endIndex && s[j] == Unit.braceClose ? j + 1 : nil
    }

    private static func hasProse(_ line: ArraySlice<UInt16>) -> Bool {
        // \begin{name}{columns} and \end{name} go first, then every balanced {…}, inside out.
        var rest: [UInt16] = []
        rest.reserveCapacity(line.count)
        var i = line.startIndex
        while i < line.endIndex {
            if line[i] == Unit.backslash {
                let after = line[(i + 1)...]
                let name = after.starts(with: beginName) ? beginName.count : after.starts(with: endName) ? endName.count : 0
                if name > 0 {
                    var j = i + 1 + name
                    while j < line.endIndex, isSpace(line[j]) { j += 1 }
                    if let end = flatGroupEnd(line, j) {
                        rest.append(Unit.space)
                        i = flatGroupEnd(line, end) ?? end
                        continue
                    }
                }
            }
            rest.append(line[i])
            i += 1
        }
        var flat: [UInt16] = []
        flat.reserveCapacity(rest.count)
        var opened: [Int] = []
        for u in rest {
            if u == Unit.braceOpen {
                opened.append(flat.count)
            } else if u == Unit.braceClose, let at = opened.popLast() {
                flat.removeSubrange(at...)
                flat.append(Unit.space)
                continue
            }
            flat.append(u)
        }
        // Commands become spaces; what is left between non-letters are the words.
        var plain: [UInt16] = []
        plain.reserveCapacity(flat.count)
        i = 0
        while i < flat.count {
            if flat[i] == Unit.backslash, i + 1 < flat.count, isLetter(flat[i + 1]) {
                i += 1
                while i < flat.count, isLetter(flat[i]) { i += 1 }
                plain.append(Unit.space)
            } else {
                plain.append(flat[i])
                i += 1
            }
        }
        var word: [UInt16] = []
        for scalar in String(decoding: plain, as: UTF16.self).unicodeScalars {
            if isUnicodeLetter(scalar) {
                word.append(contentsOf: UTF16.encode(scalar)!)
            } else if !word.isEmpty {
                if isProseWord(word) { return true }
                word.removeAll(keepingCapacity: true)
            }
        }
        return !word.isEmpty && isProseWord(word)
    }

    /// `\p{L}`
    private static func isUnicodeLetter(_ s: Unicode.Scalar) -> Bool {
        if s.value < 0x80 { return isLetter(UInt16(s.value)) }
        switch s.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: return true
        default: return false
        }
    }

    private static func isProseWord(_ w: [UInt16]) -> Bool {
        if shortWords.contains(w.map { $0 >= 0x41 && $0 <= 0x5A ? $0 + 0x20 : $0 }) { return true }
        guard w.count >= 3 else { return false }
        let vowels: [UInt16] = [0x61, 0x65, 0x69, 0x6F, 0x75]
        guard w.contains(where: { $0 >= 0x80 || vowels.contains($0) }) else { return false }
        // Not a chain of differentials (dxdy).
        let differentials = w.count % 2 == 0 && w.indices.allSatisfy { $0 % 2 == 0 ? w[$0] == 0x64 : w[$0] >= 0x61 && w[$0] <= 0x7A }
        return !differentials
    }

    /// Name in the first `\begin{name}` of the line, or nil.
    private static func environment(_ line: ArraySlice<UInt16>) -> ArraySlice<UInt16>? {
        for i in line.indices where line[i] == Unit.backslash && line[(i + 1)...].starts(with: beginName) {
            var j = i + 1 + beginName.count
            while j < line.endIndex, isSpace(line[j]) { j += 1 }
            guard j < line.endIndex, line[j] == Unit.braceOpen else { continue }
            let from = j + 1
            j = from
            while j < line.endIndex, isLetter(line[j]) { j += 1 }
            guard j > from else { continue }
            if j < line.endIndex, line[j] == Unit.star { j += 1 }
            if j < line.endIndex, line[j] == Unit.braceClose { return line[from..<j] }
        }
        return nil
    }

    /// Where the last `\end{name}` of each name is.
    private static func environmentEnds(_ t: [UInt16]) -> [ArraySlice<UInt16>: Int] {
        var out: [ArraySlice<UInt16>: Int] = [:]
        let end = Array("\\end{".utf16)
        for i in t.indices where t[i] == Unit.backslash && t[i...].starts(with: end) {
            let from = i + end.count
            var j = from
            while j < t.count, isLetter(t[j]) { j += 1 }
            if j > from, j < t.count, t[j] == Unit.star { j += 1 }
            if j > from, j < t.count, t[j] == Unit.braceClose { out[t[from..<j]] = i }
        }
        return out
    }

    /// End of the undelimited formula starting on the line at `from`, or -1. `ends`: environmentEnds, once it is needed
    /// (a search to the end of the text for each of a hundred thousand lines that open an environment takes a minute).
    private static func bareEnd(_ t: [UInt16], _ from: Int, _ ends: inout [ArraySlice<UInt16>: Int]?) -> Int {
        func lineEnd(_ at: Int) -> Int { t[at...].firstIndex(of: Unit.newline) ?? t.count }
        var end = lineEnd(from)
        let first = t[from..<end]
        guard first.contains(Unit.backslash) else { return -1 }
        if let env = environment(first) {
            let known = ends ?? environmentEnds(t)
            ends = known
            if let last = known[env], last >= from {
                let close = Array("\\end{".utf16) + env + [Unit.braceClose]
                // One further away makes the formula too long.
                let near = from...min(last, from + maxTexLength)
                guard let at = near.first(where: { t[$0] == Unit.backslash && t[$0...].starts(with: close) }) else { return -1 }
                end = lineEnd(at)
            }
        }
        let source = t[from..<end]
        // Room for the \displaystyle put in front of it.
        if source.count > maxTexLength - 20 || hasBlankLine(source) { return -1 }
        return hasBareCommand(source) && !isNotBare(source) && !hasProse(source) ? end : -1
    }
}
