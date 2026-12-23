import AppKit
import XCTest
@testable import QuickWB

/// A hand that writes joined letters on a tablet: it slows down in the turns, presses on the way down, trembles a little,
/// and the tablet adds its noise, whole degrees of tilt and 4096 levels.
struct BoardPenWriter {
    var rate = 200.0
    /// Points a second where the way is straight.
    var speed = 450.0
    var lean = 32.0
    var azimuth = 40.0
    private var state = UInt64(11)

    init() {}

    /// Strokes of the letters, in heights of an x above the line.
    private static let letters: [Character: ([(Double, Double)], width: Double)] = [
        "i": ([(0, 0), (0.25, 0.45), (0.45, 1), (0.43, 0.4), (0.52, 0.05)], 0.75),
        "u": ([(0, 0), (0.25, 0.45), (0.42, 1), (0.4, 0.35), (0.55, 0.02), (0.8, 0.2), (1, 1), (0.98, 0.35), (1.1, 0.02)], 1.35),
        "n": ([(0, 0), (0.2, 0.7), (0.32, 1), (0.36, 0.6), (0.35, 0), (0.45, 0.6), (0.7, 1), (0.9, 0.75), (0.9, 0.2), (1.02, 0)], 1.25),
        "m": ([(0, 0), (0.2, 0.7), (0.32, 1), (0.36, 0.6), (0.35, 0), (0.45, 0.6), (0.65, 1), (0.8, 0.75), (0.8, 0), (0.9, 0.6), (1.12, 1), (1.3, 0.75), (1.3, 0.2), (1.42, 0)], 1.65),
        "e": ([(0, 0), (0.35, 0.35), (0.7, 0.75), (0.5, 1.02), (0.2, 0.6), (0.3, 0.1), (0.6, -0.02)], 0.9),
        "l": ([(0, 0), (0.4, 0.9), (0.6, 1.9), (0.42, 2.15), (0.3, 1.6), (0.3, 0.5), (0.42, 0.02)], 0.75),
        "t": ([(0, 0), (0.25, 0.8), (0.4, 1.6), (0.36, 0.6), (0.45, 0.05)], 0.75),
        "h": ([(0, 0), (0.4, 1), (0.55, 1.95), (0.4, 2.1), (0.3, 1.5), (0.28, 0), (0.4, 0.65), (0.65, 1), (0.85, 0.7), (0.85, 0.15), (1, 0)], 1.2),
        "g": ([(0, 0), (0.4, 0.7), (0.8, 0.95), (0.4, 0.95), (0.15, 0.4), (0.4, 0), (0.75, 0.4), (0.88, 0.95), (0.85, -0.3), (0.7, -1), (0.4, -0.9), (0.6, -0.4)], 1.2),
    ]

    private mutating func noise() -> Double {
        func next() -> Double {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Double(state >> 33) / Double(1 << 31)
        }
        return sqrt(-2 * log(max(1e-12, next()))) * cos(2 * .pi * next())
    }

    /// A smooth way through the points.
    static func smooth(_ c: [Point]) -> [Point] {
        var out: [Point] = []
        for i in 0..<c.count - 1 {
            let (p0, p1, p2, p3) = (c[max(0, i - 1)], c[i], c[i + 1], c[min(c.count - 1, i + 2)])
            func at(_ t: Double, _ k: KeyPath<Point, Double>) -> Double {
                let (a, b, c, d) = (p0[keyPath: k], p1[keyPath: k], p2[keyPath: k], p3[keyPath: k])
                let x = (c - a) * t, y = (2 * a - 5 * b + 4 * c - d) * t * t
                return 0.5 * (2 * b + x + y + (3 * b - a - 3 * c + d) * t * t * t)
            }
            for k in 0..<60 { out.append(Point(at(Double(k) / 60, \.x), at(Double(k) / 60, \.y))) }
        }
        return out + [c[c.count - 1]]
    }

