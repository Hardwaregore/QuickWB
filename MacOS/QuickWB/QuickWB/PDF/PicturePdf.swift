import Foundation

/// A PDF whose pages are pictures.
enum PicturePdf {
    struct Page {
        let jpeg: Data
        let width: Int
        let height: Int
        /// In points.
        let size: PageSize
    }

    /// Asks for one page after another.
    static func make(_ count: Int, _ page: (Int) throws -> Page) rethrows -> Data {
        var out = Data([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A])
        var offsets = [Int](repeating: 0, count: 3 + count * 3)
        func text(_ s: String) { out.append(contentsOf: s.utf8) }
        func object(_ n: Int, _ s: String, _ stream: Data? = nil) {
            offsets[n] = out.count
            text("\(n) 0 obj\n\(s)")
            if let stream {
                text("\nstream\n")
                out.append(stream)
                text("\nendstream")
            }
            text("\nendobj\n")
        }
        object(1, "<< /Type /Catalog /Pages 2 0 R >>")
        object(2, "<< /Type /Pages /Kids [\((0..<count).map { "\(3 + $0 * 3) 0 R" }.joined(separator: " "))] /Count \(count) >>")
        for i in 0..<count {
            let p = try page(i + 1), n = 3 + i * 3
            let w = ImagePdf.num(p.size.width), h = ImagePdf.num(p.size.height)
            object(n, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 \(w) \(h)] /Resources << /XObject << /Im0 \(n + 2) 0 R >> >> /Contents \(n + 1) 0 R >>")
            let content = Data("q \(w) 0 0 \(h) 0 0 cm /Im0 Do Q\n".utf8)
            object(n + 1, "<< /Length \(content.count) >>", content)
            object(
                n + 2,
                "<< /Type /XObject /Subtype /Image /Width \(p.width) /Height \(p.height) /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length \(p.jpeg.count) >>",
                p.jpeg)
        }
        let start = out.count
        text("xref\n0 \(offsets.count)\n0000000000 65535 f \n")
        for at in offsets.dropFirst() {
            let s = String(at)
            text(String(repeating: "0", count: max(0, 10 - s.count)) + s + " 00000 n \n")
        }
        text("trailer\n<< /Size \(offsets.count) /Root 1 0 R >>\nstartxref\n\(start)\n%%EOF\n")
        return out
    }
}
