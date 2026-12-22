import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// ImageCache, PdfPageCache and the sources behind them.
final class RenderImageTests: XCTestCase {
    // MARK: Helpers

    private final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        private var count = 0
        func add(_ s: String) { lock.withLock { lines.append(s) } }
        func opened() { lock.withLock { count += 1 } }
        var all: [String] { lock.withLock { lines } }
        var opens: Int { lock.withLock { count } }
    }

    private struct FakeSource: PageSource {
        let log: Log
        var numPages: Int { 3 }
        func size(_ page: Int) async throws -> PageSize { PageSize(width: 612, height: 792) }
        func render(_ page: Int, _ scale: Double, _ x: Double, _ y: Double, _ width: Int, _ height: Int) async throws -> CGImage {
            log.add("\(page) \(width)x\(height)")
            guard let image = PixelBuffer(1, 1)?.image else { throw PdfPageCache.PageError.tooLarge }
            return image
        }
    }

    private final class Table: @unchecked Sendable {
        private let lock = NSLock()
        private var map: [String: Asset] = [:]
        subscript(id: String) -> Asset? {
            get { lock.withLock { map[id] } }
            set { lock.withLock { map[id] = newValue } }
        }
    }

    /// `held`: no document opens until it says "open".
    private func pageCache(_ table: Table, _ log: Log, budget: Int = PdfPageCache.budgetBytes, held: Log? = nil) -> PdfPageCache {
        PdfPageCache({ table[$0] }, open: { _ in
            while let held, held.all.isEmpty { try await Task.sleep(for: .milliseconds(1)) }
            log.opened()
            return FakeSource(log: log)
        }, budget: budget, settle: 0)
    }

    private func tick() async throws { try await Task.sleep(for: .milliseconds(30)) }

    @MainActor
    private func wait(_ what: String, _ seconds: Double = 10, _ until: () -> Bool) async throws {
        for _ in 0..<Int(seconds * 100) {
            if until() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("waited too long for \(what)")
    }

    /// A picture whose left half is red and right half blue.
    private func png(_ w: Int, _ h: Int, _ type: UTType = .png) throws -> Data {
        let buffer = try XCTUnwrap(PixelBuffer(w, h))
        let cg = try XCTUnwrap(buffer.context())
        cg.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        cg.fill(CGRect(x: 0, y: 0, width: w / 2, height: h))
        cg.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        cg.fill(CGRect(x: w / 2, y: 0, width: w - w / 2, height: h))
        let data = NSMutableData()
        let out = try XCTUnwrap(CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(out, try XCTUnwrap(buffer.image), nil)
        XCTAssert(CGImageDestinationFinalize(out))
        return data as Data
    }

    private func svg(_ s: String) -> Data { Data(s.utf8) }

    private func image(_ id: String, _ rect: Rect = Rect(x: 0, y: 0, w: 100, h: 100), page: Int? = nil) -> WBElement {
        Elements.createImage(id, rect, Elements.defaultPrefs(), page: page)
    }

    /// Red, green, blue, alpha of a pixel of an image.
    private func color(_ image: CGImage, _ x: Int, _ y: Int) throws -> [UInt8] {
        let buffer = try XCTUnwrap(PixelBuffer(image.width, image.height))
        try XCTUnwrap(buffer.context()).draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let p = buffer.base.assumingMemoryBound(to: UInt8.self) + y * buffer.bytesPerRow + x * 4
        return [p[2], p[1], p[0], p[3]]
    }

    // MARK: Pages (tests/pdfpages.test.ts, PdfPageCache)

    func testPageIsRenderedAtItsShownSizeThenKept() async throws {
        let table = Table()
        table["pdf"] = Asset(id: "pdf", data: Data("%PDF".utf8), mime: "application/pdf", name: "a.pdf")
        let log = Log(), held = Log()
        let cache = pageCache(table, log, held: held)
        let readied = Log()
        cache.onReady = { readied.opened(); XCTAssert(Thread.isMainThread) }
        XCTAssertNil(cache.get("pdf", 1, 612, 792, .whole))
        XCTAssertEqual(cache.status("pdf", 1), .loading)
        held.add("open")
        try await tick()
        XCTAssertEqual(log.all, ["1 612x792"])
        XCTAssertEqual(readied.opens, 1)
        XCTAssertEqual(cache.get("pdf", 1, 612, 792, .whole)?.base?.width, 612)
        XCTAssertEqual(cache.status("pdf", 1), .ready)
        try await tick()
        XCTAssertEqual(log.all.count, 1)

        // Magnified: the old bitmap is shown while the sharper ones render, then a region goes over it.
        let part = UnitRect(u0: 0.4, v0: 0.4, u1: 0.45, v1: 0.43)
        XCTAssertEqual(cache.get("pdf", 1, 61200, 79200, part)?.base?.width, 612)
        for _ in 0..<4 {
            try await tick()
            _ = cache.get("pdf", 1, 61200, 79200, part)
        }
        let draw = try XCTUnwrap(cache.get("pdf", 1, 61200, 79200, part))
        XCTAssertLessThanOrEqual(try XCTUnwrap(draw.base).width, PdfGeometry.maxPageSide)
        XCTAssert(PdfGeometry.covers(try XCTUnwrap(draw.detail).part, part))
        XCTAssertEqual(log.all.count, 3)
        XCTAssertEqual(log.opens, 1)
        // Zoomed out again, the region goes.
        try await tick()
        XCTAssertNil(cache.get("pdf", 1, 612, 792, .whole)?.detail)
    }

    func testPagesSettleAtThePixelLimit() async throws {
        let table = Table()
        table["pdf"] = Asset(id: "pdf", data: Data("%PDF".utf8), mime: "", name: "")
        let log = Log()
        let cache = pageCache(table, log)
        for (page, part) in [(1, UnitRect.whole), (2, UnitRect(u0: 0.999, v0: 0.999, u1: 1, v1: 1))] {
            for _ in 0..<6 {
                _ = cache.get("pdf", page, 61200, 79200, part)
                try await tick()
            }
            XCTAssertEqual(log.all.filter { $0.hasPrefix("\(page) ") }.count, 2)
        }
    }

    func testPagesNoLongerShownAreReleased() async throws {
        let table = Table()
        table["pdf"] = Asset(id: "pdf", data: Data("%PDF".utf8), mime: "", name: "")
        let cache = pageCache(table, Log(), budget: 612 * 792 * 4)
        _ = cache.get("pdf", 1, 612, 792, .whole)
        try await tick()
        _ = cache.get("pdf", 2, 612, 792, .whole)
        try await tick()
        XCTAssertEqual(cache.heldBytes, 612 * 792 * 4)
        XCTAssertEqual(cache.status("pdf", 1), .loading)
        XCTAssertEqual(cache.status("pdf", 2), .ready)
        // Two in one frame are both kept, over budget or not.
        cache.beginFrame()
        _ = cache.get("pdf", 1, 612, 792, .whole)
        _ = cache.get("pdf", 2, 612, 792, .whole)
        cache.endFrame()
        try await tick()
        XCTAssertEqual(cache.heldBytes, 2 * 612 * 792 * 4)
        table["pdf"] = nil
        cache.prune()
        XCTAssertEqual(cache.heldBytes, 0)
        XCTAssertEqual(cache.status("pdf", 2), .missing)
        XCTAssertNil(cache.get("pdf", 2, 612, 792, .whole))
    }

    func testPdfPages() async throws {
        let board = try RenderBoard.load()
        let data = try XCTUnwrap(board.assets.first { $0.id == "pdf" }).data
        let source = try PdfSource(data)
        XCTAssertEqual(source.numPages, 2)
        let size = try await source.size(1)
        let whole = try await source.render(1, 1, 0, 0, Int(size.width), Int(size.height))
        XCTAssertEqual(whole.width, Int(size.width))
        // Paper is white and opaque, whatever the page leaves out.
        XCTAssertEqual(try color(whole, 1, 1), [255, 255, 255, 255])
        // A region is the same part of the page as in a whole render at that scale.
        let big = try await source.render(1, 3, 0, 0, Int(size.width * 3), Int(size.height * 3))
        let part = try await source.render(1, 3, 90, 60, 200, 150)
        for (x, y) in [(5, 5), (60, 70), (120, 20), (199, 149)] {
            let (a, b) = (try color(part, x, y), try color(big, 90 + x, 60 + y))
            for (p, q) in zip(a, b) { XCTAssertLessThanOrEqual(abs(Int(p) - Int(q)), 2) }
        }
        do {
            _ = try await source.render(9, 1, 0, 0, 10, 10)
            XCTFail("there is no page 9")
        } catch {}
        XCTAssertThrowsError(try PdfSource(Data("%PDF-1.4 but not really".utf8)))
        XCTAssertThrowsError(try PdfSource(Data()))
    }

    /// A file behind a password shows as broken, not as an empty page.
    @MainActor
    func testLockedPdf() async throws {
        let data = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 100, height: 100)
        let keys = [kCGPDFContextUserPassword: "test-only", kCGPDFContextOwnerPassword: "test-only"] as CFDictionary
        let cg = try XCTUnwrap(CGDataConsumer(data: data).flatMap { CGContext(consumer: $0, mediaBox: &box, keys) })
        cg.beginPDFPage(nil)
        cg.endPDFPage()
        cg.closePDF()
        XCTAssertThrowsError(try PdfSource(data as Data)) { XCTAssertEqual($0 as? PdfPageCache.PageError, .locked) }
        let cache = ImageCache(assets: [Asset(id: "a", data: data as Data, mime: "application/pdf", name: "")])
        let el = image("a", page: 1)
        XCTAssertNil(cache.getPage(el, 100, 100, .whole))
        try await wait("the page to fail") { cache.pageStatus(el) == .error }
    }

    // MARK: Rasters

    @MainActor
    func testLevels() async throws {
        let cache = ImageCache(assets: [Asset(id: "big", data: try png(1000, 600), mime: "image/png", name: "")])
        var calls = 0
        cache.onReady = { calls += 1 }
        XCTAssertNil(cache.picture("big", WantedSize(width: 120, height: 70)))
        XCTAssertEqual(cache.status("big"), .loading)
        try await wait("the first level") { calls > 0 }
        XCTAssertEqual(cache.status("big"), .ready)
        guard case .raster(let small)? = cache.picture("big", WantedSize(width: 120, height: 70)) else { return XCTFail("no picture") }
        XCTAssertEqual([small.width, small.height, small.sourceWidth, small.sourceHeight], [1000, 600, 125, 75])
        XCTAssertEqual(cache.decodedBytes, PixelBuffer(125, 75)?.byteCount)
        // Something larger: the small one until it is there.
        guard case .raster(let still)? = cache.picture("big") else { return XCTFail("no picture") }
        XCTAssertEqual(still.sourceWidth, 125)
        try await wait("full resolution") { calls > 1 }
        guard case .raster(let full)? = cache.picture("big") else { return XCTFail("no picture") }
        XCTAssertEqual([full.sourceWidth, full.sourceHeight], [1000, 600])
        XCTAssertEqual(try color(full.source, 10, 10), [255, 0, 0, 255])
        XCTAssertEqual(try color(full.source, 990, 10), [0, 0, 255, 255])
        XCTAssertEqual(try color(small.source, 5, 5), [255, 0, 0, 255])
    }

    @MainActor
    func testBudgetKeepsWhatIsOnScreen() async throws {
        let one = try XCTUnwrap(PixelBuffer(200, 200)).byteCount
        let assets = try (0..<4).map { Asset(id: "\($0)", data: try png(200, 200), mime: "image/png", name: "") }
        let cache = ImageCache(assets: assets, budget: 2 * one)
        for a in assets { _ = cache.picture(a.id) }
        try await wait("four pictures") { assets.allSatisfy { cache.status($0.id) == .ready } }
        // All drawn a moment ago: kept over budget.
        XCTAssertEqual(cache.decodedBytes, 4 * one)
        try await Task.sleep(for: .milliseconds(2100))
        _ = cache.picture("0")
        try await wait("the others to go") { cache.picture("0") != nil && cache.decodedBytes <= 2 * one }
        // They come back when asked for.
        for a in assets { _ = cache.picture(a.id) }
        try await wait("them to come back") { assets.allSatisfy { cache.picture($0.id) != nil } }
    }

    @MainActor
    func testKindsOfFiles() async throws {
        let board = try RenderBoard.load()
        let cache = ImageCache(assets: board.assets)
        let ids = ["photo", "pixels", "sideways", "gif", "svg", "broken"]
        await cache.ensure(ids + ["nothing"])
        XCTAssertEqual(cache.status("broken"), .error)
        XCTAssertNil(cache.picture("broken"))
        XCTAssertEqual(cache.status("nothing"), .missing)
        for id in ["photo", "pixels", "sideways", "gif"] {
            guard case .raster(let image)? = cache.picture(id) else { XCTFail(id); continue }
            let asset = try XCTUnwrap(board.assets.first { $0.id == id })
            let size = try await ImageCache.measureImage(asset.data, asset.mime)
            XCTAssertEqual([image.width, image.height], [size.width, size.height], id)
            XCTAssertEqual([image.sourceWidth, image.sourceHeight], [size.width, size.height], id)
        }
        // Turned by its EXIF orientation (6): the file itself is wider than high.
        let sideways = try XCTUnwrap(board.assets.first { $0.id == "sideways" })
        let source = try XCTUnwrap(CGImageSourceCreateWithData(sideways.data as CFData, nil))
        let stored = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let turned = try await ImageCache.measureImage(sideways.data, sideways.mime)
        XCTAssertEqual([turned.width, turned.height], [Double(stored.height), Double(stored.width)])
        XCTAssertNotEqual(stored.width, stored.height)
        guard case .vector(let w, let h)? = cache.picture("svg") else { return XCTFail("svg") }
        let svg = try XCTUnwrap(board.assets.first { $0.id == "svg" })
        let measured = try await ImageCache.measureImage(svg.data, svg.mime)
        XCTAssertEqual([w, h], [measured.width, measured.height])
        do {
            _ = try await ImageCache.measureImage(Data("nope".utf8), "image/png")
            XCTFail("measured something that is no image")
        } catch {}
    }

    @MainActor
    func testStoreChanges() async throws {
        let store = AssetStore()
        store.put(Asset(id: "a", data: try png(20, 10), mime: "image/png", name: ""))
        let cache = ImageCache(store)
        await cache.ensure(["a"])
        XCTAssertEqual(cache.status("a"), .ready)
        // Added later: found without a prune.
        store.put(Asset(id: "b", data: try png(30, 10), mime: "image/png", name: ""))
        var calls = 0
        cache.onReady = { calls += 1 }
        XCTAssertNil(cache.picture("b"))
        try await wait("the added picture") { cache.picture("b") != nil }
        XCTAssertGreaterThan(calls, 0)
        // Replaced under the same id.
        store.delete("a")
        store.put(Asset(id: "a", data: try png(40, 10), mime: "image/png", name: ""))
        cache.prune()
        XCTAssertNil(cache.picture("a"))
        await cache.ensure(["a"])
        guard case .raster(let image)? = cache.picture("a") else { return XCTFail("no picture") }
        XCTAssertEqual(image.width, 40)
        store.clear()
        cache.prune()
        XCTAssertEqual(cache.decodedBytes, 0)
        XCTAssertEqual(cache.status("a"), .missing)
    }

    // MARK: SVG

    func testSvgIsSanitised() throws {
        let inner = Data("<svg xmlns='http://www.w3.org/2000/svg' onload='x()'><script>1</script><rect width='1' height='1'/></svg>".utf8).base64EncodedString()
        let text = """
            <?xml version="1.0"?>
            <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:q="http://www.w3.org/2000/svg" viewBox="0 0 40 20" onload="alert(1)">
              <script>alert(1)</script><q:script>alert(2)</q:script>
              <foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>
              <image href="https://example.com/a.png" width="5" height="5"/>
              <image xlink:href="file:///etc/passwd" width="5" height="5"/>
              <image id="keep" href="data:image/svg+xml;base64,\(inner)" width="5" height="5"/>
              <use href="#shape" onclick="alert(3)"/><use href="other.svg#x"/>
              <a href="https://example.com/"><rect id="shape" width="3" height="3"/></a>
            </svg>
            """
        let doc = try XCTUnwrap(SvgDocument(svg(text)))
        XCTAssertEqual([doc.width, doc.height], [40, 20])
        let clean = String(decoding: doc.clean, as: UTF8.self)
        for gone in ["script", "alert", "foreignObject", "a.png", "passwd", "other.svg", "onload", "onclick"] {
            XCTAssertFalse(clean.contains(gone), gone)
        }
        XCTAssert(clean.contains("#shape"))
        XCTAssert(clean.contains("width=\"40\""))
        let nested = try XCTUnwrap(clean.range(of: "base64,[^\"]+", options: .regularExpression))
        let decoded = String(decoding: try XCTUnwrap(Data(base64Encoded: String(clean[nested].dropFirst(7)))), as: UTF8.self)
        XCTAssert(decoded.contains("rect"))
        XCTAssertFalse(decoded.contains("script") || decoded.contains("onload"))
        XCTAssertNil(SvgDocument(svg("<html/>")))
        XCTAssertNil(SvgDocument(svg("<svg")))
        XCTAssertNil(SvgDocument(Data()))
    }

    func testSvgSizes() throws {
        func size(_ attributes: String) throws -> [Double] {
            let doc = try XCTUnwrap(SvgDocument(svg("<svg xmlns='http://www.w3.org/2000/svg' \(attributes)/>")))
            return [doc.width, doc.height]
        }
        XCTAssertEqual(try size("width='30' height='20px'"), [30, 20])
        XCTAssertEqual(try size("width='30' viewBox='0 0 10 20'"), [30, 60])
        XCTAssertEqual(try size("height='30' viewBox='0,0,10,20'"), [15, 30])
        XCTAssertEqual(try size("width='100%' height='100%' viewBox='0 0 10 20'"), [10, 20])
        XCTAssertEqual(try size(""), [300, 150])
        XCTAssertEqual(try size("width='0' height='-5' viewBox='0 0 0 0'"), [300, 150])
        XCTAssert(SvgDocument.looksLikeSvg(svg("<?xml version='1.0'?><SVG >"), "application/octet-stream"))
        XCTAssertFalse(SvgDocument.looksLikeSvg(svg("<svg >"), "image/png"))
    }

    /// Drawn by WebKit: the system's own SVG support knows no hsl() and no markers. And drawn with nothing from outside.
    func testSvgIsDrawnAsBrowsersDo() async throws {
        let source = try SvgSource(svg("""
            <svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">
              <style>@import url("https://example.com/x.css"); .b { fill: hsl(240 100% 50%) }</style>
              <rect class="b" x="20" width="20" height="20"/>
            </svg>
            """))
        let image = try await source.render(1, 2, 0, 0, 80, 40)
        XCTAssertEqual([image.width, image.height], [80, 40])
        XCTAssertEqual(try color(image, 10, 20)[3], 0)
        let blue = try color(image, 60, 20)
        XCTAssert(blue[2] > 250 && blue[0] < 5 && blue[1] < 5 && blue[3] == 255, "\(blue)")
        // A region of it at a high scale.
        let part = try await source.render(1, 100, 1950, 500, 100, 50)
        XCTAssertEqual(try color(part, 20, 25)[3], 0)
        XCTAssertEqual(try color(part, 80, 25)[3], 255)
    }

    // MARK: One-off renders and threads

    @MainActor
    func testRenderWhenReady() async throws {
        let board = try RenderBoard.load()
        let elements = [
            image("photo"), image("svg", Rect(x: 100, y: 0, w: 100, h: 100)), image("pdf", Rect(x: 200, y: 0, w: 100, h: 100), page: 1),
        ]
        let cache = ImageCache(assets: board.assets)
        let viewport = Viewport(w: 300, h: 100)
        let camera = Camera(x: 0, y: 0, z: 1)
        func draw(_ images: ImageCache?) -> CGImage? {
            Renderer.renderImage(elements, camera, viewport, RenderOptions(theme: .light, pixelRatio: 2, images: images))
        }
        let drawn = await cache.renderWhenReady(elements, camera, viewport, 2) { draw($0) }
        let ready = try XCTUnwrap(drawn)
        let empty = try XCTUnwrap(draw(nil))
        // Everything is there at the first try, nothing is a placeholder.
        for (x, name) in [(100, "photo"), (300, "svg"), (500, "pdf")] {
            var differs = 0
            for dx in stride(from: -90, through: 90, by: 30) {
                for y in stride(from: 10, to: 190, by: 20) where try color(ready, x + dx, y) != color(empty, x + dx, y) { differs += 1 }
            }
            XCTAssertGreaterThan(differs, 5, name)
        }
    }

    /// Asking for a picture and for its state at the same time once waited for ever: the locks were taken in both orders.
    @MainActor
    func testAskingFromManyThreads() async throws {
        let board = try RenderBoard.load()
        let images = ImageCache(assets: board.assets)
        await images.ensure(["svg", "photo"])
        let (vector, page) = (image("svg"), image("pdf", page: 1))
        let done = expectation(description: "all threads came back")
        done.expectedFulfillmentCount = 6
        for i in 0..<6 {
            Thread.detachNewThread {
                for k in 0..<20_000 {
                    switch (i + k / 1000) % 4 {
                    case 0: _ = images.status("svg")
                    case 1: _ = images.getVector(vector, 100, 100, .whole)
                    case 2: _ = images.getPage(page, 100, 100, .whole)
                    default: _ = (images.picture("photo"), images.pageStatus(page))
                    }
                }
                done.fulfill()
            }
        }
        await fulfillment(of: [done], timeout: 30)
    }

    /// Frames, thumbnails and captures at once with one cache, from its first moment on: nothing waits for ever.
    func testManyThreads() async throws {
        let board = try RenderBoard.load()
        let camera = try XCTUnwrap(board.views.first { $0.name == "all" }).camera
        for round in 0..<6 {
            let images = ImageCache(assets: board.assets, budget: round % 2 == 0 ? 100_000 : ImageCache.budgetBytes)
            await withTaskGroup(of: Void.self) { group in
                for i in 0..<6 {
                    group.addTask {
                        guard let buffer = PixelBuffer(600, 400) else { return XCTFail("no memory") }
                        let options = RenderOptions(theme: i % 2 == 0 ? .light : .dark, pixelRatio: 0.5, images: images)
                        for k in 0..<8 {
                            var c = camera
                            c.x += Double(k * i)
                            Renderer.renderFrame(PixelTarget(buffer), board.elements, c, board.viewport, options, background: .grid)
                            for a in board.assets { _ = images.status(a.id) }
                        }
                    }
                }
                group.addTask { await images.ensure(board.assets.map(\.id)) }
                group.addTask { @MainActor in for _ in 0..<20 { images.prune(); await Task.yield() } }
            }
        }
    }
}
