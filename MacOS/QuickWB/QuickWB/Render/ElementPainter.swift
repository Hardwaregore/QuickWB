import CoreGraphics
import CoreText
import Foundation

/// Draws the elements of one frame into one context (renderer.ts drawElement and what it calls).
final class ElementPainter {
    private let cg: CGContext
    private let cam: Camera
    private let vp: Viewport
    private let pr: Double
    private let options: RenderOptions
    /// Points to the context's base space.
    private let base: CGAffineTransform
    /// Text lines outside of this are left out (screen points).
    private let shown: Box
    /// The colours in use: a CGContext cannot tell its alpha, so it is kept here.
    private var theme: ThemeName
    private var alpha = 1.0
    private var blend = CGBlendMode.normal
    private var colors: [Color: CGColor?] = [:]
    /// Paths to build in, kept for their memory.
    private let a: PathBuilder
    private let b: PathBuilder
    private let c: PathBuilder
    private var xs: [Double] = []
    private var ys: [Double] = []

    /// `band`: the only part (in screen points) that will show. Geometry does not depend on it, so that pictures made of
    /// bands have no seams.
    init(_ cg: CGContext, _ cam: Camera, _ vp: Viewport, _ options: RenderOptions, band: Rect? = nil) {
        self.cg = cg
        self.cam = cam
        self.vp = vp
        self.options = options
        pr = options.pixelRatio > 0 && options.pixelRatio.isFinite ? options.pixelRatio : 1
        base = cg.ctm
        theme = options.theme
        var shown = PathBuilder.viewBox(vp.w, vp.h, 2)
        if let band {
            shown.y0 = max(shown.y0, band.y - 2)
            shown.y1 = min(shown.y1, band.y + band.h + 2)
        }
        self.shown = shown
        a = PathBuilder(shown)
        b = PathBuilder(shown)
        c = PathBuilder(shown)
    }

    // MARK: Elements

    func draw(_ item: VisibleScene.Item) { draw(item.el, item.facts, item.under) }

    /// An element with the PDF pages under it: the part over a page is drawn in light colours, the rest as usual.
    func draw(_ el: WBElement, _ facts: ElementFacts, _ under: Paper.Under?) {
        switch under {
        case nil: draw(el, facts, options.theme)
        case .whole?: draw(el, facts, .light)
        case .partly(let pages)?:
            let view = PathBuilder.viewBox(vp.w, vp.h, 8)
            // Off the pages: everything outside each of them in turn.
            cg.saveGState()
            for page in pages {
                cg.addRect(CGRect(x: view.x0, y: view.y0, width: view.x1 - view.x0, height: view.y1 - view.y0))
                trace(page, view)
                cg.clip(using: .evenOdd)
            }
            draw(el, facts, options.theme)
            cg.restoreGState()
            // On the pages.
            cg.saveGState()
            var any = false
            for page in pages where trace(page, view) { any = true }
            if any {
                cg.clip()
                draw(el, facts, .light)
            }
            cg.restoreGState()
        }
    }

    /// Adds the outline of a PDF page to the current path.
    @discardableResult
    private func trace(_ page: WBElement, _ view: Box) -> Bool {
        let p = PathBuilder(view, measured: false)
        ElementFrame(page, cam).box(p, page)
        let pts = Clip.exceedsLimit(p.pts) ? Clip.clipPolygon(p.pts, view) : p.pts
        if pts.count < 6 { return false }
        cg.move(to: CGPoint(x: pts[0], y: pts[1]))
        for i in stride(from: 2, to: pts.count - 1, by: 2) { cg.addLine(to: CGPoint(x: pts[i], y: pts[i + 1])) }
        cg.closePath()
        return true
    }

    func draw(_ el: WBElement, _ facts: ElementFacts, _ theme: ThemeName) {
        guard cam.z > 0, cam.z.isFinite else { return }
        self.theme = theme
        let opacity = el.style.opacity
        alpha = (opacity.isFinite ? min(1, max(0, opacity)) : 1) * (options.faded.contains(el.id) ? 0.3 : 1)
        if alpha <= 0 { return }
        cg.saveGState()
        defer { cg.restoreGState() }
        cg.setAlpha(alpha)
        switch el.content {
        case .shape(let kind, let text): drawShape(el, kind, text, facts)
        case .text(let text): drawText(el, text, facts)
        case .path(let points, let highlighter, _): drawPath(el, points, highlighter)
        case .line: drawLine(el)
        case .image(let assetId, let page): drawImage(el, assetId, page)
        case .file(_, let name, _, let size): drawFile(el, name, size, facts)
        case .graph: drawGraph(el)
        }
    }

    // MARK: State

    private func color(_ hex: Color) -> CGColor? {
        if let known = colors[hex] { return known }
        let made = hex == "transparent" ? nil : MathDraw.cssColor(hex)
        colors[hex] = .some(made)
        return made
    }

    private func ink(_ color: Color) -> CGColor? { self.color(Renderer.resolveColor(color, theme)) }

    private func fade(_ factor: Double) {
        alpha *= factor
        cg.setAlpha(alpha)
    }

    /// TRUE screen line width (never clamped); 0 when there is no stroke or it is not finite.
    private func lineWidth(_ el: WBElement) -> Double {
        let sw = Renderer.finite(el.style.strokeWidth)
        let lw = sw * cam.z
        return sw > 0 && lw.isFinite ? lw : 0
    }

    /// Dash pattern for a screen line width, or nil for solid. Sub-pixel patterns are invisible and very slow: solid.
    private func dashPattern(_ dash: Dash, _ lw: Double) -> [Double]? {
        if !(lw >= 0.25) { return nil }
        switch dash {
        case .dashed: return [4 * lw, 3 * lw]
        case .dotted: return [0.1 * lw, 2.2 * lw]
        case .solid: return nil
        }
    }

    /// True when a stroke of this screen width is too wide for the context and is outlined.
    private func outlined(_ lw: Double) -> Bool { lw > Renderer.maxLineWidth }

    /// Readies `p` for the centre line of a stroke of screen width `lw`: the viewport grown by the stroke margin
    /// (+ `extra`), or, for outlined strokes, the viewport with reach = lw / 2 (see PathBuilder).
    private func strokeBuilder(_ p: PathBuilder, _ lw: Double, _ extra: Double = 0, measured: Bool) -> PathBuilder {
        if outlined(lw) {
            p.reset(PathBuilder.viewBox(vp.w, vp.h, 8), lw / 2, measured: measured)
        } else {
            p.reset(PathBuilder.viewBox(vp.w, vp.h, lw * 2 + extra + 8), measured: measured)
        }
        return p
    }

    /// Stroke `path` at its TRUE screen width: natively up to maxLineWidth, beyond that as a filled outline (the path must
    /// then come from strokeBuilder with the same width). Round caps and joins.
    private func stroke(_ path: PathBuilder, _ color: CGColor, _ lw: Double, _ dash: Dash) {
        if !(lw > 0) || !lw.isFinite { return }
        let pattern = dashPattern(dash, lw)
        if outlined(lw) {
            let whole = pattern == nil && path.pts.count / 2 <= PathBuilder.wholeOutline
            SeeThrough.line(cg, color, alpha, blend, points: whole ? 0 : nil) {
                cg.setFillColor($0)
                PathBuilder.fillStrokeOutline(cg, path, lw, pattern)
            }
            return
        }
        setLine(lw)
        func points() -> Int? {
            if let pattern, cg.width > 0, PathBuilder.dashesInParts(path, pattern) { return nil }
            return path.pts.count / 2
        }
        SeeThrough.line(cg, color, alpha, blend, points: points(), box: box(path, lw)) {
            cg.setStrokeColor($0)
            PathBuilder.strokePath(cg, path, dash: pattern)
        }
    }

