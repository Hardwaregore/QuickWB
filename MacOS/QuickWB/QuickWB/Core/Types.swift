import CoreGraphics
import Foundation

// The shared data model: src/core/types.ts, field for field. Read that file's
// header first; its rules hold here too:
//  - World units are the board's own space (y grows DOWN); screen = (world - camera.xy) * camera.z,
//    in AppKit points from the board view's top-left (the view is flipped).
//  - camera.z may be anywhere in 1e-12 ... 1e12: never an absolute epsilon in world units.
//  - Elements are immutable values; to change one, make a new one (`el.with { $0.x = 1 }`).

struct Point: Equatable, Hashable, Sendable {
    var x: Double
    var y: Double
    init(x: Double, y: Double) { self.x = x; self.y = y }
    init(_ x: Double, _ y: Double) { self.x = x; self.y = y }
    init(_ p: CGPoint) { x = Double(p.x); y = Double(p.y) }
    var cg: CGPoint { CGPoint(x: x, y: y) }
}

/// Axis-aligned rectangle. w and h are always >= 0.
struct Rect: Equatable, Hashable, Sendable {
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    init(x: Double, y: Double, w: Double, h: Double) { self.x = x; self.y = y; self.w = w; self.h = h }
    init(_ r: CGRect) { x = Double(r.minX); y = Double(r.minY); w = Double(r.width); h = Double(r.height) }
    var cg: CGRect { CGRect(x: x, y: y, width: w, height: h) }
}

/// (x, y) is the world point shown at the viewport's top-left; z is screen points per world unit.
struct Camera: Equatable, Sendable {
    var x: Double
    var y: Double
    var z: Double
    init(x: Double, y: Double, z: Double) { self.x = x; self.y = y; self.z = z }
}

/// Size of the board view in points.
struct Viewport: Equatable, Sendable {
    var w: Double
    var h: Double
    init(w: Double, h: Double) { self.w = w; self.h = h }
}

enum ThemeName: String, Sendable, CaseIterable { case light, dark }

/// 'ink' (theme foreground), 'transparent', or '#rgb' / '#rrggbb' / '#rrggbbaa'.
typealias Color = String

enum Dash: String, Sendable, CaseIterable { case solid, dashed, dotted }
enum ArrowHead: String, Sendable, CaseIterable { case none, arrow, triangle, dot }
enum FontFamily: String, Sendable, CaseIterable { case sans, serif, mono }
enum TextAlign: String, Sendable, CaseIterable { case left, center, right }

/// Every element carries a full Style. On an ELEMENT strokeWidth and fontSize
/// are WORLD units; in `store.prefs` they are SCREEN points.
struct Style: Equatable, Hashable, Sendable {
    var stroke: Color
    var fill: Color
    var strokeWidth: Double
    var dash: Dash
    /// 0...1
    var opacity: Double
    var fontSize: Double
    var fontFamily: FontFamily
    var textAlign: TextAlign
    /// Only used by 'line' elements.
    var arrowStart: ArrowHead
    var arrowEnd: ArrowHead
    /// A SHARE in 0...0.5 of the shorter side; nil = the look shapes always had. Only rect, diamond, note.
    var cornerRadius: Double?
}

/// Partial<Style>: only the set fields apply.
struct StylePatch: Equatable, Sendable {
    var stroke: Color?
    var fill: Color?
    var strokeWidth: Double?
    var dash: Dash?
    var opacity: Double?
    var fontSize: Double?
    var fontFamily: FontFamily?
    var textAlign: TextAlign?
    var arrowStart: ArrowHead?
    var arrowEnd: ArrowHead?
    var cornerRadius: Double?

    init(
        stroke: Color? = nil, fill: Color? = nil, strokeWidth: Double? = nil, dash: Dash? = nil, opacity: Double? = nil,
        fontSize: Double? = nil, fontFamily: FontFamily? = nil, textAlign: TextAlign? = nil, arrowStart: ArrowHead? = nil,
        arrowEnd: ArrowHead? = nil, cornerRadius: Double? = nil
    ) {
        self.stroke = stroke; self.fill = fill; self.strokeWidth = strokeWidth; self.dash = dash; self.opacity = opacity
        self.fontSize = fontSize; self.fontFamily = fontFamily; self.textAlign = textAlign; self.arrowStart = arrowStart
        self.arrowEnd = arrowEnd; self.cornerRadius = cornerRadius
    }

