import Foundation

// The answer column: problem, steps, the boxed answer, annotations that found no place on the picture, graphs,
// diagrams, the sketch, LaTeX figures.

extension SolveLayout {
    // MARK: Graph

    private static func curveName(_ curve: SolveCurve) -> String {
        let label = cleanLabel(curve.label)
        if !label.isEmpty { return quote(label) }
        let expr = cleanLabel(curve.expr)
        let expr2 = cleanLabel(curve.expr2)
        return quote(curve.kind == .parametric && !expr2.isEmpty ? "\(expr), \(expr2)" : expr)
    }

    /// One graph element, at x = 0. Curves that do not compile are left out and reported.
    private static func buildGraph(_ graph: SolveGraph, _ skipped: inout [String]) -> [WBElement] {
        let (content, rejected) = SolveGraphSpec.graphContentOf(graph, solveStrokeColor)
        for curve in rejected { skipped.append("Could not graph \"\(curveName(curve))\"") }
        let height = content.curves.contains { $0.kind == .surface } ? graph3dHPx : graphHPx
        return [Elements.createGraph(Rect(x: 0, y: 0, w: graphWPx, h: height), content, textStyle(graphFontPx, ink))]
    }

    // MARK: Diagram

    /// A filled dot of dotPx centred on (x, y).
    private static func dotAt(_ x: Double, _ y: Double, _ color: Color) -> WBElement {
        let d = dotPx - dotStrokePx
        var style = strokeStyle(color, dotStrokePx, false)
        style.fill = color
        return Elements.createShape(.ellipse, Rect(x: x - d / 2, y: y - d / 2, w: d, h: d), style)
    }

    /// Can a shape of this size show `text` as its label: no word broken up, and not taller than the shape?
    private static func labelFits(_ text: String, _ style: Style, _ rect: Rect) -> Bool {
        let inner = rect.w - 2 * TextMetrics.labelPadding(style)
        guard inner > 0 else { return false }
        let widestWord = text.split(separator: " ", omittingEmptySubsequences: false)
            .map { TextMetrics.layoutText(String($0), style, nil).width }.max() ?? 0
        return widestWord <= inner && TextMetrics.layoutText(text, style, inner).height <= rect.h
    }

