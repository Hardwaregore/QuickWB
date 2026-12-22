import Foundation

/// A part of a page as fractions of its DISPLAYED size (after /Rotate and the crop box), origin top-left: u to the
/// right, v down. World lengths only ever enter as ratios, so this works at any zoom.
struct UnitRect: Equatable, Sendable {
    var u0: Double
    var v0: Double
    var u1: Double
    var v1: Double
    static let whole = UnitRect(u0: 0, v0: 0, u1: 1, v1: 1)
}

/// Page size in PDF points, as displayed.
struct PageSize: Equatable, Sendable {
    var width: Double
    var height: Double
}

/// src/pdf/geometry.ts: which bitmap to render for a page on screen, how imported pages stack, and where an overlay
/// lands in the original document. Pure geometry.
enum PdfGeometry {
    /// Largest whole-page bitmap kept for the screen: longer side and area.
    static let maxPageSide = 4096.0
    static let maxPagePixels = 8_000_000.0
    /// Largest region bitmap for the screen.
    static let maxRegionPixels = 16_000_000.0
    /// Longest bitmap side ever made.
    static let maxCanvasSide = 16384.0
    /// Longer side, in pixels, of the finest scale a page is ever rendered at (only a region of it is drawn). Beyond
    /// this the bitmap is magnified.
    static let maxRenderSide = 262_144.0
    /// Share of the visible size rendered around it, so small pans need no new bitmap.
    static let regionMargin = 0.25

    private static func positive(_ v: Double) -> Bool { v.isFinite && v > 0 }

    /// Pixels per point needed for the whole page to be `wantW` x `wantH` device px.
    static func wantedScale(_ page: PageSize, _ wantW: Double, _ wantH: Double) -> Double {
        if !positive(page.width) || !positive(page.height) { return 0 }
        let s = max(wantW / page.width, wantH / page.height)
        return positive(s) ? s : 0
    }

    struct PagePlan: Equatable, Sendable {
        /// Pixels per point of the bitmap.
        var scale: Double
        var width: Double
        var height: Double
        /// The whole-page bitmap is coarser than wanted: render the visible region too.
        var capped: Bool
    }

    /// The whole-page bitmap for a wanted scale (see wantedScale).
    static func planPage(_ page: PageSize, _ scale: Double) -> PagePlan {
        let most = min(maxPageSide / max(page.width, page.height), (maxPagePixels / page.width / page.height).squareRoot())
        let s = min(positive(scale) ? scale : most, most)
        return PagePlan(
            scale: s, width: max(1, Geometry.jsRound(page.width * s)), height: max(1, Geometry.jsRound(page.height * s)),
            capped: scale > most * 1.02)
    }

    /// A bitmap rendered at `have` px/pt is still good for `want`: not blurry, not wastefully large.
    static func scaleIsGood(_ have: Double, _ want: Double) -> Bool { have >= want * 0.98 && have <= want * 1.3 }

    /// Finest usable scale for a region render.
    static func regionScale(_ page: PageSize, _ scale: Double) -> Double {
        min(scale, maxRenderSide / max(page.width, page.height))
    }

    struct RegionPlan: Equatable, Sendable {
        var scale: Double
        /// Pixel rect inside the page rendered at `scale`.
        var x: Double
        var y: Double
        var width: Double
        var height: Double
        var part: UnitRect
    }

    /// The region bitmap covering `visible` at `scale` px/pt: with `margin` around it when that fits in `maxPixels`,
    /// else without, else at a lower scale.
    static func planRegion(
        _ page: PageSize, _ scale: Double, _ visible: UnitRect, _ margin: Double = regionMargin, _ maxPixels: Double = maxRegionPixels
    ) -> RegionPlan {
        var s = regionScale(page, scale)
        var m = margin
        var i = 0
        while true {
            let fw = page.width * s
            let fh = page.height * s
            let mu = (visible.u1 - visible.u0) * m
            let mv = (visible.v1 - visible.v0) * m
            let x = max(0, ((visible.u0 - mu) * fw).rounded(.down))
            let y = max(0, ((visible.v0 - mv) * fh).rounded(.down))
            // Up to the whole pixel past the page's edge, so the region always covers what was asked.
            let x1 = min(fw.rounded(.up), ((visible.u1 + mu) * fw).rounded(.up))
            let y1 = min(fh.rounded(.up), ((visible.v1 + mv) * fh).rounded(.up))
            let width = max(1, x1 - x)
            let height = max(1, y1 - y)
            let over = max(width / maxCanvasSide, height / maxCanvasSide, ((width * height) / maxPixels).squareRoot())
            if over <= 1 || i >= 8 {
                return RegionPlan(
                    scale: s, x: x, y: y, width: width, height: height,
                    part: UnitRect(u0: x / fw, v0: y / fh, u1: (x + width) / fw, v1: (y + height) / fh))
            }
            if m > 0 { m = 0 } else { s /= over * 1.001 }
            i += 1
        }
    }

