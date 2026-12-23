import AppKit
import XCTest
@testable import QuickWB

/// NSEvents as a mouse, a trackpad and a tablet send them, made by hand and given to the canvas.
@MainActor struct BoardEvents {
    let window: NSWindow
    let canvas: BoardCanvas
    var clock = 100.0

    /// Quartz coordinates (from the top left of the main screen) of a point of the canvas.
    private func quartz(_ x: Double, _ y: Double) -> CGPoint {
        let at = window.convertPoint(toScreen: canvas.convert(NSPoint(x: x, y: y), to: nil))
        return CGPoint(x: at.x, y: (NSScreen.screens.first?.frame.maxY ?? 0) - at.y)
    }

    func mouse(_ type: CGEventType, _ x: Double, _ y: Double, button: CGMouseButton = .left, flags: CGEventFlags = [], pen: PenReading? = nil, device: Int = 7, buttons: Int = 0) throws -> NSEvent {
        let cg = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: quartz(x, y), mouseButton: button))
        cg.location = quartz(x, y)
        cg.flags = flags
        cg.timestamp = UInt64(clock * 1e9)
        if let pen {
            cg.setIntegerValueField(.mouseEventSubtype, value: Int64(CGEventMouseSubtype.tabletPoint.rawValue))
            cg.setDoubleValueField(.mouseEventPressure, value: pen.pressure)
            cg.setDoubleValueField(.tabletEventPointPressure, value: pen.pressure)
            let reach = tan(pen.lean)
            cg.setDoubleValueField(.tabletEventTiltX, value: atan(reach * cos(pen.azimuth)) / PenInput.fullTilt)
            cg.setDoubleValueField(.tabletEventTiltY, value: -atan(reach * sin(pen.azimuth)) / PenInput.fullTilt)
            cg.setIntegerValueField(.tabletEventDeviceID, value: Int64(device))
            cg.setIntegerValueField(.tabletEventPointButtons, value: Int64(buttons | (pen.pressure > 0 ? 1 : 0)))
        }
        return try XCTUnwrap(NSEvent(cgEvent: cg))
    }

    func proximity(_ enters: Bool, eraser: Bool = false, device: Int = 7) throws -> NSEvent {
        let cg = try XCTUnwrap(CGEvent(source: nil))
        cg.type = .tabletProximity
        cg.setIntegerValueField(.tabletProximityEventEnterProximity, value: enters ? 1 : 0)
        cg.setIntegerValueField(.tabletProximityEventPointerType, value: eraser ? 3 : 1)
        cg.setIntegerValueField(.tabletProximityEventDeviceID, value: Int64(device))
        return try XCTUnwrap(NSEvent(cgEvent: cg))
    }

    /// Fingers: `phase` 1 began, 2 changed, 4 ended; `momentum` the same.
    func scroll(_ dx: Double, _ dy: Double, at: Point, wheel: Bool = false, phase: Int64 = 2, momentum: Int64 = 0, flags: CGEventFlags = []) throws -> NSEvent {
        let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: wheel ? .line : .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0))
        cg.location = quartz(at.x, at.y)
        cg.flags = flags
        cg.timestamp = UInt64(clock * 1e9)
        if !wheel {
            cg.setIntegerValueField(CGEventField(rawValue: 99)!, value: phase)
            cg.setIntegerValueField(CGEventField(rawValue: 123)!, value: momentum)
        }
        return try XCTUnwrap(NSEvent(cgEvent: cg))
    }
}

@MainActor final class BoardInputTests: XCTestCase {
    private var b: BoardToolBench!
    private var e: BoardEvents!
    private var canvas: BoardCanvas { b.canvas! }
    private var s: Store { b.store }
    private let writing = PenReading(pressure: 0.42, lean: 0.5, azimuth: 0.7)

    override func setUp() async throws {
        ShellTestSupport.prepare()
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        PenSettings.shared.reset()
        PenKeys.shared.forget()
        b = BoardToolBench([Build.rect("a", 100, 100, 200, 120), Build.rect("b", 600, 100, 200, 120)], canvas: true)
        e = BoardEvents(window: b.nsWindow!, canvas: b.canvas!)
    }

    override func tearDown() async throws {
        PenInput.shared.proximity(try e.proximity(false))
        XCTAssertTrue(NSEvent.isMouseCoalescingEnabled)
        b.destroy()
        b = nil
        TextMetrics.setMeasurer(nil)
        PenSettings.shared.reset()
        PenKeys.shared.forget()
    }

