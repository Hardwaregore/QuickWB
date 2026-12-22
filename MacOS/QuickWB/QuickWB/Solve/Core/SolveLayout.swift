import Foundation

/// A compiled LaTeX figure ready to be shown: a PDF asset (page 1 is the figure) and its page size.
struct SolveFigureImage: Equatable, Sendable {
    var assetId: String
    var title: String = ""
    /// Page size in PDF points.
    var width: Double
    var height: Double
}

/// What layout needs beyond the result: the picture the model saw (for annotations and marks) and the compiled figures.
struct SolveLayoutContext: Equatable, Sendable {
    /// nil: nothing is written on the picture, annotations go in the answer column.
    var picture: SolvePicture?
    var figures: [SolveFigureImage] = []
}

struct SolveBlock: Sendable {
    /// Elements in z-order: marks on the picture first, then the answer column.
    var elements: [WBElement]
    /// Bounding box of the block (world units), including every element's stroke.
    var bounds: Rect
    /// Human-readable notes about things that could not be drawn (e.g. 'Could not graph "y = foo(x)"').
    var skipped: [String]
}

/// src/solve/layout.ts: turns a SolveResult into board elements and decides where they go. The header of layout.ts
/// describes the answer column, the marks on the picture, graphs and diagrams.
///
/// UNITS: sizes are chosen in SCREEN points and divided by `zoom` (camera.z when the solve was started), so a result
/// looks the same on screen at any zoom depth. The whole block is laid out in screen points first and is scaled by
/// 1 / zoom as the very last step.
///
/// This file: constants, placing, the entry points. SolveLayoutColumn: the answer column. SolveLayoutPicture: what is
/// written on the picture.
enum SolveLayout {
    static let columnPx = 460.0
    static let graphWPx = 420.0
    static let graphHPx = 300.0
    static let graph3dHPx = 360.0
    static let diagramMaxWPx = 420.0
    static let diagramMaxHPx = 320.0
    /// Gap between the highlighted region and the result block.
    static let regionGapPx = 28.0
    /// Vertical gap between the sections of a block.
    static let sectionGapPx = 18.0
    /// chooseOrigin's last resort goes right instead of down only when the way right is shorter than this share of
    /// the way down.
    static let sweepRightBias = 0.9

    /// Left gutter of numbered steps (the numbers sit in it).
    static let stepGutterPx = 26.0
    /// Vertical gap between steps, and between the parts of one step.
    static let stepGapPx = 14.0
    static let stepInnerGapPx = 4.0
    /// Padding inside the answer box.
    static let answerPadPx = 10.0
    /// Largest LaTeX figure (screen points); small figures are enlarged by at most figureMaxUpscale.
    static let figureMaxWPx = 420.0
    static let figureMaxHPx = 360.0
    static let figureMaxUpscale = 1.5
    /// CSS px per PDF point.
    static let pxPerPt = 96.0 / 72

    static let problemFontPx = 13.0
    static let answerFontPx = 20.0
    static let stepTitleFontPx = 16.0
    static let stepTextFontPx = 15.0
    static let stepMathFontPx = 16.0
    static let titleFontPx = 14.0
    static let graphFontPx = 13.0
    static let diagramFontPx = 14.0
    static let diagramLabelFontPx = 13.0

    static let diagramStrokePx = 2.0
    /// Outer diameter of a dot (its outline included).
    static let dotPx = 7.0
    static let dotStrokePx = 1.0

    /// Wrapping width of labels that have no natural width (line / dot labels, diagram text).
    static let labelWrapPx = 200.0

    static let ink: Color = "ink"
    static let gray: Color = "#868e96"
    static let green: Color = "#2f9e44"
    static let blue: Color = "#1971c2"
    static let red: Color = "#e03131"
    /// A very light green behind the answer (fixed: the green text must read on it in either theme).
    static let answerFill: Color = "#ebfbee"
    static let answerStrokePx = 1.5

    /// Board colour for strokes and text of a SolveColor.
    static func solveStrokeColor(_ color: SolveColor) -> Color {
        switch color {
        case .ink: return ink
        case .gray: return gray
        case .red: return red
        case .orange: return "#f08c00"
        case .green: return green
        case .blue: return blue
        case .purple: return "#9c36b5"
        }
    }