    /// The part of the band that a stroke of width `lw` along `path` is in.
    private func box(_ path: PathBuilder, _ lw: Double) -> CGRect {
        var (x0, y0, x1, y1) = (Double.infinity, Double.infinity, -Double.infinity, -Double.infinity)
        for i in stride(from: 0, to: path.pts.count - 1, by: 2) {
            (x0, x1) = (min(x0, path.pts[i]), max(x1, path.pts[i]))
            (y0, y1) = (min(y0, path.pts[i + 1]), max(y1, path.pts[i + 1]))
        }
        let seen = cg.boundingBoxOfClipPath
        if !(x0 <= x1 && y0 <= y1) { return seen }
        let edge = lw / 2 + 2
        return CGRect(x: x0 - edge, y: y0 - edge, width: x1 - x0 + 2 * edge, height: y1 - y0 + 2 * edge).intersection(seen)
    }

    private func setLine(_ lw: Double) {
        cg.setLineWidth(lw)
        cg.setLineJoin(.round)
        cg.setLineCap(.round)
    }

    private func fill(_ path: PathBuilder, _ color: CGColor) {
        cg.setFillColor(color)
        SeeThrough.with(color, alpha, blend) { PathBuilder.fillPath(cg, path) }
    }

    // MARK: Shapes

    private func drawShape(_ el: WBElement, _ kind: ShapeKind, _ text: String, _ facts: ElementFacts) {
        let f = ElementFrame(el, cam)
        let lw = lineWidth(el)
        let isNote = kind == .note
        let w = Renderer.finite(el.w)
        let h = Renderer.finite(el.h)
        let m = min(w, h) * f.z
        // Note shadow: proportional to the card, capped so huge notes stay cheap.
        let blur = isNote ? min(m * 0.06, 40) : 0
        let offY = isNote ? min(m * 0.025, 16) : 0
        a.reset(PathBuilder.viewBox(vp.w, vp.h, lw * 2 + blur * 2 + offY + 8), measured: el.style.dash != .solid)
        f.shape(a, el, kind)

        if let fillColor = ink(el.style.fill) {
            // How many pixels of a large soft shadow one of the bitmap it is made in may stand for.
            let coarse = (blur * pr / 10).rounded(.down)
            if isNote && coarse >= 2 {
                // The card hides what lies under it, away from its edge and corners.
                let inset = Corners.boxCornerRadius(kind, w, h, el.style) * 0.3 + 2 / f.z
                let hides = alpha >= 1 && fillColor.alpha >= 1
                drawSoftShadow(a, f, hiddenFrom: hides ? inset : .infinity, blur, offY, coarse, Double(fillColor.alpha))
                fill(a, fillColor)
            } else if isNote && blur >= 0.5 {
                cg.saveGState()
                // Shadow parameters are not affected by the transform: base space, y up.
                let shadow = theme == .dark ? Self.darkShadow : Self.lightShadow
                cg.setShadow(offset: CGSize(width: 0, height: -offY * pr), blur: blur * pr, color: shadow)
                cg.setFillColor(fillColor)
                // Two colours that let something through, or just the shadow.
                SeeThrough.begin(alpha < 1 || fillColor.alpha < 1 ? nil : .init(shadow))
                PathBuilder.fillPath(cg, a)
                SeeThrough.end()
                cg.restoreGState()
            } else {
                fill(a, fillColor)
            }
        }
        if !isNote, lw > 0, let strokeColor = ink(el.style.stroke) {
            var line = a
            if outlined(lw) {
                line = strokeBuilder(b, lw, measured: true)
                f.shape(line, el, kind)
            }
            stroke(line, strokeColor, lw, el.style.dash)
        }

        if text.isEmpty || el.id == options.editingId { return }
        let pad = TextMetrics.labelPadding(el.style)
        // Clear of rounded corners (0 without a cornerRadius).
        let side = pad + Corners.labelInset(el)
        guard let block = facts.texts({
            [TextFacts(TextMetrics.layoutText(text, el.style, max(0, w - 2 * side), shrink: true), .family(el.style.fontFamily))]
        }).first else { return }
        drawBlock(
            f, block, fontSize: el.style.fontSize, align: isNote ? el.style.textAlign : .center, left: side, width: max(0, w - 2 * side),
            top: isNote ? pad : (h - block.height) / 2, lineHeight: block.lineHeight, Renderer.textColor(el, theme))
    }

