import AppKit
import SwiftUI
import WebKit
import XCTest
@testable import QuickWB

/// A board with its editors in a window that is never on screen.
@MainActor final class EditorsBench {
    final class Canvas: NSView {
        override var isFlipped: Bool { true }
        override var acceptsFirstResponder: Bool { true }
        var scrolls = 0
        override func scrollWheel(with event: NSEvent) { scrolls += 1 }
    }
    /// Behaves as the key window of the active app.
    final class Window: NSWindow {
        override var isKeyWindow: Bool { true }
        override var canBecomeKey: Bool { true }
        override func constrainFrameRect(_ frame: NSRect, to screen: NSScreen?) -> NSRect { frame }
        override var backingScaleFactor: CGFloat { 2 }
    }

    static let size = Viewport(w: 800, h: 600)
    let model: WindowModel
    let app: BoardApp
    let window: Window
    let canvas = Canvas()
    let root = NSView()
    private(set) var editor: TextEditorController!
    var toasts: [String] { model.toasts.map(\.message) }
    var store: Store { app.store }

    init(_ elements: [WBElement] = [], camera: Camera = Camera(x: 0, y: 0, z: 1), theme: ThemeName = .light) {
        _ = NSApplication.shared
        ShellTestSupport.prepare()
        model = WindowModel(route: .home)
        app = BoardApp(window: model)
        window = Window(contentRect: NSRect(x: -20000, y: -20000, width: Self.size.w, height: Self.size.h), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = Theme.appearance(theme)
        root.frame = NSRect(x: 0, y: 0, width: Self.size.w, height: Self.size.h)
        window.contentView = root
        canvas.frame = root.bounds
        root.addSubview(canvas)
        app.canvasView = canvas
        store.setTheme(theme)
        store.setViewport(Self.size)
        store.setCamera(camera)
        if !elements.isEmpty {
            store.addElements(elements)
            store.commit()
        }
        editor = TextEditorController(app: app)
        editor.view.frame = root.bounds
        root.addSubview(editor.view)
    }

    func close() {
        editor.dispose()
        app.dispose()
        window.contentView = nil
        window.close()
    }

    /// The text view of the running session.
    var input: EditorTextView? { find(EditorTextView.self, in: editor.view) }

    func find<T: NSView>(_ type: T.Type, in view: NSView) -> T? {
        if let hit = view as? T { return hit }
        for child in view.subviews { if let hit = find(type, in: child) { return hit } }
        return nil
    }

    static func key(_ characters: String, code: UInt16 = 0, _ flags: NSEvent.ModifierFlags = [], plain: String? = nil) -> NSEvent {
        NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
            characters: characters, charactersIgnoringModifiers: plain ?? characters, isARepeat: false, keyCode: code)!
    }

    /// Like a key pressed in the window: shortcuts first, then the first responder.
    func press(_ characters: String, code: UInt16 = 0, _ flags: NSEvent.ModifierFlags = []) {
        let event = Self.key(characters, code: code, flags)
        if flags.contains(.command), window.performKeyEquivalent(with: event) { return }
        window.firstResponder?.keyDown(with: event)
    }

    func turn(_ milliseconds: Int = 5) async { try? await Task.sleep(for: .milliseconds(milliseconds)) }

    func wait(_ seconds: Double = 10, _ what: String = "", _ done: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !done() {
            if Date() > end { return XCTFail("waited too long \(what)") }
            try? await Task.sleep(for: .milliseconds(5))
        }
    }

    // MARK: Pictures

    /// The board as the canvas draws it now.
    func board(editing: Bool, ratio: Double = 2) -> CGImage? {
        let options = RenderOptions(theme: store.theme, pixelRatio: ratio, images: app.images, editingId: editing ? store.editingId : nil)
        return Renderer.renderImage(Array(store.elements), store.camera, Self.size, options, background: .plain)
    }

    static func bitmap(_ w: Int, _ h: Int) -> CGContext {
        CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    }

    /// Everything as it is on screen: the board, then the layers of the editors over it.
    func screenshot(ratio: Double = 2) -> CGContext {
        let cg = Self.bitmap(Int(Self.size.w * ratio), Int(Self.size.h * ratio))
        if let image = board(editing: true, ratio: ratio) { cg.draw(image, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height)) }
        root.layoutSubtreeIfNeeded()
        cg.translateBy(x: 0, y: CGFloat(cg.height))
        cg.scaleBy(x: ratio, y: -ratio)
        cg.interpolationQuality = .none
        window.displayIfNeeded()
        CATransaction.flush()
        editor.view.layer?.render(in: cg)
        return cg
    }

    /// With the web page of the equation field, which is drawn by another process.
    func fullScreenshot(ratio: Double = 2) async -> CGContext {
        let field = app.equationField.view
        guard field.window != nil, !field.isHidden, field.alphaValue > 0 else { return screenshot(ratio: ratio) }
        await turn(150)
        field.isHidden = true
        let cg = screenshot(ratio: ratio)
        field.isHidden = false
        guard let image = try? await field.web.takeSnapshot(configuration: nil), let picture = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return cg }
        let r = field.convert(field.bounds, to: editor.view)
        cg.interpolationQuality = .high
        cg.saveGState()
        cg.translateBy(x: r.minX, y: r.maxY)
        cg.scaleBy(x: 1, y: -1)
        cg.draw(picture, in: CGRect(x: 0, y: 0, width: r.width, height: r.height))
        cg.restoreGState()
        return cg
    }

    static func save(_ cg: CGContext, _ name: String) {
        guard let dir = ProcessInfo.processInfo.environment["RENDER_DIR"], let image = cg.makeImage() else { return }
        let rep = NSBitmapImageRep(cgImage: image)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(filePath: dir).appending(path: "\(name).png"))
        print("IMAGE \(dir)/\(name).png")
    }

    /// Largest difference of a channel, and how many pixels differ by more than `over`.
    static func difference(_ a: CGContext, _ b: CGContext, over: Int = 2) -> (max: Int, count: Int) {
        let pa = a.data!.assumingMemoryBound(to: UInt8.self), pb = b.data!.assumingMemoryBound(to: UInt8.self)
        var most = 0, count = 0, same = false
        for i in 0..<(a.width * a.height) {
            if i % a.width == 0, memcmp(pa + i * 4, pb + i * 4, a.width * 4) == 0 { same = true } else if i % a.width == 0 { same = false }
            if same { continue }
            var d = 0
            for c in 0..<4 { d = max(d, abs(Int(pa[i * 4 + c]) - Int(pb[i * 4 + c]))) }
            most = max(most, d)
            if d > over { count += 1 }
        }
        return (most, count)
    }
}
