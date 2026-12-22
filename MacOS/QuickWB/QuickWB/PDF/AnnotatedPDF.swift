import CoreGraphics
import Foundation
import UniformTypeIdentifiers

/// src/pdf/export.ts, "Export annotated PDF": the ORIGINAL document with what the user drew over its pages stamped on.
///
/// Every original page is kept as it is (vector content, text). For each page element, everything above it on the board that
/// reaches onto it is rendered in light-theme colours to transparent pictures, clipped to the page, and drawn over that page;
/// highlighter strokes get pictures of their own, stamped with the Multiply blend so the text under them stays readable. A
/// page shown more than once on the board gets an extra copy for each further set of annotations. A document that cannot be
/// edited (encrypted, damaged) is saved as pictures of its pages instead.
enum AnnotatedPDF {
    static func isPdfPage(_ el: WBElement) -> Bool { pdfPage(el) != nil }

    /// Asset and page number of a page of a PDF.
    static func pdfPage(_ el: WBElement) -> (assetId: String, page: Int)? {
        if case .image(let assetId, let page?) = el.content { return (assetId, page) }
        return nil
    }

    /// Asset id of the PDF the selection is about, or nil: pages of one document, alone or with things drawn on them. A wider
    /// selection ("select all" on a board with more on it) is an ordinary export.
    @MainActor static func selectedPdfAsset(_ store: Store) -> String? {
        let selected = store.selectedElements()
        let pages = selected.filter { pdfPage($0).map { store.assets.has($0.assetId) } ?? false }
        guard let assetId = pages.first.flatMap(pdfPage)?.assetId else { return nil }
        let boxes = pages.map(Elements.renderBounds)
        let all = selected.allSatisfy { el in
            if let page = pdfPage(el) { return page.assetId == assetId }
            let b = Elements.renderBounds(el)
            return boxes.contains { Geometry.rectsIntersect($0, b) }
        }
        return all ? assetId : nil
    }

    /// The topmost PDF page under a world point, locked or not.
    static func pdfPageAt(_ elements: some Sequence<WBElement>, _ world: Point, _ tolerance: Double) -> WBElement? {
        Elements.hitTestAll(elements.filter(isPdfPage), world, tolerance, includeLocked: true)
    }

    // MARK: What goes on which page

    struct Overlay: Sendable {
        var highlighter: Bool
        var elements: [WBElement]
        /// The part of the page they reach.
        var part: UnitRect
    }

    struct PageStamp: Sendable {
        /// 1-based page of the original.
        let page: Int
        /// Stamp onto an extra copy of the page: another element already uses the original.
        let copy: Bool
        let element: WBElement
        /// Bottom first.
        let overlays: [Overlay]
    }

    /// Beyond this many alternations, all highlighting goes under all the rest.
    private static let maxOverlays = 8

    /// The part of a page element (fractions of the page) that a world rect reaches, or nil.
    static func partOnPage(_ page: WBElement, _ bounds: Rect) -> UnitRect? {
        guard bounds.x.isFinite, bounds.y.isFinite, bounds.w.isFinite, bounds.h.isFinite else { return .whole }
        return PdfGeometry.visibleUnitRect(
            cx: page.x - bounds.x + page.w / 2, cy: page.y - bounds.y + page.h / 2, cos: cos(page.rotation), sin: sin(page.rotation), w: page.w, h: page.h,
            Viewport(w: bounds.w, h: bounds.h))
    }

    private struct Item {
        let el: WBElement
        let bounds: Rect
        let highlighter: Bool
    }

    private static func overlaysFor(_ page: WBElement, _ above: some Sequence<Item?>) -> [Overlay] {
        var runs: [Overlay] = []
        func add(_ highlighter: Bool, _ el: WBElement, _ part: UnitRect) {
            if let last = runs.last, last.highlighter == highlighter {
                runs[runs.count - 1].elements.append(el)
                runs[runs.count - 1].part = PdfGeometry.unionUnit(last.part, part)
            } else {
                runs.append(Overlay(highlighter: highlighter, elements: [el], part: part))
            }
        }
        let items = above.compactMap { item in item.flatMap { i in partOnPage(page, i.bounds).map { (i, $0) } } }
        for (item, part) in items { add(item.highlighter, item.el, part) }
        if runs.count <= maxOverlays { return runs }
        runs = []
        for highlighter in [true, false] {
            for (item, part) in items where item.highlighter == highlighter { add(highlighter, item.el, part) }
        }
        return runs
    }

