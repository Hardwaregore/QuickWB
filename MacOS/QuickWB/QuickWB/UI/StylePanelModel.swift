import Foundation
import Observation

/// Which sections the style panel shows (`Needs` of src/ui/stylepanel.ts).
struct StyleNeeds: Equatable, Sendable {
    var stroke = false
    var fill = false
    var width = false
    var dash = false
    /// Rects, diamonds and notes: the corner radius slider.
    var radius = false
    var arrows = false
    var font = false
    /// A text box, or the text tool: offer equation mode.
    var equation = false
    /// Only highlighter strokes: the "ink" swatch means "default yellow".
    var highlighterOnly = false
    var layers = false
}

/// What the style panel shows. Equal content redraws nothing, so a drag or a pan leaves the panel alone.
struct StyleContent: Equatable, Sendable {
    /// Something that several selected elements may have different values for.
    enum Property: Sendable, CaseIterable { case stroke, fill, width, dash, radius, arrowStart, arrowEnd, fontSize, fontFamily, textAlign, opacity }

    var needs: StyleNeeds
    var stroke: Color
    var fill: Color
    /// Index of the preset within 10 % of the value; nil: none of them.
    var width: Int?
    var dash: Dash
    /// Percent of the shorter side, 0...50.
    var radius: Int
    var arrowStart: ArrowHead
    var arrowEnd: ArrowHead
    var fontSize: Int?
    var fontFamily: FontFamily
    var textAlign: TextAlign
    /// Percent.
    var opacity: Int
    var mixed: Set<Property> = []
    /// "Group": more than one unlocked element that are not already one group.
    var offersGroup = false
    var offersUngroup = false
    /// Pen strokes are selected and can be turned into LaTeX here: that button takes the place of Lock.
    var turnsHandwriting = false

    func isMixed(_ property: Property) -> Bool { mixed.contains(property) }
}

@MainActor enum StylePanel {
    static func needsFor(_ store: Store) -> StyleNeeds? {
        // Nothing to style on a view-only board.
        if store.mode == .export || store.readOnly { return nil }
        var n = StyleNeeds()
        if let id = store.editingId {
            guard let el = store.getElement(id) else { return nil }
            add(elementNeeds(el), to: &n)
            n.font = true // also for a label that is still empty
            return n
        }
        let selected = store.selectedElements()
        // A single graph has its own panel (Board/Editors), which carries the layer actions.
        if selected.count == 1, selected[0].type == .graph, !selected[0].locked { return nil }
        if !selected.isEmpty {
            n.layers = true
            for el in selected { add(elementNeeds(el), to: &n) }
            n.highlighterOnly = selected.allSatisfy(\.isHighlighter)
            return n
        }
        return toolNeeds(store.tool)
    }

    private static func add(_ more: StyleNeeds, to n: inout StyleNeeds) {
        n.stroke = n.stroke || more.stroke
        n.fill = n.fill || more.fill
        n.width = n.width || more.width
        n.dash = n.dash || more.dash
        n.radius = n.radius || more.radius
        n.arrows = n.arrows || more.arrows
        n.font = n.font || more.font
        n.equation = n.equation || more.equation
    }

    static func elementNeeds(_ el: WBElement) -> StyleNeeds {
        switch el.type {
        case .rect, .ellipse, .diamond:
            return StyleNeeds(stroke: true, fill: true, width: true, dash: true, radius: el.type != .ellipse, font: el.text?.isEmpty == false)
        case .note: return StyleNeeds(fill: true, radius: true, font: true)
        case .text: return StyleNeeds(stroke: true, font: true, equation: true)
        case .path: return StyleNeeds(stroke: true, width: true)
        case .line: return StyleNeeds(stroke: true, width: true, dash: true, arrows: true)
        case .image, .file, .graph: return StyleNeeds()
        }
    }

    /// nil when the tool does not create styled elements.
    static func toolNeeds(_ tool: ToolId) -> StyleNeeds? {
        switch tool {
        case .pen, .pencil: return StyleNeeds(stroke: true, width: true)
        case .highlighter: return StyleNeeds(stroke: true, width: true, highlighterOnly: true)
        case .rect, .ellipse, .diamond: return StyleNeeds(stroke: true, fill: true, width: true, dash: true, radius: tool != .ellipse)
        case .line: return StyleNeeds(stroke: true, width: true, dash: true)
        case .arrow: return StyleNeeds(stroke: true, width: true, dash: true, arrows: true)
        case .text: return StyleNeeds(stroke: true, font: true, equation: true)
        case .note: return StyleNeeds(fill: true, radius: true, font: true)
        case .select, .hand, .eraser, .solve: return nil
        }
    }

    /// Index of the preset within 10 % of `value`, or nil.
    static func presetIndex(_ presets: [Double], _ value: Double) -> Int? {
        guard value.isFinite, value > 0 else { return nil }
        return presets.firstIndex { abs(value - $0) <= $0 * 0.1 }
    }

