import Foundation
import XCTest
@testable import QuickWB

@MainActor
final class BoardActionsTests: XCTestCase {
    override func setUp() async throws { TextMetrics.setMeasurer(TestSupport.fixedMeasurer) }
    override func tearDown() async throws { TextMetrics.setMeasurer(nil) }

    /// Ids of this run <-> the fixture's names, given out in the order they are met.
    private struct Names {
        var name: [String: String] = [:]
        var id: [String: String] = [:]

        mutating func of(_ id: String, given: Bool = false) -> String {
            if let known = name[id] { return known }
            let new = given ? id : "new\(name.count)"
            name[id] = new
            self.id[new] = id
            return new
        }

        mutating func renamed(_ el: WBElement) -> JSONValue {
            var o = el.json.objectValue ?? [:]
            o["id"] = .string(of(el.id))
            if let group = el.group { o["group"] = .string(of(group)) }
            return .object(o)
        }
    }

    private func close(_ a: JSONValue?, _ b: JSONValue?) -> Bool {
        switch (a, b) {
        case (.number(let x), .number(let y)): return TestSupport.close(x, y)
        case (.array(let x), .array(let y)): return x.count == y.count && zip(x, y).allSatisfy { close($0, $1) }
        case (.object(let x), .object(let y)): return x.count == y.count && x.allSatisfy { close($1, y[$0]) }
        default: return a == b
        }
    }

    private func rect(_ v: JSONValue?) -> Rect? {
        guard let x = v?["x"]?.doubleValue, let y = v?["y"]?.doubleValue, let w = v?["w"]?.doubleValue, let h = v?["h"]?.doubleValue else { return nil }
        return Rect(x: x, y: y, w: w, h: h)
    }

    private func point(_ v: JSONValue?) -> Point? {
        guard let x = v?["x"]?.doubleValue, let y = v?["y"]?.doubleValue else { return nil }
        return Point(x, y)
    }

    private func patch(_ v: JSONValue) -> StylePatch {
        func raw<T: RawRepresentable>(_ key: String) -> T? where T.RawValue == String { v[key]?.stringValue.flatMap(T.init) }
        return StylePatch(
            stroke: v["stroke"]?.stringValue, fill: v["fill"]?.stringValue, strokeWidth: v["strokeWidth"]?.doubleValue,
            dash: raw("dash"), opacity: v["opacity"]?.doubleValue, fontSize: v["fontSize"]?.doubleValue, fontFamily: raw("fontFamily"),
            textAlign: raw("textAlign"), arrowStart: raw("arrowStart"), arrowEnd: raw("arrowEnd"), cornerRadius: v["cornerRadius"]?.doubleValue)
    }

