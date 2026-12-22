import Foundation

// src/core/elements.ts: moving, rotating, resizing and re-measuring.
extension Elements {
    static func translateElement(_ el: WBElement, _ dx: Double, _ dy: Double) -> WBElement {
        let ddx = finite(dx)
        let ddy = finite(dy)
        if ddx == 0 && ddy == 0 { return el }
        return el.with {
            $0.x += ddx
            $0.y += ddy
        }
    }

    /// Rotate elements by `delta` radians around the world `pivot`.
    /// Box-like elements and paths: centre moves around the pivot, rotation += delta.
    /// Lines: points are rotated, bounding box recomputed, rotation stays 0.
    static func rotateElements(_ originals: [WBElement], _ pivot: Point, _ delta: Double) -> [WBElement] {
        if !delta.isFinite || delta == 0 || !pivot.x.isFinite || !pivot.y.isFinite { return originals }
        return originals.map { el in
            if el.type == .line {
                return lineFromWorld(el, worldPoints(el).map { Geometry.rotatePoint($0, pivot, delta) })
            }
            let c = Geometry.rotatePoint(elementCenter(el), pivot, delta)
            return el.with {
                $0.x = c.x - el.w / 2
                $0.y = c.y - el.h / 2
                $0.rotation = Geometry.normalizeAngle(el.rotation + delta)
            }
        }
    }

    /// Local direction of a resize handle (-1/0/1 per axis), or nil for non-resize handles.
    static func handleDirection(_ handle: HandleId) -> (x: Double, y: Double)? {
        switch handle {
        case .nw: return (-1, -1)
        case .n: return (0, -1)
        case .ne: return (1, -1)
        case .e: return (1, 0)
        case .se: return (1, 1)
        case .s: return (0, 1)
        case .sw: return (-1, 1)
        case .w: return (-1, 0)
        case .rotate, .start, .end, .mid: return nil
        }
    }

    private static func sgn(_ n: Double) -> Double { n < 0 ? -1 : 1 }

