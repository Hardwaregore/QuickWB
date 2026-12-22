import AppKit
import SwiftUI

/// The other people's pointers and selections, drawn over the canvas (the first half of mountPresence in
/// src/collab/presence.ts, and presence.css). It covers the same box as the canvas, below the floating cards, and takes no
/// clicks. LiveRoom reports this person's own.
///
/// Positions are kept in board coordinates and placed for every frame, so a pointer stays on the spot it points at while
/// the board is panned and zoomed. A display link runs while something moves and sleeps otherwise; a timer wakes it for
/// the next fade. With `follow` the canvas says which camera it shows, and pointers move with it in the same frame.
final class PresenceOverlay: NSView {
    private final class Track {
        var info: LivePeer
        var motion = CursorMotion()
        var selection: [String] = []
        var anchor: Point?
        let halo = CAShapeLayer()
        let line = CAShapeLayer()
        let cursor = CALayer()
        let arrowEdge = CAShapeLayer()
        let arrow = CAShapeLayer()
        let tag = CALayer()
        let edge = CALayer()
        let label = CALayer()
        /// What was last drawn, so that a frame only touches what changed.
        var shown = Presence.Drawing()
        init(_ info: LivePeer) { self.info = info }
        var layers: [CALayer] { [halo, line, cursor, edge, label] }
    }

    private let store: Store
    private let timers: any LiveTimers
    private let now: () -> Double
    private var room: LiveRoom?
    private var tracks: [String: Track] = [:]
    private var order: [String] = []
    private var stopRoom: (@MainActor () -> Void)?
    private var stopStore: (@MainActor () -> Void)?
    private var stopCanvas: (() -> Void)?
    /// The camera the canvas shows; nil when nothing follows a canvas.
    private var canvasCamera: Camera?
    private var link: CADisplayLink?
    private var timer: Int?
    private var timerAt: Double?
    private var selectionsDirty = true
    private var observers: [any NSObjectProtocol] = []
    /// Selections below, pointers above.
    private let below = CALayer()
    private let above = CALayer()
    /// Override Reduce Motion (tests).
    var reducedMotion: Bool?

