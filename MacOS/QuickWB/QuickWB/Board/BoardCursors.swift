import AppKit

/// Which pointer to show: the web's cursor, and on a Mac also the angle it stands at.
struct BoardCursor: Equatable, Sendable {
    var kind: CursorKind
    /// Radians. For resize cursors the way the arrows point, for a rotating one how far the frame is turned.
    var angle: Double?
    /// The rotate handle (the web shows a hand there).
    var rotates = false

    init(_ kind: CursorKind) { self.kind = kind }

    /// The cursor of a selection or crop handle on a frame turned by `rotation`.
    init(_ handle: Handle, rotation: Double) {
        kind = handle.cursor
        if handle.id == .rotate {
            rotates = true
            angle = rotation
        } else if let dir = Elements.handleDirection(handle.id) {
            angle = atan2(dir.y, dir.x) + rotation
        }
    }

    static func rotate(_ angle: Double, active: Bool) -> BoardCursor {
        var c = BoardCursor(active ? .grabbing : .grab)
        c.rotates = true
        c.angle = angle
        return c
    }

    @MainActor var nsCursor: NSCursor {
        if rotates { return CursorArt.rotate(angle ?? 0) }
        switch kind {
        case .default: return .arrow
        case .crosshair: return .crosshair
        case .grab: return .openHand
        case .grabbing: return .closedHand
        case .text: return .iBeam
        case .move: return CursorArt.move
        case .pointer: return .pointingHand
        case .eraser: return CursorArt.eraser
        case .ewResize: return CursorArt.resize(angle ?? 0)
        case .nwseResize: return CursorArt.resize(angle ?? .pi / 4)
        case .nsResize: return CursorArt.resize(angle ?? .pi / 2)
        case .neswResize: return CursorArt.resize(angle ?? 3 * .pi / 4)
        }
    }
}

/// Cursors macOS has no public picture of, drawn as it draws its own: black with a white rim.
@MainActor enum CursorArt {
    private static var made: [Int: NSCursor] = [:]

    private static func cursor(_ key: Int, _ size: CGFloat = 24, _ draw: @escaping (CGContext) -> Void) -> NSCursor {
        if let known = made[key] { return known }
        // Drawn again for every scale the pointer is shown at.
        let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { _ in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            cg.translateBy(x: size / 2, y: size / 2)
            SeeThrough.begin()
            draw(cg)
            SeeThrough.end()
            return true
        }
        let cursor = NSCursor(image: image, hotSpot: NSPoint(x: size / 2, y: size / 2))
        made[key] = cursor
        return cursor
    }

    private static func rimmed(_ cg: CGContext, _ path: CGPath) {
        cg.setLineJoin(.round)
        cg.setShadow(offset: CGSize(width: 0, height: -0.5), blur: 1, color: CGColor(gray: 0, alpha: 0.35))
        cg.addPath(path)
        cg.setStrokeColor(.white)
        cg.setLineWidth(2)
        cg.strokePath()
        cg.setShadow(offset: .zero, blur: 0, color: nil)
        cg.addPath(path)
        cg.setFillColor(.black)
        cg.fillPath()
    }

    /// An arrow with two heads along the x axis.
    private static func doubleArrow(_ reach: CGFloat) -> CGPath {
        let head: CGFloat = 4.5
        let half: CGFloat = 0.9
        let p = CGMutablePath()
        p.addLines(between: [
            CGPoint(x: -reach, y: 0), CGPoint(x: -reach + head, y: -head), CGPoint(x: -reach + head, y: -half), CGPoint(x: reach - head, y: -half),
            CGPoint(x: reach - head, y: -head), CGPoint(x: reach, y: 0), CGPoint(x: reach - head, y: head), CGPoint(x: reach - head, y: half),
            CGPoint(x: -reach + head, y: half), CGPoint(x: -reach + head, y: head),
        ])
        p.closeSubpath()
        return p
    }

    static let eraser = cursor(1, 18) { cg in
        let circle = CGRect(x: -7, y: -7, width: 14, height: 14)
        cg.setFillColor(CGColor(gray: 1, alpha: 0.6))
        cg.fillEllipse(in: circle)
        cg.setStrokeColor(CGColor(srgbRed: 27 / 255, green: 27 / 255, blue: 31 / 255, alpha: 1))
        cg.setLineWidth(1.5)
        cg.strokeEllipse(in: circle)
    }

    static let move = cursor(2) { cg in
        let line = doubleArrow(9.5)
        var turn = CGAffineTransform(rotationAngle: .pi / 2)
        let cross = line.copy(using: &turn).map { line.union($0) } ?? line
        rimmed(cg, cross)
    }

    /// Two-headed arrow at an angle, in steps of 5 degrees.
    static func resize(_ angle: Double) -> NSCursor {
        let step = steps(angle, 180)
        return cursor(1000 + step) { cg in
            cg.rotate(by: CGFloat(step * 5) * .pi / 180)
            rimmed(cg, doubleArrow(9))
        }
    }

    /// A bent arrow over the top of the frame, turned with it.
    static func rotate(_ angle: Double) -> NSCursor {
        let step = steps(angle, 360)
        return cursor(2000 + step) { cg in
            cg.rotate(by: CGFloat(step * 5) * .pi / 180)
            let r: CGFloat = 10.5
            let center = CGPoint(x: 0, y: 6)
            let spread: CGFloat = 0.72
            let arc = CGMutablePath()
            arc.addArc(center: center, radius: r, startAngle: -.pi / 2 - spread, endAngle: -.pi / 2 + spread, clockwise: false)
            var shape = arc.copy(strokingWithWidth: 1.9, lineCap: .butt, lineJoin: .round, miterLimit: 1)
            for side in [-1.0, 1.0] as [CGFloat] {
                let a = -.pi / 2 + side * spread
                let at = CGPoint(x: center.x + r * cos(a), y: center.y + r * sin(a))
                // Along the arc, away from its middle.
                let t = CGPoint(x: -sin(a) * side, y: cos(a) * side)
                let n = CGPoint(x: cos(a), y: sin(a))
                let head = CGMutablePath()
                head.addLines(between: [
                    CGPoint(x: at.x + t.x * 4.6, y: at.y + t.y * 4.6), CGPoint(x: at.x + n.x * 4.2 - t.x * 0.8, y: at.y + n.y * 4.2 - t.y * 0.8),
                    CGPoint(x: at.x - n.x * 4.2 - t.x * 0.8, y: at.y - n.y * 4.2 - t.y * 0.8),
                ])
                head.closeSubpath()
                shape = shape.union(head)
            }
            rimmed(cg, shape)
        }
    }

    private static func steps(_ angle: Double, _ turn: Double) -> Int {
        guard angle.isFinite else { return 0 }
        let degrees = (angle * 180 / .pi).truncatingRemainder(dividingBy: turn)
        return Int(((degrees < 0 ? degrees + turn : degrees) / 5).rounded()) % Int(turn / 5)
    }
}
