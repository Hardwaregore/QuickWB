import AppKit
import Foundation
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// Helpers of the IO and PDF tests.
enum IOTest {
    static func folder(_ name: String = "io") throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "quickwb-\(name)-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    static func rect(_ id: String = Elements.newId(), _ x: Double = 0, _ y: Double = 0, _ w: Double = 100, _ h: Double = 50) -> WBElement {
        WBElement(ElementData(id: id, x: x, y: y, w: w, h: h, style: Elements.defaultPrefs(), content: .shape(.rect, text: "")))
    }

    static func image(_ assetId: String) -> WBElement {
        Elements.createImage(assetId, Rect(x: 0, y: 0, w: 10, h: 10), Elements.defaultPrefs())
    }

    static func asset(_ id: String, _ text: String = "bytes") -> Asset { Asset(id: id, data: Data(text.utf8), mime: "image/png", name: "i.png") }

    /// Waits until `condition` holds.
    @MainActor static func until(_ what: String, seconds: Double = 5, _ condition: () -> Bool) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !condition() {
            if Date() > end { throw Timeout(what: what) }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    struct Timeout: Error { let what: String }
}

/// A board without a screen: a window model, its app, and the panels and pasteboard replaced.
@MainActor final class IOBoard {
    let window: WindowModel
    let app: BoardApp
    var store: Store { app.store }
    let tools = Tools()

    final class Tools: ToolsApi {
        var pointer: Point?
        func cancelGesture() -> Bool { false }
        func isBusy() -> Bool { false }
        func pointerWorld() -> Point? { pointer }
    }

    init(_ viewport: Viewport = Viewport(w: 1200, h: 800)) {
        ShellTestSupport.prepare()
        window = WindowModel(route: .board(id: nil))
        app = BoardApp(window: window)
        app.tools = tools
        app.store.setViewport(viewport)
        window.board = app
    }

    var toasts: [String] { window.toasts.map(\.message) }
    func clearToasts() { for t in window.toasts { window.dismissToast(t.id) } }

    /// Answers the question on screen.
    func answer(_ ok: Bool) async throws -> Kit.ConfirmDialog {
        try await IOTest.until("a question") { self.window.modals.last?.name == "confirm" }
        let dialog = try XCTUnwrap(window.modals.last.flatMap { Mirror(reflecting: $0.view).descendant("storage", "view") as? Kit.ConfirmDialog })
        dialog.finish(ok)
        return dialog
    }

    /// Panels answer with these instead of showing; `asked` is what they were asked for.
    static func panels(save: URL?, open: [URL] = []) -> Asked {
        let asked = Asked()
        Download.chooseDestination = { name, type, _ in
            asked.names.append(name)
            asked.types.append(type?.identifier)
            return save
        }
        Download.pickFiles = { types, multiple, _, _ in
            asked.types.append(contentsOf: types.map(\.identifier))
            asked.multiple = multiple
            return open
        }
        return asked
    }
    final class Asked { var names: [String] = [], types: [String?] = [], multiple = false }
}