    func testRandomCommandsMatchTheWeb() throws {
        let fixture = try Fixtures.json("actions")
        let styles = try XCTUnwrap(fixture["styles"]?.arrayValue)
        func unpack(_ v: JSONValue) throws -> JSONValue {
            var o = try XCTUnwrap(v.objectValue)
            o["style"] = styles[try XCTUnwrap(o["style"]?.intValue)]
            return .object(o)
        }
        func elements(_ v: JSONValue?, _ names: inout Names) throws -> [WBElement] {
            let els = try XCTUnwrap(v?.arrayValue).map { try Build.element(unpack($0)) }
            for el in els {
                _ = names.of(el.id, given: true)
                if let group = el.group { _ = names.of(group, given: true) }
            }
            return els
        }
        var steps = 0
        for (n, sequence) in try XCTUnwrap(fixture["sequences"]?.arrayValue).enumerated() {
            var names = Names()
            let s = Store()
            let c = sequence["camera"]
            let start = try elements(sequence["start"], &names)
            s.loadDocument(DocumentData(elements: start, camera: Camera(x: c?["x"]?.doubleValue ?? 0, y: c?["y"]?.doubleValue ?? 0, z: c?["z"]?.doubleValue ?? 0)))
            s.setViewport(Viewport(w: sequence["viewport"]?["w"]?.doubleValue ?? 0, h: sequence["viewport"]?["h"]?.doubleValue ?? 0))
            var seen: [WBElement] = []
            for (k, step) in try XCTUnwrap(sequence["steps"]?.arrayValue).enumerated() {
                let cmd = try XCTUnwrap(step["cmd"]?.arrayValue)
                let arg = cmd.count > 1 ? cmd[1] : .null
                let at = "sequence \(n), step \(k): \(JSONValue.array(cmd).jsonString().prefix(300))"
                let before = s.elements
                func id(_ v: JSONValue) -> String? { v.stringValue.map { names.id[$0] ?? $0 } }
                switch cmd[0].stringValue {
                case "select": s.setSelection((arg.arrayValue ?? []).compactMap(id))
                case "deleteSelection": BoardActions.deleteSelection(s)
                case "duplicateSelection": BoardActions.duplicateSelection(s)
                case "groupSelection": BoardActions.groupSelection(s)
                case "ungroupSelection": BoardActions.ungroupSelection(s)
                case "selectAll": BoardActions.selectAll(s)
                case "reorderSelection":
                    let all: [String: BoardActions.ReorderDirection] = ["front": .front, "back": .back, "forward": .forward, "backward": .backward]
                    BoardActions.reorderSelection(s, try XCTUnwrap(all[arg.stringValue ?? ""]))
                case "nudgeSelection": BoardActions.nudgeSelection(s, try XCTUnwrap(arg.doubleValue), try XCTUnwrap(cmd[2].doubleValue))
                case "applyStyle": BoardActions.applyStyle(s, patch(arg), preview: cmd[2] == true)
                case "insertElements": BoardActions.insertElements(s, try elements(arg, &names), point(cmd[2]))
                case "insertGraph":
                    let free = try XCTUnwrap(rect(arg))
                    if cmd[2].isNull {
                        BoardActions.insertGraph(s, free)
                    } else {
                        let base: JSONObject = ["type": "graph", "x": 0, "y": 0, "w": 1, "h": 1]
                        let content = try Build.element(.object(base.merging(cmd[2].objectValue ?? [:]) { a, _ in a }))
                        BoardActions.insertGraph(s, free, try XCTUnwrap(content.graph))
                    }
                case "lockSelection": BoardActions.lockSelection(s)
                case "unlockElement": BoardActions.unlockElement(s, id(arg) ?? "")
                case "unlockAll": BoardActions.unlockAll(s)
                case "clearBoard": BoardActions.clearBoard(s)
                case "zoomStep": BoardActions.zoomStep(s, arg == 1 ? 1 : -1)
                case "zoomReset": BoardActions.zoomReset(s)
                case "zoomToFit": BoardActions.zoomToFit(s, rect(arg))
                case "zoomToRect": BoardActions.zoomToRect(s, try XCTUnwrap(rect(arg)), 40)
                case "setCamera": s.setCamera(Camera(x: arg["x"]?.doubleValue ?? 0, y: arg["y"]?.doubleValue ?? 0, z: arg["z"]?.doubleValue ?? 0))
                case "setEditing": s.setEditing(id(arg))
                case "setTool": s.setTool(try XCTUnwrap(ToolId(rawValue: arg.stringValue ?? "")))
                case "undo": s.undo()
                case "redo": s.redo()
                case "commit": s.commit()
                case "rollback": s.rollback()
                default: XCTFail("unknown command \(at)")
                }
                steps += 1
                var els: [JSONValue] = []
                for el in s.elements { els.append(names.renamed(el)) }
                XCTAssertEqual(.array(els.map { $0["id"] ?? .null }), step["order"], at)
                let changed = zip(els, s.elements).filter { pair in !seen.contains { $0 === pair.1 } }.map(\.0)
                let want = try XCTUnwrap(step["changed"]?.arrayValue).map(unpack)
                XCTAssertTrue(close(.array(changed), .array(want)), "\(at)\n\(JSONValue.array(changed).jsonString())\n\(JSONValue.array(want).jsonString())")
                seen = s.elements.items
                XCTAssertEqual(before === s.elements, step["same"] != nil, at)
                XCTAssertEqual(JSONValue(s.selection.map { names.of($0) }.sorted()), step["sel"], at)
                XCTAssertEqual([s.canUndo, s.canRedo, s.hasUncommitted].map { $0 ? "1" : "0" }.joined(), step["flags"]?.stringValue, at)
                XCTAssertEqual(s.tool.rawValue, step["tool"]?.stringValue, at)
                XCTAssertTrue(close(JSONValue([s.camera.x, s.camera.y, s.camera.z]), step["camera"]), "\(at) \(s.camera) \(step["camera"] ?? .null)")
                let center = BoardActions.viewportCenter(s)
                XCTAssertTrue(close(JSONValue([center.x, center.y]), step["center"]), at)
                if let style = step["style"], !style.isNull { XCTAssertTrue(close(BoardActions.currentStyle(s).json, style), at) }
                if let prefs = step["prefs"], !prefs.isNull { XCTAssertTrue(close(s.prefs.json, prefs), at) }
                if testRun?.failureCount ?? 0 > 0 { return }
            }
        }
        XCTAssertGreaterThan(steps, 1300)
    }

