import AppKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// src/io/files.ts: getting files onto the board. Reading and decoding happen away from the main thread.
@MainActor enum FileImport {
    /// Max size of a single imported file (bytes). Larger files are rejected with a toast.
    nonisolated static let maxFileBytes = 50 * 1024 * 1024
    nonisolated static let maxPdfPages = 500
    nonisolated private static let maxTextChars = 4000
    /// Imported things are scaled down to fit this fraction of the viewport (screen points).
    nonisolated private static let viewportFit = 0.6
    /// Gaps in screen points (divided by zoom).
    nonisolated private static let itemGapPx = 24.0
    nonisolated private static let pageGapPx = 16.0
    /// Screen points the first page of an imported PDF is wide, where the viewport allows.
    nonisolated private static let pdfReadWidthPx = 820.0
    private static let pdfMarginPx = 24.0
    /// Screen points kept around an imported group that had to be framed.
    private static let framePaddingPx = 48.0

    nonisolated private static let imageMimeByExt = [
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml",
        "bmp": "image/bmp", "avif": "image/avif",
    ]
    nonisolated private static let proseExt: Set<String> = ["txt", "text", "md", "markdown", "log", ""]
    nonisolated private static let textExt = proseExt.union([
        "csv", "tsv", "json", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "html", "htm", "css",
        "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs",
        "php", "sh", "bash", "zsh", "sql", "swift", "lua", "r", "tex",
    ])

    // MARK: What a file is

    /// A file that was read: the web's `File`.
    struct Loaded: Sendable {
        var name: String
        /// "" when unknown.
        var mime: String
        var data: Data
    }

    nonisolated static func extOf(_ name: String) -> String {
        guard let dot = name.lastIndex(of: ".") else { return "" }
        return name[name.index(after: dot)...].lowercased()
    }

    /// Image mime for the file when it is one that browsers show, else nil.
    nonisolated static func imageMime(_ name: String, _ mime: String) -> String? {
        let t = mime.lowercased()
        if t == "image/jpg" { return "image/jpeg" }
        if t == "image/x-ms-bmp" { return "image/bmp" }
        if Serialize.safeImageMimes.contains(t) { return t }
        if t.hasPrefix("image/") { return nil }
        return imageMimeByExt[extOf(name)]
    }

    nonisolated private static func isPdf(_ file: Loaded) -> Bool { file.mime.lowercased() == "application/pdf" || extOf(file.name) == "pdf" }

    nonisolated static func isText(_ name: String, _ mime: String) -> Bool {
        let t = mime.lowercased()
        if t.hasPrefix("text/") || t == "application/json" || t == "application/xml" { return true }
        // Files without an extension and type are usually binary; only known extensions are trusted. (The system takes ".ts"
        // for a video: decoding tells.)
        let ext = extOf(name)
        return !ext.isEmpty && textExt.contains(ext) && !t.hasPrefix("image/") && !t.hasPrefix("audio/")
    }

    static func isBoardFile(_ file: ImportedFile) -> Bool {
        switch file {
        case .url(let url): url.pathExtension.lowercased() == Constants.fileExtension
        case .data(_, let name, _): extOf(name) == Constants.fileExtension
        }
    }

    // MARK: Pictures browsers cannot show

