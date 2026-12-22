import AppKit
import Foundation
import UniformTypeIdentifiers

/// src/io/export.ts: PNG / PDF export.
///
/// Flow: actions.startExport -> beginExport(): the board enters 'export' mode with an automatic crop; the user adjusts the
/// crop on the board (crop tool) or presses "Auto crop"; the export bar then calls exportAndDownload().
@MainActor enum ExportIO {
    enum ExportFormat: String, Sendable, CaseIterable { case png, pdf }

    struct ExportSettings: Sendable, Equatable {
        var format: ExportFormat = .png
        /// Multiplier on exportBaseScale(): 1, 2 or 4.
        var multiplier: Double = 1
        /// Paint the theme background (false = transparent; forced true for PDF).
        var background = true
    }

    /// Something to say to the user as it is.
    struct Failure: Error { let message: String }

    /// Fraction of the content's longer side added as padding on every side.
    nonisolated private static let autoCropPadding = 0.04
    /// Screen points of the web's board (CSS px) -> PostScript points.
    nonisolated private static let ptPerPx = 0.75

    /// What beginExport remembers of a board, one per window.
    private final class Session {
        let camera: Camera
        init(_ camera: Camera) { self.camera = camera }
    }
    private static let sessions = NSMapTable<Store, Session>.weakToStrongObjects()
    /// The scale of the last session is kept after it ended, as on the web.
    private static let scales = NSMapTable<Store, NSNumber>.weakToStrongObjects()

    /// Automatic crop: contentBounds(elements) grown on every side by 4% of its longer side (so the padding is
    /// zoom-independent). nil when there is nothing on the board.
    nonisolated static func autoCrop(_ elements: some Sequence<WBElement>) -> Rect? {
        guard let b = Elements.contentBounds(elements), b.x.isFinite, b.y.isFinite, b.w.isFinite, b.h.isFinite else { return nil }
        let pad = max(b.w, b.h) * autoCropPadding
        return Rect(x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad)
    }

    /// Enter export mode:
    ///  1. remember the camera (endExport restores it exactly) and base scale = its zoom (see exportBaseScale),
    ///  2. store.setMode(.export),
    ///  3. crop = autoCrop(elements), or, for an empty board, the visible world rect inset by 15%,
    ///  4. if the crop is not comfortably visible (not fully inside the viewport, or smaller than 1/4 of it),
    ///     zoomToRect(crop, 96 points of padding).
    static func beginExport(_ store: Store) {
        if store.mode == .export { return }
        sessions.setObject(Session(store.camera), forKey: store)
        scales.setObject(NSNumber(value: store.camera.z), forKey: store)
        store.setMode(.export)
        let vp = store.viewport
        let v = CameraMath.visibleWorldRect(store.camera, vp)
        let crop = autoCrop(store.elements) ?? Rect(x: v.x + v.w * 0.15, y: v.y + v.h * 0.15, w: v.w * 0.7, h: v.h * 0.7)
        store.setCrop(crop)
        guard vp.w > 0, vp.h > 0 else { return }
        let s = CameraMath.worldRectToScreen(store.camera, crop)
        let inside = s.x >= 0 && s.y >= 0 && s.x + s.w <= vp.w && s.y + s.h <= vp.h
        let small = s.w < vp.w / 4 && s.h < vp.h / 4
        if !inside || small { BoardActions.zoomToRect(store, crop, 96) }
    }

    /// Leave export mode (cancel or after a successful export): restore the camera remembered by beginExport, so the user's
    /// view is identical before and after an export session at any zoom depth, then store.setMode(.board).
    static func endExport(_ store: Store) {
        if store.mode == .export, let session = sessions.object(forKey: store) { store.setCamera(session.camera) }
        sessions.removeObject(forKey: store)
        store.setMode(.board)
    }

