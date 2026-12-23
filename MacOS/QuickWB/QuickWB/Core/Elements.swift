import Foundation

/// src/core/elements.ts: element creation, geometry queries, hit-testing and transforms.
/// Pure functions over immutable elements. This file: creation and copies; see also ElementsQueries.swift
/// (bounds, hit-testing) and ElementsTransforms.swift.
enum Elements {
    private static let idAlphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)

    /// Random URL-safe id, 16 chars.
    static func newId() -> String {
        var random = SystemRandomNumberGenerator()
        var id: [UInt8] = []
        id.reserveCapacity(16)
        for _ in 0..<2 {
            var bits = random.next()
            for _ in 0..<8 {
                id.append(idAlphabet[Int(bits & 63)])
                bits >>= 8
            }
        }
        return String(decoding: id, as: UTF8.self)
    }

    /// Default `store.prefs` (screen points).
    static func defaultPrefs() -> Style {
        Style(
            stroke: "ink", fill: "transparent", strokeWidth: Constants.strokeWidths[0], dash: .solid, opacity: 1,
            fontSize: Constants.fontSizes[1], fontFamily: .sans, textAlign: .left, arrowStart: .none, arrowEnd: .arrow,
            cornerRadius: nil)
    }

    /// Turn prefs (screen points) into the Style (world units) for an element created with `tool` at zoom `zoom`:
    ///  - strokeWidth and fontSize are divided by zoom.
    ///  - pen, text:   fill 'transparent'.
    ///  - pencil:      fill 'transparent'; dash 'solid', as only solid strokes show pressure and tilt.
    ///  - highlighter: fill 'transparent'; 'ink' becomes the highlighter colour; strokeWidth = prefs.strokeWidth * 5 / zoom.
    ///  - line:        no arrowheads.
    ///  - arrow:       arrowEnd 'none' becomes 'arrow'.
    ///  - note:        fill 'transparent' becomes the note colour; dash 'solid'.
    ///  - cornerRadius (a share, no unit) only for rect / diamond / note.
    static func styleForTool(_ prefs: Style, _ zoom: Double, _ tool: ToolId) -> Style {
        let z = zoom.isFinite && zoom > 0 ? zoom : 1
        var s = prefs
        s.strokeWidth = prefs.strokeWidth / z
        s.fontSize = prefs.fontSize / z
        s.cornerRadius = Corners.takesCornerRadius(tool) ? Corners.cornerRadiusValue(prefs.cornerRadius) : nil
        switch tool {
        case .pen, .text:
            s.fill = "transparent"
        case .pencil:
            s.fill = "transparent"
            s.dash = .solid
        case .highlighter:
            s.fill = "transparent"
            if prefs.stroke == "ink" { s.stroke = Constants.highlighterDefaultColor }
            s.strokeWidth = (prefs.strokeWidth * 5) / z
        case .line:
            s.arrowStart = .none
            s.arrowEnd = .none
        case .arrow:
            if prefs.arrowEnd == .none { s.arrowEnd = .arrow }
        case .note:
            if prefs.fill == "transparent" { s.fill = Constants.noteDefaultFill }
            s.dash = .solid
        default:
            break
        }
        return s
    }

    static func finite(_ n: Double, _ fallback: Double = 0) -> Double { n.isFinite ? n : fallback }

    private static func boxed(_ rect: Rect, _ style: Style, _ content: ElementContent) -> WBElement {
        WBElement(ElementData(
            id: newId(), x: finite(rect.x), y: finite(rect.y), w: max(0, finite(rect.w)), h: max(0, finite(rect.h)),
            style: style, content: content))
    }

    /// A closed shape covering `rect` (rotation 0, empty label).
    static func createShape(_ kind: ShapeKind, _ rect: Rect, _ style: Style) -> WBElement {
        boxed(rect, style, .shape(kind, text: ""))
    }

    /// Free text whose top-left is `pos`; w/h are measured from the text.
    static func createText(_ pos: Point, _ text: String, _ style: Style) -> WBElement {
        relayout(boxed(Rect(x: pos.x, y: pos.y, w: 0, h: 0), style, .text(text)))
    }

    /// Bounding box + box-relative flat points for a list of world points (non-finite points dropped).
    private static func packPoints(_ world: [Point]) -> (box: Rect, points: [Double]) {
        let valid = world.allSatisfy { $0.x.isFinite && $0.y.isFinite } ? world : world.filter { $0.x.isFinite && $0.y.isFinite }
        guard let box = Geometry.boundsOfPoints(valid) else { return (Rect(x: 0, y: 0, w: 0, h: 0), [0, 0]) }
        var points: [Double] = []
        points.reserveCapacity(valid.count * 2)
        for p in valid {
            points.append(p.x - box.x)
            points.append(p.y - box.y)
        }
        return (box, points)
    }

    /// Freehand path through WORLD points (>= 1 point; a single point renders as a dot). Computes the bounding
    /// box and stores points relative to it. `widths`: pen pressure, one factor per point (StrokeWidths).
    static func createPath(_ worldPts: [Point], _ style: Style, _ highlighter: Bool, widths: [Double]? = nil) -> WBElement {
        let (box, points) = packPoints(worldPts)
        var kept = widths?.count == worldPts.count ? widths : nil
        if let all = kept, points.count / 2 != worldPts.count {
            kept = zip(worldPts, all).compactMap { $0.x.isFinite && $0.y.isFinite ? $1 : nil }
        }
        return boxed(box, style, .path(
            points: points, highlighter: highlighter,
            widths: StrokeWidths.sanitize(kept.map(StrokeWidths.stored), points.count / 2)))
    }

    /// Line element through world points (2 = straight, 3 = curve through the middle one).
    static func lineFromWorld(_ el: WBElement, _ pts: [Point], _ style: Style? = nil) -> WBElement {
        let (box, points) = packPoints(pts)
        return el.with {
            $0.x = box.x
            $0.y = box.y
            $0.w = box.w
            $0.h = box.h
            $0.rotation = 0
            $0.points = points
            if let style { $0.style = style }
        }
    }

    /// Straight line/arrow between two WORLD points.
    static func createLine(_ start: Point, _ end: Point, _ style: Style) -> WBElement {
        let (box, points) = packPoints([start, end])
        // packPoints drops non-finite points; a line always needs two.
        return boxed(box, style, .line(points: points.count >= 4 ? points : [points[0], points[1], points[0], points[1]]))
    }

    static func createImage(_ assetId: String, _ rect: Rect, _ style: Style, page: Int? = nil) -> WBElement {
        boxed(rect, style, .image(assetId: assetId, page: page))
    }

    /// File card with its top-left at `pos`. The card is 240 x 64 screen points at `zoom`; style.fontSize should
    /// be 14 / zoom.
    static func createFile(
        _ asset: (id: String, name: String, mime: String, size: Double), _ pos: Point, _ zoom: Double, _ style: Style
    ) -> WBElement {
        let z = zoom.isFinite && zoom > 0 ? zoom : 1
        return boxed(Rect(x: pos.x, y: pos.y, w: 240 / z, h: 64 / z), style, .file(
            assetId: asset.id, name: asset.name, mime: asset.mime, size: asset.size.isFinite && asset.size >= 0 ? asset.size : 0))
    }

    static let defaultGraphYaw = -Double.pi / 4
    static let defaultGraphPitch = Double.pi / 7

    static func defaultGraphContent() -> GraphContent {
        GraphContent(
            title: "", xLabel: "x", yLabel: "y", curves: [], points: [], params: [],
            window: GraphWindow(xMin: -10, xMax: 10, yMin: -10, yMax: 10, zMin: 0, zMax: 0),
            yaw: defaultGraphYaw, pitch: defaultGraphPitch)
    }

    static func createGraph(_ rect: Rect, _ content: GraphContent, _ style: Style) -> WBElement {
        boxed(rect, style, .graph(content))
    }

    // ------------------------------------------------------------- copies

    /// The element without its `locked` flag.
    static func withoutLock(_ el: WBElement) -> WBElement { el.locked ? el.with { $0.locked = false } : el }

    /// Copies of several elements (cloneElement each) that keep their grouping: a
    /// group is copied as a new group, never joined to the original one.
    static func cloneElements(_ els: some Sequence<WBElement>, _ dx: Double, _ dy: Double) -> [WBElement] {
        var groups: [String: String] = [:]
        return els.map { el in
            var group: String?
            if let old = el.group {
                group = groups[old] ?? newId()
                groups[old] = group
            }
            return copy(el, dx, dy, group)
        }
    }

    /// Copy with a fresh id, moved by (dx, dy). Copies are never locked.
    static func cloneElement(_ el: WBElement, _ dx: Double, _ dy: Double) -> WBElement { copy(el, dx, dy, el.group) }

    private static func copy(_ el: WBElement, _ dx: Double, _ dy: Double, _ group: String?) -> WBElement {
        el.with {
            $0.id = newId()
            $0.x += finite(dx)
            $0.y += finite(dy)
            $0.locked = false
            $0.group = group
        }
    }
}
