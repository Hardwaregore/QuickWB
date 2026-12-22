import CoreGraphics
import Foundation

struct RenderOptions: Sendable {
    var theme: ThemeName
    /// Device px per point: units of the context's base space (pixels of a bitmap, points of a PDF) per point.
    var pixelRatio: Double
    /// nil: every image is drawn as its placeholder.
    var images: ImageCache?
    /// Id of the element whose label is being edited (its text is not drawn).
    var editingId: String?
    /// Ids drawn at reduced opacity (eraser preview).
    var faded: Set<String>

    init(theme: ThemeName, pixelRatio: Double = 1, images: ImageCache? = nil, editingId: String? = nil, faded: Set<String> = []) {
        self.theme = theme; self.pixelRatio = pixelRatio; self.images = images; self.editingId = editingId; self.faded = faded
    }
}

/// src/render/renderer.ts: draws elements into any CGContext whose coordinate space is y-down points (RenderFrame.swift
/// makes whole frames). May be called from any thread, one thread per context.
///
/// PRECISION RULE (infinite zoom): world coordinates and the camera never go into the context's transform.
///  - Geometry is converted to SCREEN points in float64 and drawn with the caller's transform.
///  - Line widths, dash patterns, arrowheads, corner radii = world * camera.z.
///  - Elements whose renderBounds do not intersect the visible rect are culled.
///  - Coordinates beyond Clip.clipLimit are clipped to the viewport plus a margin first, and curves are flattened only
///    as finely as their visible part needs (Clip).
///  - The context strokes widths up to `maxLineWidth`; wider strokes are filled as their true outline. A pen stroke with
///    `widths` is filled as its outline at every width (WidthOutline).
///  - Text and images are drawn with the element's screen-space matrix.
enum Renderer {
    /// Widest line the context strokes natively; wider strokes are outlined.
    static let maxLineWidth = 1e5
    /// Text below this many screen points (font size) is drawn as faint bars.
    static let minTextPx = 1.5

    static func finite(_ n: Double, _ fallback: Double = 0) -> Double { n.isFinite ? n : fallback }

    // MARK: Colours

    /// Resolve a Color to a hex colour for the theme ('ink' -> theme ink). 'transparent' -> 'transparent'.
    static func resolveColor(_ color: Color, _ theme: ThemeName) -> Color {
        if color == "transparent" { return color }
        // Untrusted data: anything that is not a plain hex colour falls back to ink.
        return isHex(color) ? color : ThemeColors.of(theme).ink
    }

