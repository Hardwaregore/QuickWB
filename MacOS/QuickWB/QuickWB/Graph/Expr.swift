import Foundation
import os

/// src/solve/expr.ts: a small, safe maths expression compiler for graphing. Its header is the
/// specification of the syntax (precedence, implicit multiplication, |bars|, names, LaTeX input).
/// Positions of errors are UTF-16 offsets in the NORMALIZED source, as in the web client.
struct ExprError: Error, Equatable {
    /// Short and user-presentable.
    let message: String
    let position: Int
    init(_ message: String, _ position: Int) {
        self.message = message
        self.position = position
    }
}

/// Fixed values of named constants in the expressions (the sliders of a graph). Ordered: of two names
/// that differ only in case the first one is the variable.
struct PlotScope: Equatable, Sendable, ExpressibleByDictionaryLiteral {
    private(set) var names: [String] = []
    private(set) var values: [Double] = []

    init() {}
    init(dictionaryLiteral elements: (String, Double)...) { for (name, value) in elements { self[name] = value } }

    subscript(name: String) -> Double? {
        get { names.firstIndex(of: name).map { values[$0] } }
        set {
            if let i = names.firstIndex(of: name) {
                if let newValue { values[i] = newValue } else { names.remove(at: i); values.remove(at: i) }
            } else if let newValue {
                names.append(name)
                values.append(newValue)
            }
        }
    }
}

/// A compiled expression. Evaluation never throws: domain errors and overflow give NaN / infinity.
struct CompiledExpr: Sendable {
    /// The normalized source that was compiled.
    let source: String
    /// The allowed variables that occur in the expression, in order of appearance.
    let variables: [String]
    fileprivate let program: ExprProgram

    func has(_ name: String) -> Bool { variables.contains(name) }

    /// A variable missing from `vars` evaluates to NaN.
    func evaluate(_ vars: [String: Double] = [:]) -> Double {
        program.bound { slot in .value(vars[variables[slot]] ?? .nan) }.run(0, 0)
    }

    func evaluate(_ scope: PlotScope) -> Double { function(of: nil, nil, scope)(0) }

    /// The expression as a fast function of one or two variables; the others take their value from `scope`.
    func function(of a: String?, _ b: String? = nil, _ scope: PlotScope = PlotScope()) -> ExprFunction {
        ExprFunction(program: program.bound { slot in
            let name = variables[slot]
            if name == a { return .first }
            if name == b { return .second }
            return .value(scope[name] ?? .nan)
        })
    }
}

struct ExprFunction: Sendable {
    fileprivate let program: ExprProgram
    @inline(__always) func callAsFunction(_ a: Double, _ b: Double = 0) -> Double { program.run(a, b) }
}

enum Expr {
    static let maxLength = 500
    /// Raw input may be longer (LaTeX shrinks), but not without bound.
    private static let maxRawLength = maxLength * 8
    fileprivate static let maxDepth = 100
    /// How many alternative readings of ambiguous |bars| are tried before giving up.
    private static let maxBarAttempts = 16

    // MARK: - Compiling

    /// Compile `source` (after normalizeExpr). Throws ExprError on a syntax error, an unknown name, a wrong
    /// argument count, an empty expression or one longer than 500 characters / nested deeper than 100 levels.
    static func compileExpr(_ source: String, _ allowed: [String] = ["x"]) throws -> CompiledExpr {
        if source.utf16.count > maxRawLength { throw ExprError("Expression is too long", maxLength) }
        let text = normalized(source)
        if text.isEmpty { throw ExprError("Empty expression", 0) }
        if text.count > maxLength { throw ExprError("Expression is too long", maxLength) }

        // Lower-case name -> the name as the caller spells it.
        var variables: [String: String] = [:]
        for name in allowed where !name.isEmpty && name.utf8.allSatisfy(isLetter8) {
            let lower = name.lowercased()
            if functions[lower] == nil && constants[lower] == nil && variables[lower] == nil { variables[lower] = name }
        }

        let tokens = try tokenize(text, variables)
        return try DeepStack.run(nesting(tokens)) { try parse(tokens, source: string(text)) }.get()
    }

    /// About how deep the parser will recurse.
    private static func nesting(_ tokens: [Token]) -> Int {
        var depth = 0
        var deepest = 0
        var others = 0
        for (i, t) in tokens.enumerated() {
            switch t.type {
            case .open:
                depth += 1
                deepest = max(deepest, depth)
            case .close: depth -= 1
            case .bar: others += 1
            case .function where tokens[i + 1].type != .open: others += 1
            default: break
            }
        }
        return deepest + others
    }

    private static func parse(_ tokens: [Token], source: String) throws -> CompiledExpr {
        var firstError: ExprError?
        var ambiguous = 0
        for attempt in 0..<maxBarAttempts {
            var parser = ExprParser(tokens: tokens, barChoices: attempt)
            do {
                let node = try parser.parse()
                return CompiledExpr(source: source, variables: parser.used, program: ExprProgram(node.code))
            } catch let error as ExprError {
                if firstError == nil { firstError = error }
                ambiguous = max(ambiguous, parser.ambiguousBars)
                // Every further attempt differs only in how ambiguous bars are read.
                if attempt + 1 >= 1 << min(ambiguous, 4) { break }
            }
        }
        throw firstError ?? ExprError("Invalid expression", 0)
    }

    // MARK: - Equations

    /// Positions of the top-level '=' signs ("==" is one sign); nil when the text holds an inequality.
    private static func topLevelEquals(_ s: [UInt16]) -> [(at: Int, length: Int)]? {
        var found: [(at: Int, length: Int)] = []
        var depth = 0
        var i = 0
        while i < s.count {
            let ch = s[i]
            if ch == c("(") || ch == c("[") || ch == c("{") {
                depth += 1
            } else if ch == c(")") || ch == c("]") || ch == c("}") {
                depth = max(0, depth - 1)
            } else if ch == c("=") {
                if i > 0, s[i - 1] == c("<") || s[i - 1] == c(">") || s[i - 1] == c("!") { return nil }
                let length = i + 1 < s.count && s[i + 1] == c("=") ? 2 : 1
                if depth == 0 { found.append((i, length)) }
                i += length - 1
            }
            i += 1
        }
        return found
    }