    var isEmpty: Bool { self == StylePatch() }

    func applied(to s: Style) -> Style {
        var s = s
        if let v = stroke { s.stroke = v }
        if let v = fill { s.fill = v }
        if let v = strokeWidth { s.strokeWidth = v }
        if let v = dash { s.dash = v }
        if let v = opacity { s.opacity = v }
        if let v = fontSize { s.fontSize = v }
        if let v = fontFamily { s.fontFamily = v }
        if let v = textAlign { s.textAlign = v }
        if let v = arrowStart { s.arrowStart = v }
        if let v = arrowEnd { s.arrowEnd = v }
        if let v = cornerRadius { s.cornerRadius = v }
        return s
    }
}

enum ShapeKind: String, Sendable, CaseIterable { case rect, ellipse, diamond, note }

/// The `type` field of an element.
enum ElementType: String, Sendable, CaseIterable {
    case rect, ellipse, diamond, note, text, path, line, image, file, graph
}

enum GraphCurveKind: String, Sendable, CaseIterable {
    case function
    case functionOfY = "function_of_y"
    case parametric, polar, implicit, surface
}

struct GraphCurve: Equatable, Sendable {
    var kind: GraphCurveKind
    /// solve/expr.ts syntax.
    var expr: String
    /// y(t) of a 'parametric' curve; '' otherwise.
    var expr2: String
    /// Parameter range of 'parametric' / 'polar'; 0 otherwise.
    var tMin: Double
    var tMax: Double
    var color: Color
    var dashed: Bool
    /// Legend text; '' = the expression is shown.
    var label: String
}

struct GraphPoint: Equatable, Sendable {
    var x: Double
    var y: Double
    var label: String
    var color: Color
}

/// A named constant of the expressions, set with a slider. step 0 = continuous.
struct GraphParam: Equatable, Sendable {
    var name: String
    var value: Double
    var min: Double
    var max: Double
    var step: Double
}

/// yMin >= yMax means "fit y to the curves"; for 3D, zMin >= zMax means "fit z to the surfaces".
struct GraphWindow: Equatable, Sendable {
    var xMin: Double
    var xMax: Double
    var yMin: Double
    var yMax: Double
    var zMin: Double
    var zMax: Double
}

/// What a graph element adds to the base fields (GraphContent + view angles).
struct GraphContent: Equatable, Sendable {
    var title: String
    var xLabel: String
    var yLabel: String
    var curves: [GraphCurve]
    var points: [GraphPoint]
    var params: [GraphParam]
    var window: GraphWindow
    /// 3D view angles in radians: turn about the z axis, and tilt above the xy plane.
    var yaw: Double
    var pitch: Double
}

/// What each element type adds to the base fields.
enum ElementContent: Equatable, Sendable {
    /// rect / ellipse / diamond / note with an optional label ('' = none).
    case shape(ShapeKind, text: String)
    /// Free text; w/h come from the text layout.
    case text(String)
    /// Freehand stroke. `points`: flat [x0, y0, x1, y1, ...] LOCAL coordinates relative to (x, y).
    /// `widths`: pen pressure / tilt, one factor of style.strokeWidth per point (count == points.count / 2),
    /// or nil for a stroke of even width. Older web clients ignore it and draw the even stroke.
    case path(points: [Double], highlighter: Bool, widths: [Double]?)
    /// Straight [sx, sy, ex, ey] or curved through the middle point [sx, sy, mx, my, ex, ey]; rotation is always 0.
    case line(points: [Double])
    /// `page`: set when the asset is a PDF (1-based).
    case image(assetId: String, page: Int?)
    case file(assetId: String, name: String, mime: String, size: Double)
    case graph(GraphContent)
}

/// The fields of an element. Value type: this is what `WBElement.with` lets you edit.
struct ElementData: Equatable, Sendable {
    var id: String
    /// Elements with the same group id are one unit for the pointer.
    var group: String?
    /// Unrotated bounding box in world units; `rotation` (radians, clockwise on screen) is about its centre.
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    var rotation: Double
    var style: Style
    /// Locked elements are out of the pointer's way (see types.ts BaseElement.locked).
    var locked: Bool
    var content: ElementContent