    /// Pixels per world unit that "1x" means for the current export session: the zoom of the camera remembered when export
    /// started (the camera export mode itself sets is never used, so repeated sessions give the same sizes).
    static func exportBaseScale(_ store: Store) -> Double {
        let scale = scales.object(forKey: store)?.doubleValue ?? 1
        return scale > 0 && scale.isFinite ? scale : 1
    }

    struct PixelSize: Sendable, Equatable {
        var width: Int
        var height: Int
        /// Pixels per world unit.
        var scale: Double
        /// Less than asked for.
        var limited: Bool
    }

    /// Output raster size for a crop at `scale` px per world unit, limited to maxExportDimension per side and
    /// maxExportPixels in total (the scale is reduced uniformly if needed) and at least 1 x 1.
    nonisolated static func exportPixelSize(_ crop: Rect, _ scale: Double) -> PixelSize {
        let side = Double(Constants.maxExportDimension), area = Double(Constants.maxExportPixels)
        let cw = crop.w.isFinite && crop.w > 0 ? crop.w : 0
        let ch = crop.h.isFinite && crop.h > 0 ? crop.h : 0
        var s = scale.isFinite && scale > 0 ? scale : 1
        let longest = max(cw, ch)
        if longest == 0 { return PixelSize(width: 1, height: 1, scale: s, limited: false) }
        var limited = false
        // Avoid overflow to infinity before limiting (huge crop x huge scale).
        if !(longest * s).isFinite {
            s = side / longest
            limited = true
        }
        let w = cw * s
        let h = ch * s
        // sqrt per factor so w * h cannot overflow
        let k = min(1, side / max(w, h), w > 0 && h > 0 ? area.squareRoot() / w.squareRoot() / h.squareRoot() : 1)
        if k < 1 {
            s *= k
            limited = true
        }
        // Rounding (or the 1 px minimum) can push past the caps by a pixel.
        var width = Int(min(side, max(1, Geometry.jsRound(cw * s))))
        var height = Int(min(side, max(1, Geometry.jsRound(ch * s))))
        while width * height > Constants.maxExportPixels {
            if width >= height { width -= 1 } else { height -= 1 }
        }
        return PixelSize(width: width, height: height, scale: s, limited: limited)
    }

    nonisolated static let tooLarge = Failure(message: "The export is too large for this Mac. Try a smaller scale or crop.")

    /// Render the crop: the theme background if requested, then, once images and PDF pages are ready, the elements with a
    /// camera { x: crop.x, y: crop.y, z: scale } and pixelRatio 1. Text editing state and overlays are never included.
    static func renderExport(_ app: BoardApp, _ crop: Rect, _ settings: ExportSettings) async throws -> PixelBuffer {
        let store = app.store
        let multiplier = settings.multiplier.isFinite && settings.multiplier > 0 ? settings.multiplier : 1
        let size = exportPixelSize(crop, exportBaseScale(store) * multiplier)
        // First: loading the math engine re-measures elements (their objects change).
        await MathSync.ensureMathReady(store.elements)
        let elements = store.elements
        let theme = store.theme
        app.images.prune()
        let camera = Camera(x: crop.x, y: crop.y, z: size.scale)
        let viewport = Viewport(w: Double(size.width), h: Double(size.height))
        // Only this one picture has these pages and drawings: get them, then draw away from the main thread.
        let images = await app.images.renderWhenReady(elements, camera, viewport, 1) { $0 }
        let background = settings.background || settings.format == .pdf
        return try await Task.detached(priority: .userInitiated) {
            guard let pixels = PixelBuffer(size.width, size.height) else { throw tooLarge }
            Renderer.renderFrame(
                PixelTarget(pixels), elements, camera, viewport, RenderOptions(theme: theme, pixelRatio: 1, images: images, editingId: nil),
                background: background ? .plain : .none)
            return pixels
        }.value
    }

    nonisolated static func hexToRgb(_ hex: Color) -> (Int, Int, Int) {
        let digits = hex.dropFirst().prefix(6)
        guard hex.hasPrefix("#"), digits.count == 6, let v = Int(digits, radix: 16) else { return (255, 255, 255) }
        return (v >> 16, v >> 8 & 255, v & 255)
    }

