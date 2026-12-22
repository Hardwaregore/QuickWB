import AppKit
import XCTest

@testable import QuickWB

/// The board with "Keyboard navigation" of the system settings switched on: Tab goes to every button. AppKit asks for that
/// setting when an app starts, so this has a run of its own (`e2e-keyboard` of Tools/testall.sh).
@MainActor final class AppE2EKeyboardTests: XCTestCase {
    private var d: AppDriver!
    private var element: WBElement { d.store.elements.last! }

    override func setUp() async throws {
        try XCTSkipUnless(NSApp.isFullKeyboardAccessEnabled, "needs Keyboard navigation: Tools/testall.sh --only e2e-keyboard")
        try await AppDriver.fresh()
        try await AppDriver.signIn(AppDriver.run().users[0])
        let board = try await AppModel.shared.api.createBoard("Keys")
        d = try await AppDriver.openBoard(.board(id: board.id), theme: .light)
        await d.key("r")
        await d.drag(Point(500, 350), Point(700, 450))
        XCTAssertEqual(d.store.selection, [element.id])
        // (`focused` has an answer only after somebody asked for the controls.)
        _ = d.controls()
    }

    override func tearDown() async throws {
        await d?.close()
        d = nil
    }

    /// What VoiceOver says has the keys.
    private var focused: String { (d.window.accessibilityFocusedUIElement as? NSObject)?.value(forKey: "accessibilityLabel") as? String ?? "" }

    private func tab(to label: String, file: StaticString = #filePath, line: UInt = #line) async {
        d.window.makeFirstResponder(d.canvas)
        for _ in 0..<60 {
            await d.key("Tab")
            if focused == label { return }
        }
        XCTFail("Tab never comes to \(label)", file: file, line: line)
    }

    func testTheToolbar() async throws {
        let x = element.x, camera = d.store.camera
        await tab(to: "Select")
        XCTAssertEqual(ShortcutHandler.focus(d.window, d.canvas, inControl: d.app.chromeModel.focused), .control)
        await d.key("Right")
        XCTAssertEqual(focused, "Pan")
        await d.key("Space")
        XCTAssertEqual(d.store.tool, .hand)
        await d.key("End")
        XCTAssertEqual(focused, "Keep tool active")
        await d.key("Home")
        XCTAssertEqual(focused, "Select")
        await d.key("Left")
        XCTAssertEqual(focused, "Keep tool active")
        // None of these keys was the board's as well.
        XCTAssertEqual(element.x, x)
        XCTAssertEqual(d.store.camera, camera)
        // Letters are the board's all the same.
        await d.key("p")
        XCTAssertEqual(d.store.tool, .pen)
        XCTAssertEqual(focused, "Keep tool active")
    }

    func testAGroupOfTools() async throws {
        await d.key("v")
        await tab(to: "Shapes \u{2014} Rectangle")
        await d.key("Down")
        try await d.until("the shapes") { self.d.app.chromeModel.openGroup == .shapes && self.focused == "Rectangle" }
        await d.key("Right")
        XCTAssertEqual(focused, "Ellipse")
        XCTAssertEqual(element.x, 500, "the arrow moved the selection")
        await d.key("Space")
        XCTAssertEqual(d.store.tool, .ellipse)
        XCTAssertNil(d.app.chromeModel.openGroup)
        try await d.until("the button to have the keys again") { self.focused == "Shapes \u{2014} Ellipse" }
        // (The shapes fade out.)
        await d.settle(300)
        await d.key("Down")
        try await d.until("the shapes again") { self.d.app.chromeModel.openGroup == .shapes && self.focused == "Ellipse" }
        await d.key("Escape")
        XCTAssertNil(d.app.chromeModel.openGroup)
        XCTAssertEqual(d.store.tool, .ellipse)
        try await d.until("the button to have the keys after Escape") { self.focused == "Shapes \u{2014} Ellipse" }
    }

    func testTheStylePanel() async throws {
        let x = element.x
        await tab(to: "Dashed")
        await d.key("Right")
        XCTAssertEqual(element.style.dash, .dotted)
        await d.key("Home")
        XCTAssertEqual(element.style.dash, .solid)
        await d.key("End")
        XCTAssertEqual(element.style.dash, .dotted)
        let colors = StylePanel.swatches(stroke: true, try XCTUnwrap(d.app.chromeModel.style.content)).0
        await tab(to: StylePanel.colorName(colors[1], stroke: true))
        await d.key("End")
        XCTAssertEqual(element.style.stroke, colors.last)
        await d.key("Home")
        XCTAssertEqual(element.style.stroke, colors[0])
        XCTAssertEqual(element.x, x)
    }

    /// A button that was pressed with the mouse does not keep the keys: the arrows move the selection again.
    func testAfterAClick() async throws {
        let x = element.x
        await tab(to: "Zoom in")
        try await d.press("Select")
        XCTAssertEqual(d.store.tool, .select)
        await d.key("Right")
        XCTAssertEqual(element.x, x + 1)
        // Nor does a board that was clicked after a button.
        await tab(to: "Zoom in")
        await d.click(Point(600, 351))
        await d.key("Right")
        XCTAssertEqual(element.x, x + 2)
    }
}
