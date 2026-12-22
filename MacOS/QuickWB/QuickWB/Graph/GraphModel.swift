import Foundation

/// What a line of the expression list draws.
struct CurveBody: Equatable, Sendable {
    var kind: GraphCurveKind
    var expr: String
    var expr2: String = ""
}

enum ParsedLine: Equatable, Sendable {
    /// `names`: the slider names it uses, in order of appearance.
    case ok(CurveBody, names: [String])
    /// Short and presentable.
    case failed(String)

    var body: CurveBody? { if case .ok(let body, _) = self { return body } else { return nil } }
    var names: [String]? { if case .ok(_, let names) = self { return names } else { return nil } }
    var error: String? { if case .failed(let error) = self { return error } else { return nil } }
    var isOk: Bool { error == nil }
}

/// src/graph/model.ts: the text side of a graph: what a typed line means (curve kind, expressions, slider names),
/// how a stored curve reads as a line, and which sliders a graph has.
enum GraphModel {
    /// Colours new curves take, in order; 'ink' follows the theme.
    static let curveColors: [Color] = ["#1c7ed6", "#e03131", "#2f9e44", "#9c36b5", "#f08c00", "#0c8599", "#d6336c", "ink"]
    static let twoPi = Double.pi * 2

    private static let letters = (UInt8(ascii: "a")...UInt8(ascii: "z")).map { String(Character(Unicode.Scalar($0))) }

    private static func isAxis(_ name: String) -> Bool {
        let lower = name.lowercased()
        return lower == "x" || lower == "y" || lower == "t"
    }

    /// A name a slider may have: the expressions treat it as a variable and it is not an axis.
    static func isParamName(_ name: String) -> Bool {
        let units = name.utf16
        guard (1...16).contains(units.count), units.allSatisfy(Expr.isLetter), !isAxis(name) else { return false }
        return (try? Expr.compileExpr(name, [name]).has(name)) ?? false
    }

    private struct LineError: Error { let message: String }

    private struct Side {
        let text: String
        /// Axis names included, lower case.
        let vars: [String]
        func has(_ name: String) -> Bool { vars.contains(name) }
    }

    /// Split at a separator that is not inside brackets.
    private static func splitTop(_ source: String, _ separator: Unicode.Scalar) -> [String] {
        let s = Array(source.utf16)
        var out: [String] = []
        var depth = 0
        var start = 0
        for (i, ch) in s.enumerated() {
            switch ch {
            case Expr.c("("), Expr.c("["), Expr.c("{"): depth += 1
            case Expr.c(")"), Expr.c("]"), Expr.c("}"): depth = max(0, depth - 1)
            case Expr.c(separator) where depth == 0:
                out.append(Expr.string(Expr.trim(s[start..<i])))
                start = i + 1
            default: break
            }
        }
        out.append(Expr.string(Expr.trim(s[start...])))
        return out
    }

    /// "(a, b)" -> [a, b]; nil when the text is not one bracketed list.
    private static func tupleParts(_ source: String) -> [String]? {
        guard source.utf8.count >= 2, source.utf8.first == UInt8(ascii: "("), source.utf8.last == UInt8(ascii: ")") else { return nil }
        var depth = 0
        for ch in source.utf8.dropLast() {
            if ch == UInt8(ascii: "(") {
                depth += 1
            } else if ch == UInt8(ascii: ")") {
                depth -= 1
                if depth == 0 { return nil }  // "(a)(b)"
            }
        }
        let parts = splitTop(String(decoding: source.utf8.dropFirst().dropLast(), as: UTF8.self), ",")
        return parts.count > 1 ? parts : nil
    }

    /// A line pasted as LaTeX ("$$\\left(x+6\\right)^2 ... $$") as plain maths: the form the list and the legend show.
    static func plainMath(_ text: String) -> String {
        guard text.utf8.contains(where: { $0 == UInt8(ascii: "\\") || $0 == UInt8(ascii: "$") }) else { return text }
        return tidy(Expr.normalizeExpr(text.replacingOccurrences(of: "$", with: "", options: .literal)))
    }

