import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the canvas as the window server shows it, from a window far off every screen: RENDER_DIR=...
@MainActor final class BoardShotTests: XCTestCase {
    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        ShellTestSupport.prepare()
    }

    static func capture(_ window: NSWindow) throws -> CGImage { try XCTUnwrap(image(of: window), "not captured") }

    /// nil: the window server has nothing for the window yet.
    static func image(of window: NSWindow) -> CGImage? {
        typealias Capture = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        guard window.windowNumber > 0, let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage") else { return nil }
        return unsafeBitCast(symbol, to: Capture.self)(.null, 1 << 3, UInt32(window.windowNumber), 1 << 0)?.takeRetainedValue()
    }

    static func write(_ name: String, _ image: CGImage) throws {
        let file = URL(filePath: ProcessInfo.processInfo.environment["RENDER_DIR"]!).appending(path: "\(name).png")
        try XCTUnwrap(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])).write(to: file)
        print("IMAGE \(file.path) \(image.width)x\(image.height)")
    }

    private func shot(_ name: String, _ b: BoardToolBench, theme: ThemeName) async throws -> CGImage {
        b.store.setTheme(theme)
        b.nsWindow?.orderBack(nil)
        b.canvas?.displayNow()
        try await Task.sleep(for: .milliseconds(250))
        let image = try Self.capture(b.nsWindow!)
        try Self.write("\(name)-\(theme.rawValue)", image)
        return image
    }

    private func board() -> BoardToolBench {
        var filled = Elements.defaultPrefs()
        filled.fill = "#ffec99"
        filled.stroke = "#e03131"
        filled.strokeWidth = 4
        var arrow = Elements.defaultPrefs()
        arrow.arrowEnd = .arrow
        let pen = PenStrokeSample.element()
        return BoardToolBench([
            Elements.createShape(.rect, Rect(x: 60, y: 60, w: 200, h: 120), filled).with { $0.id = "a"; $0.text = "Filled" },
            Elements.createShape(.ellipse, Rect(x: 340, y: 70, w: 160, h: 110), Elements.defaultPrefs()).with { $0.id = "b"; $0.rotation = 0.4 },
            Elements.createLine(Point(60, 260), Point(300, 330), arrow).with { $0.id = "l" },
            Elements.createText(Point(560, 80), "Some text", Elements.defaultPrefs()).with { $0.id = "t" },
            pen,
        ], canvas: true, size: NSSize(width: 820, height: 460))
    }

    private enum PenStrokeSample {
        static func element() -> WBElement {
            var s = PenStroke(PenModel(), strokePx: 6)
            for p in BoardPenHand().draw(0.9, { Point(380 + 380 * $0, 300 + 40 * sin(12 * $0)) }, pressure: { 0.35 + 0.3 * sin(12 * $0) }) { s.add(p.screen, p.pen!, p.time) }
            var style = Elements.defaultPrefs()
            style.strokeWidth = 6
            return Elements.createPath(s.points, style, false, widths: s.finished).with { $0.id = "p" }
        }
    }

    func testStates() async throws {
        for theme in [ThemeName.light, .dark] {
            func one(_ name: String, _ set: (BoardToolBench) -> Void) async throws {
                let b = board()
                defer { b.destroy() }
                set(b)
                _ = try await shot("canvas-\(name)", b, theme: theme)
            }
            try await one("rect") { $0.store.setSelection(["a"]) }
            try await one("turned") { b in
                b.store.setSelection(["b"])
                b.store.setOverlay { $0.hoverId = "t" }
            }
            try await one("line") { b in
                b.store.setSelection(["l"])
                b.store.setOverlay { $0.hoverId = "b" }
            }
            try await one("many") { $0.store.setSelection(["a", "b", "p"]) }
            try await one("marquee") { b in
                b.down(40, 40)
                b.move(420, 300)
            }
            try await one("eraser") { b in
                b.store.setTool(.eraser)
                b.down(20, 20)
                for i in 1...30 {
                    b.move(20 + 9 * Double(i), 20 + 4 * Double(i) + 14 * sin(Double(i) / 4))
                    if i % 4 == 0 { b.clock += 0.012 }
                }
            }
            try await one("solve") { b in b.store.setSolve(SolveState(rect: Rect(x: 320, y: 50, w: 220, h: 160), phase: .ready)) }
            try await one("working") { b in b.store.setSolve(SolveState(rect: Rect(x: 320, y: 50, w: 220, h: 160), phase: .working, message: "Reading the question")) }
            try await one("export") { b in
                b.store.setMode(.export)
                b.store.setCrop(Rect(x: 40, y: 40, w: 500, h: 320))
            }
            try await one("editing") { b in
                b.store.setSelection(["a"])
                b.store.setEditing("a")
            }
        }
    }

    /// The window shows the pixels the renderer made: same place, same colours, right way up.
    func testTheWindowShowsThePicture() async throws {
        try TestRun.needsTheScreen()
        for theme in [ThemeName.light, .dark] {
            let b = board()
            defer { b.destroy() }
            b.store.setCamera(Camera(x: 13, y: -9, z: 1.25))
            let image = try await shot("canvas-plain", b, theme: theme)
            let want = try XCTUnwrap(Renderer.renderImage(b.store.elements.items, b.canvas!.shownCamera, b.store.viewport, RenderOptions(theme: theme, pixelRatio: Double(image.width) / 820), background: .grid))
            try Self.write("canvas-want-\(theme.rawValue)", want)
            let k = image.width / 820
            let (a, c) = (try Self.srgb(image), try Self.srgb(want))
            for (x, y) in [(5, 5), (400, 200), (100, 110), (180, 86), (700, 120), (560, 400), (780, 440)] {
                func color(_ b: PixelBuffer) -> [Int] {
                    let v = b.base.load(fromByteOffset: y * k * b.bytesPerRow + x * k * 4, as: UInt32.self)
                    return [Int(v >> 16 & 255), Int(v >> 8 & 255), Int(v & 255)]
                }
                if (x, y) == (100, 110) { XCTAssertEqual(color(c), [0xff, 0xec, 0x99]) }
                for (p, q) in zip(color(a), color(c)) { XCTAssertLessThanOrEqual(abs(p - q), 3, "\(theme) at \(x), \(y): \(color(a)) \(color(c))") }
            }
        }
    }

    /// The colours of a picture in sRGB, whatever it came in.
    private static func srgb(_ image: CGImage) throws -> PixelBuffer {
        let buffer = try XCTUnwrap(PixelBuffer(image.width, image.height))
        try XCTUnwrap(buffer.context()).draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return buffer
    }

    func testCursors() throws {
        let all: [(String, NSCursor)] = [
            ("eraser", CursorArt.eraser), ("move", CursorArt.move), ("resize0", CursorArt.resize(0)), ("resize30", CursorArt.resize(.pi / 6)), ("resize45", CursorArt.resize(.pi / 4)),
            ("resize90", CursorArt.resize(.pi / 2)), ("rotate0", CursorArt.rotate(0)), ("rotate60", CursorArt.rotate(.pi / 3)),
        ]
        let size = 24.0, k = 6.0
        let cg = try XCTUnwrap(CGContext(data: nil, width: Int(size * k) * all.count, height: Int(size * k) * 2, bitsPerComponent: 8, bytesPerRow: 0, space: PixelBuffer.sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        cg.setFillColor(CGColor(gray: 1, alpha: 1))
        cg.fill(CGRect(x: 0, y: size * k, width: 10000, height: size * k))
        cg.setFillColor(CGColor(gray: 0.12, alpha: 1))
        cg.fill(CGRect(x: 0, y: 0, width: 10000, height: size * k))
        NSGraphicsContext.current = NSGraphicsContext(cgContext: cg, flipped: false)
        for row in 0..<2 { for (i, c) in all.enumerated() {
            let s = c.1.image.size
            c.1.image.draw(in: NSRect(x: (Double(i) * size + (size - s.width) / 2) * k, y: (Double(row) * size + (size - s.height) / 2) * k, width: s.width * k, height: s.height * k))
        } }
        NSGraphicsContext.current = nil
        try Self.write("cursors", try XCTUnwrap(cg.makeImage()))
    }

    func testPenSettings() async throws {
        let pad = PenPad()
        for (i, level) in [0.2, 0.42, 0.9].enumerated() {
            let points = BoardPenHand().draw(0.7, start: Double(i), { Point(40 + 200 * Double(i) + 170 * $0, 90 + 30 * sin(9 * $0)) }, pressure: BoardPenHand.press(level, 0.7))
            pad.down(points[0])
            for p in points.dropFirst() { pad.move(p) }
            pad.up()
        }
        let now = PenReading(pressure: 0.63, lean: 0.75, azimuth: 0.6)
        pad.move(PointerPoint(screen: Point(500, 90), time: 9, pen: now))
        try await ShellRenderTests.render("pensettings", width: 760, settle: .milliseconds(400), PenSettingsView(pad: pad, height: 1130))
        try await ShellRenderTests.render("pensettings-empty", width: 760, settle: .milliseconds(400), PenSettingsView(pad: PenPad(), height: 1130))
    }
}
