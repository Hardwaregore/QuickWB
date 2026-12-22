import AppKit
import WebKit

/// The input of equation mode (src/ui/equationfield.ts): the web app's own math field, MathLive, in a web view that
/// shows nothing else. The page (Resources/mathfield.html, from Tools/web/field-entry.ts) has everything in it and can
/// load nothing. One per board: the text editor and the graph panel take turns.
///
/// Answers from the page come a moment later, so what the field holds is always known here (`value`, `final`).
@MainActor final class EquationField: NSObject {
    enum Event {
        /// Typed or pasted.
        case input
        /// Its size or mode may have changed.
        case state
        /// Return or Escape in a text on the board: the editing is over.
        case done
        /// Return and Escape in a row of the graph panel.
        case commit, revert
        /// Tab at the last slot.
        case tab(backwards: Bool)
        /// The keyboard went elsewhere.
        case blur
        /// The page is gone (its process ended): nothing can be typed here any more.
        case lost
    }

    /// Where the field is on its page, and how it looks.
    struct Place: Equatable {
        /// Page points of the corner of the element, which it is turned about.
        var origin = CGPoint.zero
        /// Of a row of the graph panel. 0: as wide as the formula.
        var width = 0.0
        var rotation = 0.0
        var scale = 1.0
        var fontSize = 16.0
        var color: Color = "#000000"
        var opacity = 1.0

        fileprivate var json: [String: Any] {
            ["x": origin.x, "y": origin.y, "width": width, "rotation": rotation, "scale": scale, "fontSize": fontSize, "color": color, "opacity": opacity]
        }
    }

    /// Put it where the field is to be seen; `frame` is the caller's. It lets the pointer through beside the field.
    let view: FieldView
    private(set) var loaded = false
    /// What the field holds: its LaTeX, with templates expanded.
    private(set) var value = ""
    /// The same after a half-typed \command is turned into what it means (equationValue).
    private(set) var final = ""
    /// A \command is being typed.
    private(set) var latex = false
    /// The field on its page, before scaling and turning, from `Place.origin`.
    private(set) var box = CGRect.zero
    /// MathLive's list of commands while one is typed, in page points.
    private(set) var popover: CGRect?
    private(set) var isOpen = false