    /// A picture in a format that browsers do not show (HEIC, TIFF, PSD, camera raw ...) as a PNG or a JPEG, upright and in
    /// its own size, so that everybody sees it; nil when it cannot be read or needs no conversion.
    nonisolated static func converted(_ file: Loaded) -> Loaded? {
        guard let source = CGImageSourceCreateWithData(file.data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
            let type = (CGImageSourceGetType(source) as String?).flatMap({ UTType($0) }), let decoder = try? ImageDecoder(file.data)
        else { return nil }
        if let mime = type.preferredMIMEType?.lowercased(), Serialize.safeImageMimes.contains(mime) || imageMime("", mime) != nil { return nil }
        guard let pixels = decoder.level(decoder.firstLevel) else { return nil }
        let photo = type.conforms(to: .heic) || type.conforms(to: .heif) || type.conforms(to: .rawImage) || type.identifier.contains("jpeg")
        var name = file.name
        if let dot = name.lastIndex(of: "."), dot != name.startIndex { name = String(name[..<dot]) }
        let opaque = pixels.opaque || !hasTransparency(pixels)
        if !(photo && opaque), let png = encode(pixels, .png), png.count <= (opaque ? maxFileBytes / 5 : maxFileBytes) {
            return Loaded(name: name + ".png", mime: "image/png", data: png)
        }
        return encode(pixels, .jpeg, quality: 0.92).map { Loaded(name: name + ".jpg", mime: "image/jpeg", data: $0) }
    }

    nonisolated private static func hasTransparency(_ p: PixelBuffer) -> Bool {
        for y in 0..<p.height {
            let row = p.base.advanced(by: y * p.bytesPerRow).assumingMemoryBound(to: UInt32.self)
            for x in 0..<p.width where row[x] >> 24 != 255 { return true }
        }
        return false
    }

    /// PNG (what is transparent stays so) or JPEG (over white) bytes of a picture; nil when there is no memory for it.
    nonisolated static func encode(_ image: CGImage, _ type: UTType, quality: Double = 1) -> Data? {
        let out = NSMutableData()
        guard let to = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(
            to, image,
            [kCGImageDestinationLossyCompressionQuality: quality, kCGImageDestinationBackgroundColor: CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1)]
                as CFDictionary)
        return CGImageDestinationFinalize(to) ? out as Data : nil
    }

    nonisolated private static func encode(_ pixels: PixelBuffer, _ type: UTType, quality: Double = 1) -> Data? {
        pixels.image.flatMap { encode($0, type, quality: quality) }
    }

    // MARK: Reading

    private enum Reading: Sendable {
        case file(Loaded)
        case refused(String)
    }

    nonisolated private static func displayName(_ file: ImportedFile) -> String {
        switch file {
        case .url(let url): url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
        case .data(_, let name, _): name.isEmpty ? "file" : name
        }
    }

    nonisolated private static func tooLarge(_ name: String) -> String { "\(name) is too large (max \(maxFileBytes / 1024 / 1024) MB)." }

    /// Reads a file into memory: what the board keeps must not change with the file on disk.
    nonisolated private static func read(_ file: ImportedFile) -> Reading {
        let name = displayName(file)
        switch file {
        case .data(let data, _, let mime):
            return data.count > maxFileBytes ? .refused(tooLarge(name)) : .file(Loaded(name: name, mime: mime, data: data))
        case .url(var url):
            url.removeAllCachedResourceValues()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            if values?.isDirectory == true { return .refused("\(name) is a folder; only files can be added.") }
            if let size = values?.fileSize, size > maxFileBytes { return .refused(tooLarge(name)) }
            guard let data = try? Data(contentsOf: url) else { return .refused("Could not add \(name).") }
            if data.count > maxFileBytes { return .refused(tooLarge(name)) }
            return .file(Loaded(name: name, mime: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "", data: data))
        }
    }

    // MARK: Blocks

    /// Elements laid out relative to (0, 0) with their combined size.
    private struct Block: Sendable {
        let els: [WBElement]
        let w: Double
        let h: Double
        /// The pages of a PDF.
        var pdf = false
    }

    private struct Settings: Sendable {
        let z: Double
        /// Viewport in points (may be 0 x 0 before the first layout).
        let vw: Double
        let vh: Double
        let style: Style
        let prefs: Style
    }

    private struct Made: Sendable {
        var block: Block?
        var asset: Asset?
        var error: String?
    }

    /// Uniform factor (<= 1) so a w x h box fits within 60% of the viewport.
    nonisolated private static func fitFactor(_ s: Settings, _ w: Double, _ h: Double) -> Double {
        guard s.vw > 0, s.vh > 0, w > 0, h > 0 else { return 1 }
        return min(1, s.vw * viewportFit / w, s.vh * viewportFit / h)
    }