    private static func isHex(_ color: Color) -> Bool {
        let s = color.utf8
        guard s.first == UInt8(ascii: "#"), [4, 5, 7, 9].contains(s.count) else { return false }
        return s.dropFirst().allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 | 0x20 >= 0x61 && $0 | 0x20 <= 0x66) }
    }

    /// Perceived lightness 0..1 of a '#rrggbb[aa]' colour (alpha ignored).
    static func lightness(_ hex: Color) -> Double {
        let digits = hex.utf8.dropFirst().prefix(6)
        guard hex.utf8.first == UInt8(ascii: "#"), digits.count == 6, let n = UInt32(String(Substring(digits)), radix: 16) else { return 0 }
        return (0.299 * Double(n >> 16) + 0.587 * Double((n >> 8) & 255) + 0.114 * Double(n & 255)) / 255
    }

    /// Colour of an element's text. Notes are always dark; 'ink' text on a light shape fill (the pastel presets) stays
    /// dark in the dark theme so it remains readable; a transparent stroke falls back to ink.
    static func textColor(_ el: WBElement, _ theme: ThemeName) -> Color {
        if el.shapeKind == .note { return Constants.noteTextColor }
        let ink = ThemeColors.of(theme).ink
        let color = resolveColor(el.style.stroke, theme)
        if color == "transparent" { return ink }
        if el.style.stroke == "ink", el.type != .text {
            let fill = resolveColor(el.style.fill, theme)
            if fill != "transparent", abs(lightness(fill) - lightness(ink)) < 0.4 {
                return lightness(fill) > 0.5 ? Constants.noteTextColor : ThemeColors.dark.ink
            }
        }
        return color
    }

    // MARK: Drawing

    /// Draw one element (no culling). Leaves the context state as it found it.
    static func drawElement(_ cg: CGContext, _ el: WBElement, _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions) {
        ElementPainter(cg, camera, viewport, options).draw(el, ElementFacts(el), options.theme)
    }

    /// drawElement, given the PDF pages under the element: in the dark theme the part over a page is drawn in light
    /// colours (see Paper), the rest as usual.
    static func drawOverPaper(
        _ cg: CGContext, _ el: WBElement, _ pages: [WBElement], _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions
    ) {
        ElementPainter(cg, camera, viewport, options).draw(el, ElementFacts(el), options.theme == .dark ? Paper.paperUnder(el, pages) : nil)
    }

    /// Draw all visible elements in z-order. Does not clear or paint a background (the caller does).
    static func renderScene(_ cg: CGContext, _ elements: ElementList, _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions) {
        options.images?.beginFrame()
        defer { options.images?.endFrame() }
        let scene = VisibleScene(SceneIndex.of(elements), camera, viewport, options.theme)
        let painter = ElementPainter(cg, camera, viewport, options)
        for item in scene.items { painter.draw(item) }
    }

    static func renderScene(_ cg: CGContext, _ elements: [WBElement], _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions) {
        options.images?.beginFrame()
        defer { options.images?.endFrame() }
        let scene = VisibleScene(SceneIndex(elements, from: nil), camera, viewport, options.theme)
        let painter = ElementPainter(cg, camera, viewport, options)
        for item in scene.items { painter.draw(item) }
    }

    /// `color` at `alpha` over the opaque `under`, as one opaque colour.
    private static func mixed(_ under: Color, _ color: CGColor, _ alpha: Double) -> CGColor? {
        if alpha >= 1 { return color }
        guard let a = MathDraw.cssColor(under)?.components, let b = color.components, a.count == 4, b.count == 4 else { return nil }
        func mix(_ i: Int) -> CGFloat { a[i] + (b[i] - a[i]) * alpha }
        return CGColor(srgbRed: mix(0), green: mix(1), blue: mix(2), alpha: 1)
    }

    /// Adaptive dot grid for the board background, painted on its plain colour: dots every 10^k world units such that spacing on screen stays in
    /// ~[16, 160) points, plus the next coarser level; each level fades in/out smoothly as the zoom changes so the grid
    /// conveys depth at any zoom.
    static func drawGrid(_ cg: CGContext, _ camera: Camera, _ viewport: Viewport, _ theme: ThemeName) {
        let z = camera.z
        guard z > 0, z.isFinite, viewport.w > 0, viewport.h > 0, let color = MathDraw.cssColor(ThemeColors.of(theme).grid) else { return }
        let step = pow(10, log10(16 / z).rounded(.up))
        let spacing = step * z
        if !(spacing > 0) || !spacing.isFinite { return }
        // 0 when the fine level has just appeared (16 points), 1 when it is about to become the coarse level.
        let t = min(1, max(0, log10(spacing / 16)))
        cg.saveGState()
        defer { cg.restoreGState() }
        let clip = cg.boundingBoxOfClipPath
        func level(_ worldStep: Double, _ alpha: Double, _ radius: Double) {
            let s = worldStep * z
            if alpha < 0.02 || !(s >= 4) { return }
            let ox = ((camera.x / worldStep).rounded(.up) * worldStep - camera.x) * z
            let oy = ((camera.y / worldStep).rounded(.up) * worldStep - camera.y) * z
            // Not within one step of the corner: so far out that the numbers have no digits left for dots.
            guard abs(ox) <= 2 * s, abs(oy) <= 2 * s else { return }
            // Mixed with the board's colour beforehand: opaque, see SeeThrough.
            guard let faint = mixed(ThemeColors.of(theme).background, color, alpha) else { return }
            cg.setFillColor(faint)
            var any = false
            var y = oy
            while y <= viewport.h + radius {
                if y >= clip.minY - radius && y <= clip.maxY + radius {
                    var x = ox
                    while x <= viewport.w + radius {
                        if x >= clip.minX - radius && x <= clip.maxX + radius {
                            cg.addEllipse(in: CGRect(x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius))
                            any = true
                        }
                        x += s
                    }
                }
                y += s
            }
            if any { cg.fillPath() }
        }
        let ease = t * t * (3 - 2 * t)
        level(step, ease, 0.6 + 0.4 * ease)
        level(step * 10, 1, 1)
    }

    /// Screen-space outline of an element for overlays (hover, multi-selection): the real shape geometry for
    /// rect/ellipse/diamond/note, the stroke centre line for paths and lines, the box otherwise. Clipped/flattened like
    /// the scene so it matches at every zoom.
    static func elementScreenOutline(_ el: WBElement, _ camera: Camera, _ viewport: Viewport, _ margin: Double = 8) -> PathBuilder {
        let view = PathBuilder.viewBox(viewport.w, viewport.h, margin)
        let p = PathBuilder(view)
        let z = camera.z
        switch el.content {
        case .shape(let kind, _):
            ElementFrame(el, camera).shape(p, el, kind)
        case .line:
            let (start, end, mid) = Elements.lineEnds(el)
            let sx = (start.x - camera.x) * z
            let sy = (start.y - camera.y) * z
            let ex = (end.x - camera.x) * z
            let ey = (end.y - camera.y) * z
            p.moveTo(sx, sy)
            if let mid {
                p.quadTo(2 * (mid.x - camera.x) * z - (sx + ex) / 2, 2 * (mid.y - camera.y) * z - (sy + ey) / 2, ex, ey)
            } else {
                p.lineTo(ex, ey)
            }
        case .path(let points, _, _):
            let f = ElementFrame(el, camera)
            for i in stride(from: 0, to: points.count - 1, by: 2) { p.lineTo(f.x(points[i], points[i + 1]), f.y(points[i], points[i + 1])) }
        default:
            ElementFrame(el, camera).box(p, el)
        }
        return p
    }

    // MARK: Pure helpers

    /// Where each part of a row starts once every run of text takes the width it is drawn at (`drawn`, per part) and not
    /// the width the layout measured: its layout x plus what the parts before it grew by. `grown` is what the row grew by.
    static func drawnStarts(_ parts: [(x: Double, width: Double)], _ drawn: [Double]) -> (starts: [Double], grown: Double) {
        var starts: [Double] = []
        starts.reserveCapacity(parts.count)
        var grown = 0.0
        for (i, part) in parts.enumerated() {
            starts.append(part.x + grown)
            if i < drawn.count, drawn[i].isFinite { grown += drawn[i] - part.width }
        }
        return (starts, grown)
    }

    /// Whole-pixel edges of source columns (or rows) i0..i1: entry n is
    /// round(scale * (clamp(start + step * (i0 + n), lo, hi) + shift)), computed in float64, so neighbours share one edge
    /// exactly at any zoom.
    static func pixelEdges(
        _ start: Double, _ step: Double, _ i0: Int, _ i1: Int, _ lo: Double, _ hi: Double, _ scale: Double, _ shift: Double
    ) -> [Double] {
        i1 < i0 ? [] : (i0...i1).map { Geometry.jsRound(scale * (min(hi, max(lo, start + step * Double($0))) + shift)) }
    }

    static func formatBytes(_ bytes: Double) -> String {
        let n = bytes.isFinite && bytes > 0 ? bytes : 0
        func whole(_ v: Double) -> String { JSONValue.number(Geometry.jsRound(v)).jsonString() }
        if n < 1024 { return "\(whole(n)) B" }
        let units = ["KB", "MB", "GB", "TB"]
        var v = n / 1024
        var i = 0
        while v >= 1024 && i < units.count - 1 {
            v /= 1024
            i += 1
        }
        // toFixed(1) is %.1f with exact halves (.25, .75) going up.
        let half = (v * 4).truncatingRemainder(dividingBy: 2) == 1
        return "\(v < 10 ? String(format: "%.1f", half ? v + 0.01 : v) : whole(v)) \(units[i])"
    }

    /// Longest prefix of `text` (+ ellipsis) whose REF width fits `maxRef`.
    static func ellipsize(_ text: String, _ maxRef: Double, _ width: (String) -> Double) -> String {
        if width(text) <= maxRef { return text }
        let chars = Array(text.unicodeScalars)
        func cut(_ n: Int) -> String {
            var end = n
            while end > 0, isSpace(chars[end - 1]) { end -= 1 }
            return String(String.UnicodeScalarView(chars[..<end])) + "…"
        }
        var lo = 0
        var hi = chars.count
        while lo < hi {
            let mid = (lo + hi + 1) / 2
            if width(cut(mid)) <= maxRef { lo = mid } else { hi = mid - 1 }
        }
        return lo == 0 ? "…" : cut(lo)
    }

    /// What JavaScript's trim removes.
    static func isSpace(_ c: Unicode.Scalar) -> Bool {
        switch c.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }

    static func fileExtension(_ name: String) -> String {
        guard let dot = name.utf8.lastIndex(of: UInt8(ascii: ".")), dot > name.startIndex else { return "" }
        let ext = name[name.index(after: dot)...]
        let plain = ext.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 | 0x20 >= 0x61 && $0 | 0x20 <= 0x7A) }
        return plain && (1...4).contains(ext.utf8.count) ? ext.uppercased() : ""
    }
}