    init(store: Store, timers: any LiveTimers = SystemTimers.shared, now: @escaping () -> Double = SystemTimers.now) {
        self.store = store
        self.timers = timers
        self.now = now
        super.init(frame: .zero)
        wantsLayer = true
        layerContentsRedrawPolicy = .never
        clipsToBounds = true
        layer?.addSublayer(below)
        layer?.addSublayer(above)
        setAccessibilityElement(false)
        setAccessibilityHidden(true)
        stopStore = store.subscribe { [weak self] in self?.storeChanged($0) }
        observers.append(NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.repaint() }
            })
    }

    required init?(coder: NSCoder) { fatalError("not from a nib") }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    private var reduced: Bool { reducedMotion ?? NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    // MARK: what is shown

    /// Shows the people of this room (nil: nobody). A role change makes a new one.
    func show(_ room: LiveRoom?) {
        if room === self.room { return }
        stopRoom?()
        stopRoom = nil
        for id in order { remove(id) }
        self.room = room
        stopRoom = room?.source.subscribe { [weak self] event in self?.heard(event) }
        syncPeers()
        render()
    }

    /// `frames` is BoardCanvas.onFrame: it calls back with the camera of every frame it shows, and returns what stops it.
    func follow(_ frames: (@escaping (Camera) -> Void) -> () -> Void) {
        stopCanvas?()
        canvasCamera = store.camera
        stopCanvas = frames { [weak self] camera in
            guard let self, camera != canvasCamera else { return }
            canvasCamera = camera
            selectionsDirty = true
            render()
        }
    }

    func dispose() {
        show(nil)
        stopStore?()
        stopStore = nil
        stopCanvas?()
        stopCanvas = nil
        link?.invalidate()
        link = nil
        setTimer(nil)
        for observer in observers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            NotificationCenter.default.removeObserver(observer)
        }
        observers = []
    }

    private func heard(_ event: LiveSyncEvent) {
        switch event {
        case .peers: syncPeers()
        case .presence(let peer):
            guard let state = room?.source.peerState(peer) else { return }
            adopt(state)
        default: return
        }
        wake()
    }

    private func syncPeers() {
        let peers = room?.source.peers ?? []
        let there = Set(peers.map(\.info.peer))
        for id in order where !there.contains(id) { remove(id) }
        for peer in peers { adopt(peer) }
        selectionsDirty = true
    }

    private func adopt(_ peer: LivePeerState) {
        let id = peer.info.peer
        let track: Track
        if let known = tracks[id] {
            track = known
            if track.info != peer.info {
                track.info = peer.info
                paint(track)
            }
        } else {
            track = make(peer.info)
            tracks[id] = track
            order.append(id)
        }
        let cursor = peer.cursor.flatMap { $0.x.isFinite && $0.y.isFinite ? $0 : nil }
        track.motion.update(cursor, now(), !reduced)
        if track.selection != peer.selection {
            track.selection = peer.selection
            selectionsDirty = true
        }
    }

    private func remove(_ id: String) {
        tracks.removeValue(forKey: id)?.layers.forEach { $0.removeFromSuperlayer() }
        order.removeAll { $0 == id }
    }

    private func storeChanged(_ kinds: Set<ChangeKind>) {
        if kinds.contains(.theme) { repaint() }
        if tracks.isEmpty { return }
        if kinds.contains(.viewport) || (kinds.contains(.camera) && canvasCamera == nil) {
            selectionsDirty = true
            wake()
        } else if kinds.contains(.elements), tracks.values.contains(where: { !$0.selection.isEmpty }) {
            selectionsDirty = true
            wake()
        }
    }

    // MARK: frames

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        link?.invalidate()
        link = nil
        observers.removeAll { observer in
            NotificationCenter.default.removeObserver(observer)
            return observer is WindowObserver
        }
        guard let window else { return }
        let link = displayLink(target: Ticker(self), selector: #selector(Ticker.tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.isPaused = true
        link.add(to: .main, forMode: .common)
        self.link = link
        repaint()
        // Nobody points at a board that cannot be seen.
        observers.append(WindowObserver(window) { [weak self] in self?.room?.pointerMoved(nil) })
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        repaint()
    }

    private final class WindowObserver: NSObject {
        private let hidden: () -> Void
        init(_ window: NSWindow, _ hidden: @escaping () -> Void) {
            self.hidden = hidden
            super.init()
            NotificationCenter.default.addObserver(self, selector: #selector(changed), name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        @objc private func changed(_ note: Notification) {
            if let window = note.object as? NSWindow, !window.occlusionState.contains(.visible) { hidden() }
        }
    }

    private final class Ticker: NSObject {
        private weak var view: PresenceOverlay?
        init(_ view: PresenceOverlay) { self.view = view }
        @objc func tick(_ link: CADisplayLink) {
            guard let view else { return link.invalidate() }
            view.render(at: link.targetTimestamp * 1000)
        }
    }

    private func wake() { link?.isPaused = false }

    /// What is drawn of each connection (tests).
    var drawings: [String: Presence.Drawing] { tracks.mapValues(\.shown) }
    var isAnimating: Bool { link?.isPaused == false }

    /// Places everything as of `time` (default: now).
    func render(at time: Double? = nil) {
        let time = time ?? now()
        let camera = canvasCamera ?? store.camera
        let viewport = store.viewport
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        if selectionsDirty {
            selectionsDirty = false
            for track in tracks.values {
                let shape = track.selection.isEmpty
                    ? Presence.SelectionShape() : Presence.selectionShape(track.selection, { store.getElement($0) }, camera, viewport)
                let path = shape.outlines.isEmpty ? nil : Self.path(shape.outlines)
                track.halo.path = path
                track.line.path = path
                track.anchor = shape.anchor
            }
        }
        var moving = false
        var next: Double?
        for track in tracks.values {
            let drawing = Presence.drawing(track.motion, track.anchor, camera, viewport, time)
            place(track, drawing)
            if drawing.moving { moving = true }
            if let at = drawing.next { next = min(next ?? at, at) }
        }
        link?.isPaused = !moving
        setTimer(next)
    }

    private func place(_ track: Track, _ next: Presence.Drawing) {
        let was = track.shown
        track.shown = next
        let scale = pixels
        func snap(_ p: Point) -> CGPoint { CGPoint(x: (p.x * scale).rounded() / scale, y: (p.y * scale).rounded() / scale) }
        if let p = next.cursor { track.cursor.position = snap(p) }
        if let p = next.edge { track.edge.position = snap(p) }
        if let p = next.label { track.label.position = snap(p) }
        fade(track.cursor, next.cursor == nil ? 0 : 1, was: was.cursor == nil ? 0 : 1, 0.16)
        fade(track.edge, next.edge == nil ? 0 : 0.9, was: was.edge == nil ? 0 : 0.9, 0.16)
        fade(track.label, next.label == nil ? 0 : 1, was: was.label == nil ? 0 : 1, 0.16)
        fade(track.tag, next.still ? 0 : 1, was: was.still ? 0 : 1, next.still ? 0.6 : 0.2)
    }

    private func fade(_ layer: CALayer, _ opacity: Float, was: Float, _ seconds: Double) {
        if opacity == was { return }
        let from = layer.presentation()?.opacity ?? was
        layer.opacity = opacity
        if reduced { return layer.removeAnimation(forKey: "fade") }
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = from
        animation.toValue = opacity
        animation.duration = seconds
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        layer.add(animation, forKey: "fade")
    }

    /// Draws again at this time unless something else happens first.
    private func setTimer(_ at: Double?) {
        if at == timerAt { return }
        if let timer { timers.clearTimeout(timer) }
        timer = nil
        timerAt = at
        guard let at else { return }
        timer = timers.setTimeout({ [weak self] in
            self?.timer = nil
            self?.timerAt = nil
            self?.render()
        }, max(0, at - now()) + 16)
    }

    // MARK: looks

    private var pixels: Double { Double(window?.backingScaleFactor ?? 2) }
    private var dark: Bool { store.theme == .dark }
    /// The board's own colour around a person's, and a hairline of the opposite tone around that: every colour stays
    /// visible on light and dark boards.
    private var haloColor: CGColor { Self.color(dark ? "#17171a" : "#ffffff") }
    private var edgeColor: CGColor {
        let strong = NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
        return dark ? CGColor(gray: 1, alpha: strong ? 0.8 : 0.42) : CGColor(srgbRed: 15 / 255, green: 15 / 255, blue: 20 / 255, alpha: strong ? 0.7 : 0.32)
    }

    static func color(_ hex: String) -> CGColor {
        let v = Int(hex.dropFirst(), radix: 16) ?? 0
        return CGColor(srgbRed: Double(v >> 16 & 255) / 255, green: Double(v >> 8 & 255) / 255, blue: Double(v & 255) / 255, alpha: 1)
    }

    private static func path(_ shapes: [[Point]]) -> CGPath {
        let path = CGMutablePath()
        for corners in shapes {
            path.addLines(between: corners.map { CGPoint(x: $0.x, y: $0.y) })
            path.closeSubpath()
        }
        return path
    }

    /// The pointer with its tip at the origin.
    private static let arrowPath = path([Presence.arrow.map { Point($0.x - 2, $0.y - 2) }])

    private func make(_ info: LivePeer) -> Track {
        let track = Track(info)
        for shape in [track.halo, track.line, track.arrowEdge, track.arrow] {
            shape.fillColor = nil
            shape.lineJoin = .round
        }
        track.halo.lineWidth = 3.5
        track.halo.opacity = 0.85
        track.line.lineWidth = 1.5
        track.arrowEdge.path = Self.arrowPath
        track.arrowEdge.lineWidth = 4
        track.arrow.path = Self.arrowPath
        track.arrow.lineWidth = 1.6
        track.arrow.strokeColor = CGColor(gray: 1, alpha: 1)
        for layer in [track.cursor, track.edge, track.label] { layer.opacity = 0 }
        track.cursor.addSublayer(track.arrowEdge)
        track.cursor.addSublayer(track.arrow)
        track.cursor.addSublayer(track.tag)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        below.addSublayer(track.halo)
        below.addSublayer(track.line)
        above.addSublayer(track.edge)
        above.addSublayer(track.label)
        above.addSublayer(track.cursor)
        paint(track)
        CATransaction.commit()
        return track
    }

    private func repaint() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for track in tracks.values { paint(track) }
        CATransaction.commit()
    }

    /// Colours and name.
    private func paint(_ track: Track) {
        let color = Presence.peerColor(track.info), name = Presence.peerName(track.info)
        track.halo.strokeColor = haloColor
        track.line.strokeColor = Self.color(color)
        track.arrowEdge.strokeColor = edgeColor
        track.arrow.fillColor = Self.color(color)
        for layer in [track.halo, track.line, track.arrowEdge, track.arrow] { layer.contentsScale = pixels }
        let tag = NameTag(name, color, halo: haloColor, edge: edgeColor, scale: pixels, size: 12, line: 16, padding: (2, 7, 3), radii: 7, maxWidth: 168)
        tag.put(on: track.tag, at: CGPoint(x: 12, y: 19))
        let label = NameTag(
            name, color, halo: haloColor, edge: edgeColor, scale: pixels, size: 11, line: 15, padding: (1, 6, 2), radii: 6, bottomLeft: 2, maxWidth: 140)
        // Above the corner of the outline.
        label.put(on: track.label, anchoredAt: CGPoint(x: -1.5, y: -4 - label.size.height))
        NameTag.dot(color, halo: haloColor, edge: edgeColor, scale: pixels, on: track.edge)
    }
}

