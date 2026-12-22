import CoreGraphics
import Foundation

/// The pictures on the cards (src/home/fit.ts, thumbnail.ts), drawn by the board's own renderer away from the main thread.
/// Each board's files are let go of right after: the home page holds pixels, never the files.
enum Thumbnail {
    /// Points; a card scales it to its width.
    static let size = Viewport(w: 320, h: 200)

    struct Source: Sendable {
        var elements: [WBElement]
        var theme: ThemeName
        /// The files the elements need (image bytes); others may be left out.
        var assets: [Asset] = []
    }

    /// The card shows at least this many stroke widths, so that a single dot stays a dot.
    private static let minStrokes = 40.0
    /// Air around the content, as a fraction of the card's shorter side.
    private static let padding = 0.08

    /// Frames all of `elements` in `size`, whatever zoom they were drawn at; nil when there is nothing to show.
    static func thumbnailCamera(_ elements: some Sequence<WBElement>, _ size: Viewport) -> Camera? {
        guard let bounds = Elements.contentBounds(elements), [bounds.x, bounds.y, bounds.w, bounds.h].allSatisfy(\.isFinite) else { return nil }
        var least = 0.0
        for el in elements {
            let stroke = el.style.strokeWidth * minStrokes
            if stroke.isFinite { least = max(least, stroke) }
        }
        let w = max(bounds.w, least)
        let h = max(bounds.h, least * (size.h / size.w))
        guard w > 0 || h > 0 else { return nil }
        let rect = Rect(x: bounds.x - (w - bounds.w) / 2, y: bounds.y - (h - bounds.h) / 2, w: w, h: h)
        return CameraMath.fitRect(rect, size, min(size.w, size.h) * padding)
    }

    /// The assets a thumbnail has to fetch: images and PDF pages (file cards draw without bytes).
    static func thumbnailAssetIds(_ elements: some Sequence<WBElement>) -> Set<String> {
        Serialize.referencedAssetIds(elements.filter { $0.type == .image })
    }

    /// nil: there is nothing to show, or no memory for it.
    @concurrent static func drawThumbnail(_ source: Source, pixelRatio: Double) async -> CGImage? {
        let elements = source.elements
        guard let camera = thumbnailCamera(elements, size) else { return nil }
        let ratio = pixelRatio.isFinite ? min(2, max(1, pixelRatio)) : 2
        await MathSync.ensureMathReady(elements)
        return await ImageCache(assets: source.assets).renderWhenReady(elements, camera, size, ratio) { images in
            Renderer.renderImage(elements, camera, size, RenderOptions(theme: source.theme, pixelRatio: ratio, images: images))
        }
    }
}

/// The pictures drawn last, so that coming back to the home page shows them at once. In memory only: nothing of an
/// account's boards is written to this Mac.
@MainActor final class ThumbnailCache {
    static let shared = ThumbnailCache()

    final class Picture {
        /// nil: an empty board.
        let image: CGImage?
        /// `updatedAt` of the board when it was drawn.
        let stamp: Double
        init(image: CGImage?, stamp: Double) { self.image = image; self.stamp = stamp }
    }

    private let pictures = NSCache<NSString, Picture>()

    init(bytes: Int = 128 << 20) { pictures.totalCostLimit = bytes }

    /// `scope`: whose boards ("local", or the account).
    private func key(_ scope: String, _ id: String) -> NSString { "\(scope)\n\(id)" as NSString }

    func picture(_ scope: String, _ id: String) -> Picture? { pictures.object(forKey: key(scope, id)) }
    func keep(_ picture: Picture, _ scope: String, _ id: String) {
        pictures.setObject(picture, forKey: key(scope, id), cost: picture.image.map { $0.bytesPerRow * $0.height } ?? 0)
    }
    func forget(_ scope: String, _ id: String) { pictures.removeObject(forKey: key(scope, id)) }
    /// Signed out.
    func clear() { pictures.removeAllObjects() }
}
