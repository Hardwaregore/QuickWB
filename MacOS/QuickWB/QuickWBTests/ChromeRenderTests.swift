import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the cards around a board, with RENDER_DIR set (see ShellRenderTests).
@MainActor final class ChromeRenderTests: XCTestCase {
    private typealias B = ChromeBench

    override func setUpWithError() throws { try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR") }

    private func screen(_ name: String, _ b: B, width: CGFloat = 1440, height: CGFloat = 900) async throws {
        b.model.style.refresh()
        try await ShellRenderTests.render(name, width: width, height: height, settle: .milliseconds(200), Follow(app: b.app) {
            BoardChromeView(app: b.app).coordinateSpace(.named(ChromeLayout.space))
        })
        print("PIECES \(name)", b.app.chrome.pieces.map { "\($0.key) \(Int($0.value.frame.x)),\(Int($0.value.frame.y)) \(Int($0.value.frame.w))x\(Int($0.value.frame.h))" }.sorted())
    }

    /// The board's own theme decides the colours of the swatches.
    private struct Follow<Content: View>: View {
        let app: BoardApp
        @ViewBuilder let content: Content
        @Environment(\.colorScheme) private var scheme
        var body: some View { content.onChange(of: scheme, initial: true) { app.store.setTheme(scheme == .dark ? .dark : .light) } }
    }

    private func bench(_ elements: [WBElement] = []) -> B {
        let b = B(elements)
        b.model.setName("Physics notes")
        b.model.status = .local("saved")
        b.model.rename = { _ in }
        return b
    }

    func testScreens() async throws {
        let b = bench([B.shape("a", x: 700, y: 250, w: 200, h: 130)])
        b.store.setSelection(["a"])
        try await screen("selected", b)
        try await screen("selected-1000", b, width: 1000, height: 700)
        try await screen("selected-720", b, width: 720, height: 480)
        let empty = bench()
        empty.store.setTool(.pen)
        try await screen("pen-empty", empty)
        empty.store.setTool(.rect)
        // Opened when the toolbar is there: the first of the two pictures closes it as it goes.
        empty.model.style.refresh()
        try await ShellRenderTests.render("flyout", width: 1000, height: 500, settle: .milliseconds(400), Follow(app: empty.app) {
            BoardChromeView(app: empty.app).coordinateSpace(.named(ChromeLayout.space))
                .task { try? await Task.sleep(for: .milliseconds(50)); empty.model.openGroup = .shapes }
        })
        empty.store.setTool(.pencil)
        empty.model.style.refresh()
        try await ShellRenderTests.render("flyout-pens", width: 1000, height: 500, settle: .milliseconds(400), Follow(app: empty.app) {
            BoardChromeView(app: empty.app).coordinateSpace(.named(ChromeLayout.space))
                .task { try? await Task.sleep(for: .milliseconds(50)); empty.model.openGroup = .pens }
        })
    }

    func testExport() async throws {
        let b = bench([B.shape("a", x: 100, y: 100, w: 800, h: 400)])
        b.store.setMode(.export)
        b.store.setCrop(ExportIO.autoCrop(b.store.elements))
        try await screen("export", b)
        try await screen("export-900", b, width: 900, height: 700)
        try await screen("export-720", b, width: 720, height: 480)
    }

    func testPanels() async throws {
        let b = bench([
            B.shape("a", text: "x") { $0.stroke = "#e03131"; $0.fill = "#a5d8ff"; $0.dash = .dashed },
            try B.json(["id": "line", "type": "line", "x": 0, "y": 0, "w": 50, "h": 50, "points": [0, 0, 50, 50], "style": ["stroke": "#12ab9f", "strokeWidth": 4, "arrowEnd": "dot"]]),
        ])
        b.actions.groupSelection()
        let panel = HStack(alignment: .top, spacing: 20) { StylePanelView(app: b.app) }.padding(20)
        b.store.setSelection(["a", "line"])
        b.model.style.refresh()
        try await ShellRenderTests.render("panel-mixed", width: 276, Follow(app: b.app) { panel })
        b.store.setSelection(["line"])
        b.model.style.refresh()
        try await ShellRenderTests.render("panel-line", width: 276, Follow(app: b.app) { panel })
        // The ring of the keyboard is there only while text is edited.
        b.store.setEditing("a")
        b.model.style.refresh()
        b.model.style.keyControl = .dash
        try await ShellRenderTests.render("panel-keys", width: 276, Follow(app: b.app) { panel })
        b.store.setEditing(nil)
        // Writing: its button is where Lock was.
        b.store.addElements([try B.path("ink")])
        b.actions.handwritingUnavailableReason = { nil }
        b.store.setSelection(["ink"])
        b.model.style.refresh()
        try await ShellRenderTests.render("panel-ink", width: 276, Follow(app: b.app) { panel })
        b.store.setSelection([])
        b.store.setTool(.text)
        b.model.style.refresh()
        try await ShellRenderTests.render("panel-text", width: 276, Follow(app: b.app) { panel })
    }

    func testDialogs() async throws {
        _ = B()
        Keymap.saveOverrides(Keymap.assignBinding([:], .toolPen, "Mod+J"))
        Keymap.setHold(.toolEraser, true)
        try await ShellRenderTests.render("shortcuts", width: 760, height: 720, ShortcutsView {})
        try await ShellRenderTests.render("settings", width: 760, height: 560, GeneralSettings())
        let defaults = TestSupport.settings("look")
        defaults.set("http://127.0.0.1:9", forKey: AppModel.serverKey)
        func server(_ name: String, _ choice: ServerChoice) async throws {
            try await ShellRenderTests.render("server-\(name)", width: 760, height: 240, SwiftUI.Form { ServerSection(choice: choice) }.formStyle(.grouped))
        }
        let choice = ServerChoice(defaults, fixed: false)
        choice.probe = { _ in .server(SessionInfo(user: nil, signupAllowed: true, signup: .open, features: ServerFeatures(latex: false))) }
        try await server("now", choice)
        choice.address = "http://board.example"
        await choice.check()
        try await server("http", choice)
        choice.address = "https://board.example"
        await choice.check()
        try await server("ok", choice)
        await choice.use(URL(string: "https://board.example/")!)
        try await server("chosen", choice)
        choice.address = AppModel.shared.serverURL.absoluteString
        await choice.check()
        try await server("back", choice)
        Keymap.resetKeymap()
    }
}
