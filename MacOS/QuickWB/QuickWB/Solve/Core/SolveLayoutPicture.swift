import Foundation

// What the result writes and draws on the picture: annotation cards, results after an equal sign, grading marks.

extension SolveLayout {
    /// Gap between an annotation and what it belongs to (a mark drawn around it included), and between annotations.
    static let annotationGapPx = 12.0
    /// Room between an annotation's text and the edge of its card: more at the sides, as on a label.
    static let annotationPadXPx = 10.0
    static let annotationPadYPx = 6.0
    /// Annotation text size: this share of the picture's longer side on screen, within these bounds.
    private static let annotationFontShare = 0.022
    static let annotationFontMinPx = 14.0
    static let annotationFontMaxPx = 22.0
    /// A result after an equal sign that no typed text gives a size for: this share of the height of the writing.
    private static let resultFontShare = 0.6
    static let resultFontMaxPx = 48.0
    /// Space between the equal sign and the result written after it, in font sizes.
    private static let resultGapEm = 0.3
    /// A result that would cover more than this share of itself in other writing goes on a card instead.
    private static let resultCoverShare = 0.25
    /// Nearly opaque white behind an annotation: readable over a photo, and the picture still shows at its edges.
    private static let annotationFill: Color = "#ffffffeb"
    /// Board elements covering more than this share of the picture are what the question sits on (a photo, a page),
    /// not content to keep clear.
    private static let backdropShare = 0.5
    /// Positions tried per axis when looking for free space.
    private static let searchSteps = 24

    /// Text on the picture: a share of the annotation size there.
    private static func pictureFontShare(_ size: DrawingSize) -> Double { size == .small ? 0.85 : size == .large ? 1.3 : 1 }

    /// Font size (screen points) of what is written on the picture: in proportion to how large it is on screen.
    static func annotationFontPx(_ picture: SolvePicture, _ zoom: Double) -> Double {
        let long = max(picture.rect.w, picture.rect.h) * zoomOf(zoom)
        let px = Geometry.jsRound(long * annotationFontShare)
        return px.isFinite ? clamp(px, annotationFontMinPx, annotationFontMaxPx) : annotationFontMinPx
    }

    /// The world box of an annotation's content (its pixel box on the picture, mapped).
    static func annotationSource(_ picture: SolvePicture, _ a: SolveAnnotation) -> Rect {
        let p = SolveVision.pictureToWorld(picture, SolveText.min(a.left, a.right), SolveText.min(a.top, a.bottom))
        let q = SolveVision.pictureToWorld(picture, SolveText.max(a.left, a.right), SolveText.max(a.top, a.bottom))
        return Rect(x: p.x, y: p.y, w: q.x - p.x, h: q.y - p.y)
    }

    /// Do the rects overlap by more than a shared edge?
    private static func overlaps(_ a: Rect, _ b: Rect) -> Bool { a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h }

    private static func overlapArea(_ a: Rect, _ b: Rect) -> Double {
        let w = min(a.x + a.w, b.x + b.w) - max(a.x, b.x)
        let h = min(a.y + a.h, b.y + b.h) - max(a.y, b.y)
        return w > 0 && h > 0 ? w * h : 0
    }

    private static func coveredArea(_ r: Rect, _ content: [Rect]) -> Double { content.reduce(0) { $0 + overlapArea($1, r) } }

    private static func covered(_ spot: Rect, _ content: [Rect], _ share: Double) -> Bool { coveredArea(spot, content) > share * spot.w * spot.h }

    private static func rectDistance(_ a: Rect, _ b: Rect) -> Double {
        hypot(max(0, b.x - (a.x + a.w), a.x - (b.x + b.w)), max(0, b.y - (a.y + a.h), a.y - (b.y + b.h)))
    }

    // MARK: Cards

    /// Top-left corners right next to `box` on each side (start, middle and end of that side), the preferred side
    /// first. Beside something about its own size (one line of writing, the ellipse round a mistake) the middle comes
    /// first, so the two sit on one line; beside something much larger (a whole problem), the start.
    private static func besideBox(_ box: Rect, _ w: Double, _ h: Double, _ gap: Double, _ side: AnnotationSide) -> [Point] {
        func along(_ from: Double, _ length: Double, _ size: Double) -> [Double] {
            let middle = from + (length - size) / 2
            let end = from + length - size
            return size >= 0.4 * length ? [middle, from, end] : [from, middle, end]
        }
        let ys = along(box.y, box.h, h)
        let xs = along(box.x, box.w, w)
        return ([side] + AnnotationSide.allCases.filter { $0 != side }).flatMap { s -> [Point] in
            switch s {
            case .right: return ys.map { Point(box.x + box.w + gap, $0) }
            case .left: return ys.map { Point(box.x - gap - w, $0) }
            case .below: return xs.map { Point($0, box.y + box.h + gap) }
            case .above: return xs.map { Point($0, box.y - gap - h) }
            }
        }
    }

