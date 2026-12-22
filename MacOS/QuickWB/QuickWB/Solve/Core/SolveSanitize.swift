import Foundation

// The sanitizer of src/solve/schema.ts.

extension SolveSchema {
    /// Entries looked at per array: bounds the work on a huge array of junk.
    private static let maxScan = 10_000
    /// Numbers are clamped to this magnitude so that later arithmetic on them (spans, scaling) cannot overflow.
    private static let maxMagnitude = 1e100

    // MARK: Text

    /// Newlines unified; control characters (C0 except '\n' and '\t', DEL, C1) removed.
    static func cleanText(_ value: String) -> String {
        guard value.utf8.contains(where: { $0 < 0x20 && $0 != 0x0A && $0 != 0x09 || $0 == 0x7F || $0 == 0xC2 || $0 == 0xE2 }) else { return value }
        var out = String.UnicodeScalarView()
        var afterReturn = false
        for u in value.unicodeScalars {
            switch u.value {
            case 0x0D, 0x2028, 0x2029: out.append("\n")
            case 0x0A: if !afterReturn { out.append(u) }
            case 0x09: out.append(u)
            case 0x00..<0x20, 0x7F...0x9F: break
            default: out.append(u)
            }
            afterReturn = u.value == 0x0D
        }
        return String(out)
    }

    private static func cleanText(_ value: JSONValue?) -> String { value?.stringValue.map { cleanText($0) } ?? "" }