    nonisolated private static func fileCard(_ s: Settings, _ file: Loaded, mime: String? = nil, error: String? = nil) -> Made {
        let type = [mime, file.mime].compactMap { $0 }.first { !$0.isEmpty } ?? "application/octet-stream"
        let asset = AssetStore.assetFromBlob(file.data, file.name, type)
        var style = s.style
        style.fontSize = 14 / s.z
        let el = Elements.createFile((id: asset.id, name: asset.name, mime: asset.mime, size: Double(file.data.count)), Point(0, 0), s.z, style)
        return Made(block: Block(els: [el], w: el.w, h: el.h), asset: asset, error: error)
    }

    nonisolated private static func imageBlock(_ s: Settings, _ file: Loaded, _ mime: String) async -> Made {
        guard let size = try? await ImageCache.measureImage(file.data, mime) else {
            return fileCard(s, file, error: "Could not read the image \(file.name); added it as a file.")
        }
        let k = fitFactor(s, size.width, size.height)
        let w = size.width * k / s.z
        let h = size.height * k / s.z
        let asset = AssetStore.assetFromBlob(file.data, file.name, mime)
        return Made(block: Block(els: [Elements.createImage(asset.id, Rect(x: 0, y: 0, w: w, h: h), s.style)], w: w, h: h), asset: asset)
    }

    nonisolated private static func textBlock(_ s: Settings, _ file: Loaded) -> Made {
        // UTF-8 uses at most 4 bytes per character, so anything bigger is certainly too long.
        if file.data.count > maxTextChars * 4 { return fileCard(s, file) }
        // Not text after all: keep the original bytes as a file card.
        guard let decoded = TextDecoding.decodeTextBytes(file.data) else { return fileCard(s, file, mime: "application/octet-stream") }
        var text = decoded.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        if text.unicodeScalars.first == "\u{FEFF}" { text.unicodeScalars.removeFirst() }
        text = Download.trimEnd(text)
        if text.isEmpty || text.utf16.count > maxTextChars { return fileCard(s, file) }
        let mime = file.mime.lowercased()
        let mono = !proseExt.contains(extOf(file.name)) || (!mime.isEmpty && !mime.hasPrefix("text/plain") && !mime.hasPrefix("text/markdown"))
        var prefs = s.prefs
        if mono { prefs.fontFamily = .mono }
        let el = Elements.createText(Point(0, 0), text, Elements.styleForTool(prefs, s.z, .text))
        return Made(block: Block(els: [el], w: el.w, h: el.h))
    }

    /// Screen points an imported PDF's first page is shown wide in a viewport `vw` points wide.
    nonisolated static func pdfReadingWidth(_ vw: Double) -> Double { vw > 0 ? min(pdfReadWidthPx, max(1, vw - 2 * 24)) : pdfReadWidthPx }

    /// The PDF itself is kept as one asset; every page is an image element that names it and its page number, rendered when
    /// shown (PdfPageCache).
    nonisolated private static func pdfBlock(_ s: Settings, _ file: Loaded) -> Made {
        var sizes: [PageSize] = []
        let total: Int
        do {
            let source = try PdfSource(file.data)
            total = source.numPages
            for page in 1...max(1, min(total, maxPdfPages)) { sizes.append(try source.pageSize(page)) }
        } catch {
            var locked = false
            if case PdfPageCache.PageError.locked = error { locked = true }
            return fileCard(
                s, file, mime: "application/pdf",
                error: locked ? "\(file.name) is password-protected; added it as a file." : "Could not render \(file.name); added it as a file.")
        }
        guard let first = sizes.first else { return fileCard(s, file, mime: "application/pdf") }
        let asset = AssetStore.assetFromBlob(file.data, file.name, "application/pdf")
        // World units per point, one factor for all pages so they keep their relative sizes.
        let k = pdfReadingWidth(s.vw) / max(first.width, 1) / s.z
        let stack = PdfGeometry.stackPages(sizes.map { PageSize(width: $0.width * k, height: $0.height * k) }, pageGapPx / s.z)
        // Pages are paper: opaque whatever the drawing opacity is.
        var style = s.style
        style.opacity = 1
        let els = stack.rects.enumerated().map { i, r in Elements.createImage(asset.id, r, style, page: i + 1) }
        return Made(
            block: Block(els: els, w: stack.w, h: stack.h, pdf: true), asset: asset,
            error: total > maxPdfPages ? "Only the first \(maxPdfPages) of \(total) pages of \(file.name) were added." : nil)
    }

