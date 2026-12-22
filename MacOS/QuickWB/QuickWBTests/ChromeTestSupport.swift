import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// A board in a window that is never shown, for the tests of UI/.
@MainActor final class ChromeBench {
    let window: WindowModel
    let app: BoardApp
    var store: Store { app.store }
    var actions: Actions { app.actions }
    var model: ChromeModel { app.chromeModel }

    init(_ elements: [WBElement] = [], linkGuest: Bool = false) {
        _ = NSApplication.shared
        ShellTestSupport.prepare()
        ChromeWatch.shared.refresh()
        ChromeWatch.shared.focused(nil)
        window = WindowModel(route: .board(id: nil))
        app = BoardApp(window: window, linkGuest: linkGuest)
        window.board = app
        store.setViewport(Viewport(w: 1200, h: 800))
        store.setCamera(Camera(x: 0, y: 0, z: 1))
        if !elements.isEmpty {
            // Without an undo step of its own.
            store.loadDocument(DocumentData(elements: elements, camera: Camera(x: 0, y: 0, z: 1)))
        }
        model.style.refresh()
    }

    deinit { MainActor.assumeIsolated { app.dispose() } }

    /// Undoable steps from here on.
    func steps(_ work: () throws -> Void) rethrows -> Int {
        let before = depth
        try work()
        return depth - before
    }

    private var depth: Int {
        let selection = store.selection
        var n = 0
        while store.canUndo { store.undo(); n += 1 }
        for _ in 0..<n { store.redo() }
        if n > 0 { store.setSelection(selection) }
        return n
    }

    static func style(_ change: (inout Style) -> Void) -> Style {
        var style = Build.style
        change(&style)
        return style
    }

    static func shape(_ id: String, _ kind: ShapeKind = .rect, x: Double = 0, y: Double = 0, w: Double = 100, h: Double = 60, text: String = "", _ change: (inout Style) -> Void = { _ in }) -> WBElement {
        WBElement(ElementData(id: id, x: x, y: y, w: w, h: h, style: style(change), content: .shape(kind, text: text)))
    }

    static func json(_ json: JSONValue) throws -> WBElement { try Build.element(json) }

    static func path(_ id: String, x: Double = 0, y: Double = 0, highlighter: Bool = false, stroke: String = "ink") throws -> WBElement {
        try json([
            "id": .string(id), "type": "path", "x": .number(x), "y": .number(y), "w": 40, "h": 20, "rotation": 0, "highlighter": .bool(highlighter),
            "points": [0, 0, 20, 20, 40, 0], "style": ["stroke": .string(stroke), "strokeWidth": .number(highlighter ? 10 : 2), "opacity": 1],
        ])
    }

    static func page(_ id: String, x: Double = 0, y: Double = 0, locked: Bool = false) throws -> WBElement {
        try json(["id": .string(id), "type": "image", "x": .number(x), "y": .number(y), "w": 200, "h": 300, "assetId": "pdf1", "page": 1, "locked": .bool(locked)])
    }
}

extension [MenuEntry] {
    /// One word or two per line: "Cut", "-", "(note)", "# heading", "Undo!" (disabled), "x On" (checked).
    var chromeText: [String] {
        map { entry in
            switch entry {
            case .separator: "-"
            case .heading(let text): "# \(text)"
            case .note(let text): "(\(text))"
            case .item(let item): (item.checked == true ? "x " : "") + item.label + (item.disabled ? "!" : "") + (item.submenu == nil ? "" : " >")
            }
        }
    }

    @MainActor func chromeRun(_ label: String, file: StaticString = #filePath, line: UInt = #line) {
        for case .item(let item) in self where item.label == label { return item.onSelect() }
        XCTFail("no \(label)", file: file, line: line)
    }
}
