import Foundation
import XCTest
@testable import QuickWB

@MainActor
final class StoreTests: XCTestCase {
    private func ids(_ els: some Sequence<WBElement>) -> [String] { els.map(\.id) }

    private func board(_ names: String...) -> Store {
        let s = Store()
        s.loadDocument(DocumentData(elements: names.map { Build.rect($0) }))
        return s
    }

    // MARK: Against the web's Store

    private static let toolNames = Dictionary(uniqueKeysWithValues: ToolId.allCases.map { ($0.rawValue, $0) })

    private func run(_ cmd: [JSONValue], _ s: Store, _ objects: ObjectTable) throws {
        func strings(_ v: JSONValue) -> [String] { v.arrayValue?.compactMap(\.stringValue) ?? [] }
        func elements(_ v: JSONValue) throws -> [WBElement] { try XCTUnwrap(v.arrayValue).map(objects.element) }
        func camera(_ v: JSONValue) -> Camera? {
            guard let x = v["x"]?.doubleValue, let y = v["y"]?.doubleValue, let z = v["z"]?.doubleValue else { return nil }
            return Camera(x: x, y: y, z: z)
        }
        switch cmd[0].stringValue {
        case "add": s.addElements(try elements(cmd[1]), select: cmd[2] == true)
        case "update": s.updateElements(try elements(cmd[1]))
        case "remove": s.removeElements(strings(cmd[1]))
        case "set": s.setElements(try elements(cmd[1]))
        case "commit": s.commit()
        case "rollback": s.rollback()
        case "undo": s.undo()
        case "redo": s.redo()
        case "select": s.setSelection(strings(cmd[1]))
        case "edit": s.setEditing(cmd[1].stringValue)
        case "tool": s.setTool(try XCTUnwrap(ToolId(rawValue: cmd[1].stringValue ?? "")))
        case "remote": s.applyRemote(try XCTUnwrap(cmd[1].arrayValue).map(objects.change))
        case "access": s.setAccess(try XCTUnwrap(BoardAccessMode(rawValue: cmd[1].stringValue ?? "")))
        case "live": s.setAccess(.live)
        case "refit":
            let w = try XCTUnwrap(cmd[1].doubleValue)
            s.refit { el in (el.id.utf16.last ?? 0) % 3 == 0 ? el.with { $0.w = w } : el }
        case "overlay":
            s.setOverlay {
                $0.hoverId = cmd[1].stringValue
                $0.erasing = Set(strings(cmd[2]))
            }
        case "mode": s.setMode(cmd[1] == "export" ? .export : .board)
        case "crop":
            let c = cmd[1]
            s.setCrop(c.isNull ? nil : Rect(x: try XCTUnwrap(c["x"]?.doubleValue), y: 0, w: 5, h: 5))
        case "camera": s.setCamera(try XCTUnwrap(camera(cmd[1])))
        case "prefs":
            s.setPrefs(StylePatch(
                stroke: cmd[1]["stroke"]?.stringValue, strokeWidth: cmd[1]["strokeWidth"]?.doubleValue,
                dash: cmd[1]["dash"]?.stringValue.flatMap(Dash.init), cornerRadius: cmd[1]["cornerRadius"]?.doubleValue))
        case "load": s.loadDocument(DocumentData(elements: try elements(cmd[1]), camera: camera(cmd[2])))
        default: XCTFail("unknown command \(cmd[0])")
        }
    }

