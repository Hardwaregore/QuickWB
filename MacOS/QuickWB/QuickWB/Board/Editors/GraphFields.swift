import AppKit
import SwiftUI

/// The views are told things while SwiftUI is updating them; it must not hear of them until it is done.
@MainActor private func later(_ body: @escaping @MainActor () -> Void) { DispatchQueue.main.async(execute: body) }

/// A text field bound to the graph: it shows `text` (unless something is being typed) and gives `write` what was
/// entered. Return enters it, leaving the field too, Escape takes the entry back.
struct GraphTextField: NSViewRepresentable {
    let focus: GraphFocus
    let stop: GraphFocus.Stop
    let label: String
    var placeholder = ""
    /// Longest entry, in UTF-16 units.
    var limit = 200
    let text: String
    @Binding var focused: Bool
    /// Asked when typing begins: what to do with the entry, for the graph and the expression it was begun for.
    let writer: () -> (String) -> Void

    func makeNSView(context: Context) -> GraphFieldView { GraphFieldView(focus, stop) }
    func updateNSView(_ view: GraphFieldView, context: Context) {
        view.onFocus = { on in later { if focused != on { focused = on } } }
        view.writer = writer
        view.limit = limit
        view.placeholderString = placeholder
        view.setAccessibilityLabel(label)
        view.show(text)
    }
    static func dismantleNSView(_ view: GraphFieldView, coordinator: ()) { view.gone() }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: GraphFieldView, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 80, height: nsView.intrinsicContentSize.height)
    }
}

final class GraphFieldView: NSTextField, NSTextFieldDelegate, GraphFocus.Field {
    let stop: GraphFocus.Stop
    private let focus: GraphFocus
    var onFocus: (Bool) -> Void = { _ in }
    var writer: () -> (String) -> Void = { { _ in } }
    var limit = 200
    /// What the graph says.
    private var shown = ""
    private var write: ((String) -> Void)?

    init(_ focus: GraphFocus, _ stop: GraphFocus.Stop, mono: Bool = false) {
        self.focus = focus
        self.stop = stop
        super.init(frame: .zero)
        isBezeled = false
        isBordered = false
        drawsBackground = false
        focusRingType = .none
        usesSingleLineMode = true
        cell?.isScrollable = true
        cell?.wraps = false
        lineBreakMode = .byClipping
        font = mono ? .monospacedSystemFont(ofSize: 12, weight: .regular) : .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        textColor = Theme.nsColor(\.ink)
        delegate = self
        focus.add(self)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: 16) }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { focus.add(self) }
    }

    func show(_ text: String) {
        shown = text
        if write == nil, stringValue != text { stringValue = text }
    }

    override func becomeFirstResponder() -> Bool {
        guard super.becomeFirstResponder() else { return false }
        if focus.active !== self { focus.active?.take() }
        focus.active = self
        onFocus(true)
        if let editor = currentEditor() as? NSTextView {
            editor.isContinuousSpellCheckingEnabled = false
            editor.isGrammarCheckingEnabled = false
            editor.isAutomaticSpellingCorrectionEnabled = false
            editor.isAutomaticQuoteSubstitutionEnabled = false
            editor.isAutomaticDashSubstitutionEnabled = false
            editor.isAutomaticTextReplacementEnabled = false
            editor.inlinePredictionType = .no
            editor.insertionPointColor = Theme.nsColor(\.ink)
        }
        return true
    }

    func take() {
        guard let write else { return }
        self.write = nil
        write(stringValue)
    }

    func gone() {
        if let write {
            let text = stringValue
            self.write = nil
            later { write(text) }
        }
        focus.remove(self)
    }

    func controlTextDidChange(_ note: Notification) {
        if write == nil { write = writer() }
        if stringValue.utf16.count > limit, (currentEditor() as? NSTextView)?.hasMarkedText() != true { stringValue = GraphEditorModel.cut(stringValue, limit) }
    }

    func controlTextDidEndEditing(_ note: Notification) {
        take()
        if focus.active === self { focus.active = nil }
        onFocus(false)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(insertNewline(_:)):
            take()
            return true
        case #selector(cancelOperation(_:)):
            write = nil
            stringValue = shown
            window?.makeFirstResponder(focus.app?.canvasView)
            return true
        case #selector(insertTab(_:)): return focus.next(after: stop, backwards: false)
        case #selector(insertBacktab(_:)): return focus.next(after: stop, backwards: true)
        default: return false
        }
    }
}

