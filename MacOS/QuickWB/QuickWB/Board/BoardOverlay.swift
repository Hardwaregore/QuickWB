import AppKit

/// The light layers over the scene: hover, selection and handles, marquee, eraser trail, solve highlight, crop.
@MainActor final class BoardOverlay {
    static let lineWidth = 1.5
    static let handleSize = 9.0
    /// Wash of the solve tool's highlighted region (the highlighter's yellow).
    static let solveHighlight = "#ffd43b"

    /// Everything the layers are drawn from.
    struct Input {
        var camera: Camera
        var viewport: Viewport
        var ratio: Double
        var theme: ThemeName
        /// The elements the picture under the layers shows.
        var elements: ElementList
        var selection: Set<String>
        var editing: Bool
        var exporting: Bool
        var readOnly: Bool
        var overlay: Overlay
        var crop: Rect?
        var solve: SolveState?
    }

    let layer = CALayer()
    private let hover = CAShapeLayer()
    private let line = CAShapeLayer()
    private let frame = CAShapeLayer()
    private let handles = CAShapeLayer()
    private let marquee = CAShapeLayer()
    private let trail = TrailLayer()
    private let solve = CAShapeLayer()
    private let shade = CAShapeLayer()
    private let crop = CAShapeLayer()
    private let cropHandles = CAShapeLayer()

    init() {
        layer.anchorPoint = .zero
        for l in [hover, line, frame, handles, marquee, trail, solve, shade, crop, cropHandles] {
            l.anchorPoint = .zero
            layer.addSublayer(l)
        }
        for l in [hover, line, frame, handles, marquee, solve, crop, cropHandles] {
            l.fillColor = nil
            l.lineWidth = Self.lineWidth
            l.lineJoin = .round
            l.lineCap = .round
        }
        hover.opacity = 0.6
        line.opacity = 0.5
        line.lineWidth = 1
        for l in [handles, solve, crop, cropHandles] { l.lineJoin = .miter }
        shade.fillRule = .evenOdd
        shade.fillColor = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.45)
    }

    func update(_ s: Input) {
        let colors = ThemeColors.of(s.theme)
        let accent = MathDraw.cssColor(colors.accent)
        for l in [hover, line, frame, handles, marquee, solve, crop, cropHandles] {
            l.strokeColor = accent
            l.contentsScale = s.ratio
        }
        shade.contentsScale = s.ratio
        let white = CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)
        handles.fillColor = white
        cropHandles.fillColor = white

        var hovered: CGPath?
        if let id = s.overlay.hoverId, !s.selection.contains(id), !s.exporting, let el = s.elements.element(id) {
            hovered = Self.stroke(Renderer.elementScreenOutline(el, s.camera, s.viewport))
        }
        show(hover, hovered)
        selection(s)

        if let m = s.overlay.marquee {
            marquee.fillColor = accent?.copy(alpha: 0.08)
            show(marquee, Self.box(m, s))
        } else {
            show(marquee, nil)
        }

        trail.isHidden = s.overlay.eraserTrail?.isEmpty ?? true
        if let points = s.overlay.eraserTrail, !points.isEmpty, let ink = MathDraw.cssColor(colors.ink) {
            trail.show(points.map { CameraMath.worldToScreen(s.camera, $0) }, ink, s.ratio, s.viewport)
        }

        if let region = s.solve, !s.exporting {
            solve.fillColor = MathDraw.cssColor(Self.solveHighlight)?.copy(alpha: s.theme == .dark ? 0.16 : 0.28)
            solve.lineDashPattern = region.phase == .working ? [6, 5] : nil
            show(solve, Self.box(region.rect, s))
        } else {
            show(solve, nil)
        }

        if s.exporting, let rect = s.crop { showCrop(rect, s) } else { for l in [shade, crop, cropHandles] { show(l, nil) } }
    }

    private func show(_ l: CAShapeLayer, _ path: CGPath?) {
        l.isHidden = path == nil
        if path != nil || l.path != nil { l.path = path }
    }

    private func selection(_ s: Input) {
        var outline: CGPath?
        var framed: CGPath?
        var grips: CGPath?
        defer {
            show(line, outline)
            show(frame, framed)
            show(handles, grips)
        }
        if s.exporting || s.editing || s.selection.isEmpty { return }
        let els = Self.selected(s)
        if els.count == 1, els[0].type == .line {
            // (The outlines of several selected elements are part of the picture.)
            outline = Self.stroke(Renderer.elementScreenOutline(els[0], s.camera, s.viewport))
            // A view-only board has nothing to grab.
            if !s.readOnly { grips = Self.grips(Handles.lineHandles(els[0], s.camera), rotation: 0, allRound: true, s.viewport) }
            return
        }
        guard let f = Handles.selectionFrame(els) else { return }
        let corners = Handles.frameCorners(f).map { CameraMath.worldToScreen(s.camera, $0) }
        let path = PathBuilder(PathBuilder.viewBox(s.viewport.w, s.viewport.h, 8), measured: false).polygon(corners.flatMap { [$0.x, $0.y] })
        let all = s.readOnly ? [] : Handles.frameHandles(f, s.camera)
        if let rotate = all.first(where: { $0.id == .rotate }), corners.count == 4 {
            // Stem from the top edge centre to the rotate handle.
            let top = Point((corners[0].x + corners[1].x) / 2, (corners[0].y + corners[1].y) / 2)
            let len = hypot(rotate.x - top.x, rotate.y - top.y)
            if len > 0 {
                let k = (len - Self.handleSize / 2) / len
                path.moveTo(top.x, top.y).lineTo(top.x + (rotate.x - top.x) * k, top.y + (rotate.y - top.y) * k)
            }
        }
        framed = Self.stroke(path)
        grips = Self.grips(all, rotation: f.rotation, allRound: false, s.viewport)
    }

    private static func selected(_ s: Input) -> [WBElement] {
        if s.selection.count > 64 { return s.elements.filter { s.selection.contains($0.id) } }
        // In z-order, as store.selectedElements().
        return s.selection.compactMap { s.elements.byId[$0] }.sorted().map { s.elements[$0] }
    }

    private static func grips(_ handles: [Handle], rotation: Double, allRound: Bool, _ vp: Viewport) -> CGPath? {
        let size = handleSize
        let r = size / 2
        let path = CGMutablePath()
        for h in handles where h.x > -size && h.y > -size && h.x < vp.w + size && h.y < vp.h + size {
            let box = CGRect(x: -r, y: -r, width: size, height: size)
            if allRound || h.id == .rotate {
                path.addEllipse(in: box.offsetBy(dx: h.x, dy: h.y))
            } else {
                path.addRect(box, transform: CGAffineTransform(translationX: h.x, y: h.y).rotated(by: rotation))
            }
        }
        return path.isEmpty ? nil : path
    }

    private func showCrop(_ rect: Rect, _ s: Input) {
        func clamp(_ v: Double, _ max: Double) -> Double { min(max + 16, Swift.max(-16, v)) }
        let c = s.camera
        let vp = s.viewport
        let x0 = clamp((rect.x - c.x) * c.z, vp.w)
        let y0 = clamp((rect.y - c.y) * c.z, vp.h)
        let x1 = clamp((rect.x + rect.w - c.x) * c.z, vp.w)
        let y1 = clamp((rect.y + rect.h - c.y) * c.z, vp.h)
        let inside = CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
        let around = CGMutablePath()
        around.addRect(CGRect(x: -1, y: -1, width: vp.w + 2, height: vp.h + 2))
        around.addRect(inside)
        show(shade, around)
        show(crop, CGPath(rect: inside, transform: nil))
        show(cropHandles, Self.grips(Handles.cropHandles(rect, c), rotation: 0, allRound: false, vp))
    }

    // MARK: Paths

    /// World rect as a screen polygon.
    private static func box(_ r: Rect, _ s: Input) -> CGPath? {
        let c = s.camera
        let x0 = (r.x - c.x) * c.z
        let y0 = (r.y - c.y) * c.z
        let x1 = (r.x + r.w - c.x) * c.z
        let y1 = (r.y + r.h - c.y) * c.z
        return stroke(PathBuilder(PathBuilder.viewBox(s.viewport.w, s.viewport.h, 8), measured: false).polygon([x0, y0, x1, y0, x1, y1, x0, y1]))
    }

    /// As PathBuilder.strokePath draws it: what is far outside of the view is cut off.
    static func stroke(_ p: PathBuilder) -> CGPath? {
        let path = CGMutablePath()
        func add(_ pts: ArraySlice<Double>, _ closed: Bool) {
            guard pts.count >= 2 else { return }
            var i = pts.startIndex
            path.move(to: CGPoint(x: pts[i], y: pts[i + 1]))
            i += 2
            if i + 1 >= pts.endIndex { path.addLine(to: path.currentPoint) }
            while i + 1 < pts.endIndex {
                path.addLine(to: CGPoint(x: pts[i], y: pts[i + 1]))
                i += 2
            }
            if closed { path.closeSubpath() }
        }
        for sub in p.subs {
            let pts = p.points(sub)
            // (Shape layers take coordinates of a few thousand points, not of any size.)
            if Clip.exceedsLimit(pts, 8192) {
                for piece in Clip.clipPolyline(pts, sub.closed, p.view) { add(piece.pts[...], false) }
            } else {
                add(pts, sub.closed)
            }
        }
        return path.isEmpty ? nil : path
    }
}

