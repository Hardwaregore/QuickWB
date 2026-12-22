import Foundation

// Elements as the web client has them: JSON with exactly the fields its objects carry (locked, group, page,
// style.cornerRadius and widths only when set), and access to single fields by their JSON names for live sync.
//
// A field name is a top-level name ("x", "points") or "style.<key>" for one style field, as in livediff.ts.

extension Style {
    static let fieldNames = [
        "stroke", "fill", "strokeWidth", "dash", "opacity", "fontSize", "fontFamily", "textAlign", "arrowStart", "arrowEnd",
    ]

    /// The fields this style has.
    var fieldNames: [String] { cornerRadius == nil ? Style.fieldNames : Style.fieldNames + ["cornerRadius"] }

    func fieldValue(_ name: String) -> JSONValue? {
        switch name {
        case "stroke": return .string(stroke)
        case "fill": return .string(fill)
        case "strokeWidth": return .number(strokeWidth)
        case "dash": return .string(dash.rawValue)
        case "opacity": return .number(opacity)
        case "fontSize": return .number(fontSize)
        case "fontFamily": return .string(fontFamily.rawValue)
        case "textAlign": return .string(textAlign.rawValue)
        case "arrowStart": return .string(arrowStart.rawValue)
        case "arrowEnd": return .string(arrowEnd.rawValue)
        case "cornerRadius": return cornerRadius.map(JSONValue.number)
        default: return nil
        }
    }

    func sameField(_ name: String, as other: Style) -> Bool {
        switch name {
        case "stroke": return stroke == other.stroke
        case "fill": return fill == other.fill
        case "strokeWidth": return strokeWidth == other.strokeWidth
        case "dash": return dash == other.dash
        case "opacity": return opacity == other.opacity
        case "fontSize": return fontSize == other.fontSize
        case "fontFamily": return fontFamily == other.fontFamily
        case "textAlign": return textAlign == other.textAlign
        case "arrowStart": return arrowStart == other.arrowStart
        case "arrowEnd": return arrowEnd == other.arrowEnd
        case "cornerRadius": return cornerRadius == other.cornerRadius
        default: return true
        }
    }

    /// Takes one field from another style; one the other lacks is removed.
    mutating func takeField(_ name: String, from other: Style) {
        switch name {
        case "stroke": stroke = other.stroke
        case "fill": fill = other.fill
        case "strokeWidth": strokeWidth = other.strokeWidth
        case "dash": dash = other.dash
        case "opacity": opacity = other.opacity
        case "fontSize": fontSize = other.fontSize
        case "fontFamily": fontFamily = other.fontFamily
        case "textAlign": textAlign = other.textAlign
        case "arrowStart": arrowStart = other.arrowStart
        case "arrowEnd": arrowEnd = other.arrowEnd
        case "cornerRadius": cornerRadius = other.cornerRadius
        default: break
        }
    }

    var json: JSONValue {
        var o = JSONObject(minimumCapacity: 11)
        for name in Style.fieldNames { o[name] = fieldValue(name) }
        if let cornerRadius { o["cornerRadius"] = .number(cornerRadius) }
        return .object(o)
    }
}

extension Camera {
    var json: JSONValue { ["x": .number(x), "y": .number(y), "z": .number(z)] }
}

extension GraphCurve {
    var json: JSONValue {
        [
            "kind": .string(kind.rawValue), "expr": .string(expr), "expr2": .string(expr2), "tMin": .number(tMin),
            "tMax": .number(tMax), "color": .string(color), "dashed": .bool(dashed), "label": .string(label),
        ]
    }

    fileprivate func same(as o: GraphCurve) -> Bool {
        self == o && sameText(expr, o.expr) && sameText(expr2, o.expr2) && sameText(label, o.label)
    }
}

extension GraphPoint {
    var json: JSONValue { ["x": .number(x), "y": .number(y), "label": .string(label), "color": .string(color)] }
}

extension GraphParam {
    var json: JSONValue {
        ["name": .string(name), "value": .number(value), "min": .number(min), "max": .number(max), "step": .number(step)]
    }
}

extension GraphWindow {
    var json: JSONValue {
        [
            "xMin": .number(xMin), "xMax": .number(xMax), "yMin": .number(yMin), "yMax": .number(yMax), "zMin": .number(zMin),
            "zMax": .number(zMax),
        ]
    }
}

/// Swift's == treats canonically equivalent strings ("é" typed in two ways) as equal; JavaScript does not.
func sameText(_ a: String, _ b: String) -> Bool { a.utf8.count == b.utf8.count && a.utf8.elementsEqual(b.utf8) }

private func sameText(_ a: String?, _ b: String?) -> Bool {
    guard let a, let b else { return a == nil && b == nil }
    return sameText(a, b)
}

extension ElementData {
    private static let baseFields = ["id", "x", "y", "w", "h", "rotation", "style"]
    private static let graphFields = ["title", "xLabel", "yLabel", "curves", "points", "params", "window", "yaw", "pitch"]

