import AppKit
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// The board of render-board.json (Tools/golden/renderboard.gen.mjs): every element type and style.
enum RenderBoard {
    struct View {
        let name: String
        let camera: Camera
    }
    struct Board {
        let elements: ElementList
        let assets: [Asset]
        let views: [View]
        let viewport: Viewport
    }

    static func load() throws -> Board {
        let json = try Fixtures.json("render-board")
        let assets = (json["assets"]?.arrayValue ?? []).compactMap { a -> Asset? in
            guard let id = a["id"]?.stringValue, let mime = a["mime"]?.stringValue, let name = a["name"]?.stringValue,
                let data = a["data"]?.stringValue.flatMap({ Data(base64Encoded: $0) })
            else { return nil }
            return Asset(id: id, data: data, mime: mime, name: name)
        }
        let views = (json["views"]?.arrayValue ?? []).map {
            View(name: $0["name"]?.stringValue ?? "", camera: GeometryGolden.camera($0["camera"]))
        }
        // As a board does once the engine is there.
        let elements = Serialize.sanitizeElements(json["elements"]).map(MathSync.remeasure)
        return Board(
            elements: ElementList(elements), assets: assets, views: views,
            viewport: GeometryGolden.viewport(json["viewport"]))
    }

    static func writePNG(_ image: CGImage, _ url: URL) throws {
        let out = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(out, image, nil)
        XCTAssert(CGImageDestinationFinalize(out))
    }
}

final class RenderBoardTests: XCTestCase {
    /// Draws a view again and again, as a board does, until its pictures have arrived and settled.
    @MainActor
    func settled(_ board: RenderBoard.Board, _ camera: Camera, _ theme: ThemeName, _ images: ImageCache) async throws -> PixelBuffer {
        let buffer = try XCTUnwrap(PixelBuffer(Int(board.viewport.w * 2), Int(board.viewport.h * 2)))
        var news = 0
        images.onReady = { news += 1 }
        let options = RenderOptions(theme: theme, pixelRatio: 2, images: images)
        for _ in 0..<60 {
            news = 0
            Renderer.renderFrame(PixelTarget(buffer), board.elements, camera, board.viewport, options, background: .grid)
            try await Task.sleep(for: .milliseconds(200))
            let seen = CameraMath.visibleWorldRect(camera, board.viewport)
            let loading = board.elements.contains { el in
                guard el.type == .image, Geometry.rectsIntersect(Elements.renderBounds(el), seen), let id = el.assetId else { return false }
                return (el.page == nil ? images.status(id) : images.pageStatus(el)) == .loading
            }
            if news == 0 && !loading { return buffer }
        }
        XCTFail("the pictures never settled")
        return buffer
    }

