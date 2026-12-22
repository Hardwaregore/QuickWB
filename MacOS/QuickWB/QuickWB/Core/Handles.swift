import Foundation

/// src/core/handles.ts: selection frame + handle geometry shared by the select tool (hit-testing) and the board (drawing).
enum Handles {
    /// Distance in screen points between the frame's top edge and the rotate handle.
    static let rotateHandleOffset = 24.0
    /// Screen radius within which a handle is grabbed.
    static let handleHitRadius = 10.0
    /// Below this many screen points on a side, the edge handles of that axis are hidden.
    private static let minEdgeHandlePx = 40.0
    /// Below this many screen points on a side, the corner handles' grab circles cover
    /// most of the frame across that side (2 * handleHitRadius plus a margin).
    static let smallFramePx = 2 * handleHitRadius + 8

    private static let resizeHandles: [HandleId] = [.nw, .n, .ne, .e, .se, .s, .sw, .w]

    /// Frame for a selection:
    ///  - none: nil
    ///  - one element: its own oriented box (so handles follow its rotation)
    ///  - several: the axis-aligned union of elementAABB, rotation 0
    static func selectionFrame(_ els: some Collection<WBElement>) -> SelectionFrame? {
        if els.count == 1, let el = els.first {
            let c = Elements.elementCenter(el)
            return SelectionFrame(cx: c.x, cy: c.y, w: el.w, h: el.h, rotation: el.rotation)
        }
        guard let r = Elements.elementsAABB(els) else { return nil }
        return SelectionFrame(cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, rotation: 0)
    }

    /// World point at frame-local offset (dx, dy) from the centre.
    private static func framePoint(_ frame: SelectionFrame, _ dx: Double, _ dy: Double) -> Point {
        let c = Point(frame.cx, frame.cy)
        return Geometry.rotatePoint(Point(c.x + dx, c.y + dy), c, frame.rotation)
    }

    /// The 4 world corners of a frame: nw, ne, se, sw.
    static func frameCorners(_ frame: SelectionFrame) -> [Point] {
        let hw = frame.w / 2
        let hh = frame.h / 2
        return [framePoint(frame, -hw, -hh), framePoint(frame, hw, -hh), framePoint(frame, hw, hh), framePoint(frame, -hw, hh)]
    }

    /// Axis-aligned world bounds of a frame.
    static func frameAABB(_ frame: SelectionFrame) -> Rect {
        Geometry.boundsOfPoints(frameCorners(frame)) ?? Rect(x: frame.cx, y: frame.cy, w: 0, h: 0)
    }

    private static let axisCursors: [CursorKind] = [.ewResize, .nwseResize, .nsResize, .neswResize]

    /// Resize cursor for a handle whose outward direction (screen, y-down) is (dx, dy).
    private static func resizeCursor(_ dx: Double, _ dy: Double, _ rotation: Double) -> CursorKind {
        let angle = atan2(dy, dx) + (rotation.isFinite ? rotation : 0)
        let deg = (((angle * 180) / Double.pi).truncatingRemainder(dividingBy: 180) + 180).truncatingRemainder(dividingBy: 180)
        return axisCursors[Int(Geometry.jsRound(deg / 45)) % 4]
    }

    /// Resize + rotate handles for a frame, in screen space.
    /// Returns the 8 resize handles and 'rotate' (placed rotateHandleOffset
    /// outside the top edge centre, following the frame rotation). Omitted:
    ///  - the edge handles ('n','e','s','w') along a side shorter than 40 points on
    ///    screen, so the corners stay usable;
    ///  - edge handles that would only resize a zero extent ('n'/'s' of a
    ///    zero-height frame, 'e'/'w' of a zero-width one): they do nothing and sit
    ///    on the element, in the way of moving it;
    ///  - all resize handles when the whole frame is under handleHitRadius on
    ///    screen (e.g. a pen dot): they would cover the element.
    /// Cursors account for rotation.
    static func frameHandles(_ frame: SelectionFrame, _ camera: Camera) -> [Handle] {
        let sw = frame.w * camera.z
        let sh = frame.h * camera.z
        var handles: [Handle] = []
        if max(sw, sh) >= handleHitRadius {
            for id in resizeHandles {
                guard let (hx, hy) = Elements.handleDirection(id) else { continue }
                // n/s sit on the horizontal edges (crowd the corners when the frame is narrow), e/w on the vertical ones.
                if hx == 0 && (sw < minEdgeHandlePx || frame.h == 0) { continue }
                if hy == 0 && (sh < minEdgeHandlePx || frame.w == 0) { continue }
                let s = CameraMath.worldToScreen(camera, framePoint(frame, (hx * frame.w) / 2, (hy * frame.h) / 2))
                handles.append(Handle(id: id, x: s.x, y: s.y, cursor: resizeCursor(hx, hy, frame.rotation)))
            }
        }
        let top = CameraMath.worldToScreen(camera, framePoint(frame, 0, -frame.h / 2))
        let off = Geometry.rotatePoint(Point(0, -rotateHandleOffset), Point(0, 0), frame.rotation)
        handles.append(Handle(id: .rotate, x: top.x + off.x, y: top.y + off.y, cursor: .grab))
        return handles
    }

