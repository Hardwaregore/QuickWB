import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import QuickWB

/// How long frames of a big board take. Only a release build tells:
///   Tools/lanetest.sh render "Core Math Graph Render" "RenderSpeedTests.swift RenderBoardTests.swift GeometryGolden.swift"   (copies the sources)
///   cd ../../.claude/macos/lanes/render && RENDER_SPEED=1 swift test -c release -Xswiftc -enable-testing --filter RenderSpeedTests
final class RenderSpeedTests: XCTestCase {
    /// `n` elements of all kinds on a grid 200 units apart, as people draw them: 40% pen strokes, half of those with pressure.
    static func board(_ n: Int) -> [WBElement] {
        var seed: UInt32 = 5
        func r() -> Double {
            seed = seed &* 1_664_525 &+ 1_013_904_223
            return Double(seed >> 8) / 16_777_216
        }
        let columns = Int((Double(n) * 1.6).squareRoot().rounded(.up))
        let strokes = Constants.strokeColors
        let fills = Constants.fillColors
        return (0..<n).map { i in
            var style = Elements.defaultPrefs()
            style.stroke = strokes[i % strokes.count]
            style.fill = fills[(i / 3) % fills.count]
            style.strokeWidth = [2, 3, 5][i % 3]
            style.fontSize = 20
            style.dash = i % 11 == 0 ? .dashed : .solid
            let (x, y) = (Double(i % columns) * 200, Double(i / columns) * 200)
            let box = Rect(x: x, y: y, w: 100 + r() * 60, h: 60 + r() * 80)
            switch i % 20 {
            case 0..<8:
                let count = 20 + Int(r() * 60)
                let turns = 1 + r() * 3
                let points = (0..<count).map { k -> Point in
                    let t = Double(k) / Double(count - 1)
                    return Point(x + t * 160, y + 70 + 50 * sin(t * turns * 6.28) + r() * 3)
                }
                return Elements.createPath(points, style, i % 40 == 7, widths: i % 2 == 0 ? points.map { _ in 0.5 + r() } : nil)
            case 8, 9, 10: return Elements.createShape(.rect, box, style).with { $0.text = i % 2 == 0 ? "Label \(i)" : "" }
            case 11: return Elements.createShape(.ellipse, box, style)
            case 12: return Elements.createShape(.diamond, box, style)
            case 13: return Elements.createShape(.note, box, style).with { $0.style.fill = "#ffec99"; $0.text = "Note \(i) with some words" }
            case 14, 15, 16: return Elements.createText(Point(x, y), "Some text \(i)\nin two lines", style)
            case 17, 18:
                style.arrowEnd = [ArrowHead.arrow, .triangle, .dot][i / 20 % 3]
                return Elements.createLine(Point(x, y), Point(x + 150, y + r() * 100), style)
            default:
                return Elements.createFile((id: "none", name: "file \(i).pdf", mime: "application/pdf", size: 12345), Point(x, y), 4 / 3, style)
            }
        }
    }

    private func median(_ n: Int, _ run: () -> Void) -> Double {
        let clock = ContinuousClock()
        let times = (0..<n).map { _ in clock.measure(run) }.sorted()
        let t = times[n / 2]
        return Double(t.components.seconds) * 1000 + Double(t.components.attoseconds) / 1e15
    }

