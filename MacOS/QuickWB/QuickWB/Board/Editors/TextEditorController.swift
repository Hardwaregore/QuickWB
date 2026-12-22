import AppKit

/// In-place text editing (src/ui/texteditor.ts). Watches store.editingId. While an element is being edited, `view` lies
/// over the canvas with the input exactly over the element's text; the renderer does not draw that text meanwhile
/// (RenderOptions.editingId), and EditorInk draws it to the pixel as the renderer would.
///  - Equation mode (AppPrefs): a text box that is empty or one formula is edited in the math field (EquationField)
///    instead, and holds `$$tex$$`; slots left empty are dropped when editing ends.
///  - Text with math ($...$) is edited as source, with the typeset result in a card below it.
///  - text elements: no wrapping, the box grows with the text. Shapes: wraps inside the shape, centred. Notes: wraps,
///    from the top, and the note grows.
///  - On start: the caret at the end. If the text would be unreadably small (< 10 pt) or absurdly large, the camera
///    moves first.
///  - On every input: the element is updated transiently. Other people's changes to it (moved, recoloured, resized)
///    show at once; what is typed here stays as typed.
///  - Finish when: Escape, Cmd+Return, the focus or a press leaving the editing area, or store.editingId changes.
///    Trailing white space goes; an empty text element is removed; nothing changed -> store.rollback(); otherwise
///    store.commit(): one undo step for the session.
///  - The editing area is the text plus the panels of the board (`.reportsChrome(_, .panel)`: the style panel), which
///    work on the text being edited without ending the session. Tab goes from the text into the panel (`focusPanel`)
///    and back round; Escape there returns to the text, Cmd+Return finishes, typing goes on in the text.
///  - Keys typed into the text do not reach the board's shortcuts.
@MainActor final class TextEditorController {
    /// Below / above these sizes on screen the camera is adjusted when editing starts.
    static let tooSmallPx = 10.0
    static let comfyFontPx = 24.0
    /// The math field is never rendered below or above these sizes, but scaled.
    static let minFontPx = 16.0
    static let maxFontPx = 200.0
    /// How far the page of the math field reaches beyond the view.
    static let pageMargin = 300.0
    static let onlyOneEquation = "Equation mode edits a single equation, not lines of text"

    /// Put it over the canvas, with the same frame, under all floating cards.
    let view = EditorLayerView()
    /// Set by the style panel: put the keyboard focus on its first (or last) control. False: it has none.
    var focusPanel: ((_ backwards: Bool) -> Bool)?
    /// With it the text moves in the same frame as the board, and is drawn by either the board or the editor in every
    /// frame, never by both or none.
    private let canvas: EditorsCanvas?
    /// The board has changed; to be followed with its next frame.
    private var behind = false
    private var camera: Camera { canvas?.camera() ?? store.camera }

    private unowned let app: BoardApp
    private var store: Store { app.store }
    private let ink = EditorInk()
    private let preview = MathPreviewView()
    private var session: Session?
    /// Re-entrancy guard: our own store calls notify our own subscriber.
    private var busy = false
    /// Set when the close was caused by undo / redo / load (leave the store alone).
    private var historyChange = false
    private var stops: [@MainActor () -> Void] = []
    private var monitor: Any?
    /// The pointer is down on a panel of the editing area.
    private var pressInside = false
    /// The picture of text that is no longer edited is still there.
    private var ghost: String?

    @MainActor private final class Session {
        enum Math { case off, pending, on }
        let id: String
        /// Text and style when editing started (decide rollback vs commit).
        let original: String
        let originalStyle: Style
        let input: EditorTextView
        let box: EditorBox
        var math = Math.off
        /// The math field changed the text: its LaTeX is what the element holds.
        var typed = false
        var scene: EditorScene?
        /// The text was left to the board.
        var waits = false
        /// The corner of the math field's page, from the corner of the element.
        var page: CGPoint?

        init(_ el: WBElement) {
            id = el.id
            original = EditorTextView.plain(el.text ?? "")
            originalStyle = el.style
            input = .make(el.text ?? "")
            box = EditorBox(input)
        }
    }