    /// Where an annotation of w x h (world) goes: the free spot nearest its content (`source`) inside the picture, or
    /// just outside it. Never on top of another annotation (`taken`); covering content (`avoid`) is only accepted
    /// when there is no other way, and then as little as possible. nil when no spot is left.
    private static func findSpot(
        _ source: Rect, _ w: Double, _ h: Double, _ side: AnnotationSide, _ picture: Rect, _ avoid: [Rect], _ taken: [Rect], _ gap: Double
    ) -> Rect? {
        let area = Rect(x: picture.x - w - gap, y: picture.y - h - gap, w: picture.w + 2 * (w + gap), h: picture.h + 2 * (h + gap))
        var candidates = besideBox(source, w, h, gap, side)
        // A grid over the area for when nothing beside the content is free. The steps are counted: far from the origin
        // one may be too small to move a coordinate at all.
        func grid(_ from: Double, _ length: Double, _ size: Double) -> [Double] {
            let step = max(length / Double(searchSteps), gap)
            var out: [Double] = []
            var v = from
            while v + size <= from + length + 1e-9 * length, out.count <= searchSteps {
                out.append(v)
                v += step
            }
            return out
        }
        let xs = grid(area.x, area.w, w)
        for y in grid(area.y, area.h, h) { for x in xs { candidates.append(Point(x, y)) } }
        let long = max(picture.w, picture.h)
        // Going outside the picture costs as much as moving this far away inside it.
        let outside = 0.1 * long
        var best: Rect?
        var bestCovered = Double.infinity
        var bestCost = Double.infinity
        for c in candidates {
            let r = Rect(x: c.x, y: c.y, w: w, h: h)
            if !Geometry.rectContainsRect(area, r) { continue }
            let spaced = Rect(x: r.x - gap / 2, y: r.y - gap / 2, w: r.w + gap, h: r.h + gap)
            if taken.contains(where: { overlaps($0, spaced) }) { continue }
            // Small differences in coverage do not count: they come from rounding, not from what is hidden.
            let share = Geometry.jsRound(coveredArea(r, avoid) / (w * h) * 20) / 20
            // Right beside the content (one gap away) is as good as it gets; touching it is no better.
            let cost = max(gap, rectDistance(r, source)) + (Geometry.rectContainsRect(picture, r) ? 0 : outside)
            // Ties go to the earlier candidate (the preferred side first), whatever the rounding at this zoom depth.
            if share < bestCovered || (share == bestCovered && cost < bestCost - 1e-9 * long) {
                best = r
                bestCovered = share
                bestCost = cost
            }
        }
        return best
    }

    /// An annotation's elements at (0, 0): a soft white card and the text on it, grouped.
    private static func annotationCard(_ a: SolveAnnotation, _ fontPx: Double, _ wrapPx: Double) -> [WBElement] {
        // The card is light in either theme: 'ink' text would turn white on it in the dark one.
        let color = a.color == .ink ? Constants.noteTextColor : solveStrokeColor(a.color)
        let label = wrappedText(annotationPadXPx, annotationPadYPx, cleanText(a.text), textStyle(fontPx, color), wrapPx)
        var style = strokeStyle("\(color)40", 1, false)
        style.fill = annotationFill
        let card = Elements.createShape(.rect, Rect(x: 0, y: 0, w: label.w + 2 * annotationPadXPx, h: label.h + 2 * annotationPadYPx), style)
        return grouped([card, label])
    }

    /// What is already on the picture that annotations should keep clear of (not the photo or page it is on).
    private static func contentOn(_ picture: Rect, _ existing: [WBElement], except skipped: WBElement? = nil) -> [Rect] {
        let grown = Rect(x: picture.x - picture.w / 2, y: picture.y - picture.h / 2, w: picture.w * 2, h: picture.h * 2)
        return existing.compactMap { el in
            if el === skipped { return nil }
            let b = Elements.renderBounds(el)
            if !SolveText.isFinite(b) || !Geometry.rectsIntersect(b, grown) { return nil }
            return overlapArea(b, picture) > backdropShare * picture.w * picture.h ? nil : b
        }
    }

