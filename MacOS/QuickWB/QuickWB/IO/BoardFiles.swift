import AppKit
import Foundation
import UniformTypeIdentifiers

/// src/io/files.ts: whole boards to and from .qwb files, and saving the files on a board.
@MainActor enum BoardFiles {
    static let boardType = UTType(Constants.boardUTI) ?? UTType(filenameExtension: Constants.fileExtension, conformingTo: .json) ?? .json

    /// Asks for a file and saves the board to it. False when cancelled or failed (said in a toast).
    @discardableResult static func saveBoardFile(_ app: BoardApp) async -> Bool {
        do {
            return try await saveToFile(app.store.toDocument(), app.store.assets.all(), app.window.nsWindow)
        } catch {
            NSLog("QuickWB: could not save a board file: %@", error.logged)
            app.toast("Could not save the board.", .error)
            return false
        }
    }

    /// The same for a board that is not on screen, or cannot be saved where it belongs. False when cancelled.
    static func saveToFile(_ doc: DocumentData, _ assets: [Asset], _ window: NSWindow?, name: String? = nil) async throws -> Bool {
        let suggested = (name ?? Download.timestampedName("board")) + "." + Constants.fileExtension
        guard let url = await Download.chooseDestination(suggested, boardType, window) else { return false }
        try await Task.detached(priority: .userInitiated) { try Serialize.writeBoard(doc, assets, to: url) }.value
        return true
    }

    /// Load a .qwb file, asking first when that would replace a non-empty board. Never throws.
    @discardableResult static func openBoardFile(_ app: BoardApp, _ file: ImportedFile) async -> Bool {
        let store = app.store
        if store.readOnly {
            store.onRefused?()
            return false
        }
        // Opening a file replaces the board: on a shared one that would be everyone's board.
        if store.access == .live {
            app.toast(Actions.sharedOpenNote, .error)
            return false
        }
        do {
            let (doc, assets) = try await read(file)
            if !store.elements.isEmpty {
                let ok = await app.confirm(
                    title: "Open this board?", message: "Opening a board replaces everything on the current board.", confirmLabel: "Open board", danger: true)
                if !ok { return false }
            }
            // It may have become somebody else's to decide while the question was open.
            guard store.access == .edit else { return false }
            _ = app.tools?.cancelGesture()
            store.setEditing(nil)
            ExportIO.endExport(store)
            store.assets.clear()
            for asset in assets { store.assets.put(asset) }
            store.loadDocument(doc)
            if doc.camera == nil { BoardActions.zoomToFit(store) }
            app.toast("Board opened")
            return true
        } catch {
            app.toast((error as? BoardFileError)?.message ?? "Could not open the board.", .error)
            return false
        }
    }

    /// The board in a .qwb file; throws BoardFileError with a message for the user.
    static func read(_ file: ImportedFile) async throws -> (doc: DocumentData, assets: [Asset]) {
        try await Task.detached(priority: .userInitiated) {
            switch file {
            case .data(let data, _, _): return try Serialize.deserializeBoard(data)
            case .url(let url):
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                // All of it now: the board must not change with the file.
                return try Serialize.deserializeBoard(Data(contentsOf: url))
            }
        }.value
    }

    /// Pick a .qwb file and load it. If the current board is not empty, asks first: opening replaces it.
    static func openBoardDialog(_ app: BoardApp) async {
        guard let url = await pickBoardFiles(app.window.nsWindow, multiple: false).first else { return }
        await openBoardFile(app, .url(url))
    }

    /// The open panel for .qwb files (and the same content under a .json name).
    static func pickBoardFiles(_ window: NSWindow?, multiple: Bool = true) async -> [URL] {
        await Download.pickFiles([boardType, .json], multiple, nil, window)
    }

    /// Save the asset behind a 'file' element under its original name.
    static func downloadFileElement(_ app: BoardApp, _ elementId: String) async {
        guard case .file(let assetId, let name, _, _)? = app.store.getElement(elementId)?.content else { return }
        guard let asset = app.store.assets.get(assetId) else { return app.toast("The file data is missing.", .error) }
        let file = [name, asset.name].first { !$0.isEmpty } ?? "file"
        guard let url = await Download.chooseDestination(file, nil, app.window.nsWindow) else { return }
        do { try await Download.write(asset.data, to: url, fromElsewhere: true) } catch { app.toast("Could not save the file.", .error) }
    }
}