    /// The element's own fields, in the order the web client's sanitiser gives them.
    var fieldNames: [String] {
        var names = ElementData.baseFields
        if locked { names.append("locked") }
        if group != nil { names.append("group") }
        names.append("type")
        switch content {
        case .shape, .text: names.append("text")
        case .path(_, _, let widths):
            names += ["points", "highlighter"]
            if widths != nil { names.append("widths") }
        case .line: names.append("points")
        case .image(_, let page):
            names.append("assetId")
            if page != nil { names.append("page") }
        case .file: names += ["assetId", "name", "mime", "size"]
        case .graph: names += ElementData.graphFields
        }
        return names
    }

    func hasField(_ name: String) -> Bool {
        if name.hasPrefix("style.") {
            return name == "style.cornerRadius" ? style.cornerRadius != nil : Style.fieldNames.contains(String(name.dropFirst(6)))
        }
        switch name {
        case "locked": return locked
        case "group": return group != nil
        default: return fieldNames.contains(name)
        }
    }

    /// The field's value in the element's JSON; nil when the element does not have the field.
    func fieldValue(_ name: String) -> JSONValue? {
        switch name {
        case "id": return .string(id)
        case "type": return .string(type.rawValue)
        case "x": return .number(x)
        case "y": return .number(y)
        case "w": return .number(w)
        case "h": return .number(h)
        case "rotation": return .number(rotation)
        case "style": return style.json
        case "locked": return locked ? .bool(true) : nil
        case "group": return group.map(JSONValue.string)
        default: break
        }
        if name.hasPrefix("style.") { return style.fieldValue(String(name.dropFirst(6))) }
        switch (content, name) {
        case (.shape(_, let t), "text"), (.text(let t), "text"): return .string(t)
        case (.path(let p, _, _), "points"), (.line(let p), "points"): return JSONValue(p)
        case (.path(_, let highlighter, _), "highlighter"): return .bool(highlighter)
        case (.path(_, _, let widths), "widths"): return widths.map { JSONValue($0) }
        case (.image(let id, _), "assetId"), (.file(let id, _, _, _), "assetId"): return .string(id)
        case (.image(_, let page), "page"): return page.map { JSONValue($0) }
        case (.file(_, let v, _, _), "name"): return .string(v)
        case (.file(_, _, let v, _), "mime"): return .string(v)
        case (.file(_, _, _, let v), "size"): return .number(v)
        case (.graph(let g), _):
            switch name {
            case "title": return .string(g.title)
            case "xLabel": return .string(g.xLabel)
            case "yLabel": return .string(g.yLabel)
            case "curves": return .array(g.curves.map(\.json))
            case "points": return .array(g.points.map(\.json))
            case "params": return .array(g.params.map(\.json))
            case "window": return g.window.json
            case "yaw": return .number(g.yaw)
            case "pitch": return .number(g.pitch)
            default: return nil
            }
        default: return nil
        }
    }

    /// Whether both elements have the same value in this field, or both lack it. Builds no JSON; point lists that
    /// share their storage are equal at once.
    func sameField(_ name: String, as o: ElementData) -> Bool {
        switch name {
        case "id": return sameText(id, o.id)
        case "type": return type == o.type
        case "x": return x == o.x
        case "y": return y == o.y
        case "w": return w == o.w
        case "h": return h == o.h
        case "rotation": return rotation == o.rotation
        case "style": return style == o.style
        case "locked": return locked == o.locked
        case "group": return sameText(group, o.group)
        case "text": return sameText(text, o.text)
        default: break
        }
        if name.hasPrefix("style.") { return style.sameField(String(name.dropFirst(6)), as: o.style) }
        switch (content, o.content, name) {
        case (.path(let a, _, _), .path(let b, _, _), "points"), (.line(let a), .line(let b), "points"),
            (.path(let a, _, _), .line(let b), "points"), (.line(let a), .path(let b, _, _), "points"):
            return a == b
        case (.path(_, let a, _), .path(_, let b, _), "highlighter"): return a == b
        case (.path(_, _, let a), .path(_, _, let b), "widths"): return a == b
        case (.image(_, let a), .image(_, let b), "page"): return a == b
        case (.file(_, let a, _, _), .file(_, let b, _, _), "name"): return sameText(a, b)
        case (.file(_, _, let a, _), .file(_, _, let b, _), "mime"): return sameText(a, b)
        case (.file(_, _, _, let a), .file(_, _, _, let b), "size"): return a == b
        case (.graph(let a), .graph(let b), _):
            switch name {
            case "title": return sameText(a.title, b.title)
            case "xLabel": return sameText(a.xLabel, b.xLabel)
            case "yLabel": return sameText(a.yLabel, b.yLabel)
            case "curves": return a.curves.count == b.curves.count && zip(a.curves, b.curves).allSatisfy { $0.same(as: $1) }
            case "points":
                return a.points == b.points && zip(a.points, b.points).allSatisfy { sameText($0.label, $1.label) }
            case "params": return a.params == b.params
            case "window": return a.window == b.window
            case "yaw": return a.yaw == b.yaw
            case "pitch": return a.pitch == b.pitch
            default: return true
            }
        default:
            return fieldValue(name) == o.fieldValue(name)
        }
    }

