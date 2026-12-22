import CoreGraphics
import Foundation
import XCTest
@testable import QuickWB

/// Ends the tests when they take too much memory: a fault here once filled the whole Mac.
enum MemoryLimit {
    /// Megabytes.
    static func used() -> Int {
        var info = task_vm_info_data_t()
        var n = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(n)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &n) }
        }
        return result == KERN_SUCCESS ? Int(info.phys_footprint) >> 20 : 0
    }

    /// Runs `work` and says how much more than before there was in use at most; at `limit` the process ends.
    static func run(_ limit: Int = 600, _ work: () -> Void) -> Int {
        let before = used()
        let state = NSLock()
        nonisolated(unsafe) var (most, done) = (0, false)
        let watch = Thread {
            while true {
                let more = used() - before
                state.lock()
                most = max(most, more)
                let stop = done
                state.unlock()
                if stop { return }
                if more > limit { fatalError("\(more) MB more than before") }
                usleep(1000)
            }
        }
        watch.qualityOfService = .userInteractive
        watch.start()
        work()
        return state.withLock {
            done = true
            return most
        }
    }
}

/// Texts, formulas, graphs, strokes and changes somebody else sent, each of which once held the app up, ended it or filled the
/// memory. Every size is such that the old code would have ended by itself, soon.
final class RobustContentTests: XCTestCase {
    private static func element(_ type: String, _ more: JSONObject, _ style: JSONObject = [:], rotation: Double = 0) -> [WBElement] {
        var o: JSONObject = ["id": "a", "type": .string(type), "x": 0, "y": 0, "w": 800, "h": 600, "rotation": .number(rotation)]
        var all: JSONObject = ["stroke": "#000000", "fill": "transparent", "strokeWidth": 2, "dash": "solid", "opacity": 1, "fontSize": 20, "fontFamily": "sans"]
        for (k, v) in style { all[k] = v }
        for (k, v) in more { o[k] = v }
        o["style"] = .object(all)
        return Serialize.sanitizeElements([.object(o)])
    }

    @discardableResult private static func picture(_ els: [WBElement], ratio: Double = 1) -> CGImage? {
        Renderer.renderImage(els, Camera(x: 0, y: 0, z: 1), Viewport(w: 800, h: 600), RenderOptions(theme: .light, pixelRatio: ratio), background: .plain)
    }

    /// The darkest pixel there is.
    private static func darkest(_ image: CGImage?) -> Int {
        guard let image, let data = image.dataProvider?.data as Data? else { return -1 }
        return stride(from: 0, to: data.count, by: 4).reduce(255) { min($0, Int(data[$1])) }
    }

    // MARK: Formulas

    /// The squares of such radii are infinite.
    func testArcsTooLargeToTurn() {
        for r in ["1e153", "1e200", "1e308"] {
            let path = SVGPathData.parse("M0 0A\(r) \(r) 0 0 1 10 10A\(r) 1 30 1 0 0 \(r)L5 5")
            XCTAssertEqual(path.currentPoint, CGPoint(x: 5, y: 5), r)
        }
        let turned = SVGPathData.parse("M0 0A5 5 0 0 1 10 0").boundingBoxOfPath
        XCTAssertEqual(turned.height, 5, accuracy: 0.01)
        XCTAssertTrue(MathEngine.loadMathNow())
        for nines in [100, 160, 300] { Self.formula("x\\rlap{\\enclose{circle}{\\hspace{\(String(repeating: "9", count: nines))em}}}") }
    }

    private static func formula(_ tex: String) {
        guard let graphic = MathEngine.typeset(tex, true)?.graphic,
            let cg = CGContext(
                data: nil, width: 400, height: 100, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return XCTFail(tex) }
        cg.translateBy(x: 10, y: 50)
        cg.scaleBy(x: 0.02, y: -0.02)
        MathDraw.drawGraphic(cg, graphic, "#000000")
    }

    /// Core Graphics makes every dash of a line, seen or not (1.5 s for each of these).
    func testEndlessDashes() {
        XCTAssertTrue(MathEngine.loadMathNow())
        let rows = String(repeating: "a\\\\\\hdashline ", count: 6)
        let time = Watchdog.run(30) { Self.formula("x\\rlap{\\begin{array}{c}\(rows)\\hspace{9999999em}\\end{array}}") }
        XCTAssertLessThan(time ?? 30, 2)
    }