    /// Light fill that goes with a SolveColor.
    static func solveFillColor(_ color: SolveColor) -> Color {
        switch color {
        case .ink, .gray: return "#e9ecef"
        case .red: return "#ffc9c9"
        case .orange: return "#ffd8a8"
        case .green: return "#b2f2bb"
        case .blue: return "#a5d8ff"
        case .purple: return "#d0bfff"
        }
    }

    // MARK: - Helpers
    // Everything up to `place` works in SCREEN points, with elements whose "world" is that plane (zoom 1).

    private static let textBase = Elements.styleForTool(Elements.defaultPrefs(), 1, .text)
    private static let lineBase = Elements.styleForTool(Elements.defaultPrefs(), 1, .line)

    static func textStyle(_ fontSize: Double, _ color: Color, _ textAlign: TextAlign = .left) -> Style {
        var s = textBase
        s.stroke = color
        s.fill = "transparent"
        s.fontSize = fontSize
        s.textAlign = textAlign
        s.arrowStart = .none
        s.arrowEnd = .none
        return s
    }

    static func strokeStyle(_ color: Color, _ strokeWidth: Double, _ dashed: Bool, _ arrowStart: ArrowHead = .none, _ arrowEnd: ArrowHead = .none) -> Style {
        var s = lineBase
        s.stroke = color
        s.fill = "transparent"
        s.strokeWidth = strokeWidth
        s.dash = dashed ? .dashed : .solid
        s.arrowStart = arrowStart
        s.arrowEnd = arrowEnd
        return s
    }

    /// Multi-line text as the model wrote it: line breaks normalised, outer white space dropped.
    static func cleanText(_ value: String) -> String { SolveText.trim(SolveText.unifyBreaks(value)) }
    /// A label that belongs on one line (it may still be wrapped).
    static func cleanLabel(_ value: String) -> String { SolveText.collapse(value) }

    /// `text` wrapped to `width`, as a text element with its top-left at (x, y). A formula is never broken.
    static func wrappedText(_ x: Double, _ y: Double, _ text: String, _ style: Style, _ width: Double) -> WBElement {
        Elements.createText(Point(x, y), TextMetrics.layoutText(text, style, width).lines.joined(separator: "\n"), style)
    }

    /// Size of `text` wrapped to `width`, and the wrapped text itself.
    static func measure(_ text: String, _ style: Style, _ width: Double) -> (text: String, w: Double, h: Double) {
        let layout = TextMetrics.layoutText(text, style, width)
        return (layout.lines.joined(separator: "\n"), layout.width, layout.height)
    }

    static func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { v < lo ? lo : v > hi ? hi : v }

    static func zoomOf(_ zoom: Double) -> Double { zoom.isFinite && zoom > 0 ? zoom : 1 }
    static func finiteOr0(_ n: Double) -> Double { n.isFinite ? n : 0 }

    /// Move the elements so that their leftmost box starts at x = 0, where the text sections start too. (Boxes, not
    /// renderBounds: those add a generous margin around arrows.)
    static func alignLeft(_ els: [WBElement]) -> [WBElement] {
        guard let b = Elements.elementsAABB(els) else { return [] }
        return els.map { Elements.translateElement($0, -b.x, 0) }
    }

    /// A label cut to a length that fits a toast.
    static func quote(_ text: String) -> String {
        let label = cleanLabel(text)
        let chars = label.unicodeScalars
        return chars.count > 60 ? "\(String(chars.prefix(59)))…" : label
    }

    // MARK: - Placing

    /// The block in screen points: what it paints starts at (0, 0).
    struct Stage {
        var elements: [WBElement] = []
        var w = 0.0
        var h = 0.0
        var skipped: [String] = []
    }

    /// An element of the screen-point plane as a board element: scaled by `k` world units per point, then moved by
    /// (dx, dy).
    static func toBoard(_ el: WBElement, _ k: Double, _ dx: Double, _ dy: Double) -> WBElement {
        let out = el.with {
            $0.style.strokeWidth *= k
            $0.style.fontSize *= k
            $0.x = dx + el.x * k
            $0.y = dy + el.y * k
            $0.w = el.w * k
            $0.h = el.h * k
            if let points = el.points { $0.points = points.map { $0 * k } }
        }
        // A text's size is derived from its font: measured again, exactly as the board will.
        return el.points == nil ? Elements.relayout(out) : out
    }