    /// One diagram, left-aligned at x = 0; [] when there is nothing to draw.
    private static func buildDiagram(_ diagram: SolveDiagram, _ skipped: inout [String]) -> [WBElement] {
        let items = diagram.items
        let title = cleanLabel(diagram.title)
        let failure = title.isEmpty ? "Could not draw a diagram" : "Could not draw the diagram \"\(quote(title))\""

        func usable(_ n: Double) -> Bool { n.isFinite && n > 0 }
        var dw = diagram.width
        var dh = diagram.height
        if !usable(dw) || !usable(dh) {
            // No coordinate space given: take the one the items span.
            dw = items.flatMap { [$0.x1, $0.x2] }.filter(\.isFinite).reduce(0, max)
            dh = items.flatMap { [$0.y1, $0.y2] }.filter(\.isFinite).reduce(0, max)
            if !usable(dw) { dw = usable(dh) ? dh : 1 }
            if !usable(dh) { dh = dw }
        }
        let scale = min(diagramMaxWPx / dw, diagramMaxHPx / dh)
        guard usable(scale), usable(dw * scale), usable(dh * scale) else {
            if !items.isEmpty { skipped.append(failure) }
            return []
        }
        let boxW = dw * scale
        func px(_ x: Double) -> Double { clamp(x, -0.5 * dw, 1.5 * dw) * scale }
        func py(_ y: Double) -> Double { clamp(y, -0.5 * dh, 1.5 * dh) * scale }

        // Labels go on top of all shapes, so that a filled shape drawn later cannot hide one.
        var shapes: [WBElement] = []
        var texts: [WBElement] = []
        for item in items {
            let color = solveStrokeColor(item.color)
            let text = cleanLabel(item.text)
            guard item.x1.isFinite, item.y1.isFinite else { continue }
            let x1 = px(item.x1)
            let y1 = py(item.y1)

            if item.kind == .text {
                if text.isEmpty { continue }
                let style = textStyle(diagramFontPx, color, .center)
                let size = measure(text, style, labelWrapPx)
                texts.append(Elements.createText(Point(x1 - size.w / 2, y1 - size.h / 2), size.text, style))
                continue
            }
            if item.kind == .dot {
                shapes.append(dotAt(x1, y1, color))
                if text.isEmpty { continue }
                let style = textStyle(diagramLabelFontPx, color)
                let size = measure(text, style, labelWrapPx)
                let offset = dotPx / 2 + 4
                let flip = x1 + offset + size.w > boxW && x1 - offset - size.w >= 0
                texts.append(Elements.createText(Point(flip ? x1 - offset - size.w : x1 + offset, y1 - size.h / 2), size.text, style))
                continue
            }

            guard item.x2.isFinite, item.y2.isFinite else { continue }
            let x2 = px(item.x2)
            let y2 = py(item.y2)

            if let kind = shapeKind(item.kind) {
                let rect = Rect(x: min(x1, x2), y: min(y1, y2), w: abs(x2 - x1), h: abs(y2 - y1))
                guard rect.w > 0, rect.h > 0 else { continue }
                var style = strokeStyle(color, diagramStrokePx, item.dashed)
                style.fill = item.filled ? solveFillColor(item.color) : "transparent"
                style.fontSize = diagramFontPx
                style.textAlign = .center
                let shape = Elements.createShape(kind, rect, style)
                if text.isEmpty || labelFits(text, style, rect) {
                    shapes.append(shape.with { $0.text = text })
                } else {
                    // Too small for its label (a shape wraps its label, down to single letters): the label goes across it instead.
                    shapes.append(shape)
                    // 'ink' follows the theme, a tint does not: keep the label dark on it.
                    let labelStyle = textStyle(diagramFontPx, item.filled && color == ink ? Constants.noteTextColor : color, .center)
                    let size = measure(text, labelStyle, max(rect.w, labelWrapPx))
                    texts.append(Elements.createText(Point(rect.x + (rect.w - size.w) / 2, rect.y + (rect.h - size.h) / 2), size.text, labelStyle))
                }
                continue
            }

            // A line or arrow.
            let length = hypot(x2 - x1, y2 - y1)
            guard length > 0 else { continue }
            let end: ArrowHead = item.kind == .line ? .none : .arrow
            let start: ArrowHead = item.kind == .doubleArrow ? .arrow : .none
            shapes.append(Elements.createLine(Point(x1, y1), Point(x2, y2), strokeStyle(color, diagramStrokePx, item.dashed, start, end)))
            if text.isEmpty { continue }
            let style = textStyle(diagramLabelFontPx, color, .center)
            let size = measure(text, style, labelWrapPx)
            // Unit normal pointing up (to the right for a vertical line).
            var nx = (y2 - y1) / length
            var ny = -(x2 - x1) / length
            if ny > 0 || (ny == 0 && nx < 0) {
                nx = -nx
                ny = -ny
            }
            // Far enough along the normal for the whole label box to clear the line.
            let reach = (abs(nx) * size.w + abs(ny) * size.h) / 2 + diagramStrokePx / 2 + 3
            let cx = (x1 + x2) / 2 + nx * reach
            let cy = (y1 + y2) / 2 + ny * reach
            texts.append(Elements.createText(Point(cx - size.w / 2, cy - size.h / 2), size.text, style))
        }
        var els = shapes + texts
        if els.isEmpty {
            if !items.isEmpty { skipped.append(failure) }
            return []
        }

        if !title.isEmpty {
            let style = textStyle(titleFontPx, ink, .center)
            let size = measure(title, style, max(boxW, labelWrapPx))
            let top = min(0, Elements.contentBounds(els)?.y ?? 0)
            els.append(Elements.createText(Point((boxW - size.w) / 2, top - 8 - size.h), size.text, style))
        }
        return alignLeft(els)
    }

    private static func shapeKind(_ kind: DiagramItemKind) -> ShapeKind? {
        switch kind {
        case .rect: return .rect
        case .ellipse: return .ellipse
        case .diamond: return .diamond
        default: return nil
        }
    }

    // MARK: Steps and answer

    /// The numbered steps, starting at (0, 0). A single step is not numbered and not indented.
    private static func buildSteps(_ steps: [SolveStep]) -> [WBElement] {
        var els: [WBElement] = []
        let numbered = steps.count > 1
        let indent = numbered ? stepGutterPx : 0
        let width = columnPx - indent
        var y = 0.0
        for (i, step) in steps.enumerated() {
            var parts: [WBElement] = []
            var at = y
            func add(_ text: String, _ style: Style) {
                if text.isEmpty { return }
                let el = wrappedText(indent, at, text, style, width)
                parts.append(el)
                at = el.y + el.h + stepInnerGapPx
            }
            add(cleanLabel(step.title), textStyle(stepTitleFontPx, blue))
            add(cleanText(step.text), textStyle(stepTextFontPx, ink))
            let math = cleanLabel(step.math)
            if !math.isEmpty { add("$$\(math)$$", textStyle(stepMathFontPx, ink)) }
            guard let first = parts.first else { continue }
            if numbered {
                // On the first line of the step, in the same size, so the two share a baseline.
                els.append(Elements.createText(Point(0, first.y), "\(i + 1).", textStyle(first.style.fontSize, blue)))
            }
            els += parts
            y = at - stepInnerGapPx + stepGapPx
        }
        return els
    }