    private static func error(_ tex: String) -> String? {
        if case .error(let text, _)? = MathEngine.typeset(tex, false) { return text }
        return nil
    }
    private static func times(_ n: Int, _ part: String, _ end: String = "") -> String { String(repeating: part, count: n) + "x" + String(repeating: end, count: n) }

    /// MathJax took 22 s for nested switches, and for commands that typeset their argument twice as long again with each level.
    /// src/math/budget.ts counts its steps, so it does not matter how a formula hides that.
    func testFormulasThatNeverEnd() {
        XCTAssertTrue(MathEngine.loadMathNow())
        for hostile in [
            Self.times(330, "\\tiny "), Self.times(130, "\\tiny%&\n") + Self.times(90, "\\tiny "), Self.times(150, "\\color{red}{", "}"), Self.times(12, "\\pmb{", "}"), Self.times(200, "\\pmb{", "}"),
            Self.times(30, "\\centernot{", "}"), Self.times(30, "\\xrightarrow{", "}"), Self.times(5, Self.times(50, "\\tiny ") + "\\,\\\\notag "), String(repeating: "\\ti\\label{}ny", count: 152) + " x",
            Self.times(5, Self.times(50, "\\tiny ") + "\\mmlToken{mspace}[width=&]{}"), Self.times(990, "{", "}"), Self.times(480, "x^{", "}"), Self.times(240, "\\frac{", "}2"),
        ] {
            let time = Watchdog.run(30) { XCTAssertEqual(Self.error(hostile), "Formula is too complex", hostile) }
            XCTAssertLessThan(time ?? 30, 4, hostile)
        }
        // The one after it is as ever.
        XCTAssertNil(Self.error("\\frac{a}{b}"))
    }

    /// Two hundred of them in one text took 17 s on the web. What each may take goes with its length, and all of a text share a limit.
    func testManyFormulasThatNeverEnd() {
        XCTAssertTrue(MathEngine.loadMathNow())
        func layout(_ formula: (Int) -> String) -> MathLayout.RichLayout {
            let text = (0..<200).map { "$\(formula($0))$" }.joined(separator: " ")
            return MathLayout.layoutMath(MathSegments.parseMath(text), { TestSupport.fixedMeasurer($0, .sans) }, nil, false)
        }
        let time = Watchdog.run(60) {
            let errors = layout { "\\pmb{\($0)}" + Self.times(20, "\\pmb{", "}") }.errors
            XCTAssertEqual(errors.count, 200)
            XCTAssertEqual(errors.first, "Formula is too complex")
            XCTAssertEqual(errors.last, "Too many formulas in one text")
        }
        XCTAssertLessThan(time ?? 60, 30)
        // As many ordinary ones as a text can have.
        XCTAssertEqual(layout { "\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}+\\ce{\($0)H2O + CO2 -> H2CO3}" }.errors, [])
    }

    /// Long ones take their time, but not a second for each thousand operators, and none is refused.
    func testLongFormulas() {
        XCTAssertTrue(MathEngine.loadMathNow())
        let row = "\\color{green}\\checkmark & \\color{red}\\times \\\\"
        for real in [
            Self.times(60, "{", "}"), Self.times(60, "\\tiny "), Self.times(130, "\\color{red}{a}+"), Self.times(70, "\\color{red}1\\color{blue}0"), Self.times(150, "{\\tiny x}"),
            "\\begin{matrix}" + Self.times(150, "\\small x\\\\") + "\\end{matrix}", "\\begin{matrix}" + Self.times(40, row) + "\\end{matrix}",
            "\\begin{array}{cccccccc}" + Self.times(90, "\\displaystyle\\alpha &") + "\\end{array}", "\\text{5% of a}" + Self.times(90, "+{\\small\\alpha}_{1}"),
            Self.times(95, "\\color{red}{\\alpha}+"), Self.times(62, "\\color{red}{\\frac{1}{2}}+"), Self.times(64, "\\displaystyle\\sum_{i=1}^{n}x_i+"), Self.times(100, "\\color{red}{\u{4F60}}"),
            "\\ce{" + Self.times(85, "H2O + CO2 -> H2CO3 + ") + "}", Self.times(990, "a+"), Self.times(1_990, "("), Self.times(390, "(a+b)"),
        ] {
            let time = Watchdog.run(30) { XCTAssertNil(Self.error(real), real) }
            XCTAssertLessThan(time ?? 30, 2, real)
        }
        let time = Watchdog.run(30) { _ = MathEngine.typeset(Self.times(980, "b+"), true) }
        XCTAssertLessThan(time ?? 30, 0.6)
    }

