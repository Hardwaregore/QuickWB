import CoreGraphics
import Foundation
import ImageIO

/// Raster images through ImageIO, as a browser shows them: first frame, upright (EXIF orientation applied), converted to
/// sRGB. Any thread.
struct ImageDecoder: @unchecked Sendable {
    private let source: CGImageSource
    private let index: Int
    /// Pixel size, upright.
    let width: Int
    let height: Int

    enum Failure: Error { case notAnImage }

    /// More pixels than this are never decoded at once (a browser's canvas ends there too).
    static let maxPixels = 16384 * 16384

    init(_ data: Data) throws {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { throw Failure.notAnImage }
        let count = CGImageSourceGetCount(source)
        guard count > 0 else { throw Failure.notAnImage }
        func size(_ i: Int) -> (Int, Int)? {
            guard let props = CGImageSourceCopyPropertiesAtIndex(source, i, nil) as? [CFString: Any],
                let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue, let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
                w > 0, h > 0
            else { return nil }
            let turned = ((props[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1) >= 5
            return turned ? (h, w) : (w, h)
        }
        var index = 0
        if let type = CGImageSourceGetType(source) as String? {
            if type.hasSuffix(".ico") {
                // An icon file holds one picture in several sizes: the largest.
                index = (0..<count).max { (size($0).map { $0.0 * $0.1 } ?? 0) < (size($1).map { $0.0 * $0.1 } ?? 0) } ?? 0
            } else if type.contains("hei") || type.contains("avif") {
                index = CGImageSourceGetPrimaryImageIndex(source)
            }
        }
        guard let (w, h) = size(index) else { throw Failure.notAnImage }
        self.source = source; self.index = index; width = w; height = h
    }

    /// Smallest level that may be decoded (0 unless the image is enormous).
    var firstLevel: Int {
        var k = 0
        while (width >> k) * (height >> k) > Self.maxPixels { k += 1 }
        return k
    }

    /// Level k: 1 / 2^k of the natural size.
    func level(_ k: Int) -> PixelBuffer? {
        let size = ImageCache.levelSize(width, height, k)
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(size.width, size.height), kCGImageSourceShouldCacheImmediately: true,
        ]
        let upright = ((CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any])?[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        // The plain decode is exact; a thumbnail also turns the picture upright and skips what a small size does not need.
        let image = k == 0 && upright == 1
            ? CGImageSourceCreateImageAtIndex(source, index, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
            : CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary)
        guard let image else { return nil }
        return Self.draw(image, size.width, size.height)
    }

    /// `image` scaled to w x h.
    static func draw(_ image: CGImage, _ w: Int, _ h: Int) -> PixelBuffer? {
        let opaque: Bool
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: opaque = !image.isMask
        default: opaque = false
        }
        guard let buffer = PixelBuffer(w, h, opaque: opaque), let ctx = buffer.context() else { return nil }
        ctx.interpolationQuality = .high
        ctx.setBlendMode(.copy)
        // Colours without a profile are sRGB, as on the web.
        let plain = image.colorSpace.map { $0.model == .rgb && $0.name == CGColorSpaceCreateDeviceRGB().name } ?? false
        let source = plain ? image.copy(colorSpace: PixelBuffer.sRGB) ?? image : image
        ctx.draw(source, in: CGRect(x: 0, y: 0, width: w, height: h))
        return buffer
    }
}