    /// Split "lhs = rhs" at its single top-level '=' (after normalizeExpr). nil when there is no '=' or more than
    /// one, or a side is empty.
    static func splitEquation(_ source: String) -> (lhs: String, rhs: String)? {
        let s = normalized(source)
        guard let signs = topLevelEquals(s), signs.count == 1 else { return nil }
        let lhs = trim(s[..<signs[0].at])
        let rhs = trim(s[(signs[0].at + signs[0].length)...])
        return lhs.isEmpty || rhs.isEmpty ? nil : (string(lhs), string(rhs))
    }

    /// Strips one leading "name =" / "name(args) =" whose name is one of `targets` ("y = x^2" with ['y'] ->
    /// "x^2"); anything else is returned normalized but otherwise unchanged.
    static func stripAssignment(_ source: String, _ targets: [String]) -> String {
        let s = normalized(source)
        guard let signs = topLevelEquals(s), let sign = signs.first else { return string(s) }
        let lhs = squash(s[..<sign.at])
        let rhs = trim(s[(sign.at + sign.length)...])
        if lhs.isEmpty || rhs.isEmpty { return string(s) }
        return targets.contains { squash(normalized($0)[...]) == lhs } ? string(rhs) : string(s)
    }

    /// Without spaces, lower case.
    private static func squash(_ s: ArraySlice<UInt16>) -> String {
        String(decoding: s.filter { $0 != 0x20 }, as: UTF16.self).lowercased()
    }

    /// normalizeExpr(s) without spaces, lower case.
    static func squash(_ s: String) -> String { squash(normalized(s)[...]) }

    // MARK: - Characters

    @inline(__always) static func c(_ s: Unicode.Scalar) -> UInt16 { UInt16(truncatingIfNeeded: s.value) }
    static func string(_ s: [UInt16]) -> String { String(decoding: s, as: UTF16.self) }
    static func string(_ s: ArraySlice<UInt16>) -> String { String(decoding: s, as: UTF16.self) }
    @inline(__always) private static func isLetter8(_ b: UInt8) -> Bool { (b | 0x20) >= 0x61 && (b | 0x20) <= 0x7A }
    @inline(__always) static func isLetter(_ b: UInt16) -> Bool { b < 0x80 && isLetter8(UInt8(truncatingIfNeeded: b)) }
    @inline(__always) static func isDigit(_ b: UInt16) -> Bool { b >= 0x30 && b <= 0x39 }

    /// JavaScript's \s and what String.trim removes.
    static func isSpace(_ code: UInt16) -> Bool { isSpaceLike(code) || code == 0xFEFF }

    /// String.prototype.trim.
    static func trim(_ s: ArraySlice<UInt16>) -> ArraySlice<UInt16> {
        var s = s
        while let first = s.first, isSpace(first) { s.removeFirst() }
        while let last = s.last, isSpace(last) { s.removeLast() }
        return s
    }
    static func trim(_ s: String) -> String { string(trim(Array(s.utf16)[...])) }

    /// s.slice(0, count) in UTF-16 units.
    static func prefix(_ s: String, _ count: Int) -> String {
        s.utf16.count <= count ? s : String(decoding: Array(s.utf16.prefix(count)), as: UTF16.self)
    }

    // MARK: - Normalization

    /// Lookup from characters of a string to replacement text.
    private static func table(_ entries: [(String, String)]) -> [UInt16: [UInt16]] {
        var out: [UInt16: [UInt16]] = [:]
        for (keys, value) in entries { for key in keys.utf16 { out[key] = Array(value.utf16) } }
        return out
    }

    private static let operatorChars = table([
        ("×✕✖·⋅∙•∗", "*"), ("÷∕⁄", "/"), ("−–—‒‐‑﹣", "-"), ("∣", "|"), ("⌋⌉", ")"),
    ])
    /// Symbols that become a name; they are kept apart from neighbouring letters and digits.
    private static let wordChars = table([
        ("π", "pi"), ("θϑ", "t"), ("∞", "inf"), ("τ", "tau"), ("φϕ", "phi"), ("√", "sqrt"), ("∛", "cbrt"), ("⌊", "floor("),
        ("⌈", "ceil("),
    ])
    private static let superscripts = table([
        ("⁰", "0"), ("¹", "1"), ("²", "2"), ("³", "3"), ("⁴", "4"), ("⁵", "5"), ("⁶", "6"), ("⁷", "7"), ("⁸", "8"), ("⁹", "9"),
        ("⁺", "+"), ("⁻", "-"), ("⁽", "("), ("⁾", ")"), ("ⁿ", "n"), ("ˣ", "x"), ("ʸ", "y"), ("ᵗ", "t"),
    ])
    private static let fractions = table([
        ("½", "1/2"), ("⅓", "1/3"), ("⅔", "2/3"), ("¼", "1/4"), ("¾", "3/4"), ("⅕", "1/5"), ("⅙", "1/6"), ("⅛", "1/8"),
    ])
    private static let latexCommands: [String: String] = [
        "cdot": "*", "times": "*", "ast": "*", "div": "/",
        "infty": " inf ", "theta": " t ", "vartheta": " t ", "varphi": " phi ",
        "lvert": "|", "rvert": "|", "vert": "|", "mid": "|",
        "lfloor": " floor(", "rfloor": ")", "lceil": " ceil(", "rceil": ")",
        "le": "≤", "leq": "≤", "ge": "≥", "geq": "≥", "ne": "≠", "neq": "≠",
    ]

    private static func isSubscript(_ code: UInt16) -> Bool { code >= 0x2080 && code <= 0x2089 }

    private static func isAlnum(_ code: UInt16) -> Bool { isLetter(code) || isDigit(code) || code == 0x2E }

    /// ASCII blanks and the Unicode spaces (no-break, en / em / thin ..., ideographic).
    private static func isSpaceLike(_ code: UInt16) -> Bool {
        code == 0x20 || (code >= 0x09 && code <= 0x0D) || code == 0xA0 || code == 0x1680 || (code >= 0x2000 && code <= 0x200A)
            || code == 0x2028 || code == 0x2029 || code == 0x202F || code == 0x205F || code == 0x3000
    }

