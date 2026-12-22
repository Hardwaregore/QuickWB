import Foundation

/// src/core/serialize.ts: validation and (de)serialization of boards. The .qwb file itself is in BoardFile.swift,
/// the JSON form of elements in ElementJSON.swift.
///
/// Everything read from disk, the network or the clipboard is UNTRUSTED: it must go through sanitizeDocument /
/// sanitizeElements, which drop anything malformed instead of failing (non-finite numbers, unknown types, missing
/// fields, wrong point counts, absurd string lengths > 1e6, more than 2e6 path points, ...) and normalise the
/// rest (clamp opacity to 0...1, cornerRadius to 0...0.5 and only on rect / diamond / note, negative w/h -> abs,
/// rotation of lines -> 0, duplicate ids -> re-id'd, `locked` kept only when literally true). Element text is the
/// exception to the string limit: it is cut to maxTextChars and the element kept. Lengths count UTF-16 units, as
/// in the web client.
enum Serialize {
    private static let maxString = 1_000_000
    /// Longest element text kept by the sanitiser; longer text is cut to this length.
    static let maxTextChars = 1_000_000
    private static let maxPathPoints = 2_000_000
    /// Far beyond any sane coordinate (zoom reaches 1e12), but safe from overflow in later maths.
    private static let maxCoord = 1e30
    static let maxId = 200
    /// Pen pressure factors (PathElement.widths).
    static let widthRange = 0.02...4.0

    /// Caps of a graph element; the graph editor and the solver stay within them.
    static let graphLimits = (curves: 8, points: 24, params: 8, exprChars: 300, labelChars: 120)

    static let safeImageMimes: Set<String> = [
        "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp", "image/avif",
    ]

    /// Used only when a stored element has no usable style fields at all.
    private static let fallbackStyle = Style(
        stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans,
        textAlign: .left, arrowStart: .none, arrowEnd: .none, cornerRadius: nil)

    // MARK: Scalars

    private static func coord(_ v: JSONValue?) -> Double? {
        guard case .number(let n)? = v, n.isFinite, abs(n) <= maxCoord else { return nil }
        return n
    }

    private static func positive(_ v: JSONValue?) -> Double? {
        guard case .number(let n)? = v, n.isFinite, n > 0, n <= maxCoord else { return nil }
        return n
    }

    private static func oneOf<T: RawRepresentable>(_ v: JSONValue?) -> T? where T.RawValue == String {
        guard case .string(let s)? = v else { return nil }
        return T(rawValue: s)
    }

    /// s.length > max in UTF-16 units; never counts them for a short string.
    static func longer(_ s: String, than max: Int) -> Bool { s.utf8.count > max && s.utf16.count > max }

    /// s.slice(0, max) in UTF-16 units. Half a surrogate pair at the cut becomes U+FFFD.
    static func prefix(_ s: String, _ max: Int) -> String {
        longer(s, than: max) ? String(decoding: s.utf16.prefix(max), as: UTF16.self) : s
    }

    /// 24 hex digits.
    static func randomId() -> String {
        var s = ""
        for _ in 0..<12 {
            let b = UInt8.random(in: 0...255)
            s += String(b >> 4, radix: 16) + String(b & 15, radix: 16)
        }
        return s
    }

    /// True for 'ink', 'transparent', '#rgb', '#rrggbb', '#rrggbbaa' (hex digits in either case).
    static func isValidColor(_ value: String) -> Bool {
        if value == "ink" || value == "transparent" { return true }
        let n = value.utf8.count
        guard n == 4 || n == 7 || n == 9, value.utf8.first == 0x23 else { return false }
        return value.utf8.dropFirst().allSatisfy { b in
            (0x30...0x39).contains(b) || (0x41...0x46).contains(b) || (0x61...0x66).contains(b)
        }
    }

    static func isValidColor(_ value: JSONValue?) -> Bool { color(value) != nil }

    private static func color(_ v: JSONValue?) -> Color? {
        guard case .string(let s)? = v, isValidColor(s) else { return nil }
        return s
    }

    private static func str(_ v: JSONValue?) -> String? {
        guard case .string(let s)? = v, !longer(s, than: maxString) else { return nil }
        return s
    }

    /// Element text: '' when absent, cut to maxTextChars (never splitting a surrogate pair), nil when not a string.
    private static func elementText(_ v: JSONValue?) -> String? {
        guard let v else { return "" }
        guard case .string(let s) = v else { return nil }
        guard longer(s, than: maxTextChars) else { return s }
        var units = Array(s.utf16.prefix(maxTextChars))
        if let last = units.last, (0xD800...0xDBFF).contains(last) { units.removeLast() }
        return String(decoding: units, as: UTF16.self)
    }

