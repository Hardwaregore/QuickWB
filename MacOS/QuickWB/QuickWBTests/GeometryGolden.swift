import Foundation
import XCTest
@testable import QuickWB

/// Reads what Tools/golden/geometry-lib.mjs writes.
enum GeometryGolden {
    static func num(_ v: JSONValue?) -> Double {
        switch v {
        case .number(let n)?: return n
        case .string("NaN")?: return .nan
        case .string("Infinity")?: return .infinity
        case .string("-Infinity")?: return -.infinity
        default: return .nan
        }
    }
    static func optional(_ v: JSONValue?) -> Double? { v == nil || v == .null ? nil : num(v) }
    static func bool(_ v: JSONValue?) -> Bool { v == .bool(true) }
    static func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    static func list(_ v: JSONValue?) -> [JSONValue] { v?.arrayValue ?? [] }
    static func point(_ v: JSONValue?) -> Point { Point(num(v?["x"]), num(v?["y"])) }
    static func points(_ v: JSONValue?) -> [Point] { list(v).map(point) }
    static func nums(_ v: JSONValue?) -> [Double] { list(v).map(num) }
    static func rect(_ v: JSONValue?) -> Rect { Rect(x: num(v?["x"]), y: num(v?["y"]), w: num(v?["w"]), h: num(v?["h"])) }
    static func camera(_ v: JSONValue?) -> Camera { Camera(x: num(v?["x"]), y: num(v?["y"]), z: num(v?["z"])) }
    static func viewport(_ v: JSONValue?) -> Viewport { Viewport(w: num(v?["w"]), h: num(v?["h"])) }
    static func frame(_ v: JSONValue?) -> SelectionFrame {
        SelectionFrame(cx: num(v?["cx"]), cy: num(v?["cy"]), w: num(v?["w"]), h: num(v?["h"]), rotation: num(v?["rotation"]))
    }

    /// geometry-lib.mjs BASE.
    static let base: Style = {
        var s = Elements.defaultPrefs()
        s.stroke = "#111111"
        return s
    }()

    static func style(_ v: JSONValue?) -> Style {
        var s = base
        if let c = v?["stroke"]?.stringValue { s.stroke = c }
        if let c = v?["fill"]?.stringValue { s.fill = c }
        if let n = optional(v?["strokeWidth"]) { s.strokeWidth = n }
        if let n = optional(v?["fontSize"]) { s.fontSize = n }
        if let n = optional(v?["opacity"]) { s.opacity = n }
        if let d = v?["dash"]?.stringValue { s.dash = Dash(rawValue: d)! }
        if let f = v?["fontFamily"]?.stringValue { s.fontFamily = FontFamily(rawValue: f)! }
        if let a = v?["arrowStart"]?.stringValue { s.arrowStart = ArrowHead(rawValue: a)! }
        if let a = v?["arrowEnd"]?.stringValue { s.arrowEnd = ArrowHead(rawValue: a)! }
        s.cornerRadius = optional(v?["cornerRadius"])
        return s
    }

    static func element(_ v: JSONValue?, id: String = "e") -> WBElement {
        let content: ElementContent
        let type = text(v?["type"])
        switch type {
        case "text": content = .text(text(v?["text"]))
        case "path":
            content = .path(points: nums(v?["points"]), highlighter: bool(v?["highlighter"]), widths: v?["widths"].map { nums($0) })
        case "line": content = .line(points: nums(v?["points"]))
        case "image": content = .image(assetId: text(v?["assetId"]), page: optional(v?["page"]).map { Int($0) })
        case "file": content = .file(assetId: text(v?["assetId"]), name: text(v?["name"]), mime: text(v?["mime"]), size: num(v?["size"]))
        case "graph": content = .graph(Elements.defaultGraphContent())
        default: content = .shape(ShapeKind(rawValue: type)!, text: text(v?["text"]))
        }
        return WBElement(ElementData(
            id: id, x: num(v?["x"]), y: num(v?["y"]), w: num(v?["w"]), h: num(v?["h"]), rotation: num(v?["rotation"]),
            style: style(v?["s"]), locked: bool(v?["locked"]), content: content))
    }

    // Results as JSON, in the generator's shape.
    static func json(_ p: Point) -> JSONValue { ["x": .number(p.x), "y": .number(p.y)] }
    static func json(_ p: Point?) -> JSONValue { p.map(json) ?? .null }
    static func json(_ r: Rect) -> JSONValue { ["x": .number(r.x), "y": .number(r.y), "w": .number(r.w), "h": .number(r.h)] }
    static func json(_ c: Camera) -> JSONValue { ["x": .number(c.x), "y": .number(c.y), "z": .number(c.z)] }
    static func json(_ v: [Point]) -> JSONValue { .array(v.map(json)) }
    static func json(_ v: [Double]) -> JSONValue { .array(v.map(JSONValue.number)) }
    static func json(_ f: SelectionFrame) -> JSONValue {
        ["cx": .number(f.cx), "cy": .number(f.cy), "w": .number(f.w), "h": .number(f.h), "rotation": .number(f.rotation)]
    }
    static func json(_ h: Handle) -> JSONValue {
        ["id": .string(h.id.rawValue), "x": .number(h.x), "y": .number(h.y), "cursor": .string(h.cursor.rawValue)]
    }