    nonisolated private static func block(_ s: Settings, _ given: ImportedFile) async -> Made {
        let file: Loaded
        switch read(given) {
        case .refused(let why): return Made(error: why)
        case .file(let read): file = read
        }
        let mime = imageMime(file.name, file.mime)
        if mime != nil || file.mime.lowercased().hasPrefix("image/") {
            // Also a picture that is not what its name says (a HEIC called .png).
            if mime != "image/svg+xml", let shown = converted(file) { return await imageBlock(s, shown, shown.mime) }
            if let mime { return await imageBlock(s, file, mime) }
        }
        if isPdf(file) { return pdfBlock(s, file) }
        if isText(file.name, file.mime) { return textBlock(s, file) }
        return fileCard(s, file)
    }

    /// Row layout with wrapping; returns the translated elements.
    nonisolated private static func layoutBlocks(_ s: Settings, _ blocks: [Block]) -> [WBElement] {
        let gap = itemGapPx / s.z
        let maxRow = (s.vw > 0 ? s.vw : 1000) * 3 / s.z
        var out: [WBElement] = []
        var x = 0.0, y = 0.0, rowH = 0.0
        for b in blocks {
            if x > 0, x + b.w > maxRow {
                x = 0
                y += rowH + gap
                rowH = 0
            }
            for el in b.els { out.append(Elements.translateElement(el, x, y)) }
            x += b.w + gap
            rowH = max(rowH, b.h)
        }
        return out
    }

    // MARK: Showing them

    /// If the just-inserted (selected) group is not fully visible in the part of the viewport the chrome leaves free (see
    /// ChromeLayout.freeArea, which includes the style panel the new selection opens), frame it there: a zoomToRect-style fit
    /// with padding that never zooms IN beyond the current zoom (it only pans, or zooms out).
    private static func frameImported(_ app: BoardApp) {
        let store = app.store
        let vp = store.viewport
        guard let box = Elements.contentBounds(store.selectedElements()), vp.w > 0, vp.h > 0 else { return }
        let area = app.chrome.freeArea(vp.w, vp.h)
        let s = CameraMath.worldRectToScreen(store.camera, box)
        if s.x >= area.x, s.y >= area.y, s.x + s.w <= area.x + area.w, s.y + s.h <= area.y + area.h { return }
        let pad = min(framePaddingPx, area.w / 8, area.h / 8)
        let fit = CameraMath.fitRect(box, Viewport(w: area.w, h: area.h), pad, maxZoom: store.camera.z)
        store.setCamera(Camera(x: fit.x - area.x / fit.z, y: fit.y - area.y / fit.z, z: fit.z))
    }

    /// Show the first page of a new PDF from its top, as wide as it is (zooming out if the space the chrome leaves is
    /// narrower), so scrolling runs down the document.
    private static func frameFirstPage(_ app: BoardApp, _ id: String) {
        let store = app.store
        let vp = store.viewport
        guard let page = store.getElement(id), page.w > 0, vp.w > 0, vp.h > 0 else { return }
        let area = app.chrome.freeArea(vp.w, vp.h)
        let pad = min(pdfMarginPx, area.w / 16)
        let z = min(store.camera.z, (area.w - 2 * pad) / page.w)
        guard z > 0 else { return }
        store.setCamera(Camera(x: page.x + page.w / 2 - (area.x + area.w / 2) / z, y: page.y - (area.y + pad) / z, z: z))
    }

