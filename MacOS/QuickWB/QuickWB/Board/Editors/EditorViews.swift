import AppKit
import CoreText
import QuartzCore

/// Lies over the canvas and under every floating card, with the same frame as the canvas. Only what is being edited
/// takes the pointer.
class EditorLayerView: NSView {
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { false }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The window or its scale changed.
    var onMove: () -> Void = {}

    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        onMove()
    }
    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        onMove()
    }
}

/// Everything there is to draw of the text being edited.
struct EditorScene {
    let camera: Camera
    let frame: ElementFrame
    /// The block of text in element-local world units.
    let block: Rect
    /// World units per REF unit.
    let k: Double
    let layout: EditorLayout
    let family: FontFamily
    let color: Color
    let opacity: Double
    var selection = NSRange(location: 0, length: 0)
    /// Text an input method has not finished with, and the part of it that is being chosen.
    var marked = NSRange(location: 0, length: 0)
    /// Keyboard input comes here.
    var active = true
    /// How much of the room for the caret beside the text lies on its left: all of it for a text aligned right.
    var lead = 0.0
    /// Behind the source of a formula that reaches over the edge of its note or shape.
    var paper: Color?

    /// REF units per point on screen.
    var scale: Double { k * frame.z }

    /// The corners of a box of the block (REF units) on screen.
    func corners(_ r: Rect) -> [CGPoint] {
        [(r.x, r.y), (r.x + r.w, r.y), (r.x + r.w, r.y + r.h), (r.x, r.y + r.h)].map { x, y in
            let lx = block.x + x * k, ly = block.y + y * k
            return CGPoint(x: frame.x(lx, ly), y: frame.y(lx, ly))
        }
    }

    /// The glyphs, as ElementPainter.drawBlock puts them: to the pixel, so that nothing moves when editing begins or
    /// ends. `cg` has y-down points, `ratio` pixels each.
    func draw(_ cg: CGContext, _ ratio: Double, visible: Rect) {
        guard let ink = MathDraw.cssColor(color), scale > 0, scale.isFinite else { return }
        let base = cg.ctm
        let screenPx = Constants.refFontPx * scale
        let fm = TextFacts.metrics(.family(family))
        let lh = EditorLayout.lineHeight * k
        let baseline = (lh - (fm.ascent + fm.descent) * k) / 2 + fm.ascent * k
        let turned = frame.sin != 0
        let alpha = min(1, max(0, opacity.isFinite ? opacity : 1)) * (screenPx < Renderer.minTextPx ? 0.3 : 1)
        cg.setAlpha(alpha)
        let faint = alpha < 1 || ink.alpha < 1
        if faint { SeeThrough.begin(.init(ink, alpha)) }
        defer { if faint { SeeThrough.end() } }
        cg.setFillColor(ink)
        cg.setShouldSmoothFonts(false)
        cg.setAllowsFontSubpixelPositioning(true)
        cg.setShouldSubpixelPositionFonts(true)
        cg.setAllowsFontSubpixelQuantization(false)
        cg.setShouldSubpixelQuantizeFonts(false)
        cg.setTextDrawingMode(.fill)
        for (i, line) in layout.lines.enumerated() where line.range.length > 0 {
            let row = Rect(x: line.x, y: Double(i) * EditorLayout.lineHeight, w: line.width, h: EditorLayout.lineHeight)
            let around = corners(Geometry.expandRect(row, Constants.refFontPx * 0.3))
            let xs = around.map(\.x), ys = around.map(\.y)
            guard let x0 = xs.min(), let x1 = xs.max(), let y0 = ys.min(), let y1 = ys.max(),
                x1 >= visible.x, x0 <= visible.x + visible.w, y1 >= visible.y, y0 <= visible.y + visible.h
            else { continue }
            if screenPx < Renderer.minTextPx {
                if lh * frame.z * 0.4 < 0.05 || line.shaped.text.unicodeScalars.allSatisfy(Renderer.isSpace) { continue }
                let bar = corners(Rect(x: row.x, y: row.y + row.h * 0.3, w: row.w, h: row.h * 0.4))
                cg.addLines(between: bar)
                cg.closePath()
                cg.fillPath()
                continue
            }
            let lx = block.x + line.x * k
            let ly = block.y + Double(i) * lh + baseline
            var p = CGPoint(x: frame.x(lx, ly), y: frame.y(lx, ly))
            if !turned && screenPx * ratio <= 256 { p.y = ((p.y * base.d + base.ty - 0.5).rounded(.up) - base.ty) / base.d }
            guard p.x.isFinite, p.y.isFinite else { continue }
            cg.saveGState()
            cg.concatenate(CGAffineTransform(a: scale * frame.cos, b: scale * frame.sin, c: scale * frame.sin, d: -scale * frame.cos, tx: p.x, ty: p.y))
            cg.textMatrix = .identity
            line.shaped.ink.draw(cg)
            cg.restoreGState()
        }
    }
}