    private static func place(_ stage: Stage, _ origin: Point, _ zoom: Double) -> SolveBlock {
        let at = Point(finiteOr0(origin.x), finiteOr0(origin.y))
        let k = 1 / zoomOf(zoom)
        let elements = stage.elements.map { toBoard($0, k, at.x, at.y) }
        return SolveBlock(elements: elements, bounds: Elements.contentBounds(elements) ?? Rect(x: at.x, y: at.y, w: 0, h: 0), skipped: stage.skipped)
    }

    /// The marks on the picture and the column together: one block, one bounds.
    private static func withMarks(_ column: SolveBlock, _ marks: [WBElement]) -> SolveBlock {
        guard let markBounds = Elements.contentBounds(marks) else { return column }
        return SolveBlock(
            elements: marks + column.elements, bounds: column.elements.isEmpty ? markBounds : Geometry.unionRects(markBounds, column.bounds),
            skipped: column.skipped)
    }

    /// Build the column for `result` with its top-left corner at `origin` (world); nothing is written on a picture.
    /// `zoom` is camera.z (non-finite or <= 0 is treated as 1). An empty result gives no elements and a zero-size
    /// bounds at the origin.
    static func buildSolveBlock(_ result: SolveResult, _ origin: Point, _ zoom: Double, _ figures: [SolveFigureImage] = []) -> SolveBlock {
        place(buildStage(result, looseNotes(result), figures), origin, zoom)
    }

    /// The block for a question that has no place on the board: in the middle of `view` (the visible part of the
    /// board, world units); one taller than the view starts at its top. When that would cover something on the
    /// board, the nearest free spot (chooseOrigin) is taken instead. Marks on the picture (the view, when it was
    /// sent) are placed as in layoutSolveResult.
    static func layoutSolveResultInView(
        _ result: SolveResult, _ view: Rect, _ zoom: Double, _ existing: some Sequence<WBElement> = [WBElement](), _ context: SolveLayoutContext = SolveLayoutContext()
    ) -> SolveBlock {
        let existing = Array(existing)
        let marks = pictureMarks(result, context, zoom, existing)
        let stage = buildStage(result, marks.unplaced, context.figures)
        let k = 1 / zoomOf(zoom)
        let w = stage.w * k
        let h = stage.h * k
        let x = view.x + (view.w - w) / 2
        let y = h <= view.h ? view.y + (view.h - h) / 2 : view.y
        // A region of no size whose "below" is the middle of the view, the first spot chooseOrigin tries.
        let above = Rect(x: x, y: y - regionGapPx * k, w: 0, h: 0)
        return withMarks(place(stage, chooseOrigin(above, (w, h), existing + marks.elements, zoom), zoom), marks.elements)
    }

    /// A heading and a body of plain text (the thinking summary) as a block placed beside `region`, clear of what is
    /// on the board.
    static func layoutNote(_ heading: String, _ body: String, _ region: Rect, _ existing: some Sequence<WBElement>, _ zoom: Double) -> SolveBlock {
        var elements = [wrappedText(0, 0, heading, textStyle(problemFontPx, gray), columnPx)]
        let text = cleanText(body)
        if !text.isEmpty { elements.append(wrappedText(0, elements[0].h + sectionGapPx / 2, text, textStyle(problemFontPx, ink), columnPx)) }
        var stage = Stage(elements: elements)
        if let b = Elements.contentBounds(elements) {
            stage = Stage(elements: elements.map { Elements.translateElement($0, -b.x, -b.y) }, w: b.w, h: b.h)
        }
        let k = 1 / zoomOf(zoom)
        return place(stage, chooseOrigin(region, (stage.w * k, stage.h * k), existing, zoom), zoom)
    }

