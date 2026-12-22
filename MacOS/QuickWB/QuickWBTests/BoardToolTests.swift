import Foundation
import XCTest
@testable import QuickWB

/// tests/tools.test.ts, wheel.test.ts and holdtool.test.ts.
@MainActor final class BoardToolTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }

    static let style: JSONValue = [
        "stroke": "ink", "fill": "transparent", "strokeWidth": 2, "dash": "solid", "opacity": 1, "fontSize": 24, "fontFamily": "sans", "textAlign": "left",
        "arrowStart": "none", "arrowEnd": "none",
    ]

    private func box(_ id: String, _ x: Double = 0) -> WBElement { Build.rect(id, x) }

    // MARK: Math

    func testDragRect() {
        XCTAssertEqual(ToolMath.dragRect(Point(10, 10), Point(0, 4), square: false, fromCenter: false), Rect(x: 0, y: 4, w: 10, h: 6))
        XCTAssertEqual(ToolMath.dragRect(Point(0, 0), Point(-2, 5), square: true, fromCenter: false), Rect(x: -5, y: 0, w: 5, h: 5))
        XCTAssertEqual(ToolMath.dragRect(Point(0, 0), Point(2, 1), square: false, fromCenter: true), Rect(x: -2, y: -1, w: 4, h: 2))
        let tiny = ToolMath.dragRect(Point(1e-9, 1e-9), Point(3e-9, 2e-9), square: false, fromCenter: false)
        XCTAssertEqual(tiny.w, 2e-9, accuracy: 1e-20)
        XCTAssertEqual(tiny.h, 1e-9, accuracy: 1e-20)
    }

    func testSnapToAngle() {
        let p = ToolMath.snapToAngle(Point(0, 0), Point(10, 1))
        XCTAssertEqual(p.y, 0, accuracy: 1e-9)
        XCTAssertEqual(p.x, hypot(10, 1), accuracy: 1e-9)
        let q = ToolMath.snapToAngle(Point(0, 0), Point(1e-10, 0.95e-10))
        XCTAssertEqual(q.x, q.y, accuracy: 1e-20)
        XCTAssertEqual(ToolMath.snapToAngle(Point(1, 1), Point(1, 1)), Point(1, 1))
        XCTAssertTrue(ToolMath.constrainAxis(5, -2) == (5, 0))
        XCTAssertTrue(ToolMath.constrainAxis(1, -2) == (0, -2))
    }

    func testWheelZoomFactor() {
        let f = ToolMath.wheelZoomFactor(-100)
        XCTAssertTrue(f > 1.15 && f < 1.2)
        XCTAssertEqual(ToolMath.wheelZoomFactor(100), 1 / f, accuracy: 1e-9)
        XCTAssertEqual(ToolMath.wheelZoomFactor(-2), exp(0.02), accuracy: 1e-3)
        XCTAssertEqual(ToolMath.wheelZoomFactor(-1e9), ToolMath.wheelZoomFactor(-120), accuracy: 1e-4)
        XCTAssertLessThan(ToolMath.wheelZoomFactor(-1e9), 1.2)
        XCTAssertEqual(ToolMath.wheelZoomFactor(.nan), 1)
        var last = Double.infinity
        for d in stride(from: -200.0, through: 200, by: 0.5) {
            XCTAssertLessThanOrEqual(ToolMath.wheelZoomFactor(d), last)
            last = ToolMath.wheelZoomFactor(d)
        }
        XCTAssertGreaterThan(1 - ToolMath.wheelZoomFactor(48), 0.14)
    }

    func testDocumentScrollEnds() {
        XCTAssertEqual(ToolMath.clampDocumentScroll(100, 400, -500, 900), 100)
        XCTAssertEqual(ToolMath.clampDocumentScroll(2000, 400, -500, 900), 499)
        XCTAssertEqual(ToolMath.clampDocumentScroll(-2000, 400, -500, 900), -899)
        XCTAssertEqual(ToolMath.clampDocumentScroll(100, 950, -500, 900), 0)
        XCTAssertEqual(ToolMath.clampDocumentScroll(-100, 0, 100, 900), 0)
        XCTAssertEqual(ToolMath.clampDocumentScroll(0, 400, -500, 900), 0)
    }

    // MARK: Creating

    func testFinishCreation() {
        let s = Store()
        s.setTool(.rect)
        Creation.finish(s, box("a"))
        XCTAssertEqual(s.tool, .select)
        XCTAssertEqual(s.selection, ["a"])
        s.updateElements([box("a", 50)])
        s.commit()
        s.undo()
        XCTAssertEqual(s.selection, ["a"])
        s.undo()
        XCTAssertTrue(s.elements.isEmpty)
        s.redo()
        XCTAssertEqual(s.selection, ["a"])
    }

    func testFinishCreationWithALockedTool() {
        let s = Store()
        s.setTool(.rect)
        s.setToolLocked(true)
        Creation.finish(s, box("a"))
        XCTAssertEqual(s.tool, .rect)
        XCTAssertTrue(s.selection.isEmpty)
        XCTAssertFalse(s.hasUncommitted)
        s.setTool(.note)
        Creation.finish(s, box("n"), edit: true)
        XCTAssertEqual(s.editingId, "n")
        XCTAssertEqual(s.selection, ["n"])
        s.setEditing(nil)
        XCTAssertTrue(s.selection.isEmpty)
    }

    func testShortSelectedLine() {
        func setup(_ length: Double, _ z: Double) -> (Store, WBElement) {
            let s = Store()
            let l = Elements.createLine(Point(0, 0), Point(length, 0), Elements.defaultPrefs())
            s.addElements([l])
            s.setTool(.select)
            s.setSelection([l.id])
            s.setCamera(Camera(x: 0, y: -10 / z, z: z))
            return (s, l)
        }
        for z in [1e-9, 1, 1e9] {
            let (s, l) = setup(18 / z, z)
            XCTAssertEqual(Handles.lineHandles(l, s.camera).map(\.id), [.start, .end])
            XCTAssertEqual(Handles.lineHandleRadius(l, s.camera), 4.5, accuracy: 1e-6)
            func kind(_ x: Double) -> CursorKind { SelectTool.cursor(s, Point(x, 10), Point(x / z, 0)).cursor.kind }
            XCTAssertEqual(kind(7), .move)
            XCTAssertEqual(kind(9), .move)
            XCTAssertEqual(kind(0), .crosshair)
            XCTAssertEqual(kind(18), .crosshair)
        }
        let (s, l) = setup(Handles.smallLinePx + 2, 1)
        XCTAssertEqual(Handles.lineHandles(l, s.camera).map(\.id), [.start, .end, .mid])
        XCTAssertEqual(SelectTool.cursor(s, Point((Handles.smallLinePx + 2) / 2, 10), Point((Handles.smallLinePx + 2) / 2, 0)).cursor.kind, .pointer)
    }

    // MARK: Wheel

    private func mouse(_ t: Double, dy: Double = 100, dx: Double = 0, x: Double = 10, shift: Bool = false, zoom: Bool = false) -> WheelInput {
        WheelInput(dx: dx, dy: dy, device: .mouse, time: t, x: x, y: 10, shift: shift, zoomKey: zoom)
    }
    private func pad(_ t: Double, dy: Double = 3, dx: Double = 0, momentum: Bool = false, zoom: Bool = false, shift: Bool = false) -> WheelInput {
        WheelInput(dx: dx, dy: dy, device: .trackpad, time: t, x: 10, y: 10, shift: shift, zoomKey: zoom, momentum: momentum)
    }
    private func plan(_ e: WheelInput, _ mode: WheelMode = .auto, page: Bool = false) -> WheelPlan {
        var r = WheelRouter()
        return r.route(e, mode, overDocument: { page })
    }
    private func zooms(_ p: WheelPlan) -> Bool { if case .zoom = p { true } else { false } }

    func testWheelByDeviceAndSetting() {
        XCTAssertEqual(plan(mouse(0)), .zoom(delta: 100))
        XCTAssertEqual(plan(pad(0)), .pan(dx: 0, dy: 3))
        XCTAssertFalse(zooms(plan(mouse(0), .pan)))
        XCTAssertEqual(plan(pad(0), .zoom), .zoom(delta: 3))
        XCTAssertFalse(zooms(plan(pad(0, dy: 1, dx: 20), .zoom)), "sideways scrolling still pans")
        XCTAssertEqual(plan(mouse(0, shift: true)), .pan(dx: 100, dy: 0))
        for mode in [WheelMode.auto, .zoom, .pan] { XCTAssertEqual(plan(mouse(0, zoom: true), mode, page: true), .zoom(delta: 100)) }
        // macOS reports a slow notch as a tenth of a line.
        var notch = mouse(0, dy: -4)
        notch.notched = true
        XCTAssertEqual(plan(notch), .zoom(delta: -40))
        XCTAssertEqual(plan(mouse(0, dy: .nan)), .pan(dx: 0, dy: 0))
    }

    func testAScrollThatRunsOnKeepsWhatItDid() {
        var r = WheelRouter()
        XCTAssertTrue(zooms(r.route(pad(0, zoom: true), .auto, overDocument: { false })))
        // Cmd was let go: the glide does not turn into a pan, and one that began as a pan does not turn into a zoom.
        XCTAssertTrue(zooms(r.route(pad(0.1, momentum: true), .auto, overDocument: { false })))
        XCTAssertFalse(zooms(r.route(pad(1), .auto, overDocument: { false })))
        XCTAssertFalse(zooms(r.route(pad(1.1, momentum: true, zoom: true), .auto, overDocument: { false })))
        XCTAssertEqual(r.route(pad(2, dy: 5, shift: true), .auto, overDocument: { false }), .pan(dx: 5, dy: 0))
        XCTAssertEqual(r.route(pad(2.1, dy: 5, momentum: true), .auto, overDocument: { false }), .pan(dx: 5, dy: 0))
    }

    func testWheelOverADocument() {
        for mode in [WheelMode.auto, .zoom, .pan] {
            var r = WheelRouter()
            XCTAssertEqual(r.route(mouse(0), mode, overDocument: { true }), .pan(dx: 0, dy: 100))
            // Over the gap between two pages.
            XCTAssertFalse(zooms(r.route(mouse(0.1), mode, overDocument: { false })))
        }
        var r = WheelRouter()
        _ = r.route(mouse(0), .auto, overDocument: { true })
        XCTAssertTrue(r.wheelScrollsDocument)
        XCTAssertFalse(zooms(r.route(mouse(0.6), .auto, overDocument: { false })))
        XCTAssertTrue(zooms(r.route(mouse(1.2, x: 300), .auto, overDocument: { false })))
        _ = r.route(mouse(3), .auto, overDocument: { true })
        XCTAssertTrue(zooms(r.route(mouse(4.5), .auto, overDocument: { false })))
        // A page that a zoom brings under the pointer does not start scrolling.
        XCTAssertTrue(zooms(r.route(mouse(4.6), .auto, overDocument: { true })))
        _ = r.route(pad(9), .auto, overDocument: { true })
        XCTAssertFalse(r.wheelScrollsDocument)
    }

    func testAWheelStopsAtTheEndsOfThePdf() throws {
        let page = try Build.element(["id": "p", "type": "image", "x": 0, "y": 0, "w": 400, "h": 600, "rotation": 0, "style": Self.style, "assetId": "as1", "page": 1])
        let b = BoardToolBench([page])
        defer { b.destroy() }
        for i in 0..<30 { b.tools.scroll(WheelInput(dx: 0, dy: 100, device: .mouse, time: Double(i) * 0.05, x: 200, y: 300)) }
        XCTAssertEqual(b.store.camera, Camera(x: 0, y: 299, z: 1))
        for i in 0..<30 { b.tools.scroll(WheelInput(dx: 0, dy: -100, device: .mouse, time: 5 + Double(i) * 0.05, x: 200, y: 300)) }
        XCTAssertEqual(b.store.camera, Camera(x: 0, y: -299, z: 1))
    }

    func testPinchAndSmartZoom() {
        let b = BoardToolBench([Build.rect("a", 300, 20, 120, 80)])
        defer { b.destroy() }
        let at = Point(320, 40)
        let under = CameraMath.screenToWorld(b.store.camera, at)
        for _ in 0..<10 { b.tools.magnify(by: 0.05, at: at) }
        XCTAssertEqual(b.store.camera.z, pow(1.05, 10), accuracy: 1e-9)
        let now = CameraMath.screenToWorld(b.store.camera, at)
        XCTAssertEqual(now.x, under.x, accuracy: 1e-9)
        XCTAssertEqual(now.y, under.y, accuracy: 1e-9)
        for odd in [Double.nan, -1, -4, .infinity] { b.tools.magnify(by: odd, at: at) }
        XCTAssertEqual(b.store.camera.z, pow(1.05, 10), accuracy: 1e-9)
        let before = b.store.camera
        b.tools.smartMagnify(at: at)
        XCTAssertGreaterThan(b.store.camera.z, before.z)
        b.tools.smartMagnify(at: at)
        XCTAssertEqual(b.store.camera, before)
    }

    // MARK: Hold

    private final class Hand {
        var tool = ToolId.pen
        var busy = false
        var editing = false
        var refuse = false
        var sets: [ToolId] = []
    }
    private func hold(_ tool: ToolId = .pen) -> (Hand, HoldTool) {
        let h = Hand()
        h.tool = tool
        return (h, HoldTool(HoldHost(tool: { h.tool }, setTool: { h.sets.append($0); if !h.refuse { h.tool = $0 } }, busy: { h.busy }, editing: { h.editing })))
    }
    private func key(_ code: String, _ key: String? = nil, mod: Bool = false, shift: Bool = false) -> HoldKey {
        HoldKey(code: code, key: key ?? code.replacingOccurrences(of: "Key", with: "").lowercased(), mod: mod, shift: shift)
    }
    private let none = (mod: false, alt: false, shift: false)

    func testAHeldToolComesAndGoes() {
        let (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        XCTAssertEqual(h.tool, .eraser)
        XCTAssertTrue(tool.active)
        tool.keyUp(key("KeyX"))
        XCTAssertEqual(h.tool, .eraser)
        tool.press(.eraser, key("KeyE"), needs: none, repeat: true)
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .pen)
        XCTAssertFalse(tool.active)
        XCTAssertEqual(h.sets, [.eraser, .pen])
        tool.press(.eraser, key("KeyE"), needs: none, repeat: true)
        XCTAssertEqual(h.tool, .pen)
    }

    func testHoldFollowsThePhysicalKeyAndItsModifiers() {
        let (h, tool) = hold()
        tool.press(.eraser, key("KeyE", "E", shift: true), needs: none)
        tool.keyUp(key("ShiftLeft", "Shift"))
        XCTAssertEqual(h.tool, .eraser)
        tool.keyUp(key("KeyE", "e"))
        XCTAssertEqual(h.tool, .pen)
        tool.press(.eraser, key("KeyE", mod: true), needs: (true, false, false))
        tool.keyUp(key("MetaLeft", "Meta"))
        XCTAssertEqual(h.tool, .pen)
        tool.press(.eraser, HoldKey(key: "E"), needs: none)
        tool.keyUp(HoldKey(key: "e"))
        XCTAssertEqual(h.tool, .pen)
    }

    func testHoldAndStrokes() {
        var (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        h.busy = true
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .eraser, "finishes the stroke first")
        tool.pointerEnding()
        h.busy = false
        tool.pointerEnded()
        XCTAssertEqual(h.tool, .pen)
        XCTAssertFalse(tool.active)

        (h, tool) = hold()
        tool.press(.rect, key("KeyR"), needs: none)
        h.busy = true
        tool.pointerEnding()
        h.busy = false
        h.tool = .select
        tool.pointerEnded()
        XCTAssertEqual(h.tool, .rect, "the shape's switch to select does not count while the key is down")
        tool.keyUp(key("KeyR"))
        XCTAssertEqual(h.tool, .pen)

        (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        h.tool = .select
        tool.pointerEnding()
        tool.pointerEnded()
        XCTAssertEqual(h.tool, .select)
    }

    func testHoldLeavesOtherChoicesAlone() {
        var (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        h.tool = .select
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .pen)
        (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        h.tool = .rect
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .rect)
        (h, tool) = hold()
        tool.press(.text, key("KeyT"), needs: none)
        h.tool = .select
        h.editing = true
        tool.keyUp(key("KeyT"))
        XCTAssertEqual(h.tool, .select)
        (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        tool.press(.hand, key("KeyH"), needs: none)
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .hand)
        tool.keyUp(key("KeyH"))
        XCTAssertEqual(h.tool, .pen)
        (h, tool) = hold()
        h.refuse = true
        tool.press(.solve, key("KeyS"), needs: none)
        XCTAssertFalse(tool.active)
        (h, tool) = hold(.eraser)
        tool.press(.eraser, key("KeyE"), needs: none)
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.sets, [])
        (h, tool) = hold()
        tool.press(.eraser, key("KeyE"), needs: none)
        tool.release()
        XCTAssertEqual(h.tool, .pen)
        tool.press(.eraser, key("KeyE"), needs: none)
        tool.drop()
        tool.keyUp(key("KeyE"))
        XCTAssertEqual(h.tool, .eraser)
    }

    // MARK: Pen strokes through the tools

    func testAPenStrokeHasWidthsAndAMouseStrokeHasNone() throws {
        let b = BoardToolBench()
        defer { b.destroy() }
        let hand = BoardPenHand()
        let points = hand.draw(0.5, start: 2, { Point(100 + 300 * $0, 200 + 30 * sin(9 * $0)) }, pressure: BoardPenHand.press(0.7, 0.5))
        b.store.setTool(.pen)
        b.pen(points)
        let drawn = try XCTUnwrap(b.store.elements.last)
        let widths = try XCTUnwrap(drawn.widths)
        XCTAssertEqual(widths.count * 2, drawn.points?.count)
        XCTAssertLessThan(widths.count, points.count / 2, "simplified")
        XCTAssertGreaterThan(widths.max()!, 1.3)
        XCTAssertFalse(b.store.hasUncommitted)

        // The highlighter, dashes and pressure off: even.
        b.store.setTool(.highlighter)
        b.pen(points)
        XCTAssertNil(b.store.elements.last?.widths)
        b.store.setTool(.pen)
        b.store.setPrefs(StylePatch(dash: .dashed))
        b.pen(points)
        XCTAssertNil(b.store.elements.last?.widths)
        b.store.setPrefs(StylePatch(dash: .solid))
        b.tools.penModel = { PenModel(pressure: false, tilt: false) }
        b.pen(points)
        XCTAssertNil(b.store.elements.last?.widths)
        b.tools.penModel = { PenModel() }
        // A tablet that reports no pressure (or a tap with a mouse).
        b.pen(points.map { PointerPoint(screen: $0.screen, time: $0.time, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)) })
        XCTAssertNil(b.store.elements.last?.widths)
        b.down(10, 10)
        b.move(60, 40)
        b.up(60, 40)
        XCTAssertNil(b.store.elements.last?.widths)
        XCTAssertEqual(b.store.elements.count, 6)
    }

    func testTheDraftIsTheStrokeToCome() throws {
        let b = BoardToolBench()
        defer { b.destroy() }
        b.store.setTool(.pen)
        let points = BoardPenHand().draw(0.4, start: 2, { Point(100 + 200 * $0, 200) }, pressure: BoardPenHand.press(0.5, 0.4))
        b.tools.pointerDown(b.input([points[0]], .pen))
        for p in points.dropFirst() {
            b.tools.pointerMove(b.input([p], .pen), pressed: true)
            let draft = try XCTUnwrap(b.store.overlay.draft)
            XCTAssertEqual(draft.widths.map { $0.count * 2 }, draft.points?.count)
        }
        let draft = try XCTUnwrap(b.store.overlay.draft)
        b.tools.pointerUp(b.input([points[points.count - 1]], .pen))
        XCTAssertNil(b.store.overlay.draft)
        let el = try XCTUnwrap(b.store.elements.last)
        XCTAssertEqual(el.x, draft.x, accuracy: 0.5)
        XCTAssertEqual(el.w, draft.w, accuracy: 0.5)
    }

    func testEraserEndAndButtons() {
        let b = BoardToolBench([Build.rect("a", 100, 100, 120, 80)])
        defer { b.destroy() }
        b.store.setTool(.pen)
        let a = b.store.elements[0]
        let y = a.y + a.h / 2
        let across = BoardPenHand().draw(0.2, start: 1, { Point(a.x - 30 + (a.w + 60) * $0, y) }, pressure: { _ in 0.4 })
        b.tools.pointerMove(b.input([across[0]], .pen, .erase))
        XCTAssertEqual(b.tools.cursor.kind, .eraser)
        b.pen(across, override: .erase)
        XCTAssertTrue(b.store.elements.isEmpty)
        XCTAssertEqual(b.store.tool, .pen)
        b.tools.pointerMove(b.input([across[0]], .pen))
        XCTAssertEqual(b.tools.cursor.kind, .crosshair)
        let from = b.store.camera
        b.pen(across, override: .pan)
        XCTAssertEqual(b.store.camera.x, from.x - (a.w + 60), accuracy: 1e-9)
        XCTAssertTrue(b.store.elements.isEmpty)
        // Not on a board that may only be looked at.
        b.store.undo()
        b.store.setAccess(.view)
        b.pen(across, override: .erase)
        XCTAssertEqual(b.store.elements.count, 1)
    }

    /// The canvas may take several reports at once; the eraser misses none of them.
    func testTheEraserFollowsEveryReport() {
        let b = BoardToolBench([Build.rect("a", 300, 20, 120, 80)])
        defer { b.destroy() }
        b.store.setTool(.eraser)
        let a = b.store.elements[0]
        b.down(10, 600)
        b.tools.pointerMove(b.input([b.point(a.x + a.w / 2, 600), b.point(a.x + a.w / 2, a.y + a.h), b.point(10, 601)]), pressed: true)
        b.up(10, 601)
        XCTAssertTrue(b.store.elements.isEmpty)
    }
}
