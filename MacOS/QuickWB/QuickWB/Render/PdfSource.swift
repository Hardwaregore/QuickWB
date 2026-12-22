import CoreGraphics
import Foundation
import PDFKit

/// A PDF drawn by the system (src/pdf/pdfjs.ts): pages with their annotations, on white, honouring /Rotate, the crop box
/// and UserUnit. Throws for files that are not PDFs, for locked ones and for pages that take for ever. Any thread, one page
/// at a time.
final class PdfSource: PageSource, @unchecked Sendable {
    /// Seconds to wait for a page. Large plans take a few.
    static let patience = 30.0
    private let file: OwnThread.File
    private let patience: Double
    let numPages: Int
    /// Held while a page is worked on.
    private let turn = NSLock()
    /// Guarded by `turn`. nil after a thread was lost in it: the other pages need another one.
    private var doc: OwnThread.Kept<PDFDocument>?

    init(_ data: Data, patience: Double = PdfSource.patience) throws {
        file = OwnThread.File(data)
        self.patience = patience
        (doc, numPages) = try Self.open(file, patience)
    }

    /// PDFKit leaves out the pictures of marked text in files that say they are older than version 1.4, as those that macOS writes do.
    private static func modern(_ data: Data) -> Data {
        guard let at = data.prefix(1024).range(of: Data("%PDF-1.".utf8))?.upperBound, at < data.endIndex, (0x30...0x33).contains(data[at]) else { return data }
        var data = data
        data[at] = 0x34
        return data
    }

    private static func open(_ file: OwnThread.File, _ patience: Double) throws -> (OwnThread.Kept<PDFDocument>, Int) {
        try OwnThread.wait(file, 0, seconds: patience) {
            guard let doc = PDFDocument(data: modern(file.data)), doc.pageCount > 0 else { throw PdfPageCache.PageError.unreadable }
            // A document with an empty user password opens by itself.
            if doc.isLocked { throw PdfPageCache.PageError.locked }
            return (OwnThread.Kept(doc), doc.pageCount)
        }
    }

    /// `work` with page n (1-based).
    private func with<T>(_ n: Int, _ work: @escaping (Frame) throws -> T) throws -> T {
        guard n >= 1, n <= numPages else { throw PdfPageCache.PageError.missing }
        return try turn.withLock {
            let doc = try doc ?? Self.open(file, patience).0
            self.doc = doc
            do {
                return try OwnThread.wait(file, n, seconds: patience) { try work(Self.frame(doc.object, n)) }
            } catch is OwnThread.GaveUp {
                self.doc = nil
                throw PdfPageCache.PageError.unreadable
            }
        }
    }

    private struct Frame {
        let page: PDFPage
        /// Shown part of the page in its own coordinates.
        let box: PdfGeometry.PdfBox
        let rotation: Int
        let unit: Double
        var size: PageSize {
            let sideways = rotation == 90 || rotation == 270
            return PageSize(width: (sideways ? box.height : box.width) * unit, height: (sideways ? box.width : box.height) * unit)
        }
    }

    private static func frame(_ doc: PDFDocument, _ n: Int) throws -> Frame {
        guard let page = doc.page(at: n - 1) else { throw PdfPageCache.PageError.missing }
        func box(_ kind: PDFDisplayBox) -> PdfGeometry.PdfBox {
            let r = page.bounds(for: kind)
            return PdfGeometry.PdfBox(x: r.minX, y: r.minY, width: r.width, height: r.height)
        }
        var unit: CGPDFReal = 1
        if let dict = page.pageRef?.dictionary, CGPDFDictionaryGetNumber(dict, "UserUnit", &unit), !(unit > 0 && unit.isFinite) { unit = 1 }
        return Frame(
            page: page, box: PdfGeometry.visibleBox(box(.cropBox), box(.mediaBox)), rotation: PdfGeometry.normalizeRotation(Double(page.rotation)),
            unit: Double(unit))
    }

    // (Whoever asks: it takes a while.)
    @concurrent func size(_ page: Int) async throws -> PageSize { try pageSize(page) }

    @concurrent func render(_ page: Int, _ scale: Double, _ x: Double, _ y: Double, _ width: Int, _ height: Int) async throws -> CGImage {
        try draw(page, scale, x, y, width, height)
    }

    func pageSize(_ page: Int) throws -> PageSize {
        try with(page) { f in
            let size = f.size
            guard size.width > 0, size.height > 0, size.width.isFinite, size.height.isFinite else { throw PdfPageCache.PageError.unreadable }
            return size
        }
    }

    func draw(_ page: Int, _ scale: Double, _ x: Double, _ y: Double, _ width: Int, _ height: Int) throws -> CGImage {
        try with(page) { f in
            guard let buffer = PixelBuffer(width, height, opaque: true), let ctx = buffer.context() else { throw PdfPageCache.PageError.tooLarge }
            ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            ctx.interpolationQuality = .high
            // The shown page has its lower-left corner at the origin, one unit per point.
            ctx.translateBy(x: -x, y: Double(height) + y - f.size.height * scale)
            ctx.scaleBy(x: scale, y: scale)
            Self.place(ctx, f.box, f.rotation, f.unit)
            ctx.clip(to: CGRect(x: f.box.x, y: f.box.y, width: f.box.width, height: f.box.height))
            if let ref = f.page.pageRef { ctx.drawPDFPage(ref) }
            PdfAnnotations.draw(f.page, in: ctx)
            guard let image = buffer.image else { throw PdfPageCache.PageError.tooLarge }
            return image
        }
    }

    /// Maps the page's own coordinates to the shown page (y up, origin at its lower left).
    private static func place(_ ctx: CGContext, _ box: PdfGeometry.PdfBox, _ rotation: Int, _ unit: Double) {
        ctx.scaleBy(x: unit, y: unit)
        switch rotation {
        case 90: ctx.concatenate(CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: box.width))
        case 180: ctx.concatenate(CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: box.width, ty: box.height))
        case 270: ctx.concatenate(CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: box.height, ty: 0))
        default: break
        }
        ctx.translateBy(x: -box.x, y: -box.y)
    }
}
