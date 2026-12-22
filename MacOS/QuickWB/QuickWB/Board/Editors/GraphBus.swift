import AppKit

/// How the tools ask for a graph's interact mode (src/graph/bus.ts): the graph editor of the board listens; nothing
/// happens on a board without one.
@MainActor enum GraphBus {
    private static let editors: NSMapTable<BoardApp, GraphEditorModel> = .weakToWeakObjects()

    static func listen(_ editor: GraphEditorModel, in app: BoardApp) { editors.setObject(editor, forKey: app) }
    static func stop(_ app: BoardApp) { editors.removeObject(forKey: app) }
    static func editor(of app: BoardApp) -> GraphEditorModel? { editors.object(forKey: app) }

    /// Let the pointer and keyboard pan, zoom or rotate inside this graph element. False: that cannot be done with it.
    @discardableResult
    static func requestGraphInteract(_ id: String, in app: BoardApp) -> Bool { editor(of: app)?.explore(id) ?? false }
}

extension BoardApp {
    /// The board's graph editor, once BoardEditors has made it.
    var graphEditor: GraphEditorModel? { GraphBus.editor(of: self) }
}
