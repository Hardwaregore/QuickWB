import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// src/solve/capture.ts: renders the highlighted region to the picture the model sees and collects the typed text in it.
enum SolveCapturing {
    /// Target for the longer side of the capture, px (what Claude's vision reads comfortably).
    static let captureLongSidePx = 1568.0
    /// Never magnify the on-screen size by more than this.
    static let captureMaxUpscale = 3.0
    /// Each side of the capture is at least this many px (tiny highlights are padded by scaling): this lifts the upscale
    /// cap, but never the long-side cap.
    static let captureMinSidePx = 64.0
    /// Fraction of the region's longer side added around it, so strokes touching the edge are not cut.
    static let captureMargin = 0.04

    private static let unreadable = "Could not read that part of the board."

    /// A usable region: finite numbers and w, h > 0 (normalised copy), else nil.
    static func normalizeRegion(_ rect: Rect?) -> Rect? {
        guard let rect else { return nil }
        let (x, y, w, h) = (rect.x, rect.y, rect.w, rect.h)
        guard [x, y, w, h, x + w, y + h].allSatisfy(\.isFinite), w != 0, h != 0 else { return nil }
        // A rect dragged "backwards" (negative size) is the same area.
        return Rect(x: min(x, x + w), y: min(y, y + h), w: abs(w), h: abs(h))
    }

    /// Elements that take part in the question: those whose bounds intersect the region, locked ones included (an
    /// uploaded, locked photo of a worksheet is a typical question), in z-order.
    static func elementsInRegion(_ elements: some Sequence<WBElement>, _ region: Rect) -> [WBElement] {
        elements.filter { Elements.elementIntersectsRect($0, region) }
    }