/// One expression, typeset. Pressed or tabbed to, the math field of equation mode takes its place; where that can not
/// be loaded a plain field with the text the graph reads (`y = sin(x)`).
struct GraphExpression: NSViewRepresentable {
    let focus: GraphFocus
    let stage: GraphFieldStage
    let index: Int
    let line: String
    let theme: ThemeName
    let error: String?
    /// In the space of the card; `body`: the part of the card that scrolls.
    let frame: CGRect
    let body_: CGRect
    @Binding var focused: Bool
    @Binding var height: CGFloat
    let writer: () -> (String) -> Void

    func makeNSView(context: Context) -> GraphExpressionView { GraphExpressionView(focus, stage, index) }
    func updateNSView(_ view: GraphExpressionView, context: Context) {
        view.onFocus = { on in later { if focused != on { focused = on } } }
        view.onHeight = { h in later { if abs(height - h) > 0.5 { height = h } } }
        view.writer = writer
        view.error = error
        view.place(frame, body_)
        view.show(line, theme)
    }
    static func dismantleNSView(_ view: GraphExpressionView, coordinator: ()) { view.gone() }
}

final class GraphExpressionView: NSView, GraphFocus.Field {
    static let fontPx = 16.0
    static let minHeight = 34.0

    let stop: GraphFocus.Stop
    private let index: Int
    private let focus: GraphFocus
    private let stage: GraphFieldStage
    var onFocus: (Bool) -> Void = { _ in }
    var onHeight: (CGFloat) -> Void = { _ in }
    var writer: () -> (String) -> Void = { { _ in } }
    var error: String? { didSet { if error != oldValue { setAccessibilityHelp(error) } } }

    private enum State { case shown, opening, math, plain }
    private var state = State.shown { didSet { needsDisplay = true } }
    /// What the graph says, and what of it is on show: `tex` stands for `shown`, as the user typed it.
    private var line = ""
    private var shown: String?
    private(set) var tex = ""
    /// What the line was before something was entered here: the panel may still say so for a moment.
    private var superseded: String?
    private var theme = ThemeName.light
    private var write: ((String) -> Void)?
    /// What the math field held when the user came, or when it was last taken.
    private var initial: String?
    private var plain: GraphFieldView?
    private var place = (frame: CGRect.zero, body: CGRect.zero)
    /// Where the row was when the field came: that is where it is on its page.
    private var origin = CGPoint.zero
    private var graphic: MathGraphic?
    private var stopReady: (() -> Void)?

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { state == .shown }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    init(_ focus: GraphFocus, _ stage: GraphFieldStage, _ index: Int) {
        self.focus = focus
        self.stage = stage
        self.index = index
        stop = .expr(index)
        super.init(frame: .zero)
        clipsToBounds = true
        setAccessibilityElement(true)
        setAccessibilityRole(.textField)
        setAccessibilityLabel("Expression \(index + 1)")
        focus.add(self)
        MathEngine.preload()
        stopReady = MathEngine.onMathReady { [weak self] in self?.typeset() }
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private var used: EquationField?
    private var field: EquationField? { used ?? focus.app?.equationField }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil, state == .shown { focus.add(self) }
    }

    // MARK: Showing it

    func show(_ line: String, _ theme: ThemeName) {
        self.line = line
        setAccessibilityValue(line)
        plain?.show(line)
        // What was typed stays as it is, in the user's own LaTeX; only another change to the curve replaces it.
        if line == superseded { return themed(theme) }
        superseded = nil
        if line != shown, write == nil, state != .math, state != .opening {
            shown = line
            tex = GraphTex.lineToTex(line) ?? line
            typeset()
        }
        themed(theme)
    }

    private func themed(_ theme: ThemeName) {
        if theme == self.theme { return }
        self.theme = theme
        needsDisplay = true
        if state == .math { layoutField() }
    }