    static func percent(_ share: Double, _ max: Double = 1) -> Int { Int((Swift.max(0, min(max, share.isFinite ? share : max)) * 100).rounded()) }

    /// The corner radius share shown: the first selected shape that takes one, else what the tool will draw.
    static func shownCornerShare(_ store: Store) -> Double {
        if let el = store.selectedElements().first(where: { Corners.takesCornerRadius($0.type) }) { return Corners.cornerShare(el) }
        if let picked = Corners.cornerRadiusValue(store.prefs.cornerRadius) { return picked }
        return Corners.takesCornerRadius(store.tool) ? ShapeKind(rawValue: store.tool.rawValue).map(Corners.defaultCornerShare) ?? 0 : 0
    }

    /// What to show now; nil hides the panel. The web shows the first selected element's style; here each value is
    /// that of the first element that has it (a photo selected with a line has no dash of its own), and values that
    /// differ between the selected elements are marked as mixed.
    static func content(_ store: Store) -> StyleContent? {
        guard let needs = needsFor(store) else { return nil }
        let base = BoardActions.currentStyle(store)
        var out = StyleContent(
            needs: needs, stroke: base.stroke, fill: base.fill, width: presetIndex(Constants.strokeWidths, base.strokeWidth), dash: base.dash,
            radius: needs.radius ? percent(shownCornerShare(store), Corners.maxCornerRadius) : 0, arrowStart: base.arrowStart, arrowEnd: base.arrowEnd,
            fontSize: presetIndex(Constants.fontSizes, base.fontSize), fontFamily: base.fontFamily, textAlign: base.textAlign, opacity: percent(base.opacity))
        let selected = store.selectedElements()
        if store.editingId == nil, selected.count > 1 {
            let z = store.camera.z
            let has = selected.map { (el: $0, needs: elementNeeds($0)) }
            func look<T: Equatable>(_ property: StyleContent.Property, _ key: WritableKeyPath<StyleContent, T>, _ takes: (StyleNeeds) -> Bool, _ value: (WBElement) -> T) {
                var first: T?
                for one in has where takes(one.needs) {
                    let v = value(one.el)
                    if let first { if first != v { out.mixed.insert(property); return } } else { first = v; out[keyPath: key] = v }
                }
            }
            look(.stroke, \.stroke, \.stroke) { el in
                // An "ink" highlighter is drawn yellow.
                el.isHighlighter && el.style.stroke == "ink" ? Constants.highlighterDefaultColor : el.style.stroke.lowercased()
            }
            look(.fill, \.fill, \.fill) { $0.style.fill.lowercased() }
            look(.width, \.width, \.width) { presetIndex(Constants.strokeWidths, $0.style.strokeWidth * z / ($0.isHighlighter ? 5 : 1)) }
            look(.dash, \.dash, \.dash) { $0.style.dash }
            look(.radius, \.radius, \.radius) { percent(Corners.cornerShare($0), Corners.maxCornerRadius) }
            look(.arrowStart, \.arrowStart, \.arrows) { $0.style.arrowStart }
            look(.arrowEnd, \.arrowEnd, \.arrows) { $0.style.arrowEnd }
            look(.fontSize, \.fontSize, \.font) { presetIndex(Constants.fontSizes, $0.style.fontSize * z) }
            look(.fontFamily, \.fontFamily, \.font) { $0.style.fontFamily }
            look(.textAlign, \.textAlign, \.font) { $0.style.textAlign }
            look(.opacity, \.opacity, { _ in true }) { percent($0.style.opacity) }
        }
        if needs.layers {
            let group = selected[0].group
            out.offersGroup = selected.filter { !$0.locked }.count > 1 && !(group != nil && selected.allSatisfy { $0.group == group })
            out.offersUngroup = selected.contains { $0.group != nil }
        }
        return out
    }

    // MARK: names

    static func colorName(_ color: Color, stroke: Bool) -> String {
        if stroke, color == Constants.highlighterDefaultColor { return "Yellow" }
        return names[color.lowercased()] ?? color
    }

    private static let names = [
        "ink": "Ink", "transparent": "None", "#868e96": "Grey", "#e03131": "Red", "#f08c00": "Orange", "#2f9e44": "Green", "#1971c2": "Blue",
        "#9c36b5": "Violet", "#ffc9c9": "Light red", "#ffd8a8": "Light orange", "#ffec99": "Light yellow", "#b2f2bb": "Light green",
        "#a5d8ff": "Light blue", "#d0bfff": "Light violet", "#e9ecef": "Light grey",
    ]

    /// "#rrggbb" or "#rrggbbaa".
    static func isHex(_ value: String) -> Bool {
        (value.utf8.count == 7 || value.utf8.count == 9) && value.hasPrefix("#") && value.dropFirst().allSatisfy { $0.isASCII && $0.isHexDigit }
    }

