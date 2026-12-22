import CoreGraphics
import Foundation

/// The arithmetic of cropping a profile picture (src/account/page/crop.ts): a square cut out of the chosen image, moved
/// and zoomed by the user, then scaled down and encoded until it fits the server's limit. PictureFile draws with it.
struct Crop: Equatable, Sendable {
    /// 1 is the largest square that fits.
    var zoom: Double
    /// The square's centre in image pixels.
    var cx: Double
    var cy: Double

    struct Rect: Equatable, Sendable { var x, y, side: Double }
    struct EncodeStep: Equatable, Sendable { var side: Int; var quality: Double }

    static let maxZoom = 4.0
    /// The stored picture is at most this many pixels a side (well under the server's avatarMaxSide).
    static let avatarSide = 512
    /// Not smaller than this, so a tiny source is not shown as a few blurry pixels at every size.
    private static let minSide = 96

    private static func clamp(_ value: Double, _ low: Double, _ high: Double) -> Double { min(high, max(low, value)) }

    /// Side of the square in image pixels.
    static func cropSide(_ width: Double, _ height: Double, _ zoom: Double) -> Double { min(width, height) / clamp(zoom, 1, maxZoom) }

    /// Keeps the square inside the image.
    static func clampCrop(_ width: Double, _ height: Double, _ crop: Crop) -> Crop {
        let zoom = clamp(crop.zoom.isFinite ? crop.zoom : 1, 1, maxZoom)
        let half = cropSide(width, height, zoom) / 2
        return Crop(
            zoom: zoom, cx: clamp(crop.cx.isFinite ? crop.cx : width / 2, half, width - half),
            cy: clamp(crop.cy.isFinite ? crop.cy : height / 2, half, height - half))
    }

    /// The middle of the picture, as large as it goes.
    static func centredCrop(_ width: Double, _ height: Double) -> Crop { clampCrop(width, height, Crop(zoom: 1, cx: width / 2, cy: height / 2)) }

    static func cropRect(_ width: Double, _ height: Double, _ crop: Crop) -> Rect {
        let c = clampCrop(width, height, crop)
        let side = cropSide(width, height, c.zoom)
        return Rect(x: c.cx - side / 2, y: c.cy - side / 2, side: side)
    }

    /// Drag the picture by (dx, dy) points of a view `view` points wide: the square moves the other way.
    static func panCrop(_ width: Double, _ height: Double, _ crop: Crop, _ dx: Double, _ dy: Double, _ view: Double) -> Crop {
        let scale = cropSide(width, height, crop.zoom) / view
        return clampCrop(width, height, Crop(zoom: crop.zoom, cx: crop.cx - dx * scale, cy: crop.cy - dy * scale))
    }

    /// Zoom about the centre of the square.
    static func zoomCrop(_ width: Double, _ height: Double, _ crop: Crop, _ zoom: Double) -> Crop {
        clampCrop(width, height, Crop(zoom: zoom, cx: crop.cx, cy: crop.cy))
    }

    /// Pixels a side of the stored picture: the square as it is, between minSide and avatarSide.
    static func outputSide(_ width: Double, _ height: Double, _ crop: Crop) -> Int {
        Int(clamp((cropSide(width, height, crop.zoom) + 0.5).rounded(.down), Double(minSide), Double(avatarSide)))
    }

    /// What to try, best first, until the encoded picture fits: lower quality at full size, then smaller. The last step
    /// fits any picture.
    static func encodeSteps(_ side: Int) -> [EncodeStep] {
        ([side] + [384, 256, 128].filter { $0 < side }).flatMap { side in [0.9, 0.8, 0.65, 0.5].map { EncodeStep(side: side, quality: $0) } }
    }
}