    private func typeset() {
        graphic = tex.isEmpty ? nil : MathEngine.typeset(tex.replacingOccurrences(of: "\\placeholder{}", with: "\\square "), true)?.graphic
        needsDisplay = true
        measure()
    }

    private func measure() {
        var h = Self.minHeight
        if state == .math, let box = field?.box, box.height > 0 { h = max(h, box.height) }
        else if let graphic { h = max(h, ((graphic.ascent + graphic.descent) * Self.fontPx / 1000 + 8).rounded(.up)) }
        onHeight(h)
    }

    override func draw(_ dirty: NSRect) {
        guard state == .shown || state == .opening, let cg = NSGraphicsContext.current?.cgContext else { return }
        if let graphic {
            let k = Self.fontPx / 1000
            cg.translateBy(x: 8, y: (bounds.height - (graphic.ascent + graphic.descent) * k) / 2 + graphic.ascent * k)
            cg.scaleBy(x: k, y: k)
            MathDraw.drawGraphic(cg, graphic, ThemeColors.of(theme).ink)
            return
        }
        // Before the typesetter is there, and what it can not read; and what to type into an empty one.
        let text = NSAttributedString(string: line.isEmpty ? "y = sin(x)" : line, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular), .foregroundColor: Theme.nsColor(line.isEmpty ? \.ink3 : \.ink),
        ])
        if state == .opening && line.isEmpty { return }
        text.draw(at: NSPoint(x: 8, y: (bounds.height - text.size().height) / 2))
    }

    // MARK: Typing

    override func mouseDown(with event: NSEvent) { takeKeys(at: convert(event.locationInWindow, from: nil)) }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .iBeam) }
    override func accessibilityPerformPress() -> Bool {
        takeKeys()
        return true
    }
    /// Reached by the system's own ways (Full Keyboard Access, VoiceOver).
    override func becomeFirstResponder() -> Bool {
        DispatchQueue.main.async { [weak self] in if let self, self.window?.firstResponder === self { self.takeKeys() } }
        return true
    }

    func takeKeys() { takeKeys(at: nil) }

    /// The math field takes the place of the picture; it has the keyboard at once.
    private func takeKeys(at point: CGPoint?) {
        guard let field, window != nil else { return }
        switch state {
        case .math, .opening: return field.focus(at: point.map(onPage))
        case .plain: return plain?.takeKeys() ?? ()
        case .shown: break
        }
        // Until its page is there, a plain field.
        guard field.loaded else {
            field.load()
            return showPlain()
        }
        if focus.active !== self { focus.active?.take() }
        state = .opening
        used = field
        origin = place.frame.origin
        field.open(tex, label: "Expression \(index + 1)", row: true, place: fieldPlace, onEvent: { [weak self] in self?.event($0) }) { [weak self] in
            guard let self, self.state == .opening else { return }
            self.state = .math
            field.view.alphaValue = 1
            self.layoutField()
            self.measure()
        }
        stage.show(field)
        layoutField()
        field.view.alphaValue = 0
        focus.active = self
        onFocus(true)
        field.focus(at: point.map(onPage))
    }

    private func onPage(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x + origin.x, y: p.y + origin.y) }

    /// The page is as large as the stage and stays where it was when the field came; scrolling moves the page.
    private var fieldPlace: EquationField.Place { .init(origin: origin, width: place.frame.width, fontSize: Self.fontPx, color: ThemeColors.of(theme).ink) }

    func place(_ frame: CGRect, _ body: CGRect) {
        guard place.frame != frame || place.body != body else { return }
        place = (frame, body)
        if state == .math || state == .opening { layoutField() }
    }

    private func layoutField() {
        guard let field else { return }
        field.applyTheme()
        field.place(fieldPlace)
        // The list of commands hangs out of the row.
        stage.layout(field, place.frame, clip: place.body, origin: origin, list: state == .math && field.latex ? field.popover : nil)
        field.view.web.board = enclosingScrollView
    }

    private func event(_ event: EquationField.Event) {
        guard state == .math || state == .opening, let field else { return }
        switch event {
        case .input: if write == nil { write = writer() }
        case .state:
            // Of a half-typed \command there is no other word.
            if let initial { if write == nil, field.final != initial { write = writer() } } else { initial = field.final }
            layoutField()
            measure()
        case .commit, .done: take()
        case .revert:
            write = nil
            initial = nil
            tex = GraphTex.lineToTex(line) ?? line
            shown = line
            field.setValue(tex)
            window?.makeFirstResponder(focus.app?.canvasView)
        case .tab(let backwards): _ = focus.next(after: stop, backwards: backwards)
        case .blur: DispatchQueue.main.async { [weak self] in self?.blurred() }
        case .lost: close()
        }
    }

    private func blurred() {
        if field?.hasFocus != true { close() }
    }

    /// The keyboard has gone elsewhere: enter what was typed, show it typeset.
    private func close() {
        guard state == .math || state == .opening, let field else { return }
        take()
        initial = nil
        state = .shown
        if focus.active === self { focus.active = nil }
        field.close()
        stage.hide(field)
        used = nil
        onFocus(false)
        show(line, theme)
        typeset()
    }

    func take() {
        if let plain { return plain.take() }
        guard let write, let field else { return }
        self.write = nil
        tex = field.final
        initial = tex
        write(GraphModel.plainMath(tex))
        // It stands for what the graph now says.
        guard let ref = focus.app?.graphEditor?.curveRef(index) else { return }
        let now = GraphModel.curveToLine(ref.curve)
        superseded = now == line ? nil : line
        shown = now
    }

    /// The page of the math field is not there yet, or can not be had.
    private func showPlain() {
        let field = GraphFieldView(focus, stop, mono: true)
        field.limit = Serialize.graphLimits.exprChars
        field.placeholderString = "y = sin(x)"
        field.setAccessibilityLabel("Expression \(index + 1)")
        field.writer = { [weak self] in self?.writer() ?? { _ in } }
        field.onFocus = { [weak self] on in
            self?.onFocus(on)
            if !on { DispatchQueue.main.async { self?.hidePlain() } }
        }
        field.show(line)
        field.frame = NSRect(x: 6, y: (bounds.height - 16) / 2, width: bounds.width - 12, height: 16)
        field.autoresizingMask = [.width, .minYMargin, .maxYMargin]
        addSubview(field)
        plain = field
        state = .plain
        window?.makeFirstResponder(field)
        field.currentEditor()?.selectedRange = NSRange(location: line.utf16.count, length: 0)
    }

    private func hidePlain() {
        guard let plain, plain.currentEditor() == nil else { return }
        self.plain = nil
        plain.gone()
        plain.removeFromSuperview()
        state = .shown
        focus.add(self)
        shown = nil
        show(line, theme)
    }

    func gone() {
        if let write, let field, plain == nil {
            let text = GraphModel.plainMath(field.final)
            self.write = nil
            later { write(text) }
        }
        close()
        plain?.gone()
        focus.remove(self)
        stopReady?()
        stopReady = nil
    }
}