    /// The preset colours of a section, and the value to compare with them.
    static func swatches(stroke: Bool, _ content: StyleContent) -> (colors: [Color], value: Color) {
        guard stroke else { return (Constants.fillColors, content.fill) }
        guard content.needs.highlighterOnly else { return (Constants.strokeColors, content.stroke) }
        let yellow = Constants.highlighterDefaultColor
        return (Constants.strokeColors.map { $0 == "ink" ? yellow : $0 }, content.stroke == "ink" ? yellow : content.stroke)
    }
}

/// Follows the store for the style panel, and turns what its sliders and the colour panel do into one undo step each.
@MainActor @Observable final class StylePanelModel {
    private(set) var content: StyleContent?
    /// Where the text being edited is on the board, for the card to keep clear of it.
    private(set) var editedText: Rect?
    /// The control that has the keyboard while text is edited (StylePanelKeys).
    var keyControl: StyleControl?

    @ObservationIgnored unowned let app: BoardApp
    @ObservationIgnored private var unsubscribe: (@MainActor () -> Void)?
    @ObservationIgnored private var queued = false

    init(_ app: BoardApp) {
        self.app = app
        refresh()
        unsubscribe = app.store.subscribe { [weak self] changed in
            if !changed.isDisjoint(with: [.elements, .selection, .prefs, .tool, .mode, .access, .editing, .camera]) { self?.schedule() }
        }
    }

    /// Once the whole action is through: setStyle changes the defaults first and the elements after that.
    private func schedule() {
        if queued { return }
        queued = true
        // (The board may have been left by then.)
        DispatchQueue.main.async { [weak self, weak app] in if app != nil { self?.refresh() } }
    }

    func refresh() {
        queued = false
        let store = app.store
        var next = StylePanel.content(store)
        if next?.needs.layers == true { next?.turnsHandwriting = turnsHandwriting() }
        if next != content { content = next }
        if store.editingId == nil, keyControl != nil { keyControl = nil }
        let text = store.editingId.flatMap(store.getElement).map { CameraMath.worldRectToScreen(store.camera, Elements.elementAABB($0)) }
        if text != editedText { editedText = text }
        ColorPicker.shared.follow(self)
    }

    /// Something that decides whether handwriting can be read (signed in, a key, the board's tools) is being followed.
    @ObservationIgnored private var follows = false

    private func turnsHandwriting() -> Bool {
        guard app.store.selectedElements().contains(where: Handwriting.isPenStroke) else { return false }
        if follows { return app.actions.handwritingUnavailable() == nil }
        follows = true
        return withObservationTracking {
            app.actions.handwritingUnavailable() == nil
        } onChange: { [weak self] in
            DispatchQueue.main.async {
                self?.follows = false
                self?.schedule()
            }
        }
    }

    // MARK: sliders

    enum Slider: Equatable { case opacity, radius }

    @ObservationIgnored private(set) var dragging: Slider?
    @ObservationIgnored private var start = 0
    @ObservationIgnored private var last: Int?

    private func patch(_ slider: Slider, _ percent: Int) -> StylePatch {
        slider == .opacity ? StylePatch(opacity: Double(max(0, min(100, percent))) / 100) : StylePatch(cornerRadius: Double(max(0, min(50, percent))) / 100)
    }

    /// The knob was grabbed. The changes that follow are a preview until `endDrag`.
    func beginDrag(_ slider: Slider) {
        dragging = slider
        start = (slider == .opacity ? content?.opacity : content?.radius) ?? 0
        if content?.isMixed(slider == .opacity ? .opacity : .radius) == true { start = -1 }
        last = nil
    }

    /// A new value: part of a drag, or one step from the keyboard or VoiceOver.
    func slide(_ slider: Slider, _ percent: Int) {
        guard dragging == slider else { return app.actions.setStyle(patch(slider, percent)) }
        if percent == last { return }
        last = percent
        // The editing session commits (or rolls back) everything at its end.
        app.actions.setStyle(patch(slider, percent), preview: app.store.editingId == nil)
    }

    /// One undo step for the whole drag; none when it ended where it began.
    func endDrag() {
        guard let slider = dragging else { return }
        dragging = nil
        guard let last, app.store.editingId == nil else { return }
        if last == start { app.store.rollback() } else { app.actions.setStyle(patch(slider, last)) }
    }

    // MARK: colours

    func pick(_ color: Color, stroke: Bool, preview: Bool = false) {
        app.actions.setStyle(stroke ? StylePatch(stroke: color) : StylePatch(fill: color), preview: preview)
    }

    /// The colour panel of macOS, for a colour of one's own.
    func openColorPanel(stroke: Bool) { ColorPicker.shared.open(self, stroke: stroke) }

    /// The colour the colour panel starts from.
    func shownColor(stroke: Bool) -> Color? {
        guard let content, stroke ? content.needs.stroke : content.needs.fill else { return nil }
        return StylePanel.swatches(stroke: stroke, content).value
    }
}