    mutating func write(_ way: [Point], start: Double, level: Double = 0.4) -> [PointerPoint] {
        let n = way.count
        var times = [0.0], heavy: [Double] = [], length = [0.0]
        for i in 1..<n { length.append(length[i - 1] + Geometry.distance(way[i], way[i - 1])) }
        for i in 0..<n {
            let (a, b, c) = (way[max(0, i - 4)], way[i], way[min(n - 1, i + 4)])
            let turn = abs(Geometry.normalizeAngle(atan2(c.y - b.y, c.x - b.x) - atan2(b.y - a.y, b.x - a.x)))
            let bend = turn / max(1e-6, (Geometry.distance(a, b) + Geometry.distance(b, c)) / 2)
            let v = speed / pow(1 + bend * 40, 1 / 3) * min(1, 0.25 + min(length[i], length[n - 1] - length[i]) / (speed * 0.02))
            if i > 0 { times.append(times[i - 1] + (length[i] - length[i - 1]) / v) }
            heavy.append((c.y - a.y) / max(1e-6, Geometry.distance(a, c)))
        }
        let end = max(0.03, times[n - 1])
        var out: [PointerPoint] = []
        var j = 0, down = 0.0
        for q in 0...Int(end * rate) {
            let t = Double(q) / rate
            while j < n - 2, times[j + 1] < t { j += 1 }
            let f = times[j + 1] > times[j] ? min(1, (t - times[j]) / (times[j + 1] - times[j])) : 0
            down += (heavy[j] - down) * 0.25
            let x = way[j].x + (way[j + 1].x - way[j].x) * f + 0.1 * noise() + 0.2 * sin(56 * t)
            let y = way[j].y + (way[j + 1].y - way[j].y) * f + 0.1 * noise() + 0.2 * cos(52 * t)
            let pressure = (level + 0.12 * down) * min(1, (t + 0.003) / 0.03, (end - t + 0.002) / 0.025) + 0.004 * noise()
            let reach = tan(lean * .pi / 180)
            let tiltX = (atan(reach * cos(azimuth * .pi / 180)) * 180 / .pi + 0.35 * noise()).rounded() / 60
            let tiltY = -(atan(reach * sin(azimuth * .pi / 180)) * 180 / .pi + 0.35 * noise()).rounded() / 60
            out.append(PointerPoint(
                screen: Point(x, y), time: start + t,
                pen: MainActor.assumeIsolated { PenInput.reading(pressure: (min(1, max(0.0008, pressure)) * 4095).rounded() / 4095, tiltX: tiltX, tiltY: tiltY) }))
        }
        return out
    }

    /// The strokes of a word whose x is `size` points high: the word, then dots and crosses.
    mutating func word(_ word: String, at: Point, size: Double, start: Double = 0) -> [[PointerPoint]] {
        var x = at.x
        var way: [Point] = [], extra: [[Point]] = []
        for c in word {
            guard let l = Self.letters[c] else { continue }
            way += l.0.map { Point(x + $0.0 * size, at.y - $0.1 * size) }
            if c == "i" { extra.append([Point(x + 0.5 * size, at.y - 1.45 * size), Point(x + 0.5 * size + 0.5, at.y - 1.45 * size + 0.6)]) }
            if c == "t" { extra.append([Point(x + 0.05 * size, at.y - 1.15 * size), Point(x + 0.75 * size, at.y - 1.2 * size)]) }
            x += l.width * size
        }
        var out = [write(Self.smooth(way + [Point(x + 0.1 * size, at.y - 0.15 * size)]), start: start)]
        for e in extra { out.append(write(Self.smooth(e), start: out.last!.last!.time + 0.15)) }
        return out
    }
}

/// Writing with a pen, from the events of the tablet to what the board keeps. RENDER_DIR: also pictures, and the
/// elements for the web app (Tools/golden/penweb.mjs).
@MainActor final class BoardPenWritingTests: XCTestCase {
    private var b: BoardToolBench!
    private var e: BoardEvents!
    private var s: Store { b.store }

    override func setUp() async throws {
        ShellTestSupport.prepare()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        PenSettings.shared.reset()
        b = BoardToolBench(canvas: true)
        e = BoardEvents(window: b.nsWindow!, canvas: b.canvas!)
        PenInput.shared.proximity(try e.proximity(true))
        s.setTool(.pencil)
    }

    override func tearDown() async throws {
        PenInput.shared.proximity(try e.proximity(false))
        b.destroy()
        b = nil
        TextMetrics.setMeasurer(nil)
    }

