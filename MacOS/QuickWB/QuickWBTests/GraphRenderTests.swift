import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import QuickWB

final class GraphRenderTests: XCTestCase {
    /// Pixels of an sRGB bitmap, `scale` per point, first row at the top.
    private struct Picture {
        let width: Int
        let height: Int
        let ctx: CGContext

        init(_ width: Double, _ height: Double, scale: Double = 2) throws {
            self.width = Int(width * scale)
            self.height = Int(height * scale)
            ctx = try XCTUnwrap(CGContext(
                data: nil, width: self.width, height: self.height, bitsPerComponent: 8, bytesPerRow: self.width * 4,
                space: try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        }

        /// Points, y down.
        func points(_ scale: Double = 2) {
            ctx.translateBy(x: 0, y: Double(height))
            ctx.scaleBy(x: scale, y: -scale)
        }

        func rgba(_ x: Int, _ y: Int) -> [UInt8] {
            guard let data = ctx.data else { return [] }
            return (0..<4).map { data.load(fromByteOffset: y * ctx.bytesPerRow + x * 4 + $0, as: UInt8.self) }
        }

        var bytes: [UInt8] { ctx.data.map { Array(UnsafeRawBufferPointer(start: $0, count: ctx.bytesPerRow * height)) } ?? [] }
    }

    private func elements() throws -> [WBElement] {
        MathEngine.loadMathNow()
        let list = Serialize.sanitizeElements(try Fixtures.json("graphrender"))
        XCTAssertGreaterThan(list.count, 9)
        return list
    }

    private func element(_ id: String) throws -> WBElement { try XCTUnwrap(try elements().first { $0.id == id }) }

    /// Against screenshots of the web app (Tools/golden/graphshots.mjs).
    func testLooksLikeTheWebApp() throws {
        for (id, zoom, theme, most) in [("full", 1.0, ThemeName.light, 1.0), ("solids", 1, .dark, 1), ("small", 1, .light, 1), ("full", 0.08, .light, 4)] {
            let el = try element(id)
            let name = "graph-\(id)\(zoom == 1 ? "" : "-\(zoom)")-\(theme == .light ? "light" : "dark").png"
            let source = try XCTUnwrap(CGImageSourceCreateWithURL(try XCTUnwrap(Fixtures.url(name)) as CFURL, nil))
            let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            let (w, h) = ((el.w * zoom).rounded(.down), (el.h * zoom).rounded(.down))
            let web = try Picture(w, h)
            XCTAssertEqual([image.width, image.height], [web.width, web.height])
            web.ctx.draw(image, in: CGRect(x: 0, y: 0, width: web.width, height: web.height))
            let app = try Picture(w, h)
            app.points()
            GraphRender.drawGraph(app.ctx, el, el.w * zoom, el.h * zoom, theme)
            // The corners outside the card show the board in one and nothing in the other.
            var sum = 0
            var far = 0
            var count = 0
            let (a, b) = (app.bytes, web.bytes)
            for y in 0..<app.height {
                for x in 0..<app.width where min(x, app.width - 1 - x) + min(y, app.height - 1 - y) > Int(40 * zoom) {
                    let i = y * app.ctx.bytesPerRow + x * 4
                    let d = max(abs(Int(a[i]) - Int(b[i])), abs(Int(a[i + 1]) - Int(b[i + 1])), abs(Int(a[i + 2]) - Int(b[i + 2])))
                    sum += d
                    if d > 64 { far += 1 }
                    count += 1
                }
            }
            let mean = Double(sum) / Double(count)
            print("\(name): mean difference \(mean) of 255, \(far) of \(count) pixels far off")
            XCTAssertLessThan(mean, most, name)
            XCTAssertLessThan(Double(far) / Double(count), zoom == 1 ? 0.001 : 0.005, name)
        }
    }

    /// Writes mac-<id>-<zoom>-<theme>.png to the folder in GRAPH_OUT for the zooms in GRAPH_ZOOMS, for renderdiff.mjs against
    /// what `graphshots.mjs <folder> <zooms>` took from the web app.
    func testWritePictures() throws {
        let env = ProcessInfo.processInfo.environment
        guard let dir = env["GRAPH_OUT"], let zooms = env["GRAPH_ZOOMS"]?.split(separator: ",") else { throw XCTSkip("GRAPH_OUT is not set") }
        for el in try elements() {
            for name in zooms {
                let z = try XCTUnwrap(Double(name))
                let (w, h) = ((el.w * z).rounded(.down), (el.h * z).rounded(.down))
                if w < 8 || h < 8 { continue }
                for theme in ThemeName.allCases {
                    let p = try Picture(w, h)
                    p.points()
                    p.ctx.setFillColor(try XCTUnwrap(MathDraw.cssColor(ThemeColors.of(theme).background)))
                    p.ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
                    GraphRender.drawGraph(p.ctx, el, el.w * z, el.h * z, theme)
                    let file = URL(fileURLWithPath: dir).appendingPathComponent("mac-\(el.id)-\(name)-\(theme.rawValue).png")
                    let out = try XCTUnwrap(CGImageDestinationCreateWithURL(file as CFURL, "public.png" as CFString, 1, nil))
                    CGImageDestinationAddImage(out, try XCTUnwrap(p.ctx.makeImage()), nil)
                    XCTAssert(CGImageDestinationFinalize(out))
                }
            }
        }
    }

    func testEveryGraphDrawsAnywhere() throws {
        for el in try elements() {
            for theme in [ThemeName.light, .dark] {
                for (w, h) in [(el.w, el.h), (el.w * 0.2, el.h * 0.2), (3, 2), (1e14, 7e13), (0, .nan), (-5, 10), (.infinity, 4), (el.w, 9)] {
                    let p = try Picture(200, 150, scale: 1)
                    p.points(1)
                    GraphRender.drawGraph(p.ctx, el, w, h, theme)
                    let middle = p.rgba(40, 30)
                    if w == 1e14 { XCTAssertEqual(middle, theme == .light ? [255, 255, 255, 255] : [0x1f, 0x1f, 0x24, 255], el.id) }
                    if w == 0 || w < 0 || w == .infinity { XCTAssertEqual(middle, [0, 0, 0, 0], el.id) }
                    if w == 3 { XCTAssertEqual(p.rgba(1, 1), theme == .light ? [0xd9, 0xdb, 0xe0, 255] : [0x3d, 0x3d, 0x45, 255], el.id) }
                }
            }
        }
    }

    func testLeavesTheContextAsItWas() throws {
        let el = try element("solids")
        let p = try Picture(el.w, el.h)
        p.points()
        p.ctx.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        p.ctx.setLineWidth(7)
        p.ctx.textMatrix = CGAffineTransform(a: 2, b: 0, c: 0, d: 2, tx: 0, ty: 0)
        let before = p.ctx.ctm
        GraphRender.drawGraph(p.ctx, el, el.w, el.h, .light)
        XCTAssertEqual(p.ctx.ctm, before)
        XCTAssertEqual(p.ctx.textMatrix.a, 2)
        p.ctx.fill(CGRect(x: 0, y: 0, width: 5, height: 5))
        XCTAssertEqual(p.rgba(4, 4), [255, 0, 0, 255])
        // The clip is gone: the corner outside the card can be painted.
        XCTAssertEqual(p.rgba(0, 0), [255, 0, 0, 255])
    }

    func testTranslucentAndTurned() throws {
        let el = try element("full")
        let p = try Picture(el.w, el.h)
        p.points()
        p.ctx.setAlpha(0.5)
        GraphRender.drawGraph(p.ctx, el, el.w, el.h, .light, alpha: 0.5)
        XCTAssertEqual(Double(p.rgba(60, 20)[3]), 127.5, accuracy: 1)
        // The caller's alpha still holds afterwards, and in the legend's border after its card (0.86 of it).
        p.ctx.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 1))
        p.ctx.clear(CGRect(x: 0, y: 0, width: 4, height: 4))
        p.ctx.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
        XCTAssertEqual(Double(p.rgba(3, 3)[3]), 127.5, accuracy: 1)
        let turned = try Picture(el.w, el.h)
        turned.points()
        turned.ctx.translateBy(x: el.w / 2, y: el.h / 2)
        turned.ctx.rotate(by: 0.4)
        turned.ctx.translateBy(x: -el.w / 2, y: -el.h / 2)
        GraphRender.drawGraph(turned.ctx, el, el.w, el.h, .light)
        XCTAssertEqual(turned.rgba(turned.width / 2, 20)[3], 255)
    }

