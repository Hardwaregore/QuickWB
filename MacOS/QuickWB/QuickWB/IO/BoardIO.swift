import AppKit
import Foundation

/// Connects files, the clipboard and export to a board: sets every hook of `Actions` that IO/ and PDF/ answer for.
@MainActor enum BoardIO {
    /// Call it once the board's tools exist. Returns the target for things dragged onto the canvas (BoardCanvas.dropTarget)
    /// and for DropHintView.
    static func attach(_ app: BoardApp) -> FileDrop {
        guard let actions = app.actions else { return FileDrop(app) }
        let run = { [weak app] (work: @escaping @MainActor (BoardApp) async -> Void) in
            guard let app else { return }
            Task { await work(app) }
        }
        actions.copySelection = { [weak app] in if let app { ClipboardIO.copySelection(app) } }
        actions.cutSelection = { [weak app] in if let app { ClipboardIO.cutSelection(app) } }
        actions.pasteFromMenu = { run { await ClipboardIO.paste($0) } }
        actions.insertFilesDialog = { run { await FileImport.insertFilesDialog($0) } }
        actions.importFilesAt = { files, at in run { await FileImport.importFiles($0, files, at) } }
        actions.openBoardDialog = { run { await BoardFiles.openBoardDialog($0) } }
        actions.saveBoardFile = { run { await BoardFiles.saveBoardFile($0) } }
        actions.downloadFileElement = { id in run { await BoardFiles.downloadFileElement($0, id) } }
        actions.beginExport = { [weak app] in if let app { ExportIO.beginExport(app.store) } }
        actions.endExport = { [weak app] in if let app { ExportIO.endExport(app.store) } }
        actions.selectedPdfAsset = { [weak app] in app.flatMap { AnnotatedPDF.selectedPdfAsset($0.store) } }
        actions.exportAnnotatedPdf = { id in run { await AnnotatedPDF.exportAnnotatedPdf($0, id) } }
        return FileDrop(app)
    }
}