// MARK: - Element frame

/// Screen-space frame of an element: the screen position of its box centre and the screen vectors of its local x / y axes
/// (rotation * zoom). A local point (lx, ly) relative to the box top-left maps to c + u * (lx - w/2) + v * (ly - h/2).
struct ElementFrame {
    let cx: Double
    let cy: Double
    let ux: Double
    let uy: Double
    let vx: Double
    let vy: Double
    let hw: Double
    let hh: Double
    let cos: Double
    let sin: Double
    let z: Double

    init(_ el: WBElement, _ cam: Camera) {
        let d = el.data
        z = cam.z
        let r = d.rotation
        if r == 0 || !r.isFinite {
            cos = 1
            sin = 0
        } else {
            cos = Foundation.cos(r)
            sin = Foundation.sin(r)
        }
        hw = Renderer.finite(d.w) / 2
        hh = Renderer.finite(d.h) / 2
        cx = (d.x + hw - cam.x) * z
        cy = (d.y + hh - cam.y) * z
        ux = cos * z
        uy = sin * z
        vx = -sin * z
        vy = cos * z
    }

    /// Local (top-left relative) -> screen x / y.
    @inline(__always) func x(_ lx: Double, _ ly: Double) -> Double { cx + ux * (lx - hw) + vx * (ly - hh) }
    @inline(__always) func y(_ lx: Double, _ ly: Double) -> Double { cy + uy * (lx - hw) + vy * (ly - hh) }
    var upright: Bool { sin == 0 && cos > 0 }

