import AppKit
import XCTest
@testable import QuickWB

/// How long frames take on a board of 20 000 elements: BOARD_BENCH=1 swift test -c release --filter BoardBenchTests
/// Every frame gets what its input would be, runs the canvas's own pass, and waits for its turn at 120 a second.
@MainActor final class BoardBenchTests: XCTestCase {
    private var b: BoardToolBench!
    private var canvas: BoardCanvas { b.canvas! }
    private var s: Store { b.store }

    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["BOARD_BENCH"] == nil, "BOARD_BENCH is not set")
        ShellTestSupport.prepare()
    }

    override func tearDown() async throws { b?.destroy() }

    private func open(_ size: NSSize) {
        b = BoardToolBench(RenderSpeedTests.board(20_000), canvas: true, size: size)
        s.setTool(.pen)
        canvas.displayNow()
    }

    /// The middle of the board at `zoom`.
    private func look(_ zoom: Double) {
        let box = Elements.contentBounds(s.elements.items)!
        s.setCamera(Camera(x: box.x + box.w / 2 - s.viewport.w / 2 / zoom, y: box.y + box.h / 2 - s.viewport.h / 2 / zoom, z: zoom))
        canvas.displayNow()
    }

    /// Main thread: input and pass. `paint`: the picture, off the main thread. `late`: frames that showed the picture
    /// before, moved to its new place.
    private func run(_ name: String, _ frames: Int, _ step: (Int) -> Void) {
        var main: [Double] = [], paint: [Double] = [], share: [Double] = []
        var late = 0
        var painted = canvas.scene.painted
        var next = BoardCanvas.now()
        for i in 0..<frames {
            let start = BoardCanvas.now()
            autoreleasepool {
                step(i)
                canvas.setNeedsPass()
                canvas.tick()
                CATransaction.flush()
            }
            main.append((BoardCanvas.now() - start) * 1000)
            if canvas.scene.painted != painted {
                painted = canvas.scene.painted
                paint.append(canvas.scene.lastTime * 1000)
                share.append(canvas.scene.lastShare)
            }
            if canvas.scene.isPainting { late += 1 }
            next = max(next + 1 / 120, BoardCanvas.now())
            RunLoop.main.run(until: Date(timeIntervalSinceNow: max(0, next - BoardCanvas.now())))
        }
        func of(_ v: [Double], _ p: Double) -> String {
            guard !v.isEmpty else { return "-" }
            return String(format: "%.1f", v.sorted()[min(v.count - 1, Int(Double(v.count) * p))])
        }
        let part = share.isEmpty ? 0 : share.reduce(0, +) / Double(share.count) * 100
        print("BENCH \(name.padding(toLength: 34, withPad: " ", startingAt: 0)) main \(of(main, 0.5)) / \(of(main, 0.95)) / \(of(main, 1)) ms   picture \(of(paint, 0.5)) / \(of(paint, 0.95)) / \(of(paint, 1)) ms, \(Int(part)) % painted, \(paint.count) pictures, \(late) of \(frames) frames moved the one before")
    }

    private func all(_ size: NSSize) {
        open(size)
        let whole = CameraMath.fitRect(Elements.contentBounds(s.elements.items)!, s.viewport, 20).z
        print("BENCH \(Int(size.width))x\(Int(size.height)) points, \(Int(canvas.scene.shown!.ratio))x; all of the board at zoom \(String(format: "%.3f", whole))")
        for (label, zoom) in [("100 %", 1.0), ("50 %", 0.5), ("20 %", 0.2), ("everything", whole)] {
            look(zoom)
            let start = s.camera
            run("pan, \(label)", 90) { i in s.setCamera(CameraMath.panBy(start, 14 * Double(i), 6 * Double(i))) }
            look(zoom)
            let at = Point(size.width / 2, size.height / 2)
            run("pinch, \(label)", 90) { i in b.tools.magnify(by: i < 45 ? 0.012 : -0.012, at: at) }
            look(zoom)
            let hand = BoardPenHand(rate: 240)
            let points = hand.draw(1.0, start: BoardCanvas.now(), { Point(100 + (size.width - 200) * $0, size.height / 2 + 150 * sin(14 * $0)) }, pressure: { 0.45 + 0.3 * sin(20 * $0) })
            b.tools.pointerDown(b.input([points[0]], .pen))
            run("pen stroke, \(label)", 120) { i in for k in [2 * i, 2 * i + 1] { b.tools.pointerMove(b.input([points[k]], .pen), pressed: true) } }
            run("its release, \(label)", 1) { _ in b.tools.pointerUp(b.input([points[240]], .pen)) }
        }
    }

    func testMacBook() throws { all(NSSize(width: 1512, height: 948)) }
    func testStudioDisplay() throws { all(NSSize(width: 2560, height: 1410)) }

    func testLongStroke() throws {
        open(NSSize(width: 1512, height: 948))
        for zoom in [1.0, 0.2] {
            look(zoom)
            for tool in [ToolId.pen, .highlighter] {
                s.setTool(tool)
                // 40 s of scribbling without lifting.
                let points = BoardPenHand(rate: 200).draw(40, { t in Point(750 + 600 * sin(97 * t) * cos(5 * t), 470 + 380 * sin(61 * t + 1)) }, pressure: { 0.45 + 0.3 * sin(200 * $0) })
                b.tools.pointerDown(b.input([points[0]], .pen))
                for part in 0..<4 {
                    let from = part * 2000
                    b.tools.pointerMove(b.input(Array(points[(from + 1)...(from + 1800)]), .pen), pressed: true)
                    run("\(tool) after \(from + 1800) points, zoom \(zoom)", 60) { i in b.tools.pointerMove(b.input([points[from + 1801 + i * 2], points[from + 1802 + i * 2]], .pen), pressed: true) }
                }
                run("its release", 1) { _ in b.tools.pointerUp(b.input([points[8000]], .pen)) }
            }
        }
    }

    func testDragging() throws {
        open(NSSize(width: 1512, height: 948))
        s.setTool(.select)
        for zoom in [1.0, 0.2] {
            look(zoom)
            let view = CameraMath.visibleWorldRect(s.camera, s.viewport)
            let shown = s.elements.filter { Geometry.rectsIntersect(Elements.renderBounds($0), view) }
            for n in [1, shown.count] {
                s.setSelection(shown.prefix(n).map(\.id))
                let frame = Handles.selectionFrame(s.selectedElements())!
                let at = CameraMath.worldToScreen(s.camera, Point(frame.cx, frame.cy))
                b.down(at.x, at.y)
                run("drag \(n) elements, zoom \(zoom)", 60) { i in b.move(at.x + 3 * Double(i), at.y + 2 * Double(i)) }
                b.up(at.x, at.y)
                s.setSelection([])
            }
            run("marquee, zoom \(zoom)", 60) { i in
                if i == 0 { b.down(2, 2) }
                b.move(20 + 20 * Double(i), 20 + 14 * Double(i))
            }
            b.up(5, 5)
            s.setTool(.eraser)
            b.down(100, 100)
            run("eraser, zoom \(zoom)", 60) { i in b.move(100 + 20 * Double(i), 100 + 12 * Double(i)) }
            run("its release, zoom \(zoom)", 1) { _ in b.up(1300, 820) }
            s.setTool(.select)
        }
    }
}
