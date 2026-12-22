import AppKit
import OSLog
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// Work on a background thread, with the small stack of one, that is given up after a while. nil: it was still busy.
enum Watchdog {
    @discardableResult static func run(_ seconds: Double = 20, _ work: @escaping () -> Void) -> Double? {
        let done = DispatchSemaphore(value: 0)
        let start = ContinuousClock.now
        DispatchQueue.global(qos: .userInitiated).async {
            work()
            done.signal()
        }
        return done.wait(timeout: .now() + seconds) == .success ? (ContinuousClock.now - start) / .seconds(1) : nil
    }
}

struct Rng: RandomNumberGenerator {
    var s: UInt64
    init(_ seed: UInt64) { s = seed &* 0x9E3779B97F4A7C15 | 1 }
    mutating func next() -> UInt64 { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s }
    mutating func int(_ n: Int) -> Int { Int(next() % UInt64(n)) }
    mutating func pick<T>(_ a: [T]) -> T { a[int(a.count)] }
    mutating func unit() -> Double { Double(next() >> 11) / Double(1 << 53) }
}

/// Stands in for the field of the graph panel that has the keyboard, with something typed and not entered.
final class TypedField: NSView, GraphFocus.Field {
    let stop = GraphFocus.Stop.expr(0)
    var typed: Bool
    var line: String
    private let graph: GraphEditorModel

    init(_ graph: GraphEditorModel, _ line: String, typed: Bool = false) {
        self.graph = graph
        self.line = line
        self.typed = typed
        super.init(frame: .zero)
        graph.focus.active = self
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func take() {
        guard typed, let curve = graph.curveRef(0) else { return }
        typed = false
        graph.setLine(curve, line)
    }
}

/// What must not be lost, and what must not be written down.
@MainActor final class RobustAppTests: XCTestCase {
    // MARK: Quitting

    /// A window that agreed to the quit goes on working while another one asks its question.
    func testQuitAsksAWindowAgainThatChanged() async {
        let a = IOBoard(), b = IOBoard()
        var asked = "", saved: ElementList?
        a.window.leaveHandler = { _ in
            asked += "a"
            saved = a.store.elements
            return true
        }
        b.window.leaveHandler = { _ in
            asked += "b"
            a.store.addElements([IOTest.rect("late")])
            a.store.commit()
            return true
        }
        var stays = await AppModel.whoStays([a.window, b.window]) { await $0.mayLeave(.home) }
        XCTAssertNil(stays)
        XCTAssertEqual(asked, "aba")
        XCTAssertTrue(saved === a.store.elements, "drawn during the question of b, and saved")
        // Something typed is not on the board yet.
        asked = ""
        a.window.leaveHandler = { _ in
            asked += "a"
            a.store.setEditing(nil)
            return true
        }
        b.window.leaveHandler = { _ in
            asked += "b"
            if asked == "ab" { a.store.setEditing("late") }
            return asked != "abab"
        }
        stays = await AppModel.whoStays([a.window, b.window]) { await $0.mayLeave(.home) }
        XCTAssertNil(stays)
        XCTAssertEqual(asked, "aba")
        // The first no ends it.
        b.window.leaveHandler = { _ in false }
        stays = await AppModel.whoStays([a.window, b.window]) { await $0.mayLeave(.home) }
        XCTAssertTrue(stays === b.window)
    }

    /// A graph whose slider plays in two windows, each of which takes longer to save than the next picture takes to come.
    func testQuitStopsWhatPlays() async {
        let boards = (0..<2).map { _ in IOBoard() }
        var asked = [0, 0], graphs: [GraphEditorModel] = []
        for (i, b) in boards.enumerated() {
            let graph = GraphEditorModel(app: b.app)
            b.store.addElements([EditorsGraphBench.graph("g", ["y = a*x"])])
            b.store.commit()
            b.store.setSelection(["g"])
            graph.render()
            graph.togglePlay("a")
            XCTAssertEqual(graph.playing, ["a"])
            graphs.append(graph)
            b.window.leaveHandler = { _ in
                asked[i] += 1
                guard asked[i] < 6 else { return false }
                guard await b.app.stopWork() else { return false }
                try? await Task.sleep(for: .milliseconds(40))
                return true
            }
        }
        let start = CACurrentMediaTime(), before = boards.map { $0.store.elements }
        let display = Task { while !Task.isCancelled { for g in graphs { g.tick(CACurrentMediaTime()) }; try? await Task.sleep(for: .milliseconds(5)) } }
        try? await Task.sleep(for: .milliseconds(60))
        XCTAssertFalse(before[0] === boards[0].store.elements, "it plays")
        let stays = await AppModel.whoStays(boards.map(\.window)) { await $0.mayLeave(.home) }
        display.cancel()
        XCTAssertNil(stays)
        XCTAssertLessThanOrEqual(asked.max()!, 2, "\(asked) in \(CACurrentMediaTime() - start) s")
        for (b, graph) in zip(boards, graphs) {
            XCTAssertEqual(graph.playing, [])
            XCTAssertFalse(b.store.hasUncommitted)
            b.store.undo()
            XCTAssertEqual(b.store.getElement("g")?.graph?.params.first?.value, 1, "one undo step")
            graph.dispose()
        }
    }

    /// A formula typed into the panel of a window that agreed, while another one asks: not on the board yet.
    func testQuitAsksAgainAboutWhatIsTypedIntoTheGraphPanel() async {
        let a = IOBoard(), b = IOBoard(), graph = GraphEditorModel(app: a.app)
        defer { graph.dispose() }
        a.store.addElements([EditorsGraphBench.graph("g", ["y = x"])])
        a.store.commit()
        a.store.setSelection(["g"])
        graph.render()
        let field = TypedField(graph, "y = x^2")
        var asked = "", saved: ElementList?
        a.window.leaveHandler = { _ in
            asked += "a"
            saved = a.store.elements
            return await a.app.stopWork()
        }
        b.window.leaveHandler = { _ in
            asked += "b"
            field.typed = true
            return true
        }
        let stays = await AppModel.whoStays([a.window, b.window]) { await $0.mayLeave(.home) }
        XCTAssertNil(stays)
        XCTAssertEqual(asked, "aba")
        XCTAssertEqual(saved?.first { $0.id == "g" }?.graph?.curves.map(GraphModel.curveToLine), ["y = x^2"])
    }

    func testABoardFileHasWhatIsTypedIntoTheGraphPanel() {
        let board = IOBoard(), graph = GraphEditorModel(app: board.app)
        defer { graph.dispose() }
        board.store.addElements([EditorsGraphBench.graph("g", ["y = x"])])
        board.store.commit()
        board.store.setSelection(["g"])
        graph.render()
        let field = TypedField(graph, "y = x^2", typed: true)
        var saved: [String]?
        board.app.actions.saveBoardFile = { saved = board.store.getElement("g")?.graph?.curves.map(GraphModel.curveToLine) }
        board.app.actions.saveBoard()
        XCTAssertEqual(saved, ["y = x^2"])
        XCTAssertFalse(field.typed)
    }

    // MARK: Logs

    /// The system's log can be read by others on this Mac: no names or places of the user's files.
    func testLogsNameNoFiles() async throws {
        let folder = try IOTest.folder("patient-Miller")
        defer { try? FileManager.default.removeItem(at: folder) }
        let nowhere = folder.appending(path: "not there/patient-Miller.qwb")
        let board = IOBoard()
        _ = IOBoard.panels(save: nowhere)
        let ok = await BoardFiles.saveBoardFile(board.app)
        XCTAssertFalse(ok)
        let log = try OSLogStore(scope: .currentProcessIdentifier)
        var ours: [String] = []
        try await IOTest.until("the log") {
            for entry in (try? log.getEntries()) ?? AnySequence([]) where entry.composedMessage.contains("could not save a board file") { ours.append(entry.composedMessage) }
            return !ours.isEmpty
        }
        XCTAssertEqual(ours.filter { $0.contains("Miller") }, [])
        XCTAssertTrue(ours.contains { $0.contains("NSCocoaErrorDomain 4") }, "says what went wrong: \(ours)")
    }
}

/// What another client, or a file, may hold: nothing of it may end the app, keep it busy for good, or reach for something outside.
final class RobustHostileTests: XCTestCase {
    // MARK: Elements

