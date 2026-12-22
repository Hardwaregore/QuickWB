import CoreGraphics
import Foundation
import zlib

/// src/io/pdf.ts: a minimal single-page PDF writer.
///
/// Produces a valid PDF 1.4 file whose single page shows one RGB image stretched over the full page:
///   catalog -> pages -> page (MediaBox [0 0 widthPt heightPt]) -> content stream "q W 0 0 H 0 0 cm /Im0 Do Q" + image
///   XObject (DeviceRGB, 8 bpc).
/// Image data is alpha-flattened RGB compressed with zlib/deflate (/FlateDecode). Correct xref table with byte offsets,
/// /Info with Title + Producer (escaped PDF strings), and %%EOF.
enum ImagePdf {
    /// PDF user-unit limits (Acrobat implementation limits).
    static let minPagePt = 3.0
    static let maxPagePt = 14400.0

    /// Bytes of RGB flattened at a time: bounds the memory it takes.
    private static let chunkPixels = 1 << 20

    struct Failure: Error { let message: String }

    private static func clampPt(_ v: Double) -> Double { v.isFinite ? min(maxPagePt, max(minPagePt, v)) : minPagePt }

    /// Compact decimal for PDF numbers (no exponent notation, which PDF does not allow).
    static func num(_ v: Double) -> String {
        guard v.isFinite else { return "0" }
        // Whole ten-thousandths; numbers this size are exact in a Double.
        let t = Geometry.jsRound(max(-1e14, min(1e14, v * 1e4)))
        let n = Int(t.magnitude)
        var s = String(n / 10000)
        if n % 10000 != 0 {
            var digits = String(n % 10000 + 10000).dropFirst()
            while digits.last == "0" { digits.removeLast() }
            s += "." + digits
        }
        return t < 0 ? "-" + s : s
    }

    /// PDF text string: literal with escapes when ASCII, otherwise UTF-16BE hex with BOM.
    static func pdfString(_ text: String) -> String {
        if text.utf8.allSatisfy({ (0x20...0x7E).contains($0) }) {
            var out = "("
            for c in text {
                if c == "\\" || c == "(" || c == ")" { out.append("\\") }
                out.append(c)
            }
            return out + ")"
        }
        var hex = "<FEFF"
        for c in text.utf16 {
            // Control characters would be legal but are useless in a title.
            let h = String(c < 0x20 ? 0x20 : c, radix: 16, uppercase: true)
            hex += String(repeating: "0", count: 4 - h.count) + h
        }
        return hex + ">"
    }

    /// Pixels in reading order, four bytes each.
    struct Pixels {
        enum Order {
            /// Straight alpha, as a browser's ImageData.
            case rgba
            /// Premultiplied, as a PixelBuffer has them.
            case bgraPremultiplied
        }
        let base: UnsafeRawPointer
        let width: Int
        let height: Int
        let bytesPerRow: Int
        let order: Order
    }

    /// Alpha-composites pixels start ..< start + n of a row over `bg` into RGB.
    private static func flatten(_ row: UnsafePointer<UInt8>, _ n: Int, _ order: Pixels.Order, _ bg: (Int, Int, Int), _ out: UnsafeMutablePointer<UInt8>) {
        var s = 0, o = 0
        for _ in 0..<n {
            let a = Int(row[s + 3])
            switch order {
            case .rgba:
                if a == 255 {
                    out[o] = row[s]
                    out[o + 1] = row[s + 1]
                    out[o + 2] = row[s + 2]
                } else {
                    let ia = 255 - a
                    out[o] = UInt8((Int(row[s]) * a + bg.0 * ia + 127) / 255)
                    out[o + 1] = UInt8((Int(row[s + 1]) * a + bg.1 * ia + 127) / 255)
                    out[o + 2] = UInt8((Int(row[s + 2]) * a + bg.2 * ia + 127) / 255)
                }
            case .bgraPremultiplied:
                let ia = 255 - a
                out[o] = UInt8(min(255, Int(row[s + 2]) + (bg.0 * ia + 127) / 255))
                out[o + 1] = UInt8(min(255, Int(row[s + 1]) + (bg.1 * ia + 127) / 255))
                out[o + 2] = UInt8(min(255, Int(row[s]) + (bg.2 * ia + 127) / 255))
            }
            s += 4
            o += 3
        }
    }

