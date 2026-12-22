import Foundation

// src/core/elements.ts: bounds, outlines and hit-testing.
extension Elements {
    /// World centre of the element's box.
    static func elementCenter(_ el: WBElement) -> Point { Point(el.x + el.w / 2, el.y + el.h / 2) }

    /// Element-local coordinates -> world, with the rotation worked out once.
    struct LocalFrame {
        private let x: Double
        private let y: Double
        private let cx: Double
        private let cy: Double
        private let c: Double
        private let s: Double
        private let turned: Bool

        init(_ el: WBElement) {
            let r = el.rotation
            x = el.x
            y = el.y
            cx = el.x + el.w / 2
            cy = el.y + el.h / 2
            turned = r != 0 && !r.isNaN
            c = turned ? cos(r) : 1
            s = turned ? sin(r) : 0
        }

        @inline(__always) func world(_ lx: Double, _ ly: Double) -> Point {
            let px = x + lx
            let py = y + ly
            if !turned { return Point(px, py) }
            let dx = px - cx
            let dy = py - cy
            return Point(cx + dx * c - dy * s, cy + dx * s + dy * c)
        }
    }

    /// World point -> element-local coordinates (relative to (x, y), rotation undone).
    static func toLocal(_ el: WBElement, _ world: Point) -> Point {
        let r = el.rotation
        let p = r != 0 && !r.isNaN ? Geometry.rotatePoint(world, elementCenter(el), -r) : world
        return Point(p.x - el.x, p.y - el.y)
    }

    /// Element-local point -> world.
    static func toWorld(_ el: WBElement, _ local: Point) -> Point { LocalFrame(el).world(local.x, local.y) }

    /// The four world corners of the (rotated) box: nw, ne, se, sw.
    static func elementCorners(_ el: WBElement) -> [Point] {
        let f = LocalFrame(el)
        return [f.world(0, 0), f.world(el.w, 0), f.world(el.w, el.h), f.world(0, el.h)]
    }

    /// Axis-aligned world bounds of the rotated box (ignores stroke width).
    static func elementAABB(_ el: WBElement) -> Rect {
        let r = el.rotation
        if r == 0 || r.isNaN { return el.box }
        let f = LocalFrame(el)
        var b = Geometry.BoundsBuilder()
        for (lx, ly) in [(0, 0), (el.w, 0), (el.w, el.h), (0, el.h)] {
            let p = f.world(lx, ly)
            b.add(p.x, p.y)
        }
        return b.rect
    }

    /// Union of elementAABB; nil for an empty list.
    static func elementsAABB(_ els: some Sequence<WBElement>) -> Rect? {
        var r: Rect?
        for el in els {
            let b = elementAABB(el)
            r = r.map { Geometry.unionRects($0, b) } ?? b
        }
        return r
    }

    /// World-space points of a path or line element (rotation applied).
    static func worldPoints(_ el: WBElement) -> [Point] {
        guard let pts = el.points else { return [] }
        let f = LocalFrame(el)
        var out: [Point] = []
        out.reserveCapacity(pts.count / 2)
        var i = 0
        while i + 1 < pts.count {
            out.append(f.world(pts[i], pts[i + 1]))
            i += 2
        }
        return out
    }

    /// Bounds of worldPoints(el) without making them; nil when there are none.
    private static func pointBounds(_ el: WBElement) -> Rect? {
        guard let pts = el.points, pts.count >= 2 else { return nil }
        let f = LocalFrame(el)
        var b = Geometry.BoundsBuilder()
        pts.withUnsafeBufferPointer { pts in
            var i = 0
            while i + 1 < pts.count {
                let p = f.world(pts[i], pts[i + 1])
                b.add(p.x, p.y)
                i += 2
            }
        }
        return b.rect
    }

    /// A line's world endpoints and (if curved) its through-point.
    static func lineEnds(_ el: WBElement) -> (start: Point, end: Point, mid: Point?) {
        let pts = worldPoints(el)
        let start = pts.first ?? Point(el.x, el.y)
        return (start, pts.last ?? start, pts.count >= 3 ? pts[1] : nil)
    }

    private static func halfStroke(_ el: WBElement) -> Double {
        let sw = el.style.strokeWidth
        return sw.isFinite && sw > 0 ? sw / 2 : 0
    }

