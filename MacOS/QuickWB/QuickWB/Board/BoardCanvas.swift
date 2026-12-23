import AppKit
import QuartzCore
import SwiftUI

/// IO/ sets one on the canvas to take files dropped on the board.
@MainActor protocol BoardDropTarget: AnyObject {
    var dropTypes: [NSPasteboard.PasteboardType] { get }
    /// Entered or moved; `at` is in canvas points.
    func dropUpdated(_ info: any NSDraggingInfo, at: Point) -> NSDragOperation
    func dropEnded()
    func performDrop(_ info: any NSDraggingInfo, at: Point) -> Bool
}

/// Shows the board and takes its pointer events (src/render/board.ts). The points of the view, from its top left
/// corner, are the screen points of the store's camera.
///
/// FRAMES. Every change of the store asks for a pass. A pass takes the newest state, has the scene's picture brought up
/// to date (ScenePresenter: off the main thread, waited for when it is quick), places it for the camera and lays the
/// overlays over it, all in one transaction. So nothing is ever shown half: a finished stroke is still the draft until
/// the picture with the stroke is there, and handles never run ahead of their element.
///
/// Passes run with the display (up to 120 a second) and stop when nothing changes. The first change after a pause does
/// not wait for the display.
@MainActor final class BoardCanvas: NSView {
    let store: Store
    let images: ImageCache
    let scene: ScenePresenter
    let overlay = BoardOverlay()

    /// Set by ToolController.
    weak var tools: ToolController? {
        didSet {
            tools?.onCursor = { [weak self] _ in self?.showCursor() }
        }
    }
    /// Right click, control-click, a pen's button: another menu than the board's own (ContextMenu) for this place
    /// (canvas points). Returning nil: nothing to pop up.
    var contextMenu: ((_ at: Point, _ event: NSEvent) -> NSMenu?)?
    var dropTarget: (any BoardDropTarget)? {
        didSet {
            unregisterDraggedTypes()
            if let dropTarget { registerForDraggedTypes(dropTarget.dropTypes) }
        }
    }
    /// Whose actions the Edit commands and the context menu call. Set by ToolController.
    weak var app: BoardApp?
    weak var shortcuts: ShortcutHandler?

    /// The camera the board is shown at now (whole pixels, up to half a pixel off store.camera).
    private(set) var shownCamera: Camera

    /// How passes went, for measuring: seconds on the main thread.
    private(set) var passes = 0
    private(set) var lastPassTime = 0.0

    var input = BoardInputState()

    private var link: CADisplayLink?
    private var dirty = false
    private var soon = false
    private var fallback = false
    private var idleTicks = 0
    private var lastPassAt = -Double.infinity
    private var cameraAt = -Double.infinity
    private var frameListeners: [(id: Int, call: (Camera) -> Void)] = []
    private var tickers: [(id: Int, call: () -> Void)] = []
    private var nextListener = 0
    private var flight: Flight?
    private var stops: [() -> Void] = []
    private var disposed = false