    static let numbers: [Double] = [
        0, -0.0, 1, -1, 0.5, 100, -100, 1e3, 1e5, 1e6, 1e9, 1e13, 2e13, 1e15, 1e18, 9.3e18, 1e19, 1e22, 1e30, -1e30, 1e-3, 1e-9, 1e-30, 5e-324, 1e-300, .pi, 45, 1e300,
    ]
    static func num(_ r: inout Rng) -> JSONValue {
        switch r.int(8) {
        case 0...3: return .number(r.unit() * 800)
        case 4: return .number(Double(sign: r.int(2) == 0 ? .plus : .minus, exponent: r.int(200) - 100, significand: 1 + r.unit()))
        default: return .number(r.pick(numbers))
        }
    }
    static let texts = [
        "", " ", "a", "\n\n\n", "$x^2$", "$$\\frac{a}{b}$$", "$", "$$", String(repeating: "word ", count: 3000), String(repeating: "x", count: 20000), String(repeating: "\n", count: 5000),
        "e\u{301}\u{301}\u{301}", "\u{202E}abc", "\u{0}\u{1}\u{7}", "👩‍👩‍👧‍👦", String(repeating: "\u{301}", count: 3000), "\u{FFFD}\u{FFFF}", "مرحبا שלום abc", "\t\t|\t", "$\\text{$x$}$", "$\\def\\a{\\a\\a}\\a$",
    ]
    static let exprs = [
        "x", "x^2", "sin(x)/x", "1/0", "x^x^x^x", "((((((((((x))))))))))", "tan(1/x)", "e^(e^(e^x))", "x!", "|x|", "sqrt(-x)", "floor(x*1e9)", "1e999", "x y z", "", "sin", "log(x)/0", "x^2+y^2=1", "sin(1000 x)sin(1000 y)",
        String(repeating: "(", count: 150) + "x" + String(repeating: ")", count: 149), String(repeating: "-", count: 299) + "x", String(repeating: "x^", count: 149) + "x", String(repeating: "sin ", count: 74) + "x",
        String(repeating: "|", count: 300), String(repeating: "2^", count: 149) + "x", "x" + String(repeating: "!", count: 100), String(repeating: "x/", count: 149) + "x", "gamma(x)", "mod(x,0)", "x²³⁴",
    ]

    static func element(_ r: inout Rng, _ i: Int) -> JSONValue {
        let type = r.pick(["rect", "ellipse", "diamond", "note", "text", "path", "path", "line", "image", "file", "graph"])
        var style: JSONObject = [:]
        style["stroke"] = .string(r.pick(["ink", "transparent", "#f00", "#12345678"]))
        style["fill"] = .string(r.pick(["ink", "transparent", "#ffee00", "#00f8"]))
        style["strokeWidth"] = num(&r)
        style["dash"] = .string(r.pick(["solid", "dashed", "dotted"]))
        style["opacity"] = .number(r.pick([0, 0.3, 1]))
        style["fontSize"] = num(&r)
        style["fontFamily"] = .string(r.pick(["sans", "serif", "mono"]))
        style["textAlign"] = .string(r.pick(["left", "center", "right"]))
        style["arrowStart"] = .string(r.pick(["none", "arrow", "triangle", "dot"]))
        style["arrowEnd"] = .string(r.pick(["none", "arrow", "triangle", "dot"]))
        if r.int(2) == 0 { style["cornerRadius"] = num(&r) }
        var o: JSONObject = [:]
        o["id"] = .string("e\(i)")
        o["type"] = .string(type)
        for k in ["x", "y", "w", "h"] { o[k] = num(&r) }
        o["rotation"] = r.int(2) == 0 ? .number(0) : num(&r)
        o["style"] = .object(style)
        if r.int(6) == 0 { o["group"] = .string("g\(r.int(2))") }
        if r.int(10) == 0 { o["locked"] = true }
        switch type {
        case "rect", "ellipse", "diamond", "note", "text": o["text"] = .string(r.pick(texts))
        case "path":
            let n = r.pick([1, 2, 3, 10, 200])
            o["points"] = .array((0..<n * 2).map { _ in num(&r) })
            o["highlighter"] = .bool(r.int(3) == 0)
            if r.int(2) == 0 { o["widths"] = .array((0..<n).map { _ in num(&r) }) }
        case "line": o["points"] = .array((0..<r.pick([4, 6])).map { _ in num(&r) })
        case "image":
            o["assetId"] = "none"
            if r.int(2) == 0 { o["page"] = num(&r) }
        case "file":
            o["assetId"] = "none"
            o["name"] = .string(r.pick(texts + ["../../x", "a.b.c.d", ".", String(repeating: "a", count: 9000) + ".zip"]))
            o["mime"] = "x/y"
            o["size"] = num(&r)
        default:
            o["title"] = .string(r.pick(texts))
            o["xLabel"] = .string(r.pick(texts))
            var curves: [JSONValue] = []
            for _ in 0..<r.int(5) {
                var c: JSONObject = [:]
                c["kind"] = .string(r.pick(["function", "function_of_y", "parametric", "polar", "implicit", "surface"]))
                c["expr"] = .string(r.pick(exprs))
                c["expr2"] = .string(r.pick(exprs))
                c["tMin"] = num(&r)
                c["tMax"] = num(&r)
                c["dashed"] = .bool(r.int(2) == 0)
                c["label"] = .string(r.pick(texts))
                curves.append(.object(c))
            }
            o["curves"] = .array(curves)
            var points: [JSONValue] = []
            for _ in 0..<r.int(4) { points.append(.object(["x": num(&r), "y": num(&r), "label": .string(r.pick(texts)), "color": "#f00"])) }
            o["points"] = .array(points)
            var params: [JSONValue] = []
            for k in 0..<r.int(3) { params.append(.object(["name": .string(["a", "b", "x"][k]), "value": num(&r), "min": num(&r), "max": num(&r), "step": num(&r)])) }
            o["params"] = .array(params)
            var w: JSONObject = [:]
            if r.int(3) != 0 { for k in ["xMin", "xMax", "yMin", "yMax", "zMin", "zMax"] { w[k] = num(&r) } }
            o["window"] = .object(w)
            o["yaw"] = num(&r)
            o["pitch"] = num(&r)
        }
        return .object(o)
    }

    static func cameras(_ els: [WBElement], _ r: inout Rng) -> [Camera] {
        var out = [Camera(x: 0, y: 0, z: 1), Camera(x: -100, y: -100, z: 0.1)]
        if !els.isEmpty {
            let el = r.pick(els)
            let b = Elements.renderBounds(el)
            let c = Point(b.x + b.w / 2, b.y + b.h / 2)
            let z = min(Constants.maxZoom, max(Constants.minZoom, 600 / max(b.w, b.h, 1e-300)))
            out.append(Camera(x: c.x - 400 / z, y: c.y - 300 / z, z: z))
            out.append(Camera(x: el.x - 400, y: el.y - 300, z: 1))
            let big = min(Constants.maxZoom, z * r.pick([10, 1e3, 1e6]))
            out.append(Camera(x: el.x - 400 / big, y: el.y - 300 / big, z: big))
        }
        return out.filter { $0.x.isFinite && $0.y.isFinite && $0.z.isFinite }
    }