    /// The box a card is put beside: the content, grown to take in a mark drawn around it (the ellipse round a
    /// mistake), so that the card keeps its gap from the mark too. A mark much larger than the content (an arrow
    /// across the picture) is not "around" it.
    private static func anchorOf(_ source: Rect, _ marks: [Rect], _ gap: Double) -> Rect {
        let cx = source.x + source.w / 2
        let cy = source.y + source.h / 2
        var box = source
        for m in marks {
            if !(m.x <= cx && cx <= m.x + m.w && m.y <= cy && cy <= m.y + m.h) { continue }
            if m.w > 2.5 * source.w + 4 * gap || m.h > 2.5 * source.h + 4 * gap { continue }
            box = Geometry.unionRects(box, m)
        }
        return box
    }

    // MARK: Results after an equal sign

    /// Text that ends in an equal sign (a closing math delimiter or a question mark after it aside).
    private static let reEndsOpen = SolveText.regex("=[\(SolveText.space)]*\\??[\(SolveText.space)]*(?:\\$\\$?|\\\\\\)|\\\\\\])?[\(SolveText.space)]*\\z")

    /// The typed text on the board that `box` is about and that ends in an equal sign: where a result is written exactly.
    private static func openEquation(_ box: Rect, _ existing: [WBElement]) -> WBElement? {
        var best: WBElement?
        var most = 0.0
        for el in existing {
            guard case .text(let text) = el.content, !(abs(el.rotation) > 1e-9) else { continue }
            let shared = overlapArea(el.box, box)
            if shared > most && SolveText.matches(reEndsOpen, text) {
                best = el
                most = shared
            }
        }
        return best
    }

    /// Where a result goes: its font size, the x it starts at and the y of its middle (world units), and the font to match.
    private struct ResultSpot {
        var fontSize: Double
        var x: Double
        var middle: Double
        var family: FontFamily?
    }

    /// After the last line of typed text `el`, in its size.
    private static func afterText(_ el: WBElement) -> ResultSpot {
        let lines = TextMetrics.layoutText(el.text ?? "", el.style, nil).lines
        let lastLine = lines.last ?? ""
        let last = lines.count > 1 ? TextMetrics.layoutText(lastLine, el.style, nil) : nil
        let lineW = last.map { min($0.width, el.w) } ?? el.w
        let lineH = last.map { min($0.height, el.h) } ?? el.h
        // A display formula is centred in the element, whatever the text's alignment.
        let display = MathSegments.parseMath(SolveText.trim(lastLine))
        var align = el.style.textAlign
        if display.count == 1, case .math(_, _, true) = display[0] { align = .center }
        let end = el.x + (align == .center ? (el.w + lineW) / 2 : align == .right ? el.w : lineW)
        return ResultSpot(fontSize: el.style.fontSize, x: end + resultGapEm * el.style.fontSize, middle: el.y + el.h - lineH / 2, family: el.style.fontFamily)
    }

    /// After writing that is not typed text (handwriting, a photo): beside the box the model gave, its right edge moved
    /// to where the board's own content in it ends (strokes), in a size taken from the height of the writing.
    private static func afterBox(_ box: Rect, _ content: [Rect], _ k: Double) -> ResultSpot {
        var end: Double?
        for c in content {
            let cx = c.x + c.w / 2
            let cy = c.y + c.h / 2
            if cx < box.x - 0.2 * box.w || cx > box.x + 1.2 * box.w || cy < box.y - 0.2 * box.h || cy > box.y + 1.2 * box.h { continue }
            end = max(end ?? -.infinity, c.x + c.w)
        }
        let fontSize = clamp(box.h / k * resultFontShare, annotationFontMinPx, resultFontMaxPx) * k
        return ResultSpot(fontSize: fontSize, x: (end ?? box.x + box.w) + resultGapEm * fontSize, middle: box.y + box.h / 2)
    }