    init(store: Store, images: ImageCache) {
        self.store = store
        self.images = images
        scene = ScenePresenter(images: images)
        shownCamera = store.camera
        super.init(frame: .zero)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
        clipsToBounds = true
        layer?.addSublayer(scene.layer)
        layer?.addSublayer(overlay.layer)
        // Under the views that lie on the board.
        scene.layer.zPosition = -2
        overlay.layer.zPosition = -1
        pressureConfiguration = NSPressureConfiguration(pressureBehavior: .primaryClick)
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel("Whiteboard")

        scene.onReady = { [weak self] in self?.setNeedsPass() }
        images.onReady = { [weak self] in
            self?.scene.imagesChanged()
            self?.setNeedsPass()
        }
        // Loads the math engine and repaints once formulas can be typeset.
        stops.append(MathSync.watchMath(store) { [weak self] in self?.setNeedsPass() })
        stops.append(store.subscribe { [weak self] changed in self?.storeChanged(changed) })
        startInput()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Store changes that never affect pixels.
    private static let ignored: Set<ChangeKind> = [.history, .tool, .prefs]

    private func storeChanged(_ changed: Set<ChangeKind>) {
        if changed.contains(.camera) { cameraAt = Self.now() }
        if changed.contains(.tool) { showCursorSoon() }
        if changed.contains(.viewport) || !changed.isSubset(of: Self.ignored) { setNeedsPass() }
    }

    static func now() -> Double { ProcessInfo.processInfo.systemUptime }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override var focusRingType: NSFocusRingType {
        get { .none }
        set {}
    }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {}

    func dispose() {
        disposed = true
        link?.invalidate()
        link = nil
        stopInput()
        for s in stops { s() }
        stops = []
        scene.dispose()
        images.onReady = nil
        frameListeners = []
        tickers = []
        dropTarget = nil
    }

    // MARK: Size and display

    private var ratio: Double { Double(window?.backingScaleFactor ?? 0) > 0 ? Double(window?.backingScaleFactor ?? 2) : 2 }

    override func setFrameSize(_ size: NSSize) {
        super.setFrameSize(size)
        resized()
    }

    private func resized() {
        guard !disposed else { return }
        let size = bounds.size
        store.setViewport(Viewport(w: Double(size.width), h: Double(size.height)))
        // At once, or the window would show its new size with the old picture.
        displayNow()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        displayNow()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        link?.invalidate()
        link = nil
        windowChanged()
        guard window != nil, !disposed else { return }
        let link = displayLink(target: self, selector: #selector(tick))
        // Up to what the display can do.
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
        resized()
    }

    // MARK: Frames

    /// Something changed that shows.
    func setNeedsPass() {
        guard !disposed else { return }
        dirty = true
        idleTicks = 0
        link?.isPaused = false
        // The display's next turn is at most one frame away, but after a pause the change can still make this one.
        if !soon, Self.now() - lastPassAt > 0.007 {
            soon = true
            RunLoop.main.perform(inModes: [.common]) { [weak self] in
                MainActor.assumeIsolated {
                    self?.soon = false
                    self?.passIfDirty()
                }
            }
        }
        // Without a display (window off screen) nothing ticks.
        if !fallback {
            fallback = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                MainActor.assumeIsolated {
                    self?.fallback = false
                    self?.passIfDirty()
                }
            }
        }
    }

    /// What the display's link calls (also measured by tests).
    @objc func tick() {
        advance()
        passIfDirty()
        idleTicks = dirty || flight != nil || !tickers.isEmpty || scene.isPainting ? 0 : idleTicks + 1
        if idleTicks > 20 { link?.isPaused = true }
    }

    /// Runs what goes with every frame.
    private func advance() {
        if let flight { fly(flight) }
        for t in tickers { t.call() }
    }

    private func passIfDirty() { if dirty { pass(wait: 0.005) } }

    /// What could not be shown yet is tried again.
    func catchUp() { if dirty { setNeedsPass() } }

    /// Draw now instead of with the next frame, and completely.
    func displayNow() {
        guard !disposed else { return }
        for _ in 0..<4 where !pass(wait: 1) {}
    }

    @discardableResult private func pass(wait: Double) -> Bool {
        guard !disposed, store.viewport.w > 0, store.viewport.h > 0 else { return true }
        let start = Self.now()
        lastPassAt = start
        dirty = false
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }

        let exporting = store.mode == .export
        let overlayState = store.overlay
        let still = start - cameraAt > 0.1
        if !still, store.editingId != nil { settleSoon() }
        let request = ScenePresenter.Request(
            elements: store.elements, draft: overlayState.draft, camera: store.camera, viewport: store.viewport, ratio: ratio, theme: store.theme,
            editingId: store.editingId, faded: overlayState.erasing,
            outlined: exporting || store.editingId != nil || store.selection.count < 2 ? [] : store.selection, still: still)
        let done = scene.update(request, wait: wait)
        if !done { dirty = true }

        layer?.backgroundColor = MathDraw.cssColor(ThemeColors.of(store.theme).background)
        shownCamera = scene.place(store.camera)
        overlay.update(BoardOverlay.Input(
            camera: shownCamera, viewport: store.viewport, ratio: ratio, theme: store.theme, elements: scene.shown?.elements ?? store.elements,
            selection: store.selection, editing: store.editingId != nil, exporting: exporting, readOnly: store.readOnly, overlay: overlayState,
            crop: store.crop, solve: store.solve))
        for l in frameListeners { l.call(shownCamera) }
        passes += 1
        lastPassTime = Self.now() - start
        return done
    }

