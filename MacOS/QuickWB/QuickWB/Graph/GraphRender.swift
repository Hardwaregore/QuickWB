import AppKit
import CoreGraphics
import CoreText
import Foundation

/// src/graph/render.ts: paints graph elements (the board and export use the same path). Everything is drawn in design
/// units (GraphView) on a card in the theme's colours. May be called from any thread.
enum GraphRender {
    /// Past this many points per design unit only the card is painted.
    private static let maxScale = 400.0
    /// Text smaller than this many points on screen is left out.
    private static let minTextPx = 3.0

    /// Paint a graph element. The context's origin is the element's top-left, y grows down and one unit is one screen
    /// point; (width, height) is the element's size on screen. `alpha` is the global alpha the context already has
    /// (CoreGraphics cannot tell). The context state is left as found.
    static func drawGraph(_ ctx: CGContext, _ el: WBElement, _ width: Double, _ height: Double, _ theme: ThemeName, alpha: Double = 1) {
        guard width > 0, height > 0, width.isFinite, height.isFinite else { return }
        let palette = theme == .dark ? Palette.dark : Palette.light
        let size = GraphView.designSize(el)
        let scale = width / size.w
        ctx.saveGState()
        defer { ctx.restoreGState() }
        if !(scale <= maxScale) {
            // At extreme zoom: a flat card over the part of the box that can be seen.
            let seen = CGRect(x: 0, y: 0, width: width, height: height).intersection(ctx.boundingBoxOfClipPath)
            guard !seen.isEmpty else { return }
            ctx.setFillColor(palette.surface)
            ctx.fill(seen)
            return
        }
        if width < 8 || height < 8 {
            ctx.setFillColor(palette.border)
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            return
        }
        ctx.scaleBy(x: scale, y: scale)
        ctx.setLineCap(.butt)
        ctx.setLineJoin(.miter)
        ctx.setMiterLimit(10)
        // A canvas draws glyphs at their own weight, at any fraction of a pixel across.
        ctx.setShouldSmoothFonts(false)
        ctx.setAllowsFontSubpixelPositioning(true)
        ctx.setShouldSubpixelPositionFonts(true)
        ctx.setAllowsFontSubpixelQuantization(false)
        ctx.setShouldSubpixelQuantizeFonts(false)
        ctx.setLineDash(phase: 0, lengths: [])
        let card = cardPath(size.w, height / scale, 10)
        ctx.setFillColor(palette.surface)
        ctx.addPath(card)
        ctx.fillPath()
        ctx.setStrokeColor(palette.border)
        ctx.setLineWidth(1)
        ctx.addPath(card)
        ctx.strokePath()
        ctx.addPath(card)
        ctx.clip()

        let graph = el.graph ?? Elements.defaultGraphContent()
        let text = 11 * scale >= minTextPx
        let painter = Painter(ctx: ctx, graph: graph, scene: GraphScene.graphScene(graph), size: size, palette: palette, alpha: alpha, text: text)
        if let solid = painter.scene.solid { painter.draw3D(solid) } else { painter.draw2D() }

        if text && !graph.title.isEmpty {
            ctx.setFillColor(palette.ink)
            Face.title.draw(ctx, Face.title.fit(graph.title, size.w - 24), size.w / 2, 16, .center, .middle)
        }
    }

    fileprivate static func cardPath(_ w: Double, _ h: Double, _ r: Double) -> CGPath {
        let k = max(0, min(r, w / 2, h / 2))
        let path = CGMutablePath()
        path.move(to: CGPoint(x: k, y: 0))
        path.addArc(tangent1End: CGPoint(x: w, y: 0), tangent2End: CGPoint(x: w, y: h), radius: k)
        path.addArc(tangent1End: CGPoint(x: w, y: h), tangent2End: CGPoint(x: 0, y: h), radius: k)
        path.addArc(tangent1End: CGPoint(x: 0, y: h), tangent2End: CGPoint(x: 0, y: 0), radius: k)
        path.addArc(tangent1End: CGPoint(x: 0, y: 0), tangent2End: CGPoint(x: w, y: 0), radius: k)
        path.closeSubpath()
        return path
    }
}