    /// The shadow of a filled path alone, made at a fraction of the resolution: a blur this wide has nothing finer, and
    /// blurring a note as large as the view at full size takes a tenth of a second.
    /// `hiddenFrom`: how far inside its box the card itself hides the shadow.
    private func drawSoftShadow(
        _ path: PathBuilder, _ f: ElementFrame, hiddenFrom inset: Double, _ blur: Double, _ offY: Double, _ coarse: Double, _ strength: Double
    ) {
        guard path.pts.count >= 6 else { return }
        var box = Box(x0: path.pts[0], y0: path.pts[1], x1: path.pts[0], y1: path.pts[1])
        for i in stride(from: 0, to: path.pts.count - 1, by: 2) {
            box.x0 = min(box.x0, path.pts[i]); box.x1 = max(box.x1, path.pts[i])
            box.y0 = min(box.y0, path.pts[i + 1]); box.y1 = max(box.y1, path.pts[i + 1])
        }
        let reach = blur * 2 + offY
        let around = Box(
            x0: max(shown.x0, box.x0 - reach), y0: max(shown.y0, box.y0 - reach), x1: min(shown.x1, box.x1 + reach), y1: min(shown.y1, box.y1 + reach))
        guard around.x0 < around.x1, around.y0 < around.y1 else { return }

        // The columns of it (in pixels) where some of the shadow can be seen.
        func hidden(_ x: Double, _ y: Double) -> Bool {
            let (dx, dy) = ((x / pr - f.cx) / f.z, (y / pr - f.cy) / f.z)
            return abs(dx * f.cos + dy * f.sin) <= f.hw - inset && abs(dy * f.cos - dx * f.sin) <= f.hh - inset
        }
        var columns: [(from: Double, to: Double)] = []
        let step = 64.0
        let (top, bottom) = ((around.y0 * pr).rounded(.down), (around.y1 * pr).rounded(.up))
        var x = (around.x0 * pr / step).rounded(.down) * step
        while x < around.x1 * pr {
            let next = x + step
            if !(hidden(x, top) && hidden(next, top) && hidden(x, bottom) && hidden(next, bottom)) {
                if let last = columns.last, last.to == x { columns[columns.count - 1].to = next } else { columns.append((x, next)) }
            }
            x = next
        }
        if columns.isEmpty { return }

        // The bitmap's grid is the same for every band.
        let unit = pr / coarse
        let x0 = (around.x0 * unit).rounded(.down) - 1
        let y0 = (around.y0 * unit).rounded(.down) - 1
        let w = (around.x1 * unit).rounded(.up) + 1 - x0
        let h = (around.y1 * unit).rounded(.up) + 1 - y0
        guard w >= 1, h >= 1, w <= 16384, h <= 16384, let buffer = PixelBuffer(Int(w), Int(h)), let ctx = buffer.context() else { return }
        // The shape itself is drawn out of sight: only its shadow falls into the bitmap.
        let aside = ((box.x1 - box.x0 + 4 * reach) * unit + w).rounded(.up)
        let shadow = theme == .dark ? Self.darkShadow : Self.lightShadow
        ctx.setShadow(offset: CGSize(width: aside, height: -offY * unit), blur: blur * unit, color: shadow.copy(alpha: 1))
        ctx.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1))
        ctx.translateBy(x: -x0 - aside, y: h + y0)
        ctx.scaleBy(x: unit, y: -unit)
        PathBuilder.fillPath(ctx, path)
        guard let image = buffer.image else { return }
        for column in columns {
            cg.saveGState()
            cg.clip(to: CGRect(x: column.from / pr, y: top / pr, width: (column.to - column.from) / pr, height: (bottom - top) / pr))
            cg.setAlpha(alpha * strength * Double(shadow.alpha))
            cg.interpolationQuality = .low
            cg.translateBy(x: x0 / unit, y: (y0 + h) / unit)
            cg.scaleBy(x: 1, y: -1)
            cg.draw(image, in: CGRect(x: 0, y: 0, width: w / unit, height: h / unit))
            cg.restoreGState()
        }
    }

    private static let darkShadow = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.5)
    private static let lightShadow = CGColor(srgbRed: 15 / 255, green: 17 / 255, blue: 23 / 255, alpha: 0.16)

    // MARK: Text

    private func drawText(_ el: WBElement, _ text: String, _ facts: ElementFacts) {
        if el.id == options.editingId { return }
        guard let block = facts.texts({ [TextFacts(TextMetrics.layoutText(text, el.style, nil), .family(el.style.fontFamily))] }).first else { return }
        drawBlock(
            ElementFrame(el, cam), block, fontSize: el.style.fontSize, align: el.style.textAlign, left: 0,
            width: max(Renderer.finite(el.w), block.width), top: 0, lineHeight: block.lineHeight, Renderer.textColor(el, theme))
    }

    /// Lines of text. World units: the font size, element-local x of the alignment area and its width, element-local y of
    /// the first line box's top.
    private func drawBlock(
        _ f: ElementFrame, _ text: TextFacts, fontSize: Double, align: TextAlign, left: Double, width: Double, top: Double, lineHeight lh: Double,
        _ hex: Color
    ) {
        guard let color = color(hex), fontSize > 0, lh > 0, !text.lines.isEmpty else { return }
        let k = fontSize / Constants.refFontPx
        let screenPx = fontSize * f.z
        if !screenPx.isFinite { return }
        // Glyphs may overhang their line box.
        let m = min(screenPx, 1e6) * 0.3
        let view = Box(x0: shown.x0, y0: shown.y0 - m, x1: shown.x1, y1: shown.y1 + m)
        if let rows = text.rows {
            drawRows(f, text, rows, k, screenPx, align, left, width, top, lh, hex, color, view)
            return
        }
        let (first, last) = visibleLines(f, view, top, lh, text.lines.count)
        if first > last { return }
        func start(_ wl: Double) -> Double {
            switch align {
            case .center: return left + (width - wl) / 2
            case .right: return left + width - wl
            case .left: return left
            }
        }
        func visible(_ r: Box) -> Bool { Clip.boxIntersects(view, r.x0, r.y0, r.x1, r.y1) }

        if screenPx < Renderer.minTextPx {
            // Too small to read: a faint bar per line keeps the texture of the content.
            if lh * f.z * 0.4 < 0.05 { return }
            a.reset(PathBuilder.viewBox(vp.w, vp.h, 2), measured: false)
            for i in first...last {
                if text.lines[i].unicodeScalars.allSatisfy(Renderer.isSpace) { continue }
                let wl = text.line(i).width * k
                let x0 = start(wl)
                let y0 = top + Double(i) * lh + lh * 0.3
                let y1 = y0 + lh * 0.4
                if visible(f.bounds(x0, y0, x0 + wl, y1)) { f.rect(a, x0, y0, x0 + wl, y1) }
            }
            drawBars(color)
            return
        }

        let fm = TextFacts.metrics(text.face)
        // CSS centres the font's content area (ascent + descent) in the line box.
        let baseline = (lh - (fm.ascent + fm.descent) * k) / 2 + fm.ascent * k
        cg.setFillColor(color)
        plainGlyphs()
        for i in first...last where !text.lines[i].isEmpty {
            let line = text.line(i)
            let wl = line.width * k
            let x0 = start(wl)
            let y0 = top + Double(i) * lh
            if visible(f.bounds(x0, y0, x0 + wl, y0 + lh)) { draw(line, color, f, k * f.z, x0, y0 + baseline) }
        }
    }

    /// Faint rectangles in `a` where text is too small.
    private func drawBars(_ color: CGColor) {
        let before = alpha
        fade(0.3)
        fill(a, color)
        alpha = before
        cg.setAlpha(before)
    }

    /// Glyphs at their own weight, at any fraction of a pixel across, as a canvas has them.
    private func plainGlyphs() {
        cg.setShouldSmoothFonts(false)
        cg.setAllowsFontSubpixelPositioning(true)
        cg.setShouldSubpixelPositionFonts(true)
        cg.setAllowsFontSubpixelQuantization(false)
        cg.setShouldSubpixelQuantizeFonts(false)
        cg.setTextDrawingMode(.fill)
    }

    /// The transform that puts REF units (y down) at an element-local point; nil when it is not finite.
    private func anchor(_ f: ElementFrame, _ s: Double, _ lx: Double, _ ly: Double, snap: Bool) -> CGAffineTransform? {
        var p = CGPoint(x: f.x(lx, ly), y: f.y(lx, ly))
        if snap && f.sin == 0 && cg.width > 0 && base.b == 0 && base.c == 0 && base.d != 0 && Constants.refFontPx * s * pr <= 256 {
            // Upright text sits on whole rows of pixels (counted from the bottom; halves go down the picture).
            p.y = ((p.y * base.d + base.ty - 0.5).rounded(.up) - base.ty) / base.d
        }
        let m = CGAffineTransform(a: s * f.cos, b: s * f.sin, c: -s * f.sin, d: s * f.cos, tx: p.x, ty: p.y)
        return m.a.isFinite && m.b.isFinite && m.tx.isFinite && m.ty.isFinite ? m : nil
    }

    /// `color` is the context's fill colour already.
    private func draw(_ line: ShapedLine, _ color: CGColor, _ f: ElementFrame, _ s: Double, _ lx: Double, _ ly: Double) {
        guard let m = anchor(f, s, lx, ly, snap: true) else { return }
        cg.saveGState()
        // Glyphs are drawn y up.
        cg.concatenate(CGAffineTransform(a: m.a, b: m.b, c: -m.c, d: -m.d, tx: m.tx, ty: m.ty))
        cg.textMatrix = .identity
        // Where the corners of the view are along the line.
        let along = [(shown.x0, shown.y0), (shown.x1, shown.y0), (shown.x1, shown.y1), (shown.x0, shown.y1)].map { x, y in
            ((x - m.tx) * f.cos + (y - m.ty) * f.sin) / s
        }
        let from = along.min() ?? .nan, to = along.max() ?? .nan
        SeeThrough.with(color, alpha) { line.draw(cg, shown: from <= to ? from...to : nil) }
        cg.restoreGState()
    }

    /// Range of line indices whose line boxes can intersect `view`: the view's corners mapped into element-local space
    /// bound the visible local y.
    private func visibleLines(_ f: ElementFrame, _ view: Box, _ top: Double, _ lh: Double, _ n: Int) -> (Int, Int) {
        var lo = Double.infinity
        var hi = -Double.infinity
        for (px, py) in [(view.x0, view.y0), (view.x1, view.y0), (view.x1, view.y1), (view.x0, view.y1)] {
            let ly = f.hh + (-(px - f.cx) * f.sin + (py - f.cy) * f.cos) / f.z
            lo = min(lo, ly)
            hi = max(hi, ly)
        }
        let first = max(0, ((lo - top) / lh).rounded(.down) - 1)
        let last = min(Double(n - 1), ((hi - top) / lh).rounded(.down) + 1)
        if !first.isFinite || !last.isFinite { return (0, n - 1) }
        return first > last ? (1, 0) : (Int(first), Int(last))
    }

    /// Formula source that is not valid TeX, on light and on dark backgrounds.
    private static let mathError: (light: Color, dark: Color) = ("#c92a2a", "#ff8787")

    /// Text with math: runs of text are filled like plain lines, formulas as paths in the same colour. Invalid TeX shows
    /// its source in red over a dashed line. Each part starts where the parts before it end as drawn.
    private func drawRows(
        _ f: ElementFrame, _ text: TextFacts, _ rows: [MathLayout.MathRow], _ k: Double, _ screenPx: Double, _ align: TextAlign, _ left: Double,
        _ width: Double, _ top: Double, _ lh: Double, _ hex: Color, _ color: CGColor, _ view: Box
    ) {
        let s = k * f.z
        let ref = Constants.refFontPx
        let small = screenPx < Renderer.minTextPx
        let fm = TextFacts.metrics(text.face)
        // As in the plain path: where CSS puts the baseline of a normal line, in REF units.
        let textBase = (lh / k - (fm.ascent + fm.descent)) / 2 + fm.ascent
        // Dark text means a light background (and the other way round), in either theme.
        let errorColor = self.color(Renderer.lightness(hex) > 0.5 ? Self.mathError.dark : Self.mathError.light) ?? color
        a.reset(PathBuilder.viewBox(vp.w, vp.h, 2), measured: false)
        plainGlyphs()
        for (r, row) in rows.enumerated() where !row.parts.isEmpty {
            let rowTop = top + row.y * k
            let h = row.height * k
            let align = row.baseline != nil ? .center : align
            let drawn = row.parts.enumerated().map { i, part -> Double in
                if case .text(_, let w, let run, _) = part, !small {
                    let actual = text.part(r, i, run).width
                    return actual.isFinite && actual > 0 ? actual : w
                }
                return part.width
            }
            let placed = Renderer.drawnStarts(row.parts.map { ($0.x, $0.width) }, drawn)
            let w = (row.width + placed.grown) * k
            let x0 = left + (align == .center ? (width - w) / 2 : align == .right ? width - w : 0)
            // A margin for glyphs that overhang their row.
            let m = ref * k * 0.2
            let box = f.bounds(x0 - m, rowTop - m, x0 + w + m, rowTop + h + m)
            if !Clip.boxIntersects(view, box.x0, box.y0, box.x1, box.y1) { continue }
            if small {
                f.rect(a, x0, rowTop + h * 0.3, x0 + w, rowTop + h * 0.7)
                continue
            }
            let baseline = rowTop + (row.baseline ?? row.above + textBase) * k
            for (i, part) in row.parts.enumerated() {
                let lx = x0 + placed.starts[i] * k
                switch part {
                case .graphic(_, _, let graphic, let scale, _):
                    guard let m = anchor(f, s, lx, baseline, snap: false) else { continue }
                    cg.saveGState()
                    cg.concatenate(m)
                    cg.scaleBy(x: scale, y: scale)
                    if alpha < 1 { SeeThrough.begin() }
                    MathDraw.drawGraphic(cg, graphic, color)
                    if alpha < 1 { SeeThrough.end() }
                    cg.restoreGState()
                case .text(_, let partWidth, let run, let error):
                    let color = error ? errorColor : color
                    cg.setFillColor(color)
                    draw(text.part(r, i, run), color, f, s, lx, baseline)
                    guard error, let m = anchor(f, s, lx, baseline, snap: false) else { continue }
                    cg.saveGState()
                    cg.concatenate(m)
                    cg.setStrokeColor(errorColor)
                    cg.setLineWidth(ref * 0.05)
                    cg.setLineDash(phase: 0, lengths: [ref * 0.12, ref * 0.09])
                    cg.move(to: CGPoint(x: 0, y: ref * 0.2))
                    cg.addLine(to: CGPoint(x: partWidth, y: ref * 0.2))
                    SeeThrough.with(errorColor, alpha) { cg.strokePath() }
                    cg.restoreGState()
                }
            }
        }
        if small && screenPx * 0.5 >= 0.05 { drawBars(color) }
    }

    // MARK: Pen strokes

    /// A highlighter is painted twice: a blend that keeps what is under it readable, and a faint ordinary wash so it still
    /// shows where that blend does nothing (multiply over black, screen over a white PDF page).
    private static let lightPasses: [(CGBlendMode, Double)] = [(.multiply, 0.4), (.normal, 0.2)]
    private static let darkPasses: [(CGBlendMode, Double)] = [(.normal, 0.34), (.screen, 0.3)]

    private func drawPath(_ el: WBElement, _ pts: [Double], _ highlighter: Bool) {
        var lw = lineWidth(el)
        let n = pts.count / 2
        guard lw > 0, n > 0, let color = ink(el.style.stroke) else { return }
        let f = ElementFrame(el, cam)
        xs.removeAll(keepingCapacity: true)
        ys.removeAll(keepingCapacity: true)
        xs.reserveCapacity(n)
        ys.reserveCapacity(n)
        var same = true
        for i in 0..<n {
            let lx = Renderer.finite(pts[2 * i])
            let ly = Renderer.finite(pts[2 * i + 1])
            let x = f.x(lx, ly)
            let y = f.y(lx, ly)
            xs.append(x)
            ys.append(y)
            if x != xs[0] || y != ys[0] { same = false }
        }
        if let widths = StrokeWidths.drawn(el) {
            var least = Double.infinity
            var most = 0.0
            for v in widths {
                if v < least { least = v }
                if v > most { most = v }
            }
            if same {
                lw *= most
            } else if !(((most - least) * lw) / 4 > WidthOutline.widthTolerance) {
                // Too little to see (and what a board zoomed far out is full of): an even stroke of the width in between.
                lw *= (least + most) / 2
            } else {
                let view = PathBuilder.viewBox(vp.w, vp.h, 8)
                let line = WidthOutline.flattenWidths(xs, ys, widths.map { ($0 * lw) / 2 }, view)
                let ends = parts(line.half.count, view) { (line.pts[2 * $0], line.pts[2 * $0 + 1]) }
                if ends.count == 1 {
                    let outline = WidthOutline.widthsOutline(line, view)
                    if cg.width == 0 || PathBuilder.fillEffort(outline, view) <= Self.maxFillEffort {
                        cg.setFillColor(color)
                        SeeThrough.with(color, alpha) { PathBuilder.fillPolygons(cg, outline) }
                        return
                    }
                }
                SeeThrough.line(cg, color, alpha, points: nil) {
                    cg.setFillColor($0)
                    var from = 0
                    for to in ends {
                        fillInk(line, from, to, view)
                        from = to
                    }
                }
                return
            }
        }
        let paint: (() -> Void) -> Void = { [self] draw in
            if !highlighter { return draw() }
            let whole = alpha
            for (mode, share) in theme == .dark ? Self.darkPasses : Self.lightPasses {
                cg.saveGState()
                alpha = whole * share
                blend = mode
                cg.setAlpha(alpha)
                cg.setBlendMode(blend)
                draw()
                cg.restoreGState()
            }
            alpha = whole
            blend = .normal
        }
        if same {
            // Single point: a filled dot the size of the pen.
            let r = lw / 2
            a.reset(PathBuilder.viewBox(vp.w, vp.h, 8), measured: false)
            a.arc(xs[0], ys[0], r, 0, 0, r, 0, Double.pi * 2).close()
            paint { fill(a, color) }
            return
        }
        let dash = highlighter ? .solid : el.style.dash
        let dashed = dashPattern(dash, lw) != nil
        // Points closer than half a device pixel only cost time.
        let count = dashed ? n : thin(0.5 / pr)
        // Smooth quadratic curve through the segment midpoints, from the one before point `from` (or the start) to the one
        // before `to` (or the end).
        func curve(_ from: Int, _ to: Int) -> PathBuilder {
            let p = strokeBuilder(a, lw, measured: dashed)
            func middle(_ i: Int) -> (Double, Double) { ((xs[i - 1] + xs[i]) / 2, (ys[i - 1] + ys[i]) / 2) }
            let start = from == 0 ? (xs[0], ys[0]) : middle(from)
            p.moveTo(start.0, start.1)
            if from == 0, count > 2 {
                let (x, y) = middle(1)
                p.lineTo(x, y)
            }
            for i in max(1, from)..<max(1, from, min(to, count - 1)) {
                let (x, y) = middle(i + 1)
                p.quadTo(xs[i], ys[i], x, y)
            }
            if to == count { p.lineTo(xs[count - 1], ys[count - 1]) }
            return p
        }
        // Outlined ones are filled piece by piece anyhow, but the curves of all points take memory too: longer parts, as each gets
        // PathBuilder's full number of curve pieces. Not dashed ones, each part would begin with a dash.
        let long = 8 * Self.maxPartPoints
        let ends = outlined(lw) ? (dashed ? [] : Array(stride(from: long, to: count - 1, by: long))) + [count - 1]
            : parts(count, PathBuilder.viewBox(vp.w, vp.h, lw * 2 + 8)) { (xs[$0], ys[$0]) }
        if ends.count == 1 {
            let p = curve(0, count)
            paint { stroke(p, color, lw, dash) }
            return
        }
        let pattern = dashPattern(dash, lw)
        let period = pattern?.reduce(0, +) ?? 1
        paint {
            setLine(lw)
            SeeThrough.line(cg, color, alpha, blend, points: nil) {
                cg.setStrokeColor($0)
                cg.setFillColor($0)
                var from = 0
                var done = 0.0
                for end in ends {
                    let to = end == ends.last ? count : end
                    let p = curve(from, to)
                    if outlined(lw) {
                        if PathBuilder.fillStrokeOutline(cg, p, lw, nil) { break }
                    } else {
                        PathBuilder.strokePath(cg, p, dash: pattern, phase: done)
                    }
                    done = p.lens.reduce(done, +).truncatingRemainder(dividingBy: period)
                    from = to
                }
            }
        }
    }

    /// Fills the ink of points `from` to `to`, by halves if that is too much at once.
    private func fillInk(_ line: WidthOutline.WidthLine, _ from: Int, _ to: Int, _ view: Box) {
        let part = WidthOutline.WidthLine(pts: Array(line.pts[2 * from..<2 * to + 2]), half: Array(line.half[from...to]))
        let outline = WidthOutline.widthsOutline(part, view)
        if to - from < 2 || cg.width == 0 || PathBuilder.fillEffort(outline, view) <= Self.maxFillEffort / 8 {
            return PathBuilder.fillPolygons(cg, outline)
        }
        let half = (from + to) / 2
        fillInk(line, from, half, view)
        fillInk(line, half, to, view)
    }

    /// What a pressure stroke may take (PathBuilder.fillEffort) to be filled in one go, about 20 ms: more than people draw, unless
    /// it is zoomed in until its many turns lie over each other. In parts, the smaller ones are faster.
    private static let maxFillEffort = 4e6

    /// How long a line of a pen stroke may be to be painted in one go: its points, and what shows of it (some 100 times across a
    /// window). Every band that is painted keeps all its curves as points, and Core Graphics keeps every edge of what it paints
    /// for the rows it crosses: a scribble of a million points would take 14 GB.
    private static let maxPartPoints = 8192
    private static let maxPartInk = 1e5

    /// The indices of the points where the parts of a line of `n` points end; just the last one for what people draw.
    private func parts(_ n: Int, _ view: Box, _ point: (Int) -> (x: Double, y: Double)) -> [Int] {
        var ends: [Int] = []
        var ink = 0.0
        var points = 0
        var a = point(0)
        for i in 1..<max(n, 1) {
            let b = point(i)
            points += 1
            if Clip.boxIntersects(view, min(a.x, b.x), min(a.y, b.y), max(a.x, b.x), max(a.y, b.y)) {
                ink += min(Clip.length(b.x - a.x, b.y - a.y), view.x1 - view.x0 + view.y1 - view.y0)
            }
            if points >= Self.maxPartPoints || ink > Self.maxPartInk, i < n - 1 {
                ends.append(i)
                (points, ink) = (0, 0)
            }
            a = b
        }
        return ends + [n - 1]
    }

    /// Drops points of `xs`, `ys` nearer than `d` to the one kept before; the first and the last stay. Returns how many are left.
    private func thin(_ d: Double) -> Int {
        let n = xs.count
        if n < 8 { return n }
        var kept = 1
        for i in 1..<n - 1 {
            let dx = xs[i] - xs[kept - 1]
            let dy = ys[i] - ys[kept - 1]
            if dx * dx + dy * dy < d * d { continue }
            xs[kept] = xs[i]
            ys[kept] = ys[i]
            kept += 1
        }
        xs[kept] = xs[n - 1]
        ys[kept] = ys[n - 1]
        return kept + 1
    }

    // MARK: Lines and arrows

    /// Point on the quadratic s-c-e at t, and the sub-curve [t0, t1] control point (blossom).
    private func quadAt(_ s: Double, _ c: Double, _ e: Double, _ t: Double) -> Double {
        let u = 1 - t
        return u * u * s + 2 * u * t * c + t * t * e
    }
    private func quadBlossom(_ s: Double, _ c: Double, _ e: Double, _ a: Double, _ b: Double) -> Double {
        (1 - a) * (1 - b) * s + ((1 - a) * b + a * (1 - b)) * c + a * b * e
    }

    /// Unit vector from b to a, or from f to a when those are the same point.
    private func direction(_ ax: Double, _ ay: Double, _ bx: Double, _ by: Double, _ fx: Double, _ fy: Double) -> (Double, Double)? {
        var dx = ax - bx
        var dy = ay - by
        var len = hypot(dx, dy)
        if !(len > 0) {
            dx = ax - fx
            dy = ay - fy
            len = hypot(dx, dy)
        }
        return len > 0 && len.isFinite ? (dx / len, dy / len) : nil
    }

    private func drawLine(_ el: WBElement) {
        let z = cam.z
        let lw = lineWidth(el)
        guard lw > 0, let color = ink(el.style.stroke) else { return }
        let (start, end, mid) = Elements.lineEnds(el)
        let Sx = (start.x - cam.x) * z
        let Sy = (start.y - cam.y) * z
        let Ex = (end.x - cam.x) * z
        let Ey = (end.y - cam.y) * z
        // Straight lines are treated as a quadratic with the control at the midpoint.
        var Cx = (Sx + Ex) / 2
        var Cy = (Sy + Ey) / 2
        if let mid {
            Cx = 2 * (mid.x - cam.x) * z - Cx
            Cy = 2 * (mid.y - cam.y) * z - Cy
        }
        let chord = hypot(Ex - Sx, Ey - Sy)
        let swz = Renderer.finite(el.style.strokeWidth) * z
        // Wings reach at most ~0.48 * headLen + lw / 2 sideways: stays inside renderBounds (5 * strokeWidth).
        let headLen = min(5.5 * swz, max(0.5 * chord, 2 * swz))

        // Tangent directions at the ends (pointing outwards).
        let endDir = direction(Ex, Ey, Cx, Cy, Sx, Sy)
        let startDir = direction(Sx, Sy, Cx, Cy, Ex, Ey)
        let headStart = startDir != nil ? el.style.arrowStart : .none
        let headEnd = endDir != nil ? el.style.arrowEnd : .none

        // Trim the shaft under filled heads (triangle / dot) so it does not poke out.
        func trim(_ head: ArrowHead) -> Double { head == .triangle ? headLen * 0.75 : head == .dot ? headLen * 0.2 : 0 }
        func speed(_ d: Double) -> Double { d.isNaN || d == 0 ? chord : d }
        let speedStart = speed(2 * hypot(Cx - Sx, Cy - Sy))
        let speedEnd = speed(2 * hypot(Ex - Cx, Ey - Cy))
        let t0 = speedStart > 0 ? min(0.45, trim(headStart) / speedStart) : 0
        let t1 = speedEnd > 0 ? 1 - min(0.45, trim(headEnd) / speedEnd) : 1

        let dashed = dashPattern(el.style.dash, lw) != nil
        let shaft = strokeBuilder(a, lw, headLen, measured: dashed)
        let toX = t1 == 1 ? Ex : quadAt(Sx, Cx, Ex, t1)
        let toY = t1 == 1 ? Ey : quadAt(Sy, Cy, Ey, t1)
        shaft.moveTo(t0 == 0 ? Sx : quadAt(Sx, Cx, Ex, t0), t0 == 0 ? Sy : quadAt(Sy, Cy, Ey, t0))
        if mid != nil {
            shaft.quadTo(quadBlossom(Sx, Cx, Ex, t0, t1), quadBlossom(Sy, Cy, Ey, t0, t1), toX, toY)
        } else {
            shaft.lineTo(toX, toY)
        }

        // Heads: open V arrows share the shaft's stroke (one stroke = no alpha overlap).
        let heads = strokeBuilder(b, lw, headLen, measured: false)
        let filled = strokeBuilder(c, lw, headLen, measured: false)
        func addHead(_ head: ArrowHead, _ tx: Double, _ ty: Double, _ d: (Double, Double)?) {
            guard head != .none, let (dx, dy) = d else { return }
            if head == .dot {
                let r = max(headLen * 0.38, lw * 0.9)
                filled.arc(tx, ty, r, 0, 0, r, 0, Double.pi * 2).close()
                return
            }
            let angle = head == .triangle ? 0.42 : 0.5
            let ca = cos(angle)
            let sa = sin(angle)
            let w1x = tx - headLen * (dx * ca - dy * sa)
            let w1y = ty - headLen * (dy * ca + dx * sa)
            let w2x = tx - headLen * (dx * ca + dy * sa)
            let w2y = ty - headLen * (dy * ca - dx * sa)
            if head == .triangle {
                filled.polygon([tx, ty, w1x, w1y, w2x, w2y])
            } else {
                heads.moveTo(w1x, w1y).lineTo(tx, ty).lineTo(w2x, w2y)
            }
        }
        addHead(headStart, Sx, Sy, startDir)
        addHead(headEnd, Ex, Ey, endDir)

        if !dashed { shaft.append(heads) }
        stroke(shaft, color, lw, el.style.dash)
        if dashed && !heads.isEmpty { stroke(heads, color, lw, .solid) }
        if !filled.isEmpty {
            fill(filled, color)
            // Same-width round stroke gives the triangle the soft corners of the rest of the drawing.
            stroke(filled, color, lw, .solid)
        }
    }

    // MARK: Pictures

    /// Theme tokens for chrome-like board content (file cards, placeholders).
    private struct Card {
        let surface: Color
        let border: Color
        let ink2: Color
        let tint: Color
        let placeholder: Color
        let icon: Color
        static let light = Card(surface: "#ffffff", border: "#e3e4e8", ink2: "#5c5f66", tint: "#f3f4f6", placeholder: "#f1f2f4", icon: "#a3a6af")
        static let dark = Card(surface: "#232328", border: "#36363d", ink2: "#a3a6af", tint: "#2e2e35", placeholder: "#26262b", icon: "#6b6e77")
    }
    private var card: Card { theme == .dark ? .dark : .light }

    private func fill(_ path: PathBuilder, _ hex: Color) { if let color = color(hex) { fill(path, color) } }
    private func stroke(_ path: PathBuilder, _ hex: Color, _ lw: Double) { if let color = color(hex) { stroke(path, color, lw, .solid) } }

    /// Small picture glyph (frame, mountain, sun) centred on the element; slashed when the image is unavailable.
    private func drawGlyph(_ f: ElementFrame, _ size: Double, _ hex: Color, broken: Bool) {
        // Unit vectors of the element axes (frame vectors carry the zoom).
        let k = size / 2
        func px(_ x: Double, _ y: Double) -> Double { f.cx + (f.cos * x - f.sin * y) * k }
        func py(_ x: Double, _ y: Double) -> Double { f.cy + (f.sin * x + f.cos * y) * k }
        let p = a
        p.reset(PathBuilder.viewBox(vp.w, vp.h, 8), measured: false)
        p.polygon([px(-1, -0.8), py(-1, -0.8), px(1, -0.8), py(1, -0.8), px(1, 0.8), py(1, 0.8), px(-1, 0.8), py(-1, 0.8)])
        p.moveTo(px(-0.75, 0.55), py(-0.75, 0.55)).lineTo(px(-0.2, -0.1), py(-0.2, -0.1)).lineTo(px(0.15, 0.25), py(0.15, 0.25))
        p.lineTo(px(0.4, 0.05), py(0.4, 0.05)).lineTo(px(0.75, 0.55), py(0.75, 0.55))
        let r = 0.16 * k
        // A canvas arc goes on from the current point, a line there included.
        p.arc(px(0.4, -0.38), py(0.4, -0.38), f.cos * r, f.sin * r, -f.sin * r, f.cos * r, 0, Double.pi * 2).close()
        if broken { p.moveTo(px(-1.1, 1), py(-1.1, 1)).lineTo(px(1.1, -1), py(1.1, -1)) }
        stroke(p, hex, max(1, size / 18))
    }

    private func drawImage(_ el: WBElement, _ assetId: String, _ page: Int?) {
        let f = ElementFrame(el, cam)
        let w = Renderer.finite(el.w)
        let h = Renderer.finite(el.h)
        if !(w > 0) || !(h > 0) { return }
        if page != nil { return drawPages(el, f, w, h, paper: true) }
        let wanted = WantedSize(width: w * f.z * pr, height: h * f.z * pr)
        switch options.images?.picture(assetId, wanted.width.isFinite && wanted.height.isFinite ? wanted : nil) {
        case .raster(let image)?: drawRaster(image, f, w, h)
        case .vector?: drawPages(el, f, w, h, paper: false)
        case nil: drawPlaceholder(f, w, h, options.images?.status(assetId) ?? .missing)
        }
    }

    private func drawPlaceholder(_ f: ElementFrame, _ w: Double, _ h: Double, _ status: ImageStatus, paper: Bool = false) {
        a.reset(PathBuilder.viewBox(vp.w, vp.h, 8), measured: false)
        f.roundRect(a, 0, 0, w, h, paper ? 0 : min(w, h) * 0.03)
        fill(a, paper ? "#ffffff" : card.placeholder)
        let size = min(36, min(w, h) * f.z * 0.35)
        if size >= 6 { drawGlyph(f, size, paper ? Card.light.icon : card.icon, broken: status == .error || status == .missing) }
    }

    /// A page of a PDF: white paper until its first bitmap arrives, then the whole-page bitmap and, when magnified beyond
    /// that, a sharp bitmap of the visible region over it (see PdfPageCache). An SVG is drawn the same way.
    private func drawPages(_ el: WBElement, _ f: ElementFrame, _ w: Double, _ h: Double, paper: Bool) {
        let visible = PdfGeometry.visibleUnitRect(cx: f.cx, cy: f.cy, cos: f.cos, sin: f.sin, w: w * f.z, h: h * f.z, vp)
        guard let visible else { return }
        let wantW = w * f.z * pr
        let wantH = h * f.z * pr
        let images = options.images
        guard let page = paper ? images?.getPage(el, wantW, wantH, visible) : images?.getVector(el, wantW, wantH, visible) else {
            let status = paper ? images?.pageStatus(el) : el.assetId.flatMap { images?.status($0) }
            return drawPlaceholder(f, w, h, status ?? .missing, paper: paper)
        }
        // Translucent pages must not be painted twice where the region covers everything in view. (A transparent picture
        // never is, wherever its region reaches.)
        let sharp = page.detail.map { PdfGeometry.covers($0.part, visible) } ?? false
        if let layer = page.base, !(sharp && (alpha < 1 || !paper)) { drawLayer(layer, f, w, h, visible) }
        if let layer = page.detail, sharp || paper || page.base == nil { drawLayer(layer, f, w, h, visible) }
    }

    /// The visible part of one page bitmap, in its place on the element.
    private func drawLayer(_ layer: PdfLayer, _ f: ElementFrame, _ w: Double, _ h: Double, _ visible: UnitRect) {
        let part = layer.part
        let du = part.u1 - part.u0
        let dv = part.v1 - part.v0
        guard du > 0, dv > 0, layer.width > 0, layer.height > 0 else { return }
        // Visible part in bitmap px.
        let i0 = max(0, (((visible.u0 - part.u0) / du) * layer.width).rounded(.down))
        let j0 = max(0, (((visible.v0 - part.v0) / dv) * layer.height).rounded(.down))
        let i1 = min(layer.width, (((visible.u1 - part.u0) / du) * layer.width).rounded(.up))
        let j1 = min(layer.height, (((visible.v1 - part.v0) / dv) * layer.height).rounded(.up))
        guard i1 > i0, j1 > j0 else { return }
        // Element-local world coordinates of its corners.
        let lx0 = (part.u0 + (du * i0) / layer.width) * w
        let ly0 = (part.v0 + (dv * j0) / layer.height) * h
        let lx1 = (part.u0 + (du * i1) / layer.width) * w
        let ly1 = (part.v0 + (dv * j1) / layer.height) * h
        guard let image = cut(layer.source, i0, j0, i1, j1) else { return }
        // The same page may be shown at two sizes, both from the larger bitmap: small text needs the better filter.
        let plain = layer.width * layer.height <= 2e6 ? 0.75 : 0.49
        if f.upright {
            // Whole device pixels: text rendered at this very size stays crisp.
            let left = Geometry.jsRound(f.x(lx0, ly0) * pr)
            let top = Geometry.jsRound(f.y(lx0, ly0) * pr)
            let right = Geometry.jsRound(f.x(lx1, ly1) * pr)
            let bottom = Geometry.jsRound(f.y(lx1, ly1) * pr)
            place(image, CGAffineTransform(scaleX: 1 / pr, y: 1 / pr), left, top, right - left, bottom - top, plain: plain)
            return
        }
        let x = f.x(lx0, ly0)
        let y = f.y(lx0, ly0)
        place(image, CGAffineTransform(a: f.cos, b: f.sin, c: -f.sin, d: f.cos, tx: x, ty: y), 0, 0, (lx1 - lx0) * f.z, (ly1 - ly0) * f.z, plain: plain)
    }

    private func cut(_ image: CGImage, _ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) -> CGImage? {
        if x0 <= 0 && y0 <= 0 && x1 >= Double(image.width) && y1 >= Double(image.height) { return image }
        return image.cropping(to: CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0))
    }

    /// Draws `image` upright in a rect of the space `m` maps to the screen. `plain`: how many device pixels per bitmap pixel
    /// there must be for plain interpolation to do.
    private func place(_ image: CGImage, _ m: CGAffineTransform, _ x: Double, _ y: Double, _ w: Double, _ h: Double, smooth: Bool = true, plain: Double = 0.49) {
        guard m.a.isFinite, m.b.isFinite, m.tx.isFinite, m.ty.isFinite, x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0 else { return }
        cg.saveGState()
        cg.concatenate(m)
        // Between one and two bitmap pixels per device pixel, as levels are picked, plain interpolation is as smooth; anything
        // better makes CoreGraphics resample the whole image first, for every band.
        if smooth {
            let shrink = min(w * hypot(m.a, m.b) / Double(image.width), h * hypot(m.c, m.d) / Double(image.height)) * pr
            cg.interpolationQuality = shrink >= plain ? .low : .high
        } else {
            cg.interpolationQuality = .none
        }
        cg.translateBy(x: x, y: y + h)
        cg.scaleBy(x: 1, y: -1)
        cg.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        cg.restoreGState()
    }

    /// A raster image, from the cache's level of detail for the on-screen size. Source-rect math is in NATURAL px and
    /// scaled to that level.
    ///
    /// Far zoomed-in rasters (few visible source pixels, no smoothing) draw each visible source pixel as a flat rectangle
    /// whose edges are computed in float64, so they stay exact at any zoom and rotation.
    private func drawRaster(_ img: DecodedImage, _ f: ElementFrame, _ w: Double, _ h: Double) {
        let iw = img.width
        let ih = img.height
        // Source px of the bitmap per natural px.
        let kx = img.sourceWidth / iw
        let ky = img.sourceHeight / ih
        // Matrix image px -> screen: x' = a*ix + c*iy + e, y' = b*ix + d*iy + f.
        let a = (f.ux * w) / iw
        let b = (f.uy * w) / iw
        let c = (f.vx * h) / ih
        let d = (f.vy * h) / ih
        let e0 = f.x(0, 0)
        let f0 = f.y(0, 0)
        let det = a * d - b * c
        guard det.isFinite, det != 0, e0.isFinite, f0.isFinite, kx.isFinite, ky.isFinite else { return }
        // Visible part of the image in source pixel space.
        var minX = Double.infinity
        var minY = Double.infinity
        var maxX = -Double.infinity
        var maxY = -Double.infinity
        for (qx, qy) in [(-2, -2), (vp.w + 2, -2), (vp.w + 2, vp.h + 2), (-2, vp.h + 2)] {
            let dx = qx - e0
            let dy = qy - f0
            let ix = (d * dx - c * dy) / det
            let iy = (-b * dx + a * dy) / det
            minX = min(minX, ix)
            maxX = max(maxX, ix)
            minY = min(minY, iy)
            maxY = max(maxY, iy)
        }
        let i0 = max(0, minX.rounded(.down))
        let j0 = max(0, minY.rounded(.down))
        let i1 = min(iw, maxX.rounded(.up))
        let j1 = min(ih, maxY.rounded(.up))
        guard i1 > i0, j1 > j0 else { return }

        let smooth = max(hypot(a, b), hypot(c, d)) < 6
        if !smooth && kx == 1 && ky == 1 && (i1 - i0) * (j1 - j0) <= 4096 {
            drawSourcePixels(img.pixels, f, e0, f0, (f.z * w) / iw, (f.z * h) / ih)
            return
        }
        // Whole pixels of the level, so that the cut is exact.
        let x0 = (i0 * kx).rounded(.down)
        let y0 = (j0 * ky).rounded(.down)
        let x1 = min(img.sourceWidth, (i1 * kx).rounded(.up))
        let y1 = min(img.sourceHeight, (j1 * ky).rounded(.up))
        guard let image = cut(img.source, x0, y0, x1, y1) else { return }
        // Anchored at the corner of the visible part so that the translation stays small.
        let px = x0 / kx
        let py = y0 / ky
        let m = CGAffineTransform(a: f.cos, b: f.sin, c: -f.sin, d: f.cos, tx: e0 + a * px + c * py, ty: f0 + b * px + d * py)
        place(image, m, 0, 0, ((x1 / kx - px) * f.z * w) / iw, ((y1 / ky - py) * f.z * h) / ih, smooth: smooth)
    }

    /// Largest scratch layer (in px) for rotated per-pixel drawing; bigger layers drop resolution.
    private static let maxPixelLayer = 16e6

    /// Few visible source pixels, no smoothing: each is one flat colour, drawn as a rectangle in the element's (rotated)
    /// frame anchored at the viewport centre. Its edges are computed in float64 and clamped to the viewport's extent in
    /// that frame, so every number handed to the context is small. `pa` / `pb` = screen points per source px along the
    /// element's x / y axes.
    ///
    /// Neighbouring rectangles share exactly the same whole device-pixel edge (pixelEdges), so nothing is anti-aliased,
    /// nothing overlaps and every device pixel is painted once. Unrotated, the rectangles go straight to the context;
    /// rotated, they are drawn axis-aligned into a scratch layer in the element's frame, which is then drawn rotated (and
    /// smoothed) at the element's opacity.
    private func drawSourcePixels(_ source: PixelBuffer, _ f: ElementFrame, _ e0: Double, _ f0: Double, _ pa: Double, _ pb: Double) {
        let ox = vp.w / 2
        let oy = vp.h / 2
        // Image top-left in the frame (axes: element x / y, origin: viewport centre).
        let X0 = (e0 - ox) * f.cos + (f0 - oy) * f.sin
        let Y0 = -(e0 - ox) * f.sin + (f0 - oy) * f.cos
        let R = hypot(vp.w, vp.h) / 2 + 2
        guard X0.isFinite, Y0.isFinite, pa.isFinite, pb.isFinite, pa > 0, pb > 0 else { return }
        func range(_ start: Double, _ step: Double, _ n: Int) -> (Int, Int) {
            (Int(min(Double(n), max(0, ((-R - start) / step).rounded(.down)))), Int(max(0, min(Double(n), ((R - start) / step).rounded(.up)))))
        }
        let (i0, i1) = range(X0, pa, source.width)
        let (j0, j1) = range(Y0, pb, source.height)
        guard i1 > i0, j1 > j0 else { return }
        if f.upright {
            // Frame axes = screen axes: device x = pr * (frame x + ox).
            let xs = Renderer.pixelEdges(X0, pa, i0, i1, -R, R, pr, ox)
            let ys = Renderer.pixelEdges(Y0, pb, j0, j1, -R, R, pr, oy)
            cg.saveGState()
            cg.scaleBy(x: 1 / pr, y: 1 / pr)
            cg.setShouldAntialias(false)
            fillSourcePixels(cg, source, xs, ys, i0, j0)
            cg.restoreGState()
            return
        }
        // Rotated: an axis-aligned layer over the visible rectangles, in layer px.
        func clamp(_ v: Double) -> Double { min(R, max(-R, v)) }
        let xa = clamp(X0 + pa * Double(i0))
        let ya = clamp(Y0 + pb * Double(j0))
        let spanX = clamp(X0 + pa * Double(i1)) - xa
        let spanY = clamp(Y0 + pb * Double(j1)) - ya
        guard spanX > 0, spanY > 0 else { return }
        // Layer px per screen point: the device ratio, lowered for a huge layer.
        let k = min(pr, (Self.maxPixelLayer / (spanX * spanY)).squareRoot())
        let xs = Renderer.pixelEdges(X0, pa, i0, i1, -R, R, k, -xa)
        let ys = Renderer.pixelEdges(Y0, pb, j0, j1, -R, R, k, -ya)
        let lw = max(1, xs.last ?? 1)
        let lh = max(1, ys.last ?? 1)
        guard let layer = PixelBuffer(Int(lw), Int(lh)), let ctx = layer.context() else { return }
        ctx.translateBy(x: 0, y: lh)
        ctx.scaleBy(x: 1, y: -1)
        ctx.setShouldAntialias(false)
        fillSourcePixels(ctx, source, xs, ys, i0, j0)
        guard let image = layer.image else { return }
        place(image, CGAffineTransform(a: f.cos, b: f.sin, c: -f.sin, d: f.cos, tx: ox, ty: oy), xa, ya, lw / k, lh / k)
    }

    /// One rect per source pixel between the given whole-pixel edges.
    private func fillSourcePixels(_ ctx: CGContext, _ source: PixelBuffer, _ xs: [Double], _ ys: [Double], _ i0: Int, _ j0: Int) {
        for r in 0..<max(0, ys.count - 1) where ys[r + 1] > ys[r] {
            for q in 0..<max(0, xs.count - 1) where xs[q + 1] > xs[q] {
                ctx.setFillColor(source.color(i0 + q, j0 + r))
                ctx.fill(CGRect(x: xs[q], y: ys[r], width: xs[q + 1] - xs[q], height: ys[r + 1] - ys[r]))
            }
        }
    }

    // MARK: Files and graphs

    private func drawFile(_ el: WBElement, _ name: String, _ size: Double, _ facts: ElementFacts) {
        let f = ElementFrame(el, cam)
        let w = Renderer.finite(el.w)
        let h = Renderer.finite(el.h)
        if !(w > 0) || !(h > 0) { return }
        // Card layout in "creation px": the card is 240 x 64 at creation zoom.
        let u = h / 64
        let hair = u * f.z
        let view = PathBuilder.viewBox(vp.w, vp.h, hair * 2 + 8)

        a.reset(view, measured: false)
        f.roundRect(a, 0, 0, w, h, 10 * u)
        fill(a, card.surface)
        if outlined(hair) { f.roundRect(strokeBuilder(a, hair, measured: false), 0, 0, w, h, 10 * u) }
        stroke(a, card.border, hair)

        // Document glyph: page with a folded corner.
        let gx = 16 * u
        let gy = 13 * u
        let gw = 28 * u
        let gh = 38 * u
        let fold = 9 * u
        func page(_ p: PathBuilder) {
            p.moveTo(f.x(gx, gy), f.y(gx, gy)).lineTo(f.x(gx + gw - fold, gy), f.y(gx + gw - fold, gy))
            p.lineTo(f.x(gx + gw, gy + fold), f.y(gx + gw, gy + fold)).lineTo(f.x(gx + gw, gy + gh), f.y(gx + gw, gy + gh))
            p.lineTo(f.x(gx, gy + gh), f.y(gx, gy + gh)).close()
        }
        a.reset(view, measured: false)
        page(a)
        fill(a, card.tint)
        let pageLw = 1.5 * u * f.z
        let line = strokeBuilder(a, pageLw, measured: false)
        page(line)
        line.moveTo(f.x(gx + gw - fold, gy), f.y(gx + gw - fold, gy)).lineTo(f.x(gx + gw - fold, gy + fold), f.y(gx + gw - fold, gy + fold))
        line.lineTo(f.x(gx + gw, gy + fold), f.y(gx + gw, gy + fold))
        stroke(line, card.ink2, pageLw)

        let ext = Renderer.fileExtension(name)
        let textLeft = 56 * u
        let avail = max(0, w - textLeft - 14 * u)
        let nameSize = 14 * u
        let texts = facts.texts {
            func one(_ line: String, _ face: TextFacts.Face = .family(.sans)) -> TextFacts {
                TextFacts(TextLayout(lines: [line], width: 0, height: 0, lineHeight: 0), face)
            }
            let shown = Renderer.ellipsize(name.isEmpty ? "Untitled" : name, avail / (nameSize / Constants.refFontPx)) { TextMetrics.measureLine($0, .sans) }
            return [one(shown), one(Renderer.formatBytes(size)), one(ext, .semibold)]
        }
        guard texts.count == 3 else { return }
        if !ext.isEmpty {
            let fs = (ext.utf8.count > 3 ? 6.5 : 7.5) * u
            drawBlock(f, texts[2], fontSize: fs, align: .center, left: gx, width: gw, top: gy + gh - 15 * u, lineHeight: fs * 1.3, card.ink2)
        }
        drawBlock(
            f, texts[0], fontSize: nameSize, align: .left, left: textLeft, width: avail, top: 13 * u, lineHeight: 20 * u, ThemeColors.of(theme).ink)
        drawBlock(f, texts[1], fontSize: 12 * u, align: .left, left: textLeft, width: avail, top: 33 * u, lineHeight: 18 * u, card.ink2)
    }

    /// Hands GraphRender a context whose origin is the element's top-left, in points.
    private func drawGraph(_ el: WBElement) {
        let f = ElementFrame(el, cam)
        let w = Renderer.finite(el.w) * f.z
        let h = Renderer.finite(el.h) * f.z
        let x = f.x(0, 0)
        let y = f.y(0, 0)
        guard w > 0, h > 0, w.isFinite, h.isFinite, x.isFinite, y.isFinite else { return }
        cg.concatenate(CGAffineTransform(a: f.cos, b: f.sin, c: -f.sin, d: f.cos, tx: x, ty: y))
        if alpha < 1 { SeeThrough.begin() }
        GraphRender.drawGraph(cg, el, w, h, theme, alpha: alpha)
        if alpha < 1 { SeeThrough.end() }
    }
}