/// Draws the text being edited, the selection behind it and the line under marked text.
final class EditorInk: NSView {
    private let paper = CAShapeLayer()
    private let selection = CAShapeLayer()
    private let ink = CALayer()
    private let marks = CAShapeLayer()

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        for part in [paper, selection, ink, marks] {
            part.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "path": NSNull(), "fillColor": NSNull(), "strokeColor": NSNull(), "hidden": NSNull(), "sublayers": NSNull()]
            layer?.addSublayer(part)
        }
        ink.contentsGravity = .resize
        ink.magnificationFilter = .nearest
        marks.fillColor = nil
        setAccessibilityElement(false)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Shows a scene (nil: nothing). `viewport` in points; the view has the size of the board.
    func show(_ scene: EditorScene?, _ viewport: Viewport, _ ratio: Double) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard let scene, let region = Self.region(scene, viewport) else {
            for part in [paper, selection, marks] { part.path = nil }
            ink.contents = nil
            return
        }
        for part in [paper, selection, marks] { part.contentsScale = ratio }

        paper.path = scene.paper == nil ? nil : Self.path([scene.corners(Rect(x: 0, y: 0, w: scene.block.w / scene.k, h: scene.layout.height))])
        paper.fillColor = scene.paper.flatMap(MathDraw.cssColor)

        selection.path = Self.path(scene.layout.boxes(scene.selection).map(scene.corners))
        selection.fillColor = Self.selectionColor(on: scene.color, active: scene.active)

        if scene.marked.length > 0 {
            let lines = CGMutablePath()
            for box in scene.layout.boxes(scene.marked) {
                let c = scene.corners(Rect(x: box.x, y: box.y + Constants.refFontPx * 1.17, w: box.w, h: 0))
                lines.move(to: c[0])
                lines.addLine(to: c[1])
            }
            marks.path = lines
            marks.strokeColor = MathDraw.cssColor(scene.color)
            marks.lineWidth = max(1, Constants.refFontPx * scene.scale * 0.05)
        } else {
            marks.path = nil
        }

        let image = Self.picture(scene, region, ratio)
        ink.contentsScale = ratio
        ink.frame = region.cg
        ink.contents = image
    }

    /// Shows the element as the board does.
    func show(typeset el: WBElement, _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions) {
        let r = CameraMath.worldRectToScreen(camera, Elements.renderBounds(el))
        let left = max(0, r.x - 8).rounded(.down), top = max(0, r.y - 8).rounded(.down)
        let size = Viewport(w: (min(viewport.w, r.x + r.w + 8) - left).rounded(.up), h: (min(viewport.h, r.y + r.h + 8) - top).rounded(.up))
        show(nil, viewport, options.pixelRatio)
        guard size.w > 0, size.h > 0 else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        ink.contentsScale = options.pixelRatio
        ink.frame = CGRect(x: left, y: top, width: size.w, height: size.h)
        ink.contents = Renderer.renderImage([el], Camera(x: camera.x + left / camera.z, y: camera.y + top / camera.z, z: camera.z), size, options, background: .none)
        CATransaction.commit()
    }

    /// Whole points around what can be seen of the text.
    static func region(_ scene: EditorScene, _ viewport: Viewport) -> Rect? {
        let w = max(scene.layout.width, scene.layout.widest)
        let all = scene.corners(Geometry.expandRect(Rect(x: 0, y: 0, w: w, h: scene.layout.height), Constants.refFontPx * 0.5))
        guard let x0 = all.map(\.x).min(), let x1 = all.map(\.x).max(), let y0 = all.map(\.y).min(), let y1 = all.map(\.y).max(),
            x0.isFinite, x1.isFinite, y0.isFinite, y1.isFinite
        else { return nil }
        let left = max(0, x0).rounded(.down), top = max(0, y0).rounded(.down)
        let right = min(viewport.w, x1).rounded(.up), bottom = min(viewport.h, y1).rounded(.up)
        return right > left && bottom > top ? Rect(x: left, y: top, w: right - left, h: bottom - top) : nil
    }

    static func picture(_ scene: EditorScene, _ region: Rect, _ ratio: Double) -> CGImage? {
        guard let buffer = PixelBuffer(Int((region.w * ratio).rounded(.up)), Int((region.h * ratio).rounded(.up))),
            let cg = PixelTarget(buffer).context(ratio)
        else { return nil }
        cg.translateBy(x: -region.x, y: -region.y)
        scene.draw(cg, ratio, visible: region)
        return buffer.image
    }

    private static func path(_ polygons: [[CGPoint]]) -> CGPath? {
        if polygons.isEmpty { return nil }
        let path = CGMutablePath()
        for p in polygons {
            path.addLines(between: p)
            path.closeSubpath()
        }
        return path
    }

    /// The system's selection colour, for dark text or for light text (a note is light in either theme).
    private static func selectionColor(on text: Color, active: Bool) -> CGColor {
        var color = CGColor(gray: 0.5, alpha: 0.4)
        let light = Renderer.lightness(text) < 0.5
        NSAppearance(named: light ? .aqua : .darkAqua)?.performAsCurrentDrawingAppearance {
            color = (active ? NSColor.selectedTextBackgroundColor : .unemphasizedSelectedTextBackgroundColor).cgColor
        }
        return color
    }
}