// MARK: - Colours

private struct Palette: Sendable {
    let surface: CGColor
    let border: CGColor
    let ink: CGColor
    let ink2: CGColor
    let grid: CGColor
    let axis: CGColor

    private init(_ surface: Color, _ border: Color, _ ink: Color, _ ink2: Color, _ grid: Color, _ axis: Color) {
        self.surface = hexColor(surface) ?? .black
        self.border = hexColor(border) ?? .black
        self.ink = hexColor(ink) ?? .black
        self.ink2 = hexColor(ink2) ?? .black
        self.grid = hexColor(grid) ?? .black
        self.axis = hexColor(axis) ?? .black
    }

    static let light = Palette("#ffffff", "#d9dbe0", ThemeColors.light.ink, "#5c5f66", "#e9ebef", "#7d8089")
    static let dark = Palette("#1f1f24", "#3d3d45", ThemeColors.dark.ink, "#a3a6af", "#313139", "#8b8e97")

    /// A colour of the board: '#…' or the ink.
    func css(_ color: Color) -> CGColor { hexColor(color) ?? ink }
}

/// '#rgb', '#rgba', '#rrggbb' or '#rrggbbaa'; nil for anything else.
private func hexColor(_ color: Color) -> CGColor? { color.utf8.first == UInt8(ascii: "#") ? MathDraw.cssColor(color) : nil }

/// Red, green, blue in 0...255 (or a vector).
private typealias Rgb = SIMD3<Double>

private func mix(_ a: Rgb, _ b: Rgb, _ t: Double) -> Rgb { a + (b - a) * t }

// MARK: - Text

private enum Align { case left, center, right }
private enum Baseline { case top, middle, bottom }

/// One size and weight of the system font, placed as a canvas places it.
private struct Face: @unchecked Sendable {
    private let font: CTFont
    private let attributes: CFDictionary
    private let size: Double
    /// Top of the em box above the alphabetic baseline.
    private let ascent: Double

    static let label = Face(11, nil)
    static let axis = Face(12, 600)
    static let title = Face(14, 600)

    private init(_ size: Double, _ weight: Double?) {
        var font = NSFont.systemFont(ofSize: size, weight: weight == nil ? .regular : .semibold) as CTFont
        if let weight {
            // "Semibold" is 590 on the font's own scale; a browser asks for the number.
            let wght = NSNumber(value: 0x7767_6874)
            let exact = CTFontDescriptorCreateWithAttributes([kCTFontVariationAttribute: [wght: weight]] as CFDictionary)
            font = CTFontCreateCopyWithAttributes(font, size, nil, exact)
        }
        self.font = font
        self.size = size
        let up = CTFontGetAscent(font)
        ascent = ((up / (up + CTFontGetDescent(font))) * size * 64).rounded() / 64
        var direction = CTWritingDirection.leftToRight
        let paragraph = withUnsafePointer(to: &direction) { p in
            var setting = CTParagraphStyleSetting(spec: .baseWritingDirection, valueSize: MemoryLayout<CTWritingDirection>.size, value: p)
            return CTParagraphStyleCreate(&setting, 1)
        }
        attributes = [
            kCTFontAttributeName: font, kCTForegroundColorFromContextAttributeName: true, kCTParagraphStyleAttributeName: paragraph,
            kCTLanguageAttributeName: "en",
        ] as CFDictionary
    }

    private func line(_ text: String) -> CTLine {
        // A canvas draws line breaks and tabs as spaces.
        let isBreak = { (b: UInt32) in b >= 0x09 && b <= 0x0D && b != 0x0B }
        let shown = text.utf8.contains { isBreak(UInt32($0)) }
            ? String(String.UnicodeScalarView(text.unicodeScalars.map { isBreak($0.value) ? " " : $0 })) : text
        return CTLineCreateWithAttributedString(
            CFAttributedStringCreate(nil, TextMetrics.plain(shown), attributes) ?? CFAttributedStringCreateMutable(nil, 0))
    }

    func width(_ text: String) -> Double { CTLineGetTypographicBounds(line(text), nil, nil, nil) }