    /// Box of the four corners of a local rect.
    func bounds(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) -> Box {
        let xs = (x(x0, y0), x(x1, y0), x(x1, y1), x(x0, y1))
        let ys = (y(x0, y0), y(x1, y0), y(x1, y1), y(x0, y1))
        return Box(
            x0: min(xs.0, xs.1, xs.2, xs.3), y0: min(ys.0, ys.1, ys.2, ys.3), x1: max(xs.0, xs.1, xs.2, xs.3), y1: max(ys.0, ys.1, ys.2, ys.3))
    }

    /// A local rect as a closed polygon.
    func rect(_ p: PathBuilder, _ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) {
        p.moveTo(x(x0, y0), y(x0, y0)).lineTo(x(x1, y0), y(x1, y0)).lineTo(x(x1, y1), y(x1, y1)).lineTo(x(x0, y1), y(x0, y1)).close()
    }

    /// Element box as a screen polygon.
    func box(_ p: PathBuilder, _ el: WBElement) { rect(p, 0, 0, Renderer.finite(el.w), Renderer.finite(el.h)) }

    /// Rounded rectangle in element-local coordinates (box x0..x1, y0..y1) with corner radius r.
    func roundRect(_ p: PathBuilder, _ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double, _ r: Double) {
        let rr = max(0, min(r, (x1 - x0) / 2, (y1 - y0) / 2))
        func corner(_ lx: Double, _ ly: Double, _ t0: Double) {
            p.arc(x(lx, ly), y(lx, ly), ux * rr, uy * rr, vx * rr, vy * rr, t0, t0 + Double.pi / 2)
        }
        p.moveTo(x(x0 + rr, y0), y(x0 + rr, y0))
        corner(x1 - rr, y0 + rr, -Double.pi / 2)
        corner(x1 - rr, y1 - rr, 0)
        corner(x0 + rr, y1 - rr, Double.pi / 2)
        corner(x0 + rr, y0 + rr, Double.pi)
        p.close()
    }

    /// Outline geometry of a closed shape in screen space.
    func shape(_ p: PathBuilder, _ el: WBElement, _ kind: ShapeKind) {
        let w = Renderer.finite(el.w)
        let h = Renderer.finite(el.h)
        switch kind {
        case .rect, .note:
            // Style.cornerRadius, or the radius these always had.
            roundRect(p, 0, 0, w, h, Corners.boxCornerRadius(kind, w, h, el.style))
        case .ellipse:
            p.arc(cx, cy, ux * hw, uy * hw, vx * hh, vy * hh, 0, Double.pi * 2).close()
        case .diamond:
            if let fillets = Corners.diamondFillets(w, h, el.style.cornerRadius ?? 0) {
                for c in fillets { p.arc(x(c.cx, c.cy), y(c.cx, c.cy), ux * c.r, uy * c.r, vx * c.r, vy * c.r, c.from, c.to) }
                p.close()
                return
            }
            p.moveTo(x(w / 2, 0), y(w / 2, 0)).lineTo(x(w, h / 2), y(w, h / 2)).lineTo(x(w / 2, h), y(w / 2, h)).lineTo(x(0, h / 2), y(0, h / 2))
            p.close()
        }
    }
}
