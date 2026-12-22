import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

/// Turning a chosen image into a profile picture on this Mac (src/account/page/picture.ts): read it, then scale a square
/// cut-out down and encode it as WebP (JPEG where the system cannot write WebP) small enough for the server.
struct PictureFile: Sendable {
    /// Upright (the camera's rotation applied).
    let image: CGImage
    var width: Double { Double(image.width) }
    var height: Double { Double(image.height) }

    /// A problem with the chosen file; `message` is for the user.
    struct Problem: Error, Equatable { let message: String }

    /// Far above any photo; keeps a mistaken video or archive from being decoded.
    static let maxFileBytes = 40 * 1024 * 1024
    /// More pixels than this on the short side would be thrown away again: the closest zoom of the largest stored
    /// picture uses avatarSide * maxZoom of them.
    private static let enoughPixels = 4096

    /// Off the main thread: a photo takes a moment to decode.
    @concurrent static func readPicture(_ url: URL) async throws -> PictureFile {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let facts = try? url.resourceValues(forKeys: [.contentTypeKey, .fileSizeKey, .isRegularFileKey])
        if let type = facts?.contentType ?? UTType(filenameExtension: url.pathExtension), !type.conforms(to: .image), !type.isDynamic {
            throw Problem(message: "That file is not a picture.")
        }
        if let size = facts?.fileSize, size > maxFileBytes { throw tooLarge }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { throw unreadable }
        return try decode(data)
    }

    @concurrent static func readPicture(_ data: Data) async throws -> PictureFile { try decode(data) }

    private static let tooLarge = Problem(message: "That picture is too large. Choose one under 40 MB.")
    private static let unreadable = Problem(message: "This Mac cannot read that picture. Try a PNG or JPEG file.")

    private static func decode(_ data: Data) throws -> PictureFile {
        if data.count > maxFileBytes { throw tooLarge }
        if let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
           let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
           let w = (facts[kCGImagePropertyPixelWidth] as? NSNumber)?.doubleValue, let h = (facts[kCGImagePropertyPixelHeight] as? NSNumber)?.doubleValue,
           w >= 1, h >= 1 {
            let shrink = min(1, Double(enoughPixels) / min(w, h))
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: Int((max(w, h) * shrink).rounded(.up)),
            ]
            if let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) { return PictureFile(image: image) }
        }
        // SVG and PDF have no pixels of their own.
        if let drawn = NSImage(data: data), drawn.size.width >= 1, drawn.size.height >= 1, let image = raster(drawn) { return PictureFile(image: image) }
        throw unreadable
    }

    private static func raster(_ drawing: NSImage) -> CGImage? {
        let scale = min(8, 1024 / min(drawing.size.width, drawing.size.height), 8192 / max(drawing.size.width, drawing.size.height))
        let w = max(1, Int(drawing.size.width * scale)), h = max(1, Int(drawing.size.height * scale))
        guard let ctx = context(w, h, opaque: false) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        drawing.draw(in: NSRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage()
    }

    private static func context(_ w: Int, _ h: Int, opaque: Bool) -> CGContext? {
        CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: (opaque ? CGImageAlphaInfo.noneSkipLast : CGImageAlphaInfo.premultipliedLast).rawValue)
    }

    // MARK: the cut-out

    /// The cut-out, `side` pixels a side. `white` is put under it for a format without transparency.
    func draw(_ crop: Crop, side: Int, white: Bool) -> CGImage? {
        let rect = Crop.cropRect(width, height, crop)
        guard side > 0, rect.side > 0, let ctx = Self.context(side, side, opaque: white) else { return nil }
        let box = CGRect(x: 0, y: 0, width: side, height: side)
        if white {
            ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(box)
        }
        ctx.clip(to: box)
        ctx.interpolationQuality = .high
        let k = Double(side) / rect.side
        // The context's y points up, the crop's down.
        ctx.draw(image, in: CGRect(x: -rect.x * k, y: Double(side) - (height - rect.y) * k, width: width * k, height: height * k))
        return ctx.makeImage()
    }

    struct Encoded: Equatable, Sendable {
        let data: Data
        let mime: String
    }

    private static let writesWebP = (CGImageDestinationCopyTypeIdentifiers() as? [String])?.contains(UTType.webP.identifier) == true

    /// The cut-out as a file the server takes: at most Crop.avatarSide pixels a side and Contract.avatarMaxBytes.
    @concurrent func encodePicture(_ crop: Crop) async throws -> Encoded {
        let type = Self.writesWebP ? UTType.webP : .jpeg
        for step in Crop.encodeSteps(Crop.outputSide(width, height, crop)) {
            guard let image = draw(crop, side: step.side, white: type == .jpeg) else { continue }
            let out = NSMutableData()
            guard let file = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else { continue }
            CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: step.quality] as CFDictionary)
            guard CGImageDestinationFinalize(file) else { continue }
            if out.length > 0, out.length <= Contract.avatarMaxBytes { return Encoded(data: out as Data, mime: type.preferredMIMEType ?? "image/jpeg") }
        }
        throw Problem(message: "This picture could not be made small enough. Try another one.")
    }
}
