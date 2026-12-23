import AppKit

/// The keys of the board (src/ui/shortcuts.ts): the commands of Keymap with the user's bindings, by calling
/// app.actions, plus the fixed keys Escape and the arrows, and Space for the tools.
///
///  - Keys that belong to what has the focus stay there: all of them while text is typed (a field, the text on the
///    board, the equation field), arrows / Home / End / Page keys / Space / Return on a control reached with the
///    keyboard, on a slider Backspace and Delete too; on text that is only read (the thinking summary) Escape too. A dialog is a window of its own and keeps its keys.
///  - A key that the tablet's driver sends for a side button of the pen (PenKeys) is the board's while the pen is over it,
///    whatever has the focus; only text on the board keeps it.
///  - The menu bar goes first with Command: undo, copy, paste and every binding it shows (Edit menu -> Actions).
///  - Escape (with or without modifiers, so it also cancels an Alt-duplicate drag): cancel the gesture, else leave
///    export mode, else clear the selection, else back to the select tool. From a control with a group of tools open:
///    close the group.
///  - In export mode only navigation (zoom commands), Escape and help work.
///  - A tool command set to "hold" (Keymap.isHold) is active while its key is down: HoldTool. Key releases are always
///    followed, whatever has the focus, so a held tool cannot get stuck.
@MainActor final class ShortcutHandler {
    /// What has the keys.
    enum Focus { case board, control, slider, reading, text }

    let app: BoardApp
    let hold: HoldTool
    private var store: Store { app.store }
    private var tools: ToolController? { app.tools as? ToolController }
    private var monitor: Any?
    private var observers: [NSObjectProtocol] = []

    private static let textTypes: Set<ElementType> = [.text, .rect, .ellipse, .diamond, .note]
    private static let arrows: [String: (Double, Double)] = [
        "ArrowLeft": (-1, 0), "ArrowRight": (1, 0), "ArrowUp": (0, -1), "ArrowDown": (0, 1),
    ]
    /// Keys a focused control handles itself (a graph being worked also zooms with + and -).
    private static let controlKeys: Set<String> = [
        "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", " ", "Enter", "Tab", "+", "-", "=", "_",
    ]