/// Lies over the whole card (and a little below it, for the list of commands): the web view of the math field is put
/// here, over its row, and not into the row, where the scroll view would cut the list off.
final class GraphFieldStage: NSView {
    /// How far it hangs out of the card.
    static let below: CGFloat = 220
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }

    fileprivate func show(_ field: EquationField) {
        if field.view.superview !== self { addSubview(field.view) }
        field.view.isHidden = false
    }

    fileprivate func hide(_ field: EquationField) {
        guard field.view.superview === self else { return }
        field.view.removeFromSuperview()
        field.view.web.autoresizingMask = [.width, .height]
    }

    /// `frame`: the row; `clip`: the part of the card that shows rows; `origin`: the row on its page; `list`: MathLive's
    /// list of commands, on the page.
    fileprivate func layout(_ field: EquationField, _ frame: CGRect, clip: CGRect, origin: CGPoint, list: CGRect?) {
        guard field.view.superview === self else { return }
        let page = CGRect(x: frame.minX - origin.x, y: frame.minY - origin.y, width: bounds.width, height: bounds.height)
        let row = CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: max(frame.height, field.box.height))
        var seen = clip.isEmpty ? row : row.intersection(clip)
        if seen.isNull { seen = CGRect(x: row.minX, y: row.minY, width: row.width, height: 0) }
        let shown = list?.offsetBy(dx: page.minX, dy: page.minY)
        // With room for its arrow and shadow.
        if let shown { seen = seen.union(shown.insetBy(dx: -30, dy: -30)) }
        field.view.web.autoresizingMask = []
        field.view.frame = seen
        field.view.web.frame = page.offsetBy(dx: -seen.minX, dy: -seen.minY)
        field.view.targets = [row, shown].compactMap { $0 }.map { CGPath(rect: $0.offsetBy(dx: -seen.minX, dy: -seen.minY), transform: nil) }
    }
}