    /// How far the ink of a stroke reaches from its line at most: half the stroke width, at the widest point of a pen stroke.
    private static func inkHalfWidth(_ el: WBElement) -> Double {
        halfStroke(el) * StrokeWidths.maxFactor(StrokeWidths.drawn(el))
    }

    /// Retains its element, so that its identity stays its own.
    private struct KnownOverflow {
        let el: WBElement
        let generation: Int
        let value: Double
    }

    // Asked for every labelled shape of the board on every frame.
    private static let overflows = BoundedCache<ObjectIdentifier, KnownOverflow>(limit: 50_000)

    /// Shape label overflow: the wrapped label may be taller than the shape.
    private static func labelOverflow(_ el: WBElement) -> Double {
        guard case .shape(let kind, let text) = el.content, !text.isEmpty, kind != .note else { return 0 }
        let generation = TextMetrics.layoutGeneration()
        if let known = overflows[ObjectIdentifier(el)], known.generation == generation { return known.value }
        let pad = TextMetrics.labelPadding(el.style)
        let layout = TextMetrics.layoutText(text, el.style, max(0, el.w - 2 * (pad + Corners.labelInset(el))), shrink: true)
        let value = max(0, (layout.height + 2 * pad - el.h) / 2)
        overflows[ObjectIdentifier(el)] = KnownOverflow(el: el, generation: generation, value: value)
        return value
    }

    /// Conservative world bounds of everything the renderer may paint for the
    /// element: elementAABB grown by half the stroke width (the widest point of a path with widths), arrowheads
    /// (about 4 * strokeWidth around line ends), curve bulge, the note shadow, etc.
    /// Used for culling and for export auto-crop.
    static func renderBounds(_ el: WBElement) -> Rect {
        let hs = halfStroke(el)
        switch el.content {
        case .path:
            return Geometry.expandRect(pointBounds(el) ?? elementAABB(el), max(hs, inkHalfWidth(el)))
        case .line:
            let (start, end, mid) = lineEnds(el)
            // A quadratic Bezier lies inside the triangle of its control points.
            var b = Geometry.BoundsBuilder()
            b.add(start.x, start.y)
            b.add(end.x, end.y)
            if let mid {
                let c = Geometry.curveControlPoint(start, mid, end)
                b.add(c.x, c.y)
            }
            let arrows = el.style.arrowStart != .none || el.style.arrowEnd != .none
            return Geometry.expandRect(b.rect, arrows ? hs * 10 : hs)
        case .shape(.note, _):
            // Soft drop shadow, proportional to the card size.
            return Geometry.expandRect(elementAABB(el), hs + max(el.w, el.h) * 0.08)
        case .text:
            // Glyph overhang (italics, descenders past the line box).
            return Geometry.expandRect(elementAABB(el), hs + finite(el.style.fontSize) * 0.15)
        case .shape:
            let over = labelOverflow(el)
            let b = elementAABB(el)
            return Geometry.expandRect(over > 0 ? Geometry.unionRects(b, Geometry.expandRect(b, over)) : b, hs)
        case .image, .file, .graph:
            return Geometry.expandRect(elementAABB(el), hs)
        }
    }

    /// Union of renderBounds; nil for an empty list.
    static func contentBounds(_ els: some Sequence<WBElement>) -> Rect? {
        var r: Rect?
        for el in els {
            let b = renderBounds(el)
            r = r.map { Geometry.unionRects($0, b) } ?? b
        }
        return r
    }

    /// World-space outline used for hit-testing (ellipses are hit-tested exactly
    /// instead; their polygon is only an approximation).
    ///  - rect/note/image/file/text: the 4 rotated corners (closed).
    ///  - diamond: 4 rotated edge midpoints (closed).
    ///  - ellipse: polygon approximation with `segments` points (default 64, closed).
    ///  - path: its points (open).  - line: the segment, or the curve sampled into
    ///    `segments` pieces (open).
    static func elementOutline(_ el: WBElement, _ segments: Int = 64) -> (points: [Point], closed: Bool) {
        let n = max(3, segments)
        switch el.content {
        case .path:
            return (worldPoints(el), false)
        case .line:
            let (start, end, mid) = lineEnds(el)
            guard let mid else { return ([start, end], false) }
            return ((0...n).map { Geometry.curveThroughPoint(start, mid, end, Double($0) / Double(n)) }, false)
        case .shape(.diamond, _):
            let f = LocalFrame(el)
            return ([f.world(el.w / 2, 0), f.world(el.w, el.h / 2), f.world(el.w / 2, el.h), f.world(0, el.h / 2)], true)
        case .shape(.ellipse, _):
            let f = LocalFrame(el)
            let rx = el.w / 2
            let ry = el.h / 2
            return ((0..<n).map {
                let a = (Double($0) / Double(n)) * Double.pi * 2
                return f.world(rx + rx * cos(a), ry + ry * sin(a))
            }, true)
        case .shape, .text, .image, .file, .graph:
            return (elementCorners(el), true)
        }
    }