    private static func flatPoints(_ v: JSONValue?, _ allowed: (Int) -> Bool) -> [Double]? {
        guard case .array(let items)? = v, items.count <= maxPathPoints * 2, allowed(items.count) else { return nil }
        var out: [Double] = []
        out.reserveCapacity(items.count)
        for item in items {
            guard let n = coord(item) else { return nil }
            out.append(n)
        }
        return out
    }

    /// One factor per point, each clamped; nil (the stroke is even) when the list is unusable.
    private static func widthFactors(_ v: JSONValue?, _ count: Int) -> [Double]? {
        guard case .array(let items)? = v, items.count == count else { return nil }
        var out: [Double] = []
        out.reserveCapacity(items.count)
        for item in items {
            guard case .number(let n) = item, n.isFinite else { return nil }
            out.append(min(widthRange.upperBound, max(widthRange.lowerBound, n)))
        }
        return out
    }

    // MARK: Style and camera

    /// A valid Style built from `value`, falling back to `fallback` field by field.
    static func sanitizeStyle(_ value: JSONValue?, _ fallback: Style) -> Style {
        let o = value?.objectValue ?? [:]
        var opacity = fallback.opacity
        if case .number(let n)? = o["opacity"], n.isFinite { opacity = min(1, max(0, n)) }
        return Style(
            stroke: color(o["stroke"]) ?? fallback.stroke,
            fill: color(o["fill"]) ?? fallback.fill,
            strokeWidth: positive(o["strokeWidth"]) ?? fallback.strokeWidth,
            dash: oneOf(o["dash"]) ?? fallback.dash,
            opacity: opacity,
            fontSize: positive(o["fontSize"]) ?? fallback.fontSize,
            fontFamily: oneOf(o["fontFamily"]) ?? fallback.fontFamily,
            textAlign: oneOf(o["textAlign"]) ?? fallback.textAlign,
            arrowStart: oneOf(o["arrowStart"]) ?? fallback.arrowStart,
            arrowEnd: oneOf(o["arrowEnd"]) ?? fallback.arrowEnd,
            cornerRadius: Corners.cornerRadiusValue(o["cornerRadius"]) ?? Corners.cornerRadiusValue(fallback.cornerRadius))
    }

    static func sanitizeCamera(_ value: JSONValue?) -> Camera? {
        guard case .object(let o)? = value, let x = coord(o["x"]), let y = coord(o["y"]), let z = positive(o["z"]) else {
            return nil
        }
        return Camera(x: x, y: y, z: min(Constants.maxZoom, max(Constants.minZoom, z)))
    }

    // MARK: Elements

    private static func shortText(_ v: JSONValue?, _ max: Int) -> String {
        guard case .string(let s)? = v else { return "" }
        return prefix(s, max)
    }

    private static func records(_ v: JSONValue?, _ max: Int) -> [JSONObject] {
        guard case .array(let items)? = v else { return [] }
        return items.prefix(max).compactMap(\.objectValue)
    }

    private static func isParamName(_ s: String) -> Bool {
        (1...16).contains(s.utf8.count) && s.utf8.allSatisfy { (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) }
    }

    private static func graphContent(_ o: JSONObject) -> GraphContent {
        let limits = graphLimits
        func num(_ r: JSONObject, _ key: String) -> Double { coord(r[key]) ?? 0 }
        var curves: [GraphCurve] = []
        for c in records(o["curves"], limits.curves) {
            guard let kind: GraphCurveKind = oneOf(c["kind"]) else { continue }
            curves.append(GraphCurve(
                kind: kind, expr: shortText(c["expr"], limits.exprChars), expr2: shortText(c["expr2"], limits.exprChars),
                tMin: num(c, "tMin"), tMax: num(c, "tMax"), color: color(c["color"]) ?? "ink",
                dashed: c["dashed"]?.boolValue == true, label: shortText(c["label"], limits.labelChars)))
        }
        let points = records(o["points"], limits.points).map { p in
            GraphPoint(x: num(p, "x"), y: num(p, "y"), label: shortText(p["label"], limits.labelChars), color: color(p["color"]) ?? "ink")
        }
        var params: [GraphParam] = []
        for p in records(o["params"], limits.params) {
            guard case .string(let name)? = p["name"], isParamName(name), !params.contains(where: { $0.name == name }) else { continue }
            let low = num(p, "min")
            let high = max(low, num(p, "max"))
            params.append(GraphParam(
                name: name, value: min(high, max(low, num(p, "value"))), min: low, max: high, step: abs(num(p, "step"))))
        }
        let w = o["window"]?.objectValue ?? [:]
        return GraphContent(
            title: shortText(o["title"], limits.labelChars), xLabel: shortText(o["xLabel"], limits.labelChars),
            yLabel: shortText(o["yLabel"], limits.labelChars), curves: curves, points: points, params: params,
            window: GraphWindow(
                xMin: num(w, "xMin"), xMax: num(w, "xMax"), yMin: num(w, "yMin"), yMax: num(w, "yMax"), zMin: num(w, "zMin"),
                zMax: num(w, "zMax")),
            yaw: num(o, "yaw"), pitch: num(o, "pitch"))
    }