    /// A 'result' annotation as text straight after the equal sign its box ends in, in the green of the answer box.
    /// nil when it would run over other writing there (the line was not left open after all): it then goes on a card.
    private static func resultText(_ a: SolveAnnotation, _ box: Rect, _ picture: Rect, _ existing: [WBElement], _ k: Double) -> WBElement? {
        let typed = openEquation(box, existing)
        // Everything else that is written there: the line itself is what the value continues.
        let content = contentOn(picture, existing, except: typed)
        let spot = typed.map(afterText) ?? afterBox(box, content, k)
        guard spot.fontSize.isFinite, spot.x.isFinite, spot.middle.isFinite, spot.fontSize > 0 else { return nil }
        var style = textStyle(spot.fontSize, green)
        if let family = spot.family { style.fontFamily = family }
        let label = Elements.createText(Point(0, 0), SolveLatex.inlineMath(cleanText(a.text)), style)
        let el = Elements.translateElement(label, spot.x, spot.middle - label.h / 2)
        return covered(Elements.renderBounds(el), content, resultCoverShare) ? nil : el
    }

    // MARK: Grading marks

    /// A verdict's mark is this share of the height of the graded writing on screen, within these limits.
    private static let verdictShare = 0.5
    static let verdictMinPx = 16.0
    static let verdictMaxPx = 34.0
    /// The room between a graded item and its mark, and between a cross and its correction, in marks.
    private static let verdictGapMarks = 0.5
    /// The marks of one column of items stand in one line when the items end within this many marks of each other.
    private static let verdictAlignMarks = 4.0
    /// A mark is in the way of other writing when this share of it is covered.
    private static let verdictCoverShare = 0.15
    /// A mark reads as its own item's only with this many marks of nothing on the side away from the item: between two
    /// columns that stand close together it would read as either's.
    private static let verdictClearMarks = 1.0
    /// A correction's font size, as a share of the mark it follows.
    private static let verdictTextShare = 0.75

    private static func isVerdict(_ a: SolveAnnotation) -> Bool { a.kind == .correct || a.kind == .incorrect }

    /// The graded item on the board: its box drawn in to the writing that is in it (the model's boxes are estimates;
    /// what is written there is exact). Writing much larger than the box is not "in" it.
    private static func gradedItem(_ box: Rect, _ content: [Rect]) -> Rect {
        var out: Rect?
        for c in content {
            let cx = c.x + c.w / 2
            let cy = c.y + c.h / 2
            if cx < box.x || cx > box.x + box.w || cy < box.y || cy > box.y + box.h { continue }
            if c.w > 1.5 * box.w || c.h > 1.5 * box.h { continue }
            out = out.map { Geometry.unionRects($0, c) } ?? c
        }
        return out ?? box
    }

    /// Which column of the page each item stands in: items whose widths overlap by half the narrower one share a column.
    private static func columnsOf(_ items: [Rect]) -> [Int] {
        var cols: [(x0: Double, x1: Double)] = []
        var out = [Int](repeating: 0, count: items.count)
        for i in items.indices.sorted(by: { items[$0].x != items[$1].x ? items[$0].x < items[$1].x : $0 < $1 }) {
            let r = items[i]
            if let col = cols.firstIndex(where: { min($0.x1, r.x + r.w) - max($0.x0, r.x) >= 0.5 * min($0.x1 - $0.x0, r.w) }) {
                cols[col] = (min(cols[col].x0, r.x), max(cols[col].x1, r.x + r.w))
                out[i] = col
            } else {
                out[i] = cols.count
                cols.append((r.x, r.x + r.w))
            }
        }
        return out
    }

    private enum Side { case left, right }

    /// Where each item's mark stands on one side of the items: beside its item, in line with the marks of its column.
    private static func verdictSpots(_ items: [Rect], _ cols: [Int], _ side: Side, _ size: Double) -> [Rect] {
        let gap = verdictGapMarks * size
        func edge(_ r: Rect) -> Double { side == .right ? r.x + r.w : r.x }
        return items.indices.map { i in
            let r = items[i]
            let own = edge(r)
            let line = items.indices.lazy.filter { cols[$0] == cols[i] }.map { edge(items[$0]) }.reduce(own) { side == .right ? max($0, $1) : min($0, $1) }
            let at = abs(line - own) <= verdictAlignMarks * size ? line : own
            return Rect(x: side == .right ? at + gap : at - gap - size, y: r.y + r.h / 2 - size / 2, w: size, h: size)
        }
    }