    func testDrawsOnAPage() throws {
        let data = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 640, height: 460)
        let ctx = try XCTUnwrap(CGContext(consumer: try XCTUnwrap(CGDataConsumer(data: data)), mediaBox: &box, nil))
        ctx.beginPDFPage(nil)
        ctx.translateBy(x: 0, y: 460)
        ctx.scaleBy(x: 1, y: -1)
        let el = try element("full")
        GraphRender.drawGraph(ctx, el, el.w, el.h, .light)
        ctx.endPDFPage()
        ctx.closePDF()
        let page = try XCTUnwrap(CGPDFDocument(try XCTUnwrap(CGDataProvider(data: data)))?.page(at: 1))
        let p = try Picture(640, 460)
        p.ctx.scaleBy(x: 2, y: 2)
        p.ctx.drawPDFPage(page)
        XCTAssertEqual(p.rgba(60, 60), [255, 255, 255, 255])
        XCTAssertGreaterThan(Set(p.bytes).count, 100)
    }

    /// The board is painted off the main thread, several pictures at a time.
    func testManyThreadsPaintTheSamePicture() throws {
        let els = try elements()
        func paint(_ el: WBElement) -> [UInt8] {
            guard let p = try? Picture(el.w, el.h, scale: 1) else { return [] }
            p.points(1)
            GraphRender.drawGraph(p.ctx, el, el.w, el.h, .dark)
            return p.bytes
        }
        let alone = els.map(paint)
        DispatchQueue.concurrentPerform(iterations: els.count * 3) { i in
            XCTAssertEqual(paint(els[i % els.count]), alone[i % els.count], els[i % els.count].id)
        }
    }

    func testDrawingSpeed() throws {
        for id in ["full", "solids"] {
            let el = try element(id)
            let p = try Picture(el.w, el.h)
            p.points()
            GraphRender.drawGraph(p.ctx, el, el.w, el.h, .light)
            var turned = el
            var best = Double.infinity
            for i in 0..<8 {
                turned = turned.with { $0.graph?.yaw = Double(i) * 0.1 }
                let start = Date()
                GraphRender.drawGraph(p.ctx, turned, el.w, el.h, .light)
                best = min(best, Date().timeIntervalSince(start))
            }
            print("draw \(id): \((best * 1e5).rounded() / 100) ms")
            #if !DEBUG
            XCTAssertLessThan(best, 0.025, id)
            #endif
        }
    }
}