/// The eraser's way over the last moments: older pieces thinner and fainter.
private final class TrailLayer: CALayer {
    private var points: [Point] = []
    private var ink: CGColor?

    override init() { super.init() }
    override init(layer: Any) { super.init(layer: layer) }
    required init?(coder: NSCoder) { nil }

    func show(_ points: [Point], _ ink: CGColor, _ ratio: Double, _ vp: Viewport) {
        let view = Rect(x: -16, y: -16, w: vp.w + 32, h: vp.h + 32)
        let kept = points.map { Point(min(view.x + view.w, max(view.x, $0.x)), min(view.y + view.h, max(view.y, $0.y))) }
        guard let box = Geometry.boundsOfPoints(kept) else { return }
        self.points = kept
        self.ink = ink
        contentsScale = ratio
        contentsFormat = .RGBA8Uint
        let b = Geometry.expandRect(box, 6).cg.integral
        // Same numbers inside the layer as in the view.
        bounds = b
        position = b.origin
        setNeedsDisplay()
        displayIfNeeded()
    }

    override func draw(in cg: CGContext) {
        guard let ink, let first = points.first else { return }
        SeeThrough.begin()
        defer { SeeThrough.end() }
        cg.setLineCap(.round)
        cg.setLineJoin(.round)
        cg.setStrokeColor(ink)
        if points.count == 1 {
            cg.setAlpha(0.2)
            cg.setLineWidth(8)
            cg.move(to: first.cg)
            cg.addLine(to: first.cg)
            cg.strokePath()
            return
        }
        for i in 1..<points.count {
            let t = Double(i) / Double(points.count - 1)
            cg.setAlpha(0.08 + 0.17 * t)
            cg.setLineWidth(2 + 6 * t)
            cg.move(to: points[i - 1].cg)
            cg.addLine(to: points[i].cg)
            cg.strokePath()
        }
    }
}
