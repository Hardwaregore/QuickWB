import AppKit
import SwiftUI

/// What the editors ask of the canvas they lie on, so that nothing shifts or flickers between the two.
@MainActor struct EditorsCanvas {
    /// The camera of the picture that is on screen now.
    var camera: () -> Camera
    /// The element whose text that picture leaves out.
    var editing: () -> String?
    /// Calls back in the transaction that shows a frame; returns how to stop.
    var onFrame: (@escaping (Camera) -> Void) -> () -> Void
}

extension BoardCanvas {
    var forEditors: EditorsCanvas {
        EditorsCanvas(
            camera: { [weak self, store] in self?.shownCamera ?? store.camera }, editing: { [weak self] in self?.scene.shown?.editingId },
            onFrame: { [weak self] in self?.onFrame($0) ?? {} })
    }
}

/// The editors of one board: the text editor, the equation field and the graph editor. The board screen keeps it as
/// long as the board, shows `BoardEditorsView` right over the canvas (same frame) and `GraphEditorPanel` among the
/// floating cards.
@MainActor final class BoardEditors {
    let text: TextEditorController
    let graph: GraphEditorModel
    let view = EditorLayerView()

    init(app: BoardApp, canvas: EditorsCanvas?) {
        text = TextEditorController(app: app, canvas: canvas)
        graph = GraphEditorModel(app: app, canvas: canvas)
        for part in [graph.interaction.view, text.view] as [NSView] {
            part.autoresizingMask = [.width, .height]
            view.addSubview(part)
        }
    }

    /// The board was left; what was being typed is taken.
    func dispose() {
        graph.dispose()
        text.dispose()
        view.removeFromSuperview()
    }
}

struct BoardEditorsView: NSViewRepresentable {
    let editors: BoardEditors
    init(_ editors: BoardEditors) { self.editors = editors }
    func makeNSView(context: Context) -> NSView { editors.view }
    func updateNSView(_ view: NSView, context: Context) {}
}