    /// Pictures and what blends or is see-through, each filling the view.
    @MainActor
    func testLargeThings() async throws {
        guard ProcessInfo.processInfo.environment["RENDER_SPEED"] != nil else { throw XCTSkip("RENDER_SPEED is not set") }
        XCTAssert(MathEngine.loadMathNow())
        let board = try RenderBoard.load()
        let big = try XCTUnwrap(PixelBuffer(4032, 3024))
        let cg = try XCTUnwrap(big.context())
        for i in 0..<400 {
            cg.setFillColor(CGColor(srgbRed: Double(i % 7) / 7, green: Double(i % 11) / 11, blue: Double(i % 13) / 13, alpha: 1))
            cg.fill(CGRect(x: i % 20 * 200, y: i / 20 * 150, width: 190, height: 140))
        }
        let file = NSMutableData()
        let out = try XCTUnwrap(CGImageDestinationCreateWithData(file, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(out, try XCTUnwrap(big.image), nil)
        XCTAssert(CGImageDestinationFinalize(out))
        let images = ImageCache(assets: board.assets + [Asset(id: "big", data: file as Data, mime: "image/png", name: "")])
        let viewport = Viewport(w: 2560, h: 1600)
        let target = try XCTUnwrap(PixelBuffer(5120, 3200))
        var style = Elements.defaultPrefs()
        style.strokeWidth = 4
        let area = Rect(x: 0, y: 0, w: 400, h: 250)
        let wave = (0...80).map { Point(Double($0) * 5, 125 + 100 * sin(Double($0) / 8)) }
        var see = style
        see.opacity = 0.5
        see.fill = "#a5d8ff"
        var wide = style
        wide.strokeWidth = 40
        let things: [(String, WBElement)] = [
            ("12 megapixel photo", Elements.createImage("big", area, style)), ("photo turned", Elements.createImage("big", area, style).with { $0.rotation = 0.3 }),
            ("SVG", Elements.createImage("svg", area, style)), ("PDF page", Elements.createImage("pdf", area, style, page: 1)),
            ("wide highlighter", Elements.createPath(wave, wide, true)), ("see-through ellipse", Elements.createShape(.ellipse, area, see)),
            ("see-through note", Elements.createShape(.note, area, see)), ("turned note", Elements.createShape(.note, area, style).with { $0.style.fill = "#ffec99"; $0.rotation = 0.3 }),
        ] + board.elements.items.filter { $0.type == .graph }.prefix(1).map { ("graph", $0) }
        for (name, el) in things {
            let camera = CameraMath.fitRect(Elements.renderBounds(el), viewport, 40)
            for theme in ThemeName.allCases {
                let options = RenderOptions(theme: theme, pixelRatio: 2, images: images)
                for _ in 0..<8 {
                    Renderer.renderFrame(PixelTarget(target), ElementList([el]), camera, viewport, options)
                    try await Task.sleep(for: .milliseconds(150))
                }
                let t = median(9) { Renderer.renderFrame(PixelTarget(target), ElementList([el]), camera, viewport, options) }
                print("  \(name), \(theme): \(t) ms")
            }
        }
    }

    func testBigBoard() throws {
        guard ProcessInfo.processInfo.environment["RENDER_SPEED"] != nil else { throw XCTSkip("RENDER_SPEED is not set") }
        let items = Self.board(20_000)
        let viewport = Viewport(w: 2560, h: 1600)
        let bounds = try XCTUnwrap(Elements.contentBounds(items))
        let all = CameraMath.fitRect(bounds, viewport, 0)
        let target = try XCTUnwrap(PixelBuffer(5120, 3200))
        let options = RenderOptions(theme: .light, pixelRatio: 2)
        var list = ElementList(items)
        func frame(_ camera: Camera, _ theme: ThemeName = .light, background: Renderer.Background = .grid) {
            var options = options
            options.theme = theme
            Renderer.renderFrame(PixelTarget(target), list, camera, viewport, options, background: background)
        }
        print("zoom to show all: \(all.z)")
        print("first frame: \(median(1) { frame(all) }) ms")
        print("all 20 000 elements: \(median(21) { frame(all) }) ms, dark \(median(21) { frame(all, .dark) }) ms")
        print("the same without the grid: \(median(21) { frame(all, background: .plain) }) ms; the grid alone: \(median(21) { list = .empty; frame(all); list = ElementList(items) }) ms")
        list = ElementList(items)
        frame(all)
        var k = 0
        print("one element changed before each frame: \(median(21) { var next = list.items; k += 1; next[k * 700] = next[k * 700].with { $0.x += 1 }; list = ElementList(next); frame(all) }) ms")
        for z in [0.2, 0.5, 1, 4] {
            let camera = Camera(x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2, z: z)
            let shown = items.filter { Geometry.rectsIntersect(Elements.renderBounds($0), CameraMath.visibleWorldRect(camera, viewport)) }.count
            print("zoom \(z), \(shown) elements in view: \(median(21) { frame(camera) }) ms")
        }
        for kind in ElementType.allCases {
            let some = items.filter { $0.type == kind }
            if some.isEmpty { continue }
            list = ElementList(some)
            frame(all, background: .plain)
            print("  only \(kind) (\(some.count)): \(median(9) { frame(all, background: .plain) }) ms")
        }
        // One element of each kind filling the view, and far larger than it.
        for kind in ElementType.allCases {
            guard let el = items.first(where: { $0.type == kind && $0.style.dash == .solid }) else { continue }
            list = ElementList([el])
            let close = CameraMath.fitRect(Elements.renderBounds(el), viewport, 100)
            var inside = close
            inside.z *= 8
            inside.x = el.x + el.w * 0.01 - 100 / inside.z
            inside.y = el.y + el.h * 0.01 - 100 / inside.z
            print("  one \(kind) filling the view: \(median(9) { frame(close, background: .plain) }) ms, a corner of it: \(median(9) { frame(inside, background: .plain) }) ms")
        }
        let one = try XCTUnwrap(PixelTarget(target).context(2))
        list = ElementList(items)
        print("on one core, in one go: \(median(3) { Renderer.renderScene(one, list, all, viewport, options) }) ms")
    }
}
