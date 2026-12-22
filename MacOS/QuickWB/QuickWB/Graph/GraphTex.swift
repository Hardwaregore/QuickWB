import Foundation

/// src/graph/tex.ts: a line of the expression list ("y = x^2", "r = 1 + cos(t)", "(cos t, sin t)") as LaTeX, for the
/// typeset legend and the math field of the list. nil for what it cannot read: the plain text is shown instead.
enum GraphTex {
    private static let functions: Set<String> = [
        "sin", "cos", "tan", "sec", "csc", "cot", "sinh", "cosh", "tanh", "ln", "log", "exp", "arcsin", "arccos", "arctan",
    ]
    private static let aliases = ["asin": "arcsin", "acos": "arccos", "atan": "arctan"]
    private static let greek: Set<String> = [
        "pi", "theta", "phi", "alpha", "beta", "gamma", "delta", "lambda", "mu", "omega", "sigma", "tau", "rho", "epsilon",
    ]
    private static let relations = ["=": "=", "<": "<", ">": ">", "<=": "\\le ", ">=": "\\ge ", "≤": "\\le ", "≥": "\\ge "]

    private struct Unreadable: Error {}

    private struct Token {
        enum Kind { case num, id, op }
        let t: Kind
        let v: String
    }

    private static func tokens(_ s: [UInt16]) throws -> [Token] {
        var out: [Token] = []
        var i = 0
        while true {
            while i < s.count, Expr.isSpace(s[i]) { i += 1 }
            if i >= s.count { return out }
            let start = i
            func digits() { while i < s.count, Expr.isDigit(s[i]) { i += 1 } }
            if Expr.isDigit(s[i]) {
                digits()
                if i < s.count, s[i] == Expr.c(".") {
                    i += 1
                    digits()
                }
                out.append(Token(t: .num, v: Expr.string(s[start..<i])))
            } else if s[i] == Expr.c("."), i + 1 < s.count, Expr.isDigit(s[i + 1]) {
                i += 1
                digits()
                out.append(Token(t: .num, v: Expr.string(s[start..<i])))
            } else if Expr.isLetter(s[i]) {
                while i < s.count, Expr.isLetter(s[i]) { i += 1 }
                out.append(Token(t: .id, v: Expr.string(s[start..<i])))
            } else {
                let two = s[i] == Expr.c("<") || s[i] == Expr.c(">")
                i += two && i + 1 < s.count && s[i + 1] == Expr.c("=") ? 2 : 1
                let v = Expr.string(s[start..<i])
                guard i - start == 2 || "-+*/^=(),|<>≤≥".unicodeScalars.contains(where: { Expr.c($0) == s[start] }) else { throw Unreadable() }
                out.append(Token(t: .op, v: v))
            }
        }
    }

    private struct Parser {
        let list: [Token]
        var i = 0
        var nesting = 0

        init(_ list: [Token]) { self.list = list }

        func isOp(_ v: String) -> Bool { i < list.count && list[i].t == .op && list[i].v == v }

        mutating func need(_ v: String) throws {
            if !isOp(v) { throw Unreadable() }
            i += 1
        }

        /// A word: a function, a Greek letter, or its letters one by one (a product of variables).
        func word(_ name: String) -> (tex: String, fn: Bool) {
            let lower = aliases[name.lowercased()] ?? name.lowercased()
            if functions.contains(lower) { return ("\\\(lower)", true) }
            if greek.contains(lower) { return ("\\\(lower)", false) }
            if lower == "sqrt" || lower == "abs" { return (lower, true) }
            if name.utf8.count == 1 { return (name, false) }
            // Letters side by side are separate variables ("ab").
            return (name.map(String.init).joined(separator: " "), false)
        }

        mutating func atom() throws -> String {
            guard i < list.count else { throw Unreadable() }
            // Deeper than a line of 300 characters can close again: it cannot be read.
            nesting += 1
            defer { nesting -= 1 }
            if nesting > 150 { throw Unreadable() }
            let tok = list[i]
            i += 1
            if tok.t == .num { return tok.v }
            if tok.t == .op {
                if tok.v == "(" {
                    var parts = [try expr()]
                    while isOp(",") {
                        i += 1
                        parts.append(try expr())
                    }
                    try need(")")
                    return "\\left(\(parts.joined(separator: ","))\\right)"
                }
                if tok.v == "|" {
                    let inner = try expr()
                    try need("|")
                    return "\\left|\(inner)\\right|"
                }
                throw Unreadable()
            }
            let w = word(tok.v)
            if w.tex == "sqrt" || w.tex == "abs" {
                try need("(")
                let inner = try expr()
                try need(")")
                return w.tex == "sqrt" ? "\\sqrt{\(inner)}" : "\\left|\(inner)\\right|"
            }
            if isOp("(") && (w.fn || tok.v.utf8.count == 1) {
                // sin(x), f(x): the call.
                i += 1
                let inner = try expr()
                try need(")")
                return "\(w.tex)\\left(\(inner)\\right)"
            }
            // "sin x": the next factor is the argument.
            if w.fn { return "\(w.tex)\\left(\(try power())\\right)" }
            return w.tex
        }

        /// Inside braces: a parenthesised group loses its brackets.
        func bare(_ tex: String) -> String {
            tex.hasPrefix("\\left(") && tex.hasSuffix("\\right)") && !tex.contains(",") ? String(tex.dropFirst(6).dropLast(7)) : tex
        }

        mutating func power() throws -> String {
            var sign = ""
            while isOp("-") || isOp("+") {
                if isOp("-") { sign += "-" }
                i += 1
            }
            let base = sign + (try atom())
            if !isOp("^") { return base }
            i += 1
            let exponent: String
            if isOp("-") {
                i += 1
                exponent = "-" + (try atom())
            } else {
                exponent = try atom()
            }
            return "\(base)^{\(bare(exponent))}"
        }

        func startsFactor() -> Bool {
            guard i < list.count else { return false }
            let tok = list[i]
            return tok.t != .op || tok.v == "(" || tok.v == "|"
        }

        mutating func term() throws -> String {
            var out = try power()
            while true {
                if isOp("*") {
                    i += 1
                    out += "\\cdot \(try power())"
                } else if isOp("/") {
                    i += 1
                    let bottom = try power()
                    out = "\\frac{\(bare(out))}{\(bare(bottom))}"
                } else if startsFactor() {
                    out += " \(try power())"
                } else {
                    return out
                }
            }
        }

        mutating func expr() throws -> String {
            var out = try term()
            while isOp("+") || isOp("-") {
                out += list[i].v
                i += 1
                out += try term()
            }
            return out
        }

        mutating func parse() throws -> String {
            var out = try expr()
            while i < list.count {
                let tok = list[i]
                i += 1
                if tok.t == .op, let relation = relations[tok.v] {
                    out += relation
                } else if tok.t == .op && tok.v == "," {
                    out += ","
                } else {
                    throw Unreadable()
                }
                out += try expr()
            }
            return out
        }
    }

    /// The line as LaTeX, or nil when it is not something this reads.
    static func lineToTex(_ line: String) -> String? {
        let text = Expr.trim(Array(line.utf16)[...])
        if text.isEmpty || text.count > 300 { return nil }
        guard let list = try? tokens(Array(text)) else { return nil }
        var depth = 0
        var deepest = 0
        for tok in list where tok.t == .op {
            if tok.v == "(" || tok.v == "|" { depth += 1 } else if tok.v == ")" { depth -= 1 }
            deepest = max(deepest, depth)
        }
        return try? DeepStack.run(deepest) {
            var parser = Parser(list)
            return try parser.parse()
        }.get()
    }
}