struct GraphFieldStageView: NSViewRepresentable {
    let stage: GraphFieldStage
    func makeNSView(context: Context) -> GraphFieldStage { stage }
    func updateNSView(_ view: GraphFieldStage, context: Context) {}
}

/// The slider of a name: a whole drag is one undo step.
struct GraphSlider: NSViewRepresentable {
    let focus: GraphFocus
    let param: GraphParam
    let onChange: (Double) -> Void
    let onEnd: () -> Void

    func makeNSView(context: Context) -> GraphSliderView { GraphSliderView(focus, .slider(param.name)) }
    func updateNSView(_ slider: GraphSliderView, context: Context) {
        slider.onChange = onChange
        slider.onEnd = onEnd
        slider.show(param)
    }
    static func dismantleNSView(_ view: GraphSliderView, coordinator: ()) { view.gone() }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: GraphSliderView, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 120, height: nsView.fittingSize.height)
    }
}

final class GraphSliderView: NSSlider, GraphFocus.Field {
    let stop: GraphFocus.Stop
    private let focus: GraphFocus
    var onChange: (Double) -> Void = { _ in }
    var onEnd: () -> Void = {}
    private(set) var dragging = false
    private var step = 0.0

    init(_ focus: GraphFocus, _ stop: GraphFocus.Stop) {
        self.focus = focus
        self.stop = stop
        super.init(frame: .zero)
        controlSize = .small
        isContinuous = true
        target = self
        action = #selector(moved)
        trackFillColor = Theme.nsColor(\.ink2)
        setContentHuggingPriority(.defaultLow, for: .horizontal)
        focus.add(self)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(_ p: GraphParam) {
        step = p.step
        minValue = p.min
        maxValue = p.max
        // While it is dragged the knob is where the pointer is.
        if !dragging, doubleValue != p.value { doubleValue = p.value }
        setAccessibilityLabel(p.name)
        setAccessibilityValueDescription(GraphModel.formatNumber(p.value))
    }

    /// The value the slider stands at: a whole number of steps from the start.
    private var snapped: Double {
        var v = doubleValue
        if step > 0 {
            let most = ((maxValue - minValue) / step + 1e-9).rounded(.down)
            v = minValue + min(most, ((v - minValue) / step).rounded()) * step
        }
        return GraphNumber.rounded(v, precision: 12)
    }

    @objc private func moved() { onChange(snapped) }

    // Reached with Tab; a press does not take the keyboard from the board.
    override var acceptsFirstResponder: Bool { NSApp?.currentEvent?.type != .leftMouseDown }

    override func mouseDown(with event: NSEvent) {
        focus.commit()
        dragging = true
        // Follows the pointer in here until it is released.
        super.mouseDown(with: event)
        dragging = false
        onEnd()
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 123, 125: nudge(-1)
        case 124, 126: nudge(1)
        case 115, 119: // Home, End
            doubleValue = event.keyCode == 115 ? minValue : maxValue
            nudge(0)
        case 48: if !focus.next(after: stop, backwards: event.modifierFlags.contains(.shift)) { super.keyDown(with: event) }
        case 53: window?.makeFirstResponder(focus.app?.canvasView)
        default: super.keyDown(with: event)
        }
    }

    private func nudge(_ direction: Double) {
        doubleValue = snapped + direction * (step > 0 ? step : (maxValue - minValue) / 100)
        moved()
        onEnd()
    }
    override func accessibilityPerformIncrement() -> Bool { nudge(1); return true }
    override func accessibilityPerformDecrement() -> Bool { nudge(-1); return true }

    func take() {}
    func gone() { focus.remove(self) }
}