    /// Page size in points for a crop at the base scale, scaled uniformly into [3, 14400] where possible.
    nonisolated static func pdfPageSize(_ crop: Rect, _ base: Double) -> (widthPt: Double, heightPt: Double) {
        let least = ImagePdf.minPagePt, most = ImagePdf.maxPagePt
        var w = crop.w * base * ptPerPx
        var h = crop.h * base * ptPerPx
        if !(w > 0) || !(h > 0) || !w.isFinite || !h.isFinite {
            // Degenerate crop: keep its aspect if the sides are usable, else a square.
            let aspect = crop.w > 0 && crop.h > 0 && (crop.w / crop.h).isFinite ? crop.w / crop.h : 1
            w = aspect >= 1 ? most : most * aspect
            h = aspect >= 1 ? most / aspect : most
        }
        let big = max(w, h)
        let small = min(w, h)
        var k = 1.0
        if big > most { k = most / big } else if small < least { k = min(least / small, most / big) }
        let clamp = { (v: Double) in min(most, max(least, v)) }
        return (clamp(w * k), clamp(h * k))
    }

    /// The export of store.crop.
    ///  - png: as ImageIO writes it.
    ///  - pdf: imageToPdf with page size = crop size at base scale in points of the board x 0.75, image at the chosen
    ///    multiplier.
    /// Throws a Failure for the user when the picture could not be made (too large / out of memory).
    static func exportData(_ app: BoardApp, _ settings: ExportSettings) async throws -> Data {
        let store = app.store
        guard let crop = store.crop ?? autoCrop(store.elements) else { throw Failure(message: "There is nothing to export.") }
        let page = pdfPageSize(crop, exportBaseScale(store))
        let paper = hexToRgb(ThemeColors.of(store.theme).background)
        let pixels = try await renderExport(app, crop, settings)
        return try await Task.detached(priority: .userInitiated) {
            switch settings.format {
            case .png:
                guard let image = pixels.image, let data = FileImport.encode(image, .png) else { throw tooLarge }
                return data
            case .pdf:
                let source = ImagePdf.Pixels(
                    base: UnsafeRawPointer(pixels.base), width: pixels.width, height: pixels.height, bytesPerRow: pixels.bytesPerRow,
                    order: .bgraPremultiplied)
                return try withExtendedLifetime(pixels) {
                    try ImagePdf.imageToPdf(source, widthPt: page.widthPt, heightPt: page.heightPt, title: "QuickWB board", background: paper)
                }
            }
        }.value
    }

    private static var running: Set<ObjectIdentifier> = []

    /// Asks where to put "<timestamped>.png|pdf", makes and writes it; toast on success / failure, and endExport on success.
    /// True on success, false also when the panel was cancelled (export mode stays).
    @discardableResult static func exportAndDownload(_ app: BoardApp, _ settings: ExportSettings) async -> Bool {
        guard running.insert(ObjectIdentifier(app)).inserted else { return false }
        defer { running.remove(ObjectIdentifier(app)) }
        do {
            // Said before a name is asked for.
            if app.store.crop == nil, autoCrop(app.store.elements) == nil { throw Failure(message: "There is nothing to export.") }
            let name = "\(Download.timestampedName("quickwb")).\(settings.format.rawValue)"
            guard let url = await Download.chooseDestination(name, settings.format == .png ? .png : .pdf, app.window.nsWindow) else { return false }
            let data = try await exportData(app, settings)
            do { try await Download.write(data, to: url) } catch { throw Failure(message: "The file could not be saved there. Choose another place.") }
            app.toast("Exported \(settings.format.rawValue.uppercased())")
            endExport(app.store)
            return true
        } catch {
            NSLog("QuickWB: export failed: %@", error.logged)
            app.toast((error as? Failure)?.message ?? "Export failed. Try a smaller scale or crop.", .error)
            return false
        }
    }
}