    // MARK: Texts

    /// Every beginning looked for its end in all of the text (2 s).
    func testBeginningsWithoutEnds() {
        let text = String(repeating: "\\begin{a}the\n", count: 25_000)
        var found: [MathSegments.Segment] = []
        let time = Watchdog.run(60) { found = MathSegments.parseMath(text) }
        XCTAssertLessThan(time ?? 60, 1)
        XCTAssertEqual(found.count, 1)
        XCTAssertEqual(MathSegments.parseMath("a\n\\begin{matrix}1\\end{matrix}\n\\begin{matrix}2\\end{matrix}\nb").count, 5)
    }

    /// Beside a formula a line was measured anew for every letter (5 s).
    func testALongLineWithAFormula() {
        XCTAssertTrue(MathEngine.loadMathNow())
        var style = Elements.defaultPrefs()
        style.fontSize = Constants.refFontPx
        var lines: [String] = []
        let time = Watchdog.run(60) { lines = TextMetrics.layoutText("$x$ " + String(repeating: "x", count: 32_000), style, 300_000).lines }
        XCTAssertLessThan(time ?? 60, 1)
        XCTAssertGreaterThan(lines.count, 1)
    }

    /// Core Graphics looked through every slanted glyph it had drawn, in every band (5 s).
    func testASlantedPage() {
        let line = String(repeating: "the quick brown fox jumps over a lazy dog ", count: 21)
        let els = Self.element("text", ["text": .string(Array(repeating: line, count: 20).joined(separator: "\n"))], ["fontSize": 24], rotation: 0.5).map(Elements.relayout)
        XCTAssertEqual(els.count, 1)
        guard let el = els.first else { return }
        let (c, z) = (Elements.elementCenter(el), 0.13)
        var image: CGImage?
        let time = Watchdog.run(60) {
            image = Renderer.renderImage(
                els, Camera(x: c.x - 700 / z, y: c.y - 450 / z, z: z), Viewport(w: 1400, h: 900), RenderOptions(theme: .light, pixelRatio: 2), background: .plain)
        }
        XCTAssertLessThan(time ?? 60, 1)
        XCTAssertLessThan(Self.darkest(image), 150)
    }

    /// CoreText looks back over all flags for each of them, and got them one by one out of a Swift string (5 s).
    func testALineOfFlags() {
        let els = Self.element("text", ["text": .string(String(repeating: "🇩🇪", count: 2000))])
        XCTAssertEqual(els.count, 1)
        let time = Watchdog.run(60) { Self.picture(els, ratio: 2) }
        XCTAssertLessThan(time ?? 60, 1)
    }

    /// All bands of a frame laid out and shaped the same text at the same time, each for itself (some 200 MB).
    func testAllBandsShapeATextOnce() {
        let els = Self.element("text", ["text": .string(String(repeating: "a漢", count: 20_000))], ["fontSize": 300])
        XCTAssertEqual(els.count, 1)
        Self.picture(Self.element("text", ["text": "a漢"], ["fontSize": 300]), ratio: 2)
        XCTAssertLessThan(MemoryLimit.run { Self.picture(els, ratio: 2) }, 100)
    }