    /// Everything that can happen to a board made of what somebody else sent.
    static func exercise(_ seed: UInt64) {
        var r = Rng(seed)
        var raw: [JSONValue] = []
        for i in 0..<(1 + r.int(4)) { raw.append(element(&r, i)) }
        let els = Serialize.sanitizeElements(raw)
        var laid: [WBElement] = []
        for el in els { laid.append(Elements.relayout(el)) }
        let list = els + laid
        for c in cameras(els, &r) {
            let theme = r.pick([ThemeName.light, .dark])
            for el in list {
                _ = Renderer.renderImage([el], c, Viewport(w: 800, h: 600), RenderOptions(theme: theme, pixelRatio: 2, faded: ["e1"]), background: .grid)
            }
            do {
                for p in [Point(0, 0), Point(400, 300), Point(1e30, -1e30)] {
                    let w = CameraMath.screenToWorld(c, p)
                    _ = Elements.hitTestAll(list, w, 5 / c.z)
                    for el in list {
                        _ = Elements.segmentHitsElement(el, w, Point(w.x + 1 / c.z, w.y), 3 / c.z)
                        _ = Elements.elementIntersectsRect(el, Rect(x: w.x, y: w.y, w: 10 / c.z, h: 10 / c.z))
                    }
                }
            }
            do {
                if let f = Handles.selectionFrame(els) {
                    let hs = Handles.frameHandles(f, c)
                    _ = Handles.hitHandle(hs, Point(1, 1))
                    _ = Handles.isSmallFrame(f, c)
                    for h in [HandleId.se, .n, .w] {
                        for p in [Point(1, 1), Point(1e30, -1e30), Point(f.cx, f.cy)] {
                            let next = Elements.resizeElements(els, f, h, p).elements
                            _ = Serialize.sanitizeElements(next.map(\.json))
                        }
                    }
                }
                for el in els where el.type == .line {
                    let hs = Handles.lineHandles(el, c)
                    for h in hs { _ = Elements.moveLinePoint(el, h.id, Point(1e30, 0), 1) }
                }
            }
        }
        for el in els { _ = el.json.data() }
        _ = Serialize.sanitizeElements(els.map(\.json))
        _ = Elements.rotateElements(els, Point(1e30, 2), 1)
        _ = Elements.cloneElements(els, 1e30, -1e30)
    }

    func testElements() {
        XCTAssertTrue(MathEngine.loadMathNow())
        for seed in 1...20 as ClosedRange<UInt64> where Watchdog.run(30, { Self.exercise(seed) }) == nil { return XCTFail("stuck: seed \(seed)") }
    }

    private static let look = RenderOptions(theme: .light, pixelRatio: 2)
    private static func style(_ width: Double, font: Double = 20) -> JSONValue {
        [
            "stroke": "ink", "fill": "transparent", "strokeWidth": .number(width), "dash": "solid", "opacity": 1, "fontSize": .number(font), "fontFamily": "sans", "textAlign": "center",
            "arrowStart": "none", "arrowEnd": "none", "cornerRadius": 0.5,
        ]
    }

    /// The step from one dot to the next is less than a number of this size can tell.
    func testGridFarOut() {
        for (at, z) in [(1.256353734977682e+30, 0.37), (-1.936708180045807e+28, 1.0), (1e19, 40)] {
            XCTAssertNotNil(Watchdog.run(10) { _ = Renderer.renderImage([], Camera(x: at, y: at, z: z), Viewport(w: 400, h: 300), Self.look, background: .grid) }, "\(at)")
        }
    }

    /// The edge of a ring as wide as its radius passes everywhere through the view in its middle.
    func testGiantRings() {
        for type in ["ellipse", "rect"] {
            for r in [6e4, 1e7, 1e13, 1e28] {
                let ring = Serialize.sanitizeElements([
                    ["id": "a", "type": .string(type), "x": .number(-r), "y": .number(-r), "w": .number(2 * r), "h": .number(2 * r), "rotation": 0, "text": "", "style": Self.style(2 * r)]
                ])
                XCTAssertEqual(ring.count, 1)
                XCTAssertNotNil(Watchdog.run { _ = Renderer.renderImage(ring, Camera(x: -400, y: -300, z: 1), Viewport(w: 800, h: 600), Self.look, background: .grid) }, "\(type) \(r)")
            }
        }
    }

    // MARK: Text

    /// The rule itself, one letter at a time (wrapParagraph and breakWord of src/core/text.ts).
    private static func plainLines(_ text: String, _ style: Style, _ width: Double) -> [String] {
        func fits(_ s: String) -> Bool { TextMetrics.layoutText(s, style, nil).width <= width }
        if fits(text) { return [text] }
        var lines: [String] = [], cur: String?
        for word in text.split(separator: " ", omittingEmptySubsequences: false).map(String.init) {
            let next = cur.map { "\($0) \(word)" } ?? word
            if fits(next) {
                cur = next
                continue
            }
            if let cur { lines.append(cur) }
            var part = ""
            for c in word.unicodeScalars {
                if !part.isEmpty, !fits(part + String(c)) {
                    lines.append(part)
                    part = ""
                }
                part.unicodeScalars.append(c)
            }
            cur = part
        }
        return lines + (cur.map { [$0] } ?? [])
    }

    func testLongTextWrapsAsByTheRule() {
        var style = Elements.defaultPrefs()
        style.fontSize = Constants.refFontPx
        for seed in 1...60 as ClosedRange<UInt64> {
            var r = Rng(seed)
            let letters = Array("iiilmnowWM.")
            let text = (0..<r.pick([1, 5, 60])).map { _ in String((0..<r.pick([0, 1, 4, 12, 300])).map { _ in r.pick(letters) }) }.joined(separator: " ")
            let width = r.pick([3, 40, 300, 5000]) * (1 + r.unit())
            XCTAssertEqual(TextMetrics.layoutText(text, style, width).lines, Self.plainLines(text, style, width), "seed \(seed)")
        }
    }

    /// (By the rule alone more than 40 s.)
    func testAVeryLongLine() {
        var style = Elements.defaultPrefs()
        style.fontSize = 1
        for text in [String(repeating: "x", count: 100_000), String(repeating: "word ", count: 20_000)] {
            var lines: [String] = []
            XCTAssertNotNil(Watchdog.run(10) { lines = TextMetrics.layoutText(text, style, 10_000).lines })
            XCTAssertGreaterThan(lines.count, 1)
        }
    }

    // MARK: The live room

    static let junk: [JSONValue] = [
        .null, true, false, "", "a", .number(0), .number(-1), .number(1e308), .number(-1e308), .number(9.007199254740993e15), .number(1e19), .number(0.5), .number(5e-324), [], ["a"], [[]], .object([:]), ["id": "a"],
        .string(String(repeating: "x", count: 70000)), .string("\u{0}"), .string("__proto__"), .string("\u{202E}\n\r\u{2028}"), .array(Array(repeating: .number(1e300), count: 3000)),
        .string("e\u{301}"), .string("\u{E9}"),
    ]
    static func mutate(_ v: JSONValue, _ r: inout Rng, _ rate: Int) -> JSONValue {
        if r.int(rate) == 0 { return r.pick(junk) }
        switch v {
        case .array(var a):
            for i in a.indices { a[i] = mutate(a[i], &r, rate) }
            if r.int(rate) == 0, let x = a.first { a.append(x) }
            if r.int(rate) == 0, !a.isEmpty { a.removeLast() }
            return .array(a)
        case .object(var o):
            for k in o.keys.sorted() { o[k] = mutate(o[k]!, &r, rate) }
            if r.int(rate) == 0, let k = o.keys.sorted().randomElement(using: &r) { o[k] = nil }
            if r.int(rate) == 0 { o[r.pick(["id", "type", "style", "points", "text", "x", "w", "zz"])] = r.pick(junk) }
            return .object(o)
        case .number: return r.int(rate) == 0 ? num(&r) : v
        default: return v
        }
    }
    static func op(_ r: inout Rng, _ ids: [String]) -> JSONValue {
        let id = r.pick(ids)
        let after: JSONValue = r.int(3) == 0 ? .null : .string(r.pick(ids))
        switch r.int(6) {
        case 0, 1:
            guard case .object(var el) = element(&r, r.int(12)) else { return .null }
            if r.int(3) == 0 { el["id"] = .string(id) }
            return ["t": "put", "el": .object(el), "after": after]
        case 2: return ["t": "del", "id": .string(id)]
        case 3: return ["t": "move", "id": .string(id), "after": after]
        default:
            guard case .object(var el) = element(&r, r.int(12)) else { return .null }
            el["id"] = nil
            el["type"] = nil
            for k in el.keys.sorted() where r.int(3) != 0 { el[k] = nil }
            return ["t": "set", "id": .string(id), "props": .object(el), "unset": .array(r.int(2) == 0 ? ["group", "widths", "text"] : [])]
        }
    }

