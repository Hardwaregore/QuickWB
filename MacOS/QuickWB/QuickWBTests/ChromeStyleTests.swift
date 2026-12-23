import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The style panel: src/ui/stylepanel.ts.
@MainActor final class ChromeStyleTests: XCTestCase {
    private typealias B = ChromeBench

    private func needs(_ b: B) -> String {
        guard let n = StylePanel.needsFor(b.store) else { return "none" }
        return [("stroke", n.stroke), ("fill", n.fill), ("width", n.width), ("dash", n.dash), ("radius", n.radius), ("arrows", n.arrows), ("font", n.font),
                ("equation", n.equation), ("highlighter", n.highlighterOnly), ("layers", n.layers)].filter(\.1).map(\.0).joined(separator: " ")
    }

    func testSectionsPerTool() {
        let b = B()
        let want: [ToolId: String] = [
            .select: "none", .hand: "none", .eraser: "none", .solve: "none", .pen: "stroke width", .pencil: "stroke width", .highlighter: "stroke width highlighter",
            .rect: "stroke fill width dash radius", .diamond: "stroke fill width dash radius", .ellipse: "stroke fill width dash", .line: "stroke width dash",
            .arrow: "stroke width dash arrows", .text: "stroke font equation", .note: "fill radius font",
        ]
        XCTAssertEqual(want.count, ToolId.allCases.count)
        for (tool, sections) in want {
            b.store.setTool(tool)
            XCTAssertEqual(needs(b), sections, "\(tool)")
        }
    }

    func testSectionsPerSelection() throws {
        let b = B([
            B.shape("rect"), B.shape("ellipse", .ellipse), B.shape("label", text: "hi"), try B.path("pen"), try B.path("marker", highlighter: true), try B.page("page"),
            try B.json(["id": "text", "type": "text", "x": 0, "y": 0, "w": 50, "h": 20, "text": "a"]),
            try B.json(["id": "note", "type": "note", "x": 0, "y": 0, "w": 100, "h": 100, "text": ""]),
            try B.json(["id": "line", "type": "line", "x": 0, "y": 0, "w": 50, "h": 50, "points": [0, 0, 50, 50]]),
        ])
        for (ids, sections) in [
            (["rect"], "stroke fill width dash radius layers"), (["ellipse"], "stroke fill width dash layers"), (["label"], "stroke fill width dash radius font layers"),
            (["pen"], "stroke width layers"), (["marker"], "stroke width highlighter layers"), (["pen", "marker"], "stroke width layers"), (["page"], "layers"),
            (["text"], "stroke font equation layers"), (["note"], "fill radius font layers"), (["line"], "stroke width dash arrows layers"),
            (["note", "line"], "stroke fill width dash radius arrows font layers"),
        ] {
            b.store.setSelection(ids)
            XCTAssertEqual(needs(b), sections, "\(ids)")
        }
        // Text being edited: no layers, but the font of a label that is still empty.
        b.store.setSelection([])
        b.store.setEditing("rect")
        XCTAssertEqual(needs(b), "stroke fill width dash radius font")
        b.store.setEditing(nil)
        b.store.setSelection(["rect"])
        b.store.setMode(.export)
        XCTAssertEqual(needs(b), "none")
        b.store.setMode(.board)
        b.store.setAccess(.view)
        XCTAssertEqual(needs(b), "none")
    }

    func testValuesAndMixedValues() throws {
        let b = B([
            try B.page("page"), B.shape("a") { $0.stroke = "#e03131"; $0.strokeWidth = 2; $0.opacity = 0.5 },
            B.shape("b") { $0.stroke = "#E03131"; $0.strokeWidth = 4; $0.dash = .dashed; $0.opacity = 0.5 },
            try B.json(["id": "line", "type": "line", "x": 0, "y": 0, "w": 50, "h": 50, "points": [0, 0, 50, 50], "style": ["stroke": "#e03131", "strokeWidth": 4, "arrowEnd": "dot", "opacity": 0.5]]),
        ])
        b.store.setSelection(["a"])
        var c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertEqual([c.stroke, c.fill], ["#e03131", "transparent"])
        XCTAssertEqual(c.width, StylePanel.presetIndex(Constants.strokeWidths, 2))
        XCTAssertEqual(c.opacity, 50)
        XCTAssertTrue(c.mixed.isEmpty)

        b.store.setSelection(["a", "b"])
        c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertEqual(c.mixed, [.width, .dash], "the same red in two spellings is one colour")
        XCTAssertTrue(c.offersGroup)
        XCTAssertFalse(c.offersUngroup)

        // The page has no colour of its own: the line's is shown.
        b.store.setSelection(["page", "line"])
        c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertEqual(c.stroke, "#e03131")
        XCTAssertEqual(c.arrowEnd, .dot)
        XCTAssertEqual(c.mixed, [.opacity])

        b.actions.groupSelection()
        c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertFalse(c.offersGroup, "one group already")
        XCTAssertTrue(c.offersUngroup)
        XCTAssertEqual(StyleAction.shown(c).map(\.rawValue), ["back", "backward", "forward", "front", "duplicate", "ungroup", "lock", "delete"])
    }