    /// Writes mac-<view>-<theme>.png to the folder in RENDER_OUT, for renderdiff.mjs. RENDER_VIEWS: only names starting so.
    @MainActor
    func testWritePictures() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let dir = env["RENDER_OUT"] else { throw XCTSkip("RENDER_OUT is not set") }
        let only = env["RENDER_VIEWS"]?.split(separator: ",")
        XCTAssert(MathEngine.loadMathNow())
        let board = try RenderBoard.load()
        let images = ImageCache(assets: board.assets)
        for view in board.views where only?.contains(where: { view.name.hasPrefix($0) }) ?? true {
            for theme in ThemeName.allCases {
                let picture = try await settled(board, view.camera, theme, images)
                try RenderBoard.writePNG(XCTUnwrap(picture.image), URL(fileURLWithPath: dir).appendingPathComponent("mac-\(view.name)-\(theme.rawValue).png"))
            }
        }
    }

    // MARK: Whole frames

    private func bytes(_ b: PixelBuffer) -> Data { Data(bytes: b.base, count: b.byteCount) }

    /// The largest difference of two pictures, and how many bytes differ.
    private func difference(_ a: Data, _ b: Data) -> (worst: Int, off: Int) {
        var worst = 0
        var off = 0
        for (x, y) in zip(a, b) where x != y {
            off += 1
            worst = max(worst, abs(Int(x) - Int(y)))
        }
        return (worst, off)
    }

    /// Drawn in bands on all cores or in one go by one: the same picture.
    @MainActor
    func testBandsHaveNoSeams() async throws {
        XCTAssert(MathEngine.loadMathNow())
        let board = try RenderBoard.load()
        let images = ImageCache(assets: board.assets)
        for name in ["all", "one-01", "one-11", "four-notes", "four-paper", "deep-pixels", "deep-turned"] {
            let view = try XCTUnwrap(board.views.first { $0.name == name })
            for theme in ThemeName.allCases {
                let options = RenderOptions(theme: theme, pixelRatio: 2, images: images)
                var (a, b, again) = (Data(), Data(), Data())
                // On a busy Mac a sharper level of a picture may arrive between the two: then once more.
                var news = 1
                for _ in 0..<20 where news > 0 {
                    let bands = try await settled(board, view.camera, theme, images)
                    news = 0
                    images.onReady = { news += 1 }
                    a = bytes(bands)
                    let whole = try XCTUnwrap(PixelBuffer(bands.width, bands.height))
                    let cg = try XCTUnwrap(PixelTarget(whole).context(2))
                    cg.setFillColor(try XCTUnwrap(MathDraw.cssColor(ThemeColors.of(theme).background)))
                    cg.fill(CGRect(x: 0, y: 0, width: board.viewport.w, height: board.viewport.h))
                    Renderer.drawGrid(cg, view.camera, board.viewport, theme)
                    let before = cg.ctm
                    Renderer.renderScene(cg, board.elements, view.camera, board.viewport, options)
                    XCTAssertEqual(cg.ctm, before)
                    b = bytes(whole)
                    Renderer.renderFrame(PixelTarget(bands), board.elements, view.camera, board.viewport, options, background: .grid)
                    again = bytes(bands)
                    try await Task.sleep(for: .milliseconds(20))
                    if news > 0 { print("a picture arrived late: \(name) \(theme)") }
                }
                XCTAssertEqual(news, 0, "\(name) \(theme): the pictures never settled")
                // (The edge of a turned picture may come out a shade different the next time.)
                let twice = difference(a, again)
                XCTAssertTrue(twice.worst <= 2 && twice.off <= 30, "\(name) \(theme): not the same twice: \(twice)")
                let (worst, off) = difference(a, b)
                // Core Graphics rounds the edge of a curve a little differently under another clip.
                XCTAssertLessThanOrEqual(worst, 16, "\(name) \(theme): \(off) bytes differ")
                XCTAssertLessThan(off, a.count / 1000, "\(name) \(theme)")
            }
        }
    }

    /// Core Graphics mixes up see-through colours between threads (see SeeThrough): every type and style, in many colours,
    /// comes out the same every time.
    @MainActor
    func testSeeThroughColoursStayApart() async throws {
        XCTAssert(MathEngine.loadMathNow())
        let board = try RenderBoard.load()
        let images = ImageCache(assets: board.assets)
        let all = try XCTUnwrap(board.views.first { $0.name == "all" }).camera
        let colors = ["#e03131", "#1971c2", "#2f9e44", "#ffd43b", "#9c36b5", "#0c8599"]
        for (name, change) in [
            ("opacity", { el, i in el.with { $0.style.opacity = 0.5; $0.style.stroke = colors[i % 6]; $0.style.fill = colors[(i / 6 + 1) % 6] } }),
            ("colours", { el, i in el.with { $0.style.stroke = colors[i % 6] + "80"; $0.style.fill = colors[(i / 6 + 1) % 6] + "60" } }),
        ] as [(String, (WBElement, Int) -> WBElement)] {
            let elements = ElementList(board.elements.items.enumerated().map { change($1, $0) })
            for theme in ThemeName.allCases {
                let shown = RenderBoard.Board(elements: elements, assets: board.assets, views: [], viewport: board.viewport)
                let buffer = try await settled(shown, all, theme, images)
                var seen: [Data: Int] = [:]
                for _ in 0..<12 {
                    Renderer.renderFrame(PixelTarget(buffer), elements, all, board.viewport, RenderOptions(theme: theme, pixelRatio: 2, images: images), background: .grid)
                    seen[bytes(buffer), default: 0] += 1
                }
                XCTAssertEqual(seen.count, 1, "\(name) \(theme): \(seen.values.sorted())")
            }
        }
    }

    func testNothingIsDrawnForBadCameras() throws {
        let board = try RenderBoard.load()
        let blank = try XCTUnwrap(PixelBuffer(200, 100))
        let clean = bytes(blank)
        for camera in [Camera(x: 0, y: 0, z: 0), Camera(x: 0, y: 0, z: .nan), Camera(x: 0, y: 0, z: -1), Camera(x: 0, y: 0, z: .infinity)] {
            Renderer.renderFrame(PixelTarget(blank), board.elements, camera, Viewport(w: 100, h: 50), RenderOptions(theme: .light, pixelRatio: 2), background: .none)
            XCTAssertEqual(bytes(blank), clean)
        }
        // Numbers no board should have must not trap either.
        let odd = board.elements.items.map { el in
            el.with {
                $0.x = .nan
                $0.w = .infinity
                $0.style.strokeWidth = .infinity
            }
        }
        for camera in [Camera(x: 0, y: 0, z: 1), Camera(x: 1e300, y: -1e300, z: 1e12), Camera(x: 0, y: 0, z: 1e-12)] {
            _ = Renderer.renderImage(odd, camera, Viewport(w: 100, h: 50), RenderOptions(theme: .dark, pixelRatio: 2))
            _ = Renderer.renderImage(board.elements.items, camera, Viewport(w: 100, h: 50), RenderOptions(theme: .dark, pixelRatio: 2))
        }
    }

    /// The shadow of a large note is made at a lower resolution: it must not show.
    func testSoftShadow() throws {
        var style = Elements.defaultPrefs()
        style.fill = "#ffec99"
        for (z, theme, turn, opacity) in [(1.0, ThemeName.light, 0.0, 1.0), (1, .dark, 0.3, 1), (3, .dark, 0, 0.5), (0.7, .light, -1, 0.8)] {
            style.opacity = opacity
            let note = Elements.createShape(.note, Rect(x: 60, y: 60, w: 280, h: 260), style).with { $0.rotation = turn }
            let camera = Camera(x: z > 1 ? 40 : 0, y: z > 1 ? 40 : 0, z: z)
            let viewport = Viewport(w: 400, h: 400)
            let got = try XCTUnwrap(PixelBuffer(800, 800))
            Renderer.renderFrame(PixelTarget(got), ElementList([note]), camera, viewport, RenderOptions(theme: theme, pixelRatio: 2))
            // The same with Core Graphics' own shadow in full.
            let want = try XCTUnwrap(PixelBuffer(800, 800))
            let cg = try XCTUnwrap(PixelTarget(want).context(2))
            cg.setFillColor(try XCTUnwrap(MathDraw.cssColor(ThemeColors.of(theme).background)))
            cg.fill(CGRect(x: 0, y: 0, width: 400, height: 400))
            let m = 260 * z
            let (blur, offset) = (min(m * 0.06, 40), min(m * 0.025, 16))
            let dark = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.5)
            cg.setAlpha(opacity)
            cg.setShadow(
                offset: CGSize(width: 0, height: -offset * 2), blur: blur * 2,
                color: theme == .dark ? dark : CGColor(srgbRed: 15 / 255, green: 17 / 255, blue: 23 / 255, alpha: 0.16))
            cg.setFillColor(try XCTUnwrap(MathDraw.cssColor("#ffec99")))
            let path = PathBuilder(PathBuilder.viewBox(400, 400, 100))
            ElementFrame(note, camera).shape(path, note, .note)
            PathBuilder.fillPath(cg, path)
            var worst = 0
            var sum = 0
            for (x, y) in zip(bytes(got), bytes(want)) {
                worst = max(worst, abs(Int(x) - Int(y)))
                sum += abs(Int(x) - Int(y))
            }
            print("shadow at \(z): worst \(worst), mean \(Double(sum) / Double(got.byteCount))")
            XCTAssertLessThanOrEqual(worst, 4)
        }
    }

    private func picture(_ elements: [WBElement], _ change: (inout RenderOptions) -> Void = { _ in }) throws -> Data {
        let buffer = try XCTUnwrap(PixelBuffer(400, 300))
        var options = RenderOptions(theme: .light, pixelRatio: 2)
        change(&options)
        Renderer.renderFrame(PixelTarget(buffer), ElementList(elements), Camera(x: 0, y: 0, z: 1), Viewport(w: 200, h: 150), options)
        return bytes(buffer)
    }

    /// The text being edited is left to the editor; what the eraser touched is drawn at 0.3 of its opacity.
    func testEditingAndFaded() throws {
        var style = Elements.defaultPrefs()
        style.fill = "#a5d8ff"
        let box = Elements.createShape(.rect, Rect(x: 20, y: 20, w: 100, h: 60), style).with { $0.text = "Words" }
        let text = Elements.createText(Point(20, 100), "Other words", style)
        XCTAssertEqual(try picture([box, text]) { $0.editingId = box.id }, try picture([box.with { $0.text = "" }, text]))
        XCTAssertEqual(try picture([box, text]) { $0.editingId = text.id }, try picture([box]))
        XCTAssertNotEqual(try picture([box, text]), try picture([box]))
        XCTAssertEqual(try picture([box, text]) { $0.faded = [box.id] }, try picture([box.with { $0.style.opacity = 0.3 }, text]))
    }

    /// Strokes with widths are painted once: no darker seams where they are see-through. All other paths are drawn even.
    func testWidthsArePaintedOnce() throws {
        var style = Elements.defaultPrefs()
        style.stroke = "#000000"
        style.strokeWidth = 16
        style.opacity = 0.5
        let points = (0...40).map { Point(20 + Double($0) * 4, 75 + 40 * sin(Double($0) / 6)) }
        let widths = points.indices.map { 0.4 + 0.6 * abs(cos(Double($0) / 5)) }
        let ink = Elements.createPath(points, style, false, widths: widths)
        let data = try picture([ink])
        let darkest = stride(from: 0, to: data.count, by: 4).map { data[$0] }.min()
        XCTAssertEqual(Int(try XCTUnwrap(darkest)), 128, accuracy: 1)
        XCTAssertNotEqual(data, try picture([Elements.createPath(points, style, false)]))
        XCTAssertEqual(
            try picture([Elements.createPath(points, style, true, widths: widths)]), try picture([Elements.createPath(points, style, true)]))
        style.dash = .dashed
        XCTAssertEqual(
            try picture([Elements.createPath(points, style, false, widths: widths)]), try picture([Elements.createPath(points, style, false)]))
    }

    /// `over` is drawn on top of every band, clipped to it.
    func testOver() throws {
        let buffer = try XCTUnwrap(PixelBuffer(100, 400))
        Renderer.renderFrame(
            PixelTarget(buffer), .empty, Camera(x: 0, y: 0, z: 1), Viewport(w: 50, h: 200), RenderOptions(theme: .light, pixelRatio: 2)
        ) { cg in
            cg.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 0.5))
            cg.fill(CGRect(x: 10, y: 0, width: 10, height: 200))
        }
        let data = bytes(buffer)
        for y in 0..<400 {
            let row = y * buffer.bytesPerRow
            XCTAssertEqual(Array(data[row..<row + 4]), [255, 255, 255, 255])
            XCTAssertEqual(Int(data[row + 30 * 4]), 128, accuracy: 1)
        }
    }
}