    /// The room sends anything at all: the app stays in step with another client, whatever it could take of it.
    @MainActor func testRoom() async throws {
        for seed in 1...6 as ClosedRange<UInt64> {
            var r = Rng(seed)
            let server = FakeServer(), clock = VirtualClock()
            server.addBoard("b1", (0..<8).map { Self.element(&r, $0) }, shared: true)
            let me = try await LiveTestClient("b1", server.api, clock) { $0.peer = "me" }
            let other = try await LiveTestClient("b1", server.api, clock) { $0.peer = "you" }
            await settle()
            let ids = (0..<12).map { "e\($0)" } + ["nobody", "e\u{301}", "\u{E9}"]
            for _ in 0..<10 {
                let ops = (0..<(1 + r.int(6))).compactMap { _ in LiveEvents.toLiveOp(Self.mutate(Self.op(&r, ids), &r, 60)) }
                if !ops.isEmpty { server.remoteOps("b1", ops) }
                await settle()
                if let el = me.store.elements.first, r.int(2) == 0 {
                    me.store.setSelection([el.id])
                    me.store.updateElements([el.with { $0.x += 5 }])
                    if r.int(2) == 0 { me.store.commit() }
                }
                if r.int(4) == 0 { me.store.undo() }
                if r.int(6) == 0 { me.store.redo() }
                if r.int(8) == 0 { server.restartRoom("b1") }
                await settle()
                for _ in 0..<4 { _ = await clock.fireNext(); await settle() }
            }
            me.store.commit()
            for _ in 0..<60 {
                await settle()
                if await !clock.fireNext() { break }
            }
            XCTAssertEqual(me.sync.status, .saved, "seed \(seed)")
            XCTAssertNil(SyncJSON.difference(.array(me.store.elements.map(\.json)), .array(other.store.elements.map(\.json))), "seed \(seed)")
            me.sync.dispose()
            other.sync.dispose()
        }
    }

    func testFrames() {
        let el = Self.element
        var counts = [0, 0, 0]
        for seed in 1...800 {
            var r = Rng(UInt64(seed))
            let peer: JSONValue = ["peer": "p1", "userId": "u", "name": .string(r.pick(Self.texts)), "avatar": .number(3), "color": "#ff0000", "canEdit": true]
            let all: [JSONValue] = [
                ["type": "hello", "epoch": "e", "seq": .number(3), "resync": false, "saved": .number(2), "key": "abcdefghijklmnopqrstuvwx", "you": peer, "peers": [peer, peer]],
                ["type": "ops", "seq": .number(4), "from": "p1", "ops": [Self.op(&r, ["a"]), ["t": "put", "el": el(&r, 1), "after": .null]]],
                ["type": "ack", "seq": .number(4), "batch": "b", "ignored": ["a"]], ["type": "saved", "seq": .number(4)], ["type": "asset", "id": "a"], ["type": "join", "peer": peer], ["type": "leave", "peer": "p1"],
                ["type": "presence", "peer": "p1", "cursor": [.number(1), .number(2)], "selection": ["a", "b"]], ["type": "meta", "name": "x"], ["type": "access", "change": "role"], ["type": "bye"],
            ]
            let v = Self.mutate(r.pick(all), &r, 12)
            var data = Array(v.data())
            if r.int(4) == 0, !data.isEmpty { data[r.int(data.count)] = UInt8(r.int(256)) }
            if r.int(8) == 0 { data.removeLast(r.int(data.count)) }
            var parser = SseParser()
            var frames: [SseFrame] = []
            let wire = Data("event: ops\ndata: ".utf8) + Data(data) + Data("\n\n".utf8)
            var at = 0
            while at < wire.count {
                let n = min(wire.count - at, 1 + r.int(max(1, wire.count / 3)))
                try? parser.push(wire[at..<(at + n)]) { frames.append($0) }
                at += n
            }
            for frame in frames {
                switch LiveEvents.toLiveEvent(frame) {
                case .event: counts[0] += 1
                case .broken: counts[1] += 1
                case .skip: counts[2] += 1
                }
            }
        }
        XCTAssertGreaterThan(counts[0], 100)
        XCTAssertGreaterThan(counts[1], 100)
    }

    // MARK: Drawings

