import AppKit
import Foundation

/// What text fields and web views answer to for Undo and Redo; AppKit declares it nowhere.
@objc private protocol TextUndo {
    func undo(_ sender: Any?)
    func redo(_ sender: Any?)
}

/// One line of the menu bar.
struct BarItem: Identifiable {
    enum Kind { case separator, action, toggle(Bool), submenu([BarItem]) }
    var id: String
    var title = ""
    var kind = Kind.action
    /// "Mod+Shift+Z": the key equivalent, always with Command in it. Other keys are the board's own
    /// (Board/ShortcutHandler): in the menu bar they would be taken from every text field.
    var binding: String?
    /// Control, too: no command of the board has it.
    var control = false
    var enabled = true
    /// A tooltip, such as why the command cannot be used now.
    var help: String?
    var run: @MainActor () -> Void = {}
}

/// What is in the menu bar for the window in front, as data. AppCommands draws it; reading it in a view's body
/// follows everything it depends on.
@MainActor struct MenuBar {
    /// The window in front, when it is one with a board or a page in it.
    let window: WindowModel?
    /// The board in it. nil under a dialog: nothing behind that changes.
    let app: BoardApp?
    /// The keys go to a text field, the text being typed on the board, or the equation field.
    let text: Bool
    /// They go to text that can only be read: Copy and Select All are for it.
    var reading = false

    static var current: MenuBar {
        let watch = ChromeWatch.shared
        // Looked up again when a shortcut is rebound, and whenever the menu bar opens.
        _ = (watch.keys, watch.menus)
        let window = watch.otherWindow ? nil : AppModel.shared.frontWindow
        return MenuBar(window: window, app: window?.hasModal == true ? nil : window?.board, text: watch.textFocused, reading: watch.textRead)
    }

    private var state: StoreState? { app?.state }
    private var exporting: Bool { state?.mode == .export }
    private var blocked: Bool { window?.hasModal == true }
    /// The board can be changed right now.
    private var editable: Bool { state != nil && !exporting && state?.readOnly == false }
    private var selection: SelectionSummary { state?.selection ?? SelectionSummary() }

    /// The first of a command's keys with Command in it.
    static func binding(_ id: CommandId) -> String? {
        // A tool that is active only while its key is held needs to see the key go up again.
        if Keymap.holdable(id), Keymap.isHold(id) { return nil }
        return Keymap.bindingsOf(id).first { $0.hasPrefix("Mod+") }
    }

    /// `finishText`: the text being typed on the board is finished first, as with a press on the board's own menu.
    /// `inText`: the keys work while text is typed, too.
    private func command(
        _ id: CommandId, _ title: String, enabled: Bool, help: String? = nil, kind: BarItem.Kind = .action, inText: Bool = false, finishText: Bool = true,
        _ run: @escaping @MainActor (BoardApp) -> Void
    ) -> BarItem {
        BarItem(id: id.rawValue, title: title, kind: kind, binding: text && !inText ? nil : Self.binding(id), enabled: enabled && app != nil, help: help) {
            guard let app else { return }
            if finishText, app.store.editingId != nil { app.store.setEditing(nil) }
            run(app)
        }
    }

    private func line(_ n: Int) -> BarItem { BarItem(id: "line\(n)", kind: .separator) }

    // MARK: File