    private static let reBlankLines = SolveText.regex(#"\n{3,}"#)
    private static let reLineSpace = SolveText.regex(#"[\n\t]+"#)

    private static func shape(_ s: String, _ max: Int, _ multiline: Bool, _ cutAt: (String, Int) -> Int = { _, at in at }) -> String {
        let shaped = SolveText.trim(multiline ? SolveText.replace(reBlankLines, s, "\n\n") : SolveText.replace(reLineSpace, s, " "))
        if shaped.utf16.count <= max { return shaped }
        return SolveText.trimEnd(SolveText.cut(shaped, cutAt(shaped, max - 1))) + "…"
    }

    private static func text(_ value: JSONValue?, _ max: Int, multiline: Bool = false) -> String { shape(cleanText(value), max, multiline) }

    /// Text with LaTeX in it: backslashes are kept (and restored), and a cut does not split a formula.
    static func mathText(_ value: JSONValue?, _ max: Int, multiline: Bool = false) -> String {
        guard let given = value?.stringValue else { return "" }
        // Bounded first: the repairs below are not for a megabyte of junk.
        let raw = SolveText.cut(given, 4 * max)
        return shape(SolveLatex.spaceBeforeMath(cleanText(SolveLatex.restoreLatexEscapes(raw))), max, multiline, SolveLatex.mathSafeCut)
    }

    /// A curve expression. Never cut: a truncated expression could still compile and plot the WRONG curve, so one
    /// over the limit counts as missing.
    private static func expression(_ value: JSONValue?) -> String {
        let s = SolveText.trim(SolveText.replace(reLineSpace, cleanText(value), " "))
        return s.utf16.count > SolveLimits.exprChars ? "" : s
    }

    private static func label(_ value: JSONValue?) -> String { text(value, SolveLimits.labelChars) }

    private static let reBold = SolveText.regex(#"\*\*([^*\n]+)\*\*"#)

    /// Markdown emphasis means nothing on the board (the prompt asks for none; some slips through).
    private static func noMarkdown(_ s: String) -> String { SolveText.replace(reBold, s, "$1") }

    // MARK: Values

    private static func finite(_ value: Double) -> Double {
        value.isFinite && value != 0 ? max(-maxMagnitude, min(maxMagnitude, value)) : 0
    }
    private static func finite(_ value: JSONValue?) -> Double { value?.doubleValue.map { finite($0) } ?? 0 }

    private static let reWordGap = SolveText.regex("[\(SolveText.space)-]+")

    private static func word(_ value: JSONValue?) -> String? {
        value?.stringValue.map { SolveText.replace(reWordGap, SolveText.trim($0).lowercased(), "_") }
    }

    private static func oneOf<T: RawRepresentable>(_ value: JSONValue?, _: T.Type) -> T? where T.RawValue == String { word(value).flatMap(T.init) }

    private static func colorOf(_ value: JSONValue?) -> SolveColor {
        let name = word(value) ?? ""
        return name == "grey" ? .gray : SolveColor(rawValue: name) ?? .ink
    }

    /// The first `max` entries that are objects and that `item` accepts.
    private static func list<T>(_ value: JSONValue?, _ max: Int, _ item: (JSONObject) -> T?) -> [T] {
        var out: [T] = []
        for entry in value?.arrayValue?.prefix(maxScan) ?? [] {
            if out.count >= max { break }
            if case .object(let o) = entry, let clean = item(o) { out.append(clean) }
        }
        return out
    }

    // MARK: Graphs

    private static func sanitizeCurve(_ o: JSONObject) -> SolveCurve? {
        guard let kind = oneOf(o["kind"], CurveKind.self) else { return nil }
        let expr = expression(o["expr"])
        let expr2 = kind == .parametric ? expression(o["expr2"]) : ""
        if expr.isEmpty || (kind == .parametric && expr2.isEmpty) { return nil }
        let hasParameter = kind == .parametric || kind == .polar
        return SolveCurve(
            kind: kind, expr: expr, expr2: expr2, tMin: hasParameter ? finite(o["tMin"]) : 0, tMax: hasParameter ? finite(o["tMax"]) : 0,
            label: label(o["label"]), color: colorOf(o["color"]), dashed: o["dashed"]?.boolValue == true)
    }

    private static func sanitizePoint(_ o: JSONObject) -> SolvePoint {
        SolvePoint(x: finite(o["x"]), y: finite(o["y"]), label: label(o["label"]), color: colorOf(o["color"]))
    }

    /// Names a slider cannot have: the variables of the expressions.
    private static let variableNames: Set<String> = ["x", "y", "z", "t", "r", "theta"]

    /// True when Expr reads `name` as a variable of that name (not a constant or a function).
    private static func usableName(_ name: String) -> Bool {
        let units = name.utf16
        guard (1...16).contains(units.count), units.allSatisfy(Expr.isLetter), !variableNames.contains(name.lowercased()) else { return false }
        return (try? Expr.compileExpr(name, [name]).has(name)) ?? false
    }

    /// Half the slider range given to a parameter that came without one.
    private static let defaultParamReach = 5.0

    private static func sanitizeParams(_ value: JSONValue?) -> [SolveParam] {
        var seen: Set<String> = []
        return list(value, SolveLimits.paramsPerGraph) { o in
            let name = SolveText.trim(o["name"]?.stringValue ?? "")
            // Names are case-insensitive in expressions.
            guard usableName(name), seen.insert(name.lowercased()).inserted else { return nil }
            let start = finite(o["value"])
            var low = finite(o["min"])
            var high = finite(o["max"])
            if !(high > low) {
                low = start - defaultParamReach
                high = start + defaultParamReach
            }
            return SolveParam(name: name, value: min(high, max(low, start)), min: low, max: high, step: abs(finite(o["step"])))
        }
    }

    private static func sanitizeGraph(_ o: JSONObject) -> SolveGraph? {
        let curves = list(o["curves"], SolveLimits.curvesPerGraph, sanitizeCurve)
        let points = list(o["points"], SolveLimits.pointsPerGraph, sanitizePoint)
        if curves.isEmpty && points.isEmpty { return nil }
        return SolveGraph(
            title: label(o["title"]), xMin: finite(o["xMin"]), xMax: finite(o["xMax"]), yMin: finite(o["yMin"]), yMax: finite(o["yMax"]),
            xLabel: label(o["xLabel"]), yLabel: label(o["yLabel"]), curves: curves, points: points,
            zMin: finite(o["zMin"]), zMax: finite(o["zMax"]), params: sanitizeParams(o["params"]))
    }

    // MARK: Diagrams

    private static func sanitizeItem(_ o: JSONObject, _ width: Double, _ height: Double) -> DiagramItem? {
        guard let kind = oneOf(o["kind"], DiagramItemKind.self) else { return nil }
        func inX(_ key: String) -> Double { max(0, min(width, finite(o[key]))) }
        func inY(_ key: String) -> Double { max(0, min(height, finite(o[key]))) }
        let atPoint = kind == .text || kind == .dot
        let isBox = kind == .rect || kind == .ellipse || kind == .diamond
        let x1 = inX("x1")
        let y1 = inY("y1")
        let x2 = atPoint ? x1 : inX("x2")
        let y2 = atPoint ? y1 : inY("y2")
        let itemText = text(o["text"], SolveLimits.labelChars, multiline: true)
        // Nothing to draw: a label without text, a box without area, a line without length.
        if kind == .text && itemText.isEmpty { return nil }
        if isBox && (x1 == x2 || y1 == y2) { return nil }
        if !isBox && !atPoint && x1 == x2 && y1 == y2 { return nil }
        return DiagramItem(
            kind: kind, x1: x1, y1: y1, x2: x2, y2: y2, text: itemText, color: colorOf(o["color"]), dashed: o["dashed"]?.boolValue == true,
            filled: isBox && o["filled"]?.boolValue == true)
    }

    private static func sanitizeDiagram(_ o: JSONObject) -> SolveDiagram? {
        let width = finite(o["width"])
        let height = finite(o["height"])
        guard width > 0, height > 0 else { return nil }
        let items = list(o["items"], SolveLimits.itemsPerDiagram) { sanitizeItem($0, width, height) }
        return items.isEmpty ? nil : SolveDiagram(title: label(o["title"]), width: width, height: height, items: items)
    }

    // MARK: Steps

    private static let reStepNumber = SolveText.regex("^(?:\(SolveText.anyCase("step"))[\(SolveText.space)]*)?[0-9]+[\(SolveText.space)]*[.):-][\(SolveText.space)]*")
    private static let reStepOnly = SolveText.regex("^\(SolveText.anyCase("step"))[\(SolveText.space)]*[0-9]+\\z")

    /// "Step 2: Isolate x" -> "Isolate x": layout numbers the steps.
    private static func stepTitle(_ value: JSONValue?) -> String {
        let title = noMarkdown(mathText(value, SolveLimits.stepTitleChars))
        return SolveText.trim(SolveText.replace(reStepOnly, SolveText.replace(reStepNumber, title, ""), ""))
    }

    /// A step's display maths: escapes repaired, delimiters dropped, lines set in one environment. Over the limit it
    /// is left out, never cut.
    private static func stepMath(_ value: JSONValue?) -> String {
        guard let given = value?.stringValue, given.utf16.count <= 4 * SolveLimits.stepMathChars else { return "" }
        let clean = cleanText(SolveLatex.restoreMathEscapes(given)).replacingOccurrences(of: "\t", with: " ", options: .literal)
        let tex = SolveLatex.displayMath(clean)
        return tex.utf16.count > SolveLimits.stepMathChars ? "" : tex
    }

    private static func sanitizeStep(_ o: JSONObject) -> SolveStep? {
        let step = SolveStep(
            title: stepTitle(o["title"]), text: noMarkdown(mathText(o["text"], SolveLimits.stepTextChars, multiline: true)), math: stepMath(o["math"]))
        return step == SolveStep() ? nil : step
    }

    /// What a model following the old schema sent: one text block.
    private static let legacySolutionChars = 12000

    private static func sanitizeSteps(_ value: JSONObject) -> [SolveStep] {
        if let steps = value["steps"], steps.arrayValue != nil { return list(steps, SolveLimits.steps, sanitizeStep) }
        let legacy = noMarkdown(mathText(value["solution"], legacySolutionChars, multiline: true))
        return legacy.isEmpty ? [] : [SolveStep(text: legacy)]
    }

    // MARK: Annotations, drawings, figures, edits

    /// Largest picture coordinate taken (pixels): far beyond any capture; clamping to the picture happens later.
    private static let maxPixel = 100_000.0

    private static func pixel(_ value: JSONValue?) -> Double { max(0, min(maxPixel, finite(value))) }

    /// The box of an annotation or edit, put in order.
    private static func box(_ o: JSONObject) -> (left: Double, top: Double, right: Double, bottom: Double) {
        let (x1, x2, y1, y2) = (pixel(o["left"]), pixel(o["right"]), pixel(o["top"]), pixel(o["bottom"]))
        return (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
    }

    private static let reEqualSign = SolveText.regex("^(\\$?)[\(SolveText.space)]*=[\(SolveText.space)]*")
    private static let wrong = "(?:\(SolveText.anyCase("incorrect"))|\(SolveText.anyCase("wrong")))"
    private static let reSaysCorrect = SolveText.regex("^(?:\(SolveText.anyCase("correct"))|\(SolveText.anyCase("right"))|✓|✔)[.!]?\\z")
    private static let reSaysIncorrect = SolveText.regex("^(?:\(wrong)|✗|✘)[.!]?\\z")
    private static let reCorrects = SolveText.regex("^\(wrong)[\(SolveText.space)]*[:;,–—-][\(SolveText.space)]*[^\(SolveText.space)]")
    private static let reVerdictWord = SolveText.regex("^\(wrong)(?![A-Za-z0-9_])[\(SolveText.space):;,.–—-]*")

    private static func sanitizeAnnotation(_ o: JSONObject) -> SolveAnnotation? {
        var kind = oneOf(o["kind"], AnnotationKind.self) ?? .note
        let written = noMarkdown(mathText(o["text"], SolveLimits.annotationChars, multiline: true))
        if kind == .note {
            // A note that only says "correct" is the verdict in words: it is drawn as the mark.
            if SolveText.matches(reSaysCorrect, written) {
                kind = .correct
            // "incorrect: should be $0$" is the verdict and its correction.
            } else if SolveText.matches(reSaysIncorrect, written) || SolveText.matches(reCorrects, written) {
                kind = .incorrect
            }
        }
        var body: String
        switch kind {
        case .note: body = written
        // It goes after an equal sign, so one it starts with is dropped ("= 7", "$= 7$").
        case .result: body = SolveText.trim(SolveText.replace(reEqualSign, written, "$1"))
        // A verdict is drawn as a mark: a 'correct' needs no words, and an 'incorrect' keeps only its correction.
        case .correct: body = ""
        case .incorrect: body = SolveText.replace(reVerdictWord, written, "")
        }
        if body == "$$" { body = "" }
        if (kind == .note || kind == .result) && body.isEmpty { return nil }
        let b = box(o)
        return SolveAnnotation(
            kind: kind, text: body, color: colorOf(o["color"]), left: b.left, top: b.top, right: b.right, bottom: b.bottom,
            side: oneOf(o["side"], AnnotationSide.self) ?? .right)
    }

    /// Pairs of finite numbers (a pair with a bad half is dropped), evenly thinned to at most `max` points with the
    /// ends kept.
    private static func pointPairs(_ value: JSONValue?, _ max: Int) -> [Double] {
        guard let given = value?.arrayValue else { return [] }
        var pts: [Double] = []
        let end = min(given.count - given.count % 2, maxScan * 2)
        for i in stride(from: 0, to: end, by: 2) {
            if let x = given[i].doubleValue, let y = given[i + 1].doubleValue, x.isFinite, y.isFinite {
                pts.append(x)
                pts.append(y)
            }
        }
        let n = pts.count / 2
        if n <= max { return pts }
        return (0..<max).flatMap { k -> [Double] in
            let i = Int(Geometry.jsRound(Double(k * (n - 1)) / Double(max - 1)))
            return [pts[2 * i], pts[2 * i + 1]]
        }
    }

    private static func sanitizeDrawing(_ o: JSONObject) -> SolveDrawing? {
        guard let kind = oneOf(o["kind"], DrawingKind.self) else { return nil }
        let frame = oneOf(o["frame"], DrawingFrame.self) ?? .picture
        let room = frame == .picture ? (x: maxPixel, y: maxPixel) : (x: SolveTypes.figureBox.width, y: SolveTypes.figureBox.height)
        let points = pointPairs(o["points"], SolveLimits.pointsPerDrawing).enumerated().map { i, v in max(0, min(i % 2 == 0 ? room.x : room.y, finite(v))) }
        let n = points.count / 2
        let hasText = kind == .text || kind == .note
        let body = hasText ? noMarkdown(mathText(o["text"], SolveLimits.drawingTextChars, multiline: true)) : ""
        let kept: [Double]
        switch kind {
        case .pen, .highlighter:
            // A stroke whose points all coincide draws nothing worth a mark.
            if n < 2 || points.indices.allSatisfy({ points[$0] == points[$0 % 2] }) { return nil }
            kept = points
        case .text, .note:
            if n < 1 || body.isEmpty { return nil }
            kept = Array(points.prefix(2))
        case .rect, .ellipse, .line, .arrow:
            if n < 2 { return nil }
            kept = Array(points.prefix(4))
            let (sameX, sameY) = (kept[0] == kept[2], kept[1] == kept[3])
            if kind == .rect || kind == .ellipse ? sameX || sameY : sameX && sameY { return nil }
        }
        return SolveDrawing(
            kind: kind, frame: frame, points: kept, text: body, color: colorOf(o["color"]), size: oneOf(o["size"], DrawingSize.self) ?? .medium)
    }

    private static let reFormFeed = SolveText.regex(#"\x0C(?=[A-Za-z])"#)
    private static let reBackspace = SolveText.regex(#"\x08(?=[A-Za-z])"#)
    private static let reEatenNode = SolveText.regex(#"\n(?=(?:ode|ewcommand|ewline)(?![a-z]))"#)

    /// The LaTeX of a figure: never cut (half a picture does not compile), so one over the limit counts as missing.
    /// Escapes a JSON string ate are restored where they can only be meant (\fill, \begin, \node, \newcommand).
    static func figureSource(_ value: JSONValue?) -> String {
        guard let given = value?.stringValue, given.utf16.count <= SolveLimits.figureSourceChars else { return "" }
        var s = SolveText.replace(reFormFeed, given, #"\\f"#)
        s = SolveText.replace(reBackspace, s, #"\\b"#)
        s = SolveText.replace(reEatenNode, s, "\n\\\\n")
        return SolveText.trim(cleanText(s))
    }

    private static func sanitizeFigure(_ o: JSONObject) -> SolveFigure? {
        let tikz = figureSource(o["tikz"])
        return tikz.isEmpty ? nil : SolveFigure(title: text(o["title"], SolveLimits.figureTitleChars), tikz: tikz)
    }

    /// A distance in picture pixels that may point either way.
    private static func offset(_ value: JSONValue?) -> Double {
        let n: Double
        switch value {
        case .number(let v)?: n = v
        case .string(let s)?: n = SolveText.number(s)
        default: n = 0
        }
        return n.isFinite ? max(-maxPixel, min(maxPixel, n)) : 0
    }

    /// `^[A-Za-z]\w{0,15}$`, else ''.
    private static func handle(_ value: JSONValue?) -> String {
        let name = SolveText.trim(value?.stringValue ?? "")
        let units = name.utf16
        guard (1...16).contains(units.count), let first = units.first, Expr.isLetter(first),
            units.allSatisfy({ Expr.isLetter($0) || Expr.isDigit($0) || $0 == 0x5F })
        else { return "" }
        return name
    }

    /// One edit: an unknown action drops it; a handle is kept as written (SolveEdits decides whether it names
    /// anything); "keep" (or anything that is not a colour) keeps the colour. An update that changes nothing, and
    /// an edit with neither a handle nor a box, is dropped.
    private static func sanitizeEdit(_ o: JSONObject) -> SolveEdit? {
        guard let action = oneOf(o["action"], SolveEditAction.self) else { return nil }
        let b = box(o)
        var edit = SolveEdit(action: action, element: handle(o["element"]), left: b.left, top: b.top, right: b.right, bottom: b.bottom)
        if edit.element.isEmpty && !(b.right > b.left && b.bottom > b.top) { return nil }
        if action == .delete { return edit }
        edit.text = mathText(o["text"], SolveLimits.editTextChars, multiline: true)
        edit.color = oneOf(o["color"], SolveColor.self)
        edit.dx = offset(o["dx"])
        edit.dy = offset(o["dy"])
        return edit.text.isEmpty && edit.color == nil && edit.dx == 0 && edit.dy == 0 ? nil : edit
    }

    // MARK: The result

    static let emptySolveResult = SolveResult()

    /// Coerce untrusted JSON (the model's parsed output) into a SolveResult holding only known fields with known
    /// types, within SolveLimits; the empty result for anything that is not an object. What becomes of each kind
    /// of field is listed at sanitizeSolveResult of schema.ts.
    static func sanitizeSolveResult(_ value: JSONValue?) -> SolveResult {
        guard case .object(let o)? = value else { return emptySolveResult }
        return SolveResult(
            problem: mathText(o["problem"], SolveLimits.problemChars),
            steps: sanitizeSteps(o),
            answer: noMarkdown(mathText(o["answer"], SolveLimits.answerChars)),
            annotations: list(o["annotations"], SolveLimits.annotations, sanitizeAnnotation),
            drawings: list(o["drawings"], SolveLimits.drawings, sanitizeDrawing),
            graphs: list(o["graphs"], SolveLimits.graphs, sanitizeGraph),
            diagrams: list(o["diagrams"], SolveLimits.diagrams, sanitizeDiagram),
            figures: list(o["figures"], SolveLimits.figures, sanitizeFigure),
            edits: list(o["edits"], SolveLimits.edits, sanitizeEdit))
    }

    /// True when there is nothing to put on the board and nothing to change on it (whatever the restated problem says).
    static func isEmptyResult(_ result: SolveResult) -> Bool {
        result.answer.isEmpty && result.steps.isEmpty && result.annotations.isEmpty && result.edits.isEmpty && result.drawings.isEmpty
            && result.graphs.isEmpty && result.diagrams.isEmpty && result.figures.isEmpty
    }
}