    /// Zero-width characters, the invisible "function application" sign, and the $ / ` wrappers of pasted maths.
    private static func isIgnorable(_ code: UInt16) -> Bool {
        (code >= 0x200B && code <= 0x200D) || code == 0x2060 || code == 0x2061 || code == 0xFEFF || code == 0x24 || code == 0x60
    }

    private static func endsWithLog(_ s: [UInt16]) -> Bool {
        s.count >= 3 && s[s.count - 3] | 0x20 == c("l") && s[s.count - 2] | 0x20 == c("o") && s[s.count - 1] | 0x20 == c("g")
    }

    /// Per-character folding: fullwidth forms, typographic operators, symbols, super- and subscripts.
    private static func foldCharacters(_ source: [UInt16]) -> [UInt16] {
        var out: [UInt16] = []
        out.reserveCapacity(source.count + 16)
        // True right after an inserted name ("pi", "sqrt" ...): a following letter or digit must not merge into it.
        var afterWord = false
        func plain(_ text: [UInt16]) {
            if afterWord && isAlnum(text[0]) { out.append(0x20) }
            out += text
            afterWord = false
        }

        var i = 0
        while i < source.count {
            var code = source[i]
            if code >= 0xFF01 && code <= 0xFF5E { code -= 0xFEE0 }
            if isIgnorable(code) {
                i += 1
                continue
            }
            if isSpaceLike(code) {
                out.append(0x20)
                afterWord = false
            } else if code < 0x80 {
                if afterWord && isAlnum(code) { out.append(0x20) }
                out.append(code)
                afterWord = false
            } else if superscripts[code] != nil {
                var run: [UInt16] = [c("^"), c("(")]
                while i < source.count, let mapped = superscripts[source[i]] {
                    run += mapped
                    i += 1
                }
                i -= 1
                run.append(c(")"))
                plain(run)
            } else if isSubscript(code) {
                var run: [UInt16] = []
                while i < source.count, isSubscript(source[i]) {
                    run.append(source[i] - 0x2080 + 0x30)
                    i += 1
                }
                i -= 1
                // Subscripts are dropped, except the base of a logarithm.
                if run == [0x32] || run == [0x31, 0x30], endsWithLog(out) { out += run }
            } else if let fraction = fractions[code] {
                // After a digit it is a mixed number: 2½ = 2 + 1/2.
                let mixed = out.last.map(isDigit) ?? false
                plain((mixed ? [c("+"), c("(")] : [c("(")]) + fraction + [c(")")])
            } else if let word = wordChars[code] {
                if afterWord || (out.last.map(isAlnum) ?? false) { out.append(0x20) }
                out += word
                afterWord = word.last != c("(")
            } else {
                plain(operatorChars[code] ?? [code])
            }
            i += 1
        }
        return out
    }

    private static func regex(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        // Fixed patterns of this file.
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    static func replace(_ re: NSRegularExpression, _ s: String, _ with: (NSTextCheckingResult, NSString) -> String) -> String {
        let ns = s as NSString
        let matches = re.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return s }
        var out = ""
        var at = 0
        for m in matches {
            out += ns.substring(with: NSRange(location: at, length: m.range.location - at)) + with(m, ns)
            at = m.range.location + m.range.length
        }
        return out + ns.substring(from: at)
    }

    /// Text of a capture group, nil when it took no part.
    static func group(_ m: NSTextCheckingResult, _ i: Int, _ s: NSString) -> String? {
        let r = m.range(at: i)
        return r.location == NSNotFound ? nil : s.substring(with: r)
    }

