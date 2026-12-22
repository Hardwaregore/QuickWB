import CoreGraphics
import Foundation

/// 8-bit sRGB pixels in the layout CoreGraphics composites fastest (BGRA, premultiplied), first row on top. Written once
/// through a context, then only read: `image` shares the memory.
final class PixelBuffer: @unchecked Sendable {
    static let sRGB = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    static func bitmapInfo(opaque: Bool) -> UInt32 {
        (opaque ? CGImageAlphaInfo.noneSkipFirst : CGImageAlphaInfo.premultipliedFirst).rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    }

    let width: Int
    let height: Int
    let bytesPerRow: Int
    let opaque: Bool
    let base: UnsafeMutableRawPointer
    var byteCount: Int { bytesPerRow * height }

    /// Transparent (or black, when opaque) pixels; nil when they can not be had.
    init?(_ width: Int, _ height: Int, opaque: Bool = false) {
        guard width > 0, height > 0, width <= 1 << 20, height <= 1 << 20 else { return nil }
        // Rows of whole cache lines.
        let row = (width * 4 + 63) & ~63
        guard let base = calloc(row, height) else { return nil }
        self.width = width; self.height = height; self.opaque = opaque; bytesPerRow = row; self.base = base
    }

    deinit { free(base) }

    /// A context over the pixels: y up, one unit per pixel, as CoreGraphics has it.
    func context() -> CGContext? {
        CGContext(
            data: base, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: Self.sRGB,
            bitmapInfo: Self.bitmapInfo(opaque: opaque))
    }

    /// The pixels as they are; keeps the buffer alive.
    var image: CGImage? {
        let provider = CGDataProvider(
            dataInfo: Unmanaged.passRetained(self).toOpaque(), data: base, size: byteCount,
            releaseData: { info, _, _ in if let info { Unmanaged<PixelBuffer>.fromOpaque(info).release() } })
        guard let provider else { return nil }
        return CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow, space: Self.sRGB,
            bitmapInfo: CGBitmapInfo(rawValue: Self.bitmapInfo(opaque: opaque)), provider: provider, decode: nil, shouldInterpolate: true,
            intent: .defaultIntent)
    }

    /// Colour of a pixel, alpha undone.
    func color(_ x: Int, _ y: Int) -> CGColor {
        let v = base.load(fromByteOffset: y * bytesPerRow + x * 4, as: UInt32.self)
        let a = opaque ? 255 : CGFloat(v >> 24)
        if a == 0 { return CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0) }
        return CGColor(srgbRed: CGFloat((v >> 16) & 255) / a, green: CGFloat((v >> 8) & 255) / a, blue: CGFloat(v & 255) / a, alpha: a / 255)
    }
}
