import Foundation

/// The text side of equation mode: what a text element holds (`$$tex$$`) and the LaTeX the math field edits
/// (src/math/equation.ts).
enum EquationText {
    /// Typed words that insert a template (`#?` is a slot).
    static let equationShortcuts: [String: String] = [
        "int": #"\int_{#?}^{#?}#?\,d#?"#,
        "iint": #"\iint_{#?}#?\,dA"#,
        "oint": #"\oint_{#?}#?\,d#?"#,
        "sum": #"\sum_{#?}^{#?}#?"#,
        "prod": #"\prod_{#?}^{#?}#?"#,
        "lim": #"\lim_{#?\to#?}#?"#,
        "sqrt": #"\sqrt{#?}"#,
        "nthroot": #"\sqrt[#?]{#?}"#,
        "infinity": #"\infty"#,
    ]

    /// LaTeX for what was typed before the field could take it: its templates are filled in here.
    static func typedTex(_ typed: String) -> String {
        shortcutWords.replace(typed) { match, _, _ in
            (equationShortcuts[match] ?? match).replacingOccurrences(of: "#?", with: "\\placeholder{}", options: .literal)
        }
    }

    /// Drop the optional slots (limits, powers, indices) that were left empty.
    static func dropUnusedSlots(_ tex: String) -> String {
        // Typed or pasted as LaTeX: the field itself does not know it.
        var out = infinity.replace(tex) { _, _, _ in "\\infty" }
        // A space where a command would otherwise run into the next letter (\int_{}x).
        out = emptyScript.replace(out) { _, at, all in endsWithCommand(all, at) ? " " : "" }
        out = MathSegments.trim(emptyRootIndex.replace(out) { _, _, _ in "\\sqrt" })
        // Nothing but boxes (an empty fraction or root) is no equation.
        let content = boxes.replace(placeholder.replace(out) { _, _, _ in "" }) { _, _, _ in "" }
        return content.isEmpty ? "" : out
    }

    /// The field's LaTeX for a text that is one formula, '' for no text, nil for anything else.
    static func equationTex(_ text: String) -> String? {
        let t = MathSegments.trim(text)
        if t.isEmpty { return "" }
        let segments = MathSegments.parseMath(t)
        guard segments.count == 1, case .math(_, let tex, _) = segments[0] else { return nil }
        return MathSegments.trim(displayStyle.replace(tex) { _, _, _ in "" })
    }

    /// For text being typed when equation mode is switched on; nil when it cannot become one equation.
    static func textToTex(_ text: String) -> String? {
        if let formula = equationTex(text) { return formula }
        let t = MathSegments.trim(text)
        if t.utf8.contains(0x0A) { return nil }
        if !MathSegments.hasProse(t), !t.utf8.contains(0x24) { return t }
        var escaped = String.UnicodeScalarView()
        for c in t.unicodeScalars {
            switch c {
            case "\\": escaped.append(contentsOf: "\\textbackslash{}".unicodeScalars)
            case "^": escaped.append(contentsOf: "\\textasciicircum{}".unicodeScalars)
            case "~": escaped.append(contentsOf: "\\textasciitilde{}".unicodeScalars)
            case "{", "}", "$", "&", "#", "%", "_":
                escaped.append("\\")
                escaped.append(c)
            default: escaped.append(c)
            }
        }
        return "\\text{" + String(escaped) + "}"
    }

    /// What the element holds for the field's LaTeX.
    static func texToText(_ tex: String) -> String {
        let out = dropUnusedSlots(tex)
        return out.isEmpty ? "" : "$$" + out + "$$"
    }

    // MARK: - Patterns

    /// JavaScript's `\s`: ICU's own differs.
    private static let s = #"[\t\n\u000B\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]"#
    private static let placeholderPattern = #"\\placeholder(?:\[[^\]]*\])?\{"# + s + #"*\}"#
    /// Nothing typed: slots, spaces and the arrow of a limit.
    private static let unused = "(?:" + placeholderPattern + #"|\\to(?![A-Za-z])|\\rightarrow(?![A-Za-z])|"# + s + ")*"

    private static let placeholder = Pattern(placeholderPattern)
    private static let emptyScript = Pattern(#"(?<!\\)[_^](?:\{"# + unused + #"\}|"# + placeholderPattern + ")")
    private static let emptyRootIndex = Pattern(#"\\sqrt\["# + unused + #"\]"#)
    private static let infinity = Pattern(#"\\infinity(?![A-Za-z])"#)
    private static let boxes = Pattern(#"\\(?:[dt]?frac|sqrt)(?![A-Za-z])|[{}]|"# + s)
    private static let displayStyle = Pattern(#"\A\\displaystyle(?![A-Za-z])"#)
    private static let shortcutWords: Pattern = {
        let words = equationShortcuts.keys.sorted { ($0.count, $1) > ($1.count, $0) }
        return Pattern(#"(?<![\\A-Za-z])(?:"# + words.joined(separator: "|") + ")")
    }()

    /// `/\\[A-Za-z]+$/` on the text before `at`.
    private static func endsWithCommand(_ s: NSString, _ at: Int) -> Bool {
        var i = at
        while i > 0, MathSegments.isLetter(s.character(at: i - 1)) { i -= 1 }
        return i < at && i > 0 && s.character(at: i - 1) == MathSegments.Unit.backslash
    }

    private struct Pattern: @unchecked Sendable {
        private let regex: NSRegularExpression?
        init(_ pattern: String) {
            regex = try? NSRegularExpression(pattern: pattern)
            assert(regex != nil, pattern)
        }

        /// `replace(/…/g, (match, at, all) => …)`
        func replace(_ text: String, _ with: (String, Int, NSString) -> String) -> String {
            let all = text as NSString
            guard let matches = regex?.matches(in: text, range: NSRange(location: 0, length: all.length)), !matches.isEmpty else { return text }
            let out = NSMutableString()
            var from = 0
            for m in matches {
                out.append(all.substring(with: NSRange(location: from, length: m.range.location - from)))
                out.append(with(all.substring(with: m.range), m.range.location, all))
                from = NSMaxRange(m.range)
            }
            out.append(all.substring(from: from))
            return out as String
        }
    }
}