/// A person's name on their colour, as a picture for a layer: rings of the board's colour and of the opposite tone, and a
/// soft shadow around it.
private struct NameTag {
    let size: CGSize
    private let image: CGImage?
    private let scale: Double
    /// Room for the rings and the shadow.
    private static let margin = 12.0

    init(
        _ name: String, _ color: String, halo: CGColor, edge: CGColor, scale: Double, size fontSize: Double, line: Double,
        padding: (top: Double, side: Double, bottom: Double), radii: Double, bottomLeft: Double? = nil, maxWidth: Double
    ) {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        style.minimumLineHeight = line
        style.maximumLineHeight = line
        let font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
        let ink = NSColor(cgColor: PresenceOverlay.color(Presence.inkOn(color))) ?? .white
        let text = NSAttributedString(string: name, attributes: [
            .font: font, .foregroundColor: ink, .paragraphStyle: style,
            // In the middle of the line, as CSS puts it.
            .baselineOffset: (line - (font.ascender - font.descender)) / 2,
        ])
        let width = min(maxWidth, ceil(text.size().width) + 2 * padding.side)
        let size = CGSize(width: width, height: line + padding.top + padding.bottom)
        self.size = size
        self.scale = scale
        image = Self.draw(size, scale) { context, box in
            func shape(_ grow: Double) -> CGPath {
                Self.rounded(box.insetBy(dx: -grow, dy: -grow), radii + grow, (bottomLeft ?? radii) + grow)
            }
            Self.rings(context, shape, halo, edge, PresenceOverlay.color(color))
            text.draw(with: CGRect(x: box.minX + padding.side, y: box.minY + padding.top, width: width - 2 * padding.side, height: line), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        }
    }

    func put(on layer: CALayer, at origin: CGPoint) {
        layer.contents = image
        layer.contentsScale = scale
        layer.anchorPoint = .zero
        layer.bounds = CGRect(origin: .zero, size: CGSize(width: size.width + 2 * Self.margin, height: size.height + 2 * Self.margin))
        layer.position = CGPoint(x: origin.x - Self.margin, y: origin.y - Self.margin)
    }

    /// The layer's position is the point `offset` away from the tag's top left.
    func put(on layer: CALayer, anchoredAt offset: CGPoint) {
        let position = layer.position
        put(on: layer, at: .zero)
        layer.anchorPoint = CGPoint(x: (Self.margin - offset.x) / layer.bounds.width, y: (Self.margin - offset.y) / layer.bounds.height)
        layer.position = position
    }

    /// Someone whose pointer is beyond the edge of the view.
    static func dot(_ color: String, halo: CGColor, edge: CGColor, scale: Double, on layer: CALayer) {
        let size = CGSize(width: 10, height: 10)
        layer.contents = draw(size, scale) { context, box in
            rings(context, { CGPath(ellipseIn: box.insetBy(dx: -$0, dy: -$0), transform: nil) }, halo, edge, PresenceOverlay.color(color), shadow: false)
        }
        layer.contentsScale = scale
        layer.bounds = CGRect(x: 0, y: 0, width: size.width + 2 * margin, height: size.height + 2 * margin)
    }

    private static func rings(_ context: CGContext, _ shape: (Double) -> CGPath, _ halo: CGColor, _ edge: CGColor, _ fill: CGColor, shadow: Bool = true) {
        // (`edge` lets the board through as well.)
        SeeThrough.begin()
        defer { SeeThrough.end() }
        if shadow {
            context.saveGState()
            // Shadows ignore the flipped coordinates.
            context.setShadow(offset: CGSize(width: 0, height: -2), blur: 6, color: CGColor(gray: 0, alpha: 0.14))
            context.addPath(shape(0))
            context.setFillColor(fill)
            context.fillPath()
            context.restoreGState()
        }
        context.addPath(shape(2.5))
        context.addPath(shape(1.5))
        context.setFillColor(edge)
        context.fillPath(using: .evenOdd)
        context.addPath(shape(1.5))
        context.setFillColor(halo)
        context.fillPath()
        context.addPath(shape(0))
        context.setFillColor(fill)
        context.fillPath()
    }

    private static func rounded(_ r: CGRect, _ radius: Double, _ bottomLeft: Double) -> CGPath {
        let path = CGMutablePath()
        path.move(to: CGPoint(x: r.minX, y: r.midY))
        path.addArc(tangent1End: CGPoint(x: r.minX, y: r.minY), tangent2End: CGPoint(x: r.midX, y: r.minY), radius: radius)
        path.addArc(tangent1End: CGPoint(x: r.maxX, y: r.minY), tangent2End: CGPoint(x: r.maxX, y: r.midY), radius: radius)
        path.addArc(tangent1End: CGPoint(x: r.maxX, y: r.maxY), tangent2End: CGPoint(x: r.midX, y: r.maxY), radius: radius)
        path.addArc(tangent1End: CGPoint(x: r.minX, y: r.maxY), tangent2End: CGPoint(x: r.minX, y: r.midY), radius: bottomLeft)
        path.closeSubpath()
        return path
    }

    /// Draws in points from the top left, with `margin` around `size`.
    private static func draw(_ size: CGSize, _ scale: Double, _ body: (CGContext, CGRect) -> Void) -> CGImage? {
        let w = size.width + 2 * margin, h = size.height + 2 * margin
        guard let context = CGContext(
            data: nil, width: Int(ceil(w * scale)), height: Int(ceil(h * scale)), bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue)
        else { return nil }
        context.scaleBy(x: scale, y: scale)
        context.translateBy(x: 0, y: h)
        context.scaleBy(x: 1, y: -1)
        let before = NSGraphicsContext.current
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        body(context, CGRect(x: margin, y: margin, width: size.width, height: size.height))
        NSGraphicsContext.current = before
        return context.makeImage()
    }
}

/// The other people on the board of `session`, over its canvas: nothing while the board is not live.
struct BoardPresenceView: View {
    let app: BoardApp
    let session: BoardSession
    var body: some View { PresenceOverlayView(store: app.store, room: session.live?.room, frames: app.canvas.map { $0.onFrame }).accessibilityHidden(true) }
}

/// PresenceOverlay over the canvas: `frames` is BoardCanvas.onFrame.
struct PresenceOverlayView: NSViewRepresentable {
    let store: Store
    let room: LiveRoom?
    var frames: ((@escaping (Camera) -> Void) -> () -> Void)?

    func makeNSView(context: Context) -> PresenceOverlay {
        let view = PresenceOverlay(store: store)
        if let frames { view.follow(frames) }
        return view
    }
    func updateNSView(_ view: PresenceOverlay, context: Context) { view.show(room) }
    static func dismantleNSView(_ view: PresenceOverlay, coordinator: ()) { view.dispose() }
}