    // MARK: tests/actions.test.ts, groups.test.ts: what the sequences do not cover

    private func store(_ els: WBElement...) -> Store {
        let s = Store()
        s.setViewport(Viewport(w: 1000, h: 800))
        s.addElements(els)
        s.commit()
        return s
    }

    func testEditingSessionStaysOneStep() {
        let s = store(Build.rect("a"), Build.rect("b"))
        s.setEditing("a")
        BoardActions.applyStyle(s, StylePatch(fill: "#ffc9c9"))
        BoardActions.applyStyle(s, StylePatch(opacity: 0.5))
        XCTAssertEqual(s.getElement("a")?.style.fill, "#ffc9c9")
        XCTAssertEqual(s.getElement("b")?.style.fill, "transparent")
        XCTAssertTrue(s.hasUncommitted)
        s.commit()
        s.undo()
        XCTAssertEqual(s.getElement("a")?.style, Build.style)
        s.undo()
        XCTAssertTrue(s.elements.isEmpty)
    }

    func testDeepZoomAndGarbage() {
        let tiny = Build.rect("a", 0, 0, 1e-6, 1e-6).with { $0.style.strokeWidth = 1e-8 }
        let s = store(tiny)
        BoardActions.zoomToFit(s)
        XCTAssertGreaterThan(s.camera.z, 1e6)
        XCTAssertTrue(s.camera.x.isFinite)
        let before = s.camera
        BoardActions.zoomToRect(s, Rect(x: .nan, y: 0, w: 1, h: 1), 10)
        XCTAssertEqual(s.camera, before)
        let list = s.elements
        s.setSelection(["a"])
        BoardActions.nudgeSelection(s, .nan, 1)
        BoardActions.insertElements(s, [])
        BoardActions.insertElements(s, [Build.rect("n")], Point(.nan, 0))
        XCTAssertTrue(s.elements === list)
        let blank = Store()
        blank.addElements([Build.rect("a")])
        BoardActions.zoomToFit(blank)
        XCTAssertEqual(blank.camera, Camera(x: 0, y: 0, z: 1))
    }

    func testACopyIsANewGroup() {
        let s = store(Build.rect("a"), Build.rect("b"), Build.rect("c"))
        s.setSelection(["a", "b"])
        BoardActions.groupSelection(s)
        BoardActions.duplicateSelection(s)
        XCTAssertEqual(Set(s.elements.compactMap(\.group)).count, 2)
        XCTAssertEqual(s.selection.count, 2)
        s.setSelection(["b"])
        XCTAssertEqual(s.selection, ["a", "b"])
    }
}