    /// Resize by dragging a frame handle ('nw' | 'n' | ... | 'w') to the world
    /// `pointer` position. `originals` and `frame` are the state at drag start.
    /// The handle opposite the dragged one stays fixed (or the centre if `fromCenter`).
    /// Dragging past the anchor flips the content. `keepAspect`: Shift; `fromCenter`: Option.
    ///
    /// Single element: `frame` is its own oriented box; the resize happens in the
    /// element's rotated frame so a rotated rect stays a rect.
    ///   - rect/ellipse/diamond/note/image/file: box changes.
    ///   - text: uniform scale only; fontSize scales with it; w/h are re-measured.
    ///   - path/line: points are scaled with the box.
    /// Multiple elements: frame.rotation is 0 and the scale is always uniform
    /// (keepAspect forced); every element's position, size, points, strokeWidth and
    /// fontSize scale by the same factor about the anchor.
    ///
    /// Returns the resized elements in the same order as `originals`, plus the new frame.
    static func resizeElements(
        _ originals: [WBElement], _ frame: SelectionFrame, _ handle: HandleId, _ pointer: Point,
        keepAspect: Bool = false, fromCenter: Bool = false
    ) -> (elements: [WBElement], frame: SelectionFrame) {
        guard let (hx, hy) = handleDirection(handle), !originals.isEmpty, pointer.x.isFinite, pointer.y.isFinite else {
            return (originals, frame)
        }
        let fc = Point(frame.cx, frame.cy)
        let rot = frame.rotation
        let hw = frame.w / 2
        let hh = frame.h / 2

        // Everything below is in frame-local coordinates relative to the frame centre.
        let lp = Geometry.rotatePoint(pointer, fc, -rot)
        let px = lp.x - fc.x
        let py = lp.y - fc.y
        let ax = fromCenter ? 0 : -hx * hw
        let ay = fromCenter ? 0 : -hy * hh

        // Per-axis scale about the anchor. A zero-extent axis cannot be scaled: keep it (s = 1).
        func axisScale(_ h: Double, _ half: Double, _ a: Double, _ p: Double) -> Double? {
            if h == 0 { return nil }
            let orig = h * half - a
            if orig == 0 { return nil }
            let s = (p - a) / orig
            return s.isFinite ? s : nil
        }
        let rawX = axisScale(hx, hw, ax, px)
        let rawY = axisScale(hy, hh, ay, py)

        let single = originals.count == 1 ? originals[0] : nil
        let uniform = single == nil || single?.type == .text || keepAspect
        var sx = rawX ?? 1
        var sy = rawY ?? 1
        if uniform {
            let m: Double
            switch (rawX, rawY) {
            case (let x?, let y?): m = max(abs(x), abs(y))
            case (let x?, nil): m = abs(x)
            case (nil, let y?): m = abs(y)
            case (nil, nil): m = 1
            }
            // Each dragged axis keeps its own sign (flip); an undragged axis scales about its centre.
            sx = rawX.map { sgn($0) * m } ?? m
            sy = rawY.map { sgn($0) * m } ?? m
        }

        // New frame box (local, relative to the old centre).
        let x1 = ax + sx * (-hw - ax)
        let x2 = ax + sx * (hw - ax)
        let y1 = ay + sy * (-hh - ay)
        let y2 = ay + sy * (hh - ay)
        let minX = min(x1, x2)
        let minY = min(y1, y2)
        let newW = abs(x2 - x1)
        let newH = abs(y2 - y1)
        func localToWorld(_ x: Double, _ y: Double) -> Point { Geometry.rotatePoint(Point(fc.x + x, fc.y + y), fc, rot) }
        let newCenter = localToWorld(minX + newW / 2, minY + newH / 2)
        let newFrame = SelectionFrame(cx: newCenter.x, cy: newCenter.y, w: newW, h: newH, rotation: rot)

        if let single, single.type == .text {
            let m = abs(sx)
            let scaled = relayout(single.with { $0.style = scaleStyle(single.style, m) })
            // Keep the anchor at the same relative spot of the re-measured box (text is never mirrored).
            let fx = fromCenter || hx == 0 ? 0.5 : (1 - hx * sgn(sx)) / 2
            let fy = fromCenter || hy == 0 ? 0.5 : (1 - hy * sgn(sy)) / 2
            let cxL = ax - fx * scaled.w + scaled.w / 2
            let cyL = ay - fy * scaled.h + scaled.h / 2
            let c = localToWorld(cxL, cyL)
            let el = scaled.with {
                $0.x = c.x - scaled.w / 2
                $0.y = c.y - scaled.h / 2
                $0.rotation = single.rotation
            }
            return ([el], SelectionFrame(cx: c.x, cy: c.y, w: el.w, h: el.h, rotation: rot))
        }

        if let single {
            // The element's own box is the frame; map its local points straight through.
            let dc = Geometry.rotatePoint(elementCenter(single), fc, -rot)
            let offX = dc.x - fc.x - single.w / 2
            let offY = dc.y - fc.y - single.h / 2
            let el = single.with {
                $0.x = newCenter.x - newW / 2
                $0.y = newCenter.y - newH / 2
                $0.w = newW
                $0.h = newH
                if var pts = single.points {
                    var i = 0
                    while i + 1 < pts.count {
                        pts[i] = ax + sx * (offX + pts[i] - ax) - minX
                        pts[i + 1] = ay + sy * (offY + pts[i + 1] - ay) - minY
                        i += 2
                    }
                    $0.points = pts
                }
            }
            return ([relayout(el)], newFrame)
        }

        // Multi-selection: uniform |s| (sx and sy may differ only in sign).
        let m = abs(sx)
        let flipX = sx < 0
        let flipY = sy < 0
        let oneFlip = flipX != flipY
        let elements = originals.map { orig -> WBElement in
            if orig.type == .line {
                let pts = worldPoints(orig).map { p -> Point in
                    let q = Geometry.rotatePoint(p, fc, -rot)
                    return localToWorld(ax + sx * (q.x - fc.x - ax), ay + sy * (q.y - fc.y - ay))
                }
                return lineFromWorld(orig, pts, scaleStyle(orig.style, m))
            }
            let q = Geometry.rotatePoint(elementCenter(orig), fc, -rot)
            let c = localToWorld(ax + sx * (q.x - fc.x - ax), ay + sy * (q.y - fc.y - ay))
            let w = orig.w * m
            let h = orig.h * m
            // Mirroring a rotated box: reflect its rotation relative to the frame (2*rot - r).
            // A double flip is a half turn, absorbed by mirroring the local points both ways.
            let rotation = oneFlip ? Geometry.normalizeAngle(2 * rot - orig.rotation) : orig.rotation
            let moved = orig.with {
                $0.x = c.x - w / 2
                $0.y = c.y - h / 2
                $0.w = w
                $0.h = h
                $0.rotation = rotation
                $0.style = scaleStyle(orig.style, m)
                guard orig.type == .path, var pts = orig.points else { return }
                // Express the frame flip in the path's own axes: rotated by (r - rot) relative to the frame.
                let relRot = orig.rotation - rot
                let origin = Point(0, 0)
                var i = 0
                while i + 1 < pts.count {
                    var l = Point(pts[i] - orig.w / 2, pts[i + 1] - orig.h / 2)
                    if flipX || flipY {
                        // Rotate into frame axes, mirror, rotate back with the reflected rotation.
                        let fp = Geometry.rotatePoint(l, origin, relRot)
                        l = Geometry.rotatePoint(Point(flipX ? -fp.x : fp.x, flipY ? -fp.y : fp.y), origin, -(rotation - rot))
                    }
                    pts[i] = l.x * m + w / 2
                    pts[i + 1] = l.y * m + h / 2
                    i += 2
                }
                $0.points = pts
            }
            return orig.type == .path ? moved : relayout(moved)
        }
        return (elements, newFrame)
    }