    private static let reSaysAnswer = SolveText.regex("^\(SolveText.anyCase("answer"))(?![A-Za-z0-9_])")

    /// The final answer in a light green box (the two grouped), at (0, 0).
    private static func buildAnswer(_ answer: String) -> [WBElement] {
        let label = SolveText.matches(reSaysAnswer, answer) ? answer : "Answer: \(SolveLatex.inlineMath(answer))"
        let text = wrappedText(answerPadPx, answerPadPx, label, textStyle(answerFontPx, green), columnPx - 2 * answerPadPx)
        var style = strokeStyle(green, answerStrokePx, false)
        style.fill = answerFill
        let box = Elements.createShape(.rect, Rect(x: 0, y: 0, w: text.w + 2 * answerPadPx, h: text.h + 2 * answerPadPx), style)
        return grouped([box, text])
    }

    /// Annotations that found no place on the picture: one line each in their colour.
    private static func buildLooseAnnotations(_ annotations: [SolveAnnotation]) -> [WBElement] {
        var els: [WBElement] = []
        var y = 0.0
        for a in annotations {
            let text = cleanText(a.text)
            if text.isEmpty { continue }
            let el = wrappedText(0, y, text, textStyle(stepTextFontPx, solveStrokeColor(a.color)), columnPx)
            els.append(el)
            y = el.y + el.h + stepInnerGapPx
        }
        return els
    }

    static func grouped(_ els: [WBElement]) -> [WBElement] {
        let group = Elements.newId()
        return els.map { el in el.with { $0.group = group } }
    }

    // MARK: Drawings

    private static func strokePx(_ size: DrawingSize) -> Double { size == .small ? 2 : size == .large ? 8 : 4 }
    /// Font sizes of text and notes in the answer column's sketch.
    private static func sketchFontPx(_ size: DrawingSize) -> Double { size == .small ? 13 : size == .large ? 20 : 16 }
    /// Size of a sticky note made by a drawing; it grows in height to fit its text.
    private static let drawingNoteWPx = 200.0
    private static let drawingNoteHPx = 80.0

    /// The style a hand-made element of `tool` gets with these prefs (screen points) at `zoom`; the font size only
    /// matters to text and notes.
    private static func toolStyle(_ tool: ToolId, _ color: SolveColor, _ strokePx: Double, _ fontPx: Double, _ zoom: Double) -> Style {
        var prefs = Elements.defaultPrefs()
        prefs.stroke = solveStrokeColor(color)
        prefs.strokeWidth = strokePx
        if tool == .note || tool == .text { prefs.fontSize = fontPx }
        return Elements.styleForTool(prefs, zoom, tool)
    }

    /// One drawing as board elements. `at` maps a point of the drawing's frame to where it goes; strokes and boxes are
    /// made in those units with styles for `zoom` (as the board's own tools do). Text and notes are made in screen
    /// points and placed with toBoard. [] for a drawing with nothing to draw.
    static func drawingElements(_ d: SolveDrawing, _ at: (Double, Double) -> Point, _ zoom: Double, _ fontPx: Double) -> [WBElement] {
        var pts: [Point] = []
        for i in stride(from: 0, to: d.points.count - 1, by: 2) {
            let p = at(d.points[i], d.points[i + 1])
            if p.x.isFinite && p.y.isFinite { pts.append(p) }
        }
        let k = 1 / zoomOf(zoom)
        let stroke = strokePx(d.size)
        switch d.kind {
        case .pen, .highlighter:
            if pts.count < 2 { return [] }
            return [Elements.createPath(pts, toolStyle(d.kind == .pen ? .pen : .highlighter, d.color, stroke, fontPx, zoom), d.kind == .highlighter)]
        case .rect, .ellipse:
            if pts.count < 2 { return [] }
            let box = Geometry.rectFromPoints(pts[0], pts[1])
            guard box.w > 0, box.h > 0 else { return [] }
            return [Elements.createShape(d.kind == .rect ? .rect : .ellipse, box, toolStyle(d.kind == .rect ? .rect : .ellipse, d.color, stroke, fontPx, zoom))]
        case .line, .arrow:
            if pts.count < 2 || pts[0] == pts[1] { return [] }
            return [Elements.createLine(pts[0], pts[1], toolStyle(d.kind == .line ? .line : .arrow, d.color, stroke, fontPx, zoom))]
        case .text:
            let text = cleanText(d.text)
            guard let first = pts.first, !text.isEmpty else { return [] }
            return [toBoard(wrappedText(0, 0, text, textStyle(fontPx, solveStrokeColor(d.color)), labelWrapPx * 1.5), k, first.x, first.y)]
        case .note:
            let text = cleanText(d.text)
            guard let first = pts.first, !text.isEmpty else { return [] }
            let style = toolStyle(.note, d.color, strokePx(.small), fontPx, 1)
            let note = Elements.createShape(.note, Rect(x: 0, y: 0, w: drawingNoteWPx, h: drawingNoteHPx), style)
            return [toBoard(Elements.relayout(note.with { $0.text = text }), k, first.x, first.y)]
        }
    }