    /// `text` cut to `max` design units with an ellipsis.
    func fit(_ text: String, _ max: Double) -> String {
        if width(text) <= max { return text }
        let units = Array(text.utf16)
        func cut(_ n: Int) -> String { String(decoding: units[..<n], as: UTF16.self) + "…" }
        var lo = 0
        var hi = units.count
        while lo < hi {
            let mid = (lo + hi + 1) >> 1
            if width(cut(mid)) <= max { lo = mid } else { hi = mid - 1 }
        }
        return cut(lo)
    }

    /// A canvas puts upright text on whole rows of pixels. Not on a page (only a bitmap has a width).
    private static func snapped(_ ctx: CGContext, _ y: Double) -> Double {
        let m = ctx.ctm
        guard m.b == 0, m.c == 0, m.d != 0, ctx.width > 0 else { return y }
        // Device rows are counted from the bottom; halves go down the picture.
        return ((y * m.d + m.ty - 0.5).rounded(.up) - m.ty) / m.d
    }

    /// In the context's fill colour.
    func draw(_ ctx: CGContext, _ text: String, _ x: Double, _ y: Double, _ align: Align, _ baseline: Baseline) {
        let line = line(text)
        let width = align == .left ? 0 : CTLineGetTypographicBounds(line, nil, nil, nil)
        let left = align == .left ? x : align == .center ? x - width / 2 : x - width
        let drop = baseline == .top ? ascent : baseline == .middle ? ascent - size / 2 : ascent - size
        let before = ctx.textMatrix
        ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        ctx.textPosition = CGPoint(x: left, y: Self.snapped(ctx, y + drop))
        CTLineDraw(line, ctx)
        ctx.textMatrix = before
    }
}

// MARK: - Drawing

/// The lines of a curve in paths for the context to stroke one after the other. It does one long line in parts by itself, but a
/// path of many lines (or dashes) in one go, in a time that grows with the square of their number: seconds for tan(100x). Paths,
/// as adding thousands of lines to the context one by one is slow.
private func paths(_ lines: [[CGPoint]]) -> [CGPath] {
    let most = lines.reduce(0) { $0 + $1.count } <= Painter.onePath ? Painter.onePath : 256
    var paths: [CGMutablePath] = []
    var points = most
    for line in lines where !line.isEmpty {
        if points + line.count > most {
            paths.append(CGMutablePath())
            points = 0
        }
        points += line.count
        paths[paths.count - 1].addLines(between: line)
    }
    return paths
}

/// The dashes of a curve's line that touch `seen`: 7 long, 5 apart. (Core Graphics would make all of them, for every band: a
/// curve that goes up and down everywhere has some millions in a tall graph.)
private func dashes(_ line: [CGPoint], _ seen: CGRect) -> [[CGPoint]] {
    var out: [[CGPoint]] = []
    var dash = Array(line.prefix(1))
    var left = 7.0
    func keep() { if dash.count > 1, touches(dash, seen) { out.append(dash) } }
    for (a, b) in zip(line, line.dropFirst()) {
        let length = hypot(b.x - a.x, b.y - a.y)
        guard length > 0, length.isFinite else { continue }
        var at = 0.0
        while length - at > left {
            at += left
            let p = CGPoint(x: a.x + (b.x - a.x) * (at / length), y: a.y + (b.y - a.y) * (at / length))
            if dash.isEmpty {
                dash.append(p)
                left = 7
            } else {
                dash.append(p)
                keep()
                dash.removeAll(keepingCapacity: true)
                left = 5
            }
        }
        left -= length - at
        if !dash.isEmpty { dash.append(b) }
    }
    keep()
    return out
}

private func touches(_ line: [CGPoint], _ seen: CGRect) -> Bool {
    var (x0, y0, x1, y1) = (Double.infinity, Double.infinity, -Double.infinity, -Double.infinity)
    for p in line { (x0, y0, x1, y1) = (min(x0, p.x), min(y0, p.y), max(x1, p.x), max(y1, p.y)) }
    return x0 <= seen.maxX && x1 >= seen.minX && y0 <= seen.maxY && y1 >= seen.minY
}

private struct Painter {
    /// Curves of up to this many points, as most are, are one stroke, without joints.
    static let onePath = 1024

