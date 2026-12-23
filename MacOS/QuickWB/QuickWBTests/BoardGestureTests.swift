import AppKit
import Foundation
import XCTest
@testable import QuickWB

/// A board with tools and no window; records what the tools ask for.
@MainActor final class BoardToolBench {
    let window: WindowModel
    let app: BoardApp
    let tools: ToolController
    var calls: [JSONValue] = []
    var clock = 1.0
    private var ticks: [Int: () -> Void] = [:]
    private var nextTick = 0
    let canvas: BoardCanvas?
    let nsWindow: NSWindow?
    var store: Store { app.store }

    /// `canvas`: with one, in a window far off every screen.
    init(_ elements: [WBElement] = [], camera: Camera = Camera(x: 0, y: 0, z: 1), canvas wanted: Bool = false, size: NSSize = NSSize(width: 1000, height: 700)) {
        _ = NSApplication.shared
        window = WindowModel(route: .board(id: nil))
        app = BoardApp(window: window)
        app.store.loadDocument(DocumentData(elements: elements, camera: camera))
        app.store.setViewport(Viewport(w: size.width, h: size.height))
        if wanted {
            let view = BoardCanvas(store: app.store, images: app.images)
            let holder = NSWindow(contentRect: NSRect(origin: NSPoint(x: -20000, y: -20000), size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            holder.isReleasedWhenClosed = false
            holder.colorSpace = .sRGB
            holder.contentView = view
            window.nsWindow = holder
            app.canvasView = view
            canvas = view
            nsWindow = holder
        } else {
            canvas = nil
            nsWindow = nil
        }
        tools = ToolController(canvas: canvas, app: app)
        app.tools = tools
        tools.hooks.now = { [unowned self] in clock }
        if canvas == nil {
            tools.hooks.frames = { [unowned self] call in
                nextTick += 1
                let id = nextTick
                ticks[id] = call
                return { [weak self] in self?.ticks[id] = nil }
            }
        }
        tools.penModel = { PenModel() }
        app.actions.downloadFileElement = { [unowned self] in calls.append(["download", .string($0)]) }
        app.actions.startSolve = { [unowned self] r in calls.append(["solve", ["x": .number(r.x), "y": .number(r.y), "w": .number(r.w), "h": .number(r.h)]]) }
        app.actions.solveSignedIn = { true }
        tools.onGraphInteract = { [unowned self] in calls.append(["graph", .string($0)]) }
    }

    func frame() {
        clock += 0.016
        for t in ticks.values { t() }
    }

    func point(_ x: Double, _ y: Double, _ pen: PenReading? = nil) -> PointerPoint { PointerPoint(screen: Point(x, y), time: clock, pen: pen) }

    func input(_ points: [PointerPoint], mods: Int = 0, _ source: PointerInput.Source = .mouse, _ override: PenOverride? = nil) -> PointerInput {
        PointerInput(source: source, points: points, shift: mods & 1 != 0, alt: mods & 2 != 0, override: override)
    }

    func down(_ x: Double, _ y: Double, mods: Int = 0) { tools.pointerDown(input([point(x, y)], mods: mods)) }
    func move(_ x: Double, _ y: Double, mods: Int = 0, pressed: Bool = true) { tools.pointerMove(input([point(x, y)], mods: mods), pressed: pressed) }
    func up(_ x: Double, _ y: Double, mods: Int = 0) { tools.pointerUp(input([point(x, y)], mods: mods)) }

    /// A stroke with pressure.
    func pen(_ points: [PointerPoint], override: PenOverride? = nil) {
        tools.pointerDown(input([points[0]], .pen, override))
        for p in points.dropFirst() { tools.pointerMove(input([p], .pen, override), pressed: true) }
        tools.pointerUp(input([points[points.count - 1]], .pen, override))
    }

    func destroy() {
        tools.destroy()
        canvas?.dispose()
        nsWindow?.close()
        app.dispose()
    }
}

/// The web app's tools and these, step by step, on the same pointer and key events (Tools/golden/gestures.gen.mjs).
@MainActor final class BoardGestureTests: XCTestCase {
    override func setUp() async throws {
        ShellTestSupport.prepare()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
    }

    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    private func close(_ a: JSONValue?, _ b: JSONValue?) -> Bool {
        switch (a, b) {
        // The fixture keeps five decimals.
        case (.number(let x), .number(let y)): return abs(x - y) <= 1.1e-5 * max(1, abs(x) * 1e-6)
        case (.array(let x), .array(let y)): return x.count == y.count && zip(x, y).allSatisfy { close($0, $1) }
        case (.object(let x), .object(let y)): return x.count == y.count && x.allSatisfy { close($1, y[$0]) }
        default: return (a ?? .null) == (b ?? .null)
        }
    }

    private struct Names {
        var name: [String: String] = [:]
        var id: [String: String] = [:]
        mutating func of(_ id: String) -> String {
            if let known = name[id] { return known }
            let new = "new\(name.count)"
            name[id] = new
            self.id[new] = id
            return new
        }
        mutating func give(_ s: String) {
            name[s] = s
            id[s] = s
        }
    }

    private func json(_ r: Rect?) -> JSONValue { r.map { ["x": .number($0.x), "y": .number($0.y), "w": .number($0.w), "h": .number($0.h)] } ?? .null }
    private func rect(_ v: JSONValue) -> Rect { Rect(x: v["x"]?.doubleValue ?? 0, y: v["y"]?.doubleValue ?? 0, w: v["w"]?.doubleValue ?? 0, h: v["h"]?.doubleValue ?? 0) }
    private func camera(_ v: JSONValue?) -> Camera { Camera(x: v?["x"]?.doubleValue ?? 0, y: v?["y"]?.doubleValue ?? 0, z: v?["z"]?.doubleValue ?? 1) }

    private func state(_ b: BoardToolBench, _ names: inout Names, _ toastsSeen: inout Int) -> [String: JSONValue] {
        let s = b.store, o = s.overlay
        func n(_ id: String?) -> JSONValue { id.map { .string(names.of($0)) } ?? .null }
        var calls: [JSONValue] = b.calls.map { c in
            guard var a = c.arrayValue, a.count > 1, let id = a[1].stringValue else { return c }
            a[1] = n(id)
            return .array(a)
        }
        b.calls = []
        for t in b.window.toasts where t.id > toastsSeen {
            calls.append(["toast", .string(t.message)])
            toastsSeen = t.id
        }
        var out: [String: JSONValue] = [:]
        out["order"] = .array(s.elements.map { n($0.id) })
        out["sel"] = .array(s.elements.filter { s.selection.contains($0.id) }.map { n($0.id) })
        out["tool"] = .string(s.tool.rawValue)
        out["edit"] = n(s.editingId)
        out["camera"] = ["x": .number(s.camera.x), "y": .number(s.camera.y), "z": .number(s.camera.z)]
        out["crop"] = json(s.crop)
        out["solve"] = s.solve.map { v in
            var o: JSONObject = ["rect": json(v.rect), "phase": .string(v.phase.rawValue)]
            if let m = v.message { o["message"] = .string(m) }
            return .object(o)
        } ?? .null
        out["hover"] = n(o.hoverId)
        out["draft"] = o.draft.map { d in
            var j = d.json.objectValue ?? [:]
            j["id"] = "draft"
            return .object(j)
        } ?? .null
        out["marquee"] = json(o.marquee)
        out["erasing"] = .array(o.erasing.map { names.of($0) }.sorted().map { .string($0) })
        out["trail"] = .number(Double(o.eraserTrail?.count ?? 0))
        out["undo"] = .bool(s.canUndo)
        out["redo"] = .bool(s.canRedo)
        out["dirty"] = .bool(s.hasUncommitted)
        out["held"] = json(SolveQuestion.of(b.app).pendingSelection)
        out["cursor"] = .string(b.tools.cursor.kind.rawValue)
        out["busy"] = .bool(b.tools.isBusy())
        out["calls"] = .array(calls)
        return out
    }

    private func run(_ cmd: [JSONValue], _ b: BoardToolBench, _ mods: inout Int, _ names: Names) {
        let s = b.store
        func num(_ i: Int) -> Double { i < cmd.count ? cmd[i].doubleValue ?? 0 : 0 }
        func set(_ i: Int) -> Int { mods = Int(num(i)); return mods }
        switch cmd[0].stringValue {
        case "down":
            b.tools.pointerDown(b.input([b.point(num(1), num(2))], mods: set(3), num(4) == 1 ? .middle : .mouse))
        case "move":
            var points: [PointerPoint] = []
            // The web's eraser jumps from event to event; this one follows the points in between.
            if s.tool != .eraser { for p in cmd.count > 4 ? cmd[4].arrayValue ?? [] : [] { points.append(b.point(p.arrayValue?[0].doubleValue ?? 0, p.arrayValue?[1].doubleValue ?? 0)) } }
            points.append(b.point(num(1), num(2)))
            let m = set(3)
            for source in [PointerInput.Source.mouse, .middle] {
                // One of them runs the gesture; hovering is the mouse's.
                if source == .middle, !b.tools.isBusy() { continue }
                b.tools.pointerMove(b.input(points, mods: m, source), pressed: cmd.count > 5 && cmd[5] == true)
            }
        case "up":
            let p = [b.point(num(1), num(2))]
            let m = set(3)
            for source in [PointerInput.Source.mouse, .middle] { b.tools.pointerUp(b.input(p, mods: m, source)) }
        case "lost": b.tools.pointerLost()
        case "leave": b.tools.pointerLeft()
        case "mods":
            let m = set(1)
            b.tools.modifiersChanged(shift: m & 1 != 0, alt: m & 2 != 0)
        case "space": b.tools.space(cmd[1] == true)
        case "cancel": b.tools.cancelGesture()
        case "wait": b.clock += num(1) / 1000
        case "frame": b.frame()
        case "tool": s.setTool(ToolId(rawValue: cmd[1].stringValue ?? "")!)
        case "lock": s.setToolLocked(cmd[1] == true)
        case "select": s.setSelection((cmd[1].arrayValue ?? []).compactMap { $0.stringValue.map { names.id[$0] ?? $0 } })
        case "camera": s.setCamera(camera(cmd[1]))
        case "export":
            s.setMode(.export)
            s.setCrop(rect(cmd[1]))
        case "board": s.setMode(.board)
        case "question": SolveQuestion.of(b.app).setQuestionDraft(cmd[1].stringValue ?? "")
        case "solve": s.setSolve(SolveState(rect: rect(cmd[1]["rect"] ?? .null), phase: SolveState.Phase(rawValue: cmd[1]["phase"]?.stringValue ?? "")!))
        case "undo": s.undo()
        case "redo": s.redo()
        case "done":
            if s.editingId != nil { s.setEditing(nil) }
            s.commit()
        default: XCTFail("unknown step \(cmd[0])")
        }
    }

    private func play(_ keep: (Int) -> Bool) throws {
        PenGesture.smoothsMouse = false
        defer { PenGesture.smoothsMouse = true }
        let fixture = try Fixtures.json("gestures")
        let styles = try XCTUnwrap(fixture["styles"]?.arrayValue)
        func unpack(_ v: JSONValue) -> JSONValue {
            guard var o = v.objectValue else { return v }
            if let i = o["style"]?.intValue { o["style"] = styles[i] }
            return .object(o)
        }
        var steps = 0
        for (n, q) in try XCTUnwrap(fixture["sequences"]?.arrayValue).enumerated() where keep(n) {
            let start = try XCTUnwrap(q["start"]?.arrayValue).map(unpack)
            var names = Names()
            for el in start { for key in ["id", "group"] { if let s = el[key]?.stringValue { names.give(s) } } }
            let b = BoardToolBench(try start.map { try Build.element($0) }, camera: camera(q["camera"]))
            defer { b.destroy() }
            // The note that a board is view only is BoardApp's (src/main.ts), not the tools'.
            b.store.onRefused = nil
            let s = b.store, setup = q["setup"]
            if let text = setup?["question"]?.stringValue { SolveQuestion.of(b.app).setQuestionDraft(text) }
            if setup?["locked"] == true { s.setToolLocked(true) }
            if let t = setup?["tool"]?.stringValue { s.setTool(try XCTUnwrap(ToolId(rawValue: t))) }
            if let ids = setup?["select"]?.arrayValue { s.setSelection(ids.compactMap(\.stringValue)) }
            if setup?["view"] == true { s.setAccess(.view) }
            if let crop = setup?["crop"] {
                s.setMode(.export)
                s.setCrop(rect(crop))
            }
            var toasts = 0
            var expected = state(b, &names, &toasts)
            var elements: [String: JSONValue] = [:]
            for el in start { elements[el["id"]?.stringValue ?? ""] = el }
            var mods = 0
            for (k, step) in try XCTUnwrap(q["steps"]?.arrayValue).enumerated() {
                let cmd = try XCTUnwrap(step["do"]?.arrayValue)
                run(cmd, b, &mods, names)
                steps += 1
                var d = step["d"]?.objectValue ?? [:]
                for el in d["els"]?.arrayValue ?? [] {
                    var o = unpack(el).objectValue ?? [:]
                    let id = o["id"]?.stringValue ?? ""
                    if o["whole"] == true { o["whole"] = nil } else if let was = elements[id]?.objectValue { o = was.merging(o) { _, new in new } }
                    elements[id] = .object(o)
                }
                d["els"] = nil
                if let draft = d["draft"] { d["draft"] = unpack(draft) }
                expected["calls"] = []
                expected.merge(d) { _, new in new }
                let now = state(b, &names, &toasts)
                let at = "\(n) \(q["name"]?.stringValue ?? ""), step \(k): \(JSONValue.array(cmd).jsonString().prefix(200))"
                var ok = true
                for (key, want) in expected.sorted(by: { $0.key < $1.key }) where !close(now[key], want) {
                    XCTFail("\(at)\n  \(key): \(now[key]?.jsonString().prefix(400) ?? "nothing")\n  web: \(want.jsonString().prefix(400))")
                    ok = false
                }
                for el in s.elements {
                    var o = el.json.objectValue ?? [:]
                    let name = names.of(el.id)
                    o["id"] = .string(name)
                    if let g = el.group { o["group"] = .string(names.of(g)) }
                    if !close(.object(o), elements[name]) {
                        XCTFail("\(at)\n  element: \(JSONValue.object(o).jsonString().prefix(500))\n  web: \(elements[name]?.jsonString().prefix(500) ?? "nothing")")
                        ok = false
                    }
                }
                if !ok { break }
            }
        }
        print("GESTURES \(steps) steps")
    }

    func testRulesMatchTheWeb() throws { try play { $0 < 20 } }
    func testRandomHandsMatchTheWeb() throws { try play { $0 >= 20 } }
}
