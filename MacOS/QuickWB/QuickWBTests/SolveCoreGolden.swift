import Foundation
import XCTest
@testable import QuickWB

/// Reads and compares what Tools/golden/solve.gen.mjs writes.
struct SolveCoreGolden {
    let name: String
    let table: [JSONValue]
    let records: [JSONValue]

    init(_ name: String) throws {
        self.name = name
        let parts = try XCTUnwrap(Fixtures.json(name).arrayValue)
        table = try XCTUnwrap(parts[0].arrayValue)
        records = try XCTUnwrap(parts[1].arrayValue)
    }

    // MARK: Reading

    /// The value with the table's strings and styles put back.
    func plain(_ v: JSONValue) -> JSONValue {
        switch v {
        case .array(let items): return .array(items.map(plain))
        case .object(let o):
            if o.count == 1, let (key, body) = o.first, key.first == "$" {
                switch key {
                case "$s": return .string(body.arrayValue!.map { table[$0.intValue!].stringValue! }.joined(separator: "\n"))
                case "$o": return table[body.intValue!]
                case "$r":
                    let unit = body.arrayValue![0].stringValue!.utf16, length = body.arrayValue![1].intValue!
                    let run = Array(repeating: Array(unit), count: length / unit.count + 1).joined().prefix(length)
                    return .string(String(decoding: Array(run), as: UTF16.self))
                case "$l": return .array(Array(repeating: plain(body.arrayValue![0]), count: body.arrayValue![1].intValue!))
                case "$n": return .number(body == "NaN" ? .nan : body == "Infinity" ? .infinity : -.infinity)
                default: break
                }
            }
            return .object(o.mapValues(plain))
        default: return v
        }
    }

    static func num(_ v: JSONValue?) -> Double { v?.doubleValue ?? .nan }
    static func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    static func bool(_ v: JSONValue?) -> Bool { v?.boolValue ?? false }
    static func list(_ v: JSONValue?) -> [JSONValue] { v?.arrayValue ?? [] }
    static func nums(_ v: JSONValue?) -> [Double] { list(v).map(num) }
    static func raw<T: RawRepresentable>(_ v: JSONValue?, _ other: T) -> T where T.RawValue == String { v?.stringValue.flatMap(T.init) ?? other }
    static func point(_ v: JSONValue?) -> Point { Point(num(v?["x"]), num(v?["y"])) }
    static func size(_ v: JSONValue?) -> SolveVision.Size { SolveVision.Size(width: num(v?["width"]), height: num(v?["height"])) }
    static func rect(_ v: JSONValue?) -> Rect { Rect(x: num(v?["x"]), y: num(v?["y"]), w: num(v?["w"]), h: num(v?["h"])) }
    static func picture(_ v: JSONValue?) -> SolvePicture? {
        v?.objectValue == nil ? nil : SolvePicture(width: num(v?["width"]), height: num(v?["height"]), rect: rect(v?["rect"]))
    }

    static func offer(_ v: JSONValue?) -> SolveOffer { SolveOffer(annotate: bool(v?["annotate"]), figures: bool(v?["figures"])) }

    static func options(_ v: JSONValue?) -> SolveOptions {
        SolveOptions(
            effort: raw(v?["effort"], .high), showWork: bool(v?["showWork"]), visuals: bool(v?["visuals"]), instructions: text(v?["instructions"]),
            showThinking: bool(v?["showThinking"]), annotate: bool(v?["annotate"]))
    }

    static func capture(_ v: JSONValue?) -> SolveCapture {
        SolveCapture(
            imageBase64: text(v?["imageBase64"]), width: num(v?["width"]), height: num(v?["height"]), typedText: list(v?["typedText"]).map { text($0) },
            question: v?["question"]?.stringValue, worldRect: v?["worldRect"]?.objectValue == nil ? nil : rect(v?["worldRect"]),
            editable: v?["editable"]?.arrayValue?.map(editable))
    }