    /// Call after `app.tools` is set. `listens`: false for tests that call keyDown themselves.
    init(app: BoardApp, listens: Bool = true) {
        self.app = app
        let store = app.store
        hold = HoldTool(HoldHost(
            tool: { store.tool }, setTool: { [unowned app] in app.actions.setTool($0) }, busy: { [unowned app] in app.tools?.isBusy() ?? false },
            editing: { store.editingId != nil }))
        tools?.pointerEnding = { [weak self] in self?.hold.pointerEnding() }
        tools?.pointerEnded = { [weak self] in self?.hold.pointerEnded() }
        app.canvas?.shortcuts = self
        guard listens else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { [weak self] event in
            guard let self else { return event }
            return self.take(event) ? nil : event
        }
        // The release of a key cannot be seen from another window.
        observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: .main) { [weak self] note in
            let window = note.object as? NSWindow
            MainActor.assumeIsolated { if let self, window === self.app.canvasView?.window { self.windowLeft() } }
        })
    }

    func dispose() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        tools?.pointerEnding = nil
        tools?.pointerEnded = nil
        hold.drop()
    }

    func windowLeft() {
        tools?.space(false)
        hold.release()
    }

    // MARK: Events

    static func focus(_ window: NSWindow?, _ canvas: NSView?, inControl: Bool = false) -> Focus {
        guard let window, let r = window.firstResponder else { return .board }
        if r === window || r === canvas { return .board }
        // The window's root view has the keys after a click on a button, but also for a control that SwiftUI gave them itself.
        if r === window.contentView { return inControl && (r as? RootHostingView)?.clicked != true ? .control : .board }
        return ChromeWatch.isRead(r) ? .reading : isText(r) ? .text : r is NSSlider ? .slider : .control
    }

    static func isText(_ r: NSResponder) -> Bool {
        r is NSText || r is NSTextField || String(describing: type(of: r)).hasPrefix("WK")
    }

    /// True when the event is used up.
    func take(_ event: NSEvent) -> Bool {
        let key = KeyLike(event)
        let ours = event.window != nil && event.window === app.canvasView?.window
        switch event.type {
        case .keyDown:
            guard ours, !app.window.hasModal, !MenuKeys.isFullScreen(event) else { return false }
            let pens = PenKeys.isPens(event)
            if pens { PenKeys.shared.saw(key) }
            let focus = focusOf(event.window, pens: pens)
            if focus == .text || store.editingId != nil { return false }
            // What the menu bar has (and can do now) is done there.
            if key.meta {
                MenuKeys.refresh(for: event)
                if NSApp.mainMenu?.performKeyEquivalent(with: event) == true { return true }
            }
            return keyDown(key, focus: focus)
        case .keyUp:
            keyUp(key)
            return ours && key.key == " " && Self.focus(event.window, app.canvasView, inControl: app.chromeModel.focused) == .board && store.editingId == nil
        case .flagsChanged:
            tools?.modifiersChanged(shift: key.shift, alt: key.alt)
            hold.keyUp(holdKey(key))
            return false
        default:
            return false
        }
    }

    /// `pens`: the key is a side button of the pen.
    func focusOf(_ window: NSWindow?, pens: Bool) -> Focus {
        if pens, app.canvas?.input.inside == true { return .board }
        return Self.focus(window, app.canvasView, inControl: app.chromeModel.focused)
    }

    private func holdKey(_ k: KeyLike) -> HoldKey { HoldKey(code: k.code, key: k.key, mod: k.meta, alt: k.alt, shift: k.shift) }

    func keyUp(_ key: KeyLike) {
        // A release always ends panning (even if the focus moved onto a control meanwhile).
        if key.key == " " {
            tools?.space(false)
        }
        hold.keyUp(holdKey(key))
    }

    /// True when the key did something here, or must not do anything elsewhere.
    @discardableResult func keyDown(_ key: KeyLike, focus: Focus = .board) -> Bool {
        if focus == .text || store.editingId != nil { return false }
        if focus != .board, Self.controlKeys.contains(key.key), !key.meta { return false }
        // Used up: with a slider in hand they do not delete the selection it belongs to.
        if focus == .slider, key.key == "Backspace" || key.key == "Delete", !key.meta { return true }
        if key.key == " " {
            if key.meta || key.ctrl { return false }
            tools?.space(true)
            return true
        }
        // Before the modifier checks: Alt is held during exactly the gestures Escape must cancel.
        if key.key == "Escape" {
            if focus == .reading { return false }
            if focus == .control, app.chromeModel.openGroup != nil { app.chromeModel.openGroup = nil } else { escape() }
            return true
        }
        if key.key == "F10", key.shift, !key.ctrl, !key.meta, !key.alt, focus == .board, let canvas = app.canvas {
            canvas.openCenteredMenu()
            return true
        }
        if let match = Keymap.matchBinding(key, Keymap.currentBindings()) { return run(match.id, match.binding, key) }
        guard let (dx, dy) = Self.arrows[key.key], !key.ctrl, !key.meta, !key.alt, store.mode != .export, !store.selection.isEmpty else { return false }
        let step = key.shift ? 10.0 : 1
        app.actions.nudge(dx * step, dy * step)
        return true
    }

    private func escape() {
        if app.tools?.cancelGesture() == true { return }
        if store.mode == .export {
            app.actions.cancelExport()
        } else if !store.selection.isEmpty {
            store.setSelection([])
        } else if store.tool != .select {
            app.actions.setTool(.select)
        }
    }

    /// True when the key was used.
    private func run(_ id: CommandId, _ binding: String, _ key: KeyLike) -> Bool {
        let actions = app.actions!
        let exporting = store.mode == .export
        switch id {
        // Navigation and help: allowed everywhere.
        case .zoomIn: actions.zoomIn()
        case .zoomOut: actions.zoomOut()
        case .zoomReset: actions.zoomReset()
        case .zoomToFit: actions.zoomToFit()
        case .help: actions.showHelp()
        // Used up even when they do nothing.
        case .saveBoard: if !exporting { actions.saveBoard() }
        case .openBoard: if !exporting { actions.openBoard() }
        case .export: if !exporting { actions.startExport() }
        default: return exporting ? false : edit(id, binding, key)
        }
        return true
    }

    private func edit(_ id: CommandId, _ binding: String, _ key: KeyLike) -> Bool {
        let actions = app.actions!
        switch id {
        case .undo: actions.undo()
        case .redo: actions.redo()
        case .duplicate: actions.duplicateSelection()
        case .selectAll: actions.selectAll()
        case .lock: actions.lockSelection()
        case .group: actions.groupSelection()
        case .ungroup: actions.ungroupSelection()
        case .delete: actions.deleteSelection()
        case .editText:
            guard store.selection.count == 1, let only = store.selectedElements().first, Self.textTypes.contains(only.type) else { return false }
            store.setEditing(only.id)
        case .forward: actions.reorder(.forward)
        case .backward: actions.reorder(.backward)
        case .front: actions.reorder(.front)
        case .back: actions.reorder(.back)
        case .insertFiles: actions.insertFiles()
        case .insertGraph: actions.insertGraph()
        case .handwritingToLatex: actions.handwritingToLatex()
        case .toggleToolLock: actions.toggleToolLock()
        case .home: actions.goHome()
        default:
            guard let tool = id.tool else { return false }
            if Keymap.isHold(id) {
                hold.press(tool, holdKey(key), needs: Keymap.bindingModifiers(binding), repeat: key.repeat)
                return true
            }
            // Picked for good: a tool held meanwhile does not come back over it.
            hold.drop()
            actions.setTool(tool)
        }
        return true
    }
}

