import Foundation

/// A file that was picked, dropped or pasted: the web's `File`.
enum ImportedFile: Sendable {
    case url(URL)
    /// From the pasteboard, or promised by another app.
    case data(Data, name: String, mime: String)
}

/// Every user-triggerable command of a board (`Actions` of src/app.ts, bodies from src/main.ts). Toolbar, menus,
/// shortcuts and the context menu call these and nothing else to change the board.
///
/// Work that other modules do is reached through the hooks below: the board screen sets them once the modules
/// exist. A command whose hook is not set does nothing.
@MainActor final class Actions {
    private unowned let app: BoardApp
    private var store: Store { app.store }

    init(_ app: BoardApp) { self.app = app }

    // MARK: hooks

    // Set from IO/ClipboardIO.
    var copySelection: (() -> Void)?
    var cutSelection: (() -> Void)?
    var pasteFromMenu: (() -> Void)?
    // Set from IO/FileImport and IO/BoardFiles.
    var insertFilesDialog: (() -> Void)?
    /// Files, and the world point to centre them on (nil: the middle of the view).
    var importFilesAt: (([ImportedFile], Point?) -> Void)?
    var openBoardDialog: (() -> Void)?
    var saveBoardFile: (() -> Void)?
    /// Save the payload of the 'file' element with this id.
    var downloadFileElement: ((String) -> Void)?
    // Set from IO/ExportIO and PDF/AnnotatedPDF.
    var beginExport: (() -> Void)?
    var endExport: (() -> Void)?
    /// The PDF asset whose page is selected (selectedPdfAsset of src/pdf/export.ts).
    var selectedPdfAsset: (() -> String?)?
    var exportAnnotatedPdf: ((String) -> Void)?
    // Set from Solve/.
    /// solveAvailable(): an account's settings are attached.
    var solveSignedIn: () -> Bool = { false }
    /// Why Solve is off on this board or for the organization's keys in use, or nil (BoardAi.offReason, else SOLVE_OFF_NOTE).
    var solveOffReason: () -> String? = { nil }
    var startSolve: ((Rect) -> Void)?
    var cancelSolveSession: (() -> Void)?
    /// setPendingSelection(rect): the card asks the question about this part of the board.
    var setPendingSelection: ((Rect) -> Void)?
    var startHandwriting: (() -> Void)?
    /// HandwritingSession.unavailableReason().
    var handwritingUnavailableReason: () -> String? = { nil }
    // Set from UI/ShortcutsView.
    var showShortcuts: (() -> Void)?
    /// Leaving for another view. The default asks the window, which asks its leaveHandler first.
    lazy var leaveTo: (Route) -> Void = { [window = app.window] route in
        Task { await window.go(route) }
    }

    static let solveSignInNote = "Solve needs an account: sign in to use it."
    static let sharedOpenNote = "Opening a board file would replace this shared board for everyone. Import it as a new board on the home page instead."

    /// Commands that change the board do nothing on a view-only board but say why (before any file picker or work).
    private func editing(_ body: () -> Void) {
        if store.readOnly { store.onRefused?() } else { body() }
    }

    // MARK: editing

    /// Undo during a drag cancels just the drag (it holds pre-gesture originals).
    func undo() { if app.tools?.cancelGesture() != true { store.undo() } }
    func redo() { if app.tools?.cancelGesture() != true { store.redo() } }
    func deleteSelection() { editing { BoardActions.deleteSelection(store) } }
    func duplicateSelection() { editing { BoardActions.duplicateSelection(store) } }
    func selectAll() { BoardActions.selectAll(store) }
    /// Lock the selected elements so they stay put while drawing on top of them.
    func lockSelection() { editing { BoardActions.lockSelection(store) } }
    /// Make the selected elements one unit (they are selected, moved and deleted together).
    func groupSelection() { editing { BoardActions.groupSelection(store) } }
    func ungroupSelection() { editing { BoardActions.ungroupSelection(store) } }
    /// Unlock a locked element (context menu).
    func unlockElement(_ id: String) { editing { BoardActions.unlockElement(store, id) } }
    /// Unlock every locked element and select them.
    func unlockAll() { editing { BoardActions.unlockAll(store) } }
    func copy() { copySelection?() }
    func cut() { editing { cutSelection?() } }
    func paste() { editing { pasteFromMenu?() } }
    func reorder(_ direction: BoardActions.ReorderDirection) { editing { BoardActions.reorderSelection(store, direction) } }
    /// Screen points.
    func nudge(_ dxScreen: Double, _ dyScreen: Double) { editing { BoardActions.nudgeSelection(store, dxScreen, dyScreen) } }
    /// Style change from the style panel (strokeWidth / fontSize in screen points). `preview`: a slider still being
    /// dragged, not committed yet.
    func setStyle(_ patch: StylePatch, preview: Bool = false) { editing { BoardActions.applyStyle(store, patch, preview: preview) } }

    /// Remove everything (asks first; undoable).
    func clearBoard() {
        editing {
            guard !store.elements.isEmpty else { return }
            let live = store.access == .live
            Task { [app] in
                let ok = await app.confirm(
                    title: "Clear the board?",
                    message: live ? "Everything on the board is removed for everyone on it. You can undo this."
                        : "Everything on the board will be removed. You can undo this.",
                    confirmLabel: "Clear board", danger: true)
                if ok { BoardActions.clearBoard(app.store) }
            }
        }
    }