    /// What to stamp onto which page of the PDF `assetId`, in page order.
    static func planStamps(_ elements: some Sequence<WBElement>, _ assetId: String) -> [PageStamp] {
        let elements = Array(elements)
        guard elements.contains(where: { pdfPage($0)?.assetId == assetId }) else { return [] }
        // Measured once: a long document looks at everything above each of its pages.
        let items = elements.map { el -> Item? in
            if isPdfPage(el) { return nil }
            var highlighter = false
            if case .path(_, let h, _) = el.content { highlighter = h }
            return Item(el: el, bounds: Elements.renderBounds(el), highlighter: highlighter)
        }
        var stamps: [PageStamp] = []
        var used = Set<Int>()
        for (i, el) in elements.enumerated() {
            guard let page = pdfPage(el), page.assetId == assetId, el.w > 0, el.h > 0 else { continue }
            let overlays = overlaysFor(el, items[(i + 1)...])
            if overlays.isEmpty { continue }
            stamps.append(PageStamp(page: page.page, copy: used.contains(page.page), element: el, overlays: overlays))
            used.insert(page.page)
        }
        return stamps.enumerated().sorted { ($0.element.page, $0.offset) < ($1.element.page, $1.offset) }.map(\.element)
    }

    // MARK: Building the file

    /// A picture of an overlay, and the part of the page it covers.
    struct Picture: Sendable {
        let pixels: PixelBuffer
        let part: UnitRect
    }

    struct Failure: Error { let message: String }

    /// Resolution of rasterised pages, and their largest side.
    private static let rasterScale = 150.0 / 72
    private static let rasterMaxSide = 4000.0

    typealias Draw = (_ stamp: PageStamp, _ overlay: Overlay, _ size: PageSize) async throws -> Picture

    private static func stampDocument(_ data: Data, _ stamps: [PageStamp], _ draw: Draw, _ progress: (Int, Int) -> Void) async throws -> Data {
        let doc = try PdfStamper(data)
        if (stamps.map(\.page).max() ?? 1) > doc.pages.count { throw PdfEditFailure.missingPages }
        // Copies are made before anything is drawn on the originals.
        let targets = stamps.map { s in s.copy ? doc.copy(doc.pages[s.page - 1]) : doc.pages[s.page - 1] }
        for (i, stamp) in stamps.enumerated() {
            progress(i, stamps.count)
            let page = targets[i]
            for overlay in stamp.overlays {
                try Task.checkCancellation()
                let picture = try await draw(stamp, overlay, page.size)
                try doc.draw(picture.pixels, on: page, part: picture.part, multiply: overlay.highlighter)
            }
        }
        return try doc.save()
    }

    /// The pages as pictures.
    static func rasterise(_ original: Data) throws -> Data {
        let source = try PdfSource(original)
        return try PicturePdf.make(source.numPages) { n in
            try autoreleasepool {
                let size = try source.pageSize(n)
                let scale = min(rasterScale, rasterMaxSide / max(size.width, size.height, 1))
                let width = max(1, Int(Geometry.jsRound(size.width * scale))), height = max(1, Int(Geometry.jsRound(size.height * scale)))
                guard let jpeg = FileImport.encode(try source.draw(n, scale, 0, 0, width, height), .jpeg, quality: 0.92) else {
                    throw Failure(message: "The page is too large for this Mac.")
                }
                return PicturePdf.Page(jpeg: jpeg, width: width, height: height, size: size)
            }
        }
    }

    /// The annotated file. `rasterised`: the original could not be edited, so its pages are pictures.
    static func buildAnnotatedPdf(
        _ original: Data, _ stamps: [PageStamp], draw: Draw, progress: (_ done: Int, _ total: Int) -> Void = { _, _ in }
    ) async throws -> (data: Data, rasterised: Bool) {
        do {
            return (try await stampDocument(original, stamps, draw, progress), false)
        } catch let error as PdfEditFailure {
            NSLog("QuickWB: could not edit the PDF, saving pictures of its pages instead: %@", String(describing: error))
            let count = try PdfSource(original).numPages
            // Pages that are not there have nothing to be drawn on.
            return (try await stampDocument(rasterise(original), stamps.filter { $0.page <= count }, draw, progress), true)
        }
    }

    // MARK: Pictures of the annotations

    /// Overlay resolution: 3 px per point (216 dpi), within limits.
    private static let overlayPxPerPt = 3.0
    private static let overlayMaxPixels = 12_000_000.0

