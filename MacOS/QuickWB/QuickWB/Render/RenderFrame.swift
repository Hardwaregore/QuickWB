import CoreGraphics
import Foundation

/// Pixels to draw into: 8-bit BGRA (little-endian, premultiplied alpha first), sRGB, first row on top, as an IOSurface or
/// a PixelBuffer has them.
struct PixelTarget: @unchecked Sendable {
    let base: UnsafeMutableRawPointer
    let width: Int
    let height: Int
    let bytesPerRow: Int

    init(base: UnsafeMutableRawPointer, width: Int, height: Int, bytesPerRow: Int) {
        self.base = base; self.width = width; self.height = height; self.bytesPerRow = bytesPerRow
    }
    init(_ buffer: PixelBuffer) { self.init(base: buffer.base, width: buffer.width, height: buffer.height, bytesPerRow: buffer.bytesPerRow) }

    /// A context over it with y-down points, `ratio` pixels each. sRGB values go in as they are.
    func context(_ ratio: Double) -> CGContext? {
        guard width > 0, height > 0, bytesPerRow >= width * 4,
            let cg = CGContext(
                data: base, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: PixelBuffer.sRGB,
                bitmapInfo: PixelBuffer.bitmapInfo(opaque: false))
        else { return nil }
        cg.translateBy(x: 0, y: CGFloat(height))
        cg.scaleBy(x: ratio, y: -ratio)
        return cg
    }
}

extension Renderer {
    enum Background: Sendable {
        case none
        /// The theme's board colour.
        case plain
        /// The board colour with the dot grid.
        case grid
    }

    /// Draws a whole frame on all cores: the picture is cut into bands, each drawn in order with everything that shows in
    /// it. The result is the same as drawing it in one go. Whatever the target held is replaced. `over` draws on top, once
    /// per band (clipped to it), from several threads at once.
    static func renderFrame(
        _ target: PixelTarget, _ elements: ElementList, _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions,
        background: Background = .plain, over: (@Sendable (CGContext) -> Void)? = nil
    ) {
        renderFrame(target, SceneIndex.of(elements), camera, viewport, options, background, over)
    }

    /// A picture of what a camera shows (thumbnails, exports). nil when there is no memory for it.
    static func renderImage(
        _ elements: [WBElement], _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions, background: Background = .plain
    ) -> CGImage? {
        let w = (viewport.w * options.pixelRatio).rounded()
        let h = (viewport.h * options.pixelRatio).rounded()
        guard w >= 1, h >= 1, w <= Double(Constants.maxExportDimension), h <= Double(Constants.maxExportDimension),
            let buffer = PixelBuffer(Int(w), Int(h))
        else { return nil }
        renderFrame(PixelTarget(buffer), SceneIndex(elements, from: nil), camera, viewport, options, background, nil)
        return buffer.image
    }

    private static func renderFrame(
        _ target: PixelTarget, _ index: SceneIndex, _ camera: Camera, _ viewport: Viewport, _ options: RenderOptions, _ background: Background,
        _ over: (@Sendable (CGContext) -> Void)?
    ) {
        guard target.width > 0, target.height > 0 else { return }
        options.images?.beginFrame()
        defer { options.images?.endFrame() }
        let scene = VisibleScene(index, camera, viewport, options.theme)
        let ratio = options.pixelRatio > 0 && options.pixelRatio.isFinite ? options.pixelRatio : 1
        let cores = ProcessInfo.processInfo.activeProcessorCount
        let rows = max(32, (target.height + cores * 3 - 1) / (cores * 3))
        let count = (target.height + rows - 1) / rows

        // Which elements each band shows, in z-order.
        var bands = [[Int32]](repeating: [], count: count)
        for (i, item) in scene.items.enumerated() {
            var first = 0
            var last = count - 1
            if let b = item.facts.bounds {
                // Room for antialiasing, whole-pixel rounding, and glyphs that overhang their box.
                let room = 3 + (item.el.type == .text ? min(1e6, abs(item.el.style.fontSize * camera.z) * 0.3) : 0)
                let y0 = (((b.y - camera.y) * camera.z - room) * ratio / Double(rows)).rounded(.down)
                let y1 = (((b.y + b.h - camera.y) * camera.z + room) * ratio / Double(rows)).rounded(.down)
                if y0.isFinite && y1.isFinite {
                    first = Int(max(0, min(Double(count), y0)))
                    last = Int(max(-1, min(Double(count - 1), y1)))
                }
            }
            if first <= last { for k in first...last { bands[k].append(Int32(i)) } }
        }

        let items = scene.items
        let paper = MathDraw.cssColor(ThemeColors.of(options.theme).background)
        let draw = { (k: Int) in
            guard let cg = target.context(ratio) else { return }
            let band = Rect(x: 0, y: Double(k * rows) / ratio, w: Double(target.width) / ratio, h: Double(min(rows, target.height - k * rows)) / ratio)
            cg.clip(to: band.cg)
            if case .none = background {
                cg.clear(band.cg)
            } else if let paper {
                cg.setFillColor(paper)
                cg.fill(band.cg)
            }
            if case .grid = background { drawGrid(cg, camera, viewport, options.theme) }
            let painter = ElementPainter(cg, camera, viewport, options, band: band)
            for i in bands[k] { painter.draw(items[Int(i)]) }
            if let over {
                cg.saveGState()
                over(cg)
                cg.restoreGState()
            }
        }
        withoutActuallyEscaping(draw) { draw in
            nonisolated(unsafe) let draw = draw
            DispatchQueue.concurrentPerform(iterations: count) { draw($0) }
        }
    }
}