    private var session = 0
    private var place = Place()
    private var room = CGRect.zero
    private var onEvent: ((Event) -> Void)?
    private var waiting: [(Bool) -> Void] = []
    private enum Loading { case no, yes, failed }
    private var loading = Loading.no
    private var dark: Bool?

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.suppressesIncrementalRendering = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        view = FieldView(WKFieldView(frame: .zero, configuration: config))
        super.init()
        config.userContentController.add(Receiver(self), name: "field")
        view.web.navigationDelegate = self
        view.web.onBlur = { [weak self] in if self?.isOpen == true { self?.onEvent?(.blur) } }
    }

    /// Get the page ready (once). `done(false)`: it cannot be; a later call tries again.
    func load(_ done: @escaping (Bool) -> Void = { _ in }) {
        if loaded { return done(true) }
        waiting.append(done)
        if loading == .yes { return }
        loading = .yes
        guard let page = AppResources.string("mathfield.html") else { return finishLoading(false) }
        view.web.loadHTMLString(page, baseURL: nil)
    }

    private func finishLoading(_ ok: Bool) {
        loaded = ok
        loading = ok ? .yes : .failed
        let calls = waiting
        waiting = []
        for call in calls { call(ok) }
    }

    /// A new field holding `tex`, or nil-like (false) while nothing is loaded. Whoever had it before is told `.lost`.
    @discardableResult
    func open(_ tex: String, label: String, row: Bool = false, place: Place, onEvent: @escaping (Event) -> Void, opened: @escaping () -> Void = {}) -> Bool {
        guard loaded else { return false }
        if isOpen {
            let before = self.onEvent
            close()
            before?(.lost)
        }
        session += 1
        isOpen = true
        self.onEvent = onEvent
        self.place = place
        value = tex
        final = tex
        latex = false
        box = .zero
        popover = nil
        applyTheme()
        let id = session
        call("open", [id, tex, row, label, json()]) { [weak self] ok in
            guard let self, self.session == id, self.isOpen else { return }
            if ok { opened() } else { self.lose() }
        }
        return true
    }

    func close() {
        guard isOpen else { return }
        isOpen = false
        session += 1
        view.web.release(send: false)
        onEvent = nil
        latex = false
        popover = nil
        view.web.list = nil
        call("close", [])
    }

    /// Call after its views were put in their places.
    func place(_ next: Place) {
        guard isOpen, next != place || seen != room else { return }
        place = next
        call("place", [json()])
    }

    /// The part of the page that the window shows, in page points.
    private var seen: CGRect {
        guard let content = view.web.window?.contentView else { return view.web.bounds }
        return view.web.bounds.intersection(view.web.convert(content.bounds, from: content))
    }

    private func json() -> [String: Any] {
        room = seen
        let r = room.isNull ? view.web.bounds : room
        return place.json.merging(["view": [r.minX, r.minY, r.maxX, r.maxY]]) { $1 }
    }

    /// Take the keyboard. `typed`: text typed before the field could; its words become templates. `at`: page point
    /// where the caret goes.
    func focus(typed: String = "", at: CGPoint? = nil) {
        guard isOpen else { return }
        // What is typed from now on goes to the page, after this call.
        view.window?.makeFirstResponder(view.web)
        view.web.hold()
        call("focus", [typed, at.map { [$0.x, $0.y] } ?? NSNull()])
    }

    func setValue(_ tex: String) {
        guard isOpen else { return }
        value = tex
        final = tex
        call("setValue", [tex])
    }

    var hasFocus: Bool { isOpen && view.window != nil && view.window?.firstResponder === view.web }

    func undo() { call("command", ["undo"]) }
    func redo() { call("command", ["redo"]) }

    /// The accent of the dashed outline, and light or dark form of the list.
    func applyTheme() {
        let isDark = view.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        guard loaded, isDark != dark else { return }
        dark = isDark
        view.web.evaluateJavaScript("document.documentElement.classList.toggle('dark', \(isDark))")
    }

    private func call(_ name: String, _ arguments: [Any], _ done: ((Bool) -> Void)? = nil) {
        guard loaded, let data = try? JSONSerialization.data(withJSONObject: arguments) else {
            done?(false)
            return
        }
        // JSON is not quite JavaScript: these two end a line there.
        let list = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        view.web.evaluateJavaScript("quickwb.\(name)(...\(list)) !== false") { result, _ in done?(result as? Bool ?? false) }
    }

    fileprivate func receive(_ body: Any) {
        guard let message = body as? [String: Any], let type = message["type"] as? String else { return }
        switch type {
        case "loaded": return finishLoading(true)
        case "failed": return finishLoading(false)
        default: break
        }
        guard isOpen, message["session"] as? Int == session else { return }
        func number(_ key: String) -> Double {
            let n = (message[key] as? Double) ?? 0
            return n.isFinite ? n : 0
        }
        if let value = message["value"] as? String {
            self.value = value
            final = message["final"] as? String ?? value
            latex = message["latex"] as? Bool ?? false
            box = CGRect(x: number("left"), y: number("top"), width: max(0, number("width")), height: max(0, number("height")))
            let list = (message["popover"] as? [Double]).flatMap { $0.count == 4 ? CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) : nil }
            popover = list
            view.web.list = list
        }
        switch type {
        case "focused": view.web.release()
        case "input": onEvent?(.input)
        case "state", "open": onEvent?(.state)
        case "done": onEvent?(.done)
        case "commit": onEvent?(.commit)
        case "revert": onEvent?(.revert)
        case "tab": onEvent?(.tab(backwards: message["backwards"] as? Bool ?? false))
        default: break
        }
    }

    private func lose() {
        guard isOpen else { return }
        let tell = onEvent
        close()
        tell?(.lost)
    }

    /// The page keeps its message handler alive; this keeps the page from keeping the field.
    private final class Receiver: NSObject, WKScriptMessageHandler {
        weak var field: EquationField?
        init(_ field: EquationField) { self.field = field }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { field?.receive(message.body) }
    }
}

extension EquationField: WKNavigationDelegate {
    /// Only the page itself: no link or script takes the view anywhere else.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.navigationType == .other && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation?, withError error: any Error) { if !loaded { finishLoading(false) } }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation?, withError error: any Error) { if !loaded { finishLoading(false) } }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        dark = nil
        finishLoading(false)
        lose()
    }
}