    static func editable(_ v: JSONValue) -> SolveEditable {
        SolveEditable(
            ref: text(v["ref"]), kind: text(v["kind"]), left: num(v["left"]), top: num(v["top"]), right: num(v["right"]), bottom: num(v["bottom"]),
            text: text(v["text"]))
    }

    static func edit(_ v: JSONValue) -> SolveEdit {
        SolveEdit(
            action: raw(v["action"], .update), element: text(v["element"]), left: num(v["left"]), top: num(v["top"]), right: num(v["right"]),
            bottom: num(v["bottom"]), text: text(v["text"]), color: v["color"]?.stringValue.flatMap(SolveColor.init), dx: num(v["dx"]), dy: num(v["dy"]))
    }

    static func annotation(_ v: JSONValue) -> SolveAnnotation {
        SolveAnnotation(
            kind: raw(v["kind"], .note), text: text(v["text"]), color: raw(v["color"], .ink), left: num(v["left"]), top: num(v["top"]),
            right: num(v["right"]), bottom: num(v["bottom"]), side: raw(v["side"], .right))
    }

    static func graph(_ v: JSONValue?) -> SolveGraph {
        SolveGraph(
            title: text(v?["title"]), xMin: num(v?["xMin"]), xMax: num(v?["xMax"]), yMin: num(v?["yMin"]), yMax: num(v?["yMax"]),
            xLabel: text(v?["xLabel"]), yLabel: text(v?["yLabel"]), curves: list(v?["curves"]).map(curve),
            points: list(v?["points"]).map { SolvePoint(x: num($0["x"]), y: num($0["y"]), label: text($0["label"]), color: raw($0["color"], .ink)) },
            zMin: v?["zMin"]?.doubleValue, zMax: v?["zMax"]?.doubleValue,
            params: v?["params"]?.arrayValue?.map {
                SolveParam(name: text($0["name"]), value: num($0["value"]), min: num($0["min"]), max: num($0["max"]), step: num($0["step"]))
            })
    }

    static func curve(_ v: JSONValue) -> SolveCurve {
        SolveCurve(
            kind: raw(v["kind"], .function), expr: text(v["expr"]), expr2: text(v["expr2"]), tMin: num(v["tMin"]), tMax: num(v["tMax"]),
            label: text(v["label"]), color: raw(v["color"], .ink), dashed: bool(v["dashed"]))
    }

    static func result(_ v: JSONValue?) -> SolveResult {
        SolveResult(
            problem: text(v?["problem"]),
            steps: list(v?["steps"]).map { SolveStep(title: text($0["title"]), text: text($0["text"]), math: text($0["math"])) },
            answer: text(v?["answer"]), annotations: list(v?["annotations"]).map(annotation),
            drawings: list(v?["drawings"]).map {
                SolveDrawing(
                    kind: raw($0["kind"], .pen), frame: raw($0["frame"], .picture), points: nums($0["points"]), text: text($0["text"]),
                    color: raw($0["color"], .ink), size: raw($0["size"], .medium))
            },
            graphs: list(v?["graphs"]).map { graph($0) },
            diagrams: list(v?["diagrams"]).map {
                SolveDiagram(title: text($0["title"]), width: num($0["width"]), height: num($0["height"]), items: list($0["items"]).map(item))
            },
            figures: list(v?["figures"]).map { SolveFigure(title: text($0["title"]), tikz: text($0["tikz"])) }, edits: list(v?["edits"]).map(edit))
    }

    static func item(_ v: JSONValue) -> DiagramItem {
        DiagramItem(
            kind: raw(v["kind"], .rect), x1: num(v["x1"]), y1: num(v["y1"]), x2: num(v["x2"]), y2: num(v["y2"]), text: text(v["text"]),
            color: raw(v["color"], .ink), dashed: bool(v["dashed"]), filled: bool(v["filled"]))
    }

    static func figures(_ v: JSONValue?) -> [SolveFigureImage] {
        list(v).map { SolveFigureImage(assetId: text($0["assetId"]), title: text($0["title"]), width: num($0["width"]), height: num($0["height"])) }
    }