    /// From some 10 000 letters on CoreText no longer joins Arabic letters, families of emoji and accents.
    func testVeryLongLinesAreShaped() {
        func glyphs(_ line: ShapedLine) -> Int { line.runs.reduce(0) { $0 + $1.glyphs.count } }
        for word in ["مرحبا ", "مرحبا", "नमस्ते ", "👩‍👩‍👧 ", "👩‍👩‍👧", "e\u{301}a "] {
            let one = 1200 / word.utf16.count
            let short = ShapedLine(String(repeating: word, count: one), .sans)
            let long = ShapedLine(String(repeating: word, count: one * 20), .sans)
            XCTAssertEqual(glyphs(long), glyphs(short) * 20, word)
            XCTAssertEqual(long.width, short.width * 20, accuracy: 1, word)
            XCTAssertEqual(TextMetrics.measureLine(String(repeating: word, count: one * 20), .sans), long.width, word)
        }
        // Up to 4096 units a line is one piece, as ever.
        XCTAssertEqual(LongLine.pieces(Array(repeating: 0x61, count: 4096)), [.init(range: 0..<4096)])
    }

    /// The pieces of a long line stand where the whole line would have them.
    func testPiecesOfALongLine() {
        func pieces(_ text: String, _ most: Int) -> [String] {
            let units = Array(text.utf16)
            return LongLine.pieces(units, most: most).map { ($0.rightToLeft ? "<" : "") + String(decoding: units[$0.range], as: UTF16.self) }
        }
        XCTAssertEqual(pieces("one two three", 8), ["one two ", "three"])
        // Whole characters, and the last one may go on.
        XCTAssertEqual(pieces("abcdefgh", 3), ["ab", "cd", "ef", "gh"])
        XCTAssertEqual(pieces("🇩🇪🇫🇷🇮🇹", 6), ["🇩🇪", "🇫🇷", "🇮🇹"])
        // Not inside of Hebrew if that is short, and the other way round if it is long.
        XCTAssertEqual(pieces("ab אבג דהו cd", 9), ["ab ", "אבג דהו ", "cd"])
        XCTAssertEqual(pieces("ab אבג דהו cd", 5), ["ab ", "< דהו", "<אבג", " cd"])
        // One character longer than a piece may be.
        XCTAssertEqual(pieces("e" + String(repeating: "\u{301}", count: 9), 4).map(\.utf16.count), [4, 4, 2])
    }

    // MARK: Strokes and graphs

    /// Every band kept all the curves of a stroke as points: 14 GB for the million points a stroke may have.
    func testAnEndlessScribble() {
        let n = 24_000
        let points = (0..<n).flatMap { (i: Int) -> [JSONValue] in [.number(Double(i % 797)), .number(i % 2 == 0 ? 0 : 600)] }
        for style in [["strokeWidth": 1], ["strokeWidth": 1, "opacity": 0.5]] as [JSONObject] {
            let els = Self.element("path", ["points": .array(points)], style)
            XCTAssertEqual(els.count, 1)
            XCTAssertLessThan(MemoryLimit.run { Self.picture(els, ratio: 2) }, 130)
        }
    }

    /// A line is one stroke of paint, also where it crosses itself: Core Graphics paints more than 256 points in parts.
    func testSeeThroughStrokesAreEven() {
        /// `rounds` times over the same loop.
        func loop(_ n: Int, _ rounds: Int, _ more: JSONObject, _ style: JSONObject) -> Int {
            let points = (0..<n * rounds).flatMap { (i: Int) -> [JSONValue] in
                let t = Double(i) / Double(n) * 2 * .pi
                return [.number(400 + 200 * cos(t)), .number(300 + 200 * sin(2 * t))]
            }
            var (o, s) = (more, style)
            o["points"] = .array(points)
            s["strokeWidth"] = 10
            return Self.darkest(Self.picture(Self.element("path", o, s)))
        }
        let single = loop(60, 1, [:], ["opacity": 0.4])
        XCTAssertEqual(single, 153, accuracy: 2)
        for (n, rounds) in [(300, 3), (100, 10), (3000, 6)] {
            XCTAssertEqual(loop(n, rounds, [:], ["opacity": 0.4]), single, accuracy: 2, "\(n) x \(rounds)")
            XCTAssertEqual(loop(n, rounds, [:], ["opacity": 0.4, "dash": "dashed"]), single, accuracy: 2, "\(n) x \(rounds)")
        }
        XCTAssertEqual(loop(80, 3, [:], ["opacity": 0.4, "dash": "dotted"]), single, accuracy: 2)
        let marker = loop(60, 1, ["highlighter": true], [:])
        XCTAssertEqual(loop(300, 3, ["highlighter": true], [:]), marker, accuracy: 2)
        XCTAssertEqual(loop(3000, 6, ["highlighter": true], [:]), marker, accuracy: 2)
    }