    private static let reLeftDot = regex(#"\\(?:left|right) *\."#)
    private static let reSizes = regex(#"\\(?:left|right|bigg?|Bigg?)[lrm]?(?![A-Za-z])"#)
    private static let reSpacing = regex(#"\\[,;:! ]|\\\\|\\q?quad(?![A-Za-z])"#)
    private static let reFrac = regex(#"\\[dtc]frac(?![A-Za-z])"#)
    private static let reText = regex(#"\\(?:operatorname\*?|mathrm|mathit|mathbf|textrm|text) *\{([^{}]*)\}"#)
    private static let reLog = regex(#"\\?log *_ *(?:\{ *(10|2|e) *\}|(10|2|e)(?![0-9]))"#, .caseInsensitive)
    private static let reRootIndex = regex(#" *\[([^\[\]]*)\]"#)
    private static let reCommand = regex(#"\\([A-Za-z]+)"#)
    private static let reSubGroup = regex(#"_ *\{[^{}]*\}"#)
    private static let reSubChar = regex(#"_ *[A-Za-z0-9]"#)

    /// One LaTeX argument starting at `from`: a balanced {group}, a \command or a single character.
    private static func readLatexArg(_ s: [UInt16], _ from: Int) -> (text: ArraySlice<UInt16>, end: Int)? {
        var i = from
        while i < s.count, s[i] == 0x20 { i += 1 }
        if i >= s.count { return nil }
        if s[i] == c("{") {
            var depth = 0
            for j in i..<s.count {
                if s[j] == c("{") {
                    depth += 1
                } else if s[j] == c("}") {
                    depth -= 1
                    if depth == 0 { return (s[(i + 1)..<j], j + 1) }
                }
            }
            return nil
        }
        if s[i] == c("}") { return nil }
        if s[i] == c("\\") {
            var j = i + 1
            while j < s.count, isLetter(s[j]) { j += 1 }
            if j > i + 1 { return (s[i..<j], j) }
        }
        return (s[i..<(i + 1)], i + 1)
    }

    /// Last start of `word` at or before `before`.
    private static func lastIndex(of word: [UInt16], in s: [UInt16], before: Int) -> Int? {
        var at = min(before, s.count - word.count)
        while at >= 0 {
            if s[at] == word[0], s[at..<(at + word.count)].elementsEqual(word) { return at }
            at -= 1
        }
        return nil
    }

    /// LaTeX-ish input: \frac, \sqrt[n], \left / \right, spacing, named symbols and functions, subscripts.
    private static func foldLatex(_ input: [UInt16]) -> [UInt16] {
        guard input.contains(where: { $0 == c("\\") || $0 == c("_") }) else { return input }
        var text = string(input)
        text = replace(reLeftDot, text) { _, _ in " " }
        text = replace(reSizes, text) { _, _ in "" }
        text = replace(reSpacing, text) { _, _ in " " }
        text = replace(reFrac, text) { _, _ in "\\frac" }
        text = replace(reText, text) { m, s in " \(group(m, 1, s) ?? "") " }
        text = replace(reLog, text) { m, s in
            let base = (group(m, 1, s) ?? group(m, 2, s) ?? "").lowercased()
            return base == "e" ? " ln " : " log\(base)"
        }

        var s = Array(text.utf16)
        let u = { (text: String) in Array(text.utf16) }
        // Innermost first: the last \frac in the string cannot contain another one.
        let frac = u("\\frac")
        for _ in 0..<64 {
            guard let at = lastIndex(of: frac, in: s, before: s.count) else { break }
            if let num = readLatexArg(s, at + 5), let den = readLatexArg(s, num.end) {
                s = Array(s[..<at]) + u("((") + num.text + u(")/(") + den.text + u("))") + s[den.end...]
            } else {
                s = Array(s[..<at]) + u(" frac ") + s[(at + 5)...]
            }
        }

        // \sqrt[n]{a} -> root(a, n); a plain \sqrt{a} already reads as sqrt{a}.
        let sqrt = u("\\sqrt")
        var from = s.count
        for _ in 0..<64 {
            guard from > 0, let at = lastIndex(of: sqrt, in: s, before: from - 1) else { break }
            from = at
            let whole = string(s) as NSString
            guard whole.length == s.count,
                let m = reRootIndex.firstMatch(in: whole as String, options: .anchored, range: NSRange(location: at + 5, length: s.count - at - 5)),
                let arg = readLatexArg(s, at + 5 + m.range.length)
            else { continue }
            s = Array(s[..<at]) + u(" root((") + arg.text + u("),(\(group(m, 1, whole) ?? "")))") + s[arg.end...]
        }

        text = string(s)
        text = replace(reCommand, text) { m, s in
            let name = group(m, 1, s) ?? ""
            return latexCommands[name] ?? " \(name) "
        }
        text = replace(reSubGroup, text) { _, _ in "" }
        text = replace(reSubChar, text) { _, _ in "" }
        return Array(text.utf16)
    }

    private static let theta = Array("theta".utf16)

    private static func normalized(_ source: String) -> [UInt16] {
        let s = foldLatex(foldCharacters(Array(source.utf16)))
        var out: [UInt16] = []
        out.reserveCapacity(s.count)
        func space() { if let last = out.last, last != 0x20 { out.append(0x20) } }
        var i = 0
        while i < s.count {
            let ch = s[i]
            if ch == 0x20 {
                space()
            } else if ch | 0x20 == theta[0], i + 5 <= s.count, (1..<5).allSatisfy({ s[i + $0] | 0x20 == theta[$0] && isLetter(s[i + $0]) }) {
                space()
                out.append(c("t"))
                space()
                i += 4
            } else {
                out.append(ch)
            }
            i += 1
        }
        if out.last == 0x20 { out.removeLast() }
        return out
    }

    /// Fold typographic / LaTeX-ish maths into the ASCII syntax of expr.ts. Never fails.
    static func normalizeExpr(_ source: String) -> String { string(normalized(source)) }

    // MARK: - Built-ins

    fileprivate struct FuncDef {
        let min: Int
        let max: Int
        let kind: Kind
        enum Kind {
            case unary(ExprOp)
            case binary(ExprOp)
            /// f(first) folded with step over the remaining arguments.
            case fold(first: ExprOp?, step: ExprOp)
            /// log(x) or log(x, base)
            case log
        }
    }

    fileprivate static let functions: [String: FuncDef] = {
        var out: [String: FuncDef] = [:]
        let unary: [(String, ExprOp)] = [
            ("sin", .sin), ("cos", .cos), ("tan", .tan), ("sec", .sec), ("csc", .csc), ("cot", .cot),
            ("asin", .asin), ("arcsin", .asin), ("acos", .acos), ("arccos", .acos), ("atan", .atan), ("arctan", .atan),
            ("asec", .asec), ("acsc", .acsc), ("acot", .acot),
            ("sinh", .sinh), ("cosh", .cosh), ("tanh", .tanh), ("sech", .sech), ("csch", .csch), ("coth", .coth),
            ("asinh", .asinh), ("arcsinh", .asinh), ("acosh", .acosh), ("arccosh", .acosh), ("atanh", .atanh), ("arctanh", .atanh),
            ("sqrt", .sqrt), ("cbrt", .cbrt), ("abs", .abs), ("exp", .exp), ("ln", .ln), ("log2", .log2), ("log10", .log10),
            ("floor", .floor), ("ceil", .ceil), ("round", .round), ("sign", .sign), ("sgn", .sign),
        ]
        for (name, op) in unary { out[name] = FuncDef(min: 1, max: 1, kind: .unary(op)) }
        let binary: [(String, ExprOp)] = [("atan2", .atan2), ("arctan2", .atan2), ("root", .root), ("mod", .mod), ("pow", .power)]
        for (name, op) in binary { out[name] = FuncDef(min: 2, max: 2, kind: .binary(op)) }
        out["min"] = FuncDef(min: 1, max: .max, kind: .fold(first: nil, step: .min))
        out["max"] = FuncDef(min: 1, max: .max, kind: .fold(first: nil, step: .max))
        out["hypot"] = FuncDef(min: 1, max: .max, kind: .fold(first: .abs, step: .hypot))
        out["log"] = FuncDef(min: 1, max: 2, kind: .log)
        return out
    }()

    /// "sin^-1" style inverses.
    fileprivate static let inverses: [String: String] = [
        "sin": "asin", "cos": "acos", "tan": "atan", "sec": "asec", "csc": "acsc", "cot": "acot",
        "sinh": "asinh", "cosh": "acosh", "tanh": "atanh",
    ]

    private static let constants: [String: Double] = [
        "pi": .pi, "e": M_E, "tau": .pi * 2, "phi": (1 + 5.0.squareRoot()) / 2, "inf": .infinity, "infinity": .infinity,
    ]

    /// Function names that end in digits, by their letter part: tried when those digits follow the letters.
    private static let digitSuffixes: [String: [String]] = ["log": ["10", "2"], "atan": ["2"], "arctan": ["2"]]

    /// The letters-only names a run of letters may be split into.
    private static let builtinWords: Set<String> = Set(
        (Array(functions.keys) + Array(constants.keys)).filter { $0.utf8.allSatisfy(isLetter8) })
    private static let longestBuiltin = builtinWords.map(\.utf8.count).max() ?? 1

    // MARK: - Lexer

    fileprivate enum TokenType { case num, variable, constant, function, op, open, close, bar, end }

    fileprivate struct Token {
        let type: TokenType
        let pos: Int
        /// Operator / bracket character, lower-case function name, or the variable's name as given in `allowed`.
        let text: String
        /// Numbers and constants.
        let value: Double
    }

    fileprivate static func closer(_ open: String) -> String { open == "[" ? "]" : open == "{" ? "}" : ")" }

    /// Split a lower-case run of letters into known words, longest first, backing off to shorter words when
    /// the rest could not be split. On failure gives the index of the first letter no word starts at.
    private static func splitWords(_ run: [UInt8], _ isWord: (String) -> Bool, _ longest: Int) -> (words: [String], stuck: Int?) {
        let n = run.count
        func word(_ i: Int, _ len: Int) -> String { String(decoding: run[i..<(i + len)], as: UTF8.self) }
        // take[i]: length of the word chosen at i when run[i...] can be split, else 0.
        var take = [Int](repeating: 0, count: n + 1)
        var ok = [Bool](repeating: false, count: n + 1)
        ok[n] = true
        for i in stride(from: n - 1, through: 0, by: -1) {
            for len in stride(from: min(longest, n - i), through: 1, by: -1) where ok[i + len] && isWord(word(i, len)) {
                ok[i] = true
                take[i] = len
                break
            }
        }
        var i = 0
        if ok[0] {
            var out: [String] = []
            while i < n {
                out.append(word(i, take[i]))
                i += take[i]
            }
            return (out, nil)
        }
        // Report where a plain greedy reading gets stuck: that is the part the user has to fix.
        while true {
            var len = min(longest, n - i)
            while len >= 1 && !isWord(word(i, len)) { len -= 1 }
            if len == 0 || i + len >= n { return ([], i) }
            i += len
        }
    }

    private static func tokenize(_ src: [UInt16], _ variables: [String: String]) throws -> [Token] {
        let longest = max(longestBuiltin, variables.keys.map(\.utf8.count).max() ?? 1)
        let isWord = { (w: String) in builtinWords.contains(w) || variables[w] != nil }
        var tokens: [Token] = []
        func push(_ type: TokenType, _ pos: Int, _ text: String, _ value: Double = .nan) {
            tokens.append(Token(type: type, pos: pos, text: text, value: value))
        }
        func at(_ i: Int) -> UInt16 { i < src.count ? src[i] : 0 }
        func digits(_ from: Int) -> Int {
            var j = from
            while j < src.count, isDigit(src[j]) { j += 1 }
            return j
        }

        var i = 0
        while i < src.count {
            let ch = src[i]
            if ch == 0x20 {
                i += 1
                continue
            }
            if isDigit(ch) || ch == c(".") {
                var j = digits(i)
                if j > i {
                    if at(j) == c(".") { j = digits(j + 1) }
                } else {
                    j = digits(i + 1)
                    if j == i + 1 { throw ExprError("Unexpected \".\"", i) }
                }
                // An exponent needs digits.
                if at(j) | 0x20 == c("e") {
                    let from = at(j + 1) == c("+") || at(j + 1) == c("-") ? j + 2 : j + 1
                    let end = digits(from)
                    if end > from { j = end }
                }
                let text = string(src[i..<j])
                push(.num, i, text, GraphNumber.parse(text))
                i = j
                continue
            }
            if isLetter(ch) {
                var end = i
                while end < src.count, isLetter(src[end]) { end += 1 }
                let (parts, stuck) = splitWords(src[i..<end].map { UInt8(truncatingIfNeeded: $0 | 0x20) }, isWord, longest)
                if let stuck { throw ExprError("Unknown name \"\(string(src[(i + stuck)..<end]))\"", i + stuck) }
                var pos = i
                i = end
                for (k, part) in parts.enumerated() {
                    var name = part
                    if k == parts.count - 1, let suffixes = digitSuffixes[part] {
                        // "log2(x)", "log10 x", "log2 8", "atan2(y, x)": the digits belong to the name only when
                        // an argument follows; "log2", "log 2", "log25" and "log2.5" stay log of a number.
                        let stop = digits(i)
                        var solid = stop
                        while at(solid) == 0x20 { solid += 1 }
                        let after = at(solid)
                        let spaced = at(stop) == 0x20
                        let opens = isLetter(after) || after == c("(") || after == c("[") || after == c("{") || after == c("|")
                        let run = string(src[i..<stop])
                        if suffixes.contains(run), opens || (spaced && (isDigit(after) || after == c("."))) {
                            name = part + run
                            i = stop
                        }
                    }
                    if let variable = variables[name] {
                        push(.variable, pos, variable)
                    } else if let constant = constants[name] {
                        push(.constant, pos, name, constant)
                    } else {
                        push(.function, pos, name)
                    }
                    pos += part.utf8.count
                }
                continue
            }
            if ch == c("*") && at(i + 1) == c("*") {
                push(.op, i, "^")
                i += 2
                continue
            }
            switch ch {
            case c("+"), c("-"), c("*"), c("/"), c("^"), c("!"), c(","): push(.op, i, string(src[i...i]))
            case c("("), c("["), c("{"): push(.open, i, string(src[i...i]))
            case c(")"), c("]"), c("}"): push(.close, i, string(src[i...i]))
            case c("|"): push(.bar, i, "|")
            case c("="), c("<"), c(">"): throw ExprError("Unexpected \"\(string(src[i...i]))\"", i)
            default:
                let pair = UTF16.isLeadSurrogate(ch) && UTF16.isTrailSurrogate(at(i + 1))
                throw ExprError("Unexpected character \"\(string(src[i...(pair ? i + 1 : i)]))\"", i)
            }
            i += 1
        }
        push(.end, src.count, "")
        return tokens
    }
}

/// Recursive parsing of input that nests deeply does not fit the 512 KB stack of a background thread in a debug build.
enum DeepStack {
    static func run<T>(_ nesting: Int, _ body: @escaping () throws -> T) -> Result<T, Error> {
        if nesting <= 16 || Thread.isMainThread { return Result { try body() } }
        // The thread is waited for: nothing is used from two threads at once.
        nonisolated(unsafe) var result: Result<T, Error>?
        nonisolated(unsafe) let work = body
        let done = DispatchSemaphore(value: 0)
        let thread = Thread {
            result = Result { try work() }
            done.signal()
        }
        thread.stackSize = 4 << 20
        thread.qualityOfService = .userInteractive
        thread.start()
        done.wait()
        return result ?? .failure(CancellationError())
    }
}

// MARK: - Parser

/// A compiled sub-expression. Constant sub-trees are folded while compiling.
private struct ExprNode {
    var code: [ExprInstr]
    /// Set when the node is constant.
    let value: Double?

    static func constant(_ v: Double) -> ExprNode { ExprNode(code: [ExprInstr(.value, v)], value: v) }

    static func unary(_ op: ExprOp, _ a: ExprNode) -> ExprNode {
        if let v = a.value { return constant(ExprProgram.unary(op, v)) }
        var a = a
        a.code.append(ExprInstr(op))
        return a
    }

    static func binary(_ op: ExprOp, _ a: ExprNode, _ b: ExprNode) -> ExprNode {
        if let x = a.value, let y = b.value { return constant(ExprProgram.binary(op, x, y)) }
        var code = a.code
        code.append(contentsOf: b.code)
        code.append(ExprInstr(op))
        return ExprNode(code: code, value: nil)
    }

    /// base ^ exponent with the accurate forms for x^2 and e^x.
    static func power(_ a: ExprNode, _ b: ExprNode) -> ExprNode {
        if a.value != nil && b.value != nil { return binary(.power, a, b) }
        if b.value == 2 { return unary(.square, a) }
        if a.value == M_E { return unary(.exp, b) }
        return binary(.pow, a, b)
    }

    static func fold(_ first: ExprOp?, _ step: ExprOp, _ args: [ExprNode]) -> ExprNode {
        var out = first.map { unary($0, args[0]) } ?? args[0]
        for arg in args.dropFirst() { out = binary(step, out, arg) }
        return out
    }
}

private struct ExprParser {
    let tokens: [Expr.Token]
    /// Bit k set: read the k-th ambiguous bar the other way round (see parseProduct).
    let barChoices: Int
    private var index = 0
    private var depth = 0
    /// Open |bars| per bracket level: a bar closes only a bar opened at the same level.
    private var bars = [0]
    /// Ambiguous bars met so far (the caller retries with other `barChoices` when a parse fails).
    private(set) var ambiguousBars = 0
    private(set) var used: [String] = []

    init(tokens: [Expr.Token], barChoices: Int) {
        self.tokens = tokens
        self.barChoices = barChoices
    }

    mutating func parse() throws -> ExprNode {
        if peek.type == .end { throw ExprError("Empty expression", 0) }
        let node = try parseSum()
        if peek.type != .end { throw ExprError("Unexpected \"\(peek.text)\"", peek.pos) }
        return node
    }

    private var peek: Expr.Token { tokens[index] }

    private func isOp(_ op: String) -> Bool { tokens[index].type == .op && tokens[index].text == op }

    private mutating func enter(_ pos: Int) throws {
        depth += 1
        if depth - 1 > Expr.maxDepth { throw ExprError("Expression is nested too deeply", pos) }
    }

    private mutating func parseSum() throws -> ExprNode {
        var left = try parseProduct()
        while true {
            if isOp("+") {
                index += 1
                left = .binary(.add, left, try parseProduct())
            } else if isOp("-") {
                index += 1
                left = .binary(.sub, left, try parseProduct())
            } else {
                return left
            }
        }
    }

    private mutating func parseProduct() throws -> ExprNode {
        var left = try parseUnary()
        while true {
            let t = peek
            if isOp("*") {
                index += 1
                left = .binary(.mul, left, try parseUnary())
                continue
            }
            if isOp("/") {
                index += 1
                left = .binary(.div, left, try parseUnary())
                continue
            }
            switch t.type {
            case .num:
                // "x2", "2 3", "(x+1)2": far more likely a lost operator or exponent than a product.
                throw ExprError("Missing operator", t.pos)
            case .variable, .constant, .function, .open:
                left = .binary(.mul, left, try parsePower())
            case .bar:
                if bars[bars.count - 1] > 0 {
                    // Inside |...| a bar after an operand may close it or open a nested one ("|2|x| - 9|").
                    // An operand right behind the bar suggests it opens; the caller retries with the other reading.
                    let next = tokens[index + 1].type
                    let opens = next == .num || next == .variable || next == .constant || next == .function || next == .open
                    let flip = (barChoices >> (ambiguousBars & 31)) & 1 == 1
                    ambiguousBars += 1
                    if opens == flip { return left }
                }
                left = .binary(.mul, left, try parsePower())
            default:
                return left
            }
        }
    }

    private mutating func parseUnary() throws -> ExprNode {
        try enter(peek.pos)
        let node: ExprNode
        if isOp("-") {
            index += 1
            node = .unary(.neg, try parseUnary())
        } else if isOp("+") {
            index += 1
            node = try parseUnary()
        } else {
            node = try parsePower()
        }
        depth -= 1
        return node
    }

    private mutating func parsePower() throws -> ExprNode {
        let base = try parsePostfix()
        if !isOp("^") { return base }
        index += 1
        return .power(base, try parseUnary())
    }

    private mutating func parsePostfix() throws -> ExprNode {
        var node = try parsePrimary()
        while isOp("!") {
            index += 1
            node = .unary(.factorial, node)
        }
        return node
    }

    private mutating func parsePrimary() throws -> ExprNode {
        let t = peek
        switch t.type {
        case .num, .constant:
            index += 1
            return .constant(t.value)
        case .variable:
            index += 1
            var slot = used.firstIndex(of: t.text)
            if slot == nil {
                slot = used.count
                used.append(t.text)
            }
            return ExprNode(code: [ExprInstr(.slot, 0, Int32(slot ?? 0))], value: nil)
        case .function:
            index += 1
            return try parseCall(t)
        case .open:
            index += 1
            bars.append(0)
            let node = try parseSum()
            try expectClose(t)
            bars.removeLast()
            return node
        case .bar:
            index += 1
            bars[bars.count - 1] += 1
            let node = try parseSum()
            let end = peek
            if end.type != .bar {
                throw ExprError(end.type == .end ? "Missing closing \"|\"" : "Expected \"|\" but found \"\(end.text)\"", end.pos)
            }
            index += 1
            bars[bars.count - 1] -= 1
            return .unary(.abs, node)
        case .end:
            throw ExprError("Unexpected end of expression", t.pos)
        case .op, .close:
            throw ExprError("Unexpected \"\(t.text)\"", t.pos)
        }
    }

    private mutating func expectClose(_ open: Expr.Token) throws {
        let want = Expr.closer(open.text)
        let t = peek
        if t.type == .close && t.text == want {
            index += 1
            return
        }
        if t.type == .end { throw ExprError("Missing closing \"\(want)\"", t.pos) }
        throw ExprError(t.type == .close ? "Expected \"\(want)\" but found \"\(t.text)\"" : "Unexpected \"\(t.text)\"", t.pos)
    }

    /// True when the tokens at the cursor (just after a '^') spell -1 or (-1); consumes them if so.
    private mutating func takeMinusOne() -> Bool {
        func at(_ k: Int) -> Expr.Token { tokens[min(index + k, tokens.count - 1)] }
        func isMinusOne(_ k: Int) -> Bool { at(k).type == .op && at(k).text == "-" && at(k + 1).type == .num && at(k + 1).value == 1 }
        if isMinusOne(0) {
            index += 2
            return true
        }
        if at(0).type == .open && isMinusOne(1) && at(3).type == .close && at(3).text == Expr.closer(at(0).text) {
            index += 4
            return true
        }
        return false
    }

    /// A function name was just consumed: optional ^power, then (args) or one bare operand.
    private mutating func parseCall(_ nameToken: Expr.Token) throws -> ExprNode {
        var name = nameToken.text
        var exponent: ExprNode?
        if isOp("^") {
            index += 1
            if let inverse = Expr.inverses[name], takeMinusOne() { name = inverse } else { exponent = try parseUnary() }
        }

        guard let def = Expr.functions[name] else { throw ExprError("Unknown name \"\(name)\"", nameToken.pos) }
        var args: [ExprNode] = []
        let t = peek
        if t.type == .open {
            index += 1
            bars.append(0)
            if peek.type == .close { throw ExprError("\(name)() needs an argument", peek.pos) }
            args.append(try parseSum())
            while isOp(",") {
                index += 1
                args.append(try parseSum())
            }
            try expectClose(t)
            bars.removeLast()
        } else {
            args.append(try parseBareArgument(name))
        }

        if args.count < def.min || args.count > def.max {
            let count = def.max == .max ? "at least \(def.min)" : def.min == def.max ? "\(def.min)" : "\(def.min) or \(def.max)"
            throw ExprError("\(name)() takes \(count) argument\(count == "1" ? "" : "s")", nameToken.pos)
        }
        let call: ExprNode
        switch def.kind {
        case .unary(let op): call = .unary(op, args[0])
        case .binary(let op): call = .binary(op, args[0], args[1])
        case .fold(let first, let step): call = .fold(first, step, args)
        case .log: call = args.count == 1 ? .unary(.log10, args[0]) : .binary(.logBase, args[0], args[1])
        }
        return exponent.map { .power(call, $0) } ?? call
    }

    /// "sin x", "sin -x", "sin x^2", "sin |x|": a signed power-level operand without parentheses.
    private mutating func parseBareArgument(_ name: String) throws -> ExprNode {
        let t = peek
        try enter(t.pos)
        let node: ExprNode
        if isOp("-") {
            index += 1
            node = .unary(.neg, try parseBareArgument(name))
        } else if isOp("+") {
            index += 1
            node = try parseBareArgument(name)
        } else {
            switch t.type {
            case .num, .variable, .constant, .function, .bar: node = try parsePower()
            default: throw ExprError("\(name)() needs an argument", t.pos)
            }
        }
        depth -= 1
        return node
    }
}

// MARK: - Evaluation

private enum ExprOp: UInt8, Sendable {
    // Operands
    case value, slot, first, second
    // One operand
    case neg, square, factorial
    case sin, cos, tan, sec, csc, cot, asin, acos, atan, asec, acsc, acot
    case sinh, cosh, tanh, sech, csch, coth, asinh, acosh, atanh
    case sqrt, cbrt, abs, exp, ln, log2, log10, floor, ceil, round, sign
    // Two operands
    case add, sub, mul, div, pow, power, atan2, root, mod, min, max, hypot, logBase
}

private struct ExprInstr: Sendable {
    var op: ExprOp
    /// Index into CompiledExpr.variables of a `.slot`.
    var slot: Int32
    /// Of a `.value`.
    var value: Double
    init(_ op: ExprOp, _ value: Double = 0, _ slot: Int32 = 0) {
        self.op = op
        self.slot = slot
        self.value = value
    }
}

/// Postfix code run on a small stack whose top is kept in a register.
private struct ExprProgram: Sendable {
    let code: [ExprInstr]
    /// Deepest stack below the top.
    let room: Int

    init(_ code: [ExprInstr]) {
        self.code = code
        var depth = 0
        var deepest = 1
        for i in code {
            if i.op.rawValue <= ExprOp.second.rawValue { depth += 1 } else if i.op.rawValue >= ExprOp.add.rawValue { depth -= 1 }
            deepest = Swift.max(deepest, depth)
        }
        room = deepest
    }

    private init(code: [ExprInstr], room: Int) {
        self.code = code
        self.room = room
    }

    enum Binding { case first, second, value(Double) }

    /// Every variable replaced by a value or by one of the two arguments of `run`.
    func bound(_ binding: (Int) -> Binding) -> ExprProgram {
        ExprProgram(code: code.map { i in
            guard i.op == .slot else { return i }
            switch binding(Int(i.slot)) {
            case .first: return ExprInstr(.first)
            case .second: return ExprInstr(.second)
            case .value(let v): return ExprInstr(.value, v)
            }
        }, room: room)
    }

    func run(_ a: Double, _ b: Double) -> Double {
        withUnsafeTemporaryAllocation(of: Double.self, capacity: room + 1) { stack in
            code.withUnsafeBufferPointer { code in
                guard let base = stack.baseAddress else { return .nan }
                // The slot below the first operand takes the (unused) initial top.
                var sp = base
                var top = 0.0
                for i in code {
                    switch i.op {
                    case .value:
                        sp.pointee = top
                        sp += 1
                        top = i.value
                    case .first:
                        sp.pointee = top
                        sp += 1
                        top = a
                    case .second:
                        sp.pointee = top
                        sp += 1
                        top = b
                    case .slot:
                        sp.pointee = top
                        sp += 1
                        top = .nan
                    case .add:
                        sp -= 1
                        top = sp.pointee + top
                    case .sub:
                        sp -= 1
                        top = sp.pointee - top
                    case .mul:
                        sp -= 1
                        top = sp.pointee * top
                    case .div:
                        sp -= 1
                        top = sp.pointee / top
                    case .neg: top = -top
                    case .square: top = top * top
                    case .pow, .power, .atan2, .root, .mod, .min, .max, .hypot, .logBase:
                        sp -= 1
                        top = ExprProgram.binary(i.op, sp.pointee, top)
                    default: top = ExprProgram.unary(i.op, top)
                    }
                }
                return top
            }
        }
    }

    private static let factorials: [Double] = {
        var out = [1.0]
        for n in 1...170 { out.append(out[n - 1] * Double(n)) }
        return out
    }()

    static func unary(_ op: ExprOp, _ x: Double) -> Double {
        switch op {
        case .neg: return -x
        case .square: return x * x
        case .factorial: return x.rounded(.down) == x && x >= 0 && x <= 170 ? factorials[Int(x)] : .nan
        case .sin: return Foundation.sin(x)
        case .cos: return Foundation.cos(x)
        case .tan: return Foundation.tan(x)
        case .sec: return 1 / Foundation.cos(x)
        case .csc: return 1 / Foundation.sin(x)
        case .cot: return Foundation.cos(x) / Foundation.sin(x)
        case .asin: return Foundation.asin(x)
        case .acos: return Foundation.acos(x)
        case .atan: return Foundation.atan(x)
        case .asec: return Foundation.acos(1 / x)
        case .acsc: return Foundation.asin(1 / x)
        case .acot: return Foundation.atan(1 / x)
        case .sinh: return Foundation.sinh(x)
        case .cosh: return Foundation.cosh(x)
        case .tanh: return Foundation.tanh(x)
        case .sech: return 1 / Foundation.cosh(x)
        case .csch: return 1 / Foundation.sinh(x)
        case .coth: return 1 / Foundation.tanh(x)
        case .asinh: return Foundation.asinh(x)
        case .acosh: return Foundation.acosh(x)
        case .atanh: return Foundation.atanh(x)
        case .sqrt: return x.squareRoot()
        case .cbrt: return Foundation.cbrt(x)
        case .abs: return Swift.abs(x)
        case .exp: return Foundation.exp(x)
        case .ln: return Foundation.log(x)
        case .log2: return Foundation.log2(x)
        case .log10: return Foundation.log10(x)
        case .floor: return x.rounded(.down)
        case .ceil: return x.rounded(.up)
        case .round: return GraphNumber.round(x)
        case .sign: return x.isNaN || x == 0 ? x : x > 0 ? 1 : -1
        default: return .nan
        }
    }

    static func binary(_ op: ExprOp, _ a: Double, _ b: Double) -> Double {
        switch op {
        case .add: return a + b
        case .sub: return a - b
        case .mul: return a * b
        case .div: return a / b
        case .pow: return mathPow(a, b)
        case .power: return a == M_E ? Foundation.exp(b) : mathPow(a, b)
        case .atan2: return Foundation.atan2(a, b)
        case .root:
            if b == 0 || b.isNaN { return .nan }
            // An odd root of a negative number is real; pow would give NaN.
            if a < 0 && b.rounded(.down) == b && Swift.abs(b.truncatingRemainder(dividingBy: 2)) == 1 { return -mathPow(-a, 1 / b) }
            return mathPow(a, 1 / b)
        case .mod: return b == 0 ? .nan : a - b * (a / b).rounded(.down)
        case .min: return a.isNaN || b.isNaN ? .nan : a == 0 && b == 0 ? (a.sign == .minus ? a : b) : a < b ? a : b
        case .max: return a.isNaN || b.isNaN ? .nan : a == 0 && b == 0 ? (a.sign == .plus ? a : b) : a > b ? a : b
        case .hypot: return Foundation.hypot(a, b)
        case .logBase: return Foundation.log(a) / Foundation.log(b)
        default: return .nan
        }
    }

    /// Math.pow: unlike C, 1 ** NaN and (+-1) ** infinity are NaN.
    private static func mathPow(_ a: Double, _ b: Double) -> Double {
        if b.isNaN || (b.isInfinite && Swift.abs(a) == 1) { return .nan }
        return Foundation.pow(a, b)
    }
}
