import AppKit
import XCTest
@testable import QuickWB

/// The text editor on the real canvas: in every frame the text is drawn by exactly one of the two, in the same place.
@MainActor final class EditorsBoardTests: XCTestCase {
    private var bench: EditorsGraphBench!
    private var store: Store { bench.store }

    override func tearDown() async throws {
        bench?.close()
        bench = nil
    }

    private func text(_ s: String, _ at: Point = Point(120, 90)) -> WBElement {
        var style = Elements.defaultPrefs()
        style.fontSize = 24
        return Elements.createText(at, s, style).with { $0.id = "t" }
    }

    /// What the editors draw over the board, without the caret.
    private func overlay() -> CGContext {
        let cg = EditorsBench.bitmap(2000, 1520)
        draw(cg)
        return cg
    }
    private func draw(_ cg: CGContext) {
        let boxes = bench.all(EditorBox.self)
        for b in boxes { b.layer?.opacity = 0 }  // (hiding takes the keyboard from it)
        cg.saveGState()
        cg.translateBy(x: 0, y: CGFloat(cg.height))
        cg.scaleBy(x: 2, y: -2)
        cg.interpolationQuality = .none
        bench.editors.view.layer?.render(in: cg)
        cg.restoreGState()
        for b in boxes { b.layer?.opacity = 1 }
    }
    private func inked() -> Bool { EditorsBench.difference(overlay(), EditorsBench.bitmap(2000, 1520)).count > 0 }
    /// The window after the canvas has caught up.
    private func shot() throws -> CGContext {
        let cg = EditorsBench.bitmap(2000, 1520)
        cg.draw(try XCTUnwrap(bench.canvas.snapshot()), in: CGRect(x: 0, y: 0, width: 2000, height: 1520))
        draw(cg)
        return cg
    }

    func testNeitherTwiceNorMissing() async throws {
        for (i, camera) in [Camera(x: 0, y: 0, z: 1), Camera(x: -31.5, y: 12, z: 1.5), Camera(x: 7.123, y: 3.77, z: 1.37)].enumerated() {
            bench = EditorsGraphBench([text("Hello there\nsecond line AVA")], camera: camera)
            await bench.settle(150)
            let before = try shot()
            store.setEditing("t")
            XCTAssertTrue(bench.editors.text.isEditing)
            XCTAssertFalse(inked(), "the board still draws it")
            await bench.settle()
            XCTAssertTrue(inked())
            await bench.settle(150)
            let during = try shot()
            EditorsBench.save(before, "board-\(i)-a")
            EditorsBench.save(during, "board-\(i)-b")
            let d = EditorsBench.difference(before, during, over: 8)
            // A board between two pixels is drawn to the pixel only while text is edited: then all of it moves by less than one.
            if i < 2 { XCTAssertLessThanOrEqual(d.max, 3, "\(d) at \(camera)") }
            let input = try XCTUnwrap(bench.all(EditorTextView.self).first)
            input.setSelectedRange(NSRange(location: 5, length: 0))
            bench.type(" out")
            await bench.settle(150)
            let typed = try shot()
            bench.editors.text.finish()
            XCTAssertTrue(inked(), "until the board draws it")
            // (It is selected then: without the handles.)
            store.setSelection([])
            await bench.settle(150)
            XCTAssertFalse(inked())
            let after = try shot()
            XCTAssertEqual(store.getElement("t")?.text, "Hello out there\nsecond line AVA")
            XCTAssertLessThanOrEqual(EditorsBench.difference(typed, after, over: 8).max, 3, "at \(camera)")
            bench.close()
            bench = nil
        }
    }

    func testMovesWithTheBoard() async throws {
        bench = EditorsGraphBench([text("Hello there")])
        store.setEditing("t")
        await bench.settle()
        for step in 1...6 {
            store.setCamera(Camera(x: Double(step) * 13.3, y: Double(step) * -7.7, z: 1 + Double(step) * 0.11))
            await bench.settle(step % 2 == 0 ? 0 : 150)
            let scene = try XCTUnwrap(bench.all(EditorBox.self).first)
            // The box of the text lies where the canvas shows the element.
            let cam = bench.canvas.shownCamera, el = bench.el("t")
            let at = scene.convert(NSPoint.zero, to: bench.editors.view)
            XCTAssertEqual(at.x, (el.x - cam.x) * cam.z, accuracy: 1)
            XCTAssertEqual(at.y, (el.y - cam.y) * cam.z, accuracy: 1)
        }
    }

    func testEmptyTextGoes() async {
        bench = EditorsGraphBench([])
        store.addElements([text("")])
        store.setEditing("t")
        await bench.settle()
        bench.editors.text.finish()
        XCTAssertNil(store.getElement("t"))
        XCTAssertFalse(store.canUndo)
        await bench.settle()
        XCTAssertFalse(inked())
    }
}