    private var settling = false
    private func settleSoon() {
        if settling { return }
        settling = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            MainActor.assumeIsolated {
                self?.settling = false
                self?.setNeedsPass()
            }
        }
    }

    /// Called in the same transaction that shows this camera, for everything that lies over the board and moves with it.
    /// Returns stop.
    func onFrame(_ call: @escaping (Camera) -> Void) -> () -> Void {
        nextListener += 1
        let id = nextListener
        frameListeners.append((id, call))
        return { [weak self] in self?.frameListeners.removeAll { $0.id == id } }
    }

    /// Called before every frame until the returned function is called; the display keeps running meanwhile.
    func onTick(_ call: @escaping () -> Void) -> () -> Void {
        nextListener += 1
        let id = nextListener
        tickers.append((id, call))
        idleTicks = 0
        link?.isPaused = false
        return { [weak self] in self?.tickers.removeAll { $0.id == id } }
    }

    // MARK: Camera flights

    private struct Flight {
        let from: Camera
        let to: Camera
        let start: Double
        /// Where it was put last: anything else that moves the camera ends the flight.
        var at: Camera
    }
    private static let flightTime = 0.28

    /// Move the view smoothly (at once with Reduce Motion).
    func animate(to camera: Camera) {
        guard link != nil, window?.isVisible == true, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            flight = nil
            return store.setCamera(camera)
        }
        flight = Flight(from: store.camera, to: camera, start: Self.now(), at: store.camera)
        setNeedsPass()
    }

    private func fly(_ f: Flight) {
        guard store.camera == f.at else {
            flight = nil
            return
        }
        let t = min(1, (Self.now() - f.start) / Self.flightTime)
        store.setCamera(Self.between(f.from, f.to, 1 - pow(1 - t, 3), store.viewport))
        flight?.at = store.camera
        if t >= 1 { flight = nil }
    }

    /// The camera a share `t` of the way: zoom changes evenly, and the point that ends in the middle travels straight there.
    static func between(_ a: Camera, _ b: Camera, _ t: Double, _ vp: Viewport) -> Camera {
        if t >= 1 { return b }
        let z = a.z * pow(b.z / a.z, t)
        let target = Point(b.x + vp.w / 2 / b.z, b.y + vp.h / 2 / b.z)
        let from = CameraMath.worldToScreen(a, target)
        let at = Point(from.x + (vp.w / 2 - from.x) * t, from.y + (vp.h / 2 - from.y) * t)
        return Camera(x: target.x - at.x / z, y: target.y - at.y / z, z: z)
    }

    // MARK: Pictures

    /// What the canvas shows, in device pixels (tests).
    func snapshot() -> CGImage? {
        displayNow()
        let r = ratio
        guard let picture = scene.image(), let shown = scene.shown, let buffer = PixelBuffer(Int((store.viewport.w * r).rounded()), Int((store.viewport.h * r).rounded())),
            let cg = PixelTarget(buffer).context(r)
        else { return nil }
        let at = CGPoint(x: (shown.camera.x - shownCamera.x) * shownCamera.z, y: (shown.camera.y - shownCamera.y) * shownCamera.z)
        let size = CGSize(width: Double(shown.width) / r, height: Double(shown.height) / r)
        cg.saveGState()
        cg.interpolationQuality = .none
        cg.translateBy(x: at.x, y: at.y + size.height)
        cg.scaleBy(x: 1, y: -1)
        cg.draw(picture, in: CGRect(origin: .zero, size: size))
        cg.restoreGState()
        overlay.layer.render(in: cg)
        return buffer.image
    }
}

extension BoardApp {
    /// The canvas by its own type. Nil only while the board is being put together.
    var canvas: BoardCanvas! { canvasView as? BoardCanvas }
}

/// The canvas in a SwiftUI screen. It fills the window: floating cards go on top.
struct BoardCanvasView: NSViewRepresentable {
    let canvas: BoardCanvas
    init(_ canvas: BoardCanvas) { self.canvas = canvas }
    func makeNSView(context: Context) -> BoardCanvas { canvas }
    func updateNSView(_ view: BoardCanvas, context: Context) {}
}