    init(app: BoardApp, canvas: EditorsCanvas? = nil) {
        self.app = app
        self.canvas = canvas
        view.addSubview(ink)
        view.addSubview(preview.view)
        view.onMove = { [weak self] in self?.windowChanged() }
        editors.setObject(self, forKey: app)
        stops.append(AppPrefs.onEquationModeChange { [weak self] in
            guard let self else { return }
            if AppPrefs.equationMode() { self.app.equationField.load() }
            self.setEquation(AppPrefs.equationMode())
        })
        if AppPrefs.equationMode() { app.equationField.load() }
        let stopMath = MathEngine.onMathReady { [weak self] in self?.refresh() }
        stops.append { stopMath() }
        stops.append(store.subscribe { [weak self] changed in self?.storeChanged(changed) })
        let center = NotificationCenter.default
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification] {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let window = note.object as? NSWindow
                MainActor.assumeIsolated { if window != nil, window === self?.view.window { self?.refresh() } }
            }
            stops.append { center.removeObserver(token) }
        }
        if let stopFrames = canvas?.onFrame({ [weak self] _ in self?.frameShown() }) { stops.append { stopFrames() } }
        sync()
    }

    /// The board was left. What was typed is committed.
    func dispose() {
        finish()
        for stop in stops { stop() }
        stops = []
        editors.removeObject(forKey: app)
        if app.hasEquationField { app.dropEquationField() }
        view.removeFromSuperview()
    }

    // MARK: For the rest of the interface

    var isEditing: Bool { session != nil }
    /// The text being typed as it is on the board view, in points; the style panel stays clear of it.
    var textFrame: CGRect? {
        guard let scene = session?.scene else { return nil }
        let c = scene.corners(Rect(x: 0, y: 0, w: scene.block.w / scene.k, h: scene.layout.height))
        let xs = c.map(\.x), ys = c.map(\.y)
        guard let x0 = xs.min(), let x1 = xs.max(), let y0 = ys.min(), let y1 = ys.max() else { return nil }
        return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
    }

    /// Undo in the text being typed. False: nothing is being typed, the board undoes.
    func undo() -> Bool {
        guard let session else { return false }
        if session.math == .on { app.equationField.undo() } else { session.input.undoTyping() }
        return true
    }
    func redo() -> Bool {
        guard let session else { return false }
        if session.math == .on { app.equationField.redo() } else { session.input.redoTyping() }
        return true
    }

    /// The keyboard goes back to the text (Escape in the style panel, Tab past its end).
    func backToText() {
        guard let session else { return }
        view.window?.makeFirstResponder(session.math == .on ? app.equationField.view.web : session.input)
    }

    /// Ends the editing and commits.
    func finish() {
        guard let s = session else { return }
        session = nil
        busy = true
        defer { busy = false }
        // Read before the field goes; a half-typed \command counts.
        let field = s.math == .off ? nil : app.equationField
        let equation = s.math == .on && !historyChange && (s.typed || field?.latex == true) ? EquationText.texToText(field?.final ?? "") : nil
        if s.input.hasMarkedText() { s.input.unmarkText() }
        let hadFocus = hasFocus(s)
        field?.close()
        field?.view.removeFromSuperview()
        removeMonitor()
        pressInside = false
        preview.hide()
        s.box.removeFromSuperview()

        if let el = store.getElement(s.id), let held = el.text, !historyChange {
            let text = equation ?? Self.trimEnd(held)
            let cur = sameText(text, held) ? el : Elements.relayout(el.with { $0.text = text })
            if cur !== el { store.updateElements([cur]) }
            if cur.type == .text && text.isEmpty {
                if s.original.isEmpty { store.rollback() }  // never committed: gone
                if store.getElement(s.id) != nil {
                    store.removeElements([s.id])
                    store.commit()
                }
            } else if sameText(text, s.original) && cur.style == s.originalStyle {
                store.rollback()
            } else {
                store.commit()
            }
        }
        if store.editingId == s.id { store.setEditing(nil) }
        leaveGhost(s)
        if hadFocus, let window = view.window, let canvas = app.canvasView { window.makeFirstResponder(canvas) }
    }

    /// Shows what was typed until the canvas draws it itself.
    private func leaveGhost(_ s: Session) {
        // Only if it still says the same as the board.
        guard let canvas, canvas.editing() == s.id, s.math != .on, let el = store.getElement(s.id), el.text == s.input.text,
            !MathSegments.hasMathMarkup(s.input.text), var last = scene(s, el)
        else { return ink.show(nil, store.viewport, ratio) }
        last.selection.length = 0
        last.marked.length = 0
        last.paper = nil
        ink.show(last, store.viewport, ratio)
        ghost = s.id
    }

    /// The canvas shows a new picture of the board, or the same one in another place.
    private func frameShown() {
        if let old = ghost, canvas?.editing() != old {
            ghost = nil
            if session == nil { ink.show(nil, store.viewport, ratio) }
        }
        guard let s = session else { return }
        if behind || s.scene.map({ $0.camera != camera }) ?? true || s.waits != waits(s) {
            behind = false
            refresh()
        }
    }

    /// The board still draws the text itself: editing has only begun.
    private func waits(_ s: Session) -> Bool { canvas.map { $0.editing() != s.id } ?? false }

    // MARK: Following the store

    private func storeChanged(_ changed: Set<ChangeKind>) {
        if busy { return }
        guard !changed.isDisjoint(with: [.editing, .camera, .elements, .viewport, .theme, .mode, .measure]) else { return }
        if canvas != nil, let session, session.id == store.editingId, !changed.contains(.editing) {
            behind = true
            return
        }
        historyChange = changed.contains(.history) && changed.contains(.editing)
        defer { historyChange = false }
        sync()
    }

    private func sync() {
        if let session, session.id != store.editingId { finish() }
        if session == nil, let id = store.editingId { start(id) } else { refresh() }
    }

    private func start(_ id: String) {
        guard let el = store.getElement(id), el.text != nil else {
            busy = true
            store.setEditing(nil)
            busy = false
            return
        }
        busy = true  // the camera change below notifies our own subscriber
        ensureReadable(el)
        busy = false

        ghost = nil
        let s = Session(el)
        session = s
        s.input.board = app.canvasView
        s.input.onInput = { [weak self, weak s] in if let s { self?.typed(s) } }
        s.input.onSelection = { [weak self, weak s] in if let self, let s, self.session === s { self.showInk(s) } }
        s.input.onCommand = { [weak self, weak s] command in if let s { self?.command(command, s) } }
        view.addSubview(s.box, positioned: .above, relativeTo: ink)
        addMonitor()
        refresh()
        view.window?.makeFirstResponder(s.input)
        if AppPrefs.equationMode() { setEquation(true, convert: false) }
    }

    /// Zoom so the element's text is comfortably readable; keeps it centred in the view.
    private func ensureReadable(_ el: WBElement) {
        let vp = store.viewport
        let fs = el.style.fontSize
        guard fs > 0, vp.w > 0, vp.h > 0 else { return }
        let px = fs * store.camera.z
        if px >= Self.tooSmallPx && px <= vp.h / 2 { return }
        let fit = CameraMath.fitRect(el.box, vp, 80)
        // Prefer showing the whole element, but never at an unreadable or silly text size.
        var z = min(fit.z, (vp.h / 4) / fs)
        if fs * z < Self.tooSmallPx { z = Self.comfyFontPx / fs }
        let c = Elements.elementCenter(el)
        store.setCamera(Camera(x: c.x - vp.w / (2 * z), y: c.y - vp.h / (2 * z), z: z))
    }

    private func windowChanged() {
        guard let session else { return }
        refresh()
        // Editing began before the board was in its window.
        if view.window != nil, session.math != .on, view.window?.firstResponder !== session.input { view.window?.makeFirstResponder(session.input) }
    }

    // MARK: Showing it

    private var ratio: Double { Double(view.window?.backingScaleFactor ?? 2) }

    private func hasFocus(_ s: Session) -> Bool {
        guard let responder = view.window?.firstResponder else { return false }
        return responder === s.input || (s.math != .off && responder === app.equationField.view.web)
    }

    private func scene(_ s: Session, _ el: WBElement) -> EditorScene? {
        let cam = camera
        let style = el.style
        let fs = style.fontSize
        let k = fs / Constants.refFontPx
        let frame = ElementFrame(el, cam)
        guard fs > 0, (fs * cam.z).isFinite, frame.cx.isFinite, frame.cy.isFinite else { return nil }
        let w = Renderer.finite(el.w), h = Renderer.finite(el.h)
        let source = MathSegments.hasMathMarkup(s.input.text)
        let theme = Paper.themeOnPaper(el, store.elements, store.theme)
        var block: Rect
        var paper: Color?
        var lead = 0.0
        let layout: EditorLayout
        if el.type == .text {
            lead = style.textAlign == .right ? 1 : style.textAlign == .center ? 0.5 : 0
            s.input.configure(style.fontFamily, wrap: nil, align: style.textAlign, width: w / k)
            layout = s.input.current()
            let width = max(w, layout.widest * k)
            block = Rect(x: 0, y: 0, w: width, h: layout.height * k)
            // The element has the size of the typeset text; the source needs its own.
            if source { block.x = style.textAlign == .right ? w - width : style.textAlign == .center ? (w - width) / 2 : 0 }
        } else {
            let isNote = el.shapeKind == .note
            let pad = TextMetrics.labelPadding(style)
            // Clear of rounded corners, as the renderer lays the label out.
            let side = pad + Corners.labelInset(el)
            let width = max(0, w - 2 * side)
            s.input.configure(style.fontFamily, wrap: width / k, align: isNote ? style.textAlign : .center, width: width / k)
            layout = s.input.current()
            let height = layout.height * k
            block = Rect(x: side, y: isNote ? pad : (h - height) / 2, w: width, h: height)
            // The source of a formula can be much longer than what it typesets to, and then spills off the note or
            // filled shape: its ink would be unreadable there, so it takes the paper with it.
            if source, height + (isNote ? pad : 0) > h, style.fill != "transparent" { paper = Renderer.resolveColor(style.fill, store.theme) }
        }
        return EditorScene(
            camera: cam, frame: frame, block: block, k: k, layout: layout, family: style.fontFamily, color: Renderer.textColor(el, theme), opacity: style.opacity,
            lead: lead, paper: paper)
    }

    private func refresh() {
        guard let s = session else { return }
        guard let el = store.getElement(s.id), el.text != nil, let scene = scene(s, el) else {
            s.scene = nil
            s.box.isHidden = true
            ink.show(nil, store.viewport, ratio)
            preview.hide()
            if s.math != .off { app.equationField.view.isHidden = true }
            return
        }
        s.scene = scene
        ink.frame = view.bounds
        s.box.isHidden = s.math == .on
        s.box.place(scene)
        if s.math != .off { placeField(s, el, scene) }
        showInk(s)
        if s.math == .off {
            let c = textFrame ?? .zero
            preview.update(
                el, s.input.text, left: c.minX, top: c.minY, bottom: c.maxY, layer: Viewport(w: view.bounds.width, h: view.bounds.height),
                theme: store.theme, images: app.images, ratio: ratio)
        } else {
            preview.hide()  // the math field is its own preview
        }
    }

    private func showInk(_ s: Session) {
        guard var scene = s.scene else { return }
        // The selection can change before the layout has caught up with the text.
        guard scene.layout.lines.last?.end ?? 0 >= NSMaxRange(s.input.selectedRange()) else { return }
        s.waits = waits(s)
        if s.math == .on || s.waits { ink.show(nil, store.viewport, ratio) }
        if s.math == .on { return }
        if s.math == .pending, s.input.text == s.original, !s.original.isEmpty, s.original.hasPrefix("$"), let el = store.getElement(s.id) {
            // The formula itself, rather than its source, for the moment until the field shows it.
            s.box.showCaret(scene, at: nil, upstream: false)
            if s.waits { return }
            return ink.show(typeset: el, camera, store.viewport, RenderOptions(theme: store.theme, pixelRatio: ratio, images: app.images))
        }
        let focused = hasFocus(s) && view.window?.isKeyWindow == true
        scene.active = focused
        scene.selection = s.input.selectedRange()
        scene.marked = s.input.hasMarkedText() ? s.input.markedRange() : NSRange(location: 0, length: 0)
        if !s.waits { ink.show(scene, store.viewport, ratio) }
        s.box.showCaret(scene, at: scene.selection.length == 0 ? scene.selection.location : nil, upstream: s.input.upstream)
    }

    // MARK: Typing

    private func typed(_ s: Session) {
        guard session === s else { return }
        write(s, s.input.text)
    }

    private func write(_ s: Session, _ value: String) {
        guard let cur = store.getElement(s.id), let held = cur.text else { return }
        if !sameText(value, held) {
            busy = true
            store.updateElements([Elements.relayout(cur.with { $0.text = value })])
            busy = false
            // Refused (view only) or gone meanwhile: what the store says goes.
            if session === s, store.editingId != s.id { return sync() }
        }
        refresh()
    }

    private static func trimEnd(_ s: String) -> String {
        let t = Array(s.utf16)
        guard let last = t.lastIndex(where: { !MathSegments.isSpace($0) }) else { return "" }
        return last == t.count - 1 ? s : String(decoding: t[...last], as: UTF16.self)
    }

    private func command(_ command: EditorTextView.Command, _ s: Session) {
        guard session === s else { return }
        switch command {
        case .finish: finish()
        case .tab(let backwards): _ = focusPanel?(backwards)
        case .blur: lostFocus(s)
        }
    }

    // MARK: The editing area

    /// A point of the window is on a panel that works on the text being edited.
    private func onPanel(_ windowPoint: NSPoint) -> Bool {
        let p = view.convert(windowPoint, from: nil)
        return app.chrome.pieces.values.contains { $0.kind == .panel && $0.frame.cg.contains(p) }
    }

    /// The first responder is a control of a panel (or all of the interface, which does not say which of its controls has
    /// the focus).
    private func onPanel(_ responder: NSResponder?) -> Bool {
        var target = responder as? NSView
        if let text = responder as? NSText, text.isFieldEditor { target = text.delegate as? NSView }
        guard let target, target.window === view.window else { return false }
        if view.isDescendant(of: target) { return true }
        return onPanel(target.convert(NSPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil))
    }

    private func lostFocus(_ s: Session) {
        showInk(s)
        // Where it went is known only after this; and presses on the canvas are the tool controller's, which ends the
        // editing itself and swallows them.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.session === s, let window = self.view.window, !self.hasFocus(s) else { return }
            let now = window.firstResponder
            if self.pressInside || self.onPanel(now) { return }
            // Nobody has it (a control vanished): it comes back to the text.
            if now === window || now == nil { return self.backToText() }
            self.finish()
        }
    }

    private func addMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .leftMouseUp, .rightMouseUp, .keyDown]) { [weak self] event in
            guard let self, self.session != nil, let window = self.view.window, event.window === window else { return event }
            switch event.type {
            case .leftMouseDown, .rightMouseDown: self.pressed(event)
            case .leftMouseUp, .rightMouseUp: self.released()
            case .keyDown: return self.keyElsewhere(event) ? nil : event
            default: break
            }
            return event
        }
    }

    private func removeMonitor() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    func pressed(_ event: NSEvent) {
        guard let content = view.window?.contentView else { return }
        pressInside = onPanel(event.locationInWindow)
        if pressInside { return }
        // The title bar and its buttons are not a press on the page.
        guard let frame = content.superview, let hit = frame.hitTest(frame.convert(event.locationInWindow, from: nil)), hit.isDescendant(of: content) else { return }
        if hit.isDescendant(of: view) { return }
        if let canvas = app.canvasView, hit.isDescendant(of: canvas) { return }
        finish()
    }

    func released() {
        guard pressInside, let s = session else { return }
        pressInside = false
        DispatchQueue.main.async { [weak self] in
            guard let self, self.session === s, let window = self.view.window, window.isKeyWindow, !self.hasFocus(s) else { return }
            // A field of the panel that was pressed to type in it keeps the keyboard.
            if window.firstResponder is NSText { return }
            self.backToText()
        }
    }

    /// A key pressed while the focus is on the panel, or on nothing. True: used up.
    func keyElsewhere(_ event: NSEvent) -> Bool {
        guard let s = session, !hasFocus(s), let window = view.window else { return false }
        let responder = window.firstResponder
        guard responder === window || onPanel(responder) else { return false }
        let flags = event.modifierFlags.intersection([.command, .control, .option])
        let mod = flags.contains(.command) || flags.contains(.control)
        switch event.keyCode {
        case 53:
            backToText()
            return true
        case 36, 76:
            if mod { finish() }
            return mod
        default: break
        }
        // A field in the panel is typed in.
        if responder is NSText || !flags.isEmpty { return false }
        let typed = event.characters?.unicodeScalars.first.map { $0.value > 0x20 && $0.value != 0x7F && !(0xF700...0xF8FF).contains($0.value) } ?? false
        guard typed || event.keyCode == 51 else { return false }
        backToText()
        window.firstResponder?.keyDown(with: event)
        return true
    }

    // MARK: Equation mode

    /// `convert`: the mode was switched while typing, so prose is wrapped in \text{}.
    private func setEquation(_ on: Bool, convert: Bool = true) {
        guard let s = session, let cur = store.getElement(s.id), cur.type == .text, on != (s.math != .off) else { return }
        if !on {
            let value = s.typed ? EquationText.texToText(app.equationField.final) : cur.text ?? ""
            showText(s, value)
            write(s, value)
            return
        }
        // Not converting: the field holds the text as it was opened, and takes what was typed since as typing.
        let text = s.input.text
        let covers = convert ? text : s.original
        guard let tex = convert ? EquationText.textToTex(covers) : text.hasPrefix(covers) ? EquationText.equationTex(covers) : nil else {
            if convert { app.toast(Self.onlyOneEquation) }
            return
        }
        guard showMath(s, tex, covers) else {
            app.equationField.load { [weak self, weak s] loaded in
                guard let self, let s, self.session === s, loaded, AppPrefs.equationMode() else { return }
                self.setEquation(true, convert: convert)
            }
            return
        }
        if convert && !tex.isEmpty {
            s.typed = true
            write(s, "$$\(tex)$$")
        }
    }

    /// Replace the text view by a math field holding `tex`, which stands for the text `covers`. The text view stays in
    /// use until the field is there; what was typed into it meanwhile is then typed into the field.
    private func showMath(_ s: Session, _ tex: String, _ covers: String) -> Bool {
        let field = app.equationField
        guard field.loaded, let el = store.getElement(s.id), let scene = s.scene ?? scene(s, el) else { return false }
        field.view.web.board = app.canvasView
        view.addSubview(field.view, positioned: .above, relativeTo: s.box)
        field.view.alphaValue = 0
        s.math = .pending
        MathEngine.preload()  // to measure what is typed
        let started = field.open(tex, label: "Edit equation", place: fieldPlace(s, el, scene).place, onEvent: { [weak self, weak s] event in
            if let s { self?.fieldEvent(event, s) }
        }, opened: { [weak self, weak s] in
            guard let self, let s, self.session === s, s.math == .pending else { return }
            let text = s.input.text
            let late = text.hasPrefix(covers) ? String(text.dropFirst(covers.count)) : ""
            let focused = self.hasFocus(s)
            if s.input.hasMarkedText() { s.input.unmarkText() }
            s.math = .on
            field.view.alphaValue = 1
            if focused { field.focus(typed: late) }
            self.refresh()
        })
        if !started { s.math = .off }
        refresh()
        return started
    }

    private func showText(_ s: Session, _ value: String) {
        let focused = hasFocus(s)
        s.math = .off
        s.typed = false
        app.equationField.close()
        app.equationField.view.removeFromSuperview()
        s.input.setText(value)
        s.box.isHidden = false
        refresh()
        if focused || view.window?.firstResponder === view.window { view.window?.makeFirstResponder(s.input) }
    }

    private func fieldEvent(_ event: EquationField.Event, _ s: Session) {
        guard session === s, s.math != .off else { return }
        switch event {
        case .input:
            s.typed = true
            let tex = app.equationField.value
            write(s, tex.isEmpty ? "" : "$$\(tex)$$")
        case .state: if let el = store.getElement(s.id), let scene = s.scene { placeField(s, el, scene) }
        case .done: finish()
        case .tab(let backwards): _ = focusPanel?(backwards)
        case .blur: lostFocus(s)
        case .lost:
            let value = store.getElement(s.id)?.text ?? ""
            showText(s, value)
        case .commit, .revert: break
        }
    }

    /// Where the field goes: on its page, and its view on the board.
    private func fieldPlace(_ s: Session, _ el: WBElement, _ scene: EditorScene) -> (place: EquationField.Place, frame: CGRect, targets: [CGPath]) {
        let field = app.equationField
        let fontPx = el.style.fontSize * scene.frame.z
        let inner = min(Self.maxFontPx, max(Self.minFontPx, fontPx))
        let scale = fontPx / inner
        var place = EquationField.Place(rotation: atan2(scene.frame.sin, scene.frame.cos), scale: scale, fontSize: inner, color: scene.color, opacity: scene.opacity)
        // Before the page has said how large it is: as large as the element.
        let guess = CGRect(x: -0.25 * inner, y: -0.45 * inner, width: max(2 * inner, el.w * scene.frame.z / scale) + inner, height: el.h * scene.frame.z / scale + 0.9 * inner)
        let box = field.box.isEmpty ? guess : field.box
        let turn = CGAffineTransform(rotationAngle: place.rotation).scaledBy(x: scale, y: scale)
        // The page is larger than the view, hangs on the element and moves with it: only its place on the page has to go
        // through the page, a moment later. After a long way it is put anew.
        let corner = Point(scene.frame.x(0, 0), scene.frame.y(0, 0))
        let area = view.bounds.insetBy(dx: -Self.pageMargin, dy: -Self.pageMargin)
        var page = CGRect(origin: CGPoint(x: corner.x + (s.page?.x ?? .infinity), y: corner.y + (s.page?.y ?? .infinity)), size: area.size)
        if !(max(abs(page.minX - area.minX), abs(page.minY - area.minY)) < Self.pageMargin) {
            page = area
            s.page = CGPoint(x: area.minX - corner.x, y: area.minY - corner.y)
        }
        place.origin = CGPoint(x: corner.x - page.minX, y: corner.y - page.minY)
        let toView = turn.concatenating(CGAffineTransform(translationX: place.origin.x, y: place.origin.y))
        var m = toView
        var targets = [CGPath(rect: box.insetBy(dx: -4 / scale, dy: -4 / scale), transform: &m)]
        if let popover = field.popover { targets.append(CGPath(rect: popover, transform: nil)) }
        return (place, page, targets)
    }

    private func placeField(_ s: Session, _ el: WBElement, _ scene: EditorScene) {
        let field = app.equationField
        let next = fieldPlace(s, el, scene)
        field.applyTheme()
        field.view.isHidden = false
        field.view.frame = next.frame
        field.view.targets = next.targets
        field.place(next.place)
    }
}

@MainActor private var editors: NSMapTable<BoardApp, TextEditorController> = .weakToWeakObjects()

extension BoardApp {
    /// The board's text editor, once the board screen has made it.
    var textEditor: TextEditorController? { editors.object(forKey: self) }
}