    private static func elementContent(_ type: ElementType, _ o: JSONObject) -> ElementContent? {
        switch type {
        case .rect, .ellipse, .diamond, .note:
            guard let kind = ShapeKind(rawValue: type.rawValue), let text = elementText(o["text"]) else { return nil }
            return .shape(kind, text: text)
        case .text:
            return elementText(o["text"]).map(ElementContent.text)
        case .path:
            guard let points = flatPoints(o["points"], { $0 >= 2 && $0 % 2 == 0 }) else { return nil }
            return .path(
                points: points, highlighter: o["highlighter"]?.boolValue == true,
                widths: widthFactors(o["widths"], points.count / 2))
        case .line:
            return flatPoints(o["points"], { $0 == 4 || $0 == 6 }).map { .line(points: $0) }
        case .image:
            guard let assetId = str(o["assetId"]), !assetId.isEmpty, !longer(assetId, than: maxId) else { return nil }
            var page: Int?
            if let n = o["page"]?.intValue, n >= 1, n <= 9_007_199_254_740_991 { page = n }
            return .image(assetId: assetId, page: page)
        case .file:
            guard let assetId = str(o["assetId"]), !assetId.isEmpty, !longer(assetId, than: maxId), let name = str(o["name"]),
                let mime = str(o["mime"])
            else { return nil }
            var size = 0.0
            if case .number(let n)? = o["size"], n.isFinite, n >= 0 { size = n }
            return .file(assetId: assetId, name: name, mime: mime, size: size)
        case .graph:
            return .graph(graphContent(o))
        }
    }

    private static func sanitizeElement(_ value: JSONValue, _ usedIds: inout Set<String>) -> WBElement? {
        guard case .object(let o) = value, let x = coord(o["x"]), let y = coord(o["y"]), let w = coord(o["w"]),
            let h = coord(o["h"]), let type: ElementType = oneOf(o["type"]), let content = elementContent(type, o)
        else { return nil }

        var id = o["id"]?.stringValue ?? ""
        if id.isEmpty || longer(id, than: maxId) || usedIds.contains(id) {
            repeat { id = randomId() } while usedIds.contains(id)
        }
        // A group id is kept as it is when it is a short string.
        var group: String?
        if case .string(let g)? = o["group"], !g.isEmpty, !longer(g, than: 64) { group = g }
        var style = sanitizeStyle(o["style"], fallbackStyle)
        // Only shapes with corners carry a corner radius.
        if !Corners.takesCornerRadius(type) { style.cornerRadius = nil }
        usedIds.insert(id)
        return WBElement(ElementData(
            id: id, group: group, x: x, y: y, w: abs(w), h: abs(h), rotation: type == .line ? 0 : coord(o["rotation"]) ?? 0,
            style: style, locked: o["locked"]?.boolValue == true, content: content))
    }

    /// Keeps only well-formed elements (see the type's comment).
    static func sanitizeElements(_ value: JSONValue?) -> [WBElement] {
        guard case .array(let items)? = value else { return [] }
        return sanitizeElements(items)
    }

    static func sanitizeElements(_ items: [JSONValue]) -> [WBElement] {
        var used = Set<String>()
        return items.compactMap { sanitizeElement($0, &used) }
    }

    /// An empty document for garbage input.
    static func sanitizeDocument(_ value: JSONValue?) -> DocumentData {
        guard case .object(let o)? = value else { return DocumentData(elements: []) }
        return DocumentData(elements: sanitizeElements(o["elements"]), camera: sanitizeCamera(o["camera"]))
    }

    /// Ids of the assets referenced by image / file elements.
    static func referencedAssetIds(_ elements: some Sequence<WBElement>) -> Set<String> {
        var ids = Set<String>()
        for el in elements { if let id = el.assetId { ids.insert(id) } }
        return ids
    }
}