    let ctx: CGContext
    let graph: GraphContent
    let scene: GraphScene.Scene
    let size: GraphView.Size
    let palette: Palette
    let alpha: Double
    let text: Bool

    private func line(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) {
        ctx.move(to: CGPoint(x: x0, y: y0))
        ctx.addLine(to: CGPoint(x: x1, y: y1))
    }

    private func stroke(_ color: CGColor, _ width: Double) {
        ctx.setStrokeColor(color)
        ctx.setLineWidth(width)
        SeeThrough.with(color) { ctx.strokePath() }
    }

    /// Core Graphics adds up the coverage of every segment of a line thinner than a device pixel, so a curve of many short
    /// ones comes out far too dark. Then only points a device pixel apart are drawn: this is that distance in design units,
    /// 0 for a stroke wide enough (or on a page) that keeps them all.
    private func thinning(_ width: Double) -> Double {
        let m = ctx.ctm
        let pixels = Double(abs(m.a * m.d - m.b * m.c)).squareRoot()
        return ctx.width > 0 && pixels > 0 && width * pixels < 1 ? 1 / pixels : 0
    }

    /// `points` without those closer than `gap` to the one before; both ends stay.
    private func thinned(_ points: [CGPoint], _ gap: Double) -> [CGPoint] {
        guard gap > 0, points.count > 2 else { return points }
        var kept = [points[0]]
        for p in points.dropFirst().dropLast() {
            let last = kept[kept.count - 1]
            if hypot(p.x - last.x, p.y - last.y) >= gap { kept.append(p) }
        }
        kept.append(points[points.count - 1])
        return kept
    }

    private func dot(_ x: Double, _ y: Double, _ color: CGColor) {
        let circle = CGRect(x: x - 4, y: y - 4, width: 8, height: 8)
        ctx.setFillColor(color)
        SeeThrough.with(color) { ctx.fillEllipse(in: circle) }
        ctx.setLineWidth(1.5)
        ctx.setStrokeColor(palette.surface)
        ctx.strokeEllipse(in: circle)
    }

    // MARK: Legend

    /// Em size of the typeset legend lines.
    private static let legendEm = 12.0

    private struct Formula {
        let graphic: MathGraphic
        let scale: Double
    }

    private func legend(_ right: Double, _ top: Double, _ width: Double, _ height: Double) {
        let face = Face.label
        let minRow = 16.0
        let hasParams = !scene.paramText.isEmpty
        let maxRows = Int(max(0, min((height - 8) / minRow, 1000)))
        let rows = min(scene.legend.count + (hasParams ? 1 : 0), maxRows)
        if rows <= 0 || width < 90 { return }
        let widest = min(width * 0.6, 260)
        let curves = scene.legend.prefix(hasParams ? rows - 1 : rows)
        // Formulas typeset once the engine is here (the board repaints then); the plain line until.
        let formulas = curves.map { entry -> Formula? in
            guard let tex = entry.tex else { return nil }
            guard let result = MathEngine.typeset(tex, false) else {
                MathEngine.preload()
                return nil
            }
            guard let graphic = result.graphic, graphic.width > 0 else { return nil }
            return Formula(graphic: graphic, scale: min(Self.legendEm / 1000, (widest - 22) / graphic.width))
        }
        let texts = zip(curves, formulas).map { $1 != nil ? "" : face.fit($0.text, widest - 22) }
        let heights = formulas.map { f in
            f.map { max(minRow, (($0.graphic.ascent + $0.graphic.descent) * $0.scale).rounded(.up) + 6) } ?? minRow
        }
        let params = hasParams ? face.fit(scene.paramText, widest - 4) : ""
        var w = hasParams ? face.width(params) : 0
        for (f, text) in zip(formulas, texts) { w = max(w, (f.map { $0.graphic.width * $0.scale } ?? face.width(text)) + 18) }
        w += 12
        let h = heights.reduce(0, +) + (hasParams ? minRow : 0) + 6
        let x = right - w - 6
        let y = top + 6

        ctx.saveGState()
        ctx.translateBy(x: x, y: y)
        let card = GraphRender.cardPath(w, h, 5)
        ctx.setAlpha(alpha * 0.86)
        ctx.setFillColor(palette.surface)
        ctx.addPath(card)
        SeeThrough.with(palette.surface, 0.86) { ctx.fillPath() }
        ctx.setAlpha(alpha)
        ctx.addPath(card)
        stroke(palette.border, 1)
        ctx.restoreGState()

        var rowTop = y + 3
        for (i, entry) in curves.enumerated() {
            let cy = rowTop + heights[i] / 2
            rowTop += heights[i]
            ctx.setLineDash(phase: 0, lengths: entry.dashed ? [4, 3] : [])
            line(x + 6, cy, x + 18, cy)
            stroke(palette.css(entry.color), 2.5)
            ctx.setLineDash(phase: 0, lengths: [])
            if let f = formulas[i] {
                ctx.saveGState()
                // The middle of the formula's box on the row's middle.
                ctx.translateBy(x: x + 24, y: cy + ((f.graphic.ascent - f.graphic.descent) * f.scale) / 2)
                ctx.scaleBy(x: f.scale, y: f.scale)
                MathDraw.drawGraphic(ctx, f.graphic, palette.ink)
                ctx.restoreGState()
            } else {
                ctx.setFillColor(palette.ink)
                face.draw(ctx, texts[i], x + 24, cy, .left, .middle)
            }
        }
        if hasParams {
            ctx.setFillColor(palette.ink2)
            face.draw(ctx, params, x + 6, rowTop + minRow / 2, .left, .middle)
        }
    }

