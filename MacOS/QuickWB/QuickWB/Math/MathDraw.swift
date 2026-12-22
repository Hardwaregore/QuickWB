import CoreGraphics
import CoreText
import Foundation

/// Fills a compiled formula into a context (src/math/draw.ts).
enum MathDraw {
    /// Draw `graphic` in `color`. The current transform must map graphic units (1000 per em, y down, origin at the
    /// left of the baseline) to the context.
    static func drawGraphic(_ ctx: CGContext, _ graphic: MathGraphic, _ color: CGColor) {
        func resolve(_ paint: MathPaint) -> CGColor {
            // An unknown colour name leaves the ink in place.
            paint == "currentColor" ? color : cssColor(paint) ?? color
        }
        var dashes = maxDashes
        for op in graphic.ops {
            ctx.saveGState()
            for clip in op.clips { clipTo(ctx, clip) }
            ctx.concatenate(op.m)
            switch op {
            case .text(let op):
                if let fill = op.fill {
                    let paint = resolve(fill)
                    SeeThrough.with(paint) { drawText(ctx, op, paint) }
                }
            case .path(let op):
                if let fill = op.fill {
                    let paint = resolve(fill)
                    ctx.setFillColor(paint)
                    ctx.addPath(op.path)
                    SeeThrough.with(paint) { ctx.fillPath(using: .winding) }
                }
                if let stroke = op.stroke {
                    let paint = resolve(stroke)
                    ctx.setStrokeColor(paint)
                    ctx.setLineWidth(op.strokeWidth)
                    ctx.setLineCap(op.cap)
                    ctx.setLineJoin(op.cap == .round ? .round : .miter)
                    ctx.setMiterLimit(10)
                    ctx.setLineDash(phase: 0, lengths: dashPattern(op, &dashes))
                    ctx.addPath(op.path)
                    SeeThrough.with(paint) { ctx.strokePath() }
                }
            }
            ctx.restoreGState()
        }
    }

    /// Dashes drawn in one formula, gaps counted as well (a line as long as src/math/svg.ts allows a formula to be has 36000).
    private static let maxDashes = 40_000.0

    /// The dashes of a stroke, taken from what `left` still allows; none (a solid line) when they are too many. CoreGraphics
    /// makes every dash, also those far outside of the clip, and `\rlap` hides a line of any length from the size limit.
    private static func dashPattern(_ op: MathOp.PathOp, _ left: inout Double) -> [CGFloat] {
        guard let dash = op.dash, !dash.isEmpty else { return [] }
        let box = op.path.boundingBoxOfPath
        let count = Double(box.width + box.height) / dash.reduce(0, +)
        guard count <= left else { return [] }
        left -= count
        return dash.map { CGFloat($0) }
    }

    /// `color` as the board stores it (#rgb, #rrggbb, #rrggbbaa); anything else draws black.
    static func drawGraphic(_ ctx: CGContext, _ graphic: MathGraphic, _ color: Color) {
        drawGraphic(ctx, graphic, cssColor(color) ?? CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1))
    }

    private static func clipTo(_ ctx: CGContext, _ clip: MathClip) {
        var m = clip.m
        ctx.beginPath()
        ctx.addPath(CGPath(rect: clip.rect, transform: &m))
        ctx.clip()
    }

    private static func drawText(_ ctx: CGContext, _ op: MathOp.TextOp, _ color: CGColor) {
        let attributes: [CFString: Any] = [kCTFontAttributeName: font(op.font), kCTForegroundColorAttributeName: color]
        guard let string = CFAttributedStringCreate(nil, TextMetrics.plain(op.text), attributes as CFDictionary) else { return }
        // Smoothing makes glyphs heavier than the outlines beside them.
        ctx.setShouldSmoothFonts(false)
        let before = ctx.textMatrix
        // y is down here (MathJax counters its flipped axis on the text node itself); glyphs are drawn y up.
        ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
        ctx.textPosition = .zero
        CTLineDraw(CTLineCreateWithAttributedString(string), ctx)
        ctx.textMatrix = before
    }

    /// The font of "italic 700 884px serif": what the generic families are in browsers on a Mac.
    private static func font(_ css: String) -> CTFont {
        let words = css.split(separator: " ")
        let size = words.first { $0.hasSuffix("px") }.flatMap { Double($0.dropLast(2)) } ?? 884
        let name = words.last == "monospace" ? "Menlo" : words.last == "sans-serif" ? "Helvetica" : "Times"
        let base = CTFontCreateWithName(name as CFString, CGFloat(size), nil)
        var traits: CTFontSymbolicTraits = []
        if words.contains("italic") { traits.insert(.traitItalic) }
        if words.contains("700") { traits.insert(.traitBold) }
        return traits.isEmpty ? base : CTFontCreateCopyWithSymbolicTraits(base, 0, nil, traits, traits) ?? base
    }

    /// A CSS hex colour or colour name; nil for anything else.
    static func cssColor(_ value: String) -> CGColor? {
        if value.utf8.first == 0x23 {
            let digits = value.utf8.dropFirst().compactMap { b -> UInt32? in
                switch b {
                case 0x30...0x39: return UInt32(b - 0x30)
                case 0x41...0x46: return UInt32(b - 0x41 + 10)
                case 0x61...0x66: return UInt32(b - 0x61 + 10)
                default: return nil
                }
            }
            guard digits.count == value.utf8.count - 1 else { return nil }
            let n: [UInt32]
            switch digits.count {
            case 3, 4: n = digits.map { $0 * 17 }
            case 6, 8: n = stride(from: 0, to: digits.count, by: 2).map { digits[$0] * 16 + digits[$0 + 1] }
            default: return nil
            }
            return rgb(n[0], n[1], n[2], n.count == 4 ? n[3] : 255)
        }
        let name = value.lowercased()
        if name == "transparent" { return rgb(0, 0, 0, 0) }
        return colorNames[name].map { rgb($0 >> 16, ($0 >> 8) & 255, $0 & 255, 255) }
    }

    private static func rgb(_ r: UInt32, _ g: UInt32, _ b: UInt32, _ a: UInt32) -> CGColor {
        CGColor(srgbRed: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: CGFloat(a) / 255)
    }

    /// CSS Color 4 named colours: \color{…} takes any of them.
    private static let colorNames: [String: UInt32] = {
        let table = """
            aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 \
            blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 \
            chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b \
            darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b \
            darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a \
            darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 \
            darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff \
            firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 \
            goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 \
            indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 \
            lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 \
            lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa \
            lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 \
            linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 \
            mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc \
            mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead \
            navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 \
            palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 \
            peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 \
            rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee \
            sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa \
            springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 \
            violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32
            """.split(separator: " ")
        var out: [String: UInt32] = [:]
        for i in stride(from: 0, to: table.count - 1, by: 2) { out[String(table[i])] = UInt32(table[i + 1], radix: 16) }
        return out
    }()
}
