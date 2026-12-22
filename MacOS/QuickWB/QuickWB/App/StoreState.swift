import Foundation
import Observation

/// What the interface needs to know about the selection. The style panel, the menus and the context menu decide
/// from it which controls to show (needsFor of src/ui/stylepanel.ts).
struct SelectionSummary: Equatable, Sendable {
    var count = 0
    var types: Set<ElementType> = []
    /// Id of the only selected element.
    var onlyId: String?
    /// Of the selected elements.
    var locked = 0
    var grouped = 0
    /// A shape with a label (font controls apply).
    var hasLabel = false
    /// Pen strokes that are not highlighter (Turn handwriting into LaTeX).
    var hasPenStroke = false
    /// Every one is a highlighter stroke: the "ink" swatch means "default yellow".
    var highlighterOnly = false

    var isEmpty: Bool { count == 0 }
    /// More than one unlocked element.
    var canGroup: Bool { count - locked > 1 }
    var canUngroup: Bool { grouped > 0 }

    init() {}

    init(_ elements: [WBElement]) {
        count = elements.count
        onlyId = count == 1 ? elements[0].id : nil
        highlighterOnly = count > 0
        for el in elements {
            types.insert(el.type)
            if el.locked { locked += 1 }
            if el.group != nil { grouped += 1 }
            if el.shapeKind != nil, el.text?.isEmpty == false { hasLabel = true }
            let highlighter = el.type == .path && el.isHighlighter
            if el.type == .path, !highlighter { hasPenStroke = true }
            if !highlighter { highlighterOnly = false }
        }
    }
}

/// The part of the Store that SwiftUI views read. Each property changes only when its ChangeKind fired and the
/// value is another one, so a stroke or a drag redraws no chrome that does not show it.
@MainActor @Observable final class StoreState {
    private(set) var tool: ToolId
    private(set) var toolLocked: Bool
    /// Defaults for new elements, in screen points.
    private(set) var prefs: Style
    /// What the style panel shows: the selection's style, else `prefs`; in screen points.
    private(set) var style: Style
    private(set) var theme: ThemeName
    private(set) var access: BoardAccessMode
    private(set) var mode: AppMode
    private(set) var crop: Rect?
    private(set) var solve: SolveState?
    private(set) var editingId: String?
    private(set) var canUndo: Bool
    private(set) var canRedo: Bool
    private(set) var zoom: Double
    /// "100%" (CameraMath.formatZoom).
    private(set) var zoomText: String
    private(set) var elementCount: Int
    private(set) var selection: SelectionSummary
    /// Something is being drawn right now (Overlay.draft).
    private(set) var drafting: Bool

    var isEmpty: Bool { elementCount == 0 }
    /// Nothing on the board may be changed here.
    var readOnly: Bool { access == .view }
    /// "Pick a tool to draw, or drop files here" (src/ui/emptyhint.ts).
    var showsEmptyHint: Bool { isEmpty && !drafting && editingId == nil && mode != .export }

    @ObservationIgnored private let store: Store
    @ObservationIgnored private var unsubscribe: (@MainActor () -> Void)?

    init(_ store: Store) {
        self.store = store
        tool = store.tool
        toolLocked = store.toolLocked
        prefs = store.prefs
        style = BoardActions.currentStyle(store)
        theme = store.theme
        access = store.access
        mode = store.mode
        crop = store.crop
        solve = store.solve
        editingId = store.editingId
        canUndo = store.canUndo
        canRedo = store.canRedo
        zoom = store.camera.z
        zoomText = CameraMath.formatZoom(store.camera.z)
        elementCount = store.elements.count
        selection = SelectionSummary(store.selectedElements())
        drafting = store.overlay.draft != nil
        unsubscribe = store.subscribe { [weak self] changed in self?.update(changed) }
    }

    /// Stops following the store (the board was left).
    func stop() {
        unsubscribe?()
        unsubscribe = nil
    }

    /// Some element is locked ("Unlock all"). Looked up when asked, not observed: for menus, which are built when
    /// they open.
    var anyLocked: Bool { store.elements.contains { $0.locked } }
    var anyUnlocked: Bool { store.elements.contains { !$0.locked } }

    private func update(_ changed: Set<ChangeKind>) {
        if changed.contains(.tool) {
            set(\.tool, store.tool)
            set(\.toolLocked, store.toolLocked)
        }
        if changed.contains(.prefs) { set(\.prefs, store.prefs) }
        if changed.contains(.theme) { set(\.theme, store.theme) }
        if changed.contains(.access) { set(\.access, store.access) }
        if changed.contains(.mode) { set(\.mode, store.mode) }
        if changed.contains(.crop) { set(\.crop, store.crop) }
        if changed.contains(.solve) { set(\.solve, store.solve) }
        if changed.contains(.editing) { set(\.editingId, store.editingId) }
        if changed.contains(.overlay) { set(\.drafting, store.overlay.draft != nil) }
        if changed.contains(.history) || changed.contains(.elements) {
            set(\.canUndo, store.canUndo)
            set(\.canRedo, store.canRedo)
        }
        let zoomed = changed.contains(.camera) && store.camera.z != zoom
        if zoomed {
            set(\.zoom, store.camera.z)
            set(\.zoomText, CameraMath.formatZoom(store.camera.z))
        }
        if changed.contains(.elements) { set(\.elementCount, store.elements.count) }
        // Selected elements change on every step of a drag: looking at them is cheap, redrawing the panel is not.
        if changed.contains(.elements) || changed.contains(.selection) { set(\.selection, SelectionSummary(store.selectedElements())) }
        if zoomed || !changed.isDisjoint(with: [.elements, .selection, .prefs]) { set(\.style, BoardActions.currentStyle(store)) }
    }

    private func set<T: Equatable>(_ key: ReferenceWritableKeyPath<StoreState, T>, _ value: T) {
        if self[keyPath: key] != value { self[keyPath: key] = value }
    }
}