    init(
        id: String, group: String? = nil, x: Double, y: Double, w: Double, h: Double, rotation: Double = 0, style: Style,
        locked: Bool = false, content: ElementContent
    ) {
        self.id = id; self.group = group; self.x = x; self.y = y; self.w = w; self.h = h; self.rotation = rotation
        self.style = style; self.locked = locked; self.content = content
    }

    var type: ElementType {
        switch content {
        case .shape(let kind, _): return ElementType(rawValue: kind.rawValue)!
        case .text: return .text
        case .path: return .path
        case .line: return .line
        case .image: return .image
        case .file: return .file
        case .graph: return .graph
        }
    }

    /// Text of a shape or text element; setting it on any other type does nothing.
    var text: String? {
        get {
            switch content {
            case .shape(_, let t), .text(let t): return t
            default: return nil
            }
        }
        set {
            guard let newValue else { return }
            switch content {
            case .shape(let kind, _): content = .shape(kind, text: newValue)
            case .text: content = .text(newValue)
            default: break
            }
        }
    }

    /// Points of a path or line element; setting them on any other type does nothing.
    /// Setting a path's points to another count drops its widths (they are per point).
    var points: [Double]? {
        get {
            switch content {
            case .path(let p, _, _), .line(let p): return p
            default: return nil
            }
        }
        set {
            guard let newValue else { return }
            switch content {
            case .path(let old, let hl, let widths):
                content = .path(points: newValue, highlighter: hl, widths: old.count == newValue.count ? widths : nil)
            case .line: content = .line(points: newValue)
            default: break
            }
        }
    }

    var graph: GraphContent? {
        get { if case .graph(let g) = content { return g } else { return nil } }
        set { if let newValue, case .graph = content { content = .graph(newValue) } }
    }
}

/// An immutable element. A class so that identity (`===`) means "unchanged", as object identity does in
/// the web client: change detection and per-element caches rely on it. Never compare elements with `==`
/// to find out whether something changed on a hot path; compare identity.
final class WBElement: Sendable, Identifiable {
    let data: ElementData
    init(_ data: ElementData) { self.data = data }

    var id: String { data.id }
    var group: String? { data.group }
    var x: Double { data.x }
    var y: Double { data.y }
    var w: Double { data.w }
    var h: Double { data.h }
    var rotation: Double { data.rotation }
    var style: Style { data.style }
    var locked: Bool { data.locked }
    var content: ElementContent { data.content }
    var type: ElementType { data.type }
    /// The unrotated box.
    var box: Rect { Rect(x: data.x, y: data.y, w: data.w, h: data.h) }

    /// Text of a shape or text element, else nil.
    var text: String? { data.text }
    /// Points of a path or line element, else nil.
    var points: [Double]? { data.points }
    /// Per-point width factors of a path (pen pressure), else nil.
    var widths: [Double]? { if case .path(_, _, let w) = data.content { return w } else { return nil } }
    var isHighlighter: Bool { if case .path(_, let h, _) = data.content { return h } else { return false } }
    var shapeKind: ShapeKind? { if case .shape(let k, _) = data.content { return k } else { return nil } }
    var graph: GraphContent? { data.graph }
    /// Asset of an image or file element, else nil.
    var assetId: String? {
        switch data.content {
        case .image(let id, _): return id
        case .file(let id, _, _, _): return id
        default: return nil
        }
    }
    /// 1-based PDF page of an image element, else nil.
    var page: Int? { if case .image(_, let p) = data.content { return p } else { return nil } }

    /// A changed copy: `{ ...el, x: 1 }`.
    func with(_ change: (inout ElementData) -> Void) -> WBElement {
        var d = data
        change(&d)
        return WBElement(d)
    }
}

/// An immutable, z-ordered element list (later = on top). A class for the same reason as WBElement:
/// `===` tells whether the board changed, and the id index is built once per list.
final class ElementList: RandomAccessCollection, @unchecked Sendable {
    let items: [WBElement]
    private let lock = NSLock()
    private var index: [String: Int]?

    static let empty = ElementList([])

    init(_ items: [WBElement]) { self.items = items }