    /// The parts of the File menu, with a line between them (each in its own place of the system's File menu).
    func file() -> [[BarItem]] {
        let model = AppModel.shared
        let onBoard = window?.board != nil
        let chrome = app?.chromeModel
        let shown = state != nil && !exporting
        return [
            [
                BarItem(id: "newBoard", title: "New Board", binding: "Mod+N", enabled: !blocked) { AppCommandHooks.newBoard(window) },
                BarItem(id: "newWindow", title: "New Window", binding: "Mod+Shift+N") { model.openWindow(.home) },
                BarItem(id: "home", title: "Home", binding: Self.binding(.home), enabled: window != nil && !blocked && window?.route != .home && app?.linkGuest != true) {
                    if let app { app.actions.goHome() } else if let window { Task { await window.go(.home) } }
                },
                line(1),
                BarItem(id: "openBoard", title: "Open Board File…", binding: Self.binding(.openBoard), enabled: !blocked && (!onBoard || editable)) {
                    if let app { Self.finishText(app); app.actions.openBoard() } else { AppCommandHooks.openFiles(window) }
                },
                BarItem(id: "openLink", title: "Open Link…", binding: "Mod+Shift+O", enabled: !blocked) { AppCommandHooks.openLink(window) },
            ],
            [
                BarItem(id: "close", title: "Close", binding: "Mod+W") { NSApp.keyWindow?.performClose(nil) },
                command(.saveBoard, "Save Board File…", enabled: shown, inText: true) { $0.actions.saveBoard() },
                BarItem(id: "rename", title: "Rename Board…", enabled: chrome?.rename != nil && !exporting) { if let chrome { Task { await chrome.askRename() } } },
            ],
            [
                BarItem(id: "import", title: "Import Boards…", enabled: !blocked) { AppCommandHooks.importBoards(window) },
                command(.export, "Export PNG / PDF…", enabled: shown, inText: true) { $0.actions.startExport() },
            ],
            [
                BarItem(id: "share", title: "Share…", enabled: chrome?.share != nil && !exporting) {
                    if let app { Self.finishText(app) }
                    chrome?.share?()
                },
            ],
        ]
    }

    private static func finishText(_ app: BoardApp) { if app.store.editingId != nil { app.store.setEditing(nil) } }

    // MARK: Edit

    /// Undo, Cut, Copy ... belong to what has the keys: to text with the keys every Mac app has, whatever they are
    /// bound to on the board.
    private func shared(_ id: String, _ title: String, _ keys: String?, board: CommandId?, _ selector: Selector, enabled: Bool, read: Bool = false, _ run: @escaping @MainActor (BoardApp) -> Void) -> BarItem {
        let toText = text || app == nil || (read && reading)
        return BarItem(id: id, title: title, binding: toText ? keys : board.map(Self.binding) ?? keys, enabled: toText || enabled) {
            if !toText, let app { run(app) } else { NSApp.sendAction(selector, to: nil, from: nil) }
        }
    }