    static func context(_ v: JSONValue?) -> SolveLayoutContext { SolveLayoutContext(picture: picture(v?["picture"]), figures: figures(v?["figures"])) }

    static func targets(_ v: JSONValue?) -> EditTargets {
        EditTargets(listed: list(v?["listed"]).map(editable), ids: (v?["ids"]?.objectValue ?? [:]).mapValues { text($0) })
    }

    static func style(_ v: JSONValue?) -> Style {
        var s = Elements.defaultPrefs()
        s.stroke = text(v?["stroke"])
        s.fill = text(v?["fill"])
        s.strokeWidth = num(v?["strokeWidth"])
        s.dash = raw(v?["dash"], .solid)
        s.opacity = num(v?["opacity"])
        s.fontSize = num(v?["fontSize"])
        s.fontFamily = raw(v?["fontFamily"], .sans)
        s.textAlign = raw(v?["textAlign"], .left)
        s.arrowStart = raw(v?["arrowStart"], .none)
        s.arrowEnd = raw(v?["arrowEnd"], .none)
        s.cornerRadius = v?["cornerRadius"]?.doubleValue
        return s
    }

    static func element(_ v: JSONValue) -> WBElement {
        let content: ElementContent
        switch text(v["type"]) {
        case "text": content = .text(text(v["text"]))
        case "path": content = .path(points: nums(v["points"]), highlighter: bool(v["highlighter"]), widths: v["widths"].map { nums($0) })
        case "line": content = .line(points: nums(v["points"]))
        case "image": content = .image(assetId: text(v["assetId"]), page: v["page"]?.intValue)
        case "file": content = .file(assetId: text(v["assetId"]), name: text(v["name"]), mime: text(v["mime"]), size: num(v["size"]))
        case "graph":
            content = .graph(GraphContent(
                title: text(v["title"]), xLabel: text(v["xLabel"]), yLabel: text(v["yLabel"]),
                curves: list(v["curves"]).map {
                    GraphCurve(
                        kind: raw($0["kind"], .function), expr: text($0["expr"]), expr2: text($0["expr2"]), tMin: num($0["tMin"]), tMax: num($0["tMax"]),
                        color: text($0["color"]), dashed: bool($0["dashed"]), label: text($0["label"]))
                },
                points: list(v["points"]).map { GraphPoint(x: num($0["x"]), y: num($0["y"]), label: text($0["label"]), color: text($0["color"])) },
                params: list(v["params"]).map {
                    GraphParam(name: text($0["name"]), value: num($0["value"]), min: num($0["min"]), max: num($0["max"]), step: num($0["step"]))
                },
                window: GraphWindow(
                    xMin: num(v["window"]?["xMin"]), xMax: num(v["window"]?["xMax"]), yMin: num(v["window"]?["yMin"]), yMax: num(v["window"]?["yMax"]),
                    zMin: num(v["window"]?["zMin"]), zMax: num(v["window"]?["zMax"])),
                yaw: num(v["yaw"]), pitch: num(v["pitch"])))
        default: content = .shape(raw(v["type"], .rect), text: text(v["text"]))
        }
        return WBElement(ElementData(
            id: text(v["id"]), group: v["group"]?.stringValue, x: num(v["x"]), y: num(v["y"]), w: num(v["w"]), h: num(v["h"]),
            rotation: num(v["rotation"]), style: style(v["style"]), locked: bool(v["locked"]), content: content))
    }

    static func elements(_ v: JSONValue?) -> [WBElement] { list(v).map(element) }

    // MARK: Results as the web app has them

    static func json(_ p: Point) -> JSONValue { ["x": .number(p.x), "y": .number(p.y)] }
    static func json(_ r: Rect) -> JSONValue { ["x": .number(r.x), "y": .number(r.y), "w": .number(r.w), "h": .number(r.h)] }
    static func json(_ s: SolveVision.Size) -> JSONValue { ["width": .number(s.width), "height": .number(s.height)] }
    static func json(_ p: SolvePicture?) -> JSONValue {
        p.map { ["width": .number($0.width), "height": .number($0.height), "rect": json($0.rect)] } ?? .null
    }

