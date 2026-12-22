import AppKit
import XCTest
@testable import QuickWB

/// Pictures to look at (RENDER_DIR).
@MainActor final class EditorsLookTests: XCTestCase {
    override func setUpWithError() throws {
        try XCTSkipIf((ProcessInfo.processInfo.environment["RENDER_DIR"] ?? "").isEmpty, "only with RENDER_DIR")
    }

    private static func style(_ change: (inout Style) -> Void = { _ in }) -> Style {
        var s = Style(
            stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .left, arrowStart: .none, arrowEnd: .none)
        change(&s)
        return s
    }

    func testTextStates() async throws {
        XCTAssert(MathEngine.loadMathNow())
        for theme in [ThemeName.light, .dark] {
            let words = Elements.createText(Point(60, 60), "Select some of this\ntext, שלום too", Self.style())
            let note = Elements.relayout(Elements.createShape(.note, Rect(x: 60, y: 200, w: 220, h: 160), Self.style { $0.fill = "#ffec99" }).with { $0.text = "A note being written, 日本ご"; $0.rotation = 0.15 })
            let math = Elements.createText(Point(400, 60), "Euler: $e^{i\\pi} + 1 = 0$ and $$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$", Self.style())
            let wrong = Elements.relayout(Elements.createShape(.rect, Rect(x: 420, y: 330, w: 200, h: 90), Self.style { $0.fill = "#a5d8ff"; $0.fontSize = 18 }).with { $0.text = "Broken $\\frac{1}{$ formula that is much too long for this small box here" })
            let bench = EditorsBench([words, note, math, wrong], theme: theme)
            bench.store.setEditing(words.id)
            bench.input?.setSelectedRange(NSRange(location: 7, length: 28))
            EditorsBench.save(bench.screenshot(), "look-selection-\(theme.rawValue)")
            bench.store.setEditing(note.id)
            let end = bench.input?.string.utf16.count ?? 0
            bench.input?.setMarkedText("にほん", selectedRange: NSRange(location: 3, length: 0), replacementRange: NSRange(location: end - 1, length: 1))
            EditorsBench.save(bench.screenshot(), "look-marked-\(theme.rawValue)")
            bench.store.setEditing(math.id)
            await bench.turn(50)
            EditorsBench.save(bench.screenshot(), "look-math-\(theme.rawValue)")
            bench.store.setEditing(wrong.id)
            await bench.turn(50)
            EditorsBench.save(bench.screenshot(), "look-wrong-\(theme.rawValue)")
            bench.close()
        }
    }

    /// A formula on the board, then the same one in the field, light and dark, straight and turned.
    func testFieldOverFormula() async throws {
        XCTAssert(MathEngine.loadMathNow())
        for theme in [ThemeName.light, .dark] {
            let bench = EditorsBench(camera: Camera(x: 0, y: 0, z: 1.4), theme: theme)
            let loads = expectation(description: "page")
            bench.app.equationField.load { _ in loads.fulfill() }
            await fulfillment(of: [loads], timeout: 20)
            AppPrefs.setEquationMode(true)
            let straight = Elements.createText(Point(60, 60), "$$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$$", Self.style { $0.fontSize = 32 })
            let turned = Elements.createText(Point(300, 220), "$$\\sqrt{x^2 + y^2}$$", Self.style { $0.stroke = "#e03131"; $0.fontSize = 40 }).with { $0.rotation = -0.3 }
            let empty = Elements.createText(Point(60, 320), "", Self.style { $0.fontSize = 32 })
            bench.store.addElements([straight, turned, empty])
            bench.store.commit()
            EditorsBench.save(bench.screenshot(), "field-0-\(theme.rawValue)")
            for (i, el) in [straight, turned, empty].enumerated() {
                bench.store.setEditing(el.id)
                await bench.wait(10) { bench.app.equationField.hasFocus && !bench.app.equationField.box.isEmpty }
                EditorsBench.save(await bench.fullScreenshot(), "field-\(i + 1)-\(theme.rawValue)")
            }
            AppPrefs.setEquationMode(false)
            bench.close()
        }
    }
}