    /// Where to put a block of `size` (world units) relative to the highlighted `region` so that it does not cover
    /// existing content: directly BELOW the region (left edges aligned), to the RIGHT of it (top edges aligned), to
    /// the LEFT, then ABOVE, each regionGapPx / zoom away; the first whose rectangle intersects no element's bounds
    /// (renderBounds) other than those lying inside the region itself. If all four are blocked, the block slides
    /// away from the region to the first free spot: down its column, or to the right along its row when that is
    /// clearly the shorter way out (sweepRightBias). Returns the block's top-left corner.
    static func chooseOrigin(_ region: Rect, _ size: (w: Double, h: Double), _ existing: some Sequence<WBElement>, _ zoom: Double) -> Point {
        let gap = regionGapPx / zoomOf(zoom)
        let r = Rect(x: finiteOr0(region.x), y: finiteOr0(region.y), w: max(0, finiteOr0(region.w)), h: max(0, finiteOr0(region.h)))
        let w = max(0, finiteOr0(size.w))
        let h = max(0, finiteOr0(size.h))

        var obstacles: [Rect] = []
        for el in existing {
            let b = Elements.renderBounds(el)
            // Inside the region is the question itself.
            if SolveText.isFinite(b) && !Geometry.rectContainsRect(r, b) { obstacles.append(b) }
        }
        func isFree(_ p: Point) -> Bool {
            let block = Rect(x: p.x, y: p.y, w: w, h: h)
            return !obstacles.contains { Geometry.rectsIntersect($0, block) }
        }

        let below = Point(r.x, r.y + r.h + gap)
        let beside = Point(r.x + r.w + gap, r.y)
        for c in [below, beside, Point(r.x - gap - w, r.y), Point(r.x, r.y - gap - h)] where isFree(c) { return c }

        // Slide the block along one axis from `start`: every obstacle it would touch pushes it past that obstacle.
        func sweep(_ start: Double, _ length: Double, lane: (from: Double, to: Double), along: (Rect) -> (from: Double, to: Double), across: (Rect) -> (from: Double, to: Double)) -> Double {
            var at = start
            let inLane = obstacles.enumerated()
                .filter { across($1).from <= lane.to && lane.from <= across($1).to && along($1).to >= at }
                .sorted { a, b in along(a.element).from != along(b.element).from ? along(a.element).from < along(b.element).from : a.offset < b.offset }
            for (_, o) in inLane {
                if along(o).from > at + length { break }
                if along(o).to >= at { at = along(o).to + gap }
            }
            return at
        }
        func xs(_ o: Rect) -> (from: Double, to: Double) { (o.x, o.x + o.w) }
        func ys(_ o: Rect) -> (from: Double, to: Double) { (o.y, o.y + o.h) }
        let down = sweep(below.y, h, lane: (below.x, below.x + w), along: ys, across: xs)
        let right = sweep(beside.x, w, lane: (beside.y, beside.y + h), along: xs, across: ys)
        // Below reads more naturally; go right only when that is clearly the shorter way out.
        return right - beside.x < (down - below.y) * sweepRightBias ? Point(right, beside.y) : Point(below.x, down)
    }

    /// What the answer is put beside: the writing in the region (what lies in it, by its middle) and the marks made
    /// on it, not the region itself, which is as loose as the drag that made it. Its left edge is the writing's
    /// (marks may stand left of that). The region when nothing is written in it; something much larger than the
    /// region (a page under it) is not "in" it.
    static func questionBounds(_ region: Rect, _ existing: some Sequence<WBElement>, _ marks: [WBElement] = []) -> Rect {
        var content: Rect?
        for el in existing {
            let b = Elements.renderBounds(el)
            if !SolveText.isFinite(b) { continue }
            let cx = b.x + b.w / 2
            let cy = b.y + b.h / 2
            if cx < region.x || cx > region.x + region.w || cy < region.y || cy > region.y + region.h { continue }
            if b.w > 2 * region.w || b.h > 2 * region.h { continue }
            content = content.map { Geometry.unionRects($0, b) } ?? b
        }
        guard let content else { return region }
        let all = Elements.contentBounds(marks).map { Geometry.unionRects(content, $0) } ?? content
        return Rect(x: content.x, y: all.y, w: all.x + all.w - content.x, h: all.h)
    }

    /// The marks on the picture first (markUpPicture, when `context.picture` is given), then the column: chooseOrigin
    /// for its size beside the question (questionBounds: under the writing and in line with it, keeping clear of the
    /// marks too), then scaled and moved there once. Annotations without a place on the picture join the column.
    static func layoutSolveResult(
        _ result: SolveResult, _ region: Rect, _ existing: some Sequence<WBElement>, _ zoom: Double, _ context: SolveLayoutContext = SolveLayoutContext()
    ) -> SolveBlock {
        let existing = Array(existing)
        let marks = pictureMarks(result, context, zoom, existing)
        let stage = buildStage(result, marks.unplaced, context.figures)
        let k = 1 / zoomOf(zoom)
        let origin = chooseOrigin(questionBounds(region, existing, marks.elements), (stage.w * k, stage.h * k), existing + marks.elements, zoom)
        return withMarks(place(stage, origin, zoom), marks.elements)
    }
}