    /// The 'figure' drawings as one sketch (1 unit of figureBox = 1 point), left-aligned at x = 0.
    private static func buildSketch(_ drawings: [SolveDrawing], _ skipped: inout [String]) -> [WBElement] {
        let sketch = drawings.filter { $0.frame == .figure }
        if sketch.isEmpty { return [] }
        let els = sketch.flatMap { d in
            drawingElements(d, { x, y in
                Point(clamp(finiteOr0(x), 0, SolveTypes.figureBox.width), clamp(finiteOr0(y), 0, SolveTypes.figureBox.height))
            }, 1, sketchFontPx(d.size))
        }
        if els.isEmpty {
            skipped.append("Could not draw the sketch")
            return []
        }
        return alignLeft(els)
    }

    // MARK: Figures

    /// A compiled figure as an image of its first page, at x = 0, title above; [] when its size is unusable.
    private static func buildFigure(_ figure: SolveFigureImage) -> [WBElement] {
        let w = figure.width * pxPerPt
        let h = figure.height * pxPerPt
        guard w > 0, h > 0, w.isFinite, h.isFinite else { return [] }
        let scale = min(figureMaxWPx / w, figureMaxHPx / h, figureMaxUpscale)
        var els: [WBElement] = []
        let title = cleanLabel(figure.title)
        var top = 0.0
        if !title.isEmpty {
            let style = textStyle(titleFontPx, ink, .center)
            let size = measure(title, style, max(w * scale, labelWrapPx))
            els.append(Elements.createText(Point((w * scale - size.w) / 2, 0), size.text, style))
            top = size.h + 8
        }
        // Paper: opaque whatever the drawing opacity is (as an imported PDF).
        var style = Elements.styleForTool(Elements.defaultPrefs(), 1, .select)
        style.opacity = 1
        els.append(Elements.createImage(figure.assetId, Rect(x: 0, y: top, w: w * scale, h: h * scale), style, page: 1))
        return alignLeft(els)
    }

    // MARK: The column

    static func buildStage(_ result: SolveResult, _ loose: [SolveAnnotation] = [], _ figures: [SolveFigureImage] = []) -> Stage {
        var skipped: [String] = []
        var stacked: [WBElement] = []
        var cursor = 0.0
        /// Put a section under what is there, by what it paints (so strokes and arrow heads never run into the section above).
        func add(_ section: [WBElement]) {
            guard let b = Elements.contentBounds(section) else { return }
            stacked += section.map { Elements.translateElement($0, 0, cursor - b.y) }
            cursor += b.h + sectionGapPx
        }

        let problem = cleanText(result.problem)
        if !problem.isEmpty { add([wrappedText(0, 0, problem, textStyle(problemFontPx, gray), columnPx)]) }
        add(buildSteps(result.steps))
        let answer = cleanText(result.answer)
        if !answer.isEmpty { add(buildAnswer(answer)) }
        add(buildLooseAnnotations(loose))
        for graph in result.graphs { add(buildGraph(graph, &skipped)) }
        for diagram in result.diagrams { add(buildDiagram(diagram, &skipped)) }
        add(buildSketch(result.drawings, &skipped))
        for figure in figures { add(buildFigure(figure)) }

        guard let b = Elements.contentBounds(stacked) else { return Stage(skipped: skipped) }
        return Stage(elements: stacked.map { Elements.translateElement($0, -b.x, -b.y) }, w: b.w, h: b.h, skipped: skipped)
    }
}