    /// True when `have` includes all of `need` (rounding at the edges allowed).
    static func covers(_ have: UnitRect, _ need: UnitRect) -> Bool {
        let eu = (need.u1 - need.u0) * 0.002
        let ev = (need.v1 - need.v0) * 0.002
        return have.u0 <= need.u0 + eu && have.v0 <= need.v0 + ev && have.u1 >= need.u1 - eu && have.v1 >= need.v1 - ev
    }

    static func unionUnit(_ a: UnitRect, _ b: UnitRect) -> UnitRect {
        UnitRect(u0: min(a.u0, b.u0), v0: min(a.v0, b.v0), u1: max(a.u1, b.u1), v1: max(a.v1, b.v1))
    }

    /// The part of an element that a viewport shows. The element is `w` x `h` screen points centred on (cx, cy) and
    /// turned by the angle of (cos, sin); nil when none of it is in view.
    static func visibleUnitRect(
        cx: Double, cy: Double, cos: Double, sin: Double, w: Double, h: Double, _ viewport: Viewport
    ) -> UnitRect? {
        if !positive(w) || !positive(h) || !cx.isFinite || !cy.isFinite { return nil }
        var u0 = Double.infinity
        var v0 = Double.infinity
        var u1 = -Double.infinity
        var v1 = -Double.infinity
        for (qx, qy) in [(0, 0), (viewport.w, 0), (viewport.w, viewport.h), (0, viewport.h)] {
            let dx = qx - cx
            let dy = qy - cy
            let u = (dx * cos + dy * sin) / w + 0.5
            let v = (dy * cos - dx * sin) / h + 0.5
            u0 = min(u0, u)
            v0 = min(v0, v)
            u1 = max(u1, u)
            v1 = max(v1, v)
        }
        let r = UnitRect(u0: max(0, u0), v0: max(0, v0), u1: min(1, u1), v1: min(1, v1))
        return r.u1 > r.u0 && r.v1 > r.v0 ? r : nil
    }

    // MARK: Import

    /// Pages one under the other, `gap` apart, narrower ones centred under the widest. Starts at y = 0.
    static func stackPages(_ sizes: [PageSize], _ gap: Double) -> (rects: [Rect], w: Double, h: Double) {
        let width = sizes.reduce(0) { max($0, $1.width) }
        var y = 0.0
        let rects = sizes.map { s in
            let r = Rect(x: (width - s.width) / 2, y: y, w: s.width, h: s.height)
            y += s.height + gap
            return r
        }
        return (rects, width, rects.isEmpty ? 0 : y - gap)
    }

    // MARK: Export

    struct PdfBox: Equatable, Sendable {
        var x: Double
        var y: Double
        var width: Double
        var height: Double
    }

    /// A PDF rectangle with its corners in either order, as origin + positive size.
    private static func normalizeBox(_ b: PdfBox) -> PdfBox {
        PdfBox(x: min(b.x, b.x + b.width), y: min(b.y, b.y + b.height), width: abs(b.width), height: abs(b.height))
    }

    /// The part of the page that is shown: the crop box within the media box.
    static func visibleBox(_ cropBox: PdfBox, _ mediaBox: PdfBox) -> PdfBox {
        let c = normalizeBox(cropBox)
        let m = normalizeBox(mediaBox)
        let x = max(c.x, m.x)
        let y = max(c.y, m.y)
        let width = min(c.x + c.width, m.x + m.width) - x
        let height = min(c.y + c.height, m.y + m.height) - y
        return width > 0 && height > 0 ? PdfBox(x: x, y: y, width: width, height: height) : m
    }

    /// /Rotate as 0, 90, 180 or 270.
    static func normalizeRotation(_ angle: Double) -> Int {
        if !angle.isFinite { return 0 }
        let a = (Geometry.jsRound(angle / 90) * 90).truncatingRemainder(dividingBy: 360) + 360
        return Int(a.truncatingRemainder(dividingBy: 360))
    }

    struct StampPlacement: Equatable, Sendable {
        /// The picture's lower-left corner, about which `rotate` (degrees) turns it counter-clockwise.
        var x: Double
        var y: Double
        var width: Double
        var height: Double
        var rotate: Int
    }

    /// Where to draw an upright picture of the unit rect `part`, in the page's own coordinates, so that it shows in place.
    /// `box` = visibleBox of the page, `rotation` = its /Rotate (clockwise).
    static func stampPlacement(_ box: PdfBox, _ rotation: Double, _ part: UnitRect) -> StampPlacement {
        let r = normalizeRotation(rotation)
        let sideways = r == 90 || r == 270
        let shownW = sideways ? box.height : box.width
        let shownH = sideways ? box.width : box.height
        // The picture's lower-left corner, as shown.
        let u = part.u0
        let v = part.v1
        let x: Double
        let y: Double
        switch r {
        case 90:
            x = box.x + v * box.width
            y = box.y + u * box.height
        case 180:
            x = box.x + (1 - u) * box.width
            y = box.y + v * box.height
        case 270:
            x = box.x + (1 - v) * box.width
            y = box.y + (1 - u) * box.height
        default:
            x = box.x + u * box.width
            y = box.y + (1 - v) * box.height
        }
        return StampPlacement(x: x, y: y, width: (part.u1 - part.u0) * shownW, height: (part.v1 - part.v0) * shownH, rotate: r)
    }
}