    /// Undo and Redo, and the rest of the Edit menu.
    func edit() -> [[BarItem]] {
        let some = !selection.isEmpty && !exporting
        var undo = shared("undo", "Undo", "Mod+Z", board: .undo, #selector(TextUndo.undo), enabled: editable && state?.canUndo == true) { $0.actions.undo() }
        var redo = shared("redo", "Redo", "Mod+Shift+Z", board: .redo, #selector(TextUndo.redo), enabled: editable && state?.canRedo == true) { $0.actions.redo() }
        // The text being typed on the board has a history of its own.
        if text, let editor = app?.textEditor {
            let (plainUndo, plainRedo) = (undo.run, redo.run)
            undo.run = { if !editor.isEditing || !editor.undo() { plainUndo() } }
            redo.run = { if !editor.isEditing || !editor.redo() { plainRedo() } }
        }
        return [[undo, redo], [
            shared("cut", "Cut", "Mod+X", board: nil, #selector(NSText.cut), enabled: some && editable, read: true) { $0.actions.cut() },
            shared("copy", "Copy", "Mod+C", board: nil, #selector(NSText.copy(_:)), enabled: some, read: true) { $0.actions.copy() },
            shared("paste", "Paste", "Mod+V", board: nil, #selector(NSText.paste), enabled: editable) { $0.actions.paste() },
            command(.duplicate, "Duplicate", enabled: some && editable) { $0.actions.duplicateSelection() },
            shared("delete", "Delete", nil, board: .delete, #selector(NSText.delete), enabled: some && editable) { $0.actions.deleteSelection() },
            shared("selectAll", "Select All", "Mod+A", board: .selectAll, #selector(NSText.selectAll), enabled: !exporting && state?.isEmpty == false, read: true) { $0.actions.selectAll() },
            line(2),
            command(.editText, "Edit Text", enabled: editable && editableText != nil, finishText: false) { app in if let id = editableText { app.store.setEditing(id) } },
            command(.handwritingToLatex, "Turn Handwriting into LaTeX", enabled: editable && selection.hasPenStroke && app?.actions.handwritingUnavailable() == nil,
                    help: selection.hasPenStroke ? app?.actions.handwritingUnavailable() : nil) { $0.actions.handwritingToLatex() },
            BarItem(id: "solveSelection", title: "Solve Selection", enabled: editable && some) { app?.actions.solveSelection() },
            line(3),
            command(.lock, "Lock", enabled: some && editable) { $0.actions.lockSelection() },
            BarItem(id: "unlockAll", title: "Unlock All", enabled: editable && state?.anyLocked == true) { app?.actions.unlockAll() },
            command(.group, "Group", enabled: some && editable && selection.canGroup) { $0.actions.groupSelection() },
            command(.ungroup, "Ungroup", enabled: some && editable && selection.canUngroup) { $0.actions.ungroupSelection() },
            line(4),
            BarItem(id: "clearBoard", title: "Clear Board…", enabled: editable && state?.isEmpty == false) { app?.actions.clearBoard() },
        ]]
    }

    /// The only selected element, when it holds text (the Enter key of src/ui/shortcuts.ts).
    private var editableText: String? {
        guard state?.editingId == nil, !selection.types.isDisjoint(with: [.text, .rect, .ellipse, .diamond, .note]) else { return nil }
        return selection.onlyId
    }

    // MARK: Insert, Arrange, Tools

    func insert() -> [BarItem] {
        [
            command(.insertFiles, "Image, PDF or File…", enabled: editable) { $0.actions.insertFiles() },
            command(.insertGraph, "Graph", enabled: editable) { $0.actions.insertGraph() },
        ]
    }

    func arrange() -> [BarItem] {
        let some = editable && !selection.isEmpty
        return [
            command(.front, "Bring to Front", enabled: some) { $0.actions.reorder(.front) },
            command(.forward, "Bring Forward", enabled: some) { $0.actions.reorder(.forward) },
            command(.backward, "Send Backward", enabled: some) { $0.actions.reorder(.backward) },
            command(.back, "Send to Back", enabled: some) { $0.actions.reorder(.back) },
        ]
    }

    /// As in the toolbar: a viewer has only Select and Pan.
    func tools() -> [BarItem] {
        let tool = state?.tool
        func item(_ id: ToolId) -> BarItem {
            let reason = id == .solve ? app?.actions.solveUnavailable() : nil
            return command(.tool(id), ShortcutList.toolLabel(id).capitalized, enabled: !exporting && (editable || id == .select || id == .hand), help: reason, kind: .toggle(tool == id)) { $0.actions.setTool(id) }
        }
        return [item(.select), item(.hand), line(1)] + [.pen, .pencil, .highlighter, .eraser].map(item) + [line(2)]
            + [.rect, .ellipse, .diamond, .arrow, .line].map(item) + [line(3)] + [.text, .note, .solve].map(item)
            + [line(4), command(.toggleToolLock, "Keep Tool Active", enabled: editable, kind: .toggle(state?.toolLocked == true)) { $0.actions.toggleToolLock() }]
    }

    // MARK: View, Help

    func view() -> [BarItem] {
        let onBoard = app != nil
        let theme = window?.theme
        let wheel = ChromeWatch.shared.wheelMode
        func zoom(_ id: CommandId, _ title: String, _ enabled: Bool, _ run: @escaping @MainActor (Actions) -> Void) -> BarItem {
            command(id, title, enabled: enabled, inText: true, finishText: false) { run($0.actions) }
        }
        return [
            zoom(.zoomIn, "Zoom In", onBoard) { $0.zoomIn() },
            zoom(.zoomOut, "Zoom Out", onBoard) { $0.zoomOut() },
            zoom(.zoomReset, "Zoom to 100%", onBoard) { $0.zoomReset() },
            zoom(.zoomToFit, "Zoom to Fit", state?.isEmpty == false) { $0.zoomToFit() },
            line(1),
            BarItem(id: "theme", title: "Theme", kind: .submenu([ThemeName.light, .dark].map { name in
                BarItem(id: "theme.\(name.rawValue)", title: name.rawValue.capitalized, kind: .toggle(theme == name), enabled: window != nil) {
                    if let board = window?.board { board.store.setTheme(name) } else { window?.theme = name }
                }
            })),
            BarItem(id: "wheel", title: "Scroll Wheel", kind: .submenu(AppPrefs.wheelModes.map { mode, label in
                BarItem(id: "wheel.\(mode.rawValue)", title: label, kind: .toggle(wheel == mode), help: ChromeWatch.wheelNote) { ChromeWatch.shared.setWheelMode(mode) }
            })),
            line(2),
            // (AppKit is told to add none of its own: QuickWBApp.)
            BarItem(id: "fullScreen", title: window?.isFullScreen == true ? "Exit Full Screen" : "Enter Full Screen", binding: "Mod+F", control: true, enabled: window != nil) {
                window?.nsWindow?.toggleFullScreen(nil)
            },
        ]
    }

    func help(_ settings: @escaping @MainActor () -> Void) -> [BarItem] {
        [BarItem(id: "help", title: "Keyboard Shortcuts", binding: Self.binding(.help), enabled: !blocked) {
            if let app { app.actions.showHelp() } else { settings() }
        }]
    }

    func account() -> [BarItem] {
        let signedIn = window?.visit?.startup.user != nil
        return [BarItem(id: "account", title: "Account…", enabled: signedIn && !blocked && window?.route.isAccount == false) {
            if let app { app.actions.openAccount() } else if let window { Task { await window.go(.account) } }
        }]
    }
}

/// What the File menu needs of other parts of the app.
@MainActor enum AppCommandHooks {
    /// A new board: on the home page as its button makes one, from elsewhere in a new window.
    static var newBoard: (WindowModel?) -> Void = { window in withHome(window) { $0.newBoard() } }
    /// Adds .qwb files to the home page.
    static var importBoards: (WindowModel?) -> Void = { window in withHome(window) { home in Task { await home.pickImport() } } }
    /// Opens a .qwb file while no board is in front.
    static var openFiles: (WindowModel?) -> Void = { window in
        Task {
            let files = await BoardFiles.pickBoardFiles(window?.nsWindow, multiple: false)
            if !files.isEmpty { AppModel.shared.openFiles(files) }
        }
    }

    /// The home page of `window`, else of a new window, once its boards are there.
    static func withHome(_ window: WindowModel?, _ work: @escaping @MainActor (HomeModel) -> Void) {
        if let home = HomeModel.on(window) { return work(home) }
        let model = AppModel.shared
        model.openWindow(.home)
        guard let opened = model.windows.last else { return }
        Task { [weak opened] in
            for _ in 0..<150 {
                guard let opened, model.windows.contains(where: { $0 === opened }), opened.route == .home else { return }
                if let home = HomeModel.on(opened), home.phase == .ready { return work(home) }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    /// Asks for a link to a board, or a share link, and shows what it leads to.
    static func openLink(_ window: WindowModel?) {
        let model = AppModel.shared
        if window == nil { model.openStartWindow() }
        guard let window = window ?? model.windows.last else { return }
        Task {
            let link = await window.prompt(title: "Open link", label: "Link", placeholder: model.serverURL.absoluteString + Contract.linkUrlPrefix + "…", confirmLabel: "Open") { text in
                switch Route.parseLink(text, server: model.serverURL) {
                case .route: ""
                case .otherServer(let host): "That link belongs to \(host). This app is connected to \(model.serverName)."
                case .notALink: "That is not a QuickWB link."
                }
            }
            if let link { model.openLink(link) }
        }
    }
}