    func testRandomCommandsMatchTheWeb() throws {
        let fixture = try Fixtures.json("store")
        let objects = try ObjectTable(fixture)
        var steps = 0
        for (n, sequence) in try XCTUnwrap(fixture["sequences"]?.arrayValue).enumerated() {
            let s = Store()
            var lists = ListTable()
            var kinds: [String] = []
            var refused = 0
            s.onRefused = { refused += 1 }
            s.subscribe { changed in kinds.append(changed.map { "\($0)" }.sorted().joined(separator: " ")) }
            for (k, step) in try XCTUnwrap(sequence["steps"]?.arrayValue).enumerated() {
                let cmd = try XCTUnwrap(step["cmd"]?.arrayValue)
                let at = "sequence \(n), step \(k) (\(cmd[0].stringValue ?? ""))"
                kinds = []
                refused = 0
                try run(cmd, s, objects)
                steps += 1
                if cmd[0] == "live" { continue }
                try objects.check(s.elements, step["els"], at)
                try lists.check(s.elements, step["list"], at)
                try lists.check(s.committedElements, step["kept"], at)
                XCTAssertEqual(JSONValue(s.selection.sorted()), step["sel"], at)
                let flags = [s.canUndo, s.canRedo, s.hasUncommitted, s.readOnly].map { $0 ? "1" : "0" }.joined()
                XCTAssertEqual(flags, step["flags"]?.stringValue, at)
                XCTAssertEqual(s.tool.rawValue, step["tool"]?.stringValue, at)
                XCTAssertEqual(s.editingId, step["editing"]?.stringValue, at)
                XCTAssertEqual(s.overlay.hoverId, step["overlay"]?.arrayValue?[0].stringValue, at)
                XCTAssertEqual(JSONValue(s.overlay.erasing.sorted()), step["overlay"]?.arrayValue?[1] ?? [], at)
                XCTAssertEqual(JSONValue([s.camera.x, s.camera.y, s.camera.z]), step["camera"], at)
                XCTAssertEqual(JSONValue(kinds), step["kinds"], at)
                XCTAssertEqual(refused, step["refused"]?.intValue, at)
                XCTAssertEqual(s.elements.byId, ElementList(s.elements.items).byId, at)
                if testRun?.failureCount ?? 0 > 0 { return }
            }
            var walk = try XCTUnwrap(sequence["walk"]?.arrayValue)[...]
            while s.canUndo, !s.readOnly {
                s.undo()
                try objects.check(s.elements, walk.popFirst(), "sequence \(n), walking back")
            }
            while s.canRedo, !s.readOnly {
                s.redo()
                try objects.check(s.elements, walk.popFirst(), "sequence \(n), walking forth")
            }
            XCTAssertTrue(walk.isEmpty)
        }
        XCTAssertGreaterThan(steps, 3000)
    }

    // MARK: What the sequences do not cover

    func testNothingToTellWhenNothingChanged() {
        let s = Store()
        s.addElements([Build.rect("a")], select: true)
        s.commit()
        var calls = 0
        s.subscribe { _ in calls += 1 }
        s.setSelection(["a"])
        s.setCamera(Camera(x: 0, y: 0, z: 1))
        s.setViewport(Viewport(w: 0, h: 0))
        s.setTool(.select)
        s.setToolLocked(false)
        s.setPrefs(StylePatch())
        s.setPrefs(StylePatch(stroke: s.prefs.stroke))
        s.setTheme(.light)
        s.setEditing(nil)
        s.setOverlay { $0.marquee = nil }
        s.setMode(.board)
        s.setCrop(nil)
        s.setSolve(nil)
        s.commit()
        s.rollback()
        s.redo()
        s.removeElements(["zzz"])
        s.removeElements([String]())
        s.updateElements([])
        s.updateElements([Build.rect("unknown")])
        s.addElements([])
        s.setElements(s.elements)
        s.applyRemote([])
        s.refit { $0 }
        XCTAssertEqual(calls, 0)
    }

    func testListenersMayReenterAndLeave() {
        let s = Store()
        var early = 0
        let off = s.subscribe { _ in early += 1 }
        off()
        s.setTheme(.dark)
        XCTAssertEqual(early, 0)

        var seen: [[String]] = []
        var once = true
        s.subscribe { [unowned s] kinds in
            seen.append(self.ids(s.elements))
            if kinds.contains(.elements), once {
                once = false
                s.applyRemote([.put(Build.rect("nested"))])
                s.addElements([Build.rect("local")])
                s.commit()
            }
        }
        s.applyRemote([.put(Build.rect("r"))])
        XCTAssertEqual(ids(s.elements), ["r", "nested", "local"])
        XCTAssertEqual(seen.first, ["r"])
        s.undo()
        XCTAssertEqual(ids(s.elements), ["r", "nested"])
    }