    private static func context() -> CGContext? {
        let cg = CGContext(
            data: nil, width: 1600, height: 1200, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        cg?.scaleBy(x: 2, y: 2)
        cg?.setLineCap(.round)
        cg?.setLineJoin(.round)
        return cg
    }

    /// Core Graphics takes more than the square of the dots in a row of pixels (1.5 s for these lines).
    func testThinDottedLines() {
        guard let cg = Self.context() else { return XCTFail() }
        cg.setLineWidth(0.75)
        let time = Watchdog.run(60) {
            for i in 0..<50 {
                let path = PathBuilder(PathBuilder.viewBox(800, 600, 8))
                path.moveTo(5, 10 + Double(i) * 11)
                path.lineTo(795, 10 + Double(i) * 11)
                PathBuilder.strokePath(cg, path, dash: [0.075, 1.65])
            }
        }
        XCTAssertLessThan(time ?? 60, 0.5)
    }

    /// Dashes of many points each, as in an area shaded with a thick pen: several of them in one stroke took seconds.
    func testAWideDashedStroke() {
        var rng = Rng(7)
        var (x, y) = (400.0, 300.0)
        let points = (0..<2_000).flatMap { _ -> [JSONValue] in
            x = min(700, max(100, x + Double.random(in: -10...10, using: &rng)))
            y = min(500, max(100, y + Double.random(in: -10...10, using: &rng)))
            return [.number(x), .number(y)]
        }
        let els = Self.element("path", ["points": .array(points)], ["strokeWidth": 250, "dash": "dashed"])
        let time = Watchdog.run(60) { Self.picture(els, ratio: 2) }
        XCTAssertLessThan(time ?? 60, 1)
    }

    /// A few tall swings do not make a flat scribble cheap to fill in one go: that grows with the square of its points.
    func testAFlatPressureScribble() {
        var rng = Rng(3)
        let points = (0..<4_000).flatMap { (i: Int) -> [Double] in
            if i % 1_000 == 999 { return [60, i % 2_000 == 999 ? 0 : 600] }
            return [Double.random(in: 400...600, using: &rng), Double.random(in: 300...301, using: &rng)]
        }
        // Averaged over the height of the swings it is some 25,000.
        XCTAssertGreaterThan(PathBuilder.fillEffort([points], Box(x0: 0, y0: 0, x1: 800, y1: 600)), 100_000)
        let widths = (0..<4_000).map { (i: Int) -> JSONValue in .number(i % 3 == 0 ? 0.3 : 1) }
        let els = Self.element("path", ["points": .array(points.map { .number($0) }), "widths": .array(widths)], ["strokeWidth": 3])
        XCTAssertEqual(els.first?.widths?.count, 4_000)
        let time = Watchdog.run(60) { Self.picture(els, ratio: 2) }
        XCTAssertLessThan(time ?? 60, 2.5)
    }

    /// Dashes go on in step along all of a line; Core Graphics itself begins anew every 256 points.
    func testDashesOfALongLineRunOn() {
        let points = (0..<700).map { i in
            let t = Double(i) / 700 * 2 * .pi
            return CGPoint(x: 400 + 370 * cos(t), y: 300 + 270 * sin(2 * t))
        }
        for (dash, phase, closed, more) in [([12, 9], 0, false, false), ([12, 9], 30, true, true), ([0.3, 6.6], 5, false, false), ([9, 6, 3], 12, true, false)]
            as [([Double], Double, Bool, Bool)]
        {
            let path = PathBuilder(PathBuilder.viewBox(800, 600, 8))
            let whole = CGMutablePath()
            if more {
                // A short part too, which stays in one stroke.
                path.moveTo(20, 20)
                path.lineTo(90, 20)
                whole.addLines(between: [CGPoint(x: 20, y: 20), CGPoint(x: 90, y: 20)])
            }
            path.moveTo(points[0].x, points[0].y)
            for p in points.dropFirst() { path.lineTo(p.x, p.y) }
            whole.addLines(between: points)
            if closed {
                path.close()
                whole.closeSubpath()
            }
            guard let ours = Self.context(), let theirs = Self.context() else { return XCTFail() }
            for cg in [ours, theirs] { cg.setLineWidth(3) }
            PathBuilder.strokePath(ours, path, dash: dash, phase: phase)
            theirs.addPath(whole.copy(dashingWithPhase: phase, lengths: dash.map { CGFloat($0) }))
            theirs.strokePath()
            guard let a = ours.makeImage()?.dataProvider?.data as Data?, let b = theirs.makeImage()?.dataProvider?.data as Data? else { return XCTFail() }
            // Only the smoothed edges may differ a little.
            var off = 0
            for i in stride(from: 3, to: min(a.count, b.count), by: 4) where abs(Int(a[i]) - Int(b[i])) > 128 { off += 1 }
            XCTAssertEqual(off, 0, "\(dash), \(phase)")
        }
    }

    /// Filled in one go, wide strokes that pressure shapes took a time that grew with the square of their edges (3 s for this one).
    func testAWidePressureStroke() {
        func stroke(_ n: Int, _ opacity: Double) -> [WBElement] {
            let points = (0..<2 * n).map { (i: Int) -> JSONValue in .number(Double(i * 7919 % 1009) / (i % 2 == 0 ? 1.25 : 1.7)) }
            let widths = (0..<n).map { (i: Int) -> JSONValue in .number(0.2 + Double(i * 613 % 101) / 170) }
            return Self.element("path", ["points": .array(points), "widths": .array(widths)], ["strokeWidth": 900, "opacity": .number(opacity)])
        }
        let els = stroke(160, 0.4)
        XCTAssertEqual(els.first?.widths?.count, 160)
        var image: CGImage?
        let time = Watchdog.run(60) { image = Self.picture(els, ratio: 2) }
        XCTAssertLessThan(time ?? 60, 1.5)
        // One layer of paint, though it is filled in parts.
        XCTAssertEqual(Self.darkest(image), 153, accuracy: 2)
    }

    /// Core Graphics took a time that grew with the square of the dashes (2 s for this curve, 20 s for faster ones).
    func testADashedCurve() {
        func curve(_ expr: String, _ dashed: Bool) -> [WBElement] {
            Self.element(
                "graph",
                [
                    "title": "", "xLabel": "", "yLabel": "", "params": [], "points": [], "yaw": 0.5, "pitch": 0.5,
                    "curves": [["kind": "function", "expr": .string(expr), "expr2": "", "tMin": 0, "tMax": 1, "color": "#000000", "dashed": .bool(dashed), "label": ""]],
                ])
        }
        // The curves are traced here.
        for expr in ["tan(100*x)", "5*sin(e^x)"] { for el in curve(expr, true) { _ = GraphScene.graphScene(el) } }
        let time = Watchdog.run(60) {
            for expr in ["tan(100*x)", "5*sin(e^x)"] { Self.picture(curve(expr, true)) }
        }
        XCTAssertLessThan(time ?? 60, 1)
        XCTAssertLessThan(Self.darkest(Self.picture(curve("x+0.5", true))), 60)
    }

    /// Between ends 1e30 apart the part of a line that shows came out as all of it, far beyond the window, and Core Graphics
    /// made every dot of that (1 s for this line, days for a longer one).
    func testALineFromFarAway() {
        let box = Box(x0: 0, y0: 0, x1: 800, y1: 600)
        for far in [1e30, -1e30, 1e17] {
            for end in [-1e7, 5e7, 1e13] {
                for line in [[far, far, end, end / 2], [end, end / 2, far, far]] {
                    for piece in Clip.clipPolyline(line, false, box) {
                        for (i, v) in piece.pts.enumerated() { XCTAssertTrue(v >= 0 && v <= (i % 2 == 0 ? 800 : 600), "\(line): \(piece.pts)") }
                    }
                }
            }
        }
        let els = Self.element("line", ["points": [1e30, 1e30, -1e7, -5e6]], ["dash": "dotted"])
        XCTAssertEqual(els.count, 1)
        let time = Watchdog.run(60) { Self.picture(els) }
        XCTAssertLessThan(time ?? 60, 0.5)
    }

    /// The view was cut into quarters of points along the edge of so wide a stroke, each with all of its pieces (3 s).
    func testAStrokeWiderThanTheWindow() {
        /// `n` times up and down, the right edge in the middle of the view.
        func stroke(_ n: Int, _ opacity: Double) -> CGImage? {
            let points = (0..<n).flatMap { (i: Int) -> [JSONValue] in
                [.number(400 - 5e5 + Double(i * 7919 % 1000) / 5000), .number(i % 2 == 0 ? -8e5 : 8e5)]
            }
            let els = Self.element("path", ["points": .array(points)], ["strokeWidth": 1e6, "opacity": .number(opacity)])
            XCTAssertEqual(els.count, 1)
            return Self.picture(els)
        }
        for opacity in [1, 0.5] {
            var image: CGImage?
            let time = Watchdog.run(60) { image = stroke(500, opacity) }
            XCTAssertLessThan(time ?? 60, 1)
            guard let image, let data = image.dataProvider?.data as Data? else { return XCTFail() }
            // Even, whatever it is painted in: the left half in its colour, the right one empty.
            for x in stride(from: 0, to: 800, by: 13) where abs(x - 400) > 3 {
                for y in stride(from: 0, to: 600, by: 17) {
                    XCTAssertEqual(Int(data[y * image.bytesPerRow + x * 4]), x < 400 ? Int((255 * (1 - opacity)).rounded()) : 255, accuracy: 1, "\(x), \(y)")
                }
            }
        }
    }

    /// The thin outlines of several selected strokes were darker where such a line crosses itself.
    func testOutlinesOfSelectedStrokesAreEven() {
        func darkest(_ n: Int) -> Int {
            let points = (0..<n).flatMap { (i: Int) -> [JSONValue] in
                let t = Double(i) / Double(n) * 2 * .pi * 3.3
                return [.number(400 + 300 * cos(t) * (0.5 + 0.5 * cos(t / 7))), .number(300 + 250 * sin(2 * t + 0.1))]
            }
            let list = ElementList(Self.element("path", ["points": .array(points)], ["opacity": 0]))
            guard let picture = ScenePicture(1600, 1216) else { return -1 }
            let state = SceneState(
                elements: list, draft: nil, camera: Camera(x: 0, y: 0, z: 1), width: 1600, height: 1216, ratio: 2, theme: .light, editingId: nil, faded: [],
                outlined: Set(list.items.map(\.id)))
            ScenePainter.paint(picture, state, front: nil, images: nil)
            var least = 255
            for y in 0..<1216 {
                for x in 0..<1600 { least = min(least, Int((picture.target.base + y * picture.target.bytesPerRow + x * 4 + 2).load(as: UInt8.self))) }
            }
            return least
        }
        let short = darkest(200)
        XCTAssertLessThan(short, 160)
        for n in [300, 600, 2000] { XCTAssertEqual(darkest(n), short, accuracy: 2, "\(n)") }
    }

    /// The parts that show of a line that comes from outside again and again were one path (1.5 s).
    func testAStarFromOutside() {
        let path = PathBuilder(PathBuilder.viewBox(800, 600, 8), measured: false)
        path.moveTo(400, 300)
        for i in 0..<4000 {
            let t = Double(i / 2 * 7919 % 1000) * 2 * .pi / 1000 + (i % 2 == 0 ? 0 : .pi)
            path.lineTo(400 + 2e5 * cos(t), 300 + 2e5 * sin(t))
        }
        guard let cg = CGContext(
            data: nil, width: 1600, height: 1200, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return XCTFail() }
        cg.scaleBy(x: 2, y: 2)
        let time = Watchdog.run(60) { PathBuilder.strokePath(cg, path) }
        XCTAssertLessThan(time ?? 60, 0.7)
    }

    /// In a window so low that a 256th of it is 0, the steps never became small enough.
    func testAGraphTooLowToHalve() {
        let curve: JSONValue = [
            "kind": "implicit", "expr": "sqrt(y)*0+sqrt(10^(-300)-y)*0+floor(y*10^300*10^20)=x+0.5", "expr2": "", "tMin": 0, "tMax": 1, "color": "ink", "dashed": false, "label": "",
        ]
        let els = Self.element(
            "graph",
            [
                "title": "", "xLabel": "", "yLabel": "", "curves": [curve], "params": [], "yaw": 0.5, "pitch": 0.5,
                "points": [["x": 0, "y": 1e-320, "label": "", "color": "ink"]],
                "window": ["xMin": -5, "xMax": 5, "yMin": 0, "yMax": 0, "zMin": 0, "zMax": 0],
            ])
        XCTAssertEqual(els.count, 1)
        XCTAssertLessThan(MemoryLimit.run { XCTAssertNotNil(Watchdog.run(20) { for el in els { _ = GraphScene.graphScene(el) } }) }, 200)
    }

    /// The cache told graphs apart by some of their fields only, and compared all those that differ elsewhere (1.5 s).
    func testManyGraphsThatDifferInOneField() {
        var graph = Elements.defaultGraphContent()
        graph.curves = [GraphCurve(kind: .function, expr: "x", expr2: "", tMin: 0, tMax: 1, color: "#000000", dashed: false, label: "")]
        graph.params = [GraphParam(name: "a", value: 1, min: 0, max: 1, step: 0)]
        graph.points = [GraphPoint(x: 0, y: 0, label: "", color: "#000000")]
        graph.window = GraphWindow(xMin: -1, xMax: 1, yMin: -1, yMax: 1, zMin: 0, zMax: 0)
        let changes: [(inout GraphContent, Int) -> Void] = [
            { $0.window.xMax += Double($1) }, { $0.window.yMax += Double($1) }, { $0.window.zMax += Double($1) }, { $0.window.zMin += Double($1) },
            { $0.curves[0].label = "\($1)" }, { $0.curves[0].expr2 = "\($1)" }, { $0.curves[0].tMax += Double($1) }, { $0.points[0].y += Double($1) },
            { $0.points[0].label = "\($1)" }, { $0.params[0].max += Double($1) },
        ]
        let graphs = (0..<2000).map { i in
            var g = graph
            changes[i % changes.count](&g, i + 1)
            return g
        }
        for g in graphs { _ = GraphScene.graphScene(g) }
        let time = Watchdog.run(60) { for _ in 0..<5 { for g in graphs { _ = GraphScene.graphScene(g) } } }
        XCTAssertLessThan(time ?? 60, 0.3)
    }

    // MARK: Changes and files

    /// Each element above the one before, all in one change: the list was freed one inside the other, as deep as it was long.
    @MainActor func testAChainOfNewElements() {
        let store = Store()
        let el = Self.element("rect", ["text": ""])[0]
        store.applyRemote((0..<50_000).map { i in .put(el.with { $0.id = "e\(i)" }, after: i == 0 ? .bottom : .above("e\(i - 1)")) })
        XCTAssertEqual(store.elements.count, 50_000)
        XCTAssertEqual(store.elements.items.last?.id, "e49999")
    }

    /// The time doubled with every comment (14 s for these).
    func testCommentsBeforeAnSvg() {
        func type(_ text: String) -> String { LiveStatus.sniffMime(Data(text.utf8)) }
        var found = ""
        let time = Watchdog.run(60) { found = type(String(repeating: "<!---->", count: 24) + "x") }
        XCTAssertLessThan(time ?? 60, 2)
        XCTAssertEqual(found, "application/octet-stream")
        let comment = "<!-- Created with Inkscape (http://www.inkscape.org/) -->"
        for text in ["<svg>", " \n<SVG a=\"b\">", "<?xml version=\"1.0\"?>\n<svg\n", "<?xml version=\"1.0\"?>\n\(comment)\n\n<svg ", "\(comment)<!-- <b> -->\n <svg>"] {
            XCTAssertEqual(type(text), "image/svg+xml", text)
        }
        for text in ["<svgs>", "\(comment)<p><svg>", "x<svg>", "<!-- <svg> "] { XCTAssertEqual(type(text), "application/octet-stream", text) }
    }
}