    private static func regex(_ pattern: String) -> NSRegularExpression {
        // Fixed patterns of this file.
        try! NSRegularExpression(pattern: pattern)
    }
    private static let reBraced = regex(#"(?<![A-Za-z0-9_])(sqrt|abs) *\{([^{}]*)\}"#)
    private static let reCall = regex(
        #"(?<![A-Za-z0-9_])(sin|cos|tan|sec|csc|cot|sinh|cosh|tanh|ln|log|exp|arcsin|arccos|arctan|sqrt|abs|root) +\("#)
    private static let reAfterOpen = regex(#"\( +"#)
    private static let reBeforeClose = regex(#" +\)"#)
    private static let reTimes = regex(#" *\* *"#)
    private static let reAfterOp = regex(#"([=+,]) +"#)
    private static let reBeforeOp = regex(#" +([=+])"#)
    private static let reSpaces = regex(#" {2,}"#)

    /// What normalizeExpr leaves of LaTeX, as one writes it: "sqrt (x)" and "sin ( t )" become "sqrt(x)" and "sin(t)".
    private static func tidy(_ text: String) -> String {
        var out = text
        func first(_ m: NSTextCheckingResult, _ s: NSString) -> String { Expr.group(m, 1, s) ?? "" }
        for _ in 0..<6 { out = Expr.replace(reBraced, out) { m, s in "\(first(m, s))(\(Expr.group(m, 2, s) ?? ""))" } }
        out = Expr.replace(reCall, out) { m, s in "\(first(m, s))(" }
        out = Expr.replace(reAfterOpen, out) { _, _ in "(" }
        out = Expr.replace(reBeforeClose, out) { _, _ in ")" }
        out = Expr.replace(reTimes, out) { _, _ in "*" }
        out = Expr.replace(reAfterOp, out) { m, s in first(m, s) }
        out = Expr.replace(reBeforeOp, out) { m, s in first(m, s) }
        out = Expr.replace(reSpaces, out) { _, _ in " " }
        return Expr.trim(out)
    }

    /// Work out what one line of the expression list draws. `known`: the names of the sliders there are.
    static func parseLine(_ text: String, _ known: [String] = []) -> ParsedLine {
        let line = LineParser(known: known.filter(isParamName))
        do {
            return try line.parse(text)
        } catch let error as LineError {
            return .failed(error.message)
        } catch let error as ExprError {
            return .failed(error.message)
        } catch {
            return .failed("Invalid expression")
        }
    }

    /// A class: `surface(side(…))` would copy a struct before the argument adds its names.
    private final class LineParser {
        /// Known sliders come first: their spelling wins over the single letter ("A" stays "A").
        let known: [String]
        var used: [String] = []

        init(known: [String]) { self.known = known }

        func side(_ expr: String) throws -> Side {
            if expr.isEmpty { throw LineError(message: "Something is missing") }
            let vars = try Expr.compileExpr(expr, known + letters).variables
            for name in vars where !isAxis(name) && !used.contains(name) { used.append(name) }
            return Side(text: expr, vars: vars)
        }

        func done(_ kind: GraphCurveKind, _ expr: String, _ expr2: String = "") -> ParsedLine {
            .ok(CurveBody(kind: kind, expr: expr, expr2: expr2), names: used)
        }

        func fnOfX(_ s: Side) throws -> ParsedLine {
            if s.has("y") { throw LineError(message: "y cannot be on both sides here") }
            if s.has("x") && s.has("t") { throw LineError(message: "Use x or t, not both") }
            return done(.function, s.text)
        }

        func fnOfY(_ s: Side) throws -> ParsedLine {
            if s.has("x") || s.has("t") { throw LineError(message: "Only y can be used here") }
            return done(.functionOfY, s.text)
        }

        func surface(_ s: Side) throws -> ParsedLine {
            if s.has("t") { throw LineError(message: "A surface uses x and y, not t") }
            if s.has("z") { throw LineError(message: "Solve for z: z = …") }
            return done(.surface, s.text)
        }

        func parametric(_ a: String, _ b: String) throws -> ParsedLine {
            let x = try side(a)
            let y = try side(b)
            for s in [x, y] where s.has("x") || s.has("y") { throw LineError(message: "Only t can be used in (x(t), y(t))") }
            return done(.parametric, x.text, y.text)
        }

        func implicit(_ lhs: String, _ rhs: String, _ source: String) throws -> ParsedLine {
            let a = try side(lhs)
            let b = try side(rhs)
            func has(_ name: String) -> Bool { a.has(name) || b.has(name) }
            if !has("x") && !has("y") { throw LineError(message: "An equation needs x or y") }
            if has("t") { throw LineError(message: "For a curve in t write (x(t), y(t))") }
            if has("z") && has("x") && has("y") { throw LineError(message: "Only z = f(x, y) surfaces are supported") }
            return done(.implicit, source)
        }

        /// "f(x)" -> "x" for a one-letter name other than e; nil for anything else.
        private func namedVariable(_ l: String) -> String? {
            let u = Array(l.utf8)
            guard u.count == 4, u[0] >= UInt8(ascii: "a"), u[0] <= UInt8(ascii: "z"), u[0] != UInt8(ascii: "e"), u[1] == UInt8(ascii: "("),
                u[3] == UInt8(ascii: ")")
            else { return nil }
            switch u[2] {
            case UInt8(ascii: "x"): return "x"
            case UInt8(ascii: "y"): return "y"
            case UInt8(ascii: "t"): return "t"
            default: return nil
            }
        }

        /// "z", "f(x,y)"
        private func namesSurface(_ l: String) -> Bool {
            if l == "z" { return true }
            guard let first = l.utf8.first, first >= UInt8(ascii: "a"), first <= UInt8(ascii: "z") else { return false }
            return l.utf8.dropFirst().elementsEqual("(x,y)".utf8)
        }

        func parse(_ text: String) throws -> ParsedLine {
            let source = plainMath(Expr.trim(text)).replacingOccurrences(of: "＝", with: "=", options: .literal)
                .replacingOccurrences(of: "==", with: "=", options: .literal)
            if source.isEmpty { return .ok(CurveBody(kind: .function, expr: ""), names: []) }
            if source.utf16.count > Serialize.graphLimits.exprChars { return .failed("Expression is too long") }

            if Expr.normalizeExpr(source).unicodeScalars.contains(where: { "<>≤≥≠".unicodeScalars.contains($0) }) {
                throw LineError(message: "Inequalities are not supported")
            }

            if let tuple = tupleParts(source) {
                if tuple.count != 2 { throw LineError(message: "A point or curve is (x, y)") }
                return try parametric(tuple[0], tuple[1])
            }
            let list = splitTop(source, ",")
            if list.count == 2 {
                // "x = cos t, y = sin t"
                let a = splitTop(list[0], "=")
                let b = splitTop(list[1], "=")
                if a.count == 2 && b.count == 2 && ["x", "x(t)"].contains(Expr.squash(a[0])) && ["y", "y(t)"].contains(Expr.squash(b[0])) {
                    return try parametric(a[1], b[1])
                }
            }

            let sides = splitTop(source, "=")
            if sides.count > 2 { throw LineError(message: "Use a single “=”") }
            if sides.count == 2 {
                let (lhs, rhs) = (sides[0], sides[1])
                if lhs.isEmpty || rhs.isEmpty { throw LineError(message: "Something is missing next to “=”") }
                let l = Expr.squash(lhs)
                let r = Expr.squash(rhs)
                if namesSurface(l) { return try surface(side(rhs)) }
                if r == "z" { return try surface(side(lhs)) }
                if l == "r" || l == "r(t)" {
                    let s = try side(rhs)
                    if s.has("x") || s.has("y") { throw LineError(message: "A polar curve uses t (or θ)") }
                    return done(.polar, s.text)
                }
                if let named = namedVariable(l) { return named == "y" ? try fnOfY(side(rhs)) : try fnOfX(side(rhs)) }
                if l == "y" {
                    let s = try side(rhs)
                    return s.has("y") ? try implicit(lhs, rhs, source) : try fnOfX(s)
                }
                if l == "x" {
                    let s = try side(rhs)
                    return s.has("x") ? try implicit(lhs, rhs, source) : try fnOfY(s)
                }
                if r == "y" {
                    let s = try side(lhs)
                    if !s.has("y") { return try fnOfX(s) }
                }
                return try implicit(lhs, rhs, source)
            }

            let s = try side(source)
            if s.has("x") && s.has("y") { return try surface(s) }
            if s.has("y") { return try fnOfY(s) }
            return try fnOfX(s)
        }
    }

    /// A stored curve as the line the expression list shows (and the legend).
    static func curveToLine(_ curve: GraphCurve) -> String {
        let expr = plainMath(Expr.trim(curve.expr))
        if curve.kind == .parametric {
            let x = Expr.stripAssignment(expr, ["x", "x(t)"])
            return "(\(x), \(Expr.stripAssignment(plainMath(curve.expr2), ["y", "y(t)"])))"
        }
        if expr.isEmpty { return "" }
        if curve.kind == .implicit { return !expr.utf8.contains(UInt8(ascii: "=")) && parseLine("\(expr) = 0").isOk ? "\(expr) = 0" : expr }
        let line: String
        switch curve.kind {
        case .function: line = "y = \(expr)"
        case .functionOfY: line = "x = \(expr)"
        case .polar: line = "r = \(Expr.stripAssignment(expr, ["r", "r(t)"]))"
        default: line = "z = \(expr)"
        }
        // What does not read that way (an equation, something half typed) is shown as it is.
        return parseLine(line).isOk ? line : expr
    }

    /// The curve a typed line becomes, keeping the old curve's colour and (same kind) t-range.
    static func curveFromLine(_ old: GraphCurve, _ text: String, _ known: [String]) -> GraphCurve {
        // Something that does not parse is kept as typed: it draws nothing and the list shows why.
        let body = parseLine(text, known).body
            ?? CurveBody(kind: .function, expr: Expr.prefix(Expr.trim(text), Serialize.graphLimits.exprChars))
        let ranged = body.kind == .parametric || body.kind == .polar
        let keep = ranged && body.kind == old.kind && old.tMin != old.tMax
        var out = old
        out.kind = body.kind
        out.expr = body.expr
        out.expr2 = body.expr2
        out.tMin = keep ? old.tMin : 0
        out.tMax = keep ? old.tMax : ranged ? twoPi : 0
        out.label = ""
        return out
    }

    static func newCurve(_ curves: [GraphCurve]) -> GraphCurve {
        let color = curveColors.first { c in !curves.contains { $0.color == c } } ?? curveColors[curves.count % curveColors.count]
        return GraphCurve(kind: .function, expr: "", expr2: "", tMin: 0, tMax: 0, color: color, dashed: false, label: "")
    }

    static func newParam(_ name: String) -> GraphParam { GraphParam(name: name, value: 1, min: -5, max: 5, step: 0.1) }

    /// Largest magnitude a slider value or bound may have.
    private static let paramLimit = 1e9

    private static func bounded(_ n: Double, _ fallback: Double) -> Double {
        n.isFinite ? max(-paramLimit, min(paramLimit, n)) : fallback
    }

    /// A slider with a usable range: finite, min < max, the value inside it (the range widens to the value, never the
    /// other way round) and step >= 0.
    static func cleanParam(_ p: GraphParam) -> GraphParam {
        let value = bounded(p.value, 1)
        var lo = bounded(p.min, -5)
        var hi = bounded(p.max, 5)
        if lo > hi { swap(&lo, &hi) }
        if lo == hi {
            lo -= 5
            hi += 5
        }
        lo = min(lo, value)
        hi = max(hi, value)
        let step = p.step.isFinite && p.step > 0 && p.step <= hi - lo ? p.step : 0
        return GraphParam(name: p.name, value: value, min: lo, max: hi, step: step)
    }

    /// Slider names a curve needs, or nil when its expression does not read.
    static func curveNames(_ curve: GraphCurve, _ known: [String]) -> [String]? { parseLine(curveToLine(curve), known).names }

    /// The sliders of a graph: one per name its curves use (existing settings are kept), at most
    /// `Serialize.graphLimits.params`. Unused ones are dropped, unless some curve does not read (being fixed: its
    /// sliders must not be lost meanwhile).
    static func syncParams(_ curves: [GraphCurve], _ params: [GraphParam]) -> [GraphParam] {
        let known = params.map(\.name)
        var used: [String] = []
        var broken = false
        for curve in curves {
            if let names = curveNames(curve, known) {
                for name in names where !used.contains(name) { used.append(name) }
            } else {
                broken = true
            }
        }
        var out: [GraphParam] = []
        var have = Set<String>()
        for p in params where !have.contains(p.name) && isParamName(p.name) && (broken || used.contains(p.name)) {
            have.insert(p.name)
            out.append(p)
        }
        for name in used where !have.contains(name) && out.count < Serialize.graphLimits.params {
            have.insert(name)
            out.append(newParam(name))
        }
        return out
    }

    /// What to tell the user about one curve, or nil when it is fine.
    static func curveError(_ curve: GraphCurve, _ params: [GraphParam]) -> String? {
        let line = curveToLine(curve)
        if Expr.trim(line).isEmpty { return nil }
        switch parseLine(line, params.map(\.name)) {
        case .failed(let error): return error
        case .ok(_, let names):
            guard let missing = names.first(where: { name in !params.contains { $0.name == name } }) else { return nil }
            return "Too many sliders (at most \(Serialize.graphLimits.params)): “\(missing)” has none"
        }
    }

    /// A number typed into a field: "3", "-2.5", "2pi", "1/3". nil when it is not a finite constant.
    static func parseNumber(_ text: String) -> Double? {
        guard let value = try? Expr.compileExpr(text, []).evaluate(), value.isFinite, abs(value) <= paramLimit else { return nil }
        return value
    }

    /// Short decimal form of a slider value or bound.
    static func formatNumber(_ value: Double) -> String {
        value.isFinite ? GraphNumber.string(GraphNumber.rounded(value, precision: 6)) : ""
    }
}