/// The block of text on screen, turned with its element: holds the text view and shows the caret.
final class EditorBox: NSView {
    let input: EditorTextView
    private let caret = NSTextInsertionIndicator(frame: .zero)

    override var isFlipped: Bool { true }

    init(_ input: EditorTextView) {
        self.input = input
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = false
        addSubview(input)
        caret.displayMode = .hidden
        addSubview(caret)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self || hit === caret ? input : hit
    }

    /// Lies the text view over the scene's block.
    func place(_ scene: EditorScene) {
        let s = scene.scale
        // A little room so that the caret after the last glyph, and an empty text, can be hit.
        // (On the left at least a point: the second press of a double click comes where the text begins, to the last digit.)
        let slack = Constants.refFontPx * 0.15 + 2 / s, left = -max(1 / s, slack * scene.lead)
        let origin = scene.corners(Rect(x: left, y: 0, w: 0, h: 0))[0]
        let ref = NSSize(width: max(1, scene.block.w / scene.k) + slack * (1 - scene.lead) - left, height: max(1, scene.layout.height))
        let size = NSSize(width: ref.width * s, height: ref.height * s)
        frameRotation = 0
        frame = NSRect(origin: origin, size: size)
        let degrees = atan2(scene.frame.sin, scene.frame.cos) * 180 / .pi
        if degrees != 0 { frameRotation = degrees }
        // The text itself begins at 0 in here all the same.
        setBoundsOrigin(NSPoint(x: left * s, y: 0))
        input.frame = NSRect(origin: NSPoint(x: left * s, y: 0), size: size)
        input.setBoundsSize(ref)
        input.setBoundsOrigin(NSPoint(x: left, y: 0))
    }

    /// `at`: index in the text, nil to hide it.
    func showCaret(_ scene: EditorScene, at index: Int?, upstream: Bool) {
        guard let index, scene.active else {
            caret.displayMode = .hidden
            return
        }
        let s = scene.scale
        let p = scene.layout.caret(index, upstream: upstream)
        let fm = TextFacts.metrics(.family(scene.family))
        // As high as the font, like a browser's.
        let height = (fm.ascent + fm.descent) * s
        let top = p.y * s + (EditorLayout.lineHeight * s - height) / 2
        caret.color = MathDraw.cssColor(scene.color).flatMap(NSColor.init(cgColor:)) ?? .textColor
        let width = min(3, max(1, (Constants.refFontPx * s / 24).rounded()))
        caret.frame = NSRect(x: p.x * s - width / 2, y: top, width: width, height: height)
        caret.displayMode = .automatic
    }
}
