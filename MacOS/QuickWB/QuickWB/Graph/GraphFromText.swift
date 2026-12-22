import Foundation

/// src/graph/fromtext.ts: a graph from the text of a text box: each line that reads as something to plot (typed as
/// LaTeX or plain) becomes a curve, its letters become sliders.
enum GraphFromText {
    private static func regex(_ pattern: String) -> NSRegularExpression {
        // Fixed patterns of this file.
        try! NSRegularExpression(pattern: pattern)
    }
    private static let reDisplay = regex(#"\\displaystyle(?![A-Za-z])"#)
    private static let reE = regex(#"\\(?:exponentialE)(?![A-Za-z])"#)
    private static let reI = regex(#"\\(?:imaginaryI)(?![A-Za-z])"#)
    private static let reFences = regex(#"\\(?:mleft|mright)(?![A-Za-z])"#)

    /// One line of a text box as the expression list takes it: no $ delimiters, no layout commands, MathLive's names for e and i.
    private static func lineOf(_ raw: String) -> String {
        var s = raw.replacingOccurrences(of: "$", with: "", options: .literal)
        s = Expr.replace(reDisplay, s) { _, _ in "" }
        s = Expr.replace(reE, s) { _, _ in "e" }
        s = Expr.replace(reI, s) { _, _ in "i" }
        s = Expr.replace(reFences, s) { _, _ in "" }
        return Expr.trim(s)
    }

    /// The graph content for `text`, or nil when no line of it can be plotted.
    static func graphFromText(_ text: String) -> GraphContent? {
        var curves: [GraphCurve] = []
        for raw in text.utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false) {
            if curves.count >= Serialize.graphLimits.curves { break }
            let line = lineOf(String(decoding: raw, as: UTF8.self))
            // An equation with an empty slot is not finished.
            if line.isEmpty || line.contains("\\placeholder") || line.contains("□") { continue }
            // Words are not formulas: "hello there" would read as a product of sliders.
            if !line.utf8.contains(where: { Expr.isDigit(UInt16($0)) || "=+-*/^()\\".utf8.contains($0) }) { continue }
            guard let body = GraphModel.parseLine(line).body, !body.expr.isEmpty else { continue }
            curves.append(GraphModel.curveFromLine(GraphModel.newCurve(curves), line, []))
        }
        if curves.isEmpty { return nil }
        var content = Elements.defaultGraphContent()
        content.curves = curves
        content.params = GraphModel.syncParams(curves, [])
        return content
    }
}