    /// "Turn handwriting into LaTeX" is where Lock was, as long as it can be used.
    func testHandwritingInPlaceOfLock() throws {
        let b = B([try B.path("p"), try B.path("m", highlighter: true), B.shape("a", x: 300)])
        let model = b.model.style
        func last() throws -> [String] {
            model.refresh()
            return StyleAction.shown(try XCTUnwrap(model.content)).suffix(2).map(\.rawValue)
        }
        var reason: String?
        b.actions.handwritingUnavailableReason = { reason }
        b.store.setSelection(["p"])
        XCTAssertEqual(try last(), ["handwriting", "delete"])
        b.store.setSelection(["p", "a"])
        XCTAssertEqual(try last(), ["handwriting", "delete"])
        for other in [["m"], ["a"], ["m", "a"]] as [Set<String>] {
            b.store.setSelection(other)
            XCTAssertEqual(try last(), ["lock", "delete"], "\(other): no writing")
        }
        b.store.setSelection(["p"])
        reason = "Off for this board."
        XCTAssertEqual(try last(), ["lock", "delete"])
        reason = nil
        var started = 0
        b.actions.startHandwriting = { started += 1 }
        XCTAssertEqual(try last(), ["handwriting", "delete"])
        StyleAction.handwriting.run(b.actions)
        XCTAssertEqual(started, 1)
    }

    func testHighlighterYellow() throws {
        let b = B([try B.path("m1", highlighter: true), try B.path("m2", highlighter: true, stroke: Constants.highlighterDefaultColor), try B.path("m3", highlighter: true, stroke: "#e03131")])
        b.store.setSelection(["m1"])
        var c = try XCTUnwrap(StylePanel.content(b.store))
        let (colors, value) = StylePanel.swatches(stroke: true, c)
        XCTAssertEqual(colors.first, Constants.highlighterDefaultColor)
        XCTAssertEqual(value, Constants.highlighterDefaultColor)
        XCTAssertEqual(StylePanel.colorName(value, stroke: true), "Yellow")
        b.store.setSelection(["m1", "m2"])
        c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertFalse(c.isMixed(.stroke))
        b.store.setSelection(["m1", "m3"])
        c = try XCTUnwrap(StylePanel.content(b.store))
        XCTAssertTrue(c.isMixed(.stroke))
    }

    func testASliderDragIsOneUndoStep() {
        let b = B([B.shape("a", w: 100, h: 100)])
        b.store.setSelection(["a"])
        let model = b.model.style
        model.refresh()
        func radius() -> Double? { b.store.getElement("a")!.style.cornerRadius }
        let before = radius()
        XCTAssertEqual(b.steps {
            model.beginDrag(.radius)
            for value in [10, 20, 30] {
                model.slide(.radius, value)
                XCTAssertEqual(radius(), Double(value) / 100, "seen while dragging")
            }
            model.endDrag()
        }, 1)
        XCTAssertEqual(radius(), 0.3)
        b.store.undo()
        XCTAssertEqual(radius(), before)
        b.store.redo()
        model.refresh()

        XCTAssertEqual(b.steps {
            model.beginDrag(.radius)
            model.slide(.radius, 50)
            model.slide(.radius, 30)
            model.endDrag()
        }, 0, "back where it began")
        XCTAssertEqual(radius(), 0.3)
        XCTAssertEqual(b.steps { model.beginDrag(.opacity); model.endDrag() }, 0, "a click that changes nothing")
        XCTAssertEqual(b.steps { model.slide(.opacity, 95); model.slide(.opacity, 90) }, 2, "each arrow key is a step")
    }

    func testTheKnobPutBackOnAMixedValueIsAChange() {
        let b = B([B.shape("a") { $0.opacity = 0.5 }, B.shape("b") { $0.opacity = 1 }])
        b.store.setSelection(["a", "b"])
        let model = b.model.style
        model.refresh()
        XCTAssertEqual(b.steps {
            model.beginDrag(.opacity)
            model.slide(.opacity, 60)
            model.slide(.opacity, 50)
            model.endDrag()
        }, 1)
        XCTAssertEqual(b.store.elements.map(\.style.opacity), [0.5, 0.5])
    }

    func testStyleOfTextBeingEditedBelongsToItsSession() {
        let b = B([B.shape("a", text: "hi")])
        b.store.setEditing("a")
        let model = b.model.style
        model.refresh()
        XCTAssertNotNil(model.editedText)
        model.beginDrag(.opacity)
        model.slide(.opacity, 40)
        model.endDrag()
        XCTAssertEqual(b.store.getElement("a")!.style.opacity, 0.4)
        b.store.rollback()
        XCTAssertEqual(b.store.getElement("a")!.style.opacity, 1, "nothing was committed")
    }