    private static func scaleStyle(_ style: Style, _ m: Double) -> Style {
        var s = style
        s.strokeWidth *= m
        s.fontSize *= m
        return s
    }

    /// Move one end (.start, .end) or the bend point (.mid) of a line to a world
    /// position. Dragging .mid on a straight line turns it into a curve; if the mid
    /// point ends up (nearly) on the straight chord -- within `straightenTolerance`
    /// world units -- the line becomes straight again. Recomputes the bounding box.
    static func moveLinePoint(_ el: WBElement, _ which: HandleId, _ world: Point, _ straightenTolerance: Double) -> WBElement {
        if !world.x.isFinite || !world.y.isFinite { return el }
        let (start, end, mid) = lineEnds(el)
        if which == .start { return lineFromWorld(el, mid.map { [world, $0, end] } ?? [world, end]) }
        if which == .end { return lineFromWorld(el, mid.map { [start, $0, world] } ?? [start, world]) }
        let tol = max(0, finite(straightenTolerance))
        if Geometry.distanceToSegment(world, start, end) <= tol { return lineFromWorld(el, [start, end]) }
        return lineFromWorld(el, [start, world, end])
    }

    /// Keep the world position of the unrotated box's top-left corner while w/h change.
    private static func resizeKeepingTopLeft(_ el: WBElement, _ w: Double, _ h: Double) -> WBElement {
        if w == el.w && h == el.h { return el }
        if el.rotation == 0 || el.rotation.isNaN {
            return el.with {
                $0.w = w
                $0.h = h
            }
        }
        let tl = toWorld(el, Point(0, 0))
        // New centre = top-left + rotated half-size vector.
        let c = Geometry.rotatePoint(Point(tl.x + w / 2, tl.y + h / 2), tl, el.rotation)
        return el.with {
            $0.w = w
            $0.h = h
            $0.x = c.x - w / 2
            $0.y = c.y - h / 2
        }
    }

    /// Recompute derived size after text or font changes:
    ///  - text: w/h = layout size; the world position of the box's top-left corner
    ///    (after rotation) stays put, so rotated text does not drift as it grows.
    ///  - note: h grows (never shrinks below its current h) to fit the wrapped label + padding.
    ///  - others: returned unchanged.
    static func relayout(_ el: WBElement) -> WBElement {
        switch el.content {
        case .text(let text):
            let layout = TextMetrics.layoutText(text, el.style, nil)
            return resizeKeepingTopLeft(el, layout.width, layout.height)
        case .shape(.note, let text):
            if text.isEmpty { return el }
            let pad = TextMetrics.labelPadding(el.style)
            // Rounded corners narrow the label (labelInset), and growing taller can round them more: a few rounds settle it.
            var cur = el
            for _ in 0..<4 {
                let layout = TextMetrics.layoutText(text, el.style, max(0, cur.w - 2 * (pad + Corners.labelInset(cur))), shrink: true)
                let needed = layout.height + 2 * pad
                if !(needed > cur.h) { break }
                cur = resizeKeepingTopLeft(cur, cur.w, needed)
                if el.style.cornerRadius == nil { break }
            }
            return cur
        default:
            return el
        }
    }
}