    static func json(_ a: SolveAnnotation) -> JSONValue {
        [
            "kind": .string(a.kind.rawValue), "text": .string(a.text), "color": .string(a.color.rawValue), "left": .number(a.left), "top": .number(a.top),
            "right": .number(a.right), "bottom": .number(a.bottom), "side": .string(a.side.rawValue),
        ]
    }

    static func json(_ c: SolveCurve) -> JSONValue {
        [
            "kind": .string(c.kind.rawValue), "expr": .string(c.expr), "expr2": .string(c.expr2), "tMin": .number(c.tMin), "tMax": .number(c.tMax),
            "label": .string(c.label), "color": .string(c.color.rawValue), "dashed": .bool(c.dashed),
        ]
    }

    static func json(_ g: SolveGraph) -> JSONValue {
        var o: JSONObject = [
            "title": .string(g.title), "xMin": .number(g.xMin), "xMax": .number(g.xMax), "yMin": .number(g.yMin), "yMax": .number(g.yMax),
            "xLabel": .string(g.xLabel), "yLabel": .string(g.yLabel), "curves": .array(g.curves.map(json)),
            "points": .array(g.points.map { ["x": .number($0.x), "y": .number($0.y), "label": .string($0.label), "color": .string($0.color.rawValue)] }),
        ]
        o["zMin"] = g.zMin.map(JSONValue.number)
        o["zMax"] = g.zMax.map(JSONValue.number)
        o["params"] = g.params.map { params in
            .array(params.map { ["name": .string($0.name), "value": .number($0.value), "min": .number($0.min), "max": .number($0.max), "step": .number($0.step)] })
        }
        return .object(o)
    }

    static func json(_ d: SolveDiagram) -> JSONValue {
        [
            "title": .string(d.title), "width": .number(d.width), "height": .number(d.height),
            "items": .array(d.items.map {
                [
                    "kind": .string($0.kind.rawValue), "x1": .number($0.x1), "y1": .number($0.y1), "x2": .number($0.x2), "y2": .number($0.y2),
                    "text": .string($0.text), "color": .string($0.color.rawValue), "dashed": .bool($0.dashed), "filled": .bool($0.filled),
                ]
            }),
        ]
    }

    static func json(_ e: SolveEdit) -> JSONValue {
        [
            "action": .string(e.action.rawValue), "element": .string(e.element), "left": .number(e.left), "top": .number(e.top), "right": .number(e.right),
            "bottom": .number(e.bottom), "text": .string(e.text), "color": .string(e.color?.rawValue ?? "keep"), "dx": .number(e.dx), "dy": .number(e.dy),
        ]
    }

    static func json(_ r: SolveResult) -> JSONValue {
        [
            "problem": .string(r.problem), "answer": .string(r.answer),
            "steps": .array(r.steps.map { ["title": .string($0.title), "text": .string($0.text), "math": .string($0.math)] }),
            "annotations": .array(r.annotations.map(json)),
            "drawings": .array(r.drawings.map {
                [
                    "kind": .string($0.kind.rawValue), "frame": .string($0.frame.rawValue), "points": JSONValue($0.points), "text": .string($0.text),
                    "color": .string($0.color.rawValue), "size": .string($0.size.rawValue),
                ]
            }),
            "graphs": .array(r.graphs.map(json)), "diagrams": .array(r.diagrams.map(json)),
            "figures": .array(r.figures.map { ["title": .string($0.title), "tikz": .string($0.tikz)] }), "edits": .array(r.edits.map(json)),
        ]
    }

    static func json(_ t: EditTargets) -> JSONValue {
        [
            "listed": .array(t.listed.map {
                [
                    "ref": .string($0.ref), "kind": .string($0.kind), "left": .number($0.left), "top": .number($0.top), "right": .number($0.right),
                    "bottom": .number($0.bottom), "text": .string($0.text),
                ]
            }),
            "ids": .object(t.ids.mapValues(JSONValue.string)),
        ]
    }