    /// True when a side of the frame is under smallFramePx on screen, so its
    /// resize handles cover much of it. The select tool then lets a press on the
    /// selection's body win over a resize handle, so small elements are moved
    /// rather than resized; handles stay grabbable from outside.
    static func isSmallFrame(_ frame: SelectionFrame, _ camera: Camera) -> Bool {
        min(frame.w * camera.z, frame.h * camera.z) < smallFramePx
    }

    /// Below this many screen points of length (start -> bend point -> end), the grab
    /// circles of a line's three handles would cover the whole line (two radii per
    /// gap, plus a margin), so a press anywhere on it would bend it or move an end.
    static let smallLinePx = 4 * handleHitRadius + 8

    private static func bendPoint(_ ends: (start: Point, end: Point, mid: Point?)) -> Point {
        ends.mid ?? Point((ends.start.x + ends.end.x) / 2, (ends.start.y + ends.end.y) / 2)
    }

    /// On-screen length of a line through its bend point.
    private static func lineScreenLength(_ line: WBElement, _ camera: Camera) -> Double {
        let ends = Elements.lineEnds(line)
        let m = bendPoint(ends)
        return (Geometry.distance(ends.start, m) + Geometry.distance(m, ends.end)) * camera.z
    }

    /// Handles of a single selected line: start, end and the bend point ('mid',
    /// on the curve or the midpoint of a straight line). End points show a
    /// crosshair cursor and the bend point a pointer, so hover tells them apart
    /// from the move cursor of the line body. A line shorter than smallLinePx on
    /// screen has no bend handle (zoom in to bend it), and its end handles are
    /// grabbed within lineHandleRadius only, so the middle of the line drags it.
    static func lineHandles(_ line: WBElement, _ camera: Camera) -> [Handle] {
        let ends = Elements.lineEnds(line)
        let s = CameraMath.worldToScreen(camera, ends.start)
        let e = CameraMath.worldToScreen(camera, ends.end)
        var handles = [
            Handle(id: .start, x: s.x, y: s.y, cursor: .crosshair), Handle(id: .end, x: e.x, y: e.y, cursor: .crosshair),
        ]
        if lineScreenLength(line, camera) >= smallLinePx {
            let m = CameraMath.worldToScreen(camera, bendPoint(ends))
            handles.append(Handle(id: .mid, x: m.x, y: m.y, cursor: .pointer))
        }
        return handles
    }

    /// Grab radius (screen) of a line's handles: handleHitRadius, or a
    /// quarter of the on-screen length for a line shorter than smallLinePx.
    static func lineHandleRadius(_ line: WBElement, _ camera: Camera) -> Double {
        let len = lineScreenLength(line, camera)
        return len >= smallLinePx || !len.isFinite ? handleHitRadius : min(handleHitRadius, len / 4)
    }

    /// Closest handle within `radius` of the screen point, or nil.
    static func hitHandle(_ handles: [Handle], _ screen: Point, _ radius: Double = handleHitRadius) -> Handle? {
        var best: Handle?
        var bestD = Double.infinity
        for h in handles {
            let d = hypot(h.x - screen.x, h.y - screen.y)
            if d <= radius && d < bestD {
                best = h
                bestD = d
            }
        }
        return best
    }

    /// Handles for a crop rectangle (world rect): the 8 resize handles only, with
    /// plain resize cursors. Edge handles are never omitted.
    static func cropHandles(_ crop: Rect, _ camera: Camera) -> [Handle] {
        resizeHandles.compactMap { id in
            guard let (hx, hy) = Elements.handleDirection(id) else { return nil }
            let s = CameraMath.worldToScreen(camera, Point(crop.x + ((hx + 1) / 2) * crop.w, crop.y + ((hy + 1) / 2) * crop.h))
            return Handle(id: id, x: s.x, y: s.y, cursor: resizeCursor(hx, hy, 0))
        }
    }

    /// Resize a crop rect by dragging `handle` to the world `pointer`. The opposite
    /// side stays fixed; dragging past it flips (result is always normalised with
    /// w, h >= 0).
    static func resizeCrop(_ crop: Rect, _ handle: HandleId, _ pointer: Point) -> Rect {
        guard let (hx, hy) = Elements.handleDirection(handle), pointer.x.isFinite, pointer.y.isFinite else { return crop }
        var x1 = crop.x
        var x2 = crop.x + crop.w
        var y1 = crop.y
        var y2 = crop.y + crop.h
        if hx < 0 { x1 = pointer.x }
        if hx > 0 { x2 = pointer.x }
        if hy < 0 { y1 = pointer.y }
        if hy > 0 { y2 = pointer.y }
        return Geometry.rectFromPoints(Point(x1, y1), Point(x2, y2))
    }
}