    // MARK: 2D

    func draw2D() {
        let layout = GraphView.layout2D(size, !graph.title.isEmpty, scene.win)
        let plot = layout.plot
        let right = plot.x + plot.w
        let bottom = plot.y + plot.h
        let win = scene.win

        ctx.saveGState()
        ctx.clip(to: plot.cg)

        for t in layout.xTicks { line(layout.px(t), plot.y, layout.px(t), bottom) }
        for t in layout.yTicks { line(plot.x, layout.py(t), right, layout.py(t)) }
        stroke(palette.grid, 1)

        if win.xMin <= 0 && win.xMax >= 0 { line(layout.px(0), plot.y, layout.px(0), bottom) }
        if win.yMin <= 0 && win.yMax >= 0 { line(plot.x, layout.py(0), right, layout.py(0)) }
        stroke(palette.axis, 1.25)

        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)
        let gap = thinning(2)
        let seen = ctx.boundingBoxOfClipPath.insetBy(dx: -4, dy: -4)
        for s in scene.series {
            var lines: [[CGPoint]] = []
            let many = s.lines.reduce(0) { $0 + $1.count } > Painter.onePath
            for points in s.lines {
                let line = thinned(points.map { CGPoint(x: layout.px($0.x), y: layout.py($0.y)) }, gap)
                // The dashes start anew with every line, which the context's own dash does not do.
                if s.dashed { lines.append(contentsOf: dashes(line, seen)) } else if !many || touches(line, seen) { lines.append(line) }
            }
            let paths = paths(lines)
            SeeThrough.line(ctx, palette.css(s.color), alpha, points: paths.count > 1 ? nil : .max) {
                ctx.setStrokeColor($0)
                ctx.setLineWidth(2)
                for path in paths {
                    ctx.addPath(path)
                    ctx.strokePath()
                }
            }
        }

        for s in scene.series { if let p = s.dot { dot(layout.px(p.x), layout.py(p.y), palette.css(s.color)) } }
        for p in scene.points where p.x >= win.xMin && p.x <= win.xMax && p.y >= win.yMin && p.y <= win.yMax {
            let x = layout.px(p.x)
            let y = layout.py(p.y)
            dot(x, y, palette.css(p.color))
            if !text || p.label.isEmpty { continue }
            let onRight = x < plot.x + plot.w * 0.7
            ctx.setFillColor(palette.ink)
            Face.label.draw(ctx, p.label, x + (onRight ? 6 : -6), y - 4, onRight ? .left : .right, .bottom)
        }
        ctx.restoreGState()

        ctx.addRect(plot.cg)
        stroke(palette.border, 1)
        if !text { return }