    /// New elements without their ids, group ids numbered in order.
    static func made(_ els: [WBElement]) -> JSONValue {
        var groups: [String: String] = [:]
        return .array(els.map { el in
            var o = el.json.objectValue!
            o["id"] = nil
            if let group = el.group {
                groups[group] = groups[group] ?? "g\(groups.count)"
                o["group"] = .string(groups[group]!)
            }
            return .object(o)
        })
    }

    static func json(_ b: SolveBlock) -> JSONValue {
        ["elements": made(b.elements), "bounds": json(b.bounds), "skipped": JSONValue(b.skipped)]
    }

    static func json(_ content: GraphContent) -> JSONValue {
        [
            "title": .string(content.title), "xLabel": .string(content.xLabel), "yLabel": .string(content.yLabel),
            "curves": .array(content.curves.map(\.json)), "points": .array(content.points.map(\.json)), "params": .array(content.params.map(\.json)),
            "window": content.window.json, "yaw": .number(content.yaw), "pitch": .number(content.pitch),
        ]
    }

    // MARK: Comparing

    /// nil when `got` is what the web app gave, else where they differ. `scale`: world units per screen point.
    static func difference(_ got: JSONValue, _ want: JSONValue, _ scale: Double, _ path: String = "") -> String? {
        switch (got, want) {
        case (.number(let a), .number(let b)):
            if a == b || (a.isNaN && b.isNaN) || abs(a - b) <= 1e-9 * Swift.max(abs(a), abs(b)) || abs(a - b) <= 1e-9 * scale { return nil }
            return "\(path): got \(a), want \(b)"
        case (.string(let a), .string(let b)):
            if a.utf8.elementsEqual(b.utf8) { return nil }
            let same = zip(a.unicodeScalars, b.unicodeScalars).prefix { $0 == $1 }.count
            func from(_ s: String) -> String { String(String.UnicodeScalarView(s.unicodeScalars.dropFirst(Swift.max(0, same - 20)).prefix(80))).debugDescription }
            return "\(path): from \(same) got \(from(a)), want \(from(b))"
        case (.array(let a), .array(let b)):
            for i in 0..<Swift.min(a.count, b.count) { if let d = difference(a[i], b[i], scale, "\(path)[\(i)]") { return d } }
            return a.count == b.count ? nil : "\(path): got \(a.count) items, want \(b.count)"
        case (.object(let a), .object(let b)):
            for key in Set(a.keys).union(b.keys).sorted() {
                guard let x = a[key], let y = b[key] else {
                    return "\(path).\(key): got \(a[key].map { $0.jsonString() } ?? "nothing"), want \(b[key].map { $0.jsonString() } ?? "nothing")"
                }
                if let d = difference(x, y, key == "rotation" ? 0 : scale, "\(path).\(key)") { return d }
            }
            return nil
        default:
            return got == want ? nil : "\(path): got \(got.jsonString().prefix(200)), want \(want.jsonString().prefix(200))"
        }
    }

    /// Replays every record; `call` gives the result and the scale to judge it by.
    func replay(atLeast: Int, _ call: (String, [JSONValue]) -> (JSONValue, Double)?, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertGreaterThanOrEqual(records.count, atLeast, file: file, line: line)
        var failures: [String: Int] = [:]
        var seen: [String: Int] = [:]
        for (i, record) in records.enumerated() {
            let parts = record.arrayValue!
            let what = parts[0].stringValue!
            seen[what, default: 0] += 1
            let args = parts[1].arrayValue!.map(plain)
            guard let (got, scale) = call(what, args) else {
                XCTFail("no test for \(what)", file: file, line: line)
                return
            }
            if let d = Self.difference(got, plain(parts[2]), scale) {
                failures[what, default: 0] += 1
                if failures[what]! <= 4 { XCTFail("#\(i) \(what)\(d)\n  args \(JSONValue.array(args).jsonString().prefix(500))", file: file, line: line) }
            }
        }
        XCTAssertEqual(failures, [:], "\(name)", file: file, line: line)
        print("golden \(name): \(records.count) calls of \(seen.count) functions")
    }
}