    /// Import arbitrary files onto the board, laid out left-to-right (wrapping into rows) and centred on `at` (default:
    /// viewport centre); selects them and commits once. Sizes are relative to the current zoom so new things appear at a
    /// sensible on-screen size. If the whole group (e.g. stacked PDF pages) is then not fully visible, the camera frames it.
    ///  - Images (png, jpeg, gif, webp, svg, bmp, avif; others are converted): image element. Natural size / zoom, scaled down
    ///    to fit within 60% of the viewport.
    ///  - PDF: the original bytes become one asset and every page (the first 500; toast if truncated) an image element with
    ///    `page`, stacked vertically with a gap, the first one 820 points wide on screen. If only PDFs were imported, the
    ///    camera shows the first page from its top. A PDF that can not be opened becomes a file card.
    ///  - Plain text (text/*, .md, .txt, .csv, .json, .log ...) up to 4000 chars: a text element (mono font for code-like
    ///    types), decoded by decodeTextBytes. Longer ones, and bytes that do not decode as text: file card.
    ///  - Anything else: file card; the payload is kept as an asset and can be saved again.
    /// Shows a toast for rejected / failed files, never throws.
    static func importFiles(_ app: BoardApp, _ files: [ImportedFile], _ at: Point? = nil) async {
        let store = app.store
        // A view-only board takes nothing (say so before any file is read).
        if store.readOnly { store.onRefused?(); return }
        let z = store.camera.z > 0 && store.camera.z.isFinite ? store.camera.z : 1
        let s = Settings(z: z, vw: store.viewport.w, vh: store.viewport.h, style: Elements.styleForTool(store.prefs, z, .select), prefs: store.prefs)
        let epoch = store.documentEpoch
        // A few at a time, in order.
        let made = await withTaskGroup(of: (Int, Made).self) { group in
            var out = [Made?](repeating: nil, count: files.count)
            var next = 0
            func start() {
                guard next < files.count else { return }
                let i = next
                let file = files[i]
                next += 1
                group.addTask(priority: .userInitiated) { @concurrent in (i, await block(s, file)) }
            }
            for _ in 0..<4 { start() }
            for await (i, m) in group {
                out[i] = m
                start()
            }
            return out.compactMap { $0 }
        }
        // Meanwhile another board was opened here, or this one became view only.
        guard store.documentEpoch == epoch else { return }
        if store.readOnly { store.onRefused?(); return }
        let blocks = made.compactMap(\.block)
        for m in made { if let asset = m.asset { store.assets.put(asset) } }
        let els = layoutBlocks(s, blocks)
        if let first = els.first {
            var center = at.flatMap { $0.x.isFinite && $0.y.isFinite ? $0 : nil }
            // Only PDFs: it is the first page that goes where new things go, not the middle of the stack.
            let reading = blocks.allSatisfy(\.pdf)
            if reading, let box = Elements.elementsAABB(els) {
                let c = center ?? BoardActions.viewportCenter(store)
                center = Point(c.x + (box.x + box.w / 2) - (first.x + first.w / 2), c.y + (box.y + box.h / 2) - (first.y + first.h / 2))
            }
            BoardActions.insertElements(store, els, center)
            // The style panel opens for the new selection: framing measures it.
            await app.layoutChrome()
            if reading { frameFirstPage(app, first.id) } else { frameImported(app) }
        }
        let errors = made.compactMap(\.error)
        if let first = errors.first { app.toast(first + (errors.count > 1 ? " (+\(errors.count - 1) more)" : ""), .error) }
    }

    /// Open panel -> importFiles.
    static func insertFilesDialog(_ app: BoardApp) async {
        let files = await Download.pickFiles([], true, "Add", app.window.nsWindow)
        if !files.isEmpty { await importFiles(app, files.map(ImportedFile.url)) }
    }

    /// Dropped or handed over: a board file opens as a board (after asking, as openBoardDialog does), the rest is added.
    static func take(_ app: BoardApp, _ files: [ImportedFile], _ at: Point?) async {
        let rest = files.filter { !isBoardFile($0) }
        guard let board = files.first(where: isBoardFile) else { return await importFiles(app, rest, at) }
        await BoardFiles.openBoardFile(app, board)
        if !rest.isEmpty { await importFiles(app, rest) }
    }
}