    /// `{ ...self, [field]: from[field] }` for each field; a field `from` lacks is removed when it is an optional
    /// one (locked, group, page, widths, style.cornerRadius). Never changes `id`; "type" takes the whole content.
    mutating func take(_ fields: some Sequence<String>, from o: ElementData) {
        for name in fields {
            switch name {
            case "id": break
            case "type": if type != o.type { content = o.content }
            case "x": x = o.x
            case "y": y = o.y
            case "w": w = o.w
            case "h": h = o.h
            case "rotation": rotation = o.rotation
            case "style": style = o.style
            case "locked": locked = o.locked
            case "group": group = o.group
            default:
                if name.hasPrefix("style.") { style.takeField(String(name.dropFirst(6)), from: o.style) } else { takeContent(name, o.content) }
            }
        }
        // Widths are per point.
        if case .path(let points, let highlighter, let widths?) = content, widths.count != points.count / 2 {
            content = .path(points: points, highlighter: highlighter, widths: nil)
        }
    }

    private mutating func takeContent(_ name: String, _ from: ElementContent) {
        switch (content, from, name) {
        case (.shape(let kind, _), .shape(_, let t), "text"), (.shape(let kind, _), .text(let t), "text"): content = .shape(kind, text: t)
        case (.text, .text(let t), "text"), (.text, .shape(_, let t), "text"): content = .text(t)
        case (.path(_, let hl, let widths), .path(let p, _, _), "points"): content = .path(points: p, highlighter: hl, widths: widths)
        case (.path(let p, _, let widths), .path(_, let hl, _), "highlighter"): content = .path(points: p, highlighter: hl, widths: widths)
        case (.path(let p, let hl, _), .path(_, _, let widths), "widths"): content = .path(points: p, highlighter: hl, widths: widths)
        case (.line, .line(let p), "points"): content = .line(points: p)
        case (.image(_, let page), .image(let id, _), "assetId"), (.image(_, let page), .file(let id, _, _, _), "assetId"):
            content = .image(assetId: id, page: page)
        case (.image(let id, _), .image(_, let page), "page"): content = .image(assetId: id, page: page)
        case (.file(_, let name, let mime, let size), .file(let id, _, _, _), "assetId"),
            (.file(_, let name, let mime, let size), .image(let id, _), "assetId"):
            content = .file(assetId: id, name: name, mime: mime, size: size)
        case (.file(let id, _, let mime, let size), .file(_, let name, _, _), "name"):
            content = .file(assetId: id, name: name, mime: mime, size: size)
        case (.file(let id, let name, _, let size), .file(_, _, let mime, _), "mime"):
            content = .file(assetId: id, name: name, mime: mime, size: size)
        case (.file(let id, let name, let mime, _), .file(_, _, _, let size), "size"):
            content = .file(assetId: id, name: name, mime: mime, size: size)
        case (.graph(var g), .graph(let o), _):
            switch name {
            case "title": g.title = o.title
            case "xLabel": g.xLabel = o.xLabel
            case "yLabel": g.yLabel = o.yLabel
            case "curves": g.curves = o.curves
            case "points": g.points = o.points
            case "params": g.params = o.params
            case "window": g.window = o.window
            case "yaw": g.yaw = o.yaw
            case "pitch": g.pitch = o.pitch
            default: return
            }
            content = .graph(g)
        default: break
        }
    }

    var json: JSONValue {
        let names = fieldNames
        var o = JSONObject(minimumCapacity: names.count)
        for name in names { o[name] = fieldValue(name) }
        return .object(o)
    }
}

extension WBElement {
    var json: JSONValue { data.json }

    /// See ElementData.fieldNames.
    var fieldNames: [String] { data.fieldNames }
    func hasField(_ name: String) -> Bool { data.hasField(name) }
    func fieldValue(_ name: String) -> JSONValue? { data.fieldValue(name) }
    func sameField(_ name: String, as other: WBElement) -> Bool { self === other || data.sameField(name, as: other.data) }

    /// The same fields with the same values (livediff.ts `same` on two elements).
    func same(as other: WBElement) -> Bool {
        if self === other { return true }
        let names = fieldNames
        return names == other.fieldNames && names.allSatisfy { data.sameField($0, as: other.data) }
    }

    /// This element with `fields` taken from `other` (see ElementData.take); itself when that changes nothing.
    func taking(_ fields: some Sequence<String>, from other: WBElement) -> WBElement {
        if self === other { return self }
        // (Asking for "type" of another kind of element is a change; "id" never is.)
        let changed = fields.filter { $0 != "id" && !data.sameField($0, as: other.data) }
        if changed.isEmpty { return self }
        var next = data
        next.take(changed, from: other.data)
        return changed.contains { !next.sameField($0, as: data) } ? WBElement(next) : self
    }
}

extension DocumentData {
    /// `{ elements, camera }`, the camera only when there is one.
    var json: JSONValue {
        var o: JSONObject = ["elements": .array(elements.map(\.json))]
        if let camera { o["camera"] = camera.json }
        return .object(o)
    }
}