    static func json(_ s: Style) -> JSONValue {
        var o: JSONObject = [:]
        if s.stroke != base.stroke { o["stroke"] = .string(s.stroke) }
        if s.fill != base.fill { o["fill"] = .string(s.fill) }
        if s.strokeWidth != base.strokeWidth { o["strokeWidth"] = .number(s.strokeWidth) }
        if s.fontSize != base.fontSize { o["fontSize"] = .number(s.fontSize) }
        if s.opacity != base.opacity { o["opacity"] = .number(s.opacity) }
        if s.dash != base.dash { o["dash"] = .string(s.dash.rawValue) }
        if s.fontFamily != base.fontFamily { o["fontFamily"] = .string(s.fontFamily.rawValue) }
        if s.arrowStart != base.arrowStart { o["arrowStart"] = .string(s.arrowStart.rawValue) }
        if s.arrowEnd != base.arrowEnd { o["arrowEnd"] = .string(s.arrowEnd.rawValue) }
        if let r = s.cornerRadius { o["cornerRadius"] = .number(r) }
        return .object(o)
    }

    static func json(_ el: WBElement) -> JSONValue {
        var o: JSONObject = [
            "type": .string(el.type.rawValue), "x": .number(el.x), "y": .number(el.y), "w": .number(el.w), "h": .number(el.h),
            "rotation": .number(el.rotation), "s": json(el.style),
        ]
        if el.locked { o["locked"] = .bool(true) }
        switch el.content {
        case .shape(_, let t), .text(let t): o["text"] = .string(t)
        case .path(let p, let hl, let widths):
            o["points"] = json(p)
            o["highlighter"] = .bool(hl)
            if let widths { o["widths"] = json(widths) }
        case .line(let p): o["points"] = json(p)
        case .image(let id, let page):
            o["assetId"] = .string(id)
            if let page { o["page"] = .number(Double(page)) }
        case .file(let id, let name, let mime, let size):
            o["assetId"] = .string(id)
            o["name"] = .string(name)
            o["mime"] = .string(mime)
            o["size"] = .number(size)
        case .graph: break
        }
        return .object(o)
    }

    /// nil when `got` is what the web app gave, else where and how they differ. `scale`: size of the world it is
    /// about (things are some 100 units across); a rounding error is one against that, or against the number itself.
    static func difference(_ got: JSONValue, _ want: JSONValue, _ scale: Double, _ path: String = "") -> String? {
        switch (got, want) {
        case (.number(let a), .number), (.number(let a), .string("NaN")), (.number(let a), .string("Infinity")), (.number(let a), .string("-Infinity")):
            let b = num(want)
            if a == b || (a.isNaN && b.isNaN) || abs(a - b) <= 1e-9 * max(abs(a), abs(b)) || abs(a - b) <= 1e-11 * scale { return nil }
            return "\(path): got \(a), want \(b)"
        case (.array(let a), .array(let b)):
            if a.count != b.count { return "\(path): got \(a.count) items, want \(b.count)" }
            for i in a.indices { if let d = difference(a[i], b[i], scale, "\(path)[\(i)]") { return d } }
            return nil
        case (.object(let a), .object(let b)):
            for key in Set(a.keys).union(b.keys).sorted() where key != "curves" {
                guard let x = a[key], let y = b[key] else {
                    // Fields of graphs are not packed.
                    if b["type"] == "graph" { continue }
                    return "\(path).\(key): got \(a[key].map { $0.jsonString() } ?? "nothing"), want \(b[key].map { $0.jsonString() } ?? "nothing")"
                }
                let unitless = key == "rotation" || key == "from" || key == "to"
                if let d = difference(x, y, unitless ? 1 : scale, "\(path).\(key)") { return d }
            }
            return nil
        default:
            return got == want ? nil : "\(path): got \(got.jsonString()), want \(want.jsonString())"
        }
    }

    /// Replays the call records of a fixture: [name, arguments, result].
    static func replay(_ fixture: String, _ call: (String, [JSONValue]) -> JSONValue?, file: StaticString = #filePath, line: UInt = #line) throws {
        let records = list(try Fixtures.json(fixture))
        XCTAssertGreaterThan(records.count, 100, file: file, line: line)
        var failures = 0
        var seen: [String: Int] = [:]
        for (i, record) in records.enumerated() {
            let parts = list(record)
            let name = text(parts[0])
            seen[name, default: 0] += 1
            guard let got = call(name, list(parts[1])) else {
                XCTFail("no test for \(name)", file: file, line: line)
                return
            }
            if let d = difference(got, parts[2], num(parts[3])) {
                failures += 1
                if failures <= 10 { XCTFail("#\(i) \(name)\(d)\n  args \(parts[1].jsonString().prefix(600))", file: file, line: line) }
            }
        }
        XCTAssertEqual(failures, 0, "of \(records.count) \(fixture) calls", file: file, line: line)
        print("golden \(fixture): \(records.count) calls, \(seen.count) functions")
    }
}
