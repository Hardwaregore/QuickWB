import Foundation

/// src/core/corners.ts: rounded corners of rects, diamonds and sticky notes (Style.cornerRadius).
///
/// cornerRadius is a SHARE, not a length: 0 = sharp corners, 0.5 = as round as the shape can be. For a rect or
/// note the corner radius is cornerRadius * min(w, h); for a diamond it is how far the rounding reaches along
/// each edge, as a share of the edge's length. Absent = the look shapes had before the setting existed: rects
/// keep min(0.08 * min(w, h), 12 * strokeWidth), notes 0.04 * min(w, h), diamonds sharp corners.
enum Corners {
    /// The largest share.
    static let maxCornerRadius = 0.5

    /// Element types (and tools: they share the names) that take a corner radius.
    static func takesCornerRadius(_ type: String) -> Bool { type == "rect" || type == "diamond" || type == "note" }
    static func takesCornerRadius(_ type: ElementType) -> Bool { type == .rect || type == .diamond || type == .note }
    static func takesCornerRadius(_ kind: ShapeKind) -> Bool { kind != .ellipse }
    static func takesCornerRadius(_ tool: ToolId) -> Bool { tool == .rect || tool == .diamond || tool == .note }

    /// A usable cornerRadius: a finite number clamped to 0..maxCornerRadius, else nil.
    static func cornerRadiusValue(_ v: Double?) -> Double? {
        guard let v, v.isFinite else { return nil }
        return min(maxCornerRadius, max(0, v))
    }

    /// The same from untrusted JSON.
    static func cornerRadiusValue(_ v: JSONValue?) -> Double? {
        guard case .number(let n)? = v else { return nil }
        return cornerRadiusValue(n)
    }

    private static func finite(_ n: Double) -> Double { n.isFinite ? n : 0 }

    /// The share a shape without cornerRadius looks closest to (rects: the usual case, before the stroke cap).
    static func defaultCornerShare(_ kind: ShapeKind) -> Double { kind == .rect ? 0.08 : kind == .note ? 0.04 : 0 }

    /// World corner radius of a rect / note box, before it is limited to half of each side.
    static func boxCornerRadius(_ kind: ShapeKind, _ w: Double, _ h: Double, _ style: Style) -> Double {
        let m = min(finite(w), finite(h))
        if let share = cornerRadiusValue(style.cornerRadius) { return share * m }
        if kind == .note { return m * 0.04 }
        let sw = finite(style.strokeWidth)
        return sw > 0 ? min(m * 0.08, 12 * sw) : m * 0.08
    }

    /// The share the element is drawn with (what the style panel's slider shows); 0 for other types.
    static func cornerShare(_ el: WBElement) -> Double {
        guard let kind = el.shapeKind, takesCornerRadius(kind) else { return 0 }
        if let share = cornerRadiusValue(el.style.cornerRadius) { return share }
        if kind == .diamond { return 0 }
        let m = min(finite(el.w), finite(el.h))
        if !(m > 0) { return defaultCornerShare(kind) }
        return min(maxCornerRadius, boxCornerRadius(kind, el.w, el.h, el.style) / m)
    }

    /// One rounded diamond corner in element-local coordinates: an arc of radius r about (cx, cy) from angle
    /// `from` to `to` (to > from).
    struct Fillet: Equatable, Sendable {
        let cx: Double
        let cy: Double
        let r: Double
        let from: Double
        let to: Double
    }

    /// The four rounded corners of a w x h diamond (top, right, bottom, left: the drawing order, clockwise on
    /// screen), or nil when it has sharp corners (share 0, an empty box, or numbers that do not work out).
    static func diamondFillets(_ w: Double, _ h: Double, _ share: Double) -> [Fillet]? {
        let s = cornerRadiusValue(share) ?? 0
        if !(s > 0) || !(w > 0) || !(h > 0) { return nil }
        let vs = [Point(w / 2, 0), Point(w, h / 2), Point(w / 2, h), Point(0, h / 2)]
        var out: [Fillet] = []
        out.reserveCapacity(4)
        for i in 0..<4 {
            let v = vs[i]
            let p = vs[(i + 3) % 4]
            let n = vs[(i + 1) % 4]
            let e1 = hypot(p.x - v.x, p.y - v.y)
            let e2 = hypot(n.x - v.x, n.y - v.y)
            let u1x = (p.x - v.x) / e1
            let u1y = (p.y - v.y) / e1
            let u2x = (n.x - v.x) / e2
            let u2y = (n.y - v.y) / e2
            let d = s * min(e1, e2)
            // Half the angle at the vertex, and the bisector pointing inside.
            let half = acos(max(-1, min(1, u1x * u2x + u1y * u2y))) / 2
            let bl = hypot(u1x + u2x, u1y + u2y)
            let r = d * tan(half)
            let reach = d / cos(half)
            let cx = v.x + ((u1x + u2x) / bl) * reach
            let cy = v.y + ((u1y + u2y) / bl) * reach
            let from = atan2(v.y + u1y * d - cy, v.x + u1x * d - cx)
            let to = from + (Double.pi - 2 * half)
            if !(r.isFinite && cx.isFinite && cy.isFinite && from.isFinite && to.isFinite) || !(r > 0) { return nil }
            out.append(Fillet(cx: cx, cy: cy, r: r, from: from, to: to))
        }
        return out
    }

    /// 1 - cos 45°: how far a quarter circle of radius 1 is from its box corner along the diagonal, per side.
    private static let diagonalInset = 1 - 0.5.squareRoot()

    /// Extra room on each side of a shape label (added to labelPadding) so the text keeps clear of rounded
    /// corners: the inset of the corner arc at 45° for rects and notes, how far the rounded side corner pulls
    /// in for diamonds. 0 when cornerRadius is absent (labels keep the width they always had).
    static func labelInset(_ el: WBElement) -> Double { labelInset(el.data) }

    static func labelInset(_ el: ElementData) -> Double {
        guard case .shape(let kind, _) = el.content, takesCornerRadius(kind),
            let share = cornerRadiusValue(el.style.cornerRadius)
        else { return 0 }
        let w = finite(el.w)
        let h = finite(el.h)
        if !(w > 0) || !(h > 0) { return 0 }
        if kind == .diamond {
            let e = hypot(w, h) / 2
            let d = share * e
            let sinA = h / (2 * e)
            let cosA = w / (2 * e)
            let inset = (d * (1 - sinA)) / cosA
            return inset.isFinite && inset > 0 ? min(inset, w / 2) : 0
        }
        let r = min(boxCornerRadius(kind, w, h, el.style), w / 2, h / 2)
        return r > 0 ? diagonalInset * r : 0
    }
}
