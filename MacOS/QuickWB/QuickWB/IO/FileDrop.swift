import AppKit
import Foundation
import Observation
import SwiftUI

/// Drag and drop onto the board (initDragAndDrop of src/io/files.ts): files, pictures and files promised by other apps, and
/// text. The canvas forwards what is dragged over it (BoardDropTarget); DropHintView shows `hint`.
@MainActor @Observable final class FileDrop: BoardDropTarget {
    /// What letting go would do, while something is over the board.
    private(set) var hint: String?

    @ObservationIgnored private unowned let app: BoardApp

    init(_ app: BoardApp) { self.app = app }

    var dropTypes: [NSPasteboard.PasteboardType] {
        [.fileURL] + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) } + PasteboardFiles.pictureTypes + [.string]
    }

    private enum Kind { case files, text }

    private func kind(_ info: any NSDraggingInfo) -> Kind? {
        // Text moved about inside this app is not meant for the board; neither is anything while a dialog waits.
        if info.draggingSource != nil || app.window.hasModal { return nil }
        guard info.draggingSourceOperationMask.contains(.copy) || info.draggingSourceOperationMask.contains(.generic),
            let type = info.draggingPasteboard.availableType(from: dropTypes)
        else { return nil }
        return type == .string ? .text : .files
    }

    /// Something is over the board.
    func dropUpdated(_ info: any NSDraggingInfo, at: Point) -> NSDragOperation {
        let next = kind(info).map { $0 == .files ? "Drop files to add them" : "Drop text to add it" }
        if hint != next { hint = next }
        return next == nil ? [] : .copy
    }

    /// It left, or was let go.
    func dropEnded() { if hint != nil { hint = nil } }

    func performDrop(_ info: any NSDraggingInfo, at: Point) -> Bool {
        dropEnded()
        guard kind(info) != nil else { return false }
        return take(info.draggingPasteboard, CameraMath.screenToWorld(app.store.camera, at))
    }

    /// Adds what is on the pasteboard, centred on a world point. All of it is taken from the pasteboard before this returns.
    @discardableResult func take(_ board: NSPasteboard, _ world: Point) -> Bool {
        let urls = PasteboardFiles.urls(board)
        if !urls.isEmpty {
            Task { [app] in await FileImport.take(app, urls.map(ImportedFile.url), world) }
            return true
        }
        let pictures = PasteboardFiles.pictures(board)
        let text = board.string(forType: .string)
        let promises = board.readObjects(forClasses: [NSFilePromiseReceiver.self]) as? [NSFilePromiseReceiver] ?? []
        if promises.isEmpty, pictures.isEmpty, text == nil { return false }
        Task { [app] in
            // The original file rather than the picture made of it for dragging.
            let received = await PasteboardFiles.receive(promises)
            defer { if let folder = received.folder { try? FileManager.default.removeItem(at: folder) } }
            if !received.files.isEmpty {
                await FileImport.take(app, received.files.map(ImportedFile.url), world)
            } else if !pictures.isEmpty {
                await FileImport.importFiles(app, pictures, world)
            } else if let text, !text.isEmpty {
                ClipboardIO.pasteText(app, text, world)
            } else if !promises.isEmpty {
                app.toast("The file could not be fetched from the other app.", .error)
            }
        }
        return true
    }
}

/// The hint over the whole board while something is dragged over it. Takes no clicks.
struct DropHintView: View {
    let drop: FileDrop
    /// The last hint, so that it does not go blank while it fades.
    @State private var text = ""

    var body: some View {
        ZStack {
            if drop.hint != nil {
                Card(text: drop.hint ?? text).transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.easeInOut(duration: 0.12), value: drop.hint != nil)
        .onChange(of: drop.hint) { _, now in if let now { text = now } }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    struct Card: View {
        let text: String

        var body: some View {
            ZStack {
                RoundedRectangle(cornerRadius: Theme.radius)
                    .fill(Theme.accent.opacity(0.06))
                    .strokeBorder(Theme.accent, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                Text(text)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .chromeCard()
            }
            .padding(Theme.gap)
        }
    }
}