    /// Gives the canvas what AppKit gives it for these reports.
    private func replay(_ stroke: [PointerPoint], check: ((Int) -> Void)? = nil) throws {
        let canvas = b.canvas!
        for (i, p) in stroke.enumerated() {
            e.clock = 100 + p.time
            let type: CGEventType = i == 0 ? .leftMouseDown : .leftMouseDragged
            let event = try e.mouse(type, p.screen.x, p.screen.y, pen: p.pen)
            if i == 0 { canvas.mouseDown(with: event) } else { canvas.mouseDragged(with: event) }
            check?(i)
        }
        let last = stroke.last!
        e.clock = 100 + last.time + 1 / 200
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, last.screen.x, last.screen.y, pen: PenReading(pressure: 0, lean: last.pen!.lean, azimuth: last.pen!.azimuth)))
    }

    /// The same strokes as a mouse draws them.
    private func even(_ stroke: [PointerPoint], dy: Double) -> WBElement {
        let z = s.camera.z
        var kept = [stroke[0].screen]
        for p in stroke.dropFirst() where Geometry.distance(p.screen, kept.last!) >= PenStroke.minStep { kept.append(p.screen) }
        let world = kept.map { CameraMath.screenToWorld(s.camera, Point($0.x, $0.y + dy)) }
        return Elements.createPath(Geometry.simplifyPoints(world, 0.4 / z), Elements.styleForTool(s.prefs, z, .pencil), false)
    }

    private func keep(_ name: String, _ els: [WBElement], _ camera: Camera, _ size: Viewport) throws {
        guard let dir = ProcessInfo.processInfo.environment["RENDER_DIR"] else { return }
        for ratio in [1.0, 2] {
            let image = try XCTUnwrap(Renderer.renderImage(els, camera, size, RenderOptions(theme: .light, pixelRatio: ratio)))
            try BoardShotTests.write("\(name)-\(Int(ratio))x", image)
        }
        let json: JSONValue = [
            "elements": .array(els.map(\.json)), "camera": ["x": .number(camera.x), "y": .number(camera.y), "z": .number(camera.z)],
            "viewport": ["w": .number(size.w), "h": .number(size.h)],
        ]
        try json.data().write(to: URL(filePath: dir).appending(path: "\(name).json"))
    }

    /// Small joined writing at several zooms. What is checked is what would make it ugly; the pictures show the rest.
    func testHandwriting() throws {
        for (zoom, size, px) in [(1.0, 13.0, 2.0), (1, 20, 3), (3, 24, 4), (0.5, 13, 2)] {
            s.loadDocument(DocumentData(elements: [], camera: Camera(x: 300, y: -200, z: zoom)))
            s.setTool(.pencil)
            s.setPrefs(StylePatch(strokeWidth: px))
            var writer = BoardPenWriter()
            var plain: [WBElement] = []
            var start = 0.0
            var x = 20.0
            for word in ["minimum", "thenting", "hell"] {
                for (i, stroke) in writer.word(word, at: Point(x, 60), size: size, start: start).enumerated() {
                    let count = s.elements.count
                    try replay(stroke)
                    XCTAssertEqual(s.elements.count, count + 1)
                    XCTAssertFalse(s.hasUncommitted)
                    let el = try XCTUnwrap(s.elements.last), widths = try XCTUnwrap(el.widths), name = "\(word) \(i) at \(zoom)"
                    XCTAssertEqual(widths.count * 2, el.points?.count, name)
                    let lengths = zip(widths, widths.dropFirst())
                    XCTAssertLessThan(widths.max()!, 1.45, name)
                    if i == 0 {
                        XCTAssertEqual(widths.reduce(0, +) / Double(widths.count), 0.95, accuracy: 0.15, name)
                        // Only the ends get thin, and from point to point it changes by little.
                        XCTAssertGreaterThan(widths.dropFirst(12).dropLast(12).min()!, 0.6, name)
                        XCTAssertLessThan(lengths.dropFirst(12).dropLast(12).map { abs($0 - $1) }.max()!, 0.2, name)
                    } else {
                        XCTAssertGreaterThan(widths.max()!, 0.6, "\(name): a dot or a cross shows")
                    }
                    start = stroke.last!.time + 0.2
                    plain.append(even(stroke, dy: size * 4))
                }
                x += Double(word.count) * size * 1.35
            }
            let all = s.elements
            for _ in all { s.undo() }
            XCTAssertTrue(s.elements.isEmpty, "one step for every stroke")
            try keep("writing-\(Int(size))px-zoom\(zoom)", all + plain, s.camera, Viewport(w: x + 20, h: 60 + size * 7))
        }
    }

    /// Flicks, dots, hatching with the pen's side: at zoom 1, next to even strokes.
    func testOtherStrokes() throws {
        s.loadDocument(DocumentData(elements: [], camera: Camera(x: 0, y: 0, z: 1)))
        s.setTool(.pencil)
        var plain: [WBElement] = []
        var start = 0.0
        func draw(_ way: [Point], px: Double, speed: Double = 450, lean: Double = 32, level: Double = 0.4, dy: Double = 190) throws -> [Double] {
            s.setPrefs(StylePatch(strokeWidth: px))
            var writer = BoardPenWriter()
            writer.speed = speed
            writer.lean = lean
            let stroke = writer.write(BoardPenWriter.smooth(way), start: start, level: level)
            try replay(stroke)
            start = stroke.last!.time + 0.2
            plain.append(even(stroke, dy: dy))
            return try XCTUnwrap(s.elements.last?.widths)
        }
        for i in 0..<8 {
            let x = 30 + 40 * Double(i)
            let flick = try draw([Point(x, 50), Point(x + 14, 32), Point(x + 34, 20)], px: 4, speed: 1800)
            XCTAssertLessThan(flick.first!, 0.75)
            XCTAssertLessThan(flick.last!, 0.75)
            XCTAssertGreaterThan(flick.max()!, 0.65)
            XCTAssertLessThan(flick.max()!, 1.25)
        }
        for i in 0..<8 { XCTAssertGreaterThan(try draw([Point(380 + 20 * Double(i), 40), Point(380.4 + 20.2 * Double(i), 40.8)], px: 3, level: 0.1 + 0.05 * Double(i)).max()!, 0.75) }
        for (i, lean) in [32.0, 50, 58].enumerated() {
            let x = 30 + 180 * Double(i)
            let way = (0...20).map { (k: Int) -> Point in
                let up = k % 2 == 1
                return Point(x + 5 * Double(k) + (up ? 26 : 0), up ? 80 : 130)
            }
            let widths = try draw(way, px: 4, speed: 1200, lean: lean)
            let middle = widths.dropFirst(20).dropLast(20)
            let mean = middle.reduce(0, +) / Double(middle.count)
            if lean == 32 { XCTAssertEqual(mean, 1, accuracy: 0.15) } else { XCTAssertGreaterThan(mean, lean == 50 ? 1.1 : 1.6) }
        }
        _ = try draw([Point(600, 40), Point(700, 60), Point(800, 40), Point(900, 60)], px: 10, speed: 120)
        _ = try draw([Point(600, 100), Point(700, 120), Point(800, 100), Point(900, 120)], px: 10, speed: 400, lean: 55)
        try keep("strokes", s.elements + plain, s.camera, Viewport(w: 940, h: 370))
    }

    /// A minute of scribbling without lifting: more than ten thousand points, kept whole, and no slower at the end.
    func testAVeryLongStroke() throws {
        let points = BoardPenHand(rate: 200).draw(61, { t in Point(500 + 450 * sin(97 * t) * cos(5 * t), 350 + 320 * sin(61 * t + 1)) }, pressure: { 0.45 + 0.3 * sin(200 * $0) })
        XCTAssertGreaterThan(points.count, 12_000)
        var early = 0.0, late = 0.0
        var frames: [Double] = []
        func now() -> Double { ProcessInfo.processInfo.systemUptime }
        var last = now()
        try replay(points) { i in
            if (1000..<2000).contains(i) { early += now() - last }
            if i >= points.count - 1000 { late += now() - last }
            // A frame for every third report at the end, as on a display with 60 of them.
            if i == points.count - 100 { self.b.canvas!.displayNow() }
            if i > points.count - 100, i % 3 == 0 {
                let from = now()
                self.b.canvas!.displayNow()
                frames.append((now() - from) * 1000)
            }
            last = now()
        }
        let released = now() - last
        frames.sort()
        print("LONG STROKE \(points.count) reports: \(early) ms a report early, \(late) late, \(released * 1000) ms release, \(frames[frames.count / 2]) ms a frame, \(frames.last!) at most")
        XCTAssertLessThan(late, 16, "ms a report")
        XCTAssertLessThan(frames[frames.count / 2], 60, "ms a frame")
        let el = try XCTUnwrap(s.elements.last)
        XCTAssertGreaterThan(el.points!.count / 2, 1000)
        XCTAssertEqual(el.widths?.count, el.points!.count / 2)
        // The board's file and the server take it as it is.
        let back = try XCTUnwrap(Serialize.sanitizeElements([el.json]).first)
        XCTAssertEqual(back.points, el.points)
        XCTAssertEqual(back.widths, el.widths)
    }
}
