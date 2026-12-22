import Foundation

/// src/solve/latex.ts: repairs for the LaTeX in the solver's text. What counts as a formula is decided by
/// MathSegments, which also draws it.
enum SolveLatex {
    private static let reFormFeed = SolveText.regex(#"\x0C(?=[A-Za-z])"#)
    private static let reBackspace = SolveText.regex(#"\x08(?=[A-Za-z])"#)
    private static let reTab = SolveText.regex(#"\t(?=[A-Za-z])"#)
    private static let reReturn = SolveText.regex(#"\r(?!\n)(?=[A-Za-z])"#)
    private static let reBreakInText = SolveText.regex(#"\n(?=(?:eq|abla|otin)(?![A-Za-z]))"#)
    private static let reBreakInMath = SolveText.regex(#"\n(?=(?:eq|abla|otin|u)(?![A-Za-z]))"#)

    /// A backslash and an n written as text between the formulas (a model that escapes its line breaks twice): a
    /// line break, unless it starts a command such as \neq or \nabla.
    private static let reLiteralNewline = SolveText.regex(
        #"(?<!\\)\\n(?!(?:eq|eg|e|abla|otin|otag|ot|u|i|olimits|leq|geq|less|gtr|mid|parallel|sim|cong|rightarrow|leftarrow|Rightarrow|Leftarrow|leftrightarrow|subseteq|supseteq|exists|atural|ormalsize|ewline|onumber|earrow|warrow|vdash|vDash|prec|succ|ll|gg)(?![A-Za-z]))"#)

    private static func breakLiterals(_ s: String) -> String { SolveText.replace(reLiteralNewline, s, "\n") }

    /// Undo JSON escapes that ate the start of a LaTeX command: a model that writes "\frac" with one backslash sends
    /// a form feed followed by "rac" (likewise \beta, \neq, \times, \right). Tabs and carriage returns are only
    /// repaired inside a formula.
    static func restoreLatexEscapes(_ source: String) -> String {
        var s = SolveText.replace(reFormFeed, source, #"\\f"#)
        s = SolveText.replace(reBackspace, s, #"\\b"#)
        s = SolveText.replace(reBreakInText, s, #"\\n"#)
        let fixTabs = s.utf8.contains { $0 == 0x09 || $0 == 0x0D }
        if !fixTabs && !SolveText.includes(s, "\\n") { return s }
        return MathSegments.parseMath(s).map { segment in
            guard segment.isMath else { return breakLiterals(segment.src) }
            return fixTabs ? SolveText.replace(reReturn, SolveText.replace(reTab, segment.src, #"\\t"#), #"\\r"#) : segment.src
        }.joined()
    }

    /// `source` with its display formulas made inline (for a one-line field behind a prefix).
    static func inlineMath(_ source: String) -> String {
        MathSegments.parseMath(source).map { segment in
            if case .math(_, let tex, true) = segment { return "$\(SolveText.trim(tex))$" }
            return segment.src
        }.joined()
    }

    /// `[\p{L}\p{N}]`
    private static func isWordCharacter(_ s: Unicode.Scalar) -> Bool {
        switch s.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber, .letterNumber, .otherNumber: return true
        default: return false
        }
    }

    /// `source` with a space between a word and an inline formula written right against it ("should be$0$" reads
    /// "should be0" on the board). Left alone when the formula continues the word: an exponent or index (cm$^2$),
    /// an argument (f$(x)$), a prime.
    static func spaceBeforeMath(_ source: String) -> String {
        if !MathSegments.hasMathMarkup(source) { return source }
        var out = ""
        var prose = false
        for segment in MathSegments.parseMath(source) {
            if case .math(_, let tex, false) = segment, prose, let last = out.unicodeScalars.last, isWordCharacter(last),
                let first = tex.unicodeScalars.first(where: { !($0.value < 0x10000 && Expr.isSpace(UInt16($0.value))) }),
                first == "\\" || isWordCharacter(first)
            {
                out += " "
            }
            out += segment.src
            prose = !segment.isMath
        }
        return out
    }

    /// Where to cut `source` so that at most `max` characters (UTF-16) stay: before the formula the cut would fall
    /// into, unless that leaves nothing.
    static func mathSafeCut(_ source: String, _ max: Int) -> Int {
        var at = 0
        for segment in MathSegments.parseMath(source) {
            let end = at + segment.src.utf16.count
            if end > max { return segment.isMath && at > 0 ? at : max }
            at = end
        }
        return max
    }

    /// restoreLatexEscapes for a field that is ALL maths (a step's display maths, no dollar signs). Line breaks are
    /// kept for displayMath.
    static func restoreMathEscapes(_ source: String) -> String {
        var s = SolveText.replace(reFormFeed, source, #"\\f"#)
        s = SolveText.replace(reBackspace, s, #"\\b"#)
        s = SolveText.replace(reTab, s, #"\\t"#)
        s = SolveText.replace(reReturn, s, #"\\r"#)
        s = SolveText.replace(reBreakInMath, s, #"\\n"#)
        return breakLiterals(s)
    }

    /// Environments that already arrange several lines themselves.
    private static let reMultiline = SolveText.regex(
        #"\\begin\{(?:aligned|gathered|alignedat|split|array|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|cases)\}"#)
    private static let reDollar = SolveText.regex(#"(?<!\\)\$"#)
    private static let reAlign = SolveText.regex(#"(?<!\\)&"#)
    private static let reBreak = SolveText.regex("[\(SolveText.space)]*\\n[\(SolveText.space)]*")

    /// What `tex` holds between `open` and `close`, nil when it is not wrapped in them.
    private static func unwrapped(_ tex: String, _ open: String, _ close: String) -> String? {
        let units = Array(tex.utf16)
        let (o, c) = (Array(open.utf16), Array(close.utf16))
        guard units.count >= o.count + c.count, units.starts(with: o), units.suffix(c.count).elementsEqual(c) else { return nil }
        return Expr.string(units[o.count..<(units.count - c.count)])
    }

    /// The rows of `tex`: split at line breaks and at \\.
    private static func rows(_ tex: String) -> [String] {
        let units = Array(tex.utf16)
        var out: [String] = []
        var start = 0
        var i = 0
        func end(_ length: Int) {
            let row = Expr.trim(units[start..<i])
            if !row.isEmpty { out.append(Expr.string(row)) }
            i += length
            start = i
        }
        while i < units.count {
            if units[i] == MathSegments.Unit.newline {
                end(1)
            } else if units[i] == MathSegments.Unit.backslash, i + 1 < units.count, units[i + 1] == MathSegments.Unit.backslash {
                end(2)
            } else {
                i += 1
            }
        }
        end(0)
        return out
    }

    /// A step's display maths (LaTeX without delimiters) as ONE line of source for a $$…$$ formula: surrounding
    /// delimiters the model added anyway are dropped, line breaks become \\, and several lines are set in an
    /// `aligned` environment when they have & alignment points, else in `gathered`. A single line stays as it is.
    /// '' for nothing.
    static func displayMath(_ source: String) -> String {
        var tex = SolveText.trim(source)
        if let inner = unwrapped(tex, "$$", "$$") ?? unwrapped(tex, "\\[", "\\]") {
            tex = SolveText.trim(inner)
        } else if let inner = unwrapped(tex, "$", "$"), !inner.utf8.contains(UInt8(ascii: "$")) {
            tex = SolveText.trim(inner)
        }
        // A $ left inside would end the formula early: the field is maths only.
        tex = SolveText.replace(reDollar, tex, "")
        let rows = rows(tex)
        if rows.isEmpty { return "" }
        if SolveText.matches(reMultiline, tex) { return SolveText.replace(reBreak, tex, " ") }
        let aligned = rows.contains { SolveText.matches(reAlign, $0) }
        // A lone & outside an environment is an error in TeX.
        if rows.count == 1 && !aligned { return rows[0] }
        let env = aligned ? "aligned" : "gathered"
        return "\\begin{\(env)}\(rows.joined(separator: " \\\\ "))\\end{\(env)}"
    }
}