    /// What a graph on the board plots, in words. '' for an empty one.
    private static func graphText(_ graph: GraphContent) -> String {
        let curves = graph.curves.map(GraphModel.curveToLine).filter { !$0.isEmpty }
        if curves.isEmpty { return "" }
        let params = graph.params.map { "\($0.name) = \(GraphNumber.string($0.value))" }
        return "Graph\(graph.title.isEmpty ? "" : " \"\(graph.title)\""): \((curves + params).joined(separator: "; "))"
    }

    private static func typedText(_ el: WBElement) -> String {
        if let graph = el.graph { return graphText(graph) }
        guard let text = el.text, !SolveText.trim(text).isEmpty else { return "" }
        return text
    }

    /// The typed text of those elements (text elements, labels, notes, the expressions of graphs; empty ones skipped) in
    /// reading order: top to bottom, then left to right, where elements whose vertical centres are closer than half the
    /// smaller of their heights count as the same row. One entry per element.
    ///
    /// "Same row" is not transitive, so rows are built greedily from the top: each row is measured against its first
    /// (topmost) element, so a staircase of slightly offset elements cannot chain into one row.
    static func regionText(_ elements: some Sequence<WBElement>, _ region: Rect) -> [String] {
        typealias Item = (text: String, x: Double, cy: Double, h: Double)
        func sorted(_ items: [Item], _ key: (Item) -> Double) -> [Item] {
            items.enumerated().sorted { (key($0.element), $0.offset) < (key($1.element), $1.offset) }.map(\.element)
        }
        let items: [Item] = elementsInRegion(elements, region).compactMap { el in
            let text = typedText(el)
            let box = Elements.elementAABB(el)
            let cy = box.y + box.h / 2
            return text.isEmpty || !box.x.isFinite || !cy.isFinite ? nil : (text, box.x, cy, box.h)
        }
        var out: [String] = []
        var row: [Item] = []
        func flush() {
            out += sorted(row, \.x).map(\.text)
            row = []
        }
        for item in sorted(items, \.cy) {
            if let first = row.first, !(item.cy - first.cy < min(item.h, first.h) / 2) { flush() }
            row.append(item)
        }
        flush()
        return out
    }

    struct Raster: Equatable, Sendable {
        /// The grown world rect.
        var rect: Rect
        /// Whole pixels.
        var width: Double
        var height: Double
        /// Pixels per world unit.
        var scale: Double
    }

    /// Output raster for a region at camera zoom `zoom`: the region is first grown by captureMargin on every side, then
    /// scaled so the longer side is captureLongSidePx, but magnified at most captureMaxUpscale x relative to its on-screen
    /// size, unless that would leave the shorter side under captureMinSidePx (then it is scaled up to that, as far as the
    /// long-side cap allows), and with both sides at least 1 px. Works at any zoom depth: no absolute world-unit constants.
    /// A non-finite or non-positive `zoom` means "unknown": the upscale cap is not applied.
    static func captureGeometry(_ region: Rect, _ zoom: Double) -> Raster {
        let rect = Geometry.expandRect(region, max(region.w, region.h) * captureMargin)
        let long = max(rect.w, rect.h)
        let short = min(rect.w, rect.h)
        guard long > 0, long.isFinite, short.isFinite else { return Raster(rect: rect, width: 1, height: 1, scale: 1) }
        let fit = captureLongSidePx / long
        var scale = fit
        if zoom.isFinite, zoom > 0 { scale = min(scale, zoom * captureMaxUpscale) }
        if short > 0 { scale = max(scale, min(captureMinSidePx / short, fit)) }
        func px(_ world: Double) -> Double { min(captureLongSidePx, max(1, Geometry.jsRound(world * scale))) }
        return Raster(rect: rect, width: px(rect.w), height: px(rect.h), scale: scale)
    }

    /// The world rectangle a captureGeometry raster covers exactly: the grown rect, give or take the rounding of the pixel
    /// size (and the long-side cap). Positions the model gives in pixels of the image map back through this rect.
    static func capturedRect(_ g: Raster) -> Rect {
        guard g.scale > 0, g.scale.isFinite else { return g.rect }
        return Rect(x: g.rect.x, y: g.rect.y, w: g.width / g.scale, h: g.height / g.scale)
    }

    // MARK: Pictures

    /// Why a picture could not be made, said in brackets after the message.
    struct Failure: Error { let message: String }

    /// A PNG of `width` x `height` px, white, with what `draw` puts on it (y down, 1 unit = 1 px).
    static func png(_ width: Double, _ height: Double, _ draw: (CGContext) -> Void) throws -> Data {
        guard let w = Int(exactly: width), let h = Int(exactly: height), w > 0, h > 0, let space = CGColorSpace(name: CGColorSpace.sRGB),
            let ctx = CGContext(
                data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw Failure(message: "no drawing context") }
        // THEMES.light.background
        ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.translateBy(x: 0, y: CGFloat(h))
        ctx.scaleBy(x: 1, y: -1)
        draw(ctx)
        let data = NSMutableData()
        guard let image = ctx.makeImage(), let out = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
            throw Failure(message: "empty image")
        }
        CGImageDestinationAddImage(out, image, nil)
        guard CGImageDestinationFinalize(out), data.length > 0 else { throw Failure(message: "empty image") }
        return data as Data
    }

    /// `message`, with the reason riding along (short).
    static func failure(_ message: String, _ error: any Error) -> SolveError {
        let reason = (error as? Failure)?.message ?? (error as? LocalizedError)?.errorDescription ?? ""
        return SolveError(.invalid, message + (reason.isEmpty ? "" : " (\(SolveText.cut(reason, 60)))"), cause: error)
    }

    /// Elements the renderer will not cull for a capture of `rect` (unknown bounds count).
    private static func elementsDrawnIn(_ elements: some Sequence<WBElement>, _ rect: Rect) -> [WBElement] {
        elements.filter { el in
            let b = Elements.renderBounds(el)
            return !SolveText.isFinite(b) || Geometry.rectsIntersect(b, rect)
        }
    }

    /// Render the region to a PNG, always in the light theme (dark ink on white reads best), with the elements as they are
    /// now. Pasted images are decoded and PDF pages rendered at the size they need first. Throws SolveError(.invalid,
    /// "Could not read that part of the board. (reason)") when the region is unusable or cannot be drawn.
    @MainActor static func captureRegion(_ app: BoardApp, _ region: Rect) async throws -> SolveCapture {
        // One snapshot for the picture and the text, however long the images take to decode.
        let elements = app.store.elements
        let zoom = app.store.camera.z
        let images = app.images
        do {
            guard let usable = normalizeRegion(region) else { throw Failure(message: "unusable region") }
            return try await Task.detached(priority: .userInitiated) {
                let g = captureGeometry(usable, zoom)
                let drawn = elementsDrawnIn(elements, g.rect)
                // Formulas are drawn as formulas.
                await MathSync.ensureMathReady(drawn)
                let camera = Camera(x: g.rect.x, y: g.rect.y, z: g.scale)
                let size = Viewport(w: g.width, h: g.height)
                let png: Data = try await images.renderWhenReady(drawn, camera, size, 1) { (ready: ImageCache) throws -> Data in
                    try SolveCapturing.png(g.width, g.height) { ctx in
                        Renderer.renderScene(ctx, drawn, camera, size, RenderOptions(theme: .light, images: ready))
                    }
                }
                return SolveCapture(
                    imageBase64: png.base64EncodedString(), width: g.width, height: g.height, typedText: regionText(elements, usable),
                    worldRect: capturedRect(g))
            }.value
        } catch {
            throw failure(unreadable, error)
        }
    }
}