// MARK: - The canvas as a responder

/// The standard Edit commands, whoever sends them (the menu bar, Services, a tablet's key).
extension BoardCanvas: NSUserInterfaceValidations {
    private var canEdit: Bool { store.mode != .export && !store.readOnly }

    func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        guard app != nil, let action = item.action else { return false }
        switch action {
        case #selector(undo(_:)): return canEdit && store.canUndo
        case #selector(redo(_:)): return canEdit && store.canRedo
        case #selector(copy(_:)): return store.mode != .export && !store.selection.isEmpty
        case #selector(cut(_:)), #selector(delete(_:)): return canEdit && !store.selection.isEmpty
        case #selector(paste(_:)): return canEdit
        case #selector(selectAll(_:)): return store.mode != .export && !store.elements.isEmpty
        default: return responds(to: action)
        }
    }

    @objc func undo(_ sender: Any?) { app?.actions.undo() }
    @objc func redo(_ sender: Any?) { app?.actions.redo() }
    @objc func copy(_ sender: Any?) { app?.actions.copy() }
    @objc func cut(_ sender: Any?) { app?.actions.cut() }
    @objc func paste(_ sender: Any?) { app?.actions.paste() }
    @objc func delete(_ sender: Any?) { app?.actions.deleteSelection() }
    override func selectAll(_ sender: Any?) { app?.actions.selectAll() }

    /// (ShortcutHandler sees the keys first.) What nobody wants makes no sound.
    override func keyDown(with event: NSEvent) {
        if KeyLike(event).key == "Tab" {
            if event.modifierFlags.contains(.shift) { window?.selectPreviousKeyView(self) } else { window?.selectNextKeyView(self) }
        }
    }

    override func keyUp(with event: NSEvent) {}

    /// The menu in the middle of the board (Shift+F10).
    func openCenteredMenu() {
        guard let app, !store.viewport.w.isZero else { return }
        ContextMenu.openCentered(app, in: self)
    }
}