    /// The file. Page sizes are clamped to [3, 14400].
    static func imageToPdf(_ image: Pixels, widthPt: Double, heightPt: Double, title: String = "", background: (Int, Int, Int) = (255, 255, 255)) throws -> Data {
        guard image.width >= 1, image.height >= 1, image.bytesPerRow >= image.width * 4 else { throw Failure(message: "Invalid image size for PDF export.") }
        let wPt = clampPt(widthPt), hPt = clampPt(heightPt)
        let c = { (v: Int) in min(255, max(0, v)) }
        let bg = (c(background.0), c(background.1), c(background.2))

        let deflater = try Flate.Deflater()
        let rowsAtOnce = max(1, chunkPixels / image.width)
        var rgb = [UInt8](repeating: 0, count: rowsAtOnce * image.width * 3)
        var y = 0
        while y < image.height {
            let rows = min(rowsAtOnce, image.height - y)
            rgb.withUnsafeMutableBufferPointer { out in
                for r in 0..<rows {
                    let row = image.base.advanced(by: (y + r) * image.bytesPerRow).assumingMemoryBound(to: UInt8.self)
                    flatten(row, image.width, image.order, bg, out.baseAddress! + r * image.width * 3)
                }
            }
            try rgb.withUnsafeBytes { try deflater.add(UnsafeRawBufferPointer(rebasing: $0[..<(rows * image.width * 3)])) }
            y += rows
        }
        let imageData = try deflater.finish()

        var out = Data()
        var offsets = [0]
        func text(_ s: String) { out.append(contentsOf: s.utf8) }
        func beginObj() {
            offsets.append(out.count)
            text("\(offsets.count - 1) 0 obj\n")
        }
        // The binary comment marks the file as binary for transfer tools.
        out.append(contentsOf: [0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A])
        beginObj()
        text("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
        beginObj()
        text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
        beginObj()
        text("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 \(num(wPt)) \(num(hPt))] ")
        text("/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>\nendobj\n")
        let content = "q \(num(wPt)) 0 0 \(num(hPt)) 0 0 cm /Im0 Do Q\n"
        beginObj()
        text("<< /Length \(content.utf8.count) >>\nstream\n\(content)\nendstream\nendobj\n")
        beginObj()
        text("<< /Type /XObject /Subtype /Image /Width \(image.width) /Height \(image.height) ")
        text("/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length \(imageData.count) >>\nstream\n")
        out.append(imageData)
        text("\nendstream\nendobj\n")
        beginObj()
        let title = Serialize.prefix(title, 200)
        text("<< \(title.isEmpty ? "" : "/Title \(pdfString(title)) ")/Producer \(pdfString("QuickWB")) >>\nendobj\n")

        let xref = out.count
        text("xref\n0 \(offsets.count)\n0000000000 65535 f \n")
        for at in offsets.dropFirst() {
            let digits = String(at)
            text(String(repeating: "0", count: max(0, 10 - digits.count)) + digits + " 00000 n \n")
        }
        text("trailer\n<< /Size \(offsets.count) /Root 1 0 R /Info 6 0 R >>\nstartxref\n\(xref)\n%%EOF\n")
        return out
    }
}

/// zlib streams (/FlateDecode).
enum Flate {
    struct Failure: Error {}

    final class Deflater {
        private var stream = z_stream()
        private var out = Data()
        private var buffer = [UInt8](repeating: 0, count: 1 << 18)
        private var ended = false

        init(level: Int32 = Z_DEFAULT_COMPRESSION) throws {
            guard deflateInit_(&stream, level, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { throw Failure() }
        }
        deinit { if !ended { deflateEnd(&stream) } }

        private func pump(_ flush: Int32) throws {
            while true {
                let state = buffer.withUnsafeMutableBufferPointer { b -> Int32 in
                    stream.next_out = b.baseAddress
                    stream.avail_out = uInt(b.count)
                    return deflate(&stream, flush)
                }
                guard state == Z_OK || state == Z_STREAM_END || state == Z_BUF_ERROR else { throw Failure() }
                out.append(contentsOf: buffer[..<(buffer.count - Int(stream.avail_out))])
                if state == Z_STREAM_END || (flush == Z_NO_FLUSH && stream.avail_in == 0 && stream.avail_out > 0) { return }
                if flush == Z_NO_FLUSH, state == Z_BUF_ERROR { return }
            }
        }

        func add(_ bytes: UnsafeRawBufferPointer) throws {
            var at = 0
            while at < bytes.count {
                let n = min(bytes.count - at, 1 << 30)
                stream.next_in = UnsafeMutablePointer(mutating: bytes.baseAddress!.advanced(by: at).assumingMemoryBound(to: Bytef.self))
                stream.avail_in = uInt(n)
                try pump(Z_NO_FLUSH)
                at += n
            }
            stream.next_in = nil
        }

        func finish() throws -> Data {
            try pump(Z_FINISH)
            deflateEnd(&stream)
            ended = true
            return out
        }
    }

    static func deflated(_ data: Data) throws -> Data {
        let deflater = try Deflater()
        try data.withUnsafeBytes { if $0.count > 0 { try deflater.add($0) } }
        return try deflater.finish()
    }

    /// At most `limit` bytes; what could be read of a damaged stream. nil when nothing could.
    static func inflated(_ data: Data, limit: Int = 512 << 20) -> Data? {
        var stream = z_stream()
        guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return nil }
        defer { inflateEnd(&stream) }
        var out = Data()
        var buffer = [UInt8](repeating: 0, count: 1 << 17)
        var state = Z_OK
        data.withUnsafeBytes { input in
            guard let base = input.baseAddress, input.count < Int(UInt32.max) else { return }
            stream.next_in = UnsafeMutablePointer(mutating: base.assumingMemoryBound(to: Bytef.self))
            stream.avail_in = uInt(input.count)
            while state == Z_OK, out.count < limit {
                state = buffer.withUnsafeMutableBufferPointer { b in
                    stream.next_out = b.baseAddress
                    stream.avail_out = uInt(b.count)
                    return inflate(&stream, Z_NO_FLUSH)
                }
                out.append(contentsOf: buffer[..<(buffer.count - Int(stream.avail_out))])
            }
        }
        if state == Z_STREAM_END { return out }
        return out.isEmpty || out.count >= limit ? nil : out
    }
}