    private func drag(_ points: [Point], pen: PenReading? = nil, buttons: Int = 0, flags: CGEventFlags = []) throws {
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, points[0].x, points[0].y, flags: flags, pen: pen, buttons: buttons))
        for p in points.dropFirst() {
            e.clock += 0.008
            canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, p.x, p.y, flags: flags, pen: pen, buttons: buttons))
        }
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, points.last!.x, points.last!.y, flags: flags, pen: pen.map { PenReading(pressure: 0, lean: $0.lean, azimuth: $0.azimuth) }, buttons: buttons))
        e.clock += 1
    }

    func testAMouseDraws() throws {
        s.setTool(.pen)
        try drag([Point(20, 300), Point(60.5, 320.25), Point(120, 300)])
        let el = try XCTUnwrap(s.elements.last)
        XCTAssertEqual(el.type, .path)
        XCTAssertNil(el.widths)
        XCTAssertEqual(el.x, 20, accuracy: 1)
        XCTAssertEqual(el.w, 100, accuracy: 1)
        s.setTool(.rect)
        try drag([Point(20, 400), Point(60, 410)], flags: .maskShift)
        XCTAssertEqual(s.elements.last?.h ?? 0, 40, accuracy: 0.01)
    }

    func testThePencilDrawsWithPressureAndFractions() throws {
        s.setTool(.pencil)
        PenInput.shared.proximity(try e.proximity(true))
        let points = (0...40).map { Point(20 + 4 * Double($0) + 0.25, 300.5 + 0.4 * Double($0)) }
        try drag(points, pen: PenReading(pressure: 0.9, lean: 0.4, azimuth: 0))
        let el = try XCTUnwrap(s.elements.last)
        XCTAssertGreaterThan(try XCTUnwrap(el.widths).max()!, 1.5)
        XCTAssertEqual(el.x, 20.25, accuracy: 0.01)
        XCTAssertEqual(el.y, 300.5, accuracy: 0.01)
        XCTAssertEqual(el.h, 16, accuracy: 0.05)
        // The pen tool draws an even line, however hard the pen is pressed.
        s.setTool(.pen)
        try drag(points, pen: PenReading(pressure: 0.9, lean: 0.4, azimuth: 0))
        let even = try XCTUnwrap(s.elements.last)
        XCTAssertNil(even.widths)
        XCTAssertEqual(even.x, 20.25, accuracy: 0.01)
        XCTAssertEqual(even.y, 300.5, accuracy: 0.01)
    }

    /// (Trackpads report pressure with every click: it must not count.)
    func testForceTouchIsNoPen() throws {
        s.setTool(.pen)
        let press = try XCTUnwrap(NSEvent.mouseEvent(
            with: .leftMouseDown, location: b.nsWindow!.convertPoint(toScreen: canvas.convert(NSPoint(x: 20, y: 300), to: nil)), modifierFlags: [], timestamp: 1, windowNumber: 0, context: nil,
            eventNumber: 1, clickCount: 1, pressure: 0.6))
        XCTAssertFalse(PenInput.shared.isPen(press))
        canvas.mouseDown(with: press)
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 90, 330))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 90, 330))
        XCTAssertNil(try XCTUnwrap(s.elements.last).widths)
        XCTAssertEqual(s.elements.count, 3)
    }

    func testReadingsOfEvents() throws {
        let sent = PenReading(pressure: 0.37, lean: 0.8, azimuth: -2.1)
        let event = try e.mouse(.leftMouseDragged, 50, 50, pen: sent, buttons: 2)
        XCTAssertTrue(PenInput.shared.isPen(event))
        let got = PenInput.shared.reading(event)
        XCTAssertEqual(got.pressure, sent.pressure, accuracy: 1.0 / 4096)
        XCTAssertEqual(got.lean, sent.lean, accuracy: 0.02)
        XCTAssertEqual(got.azimuth, sent.azimuth, accuracy: 0.02)
        XCTAssertTrue(event.buttonMask.contains(.penLowerSide))
        XCTAssertNil(PenInput.shared.override(event, PenSettings.Values()))
        var v = PenSettings.Values()
        v.lowerButton = .erase
        XCTAssertEqual(PenInput.shared.override(event, v), .erase)
        v.lowerButton = .system
        v.upperButton = .pan
        XCTAssertNil(PenInput.shared.override(event, v))
        XCTAssertEqual(PenInput.shared.override(try e.mouse(.mouseMoved, 5, 5, pen: writing, buttons: 4), v), .pan)
    }

    func testTheEraserEndErases() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true, eraser: true))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 80, 160, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)))
        XCTAssertEqual(b.tools.cursor.kind, .eraser)
        try drag([Point(80, 160), Point(200, 160)], pen: writing)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        PenInput.shared.proximity(try e.proximity(false))
        PenInput.shared.proximity(try e.proximity(true))
        try drag([Point(580, 160), Point(700, 160)], pen: writing)
        XCTAssertEqual(s.elements.count, 2)
        XCTAssertEqual(s.elements.last?.type, .path)
    }

    /// The Wacom One's pen has no eraser. With its upper button down before it comes near, the tablet says it has.
    func testAButtonHeldBeforeThePenComesNear() throws {
        s.setTool(.pen)
        let air = PenReading(pressure: 0, lean: 0, azimuth: 0)
        func use() throws -> CursorKind {
            PenInput.shared.proximity(try e.proximity(true, eraser: true))
            defer { PenInput.shared.proximity(try! e.proximity(false)) }
            canvas.mouseMoved(with: try e.mouse(.mouseMoved, 80, 160, pen: air))
            XCTAssertFalse(b.tools.isBusy(), "it pans with the tip only")
            let kind = b.tools.cursor.kind
            try drag([Point(80, 160), Point(200, 170)], pen: writing)
            return kind
        }
        // The driver sent Space for a button before: that is what the button does.
        PenKeys.shared.saw(KeyLike(key: " ", code: "Space"))
        PenKeys.shared.saw(KeyLike(key: "e", code: "KeyE"))
        XCTAssertEqual(try use(), .grab)
        XCTAssertEqual(s.camera, Camera(x: -120, y: -10, z: 1))
        XCTAssertEqual(s.elements.map(\.id), ["a", "b"])
        s.setCamera(Camera(x: 0, y: 0, z: 1))
        // What the settings say goes first.
        PenSettings.shared.values.upperButton = .erase
        XCTAssertEqual(try use(), .eraser)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        s.undo()
        PenKeys.shared.forget()
        PenSettings.shared.values.upperButton = .pan
        XCTAssertEqual(try use(), .grab)
        XCTAssertEqual(s.elements.count, 2)
        s.setCamera(Camera(x: 0, y: 0, z: 1))
        // A pen that really has an eraser.
        PenSettings.shared.values.hasEraser = true
        XCTAssertEqual(try use(), .eraser)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        XCTAssertEqual(s.tool, .pen)
    }

    func testTheKeysOfAPensButtons() throws {
        let space = KeyLike(key: " ", code: "Space"), e = KeyLike(key: "e", code: "KeyE"), f = KeyLike(key: "F13", code: "F13")
        let keys = PenKeys.shared
        XCTAssertFalse(keys.pan)
        for k in [space, e, e, space, e] { keys.saw(k) }
        XCTAssertEqual(keys.recent, [space, e])
        XCTAssertTrue(keys.pan)
        XCTAssertTrue(PenKeys().pan, "kept")
        // Two buttons: the third key took the place of the oldest.
        keys.saw(f)
        XCTAssertEqual(keys.recent, [e, f])
        XCTAssertFalse(keys.pan)
        keys.saw(KeyLike(key: "h", code: "KeyH"))
        XCTAssertTrue(keys.pan, "the shortcut of the hand tool")
        XCTAssertEqual(PenKeys.describe(space), "Space (Pan)")
        XCTAssertEqual(PenKeys.describe(e), "E (Eraser)")
        XCTAssertEqual(PenKeys.describe(f), "F13 (no shortcut)")
        // Keys that a program sends, and those of a keyboard.
        let cg = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: true))
        cg.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
        XCTAssertFalse(PenKeys.isPosted(try XCTUnwrap(NSEvent(cgEvent: cg))))
        cg.setIntegerValueField(.eventSourceUnixProcessID, value: 4711)
        let sent = try XCTUnwrap(NSEvent(cgEvent: cg))
        XCTAssertTrue(PenKeys.isPosted(sent))
        XCTAssertFalse(PenKeys.isPens(sent), "no pen is near")
        PenInput.shared.proximity(try self.e.proximity(true))
        XCTAssertTrue(PenKeys.isPens(sent))
    }

    /// A button of the bar has the keys: Space presses it, unless it comes from the pen over the board.
    func testAPensKeyIsForTheBoard() throws {
        let keys = ShortcutHandler(app: b.app, listens: false)
        defer { keys.dispose() }
        let button = NSButton(title: "Button", target: nil, action: nil)
        canvas.superview?.addSubview(button)
        defer { button.removeFromSuperview() }
        let window = try XCTUnwrap(b.nsWindow)
        // (Whether a button takes the keys is a setting of the Mac: a text field always does.)
        let field = NSTextField(string: "")
        canvas.superview?.addSubview(field)
        defer { field.removeFromSuperview() }
        XCTAssertTrue(window.makeFirstResponder(field))
        XCTAssertEqual(keys.focusOf(window, pens: false), .text)
        XCTAssertEqual(keys.focusOf(window, pens: true), .text, "the pen is elsewhere")
        PenInput.shared.proximity(try e.proximity(true))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 80, 400, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)))
        XCTAssertEqual(keys.focusOf(window, pens: false), .text)
        XCTAssertEqual(keys.focusOf(window, pens: true), .board)
        window.makeFirstResponder(canvas)
    }

    /// SwiftUI sets the arrow after a click in the toolbar: the next move over the board puts the tool's cursor back.
    func testTheCursorComesBack() throws {
        s.setTool(.pen)
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 400, 300))
        XCTAssertEqual(NSCursor.current, NSCursor.crosshair)
        NSCursor.arrow.set()
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 401, 300))
        XCTAssertEqual(NSCursor.current, NSCursor.crosshair)
        s.setTool(.hand)
        XCTAssertEqual(NSCursor.current, b.tools.cursor.nsCursor)
        NSCursor.arrow.set()
    }

    /// A button pressed while the pen keeps still in the air: only its tablet data tells.
    func testAButtonWithoutAMove() throws {
        s.setTool(.pen)
        PenSettings.shared.values.lowerButton = .erase
        PenInput.shared.proximity(try e.proximity(true))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 400, 300, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)))
        XCTAssertEqual(b.tools.cursor.kind, .crosshair)
        let cg = try XCTUnwrap(CGEvent(source: nil))
        cg.type = .tabletPointer
        cg.location = try XCTUnwrap(e.mouse(.mouseMoved, 400, 300).cgEvent).location
        cg.setIntegerValueField(.tabletEventDeviceID, value: 7)
        cg.setIntegerValueField(.tabletEventPointButtons, value: 2)
        canvas.tabletPoint(with: try XCTUnwrap(NSEvent(cgEvent: cg)))
        XCTAssertEqual(b.tools.cursor.kind, .eraser)
        cg.setIntegerValueField(.tabletEventPointButtons, value: 0)
        canvas.tabletPoint(with: try XCTUnwrap(NSEvent(cgEvent: cg)))
        XCTAssertEqual(b.tools.cursor.kind, .crosshair)
        XCTAssertFalse(b.tools.isBusy())
    }

    /// A mouse reports whole points, many times a second: the steps must not show.
    func testAMouseDrawsSmoothly() throws {
        s.setTool(.pen)
        // A slanted line and an arc, as a mouse tells them.
        let line = (0...600).map { Point((20 + 0.5 * Double($0)).rounded(), (300 + 0.17 * Double($0)).rounded()) }
        let arc = (0...600).map { i in
            let t = Double(i) / 600 * .pi
            return Point((400 + 120 * cos(t)).rounded(), (300 + 120 * sin(t)).rounded())
        }
        /// How much the stroke turns in all, radians.
        func turning(_ p: [Point]) -> Double {
            var sum = 0.0
            for i in 1..<max(2, p.count - 1) where p.count > 2 {
                let a = atan2(p[i].y - p[i - 1].y, p[i].x - p[i - 1].x), b = atan2(p[i + 1].y - p[i].y, p[i + 1].x - p[i].x)
                sum += abs(Geometry.normalizeAngle(b - a))
            }
            return sum
        }
        for (points, turns) in [(line, 0.0), (arc, Double.pi)] {
            let distinct = points.enumerated().filter { $0.offset == 0 || points[$0.offset - 1] != $0.element }.map(\.element)
            try drag(distinct)
            let el = try XCTUnwrap(s.elements.last)
            let xy = try XCTUnwrap(el.points)
            let drawn = stride(from: 0, to: xy.count, by: 2).map { Point(el.x + xy[$0], el.y + xy[$0 + 1]) }
            XCTAssertLessThan(turning(drawn), turns + 0.6)
            XCTAssertGreaterThan(turning(Geometry.simplifyPoints(distinct, 0.4)), turns + 1.5, "the steps are there to begin with")
            // It begins and ends where the mouse did, and strays from what it said by less than a point.
            XCTAssertEqual(drawn.first, distinct.first)
            XCTAssertEqual(drawn.last, distinct.last)
            for p in distinct {
                let off = (1..<drawn.count).map { Geometry.distanceToSegment(p, drawn[$0 - 1], drawn[$0]) }.min()!
                XCTAssertLessThan(off, 1.3)
            }
        }
        // Zoomed in, a point of the mouse is a small part of a board unit.
        s.setCamera(Camera(x: 0, y: 0, z: 8))
        try drag([Point(100, 400), Point(300, 401), Point(500, 400)])
        XCTAssertEqual(try XCTUnwrap(s.elements.last).w, 50, accuracy: 0.01)
    }

    func testSideButtons() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        PenSettings.shared.values.lowerButton = .pan
        PenSettings.shared.values.upperButton = .erase
        // Panning needs no tip: the button alone, in the air.
        let air = PenReading(pressure: 0, lean: 0, azimuth: 0)
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 400, 300, pen: air))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 400, 300, pen: air, buttons: 2))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 430, 280, pen: air, buttons: 2))
        XCTAssertTrue(b.tools.isBusy())
        XCTAssertEqual(b.tools.cursor.kind, .grabbing)
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 430, 280, pen: air))
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.camera, Camera(x: -30, y: 20, z: 1))
        s.setCamera(Camera(x: 0, y: 0, z: 1))
        try drag([Point(80, 160), Point(200, 160)], pen: writing, buttons: 4)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        XCTAssertEqual(s.tool, .pen)
        // A click the driver makes of the button belongs to our setting too.
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 400, 300, button: .right, pen: air, buttons: 2))
        XCTAssertTrue(b.tools.isBusy())
        canvas.rightMouseUp(with: try e.mouse(.rightMouseUp, 400, 300, button: .right, pen: air))
        XCTAssertFalse(b.tools.isBusy())
    }

    func testAButtonLetGoDuringAStrokeChangesNothing() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        PenSettings.shared.values.lowerButton = .erase
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 80, 160, pen: writing, buttons: 2))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 150, 160, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 650, 160, pen: writing))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 650, 160, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)))
        XCTAssertTrue(s.elements.isEmpty)
    }

    func testPalmsDoNotDisturbAStroke() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 20, 300, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 60, 300, pen: writing))
        let camera = s.camera
        canvas.scrollWheel(with: try e.scroll(0, 30, at: Point(50, 50)))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 500, 500))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 520, 560))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 520, 560))
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 500, 500, button: .right))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 500, 500))
        XCTAssertEqual(s.camera, camera)
        XCTAssertTrue(b.tools.isBusy())
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 100, 300, pen: writing))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 100, 300, pen: writing))
        // The hand settles just after.
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 500, 500))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 500, 500))
        XCTAssertEqual(s.elements.count, 3)
        XCTAssertEqual(s.elements.last?.w ?? 0, 80, accuracy: 0.5)
        XCTAssertEqual(s.elements.last?.h ?? 9, 0, accuracy: 0.5)
    }

    func testThePenLeavesTheWindowAndTheTablet() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 900, 300, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 960, 300, pen: writing))
        canvas.mouseExited(with: try e.mouse(.mouseMoved, 1001, 300, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 1100, 300, pen: writing))
        XCTAssertTrue(b.tools.isBusy(), "outside the window it goes on")
        XCTAssertFalse(NSEvent.isMouseCoalescingEnabled)
        // Another pen's leaving means nothing.
        PenInput.shared.proximity(try e.proximity(false, device: 9))
        XCTAssertTrue(b.tools.isBusy())
        PenInput.shared.proximity(try e.proximity(false))
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.elements.count, 3)
        XCTAssertEqual(s.elements.last?.w ?? 0, 200, accuracy: 0.5)
        XCTAssertFalse(s.hasUncommitted)
        // The release that comes too late does nothing.
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 1100, 300, pen: writing))
        XCTAssertEqual(s.elements.count, 3)
    }

    func testPressureChangesInPlace() throws {
        s.setTool(.pencil)
        PenInput.shared.proximity(try e.proximity(true))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 400, 300, pen: PenReading(pressure: 0.1, lean: 0, azimuth: 0)))
        let light = try XCTUnwrap(s.overlay.draft?.widths?.first)
        let at = try XCTUnwrap(e.mouse(.leftMouseDragged, 400, 300).cgEvent)
        let cg = try XCTUnwrap(CGEvent(source: nil))
        cg.type = .tabletPointer
        cg.location = at.location
        cg.setDoubleValueField(.tabletEventPointPressure, value: 1)
        cg.setIntegerValueField(.tabletEventPointButtons, value: 1)
        cg.setIntegerValueField(.tabletEventDeviceID, value: 7)
        let point = try XCTUnwrap(NSEvent(cgEvent: cg))
        XCTAssertEqual(point.type, .tabletPoint)
        canvas.tabletPoint(with: point)
        XCTAssertGreaterThan(try XCTUnwrap(s.overlay.draft?.widths?.first), light)
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 400, 300, pen: PenReading(pressure: 0, lean: 0, azimuth: 0)))
        XCTAssertEqual(s.elements.count, 3)
    }

    func testButtons() throws {
        var menus: [Point] = []
        canvas.contextMenu = { at, _ in
            menus.append(at)
            return nil
        }
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 150, 100, flags: .maskControl))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 150, 100, flags: .maskControl))
        XCTAssertTrue(s.selection.isEmpty, "Control-click is a right click")
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 151, 100, button: .right))
        XCTAssertEqual(menus, [Point(150, 100), Point(151, 100)])
        s.setTool(.pen)
        canvas.otherMouseDown(with: try e.mouse(.otherMouseDown, 400, 400, button: .center))
        canvas.otherMouseDragged(with: try e.mouse(.otherMouseDragged, 420, 370, button: .center))
        canvas.otherMouseUp(with: try e.mouse(.otherMouseUp, 420, 370, button: .center))
        XCTAssertEqual(s.camera, Camera(x: -20, y: 30, z: 1))
        XCTAssertEqual(s.elements.count, 2)
        // The buttons of a mouse for back and forward are not the middle one.
        canvas.otherMouseDown(with: try e.mouse(.otherMouseDown, 400, 400, button: CGMouseButton(rawValue: 3)!))
        XCTAssertFalse(b.tools.isBusy())
    }

    /// The pen's buttons as clicks: what the tablet's own settings make of them.
    func testClicksOfThePensButtons() throws {
        var menus = 0
        canvas.contextMenu = { _, _ in
            menus += 1
            return nil
        }
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        let air = PenReading(pressure: 0, lean: 0.4, azimuth: 0.4)
        // Some drivers leave the number of the button out of a middle click.
        for number in [0, 2] as [UInt32] {
            s.setCamera(Camera(x: 0, y: 0, z: 1))
            let button = CGMouseButton(rawValue: number)!
            canvas.otherMouseDown(with: try e.mouse(.otherMouseDown, 400, 400, button: button, pen: air, buttons: 4))
            canvas.otherMouseDragged(with: try e.mouse(.otherMouseDragged, 420, 370, button: button, pen: air, buttons: 4))
            canvas.otherMouseUp(with: try e.mouse(.otherMouseUp, 420, 370, button: button, pen: air))
            XCTAssertEqual(s.camera, Camera(x: -20, y: 30, z: 1), "\(number)")
            XCTAssertFalse(b.tools.isBusy())
        }
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 400, 300, button: .right, pen: air, buttons: 2))
        XCTAssertEqual(menus, 1)
        // Control and a tap is a right click, as with a mouse, also right after a stroke.
        try drag([Point(20, 300), Point(90, 300)], pen: writing)
        XCTAssertEqual(s.elements.count, 3)
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 400, 300, flags: .maskControl, pen: writing))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 400, 300, flags: .maskControl, pen: air))
        XCTAssertEqual(menus, 2)
        XCTAssertEqual(s.elements.count, 3)
    }

    /// A side button that erases, in each of the ways the tablet's driver reports it.
    func testErasingWithAButtonEveryWay() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        PenSettings.shared.values.lowerButton = .erase
        let air = PenReading(pressure: 0, lean: 0.4, azimuth: 0.4)
        canvas.contextMenu = { _, _ in
            XCTFail("the button is ours")
            return nil
        }
        // "Hover click": the button is a right click in the air, then the tip comes down.
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 80, 160, pen: air))
        XCTAssertEqual(b.tools.cursor.kind, .crosshair)
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 80, 160, button: .right, pen: air, buttons: 2))
        XCTAssertEqual(b.tools.cursor.kind, .eraser)
        XCTAssertFalse(b.tools.isBusy())
        try drag([Point(80, 160), Point(120, 160)], pen: writing, buttons: 2)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        canvas.rightMouseUp(with: try e.mouse(.rightMouseUp, 120, 160, button: .right, pen: air))
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 121, 160, pen: air))
        XCTAssertEqual(b.tools.cursor.kind, .crosshair)
        s.undo()
        // "Click & tap": the right click comes only with the tip, instead of a left one.
        canvas.rightMouseDown(with: try e.mouse(.rightMouseDown, 80, 160, button: .right, pen: writing, buttons: 2))
        canvas.rightMouseDragged(with: try e.mouse(.rightMouseDragged, 120, 160, button: .right, pen: writing, buttons: 2))
        XCTAssertTrue(b.tools.isBusy())
        canvas.rightMouseUp(with: try e.mouse(.rightMouseUp, 120, 160, button: .right, pen: air, buttons: 2))
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        s.undo()
        // The driver's own "Erase": the pen goes and comes back as its other end, here in the middle of a stroke.
        PenSettings.shared.values.lowerButton = .system
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 20, 160, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 60, 160, pen: writing))
        PenInput.shared.proximity(try e.proximity(false))
        PenInput.shared.proximity(try e.proximity(true, eraser: true))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 80, 160, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 120, 160, pen: writing))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 120, 160, pen: air))
        XCTAssertEqual(s.elements.map { $0.id == "b" ? "b" : $0.type.rawValue }, ["b", "path"])
    }

    /// The tablet's settings make a key of the button, and the key holds a tool.
    func testAButtonThatHoldsATool() throws {
        let keys = ShortcutHandler(app: b.app, listens: false)
        Keymap.setHold(.toolEraser, true)
        defer {
            keys.dispose()
            Keymap.resetKeymap()
        }
        let key = KeyLike(key: "e", code: "KeyE", meta: false, ctrl: false, alt: false, shift: false, repeat: false)
        s.setTool(.pencil)
        PenInput.shared.proximity(try e.proximity(true))
        try drag([Point(20, 300), Point(90, 300)], pen: writing)
        XCTAssertTrue(keys.keyDown(key, focus: .board))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 80, 160, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 120, 160, pen: writing))
        // Let go too early: the pen erases until it lifts.
        keys.keyUp(key)
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 610, 160, pen: writing))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 610, 160, pen: PenReading(pressure: 0)))
        XCTAssertEqual(s.elements.map(\.type), [.path])
        XCTAssertEqual(s.tool, .pencil)
        try drag([Point(20, 400), Point(90, 400)], pen: writing)
        XCTAssertNotNil(try XCTUnwrap(s.elements.last).widths)
        XCTAssertEqual(s.elements.count, 2)
    }

    /// Panning with a held button goes on while the tip touches the glass and lifts again.
    func testPanningInTheAirAndOnTheGlass() throws {
        s.setTool(.pen)
        PenInput.shared.proximity(try e.proximity(true))
        PenSettings.shared.values.upperButton = .pan
        let air = PenReading(pressure: 0, lean: 0.4, azimuth: 0.4)
        canvas.otherMouseDown(with: try e.mouse(.otherMouseDown, 400, 300, button: .center, pen: air, buttons: 4))
        canvas.otherMouseDragged(with: try e.mouse(.otherMouseDragged, 410, 300, button: .center, pen: air, buttons: 4))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 410, 300, pen: writing, buttons: 4))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 430, 300, pen: writing, buttons: 4))
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 430, 300, pen: air, buttons: 4))
        XCTAssertTrue(b.tools.isBusy())
        canvas.mouseMoved(with: try e.mouse(.mouseMoved, 440, 300, pen: air, buttons: 4))
        canvas.otherMouseUp(with: try e.mouse(.otherMouseUp, 440, 300, button: .center, pen: air))
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.camera, Camera(x: -40, y: 0, z: 1))
        XCTAssertEqual(s.elements.count, 2)
    }

    func testEveryToolWithAPen() throws {
        PenInput.shared.proximity(try e.proximity(true))
        let laid = PenReading(pressure: 0.42, lean: 1, azimuth: 1.5)
        func widths(_ values: (inout PenSettings.Values) -> Void = { _ in }, pen: PenReading, dash: Dash = .solid, tool: ToolId = .pencil) throws -> [Double]? {
            PenSettings.shared.reset()
            values(&PenSettings.shared.values)
            s.setTool(tool)
            s.setPrefs(StylePatch(dash: dash))
            try drag((0...20).map { Point(20 + 10 * Double($0), 400) }, pen: pen)
            let el = try XCTUnwrap(s.elements.last)
            XCTAssertEqual(el.type, .path)
            s.undo()
            return el.widths
        }
        func middle(_ w: [Double]?) throws -> Double { try XCTUnwrap(w)[XCTUnwrap(w).count / 2] }
        // (The tools of the other bench: the model of the settings, as in the app.)
        b.tools.penModel = { PenSettings.shared.model }
        let normal = try middle(widths(pen: writing))
        XCTAssertEqual(normal, 1, accuracy: 0.02)
        // Each setting does what it says.
        XCTAssertGreaterThan(try middle(widths({ $0.response = .soft }, pen: writing)), normal + 0.1)
        XCTAssertLessThan(try middle(widths({ $0.response = .firm }, pen: writing)), normal - 0.1)
        XCTAssertGreaterThan(try middle(widths({ $0.fine = -1 }, pen: writing)), normal + 0.05)
        XCTAssertLessThan(try middle(widths({ $0.fine = 1 }, pen: writing)), normal - 0.05)
        let hard = PenReading(pressure: 1, lean: 0.3, azimuth: 0), soft = PenReading(pressure: 0.02, lean: 0.3, azimuth: 0)
        XCTAssertEqual(try middle(widths({ $0.maxFactor = 3 }, pen: hard)), 3, accuracy: 0.05)
        XCTAssertEqual(try middle(widths({ $0.minFactor = 0.7 }, pen: soft)), 0.72, accuracy: 0.04)
        XCTAssertNil(try widths({ $0.pressure = false }, pen: hard))
        let tilted = try middle(widths(pen: laid))
        XCTAssertGreaterThan(try middle(widths({ $0.tiltStrength = 1 }, pen: laid)), tilted + 0.3)
        XCTAssertLessThan(try middle(widths({ $0.tilt = false }, pen: laid)), tilted - 0.5)
        XCTAssertGreaterThan(try middle(widths({ $0.pressure = false }, pen: laid)), 1.5)
        XCTAssertNil(try widths({ $0.pressure = false; $0.tilt = false }, pen: laid))
        XCTAssertNotNil(try widths(pen: hard, dash: .dashed), "its line is always solid")
        XCTAssertNil(try widths(pen: hard, tool: .pen))
        XCTAssertNil(try widths(pen: hard, tool: .highlighter))
        PenSettings.shared.reset()
        s.setPrefs(StylePatch(dash: .solid))
        // The other tools take a pen for a mouse.
        s.setTool(.rect)
        try drag([Point(400, 400), Point(500, 460)], pen: writing)
        XCTAssertEqual(s.elements.last?.type, .rect)
        XCTAssertEqual(s.elements.last?.w ?? 0, 100, accuracy: 0.01)
        XCTAssertEqual(s.tool, .select)
        try drag([Point(400, 430), Point(440, 430), Point(420, 430)], pen: writing)
        s.setSelection([])
        s.setTool(.eraser)
        try drag([Point(80, 160), Point(120, 160)], pen: writing)
        XCTAssertNil(s.getElement("a"))
        s.setTool(.hand)
        try drag([Point(300, 300), Point(330, 310)], pen: writing)
        XCTAssertEqual(s.camera, Camera(x: -30, y: -10, z: 1))
        s.setTool(.text)
        try drag([Point(300, 600), Point(301, 600)], pen: writing)
        XCTAssertNotNil(s.editingId)
        // The next tap only ends the typing.
        let count = s.elements.count
        try drag([Point(700, 600), Point(760, 600)], pen: writing)
        XCTAssertNil(s.editingId)
        XCTAssertLessThanOrEqual(s.elements.count, count)
    }

    /// Drivers may send the pen's coming and going inside a mouse event.
    func testProximityInsideAMouseEvent() throws {
        func moved(_ enters: Bool, eraser: Bool = false) throws -> NSEvent {
            let cg = try XCTUnwrap(e.mouse(.mouseMoved, 80, 160).cgEvent)
            cg.setIntegerValueField(.mouseEventSubtype, value: Int64(CGEventMouseSubtype.tabletProximity.rawValue))
            cg.setIntegerValueField(.tabletProximityEventEnterProximity, value: enters ? 1 : 0)
            cg.setIntegerValueField(.tabletProximityEventPointerType, value: eraser ? 3 : 1)
            cg.setIntegerValueField(.tabletProximityEventDeviceID, value: 7)
            return try XCTUnwrap(NSEvent(cgEvent: cg))
        }
        s.setTool(.pen)
        PenInput.shared.proximity(try moved(true, eraser: true))
        try drag([Point(80, 160), Point(200, 160)], pen: writing)
        XCTAssertEqual(s.elements.map(\.id), ["b"])
        PenInput.shared.proximity(try moved(false))
        XCTAssertFalse(PenInput.shared.inProximity)
        PenInput.shared.proximity(try moved(true))
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 580, 160, pen: writing))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 640, 160, pen: writing))
        PenInput.shared.proximity(try moved(false))
        XCTAssertFalse(b.tools.isBusy())
        XCTAssertEqual(s.elements.count, 2)
    }

    /// The tip slides a little on the glass when it taps.
    func testTapsOfAPen() throws {
        PenInput.shared.proximity(try e.proximity(true))
        let before = try XCTUnwrap(s.getElement("a"))
        // A mouse is as exact as the web's.
        try drag([Point(100, 160), Point(103, 163)])
        XCTAssertEqual(s.getElement("a")?.x, before.x + 3)
        s.undo()
        s.setSelection([])
        try drag([Point(100, 160), Point(103, 163)], pen: writing)
        XCTAssertEqual(s.selection, ["a"])
        XCTAssertEqual(s.getElement("a")?.json, before.json)
        try drag([Point(100, 160), Point(110, 165)], pen: writing)
        XCTAssertEqual(s.getElement("a")?.x, before.x + 10)
        s.undo()
        // Twice: not quite the same place, and not as quick as a mouse.
        try drag([Point(200, 160), Point(201, 160)], pen: writing)
        e.clock -= 0.6
        try drag([Point(209, 154), Point(208, 154)], pen: writing)
        XCTAssertEqual(s.editingId, "a")
        s.setEditing(nil)
        XCTAssertEqual(s.getElement("a")?.x, before.x)
    }

    func testOnlyAPenDrawsInAWindowBehind() throws {
        XCTAssertFalse(canvas.acceptsFirstMouse(for: try e.mouse(.leftMouseDown, 5, 5)))
        XCTAssertTrue(canvas.acceptsFirstMouse(for: try e.mouse(.leftMouseDown, 5, 5, pen: writing)))
        XCTAssertFalse(canvas.acceptsFirstMouse(for: nil))
    }

    func testScrolling() throws {
        canvas.scrollWheel(with: try e.scroll(-12, -30, at: Point(500, 500)))
        XCTAssertEqual(s.camera, Camera(x: 12, y: 30, z: 1), "fingers pan")
        canvas.scrollWheel(with: try e.scroll(0, -10, at: Point(500, 500), phase: 0, momentum: 2))
        XCTAssertEqual(s.camera, Camera(x: 12, y: 40, z: 1), "and glide")
        e.clock += 2
        canvas.scrollWheel(with: try e.scroll(0, 1, at: Point(500, 500), wheel: true, phase: 0))
        XCTAssertGreaterThan(s.camera.z, 1.14)
        let in1 = s.camera.z
        e.clock += 2
        canvas.scrollWheel(with: try e.scroll(0, -1, at: Point(500, 500), wheel: true, phase: 0))
        XCTAssertEqual(s.camera.z, 1, accuracy: 1e-9)
        e.clock += 2
        canvas.scrollWheel(with: try e.scroll(0, 40, at: Point(500, 500), flags: .maskCommand))
        XCTAssertGreaterThan(s.camera.z, 1.14)
        XCTAssertGreaterThan(in1, 1)
        AppPrefs.setWheelMode(.pan)
        defer { AppPrefs.setWheelMode(.auto) }
        s.setCamera(Camera(x: 0, y: 0, z: 1))
        e.clock += 2
        canvas.scrollWheel(with: try e.scroll(0, -1, at: Point(500, 500), wheel: true, phase: 0))
        XCTAssertEqual(s.camera, Camera(x: 0, y: 40, z: 1))
    }

    func testDoubleClickEdits() throws {
        for _ in 0..<2 {
            canvas.mouseDown(with: try e.mouse(.leftMouseDown, 200, 160))
            canvas.mouseUp(with: try e.mouse(.leftMouseUp, 200, 160))
            e.clock += 0.1
        }
        XCTAssertEqual(s.editingId, "a")
        // The next press only ends that.
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 700, 160))
        XCTAssertNil(s.editingId)
        canvas.mouseUp(with: try e.mouse(.leftMouseUp, 700, 160))
    }

    func testClosingTheWindowKeepsTheStroke() throws {
        s.setTool(.pen)
        canvas.mouseDown(with: try e.mouse(.leftMouseDown, 20, 300))
        canvas.mouseDragged(with: try e.mouse(.leftMouseDragged, 90, 330))
        b.nsWindow?.contentView = nil
        XCTAssertEqual(s.elements.count, 3)
        XCTAssertFalse(b.tools.isBusy())
    }
}