    func testCameraViewportAndSmallState() {
        let s = Store()
        s.setCamera(Camera(x: 1, y: 2, z: 3))
        for bad in [Camera(x: .nan, y: 0, z: 1), Camera(x: 0, y: .infinity, z: 1), Camera(x: 0, y: 0, z: .nan), Camera(x: 0, y: 0, z: -3)] {
            s.setCamera(bad)
            s.loadDocument(DocumentData(elements: [], camera: bad))
        }
        XCTAssertEqual(s.camera, Camera(x: 1, y: 2, z: 3))
        XCTAssertEqual(s.documentEpoch, 4)
        s.setViewport(Viewport(w: 100, h: 50))
        s.setViewport(Viewport(w: .nan, h: 50))
        s.setViewport(Viewport(w: -1, h: 50))
        XCTAssertEqual(s.viewport, Viewport(w: 100, h: 50))
        s.setTheme(.dark)
        s.setToolLocked(true)
        XCTAssertEqual(s.theme, .dark)
        XCTAssertTrue(s.toolLocked)

        var kinds: [Set<ChangeKind>] = []
        s.subscribe { kinds.append($0) }
        let draft = Build.rect("d")
        s.setOverlay { $0.draft = draft; $0.eraserTrail = [Point(1, 1)] }
        s.setOverlay { $0.draft = draft }
        s.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working, message: "Thinking…"))
        s.setSolve(SolveState(rect: Rect(x: 0, y: 0, w: 1, h: 1), phase: .working, message: "Thinking…"))
        s.setMode(.export)
        XCTAssertNil(s.overlay.draft)
        XCTAssertNotNil(s.solve)
        s.assets.put(AssetStore.assetFromBlob(Data([1]), "x"))
        XCTAssertEqual(kinds, [[.overlay], [.solve], [.mode, .overlay], [.assets]])
        XCTAssertEqual(s.toDocument().camera, s.camera)
    }

    func testKeepsAtMost200Steps() {
        let s = Store()
        for i in 0..<250 {
            s.addElements([Build.rect("e\(i)")])
            s.commit()
        }
        var steps = 0
        while s.canUndo {
            s.undo()
            steps += 1
        }
        XCTAssertEqual(steps, 200)
        XCTAssertEqual(s.elements.count, 50)
    }

    func testRepeatedIds() {
        let s = Store()
        let first = Build.rect("d", 1)
        s.setElements([first, Build.rect("d", 2), Build.rect("e")])
        XCTAssertTrue(s.getElement("d") === first)
        let next = Build.rect("d", 3)
        s.updateElements([Build.rect("d", 9), next])
        XCTAssertEqual(s.elements.map(\.x), [3, 3, 0])
        s.applyRemote([.set(id: "d", fields: ["x"], from: Build.rect("d", 5))])
        XCTAssertEqual(s.elements.map(\.x), [5, 3, 0])
    }

    func testAssetStore() {
        let a = AssetStore()
        var seen: [String] = []
        a.onChange = { seen.append($0) }
        let one = AssetStore.assetFromBlob(Data("x".utf8), "x.png", "image/png")
        let two = AssetStore.assetFromBlob(Data("y".utf8), "y")
        XCTAssertNotEqual(one.id, two.id)
        XCTAssertEqual([one.mime, two.mime], ["image/png", "application/octet-stream"])
        a.put(one)
        a.put(two)
        a.put(one)
        XCTAssertEqual(a.all().map(\.id), [one.id, two.id])
        a.delete("nope")
        a.delete(one.id)
        XCTAssertFalse(a.has(one.id))
        XCTAssertNil(a.get(one.id))
        a.clear()
        XCTAssertTrue(a.all().isEmpty)
        XCTAssertEqual(seen, [one.id, two.id, one.id, one.id, two.id])
    }

    /// Remote batches on a large board with a full history: this runs on the main thread while people draw.
    func testLargeBoardWithALongHistory() {
        let n = 20_000
        func names(_ i: Int) -> String { "element-id-\(i)-x" }
        let s = Store()
        s.loadDocument(DocumentData(elements: (0..<n).map { Build.rect(names($0), Double($0)) }))
        for i in 0..<200 {
            if i % 2 == 0 { s.addElements([Build.rect("mine-\(i)-abcdefghij")]) } else { s.updateElements([Build.rect(names(i * 7), -Double(i))]) }
            s.commit()
        }
        for _ in 0..<20 { s.undo() }
        func time(_ what: String, _ body: () -> Void) -> Double {
            let t = ContinuousClock().measure(body)
            let ms = Double(t.components.attoseconds) / 1e15 + Double(t.components.seconds) * 1000
            print("20k elements x 200 steps, \(what): \(String(format: "%.1f", ms)) ms")
            return ms
        }
        let sets = (0..<1000).map { RemoteChange.set(id: names(($0 * 13) % n), fields: ["text"], from: Build.rect("t", 0, 0, 1, 1, "t\($0)")) }
        var total = time("1000 sets") { s.applyRemote(sets) }
        let order = s.elements.map(\.id) + ["r0"]
        total += time("one new element on top") { s.applyRemote([.put(Build.rect("r0"), after: .above(order[order.count - 2]), order: order)]) }
        total += time("one more") { s.applyRemote([.put(Build.rect("r1"), after: .above("r0"))]) }
        total += time("500 new, 500 deleted") {
            s.applyRemote((0..<500).map { .put(Build.rect("n\($0)"), after: .above($0 % 2 == 1 ? names($0) : "n\($0 - 1)")) }
                + (0..<500).map { .del(names(n - 1 - $0)) })
        }
        total += time("a refit") { s.refit { el in el.with { $0.w += 1 } } }
        XCTAssertEqual(s.getElement(names(13))?.text, "t1")
        s.undo()
        XCTAssertNotNil(s.getElement("n499"))
        XCTAssertNil(s.getElement(names(n - 1)))
        XCTAssertLessThan(total, 10_000)
    }
}