    /// Whether the inside of a closed element counts for hit-testing.
    private static func isSolid(_ el: WBElement) -> Bool {
        switch el.content {
        case .shape(.note, _), .image, .file, .text, .graph: return true
        case .shape(_, let text): return el.style.fill != "transparent" || !text.isEmpty
        case .path, .line: return false
        }
    }

    /// Semi-axes of a non-degenerate ellipse plus a mapping from world points into
    /// its centred, unrotated frame; nil for other elements (and for zero-width or
    /// zero-height ellipses, which the polygon outline handles as a segment).
    /// Ellipses are hit-tested analytically: a polygon's chords would stray from
    /// the drawn outline by a fixed fraction of the radius, which is many screen
    /// points once zoomed in.
    private struct EllipseFrame {
        let el: WBElement
        let rx: Double
        let ry: Double

        init?(_ el: WBElement) {
            guard el.shapeKind == .ellipse else { return nil }
            self.el = el
            rx = el.w / 2
            ry = el.h / 2
            if !(rx > 0 && ry > 0 && rx.isFinite && ry.isFinite) { return nil }
        }

        func local(_ world: Point) -> Point {
            let l = toLocal(el, world)
            return Point(l.x - rx, l.y - ry)
        }
    }

    private static func anyEdge(_ outline: (points: [Point], closed: Bool), _ test: (Point, Point) -> Bool) -> Bool {
        let pts = outline.points
        if pts.count == 1 { return test(pts[0], pts[0]) }
        var i = 0
        while i + 1 < pts.count {
            if test(pts[i], pts[i + 1]) { return true }
            i += 1
        }
        return outline.closed && pts.count > 2 && test(pts[pts.count - 1], pts[0])
    }

    /// Cheap AABB pre-check region for a point/segment query.
    private static func nearBounds(_ el: WBElement, _ r: Double) -> Rect {
        let base = el.type == .path || el.type == .line ? renderBounds(el) : elementAABB(el)
        return Geometry.expandRect(base, r + halfStroke(el))
    }

    /// Is the world point inside the element's closed outline, whether or not it
    /// is filled (exact for ellipses)? Always false for paths and lines.
    static func elementContainsPoint(_ el: WBElement, _ world: Point) -> Bool {
        if !world.x.isFinite || !world.y.isFinite || el.type == .path || el.type == .line { return false }
        if let e = EllipseFrame(el) { return Geometry.ellipseLevel(e.local(world), e.rx, e.ry) <= 1 }
        return Geometry.pointInPolygon(world, elementOutline(el).points)
    }

    /// Is the world point on the element? `tolerance` is in world units (callers
    /// pass points / zoom).
    ///  - Closed shapes with a non-transparent fill, notes, images, files, text and
    ///    shapes with a label: anywhere inside the outline counts.
    ///  - Unfilled shapes: only within tolerance + strokeWidth/2 of the outline
    ///    (the exact ellipse for ellipses).
    ///  - Paths / lines: within tolerance + strokeWidth/2 of the stroke (times the largest pen pressure).
    /// Ignores `locked` (hitTestAll filters locked elements).
    static func hitTest(_ el: WBElement, _ world: Point, _ tolerance: Double) -> Bool {
        if !world.x.isFinite || !world.y.isFinite { return false }
        let tol = max(0, finite(tolerance))
        if !Geometry.rectContainsPoint(nearBounds(el, tol), world) { return false }
        let reach = tol + inkHalfWidth(el)
        if let e = EllipseFrame(el) {
            let q = e.local(world)
            if isSolid(el) && Geometry.ellipseLevel(q, e.rx, e.ry) <= 1 { return true }
            return Geometry.distanceToEllipse(q, e.rx, e.ry) <= reach
        }
        let outline = elementOutline(el)
        if outline.closed && isSolid(el) && Geometry.pointInPolygon(world, outline.points) { return true }
        return anyEdge(outline) { Geometry.distanceToSegment(world, $0, $1) <= reach }
    }