    var startIndex: Int { 0 }
    var endIndex: Int { items.count }
    subscript(i: Int) -> WBElement { items[i] }

    /// Position of each id (the first element with it wins). Built on first use, then shared.
    var byId: [String: Int] {
        lock.lock()
        defer { lock.unlock() }
        if let index { return index }
        var made = [String: Int](minimumCapacity: items.count)
        for (i, el) in items.enumerated() where made[el.id] == nil { made[el.id] = i }
        index = made
        return made
    }

    /// remote.ts shareIndex: this list has the same ids in the same places as `prev`.
    func shareIndex(from prev: ElementList) {
        prev.lock.lock()
        let known = prev.index
        prev.lock.unlock()
        guard let known else { return }
        lock.lock()
        if index == nil { index = known }
        lock.unlock()
    }

    func element(_ id: String) -> WBElement? { byId[id].map { items[$0] } }
}

enum ToolId: String, Sendable, CaseIterable {
    case select, hand, pen
    /// A pen whose strokes follow the pressure and tilt of a drawing tablet's pen.
    case pencil
    case highlighter, eraser, rect, ellipse, diamond, line, arrow, text, note
    /// Drag a highlight over a question on the board to have it solved.
    case solve
}

/// Binary payload referenced by image / file elements.
struct Asset: Sendable, Identifiable {
    let id: String
    let data: Data
    let mime: String
    let name: String
}

/// Serializable board contents (what gets autosaved and written to .qwb files).
struct DocumentData: Sendable {
    var elements: [WBElement]
    var camera: Camera?
}

/// Transient interaction visuals, drawn on top of the scene. Never persisted, never in history.
struct Overlay {
    /// Rubber-band selection rectangle (world), or nil.
    var marquee: Rect?
    /// Element being created right now (pen stroke, shape, line). Drawn above everything.
    var draft: WBElement?
    /// Eraser trail (world points, newest last), or nil.
    var eraserTrail: [Point]?
    /// Elements the eraser has touched in the current gesture; drawn faded.
    var erasing: Set<String> = []
    /// Element under the pointer while the select tool hovers, or nil.
    var hoverId: String?

    var isEmpty: Bool { marquee == nil && draft == nil && eraserTrail == nil && erasing.isEmpty && hoverId == nil }
}

/// The solve tool's highlighted region (world units).
struct SolveState: Equatable, Sendable {
    enum Phase: String, Sendable { case selecting, ready, working }
    var rect: Rect
    var phase: Phase
    /// Short progress text while 'working'.
    var message: String?
    init(rect: Rect, phase: Phase, message: String? = nil) { self.rect = rect; self.phase = phase; self.message = message }
}

/// What changed, passed to store subscribers.
enum ChangeKind: Sendable, CaseIterable {
    case elements, selection, camera, viewport, tool, prefs, theme, editing, history, overlay, mode, crop, assets, solve
    /// Derived sizes changed (math engine loaded): repaint, nothing to save.
    case measure
    /// Store.access changed.
    case access
}

/// 'edit' a board only this user edits; 'live' a shared board; 'view' a shared board this user may only look at.
enum BoardAccessMode: String, Sendable { case edit, live, view }

/// Oriented box around the current selection.
struct SelectionFrame: Equatable, Sendable {
    /// World centre.
    var cx: Double
    var cy: Double
    /// World size of the unrotated box.
    var w: Double
    var h: Double
    var rotation: Double
}

enum HandleId: String, Sendable {
    case nw, n, ne, e, se, s, sw, w, rotate
    /// Line end points / bend handle.
    case start, end, mid
}

/// Which pointer to show. The board view maps these to NSCursor (types.ts uses CSS names).
enum CursorKind: String, Sendable {
    case `default`
    case crosshair, grab, grabbing, text, move, pointer
    case eraser
    case nsResize = "ns-resize"
    case ewResize = "ew-resize"
    case neswResize = "nesw-resize"
    case nwseResize = "nwse-resize"
}

struct Handle: Equatable, Sendable {
    var id: HandleId
    /// Screen position of the handle centre.
    var x: Double
    var y: Double
    var cursor: CursorKind
}

enum ToastKind: Sendable { case info, error }
enum AppMode: Sendable { case board, export }