    // MARK: tools

    /// Why the Solve tool cannot be used now (solve/availability.ts).
    struct SolveBlock: Equatable, Sendable {
        enum Kind: Sendable {
            /// A viewer of a shared board: nothing may be written on it.
            case view
            /// Signed out: Solve's key and settings live in an account.
            case signin
            /// Off for this board (organization policy), or for the organization's shared keys in use.
            case off
        }
        let kind: Kind
        let reason: String
    }

    func solveBlock() -> SolveBlock? {
        if store.readOnly { return SolveBlock(kind: .view, reason: LiveStatus.viewOnlyMessage) }
        if !solveSignedIn() { return SolveBlock(kind: .signin, reason: Self.solveSignInNote) }
        return solveOffReason().map { SolveBlock(kind: .off, reason: $0) }
    }

    /// The reason to show on the Solve button, or nil. `setTool(.solve)` says it instead of arming the tool.
    func solveUnavailable() -> String? { solveBlock()?.reason }

    func setTool(_ tool: ToolId) {
        guard tool == .solve else { return store.setTool(tool) }
        if let blocked = solveBlock() {
            switch blocked.kind {
            case .view: store.onRefused?()
            case .signin: app.toast(blocked.reason, .error)
            case .off: app.toast(blocked.reason)
            }
            return
        }
        // What was selected becomes the selection of the question (the tool itself holds none).
        let box = store.tool == .solve ? nil : Elements.contentBounds(store.selectedElements())
        store.setTool(.solve)
        guard let box else { return }
        let rect = Geometry.expandRect(box, max(box.w, box.h) * 0.04)
        store.setSolve(SolveState(rect: rect, phase: .ready))
        setPendingSelection?(rect)
    }

    func toggleToolLock() { store.setToolLocked(!store.toolLocked) }

    // MARK: view

    /// The part of the board the floating cards leave free, in screen points.
    var freeArea: Rect { app.chrome.freeArea(store.viewport.w, store.viewport.h) }

    func zoomIn() { BoardActions.zoomStep(store, 1) }
    func zoomOut() { BoardActions.zoomStep(store, -1) }
    func zoomReset() { BoardActions.zoomReset(store) }
    func zoomToFit() { BoardActions.zoomToFit(store, freeArea) }
    func toggleTheme() { store.setTheme(store.theme == .dark ? .light : .dark) }

    // MARK: files

    /// Pick images, PDFs or any files to add to the board.
    func insertFiles() { editing { insertFilesDialog?() } }
    /// Add already-chosen files (drop, paste) centred on a world point (default: the middle of the view).
    func importFiles(_ files: [ImportedFile], _ at: Point? = nil) { importFilesAt?(files, at) }
    /// Open a .qwb file (replaces the board, after asking if it is not empty).
    func openBoard() {
        editing {
            // It would replace the board for everyone on it.
            if store.access == .live { return app.toast(Self.sharedOpenNote, .error) }
            openBoardDialog?()
        }
    }
    /// With what is being typed into the graph panel: the menu bar does not take the focus from it, as a press on the web does.
    func saveBoard() {
        app.graphEditor?.focus.commit()
        saveBoardFile?()
    }
    /// Save the payload of a 'file' element.
    func downloadFile(_ elementId: String) { downloadFileElement?(elementId) }

    /// Choose a crop for a PNG / PDF; with a PDF page selected, "Export" means that PDF, annotations and all.
    func startExport() {
        guard store.mode != .export else { return }
        if let pdf = selectedPdfAsset?() { exportAnnotatedPdf?(pdf) } else { beginExport?() }
    }
    func cancelExport() { endExport?() }

    /// Put a new interactive graph in the middle of the view and select it. With a text box selected (typically an
    /// equation), it plots what that says.
    func insertGraph() {
        editing {
            let area = freeArea
            let selected = store.selectedElements()
            let text = selected.count == 1 && selected[0].type == .text ? selected[0].text ?? "" : ""
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return BoardActions.insertGraph(store, area) }
            if let content = GraphFromText.graphFromText(text) { return BoardActions.insertGraph(store, area, content) }
            app.toast("That text cannot be graphed, so here is a blank graph.")
            BoardActions.insertGraph(store, area)
        }
    }

    // MARK: solve

    /// Solve what is inside a world rectangle (the solve tool's highlight).
    func solveRegion(_ region: Rect) { editing { startSolve?(region) } }
    /// The selection waits for its question. No-op without a selection.
    func solveSelection() { editing { if !store.selection.isEmpty { setTool(.solve) } } }
    func cancelSolve() { cancelSolveSession?() }
    /// Replace the selected pen strokes with the LaTeX they spell.
    func handwritingToLatex() { editing { startHandwriting?() } }
    /// Why `handwritingToLatex` cannot run now, or nil.
    func handwritingUnavailable() -> String? { store.readOnly ? LiveStatus.viewOnlyMessage : handwritingUnavailableReason() }

    // MARK: other views

    func showHelp() { showShortcuts?() }
    /// Save and show the home page with every board.
    func goHome() { leaveTo(.home) }
    func openAccount() { leaveTo(.account) }
    /// The Solve settings (API key, model ...) are in the account page's AI section.
    func openSolveSettings() {
        guard solveSignedIn() else { return app.toast(Self.solveSignInNote, .error) }
        leaveTo(.account(section: "ai"))
    }
}