    /// Topmost element (last in array order) hit by the point, or nil. Locked
    /// elements are invisible to the pointer and skipped unless
    /// `includeLocked` (the context menu uses that to offer "Unlock").
    static func hitTestAll(
        _ els: some BidirectionalCollection<WBElement>, _ world: Point, _ tolerance: Double, includeLocked: Bool = false
    ) -> WBElement? {
        els.last { ($0.locked && !includeLocked) ? false : hitTest($0, world, tolerance) }
    }

    /// True when the element's geometry intersects the world rect (marquee: touching
    /// selects). Ignores `locked`; the marquee filters locked elements itself.
    static func elementIntersectsRect(_ el: WBElement, _ rect: Rect) -> Bool {
        if !Geometry.rectsIntersect(renderBounds(el), rect) { return false }
        if let e = EllipseFrame(el) {
            let corners = [
                Point(rect.x, rect.y), Point(rect.x + rect.w, rect.y), Point(rect.x + rect.w, rect.y + rect.h),
                Point(rect.x, rect.y + rect.h),
            ].map(e.local)
            let solid = isSolid(el)
            for i in 0..<4 where Geometry.segmentEllipseDistance(corners[i], corners[(i + 1) % 4], e.rx, e.ry, solid) == 0 {
                return true
            }
            // No rect edge touches the ellipse (or, if solid, its inside): the ellipse is
            // either fully inside the rect, or (outline only) the rect is fully inside it.
            if !Geometry.pointInPolygon(Point(0, 0), corners) { return false }
            return solid || corners.contains { Geometry.ellipseLevel($0, e.rx, e.ry) > 1 }
        }
        let outline = elementOutline(el)
        // Covers both "an edge crosses the rect" and "the shape is fully inside the rect".
        if anyEdge(outline, { Geometry.segmentIntersectsRect($0, $1, rect) }) { return true }
        // No edge touches the rect: it is either fully inside the shape or fully outside.
        return outline.closed && isSolid(el) && Geometry.pointInPolygon(Point(rect.x, rect.y), outline.points)
    }

    private static func segmentDistance(_ a1: Point, _ a2: Point, _ b1: Point, _ b2: Point) -> Double {
        if Geometry.segmentsIntersect(a1, a2, b1, b2) { return 0 }
        return min(
            Geometry.distanceToSegment(a1, b1, b2), Geometry.distanceToSegment(a2, b1, b2),
            Geometry.distanceToSegment(b1, a1, a2), Geometry.distanceToSegment(b2, a1, a2))
    }

    /// True when the swept segment a-b (world) touches the element, using the same
    /// rules as hitTest. Ignores `locked` and element type: see isErasable for what
    /// the eraser may remove.
    static func segmentHitsElement(_ el: WBElement, _ a: Point, _ b: Point, _ tolerance: Double) -> Bool {
        if !a.x.isFinite || !a.y.isFinite || !b.x.isFinite || !b.y.isFinite { return false }
        if a == b { return hitTest(el, a, tolerance) }
        let tol = max(0, finite(tolerance))
        if !Geometry.segmentIntersectsRect(a, b, nearBounds(el, tol)) { return false }
        let reach = tol + inkHalfWidth(el)
        if let e = EllipseFrame(el) {
            return Geometry.segmentEllipseDistance(e.local(a), e.local(b), e.rx, e.ry, isSolid(el)) <= reach
        }
        let outline = elementOutline(el)
        if outline.closed && isSolid(el)
            && (Geometry.pointInPolygon(a, outline.points) || Geometry.pointInPolygon(b, outline.points)) {
            return true
        }
        return anyEdge(outline) { segmentDistance(a, b, $0, $1) <= reach }
    }

    /// Whether the eraser may remove the element. The eraser removes DRAWN content
    /// only: never uploaded content or graphs (delete those with Select + Delete, so
    /// annotations on a photo, PDF page or graph can be erased on their own) and
    /// never locked elements.
    static func isErasable(_ el: WBElement) -> Bool {
        !el.locked && el.type != .image && el.type != .file && el.type != .graph
    }
}