        ctx.setFillColor(palette.ink2)
        for t in layout.xTicks { Face.label.draw(ctx, Plot.formatTick(t, layout.xStep), layout.px(t), bottom + 5, .center, .top) }
        for t in layout.yTicks { Face.label.draw(ctx, Plot.formatTick(t, layout.yStep), plot.x - 5, layout.py(t), .right, .middle) }

        // Axis names inside the plot: bottom right for x, top left for y.
        let face = Face.axis
        ctx.setFillColor(palette.ink)
        if !graph.xLabel.isEmpty { face.draw(ctx, face.fit(graph.xLabel, plot.w / 2), right - 5, bottom - 3, .right, .bottom) }
        if !graph.yLabel.isEmpty { face.draw(ctx, face.fit(graph.yLabel, plot.w / 3), plot.x + 5, plot.y + 4, .left, .top) }

        legend(right, plot.y, plot.w, plot.h)
    }

    // MARK: 3D

    private typealias Projected = GraphView.Projected

    private struct Facet {
        let d: Double
        /// Four corners of a cell, or the two ends of a piece of curve.
        let points: (Projected, Projected, Projected, Projected)
        /// Red, green, blue in 0...255; nil for a piece of curve.
        let fill: Rgb?
        let stroke: Rgb
        /// Index into the scene's series of a piece of curve.
        let series: Int
    }

    /// Light from over the viewer's left shoulder (screen x right, y up, towards the viewer).
    private static let light = Rgb(-0.4, 0.55, 0.73)

    private func surfaceFacets(_ solid: GraphScene.Solid, _ project: GraphView.Projector, _ out: inout [Facet]) {
        let box = solid.box
        let n = solid.n
        let boxZ = GraphView.boxZ
        let side = n + 1
        let origin = project(0, 0, 0)
        let turned = hypot(project(1, 0, 0).x - origin.x, project(0, 1, 0).x - origin.x)
        let unit = turned != 0 ? turned : 1
        func level(_ v: Double) -> Double { max(-boxZ, min(boxZ, v)) }
        func shaded(_ c: Rgb, _ k: Double) -> Rgb { Rgb(GraphNumber.round(c.x * k), GraphNumber.round(c.y * k), GraphNumber.round(c.z * k)) }

        for surface in solid.surfaces {
            let parts = (hexColor(surface.color) ?? hexColor("#868e96"))?.components ?? [0, 0, 0]
            let base = Rgb(Double(parts[0]) * 255, Double(parts[1]) * 255, Double(parts[2]) * 255)
            let low = mix(base, Rgb(20, 10, 60), 0.6)
            let high = mix(base, Rgb(255, 244, 150), 0.7)
            var vertices = [Projected?](repeating: nil, count: side * side)
            var levels = [Double](repeating: 0, count: side * side)
            for j in 0..<side {
                for i in 0..<side {
                    let k = j * side + i
                    let z = surface.z[k]
                    if !z.isFinite { continue }
                    levels[k] = ((2 * (z - box.zMin)) / (box.zMax - box.zMin) - 1) * boxZ
                    vertices[k] = project((2 * Double(i)) / Double(n) - 1, (2 * Double(j)) / Double(n) - 1, level(levels[k]))
                }
            }
            for j in 0..<n {
                for i in 0..<n {
                    let k = j * side + i
                    guard let a = vertices[k], let b = vertices[k + 1], let c = vertices[k + side + 1], let d = vertices[k + side] else { continue }
                    let (l0, l1, l2, l3) = (levels[k], levels[k + 1], levels[k + side + 1], levels[k + side])
                    // Wholly above or below the box: not part of the picture.
                    if min(l0, l1, l2, l3) > boxZ || max(l0, l1, l2, l3) < -boxZ { continue }
                    let height = level(l0) + level(l1) + level(l2) + level(l3)
                    let t = height / 4 / boxZ / 2 + 0.5
                    let color = t < 0.5 ? mix(low, base, t * 2) : mix(base, high, t * 2 - 1)
                    // Normal from the two diagonals, in view space.
                    let u = Rgb((c.x - a.x) / unit, (a.y - c.y) / unit, c.d - a.d)
                    let v = Rgb((d.x - b.x) / unit, (b.y - d.y) / unit, d.d - b.d)
                    let normal = Rgb(u.y * v.z - u.z * v.y, u.z * v.x - u.x * v.z, u.x * v.y - u.y * v.x)
                    let length = (normal * normal).sum().squareRoot()
                    // Both sides are lit: turn the normal towards the viewer.
                    let facing = length > 0 ? ((normal.z < 0 ? -1 : 1) * (normal * Self.light).sum()) / length : 1
                    let shade = 0.62 + 0.38 * max(0, facing)
                    out.append(Facet(
                        d: (a.d + b.d + c.d + d.d) / 4, points: (a, b, c, d), fill: shaded(color, shade), stroke: shaded(color, shade * 0.72),
                        series: -1))
                }
            }
        }
    }

    func draw3D(_ solid: GraphScene.Solid) {
        let hasTitle = !graph.title.isEmpty
        let project = GraphView.projector(size, hasTitle, graph.yaw, graph.pitch)
        let box = solid.box
        let win = box.win
        let boxZ = GraphView.boxZ
        func bx(_ x: Double) -> Double { (2 * (x - win.xMin)) / (win.xMax - win.xMin) - 1 }
        func by(_ y: Double) -> Double { (2 * (y - win.yMin)) / (win.yMax - win.yMin) - 1 }
        func bz(_ z: Double) -> Double { ((2 * (z - box.zMin)) / (box.zMax - box.zMin) - 1) * boxZ }
        let xTicks = Plot.niceTicks(win.xMin, win.xMax, 4)
        let yTicks = Plot.niceTicks(win.yMin, win.yMax, 4)
        let zTicks = Plot.niceTicks(box.zMin, box.zMax, 4)
        func step(_ ticks: [Double]) -> Double { ticks.count > 1 ? ticks[1] - ticks[0] : 1 }
        func segment(_ a: Projected, _ b: Projected) { line(a.x, a.y, b.x, b.y) }
        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)

        // Floor grid and the box.
        for t in xTicks { segment(project(bx(t), -1, -boxZ), project(bx(t), 1, -boxZ)) }
        for t in yTicks { segment(project(-1, by(t), -boxZ), project(1, by(t), -boxZ)) }
        stroke(palette.grid, 1)
        for a in [-1.0, 1] {
            for b in [-1.0, 1] {
                segment(project(-1, a, b * boxZ), project(1, a, b * boxZ))
                segment(project(a, -1, b * boxZ), project(a, 1, b * boxZ))
                segment(project(a, b, -boxZ), project(a, b, boxZ))
            }
        }
        stroke(palette.border, 1)

        // Surfaces, far faces first (painter's algorithm), coloured by height and lit.
        var facets: [Facet] = []
        surfaceFacets(solid, project, &facets)
        // 2D curves lie on the z = 0 plane (the floor when 0 is out of range).
        let zero = box.zMin <= 0 && box.zMax >= 0 ? bz(0) : -boxZ
        for (k, s) in scene.series.enumerated() {
            for points in s.lines {
                for (p, q) in zip(points, points.dropFirst()) {
                    let a = project(bx(p.x), by(p.y), zero)
                    let b = project(bx(q.x), by(q.y), zero)
                    facets.append(Facet(d: (a.d + b.d) / 2 + 0.01, points: (a, b, b, b), fill: nil, stroke: .zero, series: k))
                }
            }
        }
        drawFacets(facets)

        for s in scene.series {
            guard let dotAt = s.dot else { continue }
            let p = project(bx(dotAt.x), by(dotAt.y), zero)
            dot(p.x, p.y, palette.css(s.color))
        }
        for point in scene.points where point.x >= win.xMin && point.x <= win.xMax && point.y >= win.yMin && point.y <= win.yMax {
            let p = project(bx(point.x), by(point.y), zero)
            dot(p.x, p.y, palette.css(point.color))
        }

        // Axes: the bottom edges nearest to the viewer for x and y, the leftmost upright for z.
        let nearY: Double = project(0, -1, -boxZ).d > project(0, 1, -boxZ).d ? -1 : 1
        let nearX: Double = project(-1, 0, -boxZ).d > project(1, 0, -boxZ).d ? -1 : 1
        var zx = -1.0
        var zy = -1.0
        for a in [-1.0, 1] {
            for b in [-1.0, 1] where project(a, b, 0).x < project(zx, zy, 0).x - 1e-9 {
                zx = a
                zy = b
            }
        }
        let zLength = abs(project(zx, zy, boxZ).y - project(zx, zy, -boxZ).y)
        segment(project(-1, nearY, -boxZ), project(1, nearY, -boxZ))
        segment(project(nearX, -1, -boxZ), project(nearX, 1, -boxZ))
        if zLength > 1 { segment(project(zx, zy, -boxZ), project(zx, zy, boxZ)) }
        stroke(palette.axis, 1.25)
        if !text { return }

        /// Text `offset` design units outwards (away from the box's axis) from a point on an edge.
        func label(_ face: Face, _ s: String, _ at: Projected, _ from: Projected, _ offset: Double) {
            var dx = at.x - from.x
            var dy = at.y - from.y
            let length = hypot(dx, dy)
            if length > 0.5 {
                dx /= length
                dy /= length
            } else {
                dx = 0
                dy = 1
            }
            face.draw(ctx, s, at.x + dx * offset, at.y + dy * offset, .center, .middle)
        }
        ctx.setFillColor(palette.ink2)
        let floor = project(0, 0, -boxZ)
        for t in xTicks { label(.label, Plot.formatTick(t, step(xTicks)), project(bx(t), nearY, -boxZ), project(bx(t), 0, -boxZ), 12) }
        for t in yTicks { label(.label, Plot.formatTick(t, step(yTicks)), project(nearX, by(t), -boxZ), project(0, by(t), -boxZ), 12) }
        if zLength > 30 {
            for t in zTicks { label(.label, Plot.formatTick(t, step(zTicks)), project(zx, zy, bz(t)), project(0, 0, bz(t)), 16) }
        }
        ctx.setFillColor(palette.ink)
        label(.axis, graph.xLabel.isEmpty ? "x" : graph.xLabel, project(0, nearY, -boxZ), floor, 30)
        label(.axis, graph.yLabel.isEmpty ? "y" : graph.yLabel, project(nearX, 0, -boxZ), floor, 30)
        if zLength > 30 { label(.axis, "z", project(zx, zy, boxZ), project(zx, zy, -boxZ), 12) }

        legend(size.w - 4, hasTitle ? 26 : 2, size.w - 16, size.h * 0.5)
    }

    private func drawFacets(_ facets: [Facet]) {
        let order = facets.indices.sorted { facets[$0].d != facets[$1].d ? facets[$0].d < facets[$1].d : $0 < $1 }
        let colors = scene.series.map { palette.css($0.color) }
        ctx.saveGState()
        if let srgb = CGColorSpace(name: CGColorSpace.sRGB) {
            ctx.setFillColorSpace(srgb)
            ctx.setStrokeColorSpace(srgb)
        }
        var components: [CGFloat] = [0, 0, 0, 1]
        func set(_ c: Rgb) { for i in 0..<3 { components[i] = CGFloat(c[i] / 255) } }
        for i in order {
            let f = facets[i]
            ctx.beginPath()
            ctx.move(to: CGPoint(x: f.points.0.x, y: f.points.0.y))
            ctx.addLine(to: CGPoint(x: f.points.1.x, y: f.points.1.y))
            guard let fill = f.fill else {
                stroke(colors[f.series], 2)
                // The colour space went with the colour.
                if let srgb = CGColorSpace(name: CGColorSpace.sRGB) { ctx.setStrokeColorSpace(srgb) }
                continue
            }
            ctx.addLine(to: CGPoint(x: f.points.2.x, y: f.points.2.y))
            ctx.addLine(to: CGPoint(x: f.points.3.x, y: f.points.3.y))
            ctx.closePath()
            set(fill)
            ctx.setFillColor(components)
            set(f.stroke)
            ctx.setStrokeColor(components)
            ctx.setLineWidth(0.6)
            ctx.drawPath(using: .fillStroke)
        }
        ctx.restoreGState()
    }
}