    /// A check mark (green) or a cross (red) in `spot`, as two grouped straight strokes.
    private static func verdictMark(_ correct: Bool, _ spot: Rect, _ strokeWidth: Double) -> [WBElement] {
        func at(_ u: Double, _ v: Double) -> Point { Point(spot.x + u * spot.w, spot.y + v * spot.h) }
        let strokes = correct
            ? [(at(0.06, 0.56), at(0.36, 0.88)), (at(0.36, 0.88), at(0.96, 0.12))]
            : [(at(0.14, 0.14), at(0.86, 0.86)), (at(0.86, 0.14), at(0.14, 0.86))]
        let style = strokeStyle(correct ? green : red, strokeWidth, false)
        return grouped(strokes.map { Elements.createLine($0.0, $0.1, style) })
    }

    private struct Verdicts {
        /// The marks, then the corrections written beside a cross.
        var elements: [WBElement] = []
        /// What they paint: later writing keeps clear of it.
        var bounds: [Rect] = []
        /// Corrections that found no room beside their item: they go on a card, as a note.
        var notes: [SolveAnnotation] = []
    }

    /// The verdicts of a grading as a marked paper: one check mark or cross beside every graded item, all the same size
    /// (from the height of the writing), in one line per column of items. A side is good for a column when every mark
    /// there is free and has free room beyond it: the right for every column when it is good for all, else the left
    /// when that is, else each column its own good side. The marks of one column are always on one side. A cross's
    /// correction is written after it in red.
    private static func verdictMarks(
        _ verdicts: [SolveAnnotation], _ picture: SolvePicture, _ content: [Rect], _ zoom: Double, _ fontPx: Double, _ wrapPx: Double
    ) -> Verdicts {
        var out = Verdicts()
        if verdicts.isEmpty { return out }
        let k = 1 / zoomOf(zoom)
        let items = verdicts.map { gradedItem(annotationSource(picture, $0), content) }
        let px = items.map(\.h).sorted()[items.count / 2] / k * verdictShare
        let size = clamp(px.isFinite ? px : verdictMinPx, verdictMinPx, verdictMaxPx) * k
        let cols = columnsOf(items)
        let right = verdictSpots(items, cols, .right, size)
        let left = verdictSpots(items, cols, .left, size)
        func spot(_ i: Int, _ side: Side) -> Rect { side == .right ? right[i] : left[i] }
        func blocked(_ spot: Rect) -> Bool { covered(spot, content, verdictCoverShare) }
        let clear = verdictClearMarks * size
        /// Free, with free room beyond it on the side away from the item.
        func roomy(_ i: Int, _ side: Side) -> Bool {
            let s = spot(i, side)
            return !blocked(s) && !covered(Rect(x: side == .right ? s.x : s.x - clear, y: s.y, w: s.w + clear, h: s.h), content, 0.03)
        }
        func of(_ col: Int) -> [Int] { items.indices.filter { cols[$0] == col } }
        func good(_ col: Int, _ side: Side) -> Bool { of(col).allSatisfy { roomy($0, side) } }
        let all = Set(cols)
        let page: Side? = all.allSatisfy { good($0, .right) } ? .right : all.allSatisfy { good($0, .left) } ? .left : nil
        var sideOf: [Int: Side] = [:]
        for c in all {
            func count(_ side: Side) -> Int { of(c).filter { blocked(spot($0, side)) }.count }
            sideOf[c] = page ?? (good(c, .right) ? .right : good(c, .left) ? .left : count(.left) < count(.right) ? .left : .right)
        }
        for (i, a) in verdicts.enumerated() {
            let s = spot(i, sideOf[cols[i]] ?? .right)
            out.elements += verdictMark(a.kind == .correct, s, clamp(size / k / 8, 2, 4) * k)
            out.bounds.append(s)
        }
        var taken = out.bounds
        for (i, a) in verdicts.enumerated() {
            let text = cleanText(a.text)
            if a.kind != .incorrect || text.isEmpty { continue }
            let mark = out.bounds[i]
            let item = items[i]
            // In proportion to the marks, and never smaller than the notes.
            let font = max(fontPx, clamp(size / k * verdictTextShare, annotationFontMinPx, annotationFontMaxPx))
            let label = wrappedText(0, 0, text, textStyle(font, red), wrapPx)
            let w = label.w * k
            let h = label.h * k
            let gap = verdictGapMarks * size
            let end = max(mark.x + mark.w, item.x + item.w)
            // After the cross (or after the item, when the cross is in front of it), else under the item.
            let tries = [Rect(x: end + gap, y: item.y + item.h / 2 - h / 2, w: w, h: h), Rect(x: item.x, y: item.y + item.h + gap / 2, w: w, h: h)]
            guard let free = tries.first(where: { !covered($0, content + taken, resultCoverShare) }) else {
                out.notes.append(asRedNote(a))
                continue
            }
            taken.append(free)
            out.bounds.append(free)
            out.elements.append(toBoard(label, k, free.x, free.y))
        }
        return out
    }