    /// The real slider.
    func testDraggingTheSliderItself() async throws {
        var said: [String] = []
        let spec = StyleSlider(label: "Opacity", value: 0, range: 0...100, step: 5, spoken: "") { said.append("begin") } onChange: { said.append("\($0)") } onEnd: { said.append("end") }
        let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: 200, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: spec.frame(width: 200))
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        func slider(_ view: NSView) -> StyleSlider.DragSlider? { view as? StyleSlider.DragSlider ?? view.subviews.lazy.compactMap(slider).first }
        let control = try XCTUnwrap(slider(host))
        func event(_ type: NSEvent.EventType, _ x: CGFloat) throws -> NSEvent {
            let p = control.convert(NSPoint(x: x, y: control.bounds.midY), to: nil)
            return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        }
        func settle() async throws { try await Task.sleep(for: .milliseconds(20)) }
        /// The release is waiting already: where AppKit does follow the mouse itself, nothing else would end that.
        func press() throws {
            NSApp.postEvent(try event(.leftMouseUp, 8), atStart: false)
            control.mouseDown(with: try event(.leftMouseDown, 8))
        }
        // AppKit followed the mouse to its release.
        control.pressed = { false }
        try press()
        XCTAssertEqual(said.first, "begin")
        XCTAssertEqual(said.last, "end")
        // It came back with the button still down.
        said = []
        control.pressed = { true }
        try press()
        for value in [12.0, 41, 100] {
            control.doubleValue = value
            control.moved()
        }
        XCTAssertFalse(said.contains("end"))
        NSApp.sendEvent(try event(.leftMouseUp, 199))
        try await settle()
        XCTAssertEqual(said.filter { $0 == "begin" || $0 == "end" }, ["begin", "end"])
        XCTAssertEqual(said.suffix(4), ["10", "40", "100", "end"])
        // The panel goes away in the middle of a drag.
        said = []
        try press()
        window.contentView = nil
        XCTAssertEqual(said.last, "end")
        window.close()
    }

    func testColourPanelPicksAreOneStep() {
        let b = B([B.shape("a"), try! B.page("page")])
        b.store.setSelection(["a"])
        b.model.style.refresh()
        let picker = ColorPicker.shared
        b.model.style.openColorPanel(stroke: false)
        XCTAssertEqual(b.steps {
            for color in ["#112233", "#223344", "#334455"] { picker.apply(color) }
            XCTAssertEqual(b.store.getElement("a")!.style.fill, "#334455")
            picker.finish()
        }, 1)
        // A photo has no colours: the panel changes nothing.
        b.store.setSelection(["page"])
        b.model.style.refresh()
        let prefs = b.store.prefs
        picker.apply("#ffffff")
        picker.finish()
        XCTAssertEqual(b.store.prefs, prefs)
        picker.close(b.model.style)
        XCTAssertEqual(ColorPicker.hex(NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1)), "#ff8000")
        XCTAssertTrue(StylePanel.isHex("#ff8000"))
        XCTAssertFalse(StylePanel.isHex("ink"))
    }

    func testKeyboardInThePanel() throws {
        let b = B([B.shape("a", text: "hi")])
        b.store.setEditing("a")
        let model = b.model.style
        model.refresh()
        var c = try XCTUnwrap(model.content)
        XCTAssertEqual(StylePanelKeyboard.controls(c), [.strokeCustom, .stroke, .fillCustom, .fill, .width, .dash, .radius, .fontSize, .fontFamily, .textAlign, .opacity])
        func step(_ control: StyleControl, _ by: Int) {
            StylePanelKeyboard.step(control, by, b.app, c)
            model.refresh()
            c = model.content!
        }
        step(.stroke, 1)
        XCTAssertEqual(b.store.getElement("a")!.style.stroke, Constants.strokeColors[1])
        step(.stroke, -1)
        step(.stroke, -1)
        XCTAssertEqual(b.store.getElement("a")!.style.stroke, Constants.strokeColors.last, "round and round")
        step(.dash, 1)
        XCTAssertEqual(b.store.getElement("a")!.style.dash, .dashed)
        step(.opacity, -1)
        XCTAssertEqual(b.store.getElement("a")!.style.opacity, 0.95)
        step(.fontFamily, 1)
        XCTAssertEqual(b.store.getElement("a")!.style.fontFamily, .serif)
        // Home and End.
        step(.fontFamily, StyleSteps.toTheEnd)
        XCTAssertEqual(b.store.getElement("a")!.style.fontFamily, .mono)
        step(.stroke, -StyleSteps.toTheEnd)
        XCTAssertEqual(b.store.getElement("a")!.style.stroke, Constants.strokeColors.first)
        step(.radius, StyleSteps.toTheEnd)
        XCTAssertEqual(b.store.getElement("a")!.style.cornerRadius, 0.5)
        step(.opacity, StyleSteps.toTheEnd)
        XCTAssertEqual(b.store.getElement("a")!.style.opacity, 1)
        XCTAssertNil(StyleSteps.next([Int](), from: 1, 1))
        XCTAssertEqual(StyleSteps.next([1, 2, 3], from: nil, -1), 3)
    }
}