/// Clips the web view, which is a little larger than the field, and gives the pointer only to the field itself.
final class FieldView: NSView {
    let web: WKFieldView
    /// Where the field (and its list) can be pressed, in this view: polygons.
    var targets: [CGPath] = []

    override var isFlipped: Bool { true }

    init(_ web: WKFieldView) {
        self.web = web
        super.init(frame: .zero)
        wantsLayer = true
        addSubview(web)
        web.autoresizingMask = [.width, .height]
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = convert(point, from: superview)
        guard !isHidden, targets.contains(where: { $0.contains(p) }) else { return nil }
        return web.hitTest(p)
    }
}

/// (Named like a web view: that is how the board's shortcuts and the menus know that text is typed in it.)
final class WKFieldView: WKWebView {
    var onBlur: () -> Void = {}
    /// Wheel and pinch belong to the board under a formula, except over the list of commands.
    weak var board: NSView?
    fileprivate var list: CGRect?

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        // Transparent: there is no public name for it on the Mac.
        if responds(to: Selector(("_setDrawsBackground:"))) { setValue(false, forKey: "drawsBackground") }
        underPageBackgroundColor = .clear
        allowsLinkPreview = false
        allowsBackForwardNavigationGestures = false
        unregisterDraggedTypes()
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    // What is typed before the page has the keyboard waits.
    private var held: [NSEvent]?
    private var holds = 0

    fileprivate func hold() {
        held = held ?? []
        holds += 1
        let mine = holds
        // The page never said so: better late than never.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in if self?.holds == mine { self?.release() } }
    }

    fileprivate func release(send: Bool = true) {
        let events = held ?? []
        held = nil
        if send { for event in events { event.type == .keyDown ? super.keyDown(with: event) : super.keyUp(with: event) } }
    }

    override func keyDown(with event: NSEvent) { if held == nil { super.keyDown(with: event) } else { held?.append(event) } }
    override func keyUp(with event: NSEvent) { if held == nil { super.keyUp(with: event) } else { held?.append(event) } }

    override func registerForDraggedTypes(_ types: [NSPasteboard.PasteboardType]) {}
    override func scrollWheel(with event: NSEvent) {
        if let board, list?.contains(convert(event.locationInWindow, from: nil)) != true { board.scrollWheel(with: event) } else { super.scrollWheel(with: event) }
    }
    override func magnify(with event: NSEvent) { board?.magnify(with: event) }
    override func smartMagnify(with event: NSEvent) { board?.smartMagnify(with: event) }

    override func resignFirstResponder() -> Bool {
        let done = super.resignFirstResponder()
        if done { onBlur() }
        return done
    }

    /// From the menu bar; the keys go to the page.
    @objc func undo(_ sender: Any?) { evaluateJavaScript("quickwb.command('undo')") }
    @objc func redo(_ sender: Any?) { evaluateJavaScript("quickwb.command('redo')") }
    /// (WebKit's own takes the page, not the formula.)
    override func selectAll(_ sender: Any?) { evaluateJavaScript("quickwb.command('selectAll')") }

    /// Cut, copy and paste; not "Reload" and the like.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        let kept: Set<String> = ["WKMenuItemIdentifierCopy", "WKMenuItemIdentifierPaste", "WKMenuItemIdentifierCut"]
        menu.items = menu.items.filter { kept.contains($0.identifier?.rawValue ?? "") }
    }

    /// The board's shortcuts must not change the element behind the field's back; the field has the first look at every key.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if super.performKeyEquivalent(with: event) { return true }
        guard window?.firstResponder === self, event.type == .keyDown, let command = EditorKeys.command(event) else { return false }
        return event.modifierFlags.contains(.command) && EditorKeys.changesBoard(command) && ![.undo, .redo, .selectAll].contains(command)
    }
}

@MainActor private var fields: NSMapTable<BoardApp, EquationField> = .weakToStrongObjects()

extension BoardApp {
    /// The board's equation field, made when first asked for.
    var equationField: EquationField {
        if let field = fields.object(forKey: self) { return field }
        let field = EquationField()
        fields.setObject(field, forKey: self)
        return field
    }

    /// Whether it exists: asking `equationField` starts a web process.
    var hasEquationField: Bool { fields.object(forKey: self) != nil }
    func dropEquationField() { fields.removeObject(forKey: self) }
}