    /// Render an overlay as seen in the page element's own frame (upright, whatever the element's position, size and rotation
    /// on the board).
    static func renderOverlay(_ images: ImageCache, _ page: WBElement, _ overlay: Overlay, _ size: PageSize) async throws -> Picture {
        let part = overlay.part
        // The part in the element's frame, world units from its top-left corner.
        let lx = part.u0 * page.w, ly = part.v0 * page.h
        let lw = (part.u1 - part.u0) * page.w, lh = (part.v1 - part.v0) * page.h
        // Pixels per world unit. A turned page is first drawn into the box around it, which is up to twice as large.
        let z = min(
            overlayPxPerPt * max(size.width / page.w, size.height / page.h),
            (overlayMaxPixels / lw / lh).squareRoot() / (page.rotation == 0 ? 1 : 2.0.squareRoot()), PdfGeometry.maxCanvasSide / 2 / max(lw, lh))
        func pixels(_ v: Double) -> Int { v.isFinite ? Int(max(1, min(PdfGeometry.maxCanvasSide, (v * z).rounded(.up)))) : 1 }
        let width = pixels(lw), height = pixels(lh)

        func draw(_ x: Double, _ y: Double, _ w: Int, _ h: Int) async throws -> PixelBuffer {
            let camera = Camera(x: x, y: y, z: z)
            let viewport = Viewport(w: Double(w), h: Double(h))
            guard let buffer = PixelBuffer(w, h) else { throw Failure(message: "The page is too large for this Mac.") }
            await images.renderWhenReady(overlay.elements, camera, viewport, 1) { ready in
                guard let cg = PixelTarget(buffer).context(1) else { return }
                Renderer.renderScene(cg, overlay.elements, camera, viewport, RenderOptions(theme: .light, pixelRatio: 1, images: ready, editingId: nil))
            }
            return buffer
        }

        let out: PixelBuffer
        if page.rotation == 0 {
            out = try await draw(page.x + lx, page.y + ly, width, height)
        } else {
            // Draw the box around the turned part upright, then turn that back.
            let c = cos(page.rotation), s = sin(page.rotation)
            let cx = page.x + page.w / 2, cy = page.y + page.h / 2
            let corners = [(lx, ly), (lx + lw, ly), (lx + lw, ly + lh), (lx, ly + lh)].map { p in
                let dx = p.0 - page.w / 2, dy = p.1 - page.h / 2
                return (x: cx + dx * c - dy * s, y: cy + dx * s + dy * c)
            }
            let ox = corners.map(\.x).min() ?? 0, oy = corners.map(\.y).min() ?? 0
            let box = try await draw(ox, oy, pixels((corners.map(\.x).max() ?? 0) - ox), pixels((corners.map(\.y).max() ?? 0) - oy))
            guard let turned = PixelBuffer(width, height), let cg = PixelTarget(turned).context(1), let picture = box.image else {
                throw Failure(message: "The page is too large for this Mac.")
            }
            cg.interpolationQuality = .high
            cg.translateBy(x: (page.w / 2 - lx) * z, y: (page.h / 2 - ly) * z)
            cg.rotate(by: -page.rotation)
            cg.translateBy(x: (ox - cx) * z, y: (oy - cy) * z + Double(box.height))
            cg.scaleBy(x: 1, y: -1)
            cg.draw(picture, in: CGRect(x: 0, y: 0, width: box.width, height: box.height))
            out = turned
        }
        // Rounding up to whole pixels widened the picture a fraction.
        return Picture(
            pixels: out,
            part: UnitRect(u0: part.u0, v0: part.v0, u1: part.u0 + Double(width) / z / page.w, v1: part.v0 + Double(height) / z / page.h))
    }

    // MARK: The action

    /// Progress is reported every this many pages.
    private static let progressEvery = 10
    @MainActor private static var exporting = false

    /// Save the original PDF with what was drawn over its pages stamped on.
    @MainActor static func exportAnnotatedPdf(_ app: BoardApp, _ assetId: String) async {
        if exporting { return app.toast("A PDF is already being exported.") }
        guard let asset = app.store.assets.get(assetId) else { return app.toast("The PDF’s data is missing.", .error) }
        exporting = true
        defer { exporting = false }
        var name = asset.name
        if name.lowercased().hasSuffix(".pdf") { name.removeLast(4) }
        if name.isEmpty { name = Download.timestampedName("quickwb") }
        guard let url = await Download.chooseDestination("\(name)-annotated.pdf", .pdf, app.window.nsWindow) else { return }
        do {
            app.toast("Preparing the annotated PDF…")
            // Annotations with math are measured and drawn typeset.
            await MathSync.ensureMathReady(app.store.elements)
            app.images.prune()
            let elements = app.store.elements
            let images = app.images
            let result = try await Task.detached(priority: .userInitiated) { [weak app] in
                try await buildAnnotatedPdf(asset.data, planStamps(elements, assetId)) { stamp, overlay, size in
                    try await renderOverlay(images, stamp.element, overlay, size)
                } progress: { [weak app] done, total in
                    if done > 0, done % progressEvery == 0 { Task { @MainActor [weak app] in app?.toast("Annotating page \(done + 1) of \(total)…") } }
                }
            }.value
            try await Download.write(result.data, to: url)
            app.toast(
                result.rasterised
                    ? "Exported annotated PDF. The original is protected or damaged, so its pages were saved as pictures." : "Exported annotated PDF")
        } catch PdfPageCache.PageError.locked {
            app.toast("This PDF is password-protected, so it can not be exported.", .error)
        } catch {
            NSLog("QuickWB: PDF export failed: %@", error.logged)
            app.toast("Could not export the PDF.", .error)
        }
    }
}
