import AppKit
import IOSurface
import XCTest
@testable import QuickWB

/// The pictures behind the canvas: painting only what changed gives the same pixels as painting everything.
@MainActor final class BoardSceneTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }

    /// Small numbers from a seed.
    private struct Dice {
        var state: UInt64
        mutating func next(_ n: Int) -> Int {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int((state >> 33) % UInt64(max(1, n)))
        }
        mutating func unit() -> Double { Double(next(1 << 20)) / Double(1 << 20) }
        mutating func pick<T>(_ list: [T]) -> T { list[next(list.count)] }
    }

    private static func element(_ d: inout Dice, _ id: String, dashes: Bool = true) -> WBElement {
        var style = Elements.defaultPrefs()
        style.stroke = d.pick(["ink", "#e03131", "#1971c2"])
        style.fill = d.pick(["transparent", "#ffec99", "#b2f2bb"])
        style.strokeWidth = d.pick([1, 2, 4, 9])
        style.dash = d.pick([.solid, .solid, .dashed, .dotted])
        if !dashes { style.dash = .solid }
        style.opacity = d.pick([1, 1, 0.5])
        style.arrowEnd = d.pick([.none, .triangle])
        let x = d.unit() * 900 - 50, y = d.unit() * 600 - 50
        var el: WBElement
        switch d.next(5) {
        case 0:
            var points: [Point] = []
            for i in 0..<20 { points.append(Point(x + Double(i) * 8, y + 40 * sin(Double(i) * 0.7 + x))) }
            let widths = d.next(2) == 0 ? (0..<20).map { 0.4 + 0.08 * Double($0) } : nil
            el = Elements.createPath(points, style, widths == nil && d.next(3) == 0, widths: widths)
        case 1: el = Elements.createLine(Point(x, y), Point(x + d.unit() * 300 - 100, y + d.unit() * 200 - 50), style)
        case 2: el = Elements.createText(Point(x, y), "Text \(id)", style)
        default: el = Elements.createShape(d.pick([.rect, .ellipse, .diamond, .note]), Rect(x: x, y: y, w: 20 + d.unit() * 200, h: 20 + d.unit() * 150), style)
        }
        if el.type != .line, d.next(3) == 0 { el = el.with { $0.rotation = 0.4 } }
        return el.with { $0.id = id }
    }

    /// Pixels, compared row by row (a debug build is slow at anything per pixel).
    private struct Pixels {
        let width: Int
        let height: Int
        var data: Data

        init(_ w: Int, _ h: Int, _ base: UnsafeRawPointer, _ row: Int) {
            width = w
            height = h
            data = Data(capacity: w * h * 4)
            for y in 0..<h { data.append((base + y * row).assumingMemoryBound(to: UInt8.self), count: w * 4) }
        }

        /// The largest difference of a byte, how many pixels differ, and the first place.
        func compare(_ o: Pixels) -> (off: Int, count: Int, at: (Int, Int)) {
            guard width == o.width, height == o.height else { return (255, width * height, (0, 0)) }
            var off = 0, count = 0, at = (0, 0)
            data.withUnsafeBytes { a in
                o.data.withUnsafeBytes { b in
                    for y in 0..<height where memcmp(a.baseAddress! + y * width * 4, b.baseAddress! + y * width * 4, width * 4) != 0 {
                        for x in 0..<width where a.loadUnaligned(fromByteOffset: (y * width + x) * 4, as: UInt32.self) != b.loadUnaligned(fromByteOffset: (y * width + x) * 4, as: UInt32.self) {
                            var here = 0
                            for k in 0..<4 { here = max(here, abs(Int(a[(y * width + x) * 4 + k]) - Int(b[(y * width + x) * 4 + k]))) }
                            if here > off { (off, at) = (here, (x, y)) }
                            count += 1
                        }
                    }
                }
            }
            return (off, count, at)
        }
    }

    private func pixels(_ p: ScenePicture) -> Pixels {
        p.surface.lock(options: .readOnly, seed: nil)
        defer { p.surface.unlock(options: .readOnly, seed: nil) }
        return Pixels(p.width, p.height, p.surface.baseAddress, p.surface.bytesPerRow)
    }

    private func full(_ s: SceneState) throws -> Pixels {
        let p = try XCTUnwrap(ScenePicture(s.width, s.height))
        ScenePainter.paint(p, s, front: nil, images: nil)
        return pixels(p)
    }

    private func worst(_ a: Pixels, _ b: Pixels) -> (off: Int, count: Int, at: (Int, Int)) { a.compare(b) }

    /// (CoreGraphics rounds the edge of a curve a little differently with every clip: a few hundred of the million pixels
    /// are off by a few steps. Anything forgotten or left over would be many pixels, or much.)
    func testPartsAreTheSameAsTheWhole() throws {
        var shares: [Double] = []
        for seed in 0..<6 {
            var d = Dice(state: UInt64(900 + seed))
            var els = (0..<14).map { Self.element(&d, "e\($0)") }
            var s = SceneState(
                elements: ElementList(els), camera: Camera(x: 0, y: 0, z: d.pick([1, 0.5, 2])), width: 1280, height: 896, ratio: seed % 3 == 2 ? 1 : 2, theme: seed % 2 == 0 ? .light : .dark)
            let pool = try (0..<3).map { _ in try XCTUnwrap(ScenePicture(1280, 896)) }
            ScenePainter.paint(pool[0], s, front: nil, images: nil)
            var front = pool[0]
            for step in 0..<22 {
                let i = d.next(els.count)
                let what = d.next(11)
                switch what {
                case 0: els[i] = Elements.translateElement(els[i], 13, -7)
                case 1: els.remove(at: i)
                case 2: els.append(Self.element(&d, "n\(step)"))
                case 3: els.swapAt(i, d.next(els.count))
                case 4: s.faded = Set([els[i].id])
                case 5: s.outlined = Set(els.prefix(3).map(\.id))
                case 6: s.editingId = els[i].id
                case 7, 8:
                    s.camera.x += Double(d.next(240) - 120) / s.camera.z / s.ratio
                    s.camera.y += Double(d.next(160) - 80) / s.camera.z / s.ratio
                case 9: s.draft = Self.element(&d, "draft")
                default: s.draft = nil
                }
                s.elements = ElementList(els)
                let to = pool.filter { $0 !== front }[d.next(2)]
                shares.append(ScenePainter.paint(to, s, front: front, images: nil))
                front = to
                let diff = worst(pixels(front), try full(s))
                XCTAssertTrue(diff.off <= 60 && diff.count <= 700, "off \(diff.off), seed \(seed) step \(step) change \(what): \(diff.count) pixels at \(diff.at)")
            }
        }
        XCTAssertLessThan(shares.reduce(0, +) / Double(shares.count), 0.6, "mostly parts")
    }

    func testAGrowingStrokeOnlyTouchesItsTip() throws {
        var style = Elements.defaultPrefs()
        style.strokeWidth = 4
        let hand = BoardPenHand().draw(1.5, { Point(60 + 900 * $0, 300 + 200 * sin(11 * $0)) }, pressure: { 0.4 + 0.3 * sin(20 * $0) })
        for highlighter in [false, true] {
            var stroke = PenStroke(PenModel(), strokePx: 4)
            var kept: [Point] = []
            var s = SceneState(elements: ElementList([Build.rect("a", 100, 100, 300, 200)]), camera: Camera(x: 0, y: 0, z: 1), width: 2048, height: 1280, ratio: 2, theme: .light)
            let pool = try (0..<2).map { _ in try XCTUnwrap(ScenePicture(2048, 1280)) }
            var most = 0.0
            for (i, p) in hand.enumerated() {
                stroke.add(p.screen, p.pen!, p.time)
                kept = stroke.points
                s.draft = Elements.createPath(kept, style, highlighter, widths: highlighter ? nil : stroke.drafted)
                let share = ScenePainter.paint(pool[i % 2], s, front: pool[(i + 1) % 2], images: nil)
                if i > 3 { most = max(most, share) }
                if i % 60 == 59 { XCTAssertLessThanOrEqual(worst(pixels(pool[i % 2]), try full(s)).off, 64, "\(i)") }
            }
            XCTAssertLessThan(most, 0.08)
        }
    }

    // MARK: Canvas

    private func bench(_ n: Int = 12, theme: ThemeName = .light, size: NSSize = NSSize(width: 800, height: 560), dashes: Bool = true) -> BoardToolBench {
        var d = Dice(state: 77)
        let b = BoardToolBench((0..<n).map { Self.element(&d, "e\($0)", dashes: dashes) }, canvas: true, size: size)
        b.store.setTheme(theme)
        return b
    }

    private func bytes(_ image: CGImage) throws -> Pixels {
        let buffer = try XCTUnwrap(PixelBuffer(image.width, image.height))
        let cg = try XCTUnwrap(CGContext(
            data: buffer.base, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: buffer.bytesPerRow, space: PixelBuffer.sRGB,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue))
        cg.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return Pixels(image.width, image.height, buffer.base, buffer.bytesPerRow)
    }

    func testTheCanvasShowsWhatTheRendererDraws() throws {
        for theme in [ThemeName.light, .dark] {
            // (Where a dash starts depends a little on how much of the curve is in the picture, as on the web.)
            let b = bench(theme: theme, dashes: false)
            defer { b.destroy() }
            let canvas = b.canvas!
            for camera in [Camera(x: 0, y: 0, z: 1), Camera(x: 37, y: -21, z: 1), Camera(x: 400, y: 300, z: 1), Camera(x: 401, y: 300, z: 1.7)] {
                b.store.setCamera(camera)
                let shot = try XCTUnwrap(canvas.snapshot())
                let ratio = Double(shot.width) / 800
                let want = try XCTUnwrap(Renderer.renderImage(b.store.elements.items, canvas.shownCamera, b.store.viewport, RenderOptions(theme: theme, pixelRatio: ratio), background: .grid))
                let diff = worst(try bytes(shot), try bytes(want))
                XCTAssertTrue(diff.off <= 60 && diff.count <= 1500, "\(camera) \(diff)")
            }
        }
    }

    /// What is on screen in every pass between the press and long after the release.
    func testAFinishedStrokeNeverBlinks() async throws {
        let b = bench(400)
        defer { b.destroy() }
        let canvas = b.canvas!
        b.store.setTool(.pen)
        canvas.displayNow()
        var before = b.store.elements.count
        var bare = 0, drafts = 0, finished = 0
        let stop = canvas.onFrame { _ in
            guard let shown = canvas.scene.shown else { return }
            if shown.draft != nil { drafts += 1 } else if shown.elements.count > before { finished += 1 } else if drafts > 0 { bare += 1 }
            XCTAssertFalse(shown.draft != nil && shown.elements.count > before, "twice")
        }
        for round in 0..<3 {
            drafts = 0
            finished = 0
            before = b.store.elements.count
            let points = BoardPenHand().draw(0.25, start: Double(round), { Point(80 + 500 * $0, 100 + 80 * Double(round) + 30 * sin(9 * $0)) }, pressure: BoardPenHand.press(0.5, 0.25))
            b.tools.pointerDown(b.input([points[0]], .pen))
            for p in points.dropFirst() {
                b.tools.pointerMove(b.input([p], .pen), pressed: true)
                try await Task.sleep(for: .milliseconds(3))
            }
            b.tools.pointerUp(b.input([points[points.count - 1]], .pen))
            // (On a busy Mac the picture with the stroke in it takes longer; the draft stays until then.)
            for _ in 0..<500 where finished == 0 { try await Task.sleep(for: .milliseconds(4)) }
            for _ in 0..<20 { try await Task.sleep(for: .milliseconds(4)) }
            XCTAssertGreaterThan(drafts, 5)
            XCTAssertGreaterThan(finished, 0)
            XCTAssertEqual(bare, 0)
            XCTAssertTrue(canvas.scene.shown?.elements === b.store.elements)
        }
        stop()
    }

    /// Panning moves the picture at once and never uncovers the edge.
    func testPanning() async throws {
        let b = bench(200)
        defer { b.destroy() }
        let canvas = b.canvas!
        canvas.displayNow()
        let ratio = canvas.scene.shown!.ratio
        for i in 1...60 {
            b.store.setCamera(Camera(x: Double(i) * 17.3, y: Double(i) * -6.1, z: 1))
            canvas.displayNow()
            let shown = try XCTUnwrap(canvas.scene.shown)
            let left = (canvas.shownCamera.x - shown.camera.x) * ratio, top = (canvas.shownCamera.y - shown.camera.y) * ratio
            XCTAssertEqual(left, left.rounded(), accuracy: 0.01, "whole pixels")
            XCTAssertTrue(left >= 0 && top >= 0 && left + 800 * ratio <= Double(shown.width) + 0.5 && top + 560 * ratio <= Double(shown.height) + 0.5)
            XCTAssertLessThanOrEqual(abs(canvas.shownCamera.x - b.store.camera.x) * ratio, 0.51)
        }
        // Many small steps need few pictures.
        let painted = canvas.scene.painted
        for i in 1...60 {
            b.store.setCamera(Camera(x: 1038 + Double(i) * 0.5, y: -366, z: 1))
            canvas.displayNow()
        }
        XCTAssertLessThan(canvas.scene.painted - painted, 8)
    }

    func testTheMemoryIsBounded() async throws {
        let b = bench(50)
        defer { b.destroy() }
        for i in 0..<40 {
            b.nsWindow?.setContentSize(NSSize(width: 500 + i * 23, height: 400 + (i * 37) % 300))
            b.store.setCamera(Camera(x: Double(i) * 50, y: 0, z: 1 + Double(i % 5) * 0.2))
            b.canvas?.displayNow()
        }
        XCTAssertLessThanOrEqual(b.canvas!.scene.memory, 5)
        XCTAssertEqual(b.store.viewport.w, 500 + 39 * 23)
    }

    /// While the Mac is locked the system gives no picture back. What changed meanwhile shows once the window does.
    func testCatchesUpWhenTheWindowShowsAgain() async throws {
        let b = bench(3)
        defer { b.destroy() }
        let canvas = b.canvas!
        var held: [IOSurface] = []
        for i in 0..<8 {
            b.nsWindow?.setContentSize(NSSize(width: 500 + i * 140, height: 400))
            canvas.displayNow()
            if let picture = canvas.scene.layer.contents as? IOSurface, !held.contains(where: { $0 === picture }) {
                picture.incrementUseCount()
                held.append(picture)
            }
        }
        XCTAssertEqual(held.count, 5, "no more memory than that")
        let theme: ThemeName = b.store.theme == .dark ? .light : .dark
        b.store.setTheme(theme)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertNotEqual(canvas.scene.shown?.theme, theme)
        for picture in held { picture.decrementUseCount() }
        NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: b.nsWindow)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(canvas.scene.shown?.theme, theme)
        XCTAssertEqual(canvas.scene.shown.map { Double($0.width) / $0.ratio >= b.store.viewport.w }, true)
    }

    func testHiddenAndFadedAndOutlined() throws {
        let b = BoardToolBench([Build.rect("a", 100, 100, 200, 120, "One"), Build.rect("b", 400, 100, 200, 120, "Two")], canvas: true, size: NSSize(width: 700, height: 400))
        defer { b.destroy() }
        let canvas = b.canvas!
        let plain = try bytes(try XCTUnwrap(canvas.snapshot()))
        b.store.setSelection(["a", "b"])
        XCTAssertGreaterThan(worst(plain, try bytes(try XCTUnwrap(canvas.snapshot()))).count, 100)
        b.store.setSelection([])
        b.store.setOverlay { $0.erasing = ["a"] }
        let faded = try bytes(try XCTUnwrap(canvas.snapshot()))
        XCTAssertGreaterThan(worst(plain, faded).count, 100)
        b.store.setOverlay { $0.erasing = [] }
        XCTAssertEqual(worst(plain, try bytes(try XCTUnwrap(canvas.snapshot()))).off, 0)
        b.store.setEditing("a")
        b.store.setSelection([])
        let editing = try bytes(try XCTUnwrap(canvas.snapshot()))
        XCTAssertGreaterThan(worst(plain, editing).count, 50, "its text is in the editor")
    }
}
