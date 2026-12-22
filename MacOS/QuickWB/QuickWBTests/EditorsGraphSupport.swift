import AppKit
import SwiftUI
import WebKit
import XCTest
@testable import QuickWB

/// A board as the board screen puts it together: canvas, tools, editors and the graph panel, in a window that is never
/// on screen.
@MainActor final class EditorsGraphBench {
    let size: Viewport
    let model: WindowModel
    let app: BoardApp
    let window: EditorsBench.Window
    let canvas: BoardCanvas
    let tools: ToolController
    let editors: BoardEditors
    let root: NSHostingView<AnyView>
    var store: Store { app.store }
    var graph: GraphEditorModel { editors.graph }

    init(_ elements: [WBElement], camera: Camera = Camera(x: 0, y: 0, z: 1), theme: ThemeName = .light, size: Viewport = Viewport(w: 1000, h: 760)) {
        _ = NSApplication.shared
        ShellTestSupport.prepare()
        self.size = size
        model = WindowModel(route: .home)
        app = BoardApp(window: model)
        window = EditorsBench.Window(contentRect: NSRect(x: -20000, y: -20000, width: size.w, height: size.h), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = Theme.appearance(theme)
        app.store.setTheme(theme)
        app.store.setCamera(camera)
        canvas = BoardCanvas(store: app.store, images: app.images)
        app.canvasView = canvas
        tools = ToolController(canvas: canvas, app: app)
        app.tools = tools
        app.store.addElements(elements)
        app.store.commit()
        editors = BoardEditors(app: app, canvas: canvas.forEditors)
        root = NSHostingView(rootView: AnyView(ZStack { [app, canvas, editors] in
            BoardCanvasView(canvas)
            BoardEditorsView(editors)
            GraphEditorPanel(app: app)
        }.coordinateSpace(.named(ChromeLayout.space)).ignoresSafeArea()))
        root.frame = NSRect(x: 0, y: 0, width: size.w, height: size.h)
        window.contentView = root
        root.layoutSubtreeIfNeeded()
        window.makeFirstResponder(canvas)
    }

    func close() {
        editors.dispose()
        tools.destroy()
        // The two hold each other.
        app.tools = nil
        canvas.dispose()
        app.dispose()
        app.dropEquationField()
        window.contentView = nil
        window.close()
    }

    /// AppKit hands presses only to a window that is ordered in: far off every screen, or not at all.
    func orderIn() throws {
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        try XCTSkipIf(NSScreen.screens.contains { $0.frame.intersects(window.frame) }, "the window would be seen")
        window.orderBack(nil)
        try XCTSkipIf(NSScreen.screens.contains { $0.frame.intersects(window.frame) }, "the window would be seen")
    }

    /// A press and its release through the window, as AppKit sends them.
    func click(_ p: Point) async {
        window.sendEvent(mouse(.leftMouseDown, p))
        await settle(20)
        window.sendEvent(mouse(.leftMouseUp, p))
        await settle(80)
    }

    /// Select one element and let the panel come up.
    func select(_ id: String?) async {
        store.setSelection(id.map { [$0] } ?? [])
        await settle()
    }

    func settle(_ ms: Int = 30) async {
        canvas.displayNow()
        try? await Task.sleep(for: .milliseconds(ms))
        root.layoutSubtreeIfNeeded()
        try? await Task.sleep(for: .milliseconds(5))
    }

    func wait(_ seconds: Double = 10, _ what: String = "", _ done: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !done() {
            if Date() > end { return XCTFail("waited too long \(what)") }
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    func el(_ id: String) -> WBElement { store.getElement(id)! }

    func all<T: NSView>(_ type: T.Type, in view: NSView? = nil) -> [T] {
        let view = view ?? root
        return (view as? T).map { [$0] } ?? view.subviews.flatMap { all(type, in: $0) }
    }
    func field(_ stop: GraphFocus.Stop) -> GraphFieldView? { all(GraphFieldView.self).first { $0.stop == stop } }
    func expression(_ index: Int) -> GraphExpressionView? { all(GraphExpressionView.self).first { $0.stop == .expr(index) } }
    func slider(_ name: String) -> GraphSliderView? { all(GraphSliderView.self).first { $0.stop == .slider(name) } }

    /// Type into the field that has the keyboard.
    func type(_ text: String) { (window.firstResponder as? NSTextView)?.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0)) }
    func press(_ characters: String, code: UInt16 = 0, _ flags: NSEvent.ModifierFlags = []) {
        window.firstResponder?.keyDown(with: EditorsBench.key(characters, code: code, flags))
    }

    func mouse(_ type: NSEvent.EventType, _ p: Point, _ flags: NSEvent.ModifierFlags = []) -> NSEvent {
        NSEvent.mouseEvent(with: type, location: NSPoint(x: p.x, y: size.h - p.y), modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
    }

    /// The window as it looks, the web page of a math field included.
    func picture(_ name: String, ratio: Double = 2) async {
        canvas.displayNow()
        root.layoutSubtreeIfNeeded()
        let cg = EditorsBench.bitmap(Int(size.w * ratio), Int(size.h * ratio))
        if let image = canvas.snapshot() { cg.draw(image, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height)) }
        let field = app.equationField.view
        let page = field.window != nil && field.alphaValue > 0 && !field.isHidden
        if page { try? await Task.sleep(for: .milliseconds(150)) }
        canvas.isHidden = true
        if let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: cg.width, pixelsHigh: cg.height, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) {
            rep.size = root.bounds.size
            root.cacheDisplay(in: root.bounds, to: rep)
            if let image = rep.cgImage { cg.draw(image, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height)) }
        }
        canvas.isHidden = false
        if page, let shot = try? await field.web.takeSnapshot(configuration: nil), let image = shot.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            func up(_ v: NSView) -> CGRect {
                let r = v.convert(v.bounds, to: root)
                return CGRect(x: r.minX, y: size.h - r.maxY, width: r.width, height: r.height)
            }
            let r = up(field.web), clip = up(field)
            cg.scaleBy(x: ratio, y: ratio)
            cg.clip(to: clip)
            cg.draw(image, in: r)
        }
        EditorsBench.save(cg, name)
    }

    static func curve(_ line: String, _ index: Int = 0, known: [String] = []) -> GraphCurve {
        var c = GraphModel.newCurve([])
        c.color = GraphModel.curveColors[index % GraphModel.curveColors.count]
        return GraphModel.curveFromLine(c, line, known)
    }

    static func graph(_ id: String, _ lines: [String], _ rect: Rect = Rect(x: 420, y: 160, w: 480, h: 360), title: String = "", rotation: Double = 0) -> WBElement {
        var content = Elements.defaultGraphContent()
        content.title = title
        content.curves = lines.enumerated().map { curve($1, $0) }
        content.params = GraphModel.syncParams(content.curves, [])
        return Elements.createGraph(rect, content, Elements.defaultPrefs()).with { $0.id = id; $0.rotation = rotation }
    }
}