    private static func asRedNote(_ a: SolveAnnotation) -> SolveAnnotation {
        var note = a
        note.kind = .note
        note.color = .red
        return note
    }

    /// The annotations that are written in the answer column when they have no place on a picture: a 'result' only
    /// belongs after its equal sign, and a verdict beside its item (its correction, when it has one, is still said).
    static func looseNotes(_ result: SolveResult) -> [SolveAnnotation] {
        result.annotations.filter { $0.kind != .result && !cleanText($0.text).isEmpty }.map { isVerdict($0) ? asRedNote($0) : $0 }
    }

    // MARK: The picture

    struct PictureMarks {
        /// Drawings on the picture, the grading marks, the results written after an equal sign, then the notes (each a
        /// grouped card + text), in world units.
        var elements: [WBElement] = []
        /// Annotations for which no place was found: they go in the answer column.
        var unplaced: [SolveAnnotation] = []
    }

    /// The marks on the picture of `context` (none without one), and the annotations left for the column.
    static func pictureMarks(_ result: SolveResult, _ context: SolveLayoutContext, _ zoom: Double, _ existing: [WBElement]) -> PictureMarks {
        guard let picture = context.picture else { return PictureMarks(unplaced: looseNotes(result)) }
        return markUpPicture(result, picture, zoom, existing)
    }

    /// What the result writes and draws on the picture: 'picture' drawings mapped from pixels to the board, a check mark
    /// or a cross beside each graded item (verdictMarks), each 'result' straight after the equal sign of its line
    /// (resultText), then each note as a small card next to its content or the mark drawn around it (findSpot: no two
    /// cards overlap; they keep clear of the content of every annotation, of the drawings, of the results and of what
    /// is on the board there when they can). Sizes follow the picture's size on screen.
    static func markUpPicture(_ result: SolveResult, _ picture: SolvePicture, _ zoom: Double, _ existing: [WBElement]) -> PictureMarks {
        let k = 1 / zoomOf(zoom)
        let fontPx = annotationFontPx(picture, zoom)
        let drawn = result.drawings.filter { $0.frame == .picture }.flatMap { d in
            drawingElements(d, { SolveVision.pictureToWorld(picture, $0, $1) }, zoom, fontPx * pictureFontShare(d.size))
        }

        let all = result.annotations
        let content = contentOn(picture.rect, existing)
        let marks = drawn.map(Elements.renderBounds)
        let wrapPx = clamp(picture.rect.w * zoomOf(zoom) * 0.4, 140, 320)
        let graded = verdictMarks(all.filter(isVerdict), picture, content, zoom, fontPx, wrapPx)
        var avoid = content + marks + graded.bounds + all.map { annotationSource(picture, $0) }
        let gap = annotationGapPx * k
        var taken = graded.bounds

        var written: [WBElement] = []
        var notes = graded.notes
        for a in all where !isVerdict(a) && !cleanText(a.text).isEmpty {
            guard a.kind == .result, let el = resultText(a, annotationSource(picture, a), picture.rect, existing, k) else {
                notes.append(a)
                continue
            }
            let b = Elements.renderBounds(el)
            avoid.append(b)
            taken.append(b)
            written.append(el)
        }

        var cards: [WBElement] = []
        var unplaced: [SolveAnnotation] = []
        for a in notes {
            let card = annotationCard(a, fontPx, wrapPx)
            guard let b = Elements.contentBounds(card) else { continue }
            let anchor = anchorOf(annotationSource(picture, a), marks, gap)
            guard let spot = findSpot(anchor, b.w * k, b.h * k, a.side, picture.rect, avoid, taken, gap) else {
                // A result that found no place is in the answer box already.
                if a.kind != .result { unplaced.append(a) }
                continue
            }
            taken.append(spot)
            cards += card.map { toBoard($0, k, spot.x - b.x * k, spot.y - b.y * k) }
        }
        return PictureMarks(elements: drawn + graded.elements + written + cards, unplaced: unplaced)
    }
}