    static func svg(_ body: String, head: String = "", attributes: String = "") -> Data {
        Data("<?xml version=\"1.0\"?>\(head)<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" width=\"200\" height=\"100\" \(attributes)>\(body)</svg>".utf8)
    }
    /// What is blue here comes from a file, a script or an event: none of it may be seen.
    func testSvgReadsNoFilesAndRunsNothing() async throws {
        let dir = try IOTest.folder("svg")
        defer { try? FileManager.default.removeItem(at: dir) }
        let blue = PixelBuffer(8, 8)!
        blue.context()!.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 1, alpha: 1))
        blue.context()!.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        let file = dir.appending(path: "blue.png")
        try FileImport.encode(blue.image!, .png)!.write(to: file)
        let words = dir.appending(path: "words.txt")
        try Data("SECRET".utf8).write(to: words)
        let paint = "document.querySelector('rect').setAttribute('fill','#00f')"
        for (name, body, head) in [
            ("a blue one", "<rect width='200' height='100' fill='#00f'/>", ""),
            ("image", "<image width='200' height='100' preserveAspectRatio='none' href='\(file.absoluteString)' xlink:href='\(file.absoluteString)'/>", ""),
            ("path", "<image width='200' height='100' preserveAspectRatio='none' href='\(file.path)'/>", ""),
            ("style", "<style>@import url(\(file.absoluteString));svg{background:url(\(file.absoluteString))}</style><rect width='9' height='9'/>", ""),
            ("animated", "<image width='200' height='100'><set attributeName='href' to='\(file.absoluteString)'/></image>", ""),
            ("filter", "<filter id='f'><feImage href='\(file.absoluteString)' xlink:href='\(file.absoluteString)'/></filter><rect width='200' height='100' filter='url(#f)'/>", ""),
            ("page", "<foreignObject width='200' height='100'><img xmlns='http://www.w3.org/1999/xhtml' src='\(file.absoluteString)'/></foreignObject>", ""),
            ("entity", "<text y='50' font-size='50' fill='#00f'>&x;</text>", "<!DOCTYPE svg [<!ENTITY x SYSTEM \"\(words.absoluteString)\">]>"),
            ("script", "<rect width='200' height='100'/><script>\(paint)</script>", ""),
            ("event", "<rect width='200' height='100' onload=\"\(paint)\"/><image href='x' onerror=\"\(paint)\"/><animate attributeName='x' dur='0.01s' onbegin=\"\(paint)\"/>", ""),
        ] {
            guard let source = try? SvgSource(Self.svg(body, head: head)) else { continue }
            XCTAssertFalse(String(decoding: source.document.clean, as: UTF8.self).contains("SECRET"), name)
            let place = SvgPlace(x: 0, y: 0, width: 200, height: 100, fullWidth: 200, fullHeight: 100)
            let web = try? await source.render(1, 1, 0, 0, 200, 100)
            if name == "a blue one" { XCTAssertNotNil(web) }
            for image in [web, try? source.drawSimply(place)] {
                guard let image else { continue }
                let pixels = PixelBuffer(20, 10)!
                pixels.context()!.draw(image, in: CGRect(x: 0, y: 0, width: 20, height: 10))
                var seen = 0
                for y in 0..<10 { for x in 0..<20 { if let c = pixels.color(x, y).components, c[2] > 0.5, c[0] < 0.4, c[3] > 0.5 { seen += 1 } } }
                XCTAssertEqual(seen > 0, name == "a blue one", name)
            }
        }
    }

    static func laughs(_ levels: Int) -> Data {
        var head = "<!DOCTYPE svg [<!ENTITY a0 \"ha\">"
        for i in 1...levels { head += "<!ENTITY a\(i) \"\(String(repeating: "&a\(i - 1);", count: 10))\">" }
        return svg("<text y='20'>&a\(levels);</text>", head: head + "]>")
    }
    static func uses(_ levels: Int) -> Data {
        var body = "<defs><g id='u0'><path d='M0 0L9 9L0 9z'/></g>"
        for i in 1...levels { body += "<g id='u\(i)'>" + String(repeating: "<use href='#u\(i - 1)' x='1'/>", count: 10) + "</g>" }
        return svg(body + "</defs><use href='#u\(levels)'/>")
    }

    func testSvgLimits() throws {
        let entity = "<!DOCTYPE svg [<!ENTITY a \"\(String(repeating: "A", count: 20_000))\">]>"
        let nested = { (n: Int) in String(repeating: "<g>", count: n) + String(repeating: "</g>", count: n) }
        // The same declarations where a look at the file could miss them.
        let laughs = String(decoding: Self.laughs(4), as: UTF8.self), subset = laughs.components(separatedBy: "[")[1].components(separatedBy: "]>")[0]
        let hidden = { (outer: String, inner: String, end: String) in Self.svg("<text>&a4;</text>", head: "<!DOCTYPE svg \(outer) [\(inner)\(subset)\(end)]>") }
        let ebcdic = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.EBCDIC_CP037.rawValue)))
        let long = String(repeating: "n", count: 300)
        for (name, data, fine) in [
            ("laughs", Self.laughs(4), false),
            ("in an attribute", Self.svg("<rect id='&a4;'/>", head: String(decoding: Self.laughs(4), as: UTF8.self).components(separatedBy: "?>")[1].components(separatedBy: "<svg")[0]), false),
            ("hidden ampersands", Self.svg("<text>&b;</text>", head: "<!DOCTYPE svg [<!ENTITY a \"ha\"><!ENTITY b \"&#38;a;&#38;a;\">]>"), false),
            ("hidden in hex", Self.svg("<text>&b;</text>", head: "<!DOCTYPE svg [<!ENTITY a \"ha\"><!ENTITY b \"&#x0026;a;\">]>"), false),
            ("parameter", Self.svg("<text>x</text>", head: "<!DOCTYPE svg [<!ENTITY % p \"<!ENTITY a 'x'>\"> %p;]>"), false),
            ("one, often", Self.svg("<text>\(String(repeating: "&a;", count: 2_000))</text>", head: entity), false),
            ("one, often, in attributes", Self.svg(String(repeating: "<g id='&a;'/>", count: 2_000), head: entity), false),
            ("one, twice", Self.svg("<text>&a;&a;</text>", head: entity), true),
            ("deep", Self.svg(nested(1_900)), false),
            ("deep after a comment", Self.svg("<!-- </g></g> -->" + String(repeating: "<!-- </g> --><g a='/>'>", count: 1_000) + String(repeating: "</g>", count: 1_000)), false),
            ("deep in an entity", Self.svg("&g;", head: "<!DOCTYPE svg [<!ENTITY g \"\(nested(1_000))\">]>"), false),
            ("not so deep", Self.svg(nested(400)), true),
            ("a long row", Self.svg(String(repeating: "<g/><g></g>", count: 3_000)), true),
            ("namespaces", Data("<?xml version=\"1.0\" encoding=\"utf-8\"?><!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\" [<!ENTITY ns_svg \"http://www.w3.org/2000/svg\"><!ENTITY nbsp \"&#160;\">]><svg xmlns=\"&ns_svg;\" width=\"10\" height=\"20\"><text>a&nbsp;b &amp; c</text></svg>".utf8), true),
            ("utf-16", String(decoding: Self.svg("<g/>"), as: UTF8.self).replacingOccurrences(of: "1.0\"", with: "1.0\" encoding=\"utf-16\"").data(using: .utf16)!, true),
            ("deep in utf-16", String(decoding: Self.svg(nested(1_900)), as: UTF8.self).replacingOccurrences(of: "1.0\"", with: "1.0\" encoding=\"utf-16\"").data(using: .utf16)!, false),
            ("utf-7", Data("<?xml version='1.0' encoding='utf-7'?><svg xmlns='http://www.w3.org/2000/svg'>+ADw-g/+AD4-</svg>".utf8), false),
            ("after an address", hidden("SYSTEM \"<!--\"", "", ""), false), ("after an address in apostrophes", hidden("SYSTEM '<?'", "", ""), false),
            ("after a public name", hidden("PUBLIC \"'\" \"<![CDATA[\"", "", ""), false), ("after a notation", hidden("", "<!NOTATION n SYSTEM \"<!--\">", ""), false),
            ("after an entity elsewhere", hidden("", "<!ENTITY x SYSTEM \"'\">", ""), false), ("after an attribute", hidden("", "<!ATTLIST g a CDATA \"--><!--\">", ""), false),
            ("a long name", Self.svg("<text>\(String(repeating: "&\(long);", count: 2_000))</text>", head: entity.replacingOccurrences(of: "ENTITY a", with: "ENTITY \(long)")), false),
            ("ebcdic", laughs.data(using: ebcdic)!, false),
            ("a namespace for each", Self.svg(String(repeating: "<g/>", count: 2_000), head: "<!DOCTYPE svg [<!ATTLIST g xmlns:q CDATA \"\(String(repeating: "u", count: 10_000))\">]>"), false),
            ("a namespace for all", Self.svg("<g/><x:a/>", head: "<!DOCTYPE svg [<!ATTLIST svg xmlns:x CDATA #FIXED \"http://x.org/1\">]>"), true),
            ("attributes", Self.svg("<g \((0..<40_000).map { "a\($0)='' " }.joined())/>"), false),
            ("latin 1", Data("<?xml version='1.0' encoding='ISO-8859-1'?><svg xmlns='http://www.w3.org/2000/svg'><text>".utf8) + Data([0xE9]) + Data("</text></svg>".utf8), true),
            // The comment goes on to the next "-->".
            ("after a short comment", hidden("", "<!--><!NOTATION n SYSTEM '-->", "<!-- '> -->"), false),
            ("after a shorter one", hidden("", "<!---><!NOTATION n SYSTEM '-->", "<!-- '> -->"), false),
            ("deep after a short comment", Self.svg("<!--><a b=' -->\(nested(1_900))<!-- '/> -->"), false),
            ("a long prefix for each", Self.svg(String(repeating: "<g/>", count: 1_500), head: "<!DOCTYPE svg [<!ATTLIST g xmlns:\(String(repeating: "p", count: 10_000)) CDATA 'u'>]>"), false),
            ("attributes for each", Self.svg("<g/>", head: "<!DOCTYPE svg [<!ATTLIST g \((0..<200).map { "a\($0) CDATA '' " }.joined())>]>"), false),
            // XMLDocument, which read these before, crashed on them.
            ("an error, then a warning", Self.svg("<q:a/><g xml:space='1 2'/>"), false), ("parameters", Self.svg("", head: "<!DOCTYPE svg [%p;%p;]>"), false),
            ("an unknown prefix, an unknown entity", Self.svg("<q:a/>&nbsp;", head: "<!DOCTYPE svg SYSTEM \"x\">"), false),
            ("an unknown entity", Self.svg("&nbsp;", head: "<!DOCTYPE svg SYSTEM \"x\">"), false), ("only a warning", Self.svg("<g xml:space='1 2'/>"), true),
            ("an error by way of an entity", Self.svg("<g xmlns:q='&b;'/><g xml:space='1 2'/>", head: "<!DOCTYPE svg [<!ENTITY b ''>]>"), false),
            ("an error in an entity", Self.svg("&b;<g xml:space='1 2'/>", head: "<!DOCTYPE svg [<!ENTITY b '<q:g/>'>]>"), false),
        ] {
            XCTAssertEqual(SvgDocument(data) != nil, fine, name)
        }
        // Drawings in a drawing share what they may add.
        let inner = Self.svg("<text>\(String(repeating: "&a;", count: 60))</text>", head: entity).base64EncodedString()
        let many = SvgDocument(Self.svg(String(repeating: "<image href='&i;'/>", count: 20), head: "<!DOCTYPE svg [<!ENTITY i \"data:image/svg+xml;base64,\(inner)\">]>"))
        XCTAssertLessThan(try XCTUnwrap(many).clean.count, 16 << 20)
        // What is taken out goes in one go.
        let scripts = Self.svg(String(repeating: "<script/>", count: 40_000) + "<g/>"), start = ContinuousClock.now
        XCTAssertEqual(SvgDocument(scripts).map { String(decoding: $0.clean, as: UTF8.self).contains("script") }, false)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(2))
        // Lists as long as these took more stack than a background thread has.
        let names = (0..<17_000).map { "a\($0)" }
        for type in ["<!ATTLIST g a (\(names.joined(separator: "|"))) #IMPLIED>", "<!ELEMENT g (\(names.joined(separator: ",")))>"] {
            XCTAssertNotNil(Watchdog.run { XCTAssertNotNil(SvgDocument(Self.svg("<g/>", head: "<!DOCTYPE svg [\(type)]>"))) })
        }
    }

    /// XMLDocument took 7 seconds for the first of these and 10 for the second, and four times as many for twice the size.
    func testLargeSvgIsReadAtOnce() throws {
        for (name, data) in [
            ("a photo of 8 MB", Self.svg("<image href='data:image/png;base64,\(String(repeating: "A", count: 10_400_000))'/>")),
            ("an entity, often", Self.svg("<text>\(String(repeating: "&a;", count: 150_000))</text>", head: "<!DOCTYPE svg [<!ENTITY a \"\(String(repeating: "x", count: 50))\">]>")),
        ] {
            let start = ContinuousClock.now
            XCTAssertGreaterThan(try XCTUnwrap(SvgDocument(data), name).clean.count, 7_000_000, name)
            XCTAssertLessThan(ContinuousClock.now - start, .seconds(4), name)
        }
    }

    /// The copy is what the file says, in XML that can be read again, and has no document type of its own.
    func testCleanSvgIsWhole() throws {
        let head = "<!DOCTYPE svg [<!ENTITY st 'fill=\"red\" x'><!ENTITY both \"<g id='in'>&#38;amp;</g>\"><!ATTLIST rect fill CDATA 'blue' y CDATA #IMPLIED>]>"
        let source = Self.svg("<g xmlns:x='http://example.com/ns?a=1&amp;b=2' x:y='&st;'/><rect/><rect fill='lime'/>&both;<text>&st;</text>", head: head)
        let clean = try XCTUnwrap(SvgDocument(source)).clean, text = String(decoding: clean, as: UTF8.self)
        XCTAssertEqual(SvgDocument(clean)?.clean, clean)
        XCTAssertFalse(text.contains("DOCTYPE"))
        for part in ["ns?a=1&amp;b=2\"", "x:y=\"fill=&quot;red&quot; x\"", "<rect fill=\"blue\"/>", "<rect fill=\"lime\"/>", "<g id=\"in\">&amp;</g>", "<text>fill=\"red\" x</text>"] {
            XCTAssertTrue(text.contains(part), "\(part) in \(text)")
        }
        // Declarations in the value of an attribute, which came out of the copy as declarations.
        let smuggled = Self.svg("<g xmlns:z='&amp;a1;'/>", head: "<!DOCTYPE svg [<!ATTLIST g a CDATA '&#34;>&#60;!ENTITY a1 &#34;ha&#34;>&#60;!ATTLIST g b CDATA &#34;'>]>")
        if let clean = SvgDocument(smuggled)?.clean { XCTAssertFalse(String(decoding: clean, as: UTF8.self).contains("<!ENTITY")) }
        // Sizes: only plain numbers and px.
        for (attributes, width, height) in [
            ("width=' 30px ' height='20'", 30.0, 20.0), ("width='30 px' height='20' viewBox='0 0 4 2'", 40, 20), ("width='1e3' height='-5' viewBox=' 0,0 7 , 8 '", 7, 8), ("viewBox='0 0 5 6 7'", 300, 150),
            ("width='\(String(repeating: "1", count: 400))' height='.'", 300, 150),
        ] {
            let doc = try XCTUnwrap(SvgDocument(Data("<svg xmlns='http://www.w3.org/2000/svg' \(attributes)/>".utf8)))
            XCTAssertEqual([doc.width, doc.height], [width, height], attributes)
        }
    }

    func testSvgWithEndlessCopies() async throws {
        let circle = "<g id='a'><use href='#b'/></g><g id='b'><use href='#a'/><use xlink:href='#c'/></g><path id='c' d='M0 0'/><use href='#a'/><use href='#none'/>"
        for (name, data, endless) in [("few", Self.uses(3), false), ("in circles", Self.svg(circle), false), ("a million", Self.uses(6), true), ("too many to count", Self.uses(40), true)] {
            XCTAssertNotNil(Watchdog.run { XCTAssertEqual(SvgDocument(data)?.endless, endless, name) }, name)
        }
        let inner = Self.svg("<image href='data:image/svg+xml;base64,\(Self.uses(9).base64EncodedString())'/>")
        XCTAssertEqual(SvgDocument(inner).map { String(decoding: $0.clean, as: UTF8.self).contains("base64") }, false)
        // Nobody waits for one: not for WebKit, nor for the system, which takes ten times as long for each further pattern.
        let patterns = (0..<7).map { i in "<pattern id='p\(i)' width='9' height='9' patternUnits='userSpaceOnUse'>\(String(repeating: "<rect width='9' height='9' fill='url(#p\(i + 1))'/>", count: 10))</pattern>" }
        let both = String(decoding: Self.uses(9), as: UTF8.self).replacingOccurrences(of: "<defs>", with: "<defs>\(patterns.joined())").replacingOccurrences(of: "</svg>", with: "<rect width='99' height='99' fill='url(#p0)'/></svg>")
        for data in [Self.uses(9), Data(both.utf8)] {
            let source = try SvgSource(data), start = ContinuousClock.now
            do {
                _ = try await source.render(1, 1, 0, 0, 200, 100)
                XCTFail("drawn")
            } catch { XCTAssertEqual(error as? PdfPageCache.PageError, .unreadable) }
            XCTAssertLessThan(ContinuousClock.now - start, .seconds(4))
        }
    }

    /// Eight levels of markers, ten in each: WebKit reads them at once and draws them for minutes.
    func testSvgTooHardForWebKit() async throws {
        let levels = (0..<8).map { i in "<marker id='m\(i)' markerWidth='9' markerHeight='9'>\(String(repeating: "<path d='M0 0L5 5' stroke='red' marker-start='url(#m\(i + 1))'/>", count: 10))</marker>" }
        let hard = Self.svg("<defs>\(levels.joined())<marker id='m8'><path d='M0 0L5 5'/></marker></defs><path d='M10 10L50 50' stroke='red' marker-start='url(#m0)'/>")
        // Without the markers, but there.
        _ = try await SvgSource(hard).render(1, 1, 0, 0, 200, 100)
        // Not tried again, also when the board is opened anew.
        let start = ContinuousClock.now
        _ = try await SvgSource(hard).render(1, 2, 0, 0, 400, 200)
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(4))
        // The others have WebKit, which alone knows this colour.
        let image = try await SvgSource(Self.svg("<rect width='200' height='100' fill='hsl(240 100% 50%)'/>")).render(1, 1, 0, 0, 200, 100)
        let pixels = PixelBuffer(2, 2)!
        pixels.context()!.draw(image, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        XCTAssertGreaterThan(try XCTUnwrap(pixels.color(0, 0).components)[2], 0.9)
    }

    // MARK: Work of the system that does not end

    func testOwnThread() async throws {
        let file = OwnThread.File(Data("slow".utf8)), other = OwnThread.File(Data("other".utf8)), tries = OSAllocatedUnfairLock(initialState: 0)
        let slow = { @Sendable () -> Int in
            tries.withLock { $0 += 1 }
            Thread.sleep(forTimeInterval: 1)
            return 1
        }
        for file in [file, OwnThread.File(Data("slow".utf8))] {
            do {
                _ = try await OwnThread.run(file, 1, seconds: 0.2, slow)
                XCTFail("in time")
            } catch { XCTAssertTrue(error is OwnThread.GaveUp) }
            XCTAssertThrowsError(try OwnThread.wait(file, 1, seconds: 0.2, slow)) { XCTAssertTrue($0 is OwnThread.GaveUp) }
        }
        XCTAssertEqual(tries.withLock { $0 }, 1)
        // Another part of it, another file, and as deep as it likes.
        XCTAssertEqual(try OwnThread.wait(file, 2, seconds: 20) { 2 }, 2)
        func deep(_ n: Int) -> Int { n == 0 ? 0 : withUnsafeTemporaryAllocation(byteCount: 1000, alignment: 8) { $0[n % 1000] = 1; return deep(n - 1) + Int($0[n % 1000]) } }
        XCTAssertEqual(try OwnThread.wait(other, 1, seconds: 20) { deep(20_000) }, 20_000)
    }

    /// Forms that each draw the next one ten times: 2.6 s for six levels, for ever with ten.
    static func forms(annotation: Bool) -> Data {
        let form = { (next: Int) in "<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << /XObject << /X \(next) 0 R >> >> /Length 60 >>\nstream\n\(String(repeating: "/X Do ", count: 10))\nendstream" }
        let what = annotation ? "/Annots [5 0 R]" : "/Contents 6 0 R /Resources << /XObject << /X 7 0 R >> >>"
        return pdf([
            "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", page.replacingOccurrences(of: ">>", with: "\(what) >>"), page,
            "<< /Type /Annot /Subtype /Square /Rect [0 0 100 100] /F 4 /AP << /N 7 0 R >> >>", "<< /Length 5 >>\nstream\n/X Do\nendstream",
        ] + (8..<14).map(form) + ["<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length 21 >>\nstream\n1 0 0 rg 0 0 50 50 re f\nendstream"], "/Root 1 0 R")
    }

    func testPagesThatDrawForEver() throws {
        for annotation in [false, true] {
            let source = try PdfSource(Self.forms(annotation: annotation), patience: 0.5), start = ContinuousClock.now
            XCTAssertThrowsError(try source.draw(1, 1, 0, 0, 100, 100)) { XCTAssertEqual($0 as? PdfPageCache.PageError, .unreadable) }
            // The next page is there, and what others draw see-through does not wait for the annotation.
            XCTAssertNoThrow(try source.draw(2, 1, 0, 0, 100, 100))
            SeeThrough.begin()
            SeeThrough.end()
            XCTAssertLessThan(ContinuousClock.now - start, .seconds(2), "\(annotation)")
        }
    }

    // MARK: PDF files

    static func tryAll(_ data: Data) {
        if let doc = try? PdfStamper(data) {
            let pixels = PixelBuffer(4, 4)!
            let copy = doc.copy(doc.pages[0])
            _ = doc.pages.map(\.size)
            try? doc.draw(pixels, on: doc.pages[doc.pages.count - 1], part: UnitRect(u0: 0, v0: 0, u1: 1, v1: 1), multiply: true)
            try? doc.draw(pixels, on: copy, part: UnitRect(u0: 0, v0: 0, u1: 1, v1: 1), multiply: false)
            _ = try? doc.save()
        }
        if let source = try? PdfSource(data) {
            for n in [1, source.numPages, 0, Int.max] {
                if let s = try? source.pageSize(n) {
                    let k = min(1, 200 / max(s.width, s.height))
                    _ = try? source.draw(n, k, 0, 0, max(1, min(200, Int(s.width * k))), max(1, min(200, Int(s.height * k))))
                }
            }
        }
    }

    static func pdf(_ objects: [String], _ trailer: String, prev: String = "") -> Data {
        var out = "%PDF-1.7\n"
        var at: [Int] = []
        for (i, o) in objects.enumerated() { at.append(out.utf8.count); out += "\(i + 1) 0 obj\n\(o)\nendobj\n" }
        let x = out.utf8.count
        out += "xref\n0 \(objects.count + 1)\n0000000000 65535 f \n"
        for a in at { out += String(repeating: "0", count: 10 - String(a).count) + "\(a) 00000 n \n" }
        out += "trailer\n<< /Size \(objects.count + 1) \(trailer) >>\nstartxref\n\(x)\n%%EOF\n"
        return Data(out.utf8)
    }
    static let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"

    func testCraftedPdfs() {
        let root = "<< /Type /Catalog /Pages 2 0 R >>", pages = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"
        var files = ["/Prev -5", "/XRefStm -5", "/Prev 9223372036854775807", "/Prev 99999999999999999999"].map { Self.pdf([root, pages, Self.page], "/Root 1 0 R \($0)") }
        files.append(Self.pdf([root, pages.replacingOccurrences(of: "/Count 1", with: "/Count 9223372036854775807"), Self.page], "/Root 1 0 R"))
        for box in ["0 0 1e308 1e308", "0 0 1e-300 1e-300", "100 100 0 0"] {
            files.append(Self.pdf([root, pages, "<< /Type /Page /Parent 2 0 R /MediaBox [\(box)] /UserUnit 1e300 /Rotate 9223372036854775807 >>"], "/Root 1 0 R"))
        }
        // A stream of objects whose own numbers are packed in it.
        let table = "5 0 6 2 7 4 "
        for (n, first, length) in [("5 0 R", "\(table.utf8.count)", "14"), ("3", "6 0 R", "14"), ("3", "\(table.utf8.count)", "7 0 R"), ("3", "9223372036854775807", "14"), ("3", "-100", "14")] {
            files.append(Data("""
                %PDF-1.7
                1 0 obj
                \(root)
                endobj
                2 0 obj
                << /Type /Pages /Kids [3 0 R] /Count 5 0 R >>
                endobj
                3 0 obj
                \(Self.page)
                endobj
                4 0 obj
                << /Type /ObjStm /N \(n) /First \(first) /Length \(length) >>
                stream
                \(table)9 1 3
                endstream
                endobj
                trailer
                << /Root 1 0 R >>

                """.utf8))
        }
        for (i, file) in files.enumerated() { XCTAssertNotNil(Watchdog.run { Self.tryAll(file) }, "\(i)") }
    }

    /// Deeper than the stack of a background thread.
    func testDeepPdfs() throws {
        for key in ["N", "First", "Length"] {
            let chain = Self.chain(3_000, key)
            XCTAssertNotNil(Watchdog.run { Self.tryAll(chain) }, key)
            XCTAssertEqual(try PdfSource(chain).numPages, 1, key)
            XCTAssertNoThrow(try PdfStamper(chain), key)
        }
        let nodes = (0..<5_000).map { "<< /Type /Pages /Kids [\($0 + 3) 0 R] /Count 1 >>" }
        let tree = Self.pdf(["<< /Type /Catalog /Pages 2 0 R >>"] + nodes + ["<< /Type /Page >>"], "/Root 1 0 R")
        XCTAssertNotNil(Watchdog.run { Self.tryAll(tree) })
    }

    /// Streams of objects that each say one of their numbers is in the next one.
    static func chain(_ n: Int, _ key: String) -> Data {
        var out = Data("%PDF-1.7\n".utf8), rows = Data(), index = ""
        func row(_ number: Int, _ type: UInt8, _ at: Int) {
            index += "\(number) 1 "
            rows.append(contentsOf: [type, UInt8(at >> 24 & 255), UInt8(at >> 16 & 255), UInt8(at >> 8 & 255), UInt8(at & 255), 0])
        }
        func add(_ number: Int, _ object: String) {
            row(number, 1, out.count)
            out.append(Data("\(number) 0 obj\n\(object)\nendobj\n".utf8))
        }
        add(1, "<< /Type /Catalog /Pages 2 0 R >>")
        add(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
        add(3, page.replacingOccurrences(of: ">>", with: "/Rotate 100000 0 R >>"))
        // Object 100000 + k is in stream 10 + k, for the stream before.
        let numbers = ["N": "1", "First": "9", "Length": "11"]
        for k in 0..<n {
            let entries = numbers.sorted { $0.key < $1.key }.map { "/\($0.key) \($0.key == key && k < n - 1 ? "\(100_001 + k) 0 R" : $0.value)" }
            add(10 + k, "<< /Type /ObjStm \(entries.joined(separator: " ")) >>\nstream\n\(100_000 + k) 0 \((k == 0 ? "0" : numbers[key]!).padding(toLength: 2, withPad: " ", startingAt: 0))\nendstream")
        }
        for k in 0..<n { row(100_000 + k, 2, 10 + k) }
        let at = out.count
        row(9, 1, at)
        out.append(Data("9 0 obj\n<< /Type /XRef /Size 200000 /Root 1 0 R /W [1 4 1] /Index [\(index)] /Length \(rows.count) >>\nstream\n".utf8) + rows)
        return out + Data("\nendstream\nendobj\nstartxref\n\(at)\n%%EOF\n".utf8)
    }

    /// Without a table each "12 0 obj" is read, and an open bracket goes on to the end of the file: four times the work for
    /// twice the size.
    func testPdfThatIsReadOverAndOver() throws {
        for line in ["# 0 obj(", "trailer("] {
            let lines = (0..<16_000).map { line.replacingOccurrences(of: "#", with: "\($0 + 10)") }.joined(separator: "\n")
            let whole = String(decoding: Self.pdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", Self.page, "<< /Length \(lines.utf8.count) >>\nstream\n\(lines)\nendstream"], "/Root 1 0 R"), as: UTF8.self)
            let file = Data(whole.replacingOccurrences(of: "xref\n", with: "xxxx\n").utf8)
            XCTAssertThrowsError(try PdfStamper(file)) { XCTAssertEqual($0 as? PdfEditFailure, .damaged) }
        }
        // A few hundred bytes can hold a hundred million of these.
        for (most, fine) in [(5, true), (4, false)] {
            var lexer = PdfLexer(Data("[0 0 0 0]".utf8), most: most)
            XCTAssertEqual((try? lexer.object()) != nil, fine)
        }
    }

    /// What many pages or streams share is not gone through for each of them, and a byte does not become a line of 64 MB.
    func testPdfsThatShare() throws {
        let kids = { (n: Int) in "<< /Type /Pages /MediaBox 3 0 R /Kids [\((0..<n).map { "\($0 + 5) 0 R" }.joined(separator: " "))] /Count \(n) >>" }
        let page = "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>", root = "<< /Type /Catalog /Pages 2 0 R >>"
        let zeros = "[0 0 100 100 \(String(repeating: "0 ", count: 20_000))]"
        let boxes = Self.pdf([root, kids(1_000), zeros, "[]"] + Array(repeating: page, count: 1_000), "/Root 1 0 R")
        // Without a table each stream of objects is looked into.
        let streams = { (how: String, n: Int, extra: String) in
            var out = Data("%PDF-1.7\n1 0 obj\n\(root)\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n\(Self.page)\nendobj\n4 0 obj\n\(extra)\nendobj\n".utf8)
            for i in 0..<n {
                out += Data("\(10 + i) 0 obj\n<< /Type /ObjStm /N 0 /First 0 \(how) /Length 9 >>\nstream\n".utf8) + Data([120, 156, 99, 2, 0, 0, 3, 0, 3]) + Data("\nendstream\nendobj\n".utf8)
            }
            return out + Data("trailer\n<< /Root 1 0 R >>\n".utf8)
        }
        let wide = "/Filter /FlateDecode /DecodeParms << /Predictor 12 /Colors 32 /BitsPerComponent 16 /Columns 1048576 >>"
        for (name, file, pages) in [
            ("a box", boxes, 1_000), ("long lines", streams(wide, 40, "0"), 1), ("filters", streams("/Filter 4 0 R", 1_000, "[\(String(repeating: "/None ", count: 20_000))]"), 1),
        ] {
            let start = ContinuousClock.now
            XCTAssertEqual(try PdfStamper(file).pages.count, pages, name)
            XCTAssertLessThan(ContinuousClock.now - start, .seconds(1.5), name)
        }
        // Each page that is drawn on gets a list of its own.
        let contents = Self.pdf([root, kids(60), "[0 0 100 100]", "[\(String(repeating: "9999999 0 R ", count: 90_000))]"] + Array(repeating: page, count: 60), "/Root 1 0 R")
        let doc = try PdfStamper(contents), pixels = PixelBuffer(4, 4)!
        for page in doc.pages { try doc.draw(pixels, on: page, part: UnitRect(u0: 0, v0: 0, u1: 1, v1: 1), multiply: false) }
        XCTAssertThrowsError(try doc.save()) { XCTAssertEqual($0 as? PdfEditFailure, .damaged) }
    }

    func testDamagedPdfs() throws {
        let files = try XCTUnwrap(try Fixtures.json("iopdf")["files"]?.objectValue).sorted { $0.key < $1.key }.compactMap { $0.value.stringValue.flatMap { Data(base64Encoded: $0) } }.filter { $0.count < 60_000 }
        let numbers = ["-1", "0", "9223372036854775807", "99999999999999999999", "4294967296", "2 0 R", "3 0 R", "-9223372036854775808"]
        for seed in 1...80 as ClosedRange<UInt64> {
            var r = Rng(seed)
            var bytes = [UInt8](r.pick(files))
            for _ in 0..<(1 + r.int(12)) {
                let at = r.int(bytes.count)
                switch r.int(4) {
                case 0: bytes[at] = UInt8(r.int(256))
                case 1: bytes.removeSubrange(at..<max(at, min(bytes.count - 1, at + 1 + r.int(40))))
                default:
                    // A number somewhere becomes another.
                    let i = bytes[at...].firstIndex { (0x30...0x39).contains($0) } ?? at
                    let j = bytes[i...].firstIndex { !(0x30...0x39).contains($0) } ?? bytes.count
                    bytes.replaceSubrange(i..<j, with: Array(r.pick(numbers).utf8))
                }
            }
            let data = Data(bytes)
            if Watchdog.run(20, { Self.tryAll(data) }) == nil { return XCTFail("stuck: seed \(seed)") }
        }
    }
}
