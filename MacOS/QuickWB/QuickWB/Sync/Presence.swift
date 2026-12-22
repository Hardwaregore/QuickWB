import Foundation

/// Live presence on a shared board, without the drawing (src/collab/presence.ts): how the other people's pointers move
/// and where they and their selections go on screen, and how often this person's own are reported.
///
/// Positions are kept in world coordinates and turned into screen positions every frame, so a pointer stays on the spot
/// it points at while the local user pans and zooms. Updates arrive at most every Contract.livePresenceMs. A pointer
/// glides from where it is drawn to the newest position over the time the last update took (capped at maxGlideMs), so
/// motion is continuous and never more than one update behind. With reduced motion it jumps.
enum Presence {
    /// The name tag beside a pointer fades after this long without a move.
    static let tagFadeMs = 3000.0
    /// A pointer that has not moved for this long is no longer drawn.
    static let idleMs = 60_000.0
    /// Longest glide between two updates (keeps a pointer at most this far behind).
    static let maxGlideMs = 120.0
    /// Outline distance from an element's box (screen points).
    static let selectionPad = 3.0
    /// Distance of the off-screen marker from the edge of the board (screen points).
    static let edgeInset = 10.0
    /// Room above the outline the name label needs (screen points).
    static let labelRoom = 22.0
    static let fallbackColor = "#5b5bd6"
    /// The classic pointer, tip at (2, 2) of an 18 x 22 box.
    static let arrow = [
        Point(2, 2), Point(2, 17.6), Point(6.3, 13.6), Point(9.2, 20), Point(12.3, 18.6), Point(9.5, 12.4), Point(15.4, 12.4),
    ]

    /// What to call a person: the name the room gives, or "Guest".
    static func peerName(_ info: LivePeer) -> String {
        let name = info.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "Guest" : name
    }

    /// The three channels (0...255) of #rrggbb.
    private static func channels(_ color: String) -> [Double]? {
        let bytes = Array(color.utf8)
        guard bytes.count == 7, bytes[0] == 0x23 else { return nil }
        var out: [Double] = []
        for i in stride(from: 1, to: 7, by: 2) {
            guard let high = hex(bytes[i]), let low = hex(bytes[i + 1]) else { return nil }
            out.append(Double(high * 16 + low))
        }
        return out
    }

    private static func hex(_ b: UInt8) -> Int? {
        switch b {
        case 0x30...0x39: return Int(b) - 0x30
        case 0x41...0x46: return Int(b) - 0x41 + 10
        case 0x61...0x66: return Int(b) - 0x61 + 10
        default: return nil
        }
    }

    /// The person's colour when it is a valid #rrggbb, else a neutral one.
    static func peerColor(_ info: LivePeer) -> String { channels(info.color) == nil ? fallbackColor : info.color }

    /// WCAG relative luminance of #rrggbb (0 = black, 1 = white).
    static func luminance(_ color: String) -> Double {
        guard let rgb = channels(color) else { return 0 }
        let linear = rgb.map { v -> Double in
            let c = v / 255
            return c <= 0.03928 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }

    static let darkInk = "#111114"
    private static let darkInkLuminance = luminance(darkInk)

    /// Text colour for a label filled with `color`: white or near-black, whichever reads better.
    static func inkOn(_ color: String) -> String {
        let l = luminance(color)
        let white = 1.05 / (l + 0.05)
        let dark = (l + 0.05) / (darkInkLuminance + 0.05)
        // A small bias towards white: on saturated mid tones it reads as well and looks calmer.
        return white * 1.15 >= dark ? "#ffffff" : darkInk
    }

    /// A world position rounded to half a screen point at zoom `z`, so equal positions compare equal and the messages
    /// stay short at any zoom.
    static func roundWorld(_ p: Point, _ z: Double) -> Point {
        let q = z.isFinite && z > 0 ? 2 * z : 2
        func r(_ v: Double) -> Double {
            let out = Geometry.jsRound(v * q) / q
            return out.isFinite ? out : v
        }
        return Point(r(p.x), r(p.y))
    }

    /// The point on the board's edge (inset by `inset`) in the direction of screen point `p`.
    static func edgePoint(_ p: Point, _ vp: Viewport, _ inset: Double = edgeInset) -> Point {
        let cx = vp.w / 2
        let cy = vp.h / 2
        let dx = p.x - cx
        let dy = p.y - cy
        if dx == 0, dy == 0 { return Point(cx, cy) }
        let tx = dx == 0 ? .infinity : max(0, cx - inset) / abs(dx)
        let ty = dy == 0 ? .infinity : max(0, cy - inset) / abs(dy)
        let t = min(1, tx, ty)
        return Point(cx + dx * t, cy + dy * t)
    }

    /// Where a pointer at a world point goes on screen.
    enum Placement: Equatable, Sendable {
        /// Inside the board.
        case inside(Point)
        /// As a marker on its edge.
        case edge(Point)
    }

    /// Screen placement of a world point; nil when the board has no size or the point is not finite.
    static func placeCursor(_ world: Point, _ camera: Camera, _ vp: Viewport, _ inset: Double = edgeInset) -> Placement? {
        guard vp.w > 0, vp.h > 0 else { return nil }
        let x = (world.x - camera.x) * camera.z
        let y = (world.y - camera.y) * camera.z
        guard x.isFinite, y.isFinite else { return nil }
        if x >= 0, y >= 0, x <= vp.w, y <= vp.h { return .inside(Point(x, y)) }
        return .edge(edgePoint(Point(x, y), vp, inset))
    }

    /// Screen corners (nw, ne, se, sw) of an element's rotated box grown by `pad` screen points.
    static func outlineCorners(_ el: WBElement, _ camera: Camera, _ pad: Double) -> [Point] {
        let z = camera.z
        let cx = (el.x + el.w / 2 - camera.x) * z
        let cy = (el.y + el.h / 2 - camera.y) * z
        let hw = max(0, el.w) * z / 2 + pad
        let hh = max(0, el.h) * z / 2 + pad
        let a = el.rotation.isNaN ? 0 : el.rotation
        let c = cos(a)
        let s = sin(a)
        return [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)].map { dx, dy in Point(cx + dx * c - dy * s, cy + dx * s + dy * c) }
    }

    struct SelectionShape: Equatable, Sendable {
        /// The corners of every drawn outline, rounded to a tenth of a point.
        var outlines: [[Point]] = []
        /// Where a name label goes (the top-left corner of the topmost outline, kept on the board), or nil.
        var anchor: Point?
        var count: Int { outlines.count }
    }

    /// Outlines of the elements with these ids that exist and are on screen. Elements that no longer exist are skipped.
    static func selectionShape(
        _ ids: [String], _ getElement: (String) -> WBElement?, _ camera: Camera, _ vp: Viewport, _ pad: Double = selectionPad
    ) -> SelectionShape {
        var shape = SelectionShape()
        var top = Point(.infinity, .infinity)
        let margin = 4.0
        func rounded(_ v: Double) -> Double { Geometry.jsRound(v * 10) / 10 }
        // Absurd zooms make huge numbers: an outline far bigger than the board is clipped to a frame around it.
        let big = max(vp.w, vp.h) * 4 + 1000
        for id in ids {
            guard let el = getElement(id) else { continue }
            var corners = outlineCorners(el, camera, pad)
            guard corners.allSatisfy({ $0.x.isFinite && $0.y.isFinite }) else { continue }
            let xs = corners.map(\.x)
            let ys = corners.map(\.y)
            let (x0, x1, y0, y1) = (xs.min() ?? 0, xs.max() ?? 0, ys.min() ?? 0, ys.max() ?? 0)
            if x1 < -margin || y1 < -margin || x0 > vp.w + margin || y0 > vp.h + margin { continue }
            if x0 < -big || y0 < -big || x1 > big || y1 > big {
                // A huge rotated box seen from inside: nothing sensible to outline.
                if el.rotation != 0 { continue }
                let (l, t, r, b) = (max(x0, -margin), max(y0, -margin), min(x1, vp.w + margin), min(y1, vp.h + margin))
                corners = [Point(l, t), Point(r, t), Point(r, b), Point(l, b)]
            }
            shape.outlines.append(corners.map { Point(rounded($0.x), rounded($0.y)) })
            // The label goes on the topmost outline (the leftmost of equals), not in the air between several.
            if y0 < top.y || (y0 == top.y && x0 < top.x) { top = Point(x0, y0) }
        }
        if shape.outlines.isEmpty { return shape }
        shape.anchor = Point(max(4, min(top.x, vp.w - 60)), max(labelRoom, min(top.y, vp.h - 4)))
        return shape
    }

    static func sameIds(_ a: [String], _ b: [String]) -> Bool { a == b }

    /// What to draw for one person in a frame (frame() of presence.ts).
    struct Drawing: Equatable, Sendable {
        /// The pointer's tip.
        var cursor: Point?
        /// The pointer has rested for a while: its name tag is faded.
        var still = false
        /// The marker on the board's edge, for a pointer outside it.
        var edge: Point?
        /// The name on the selection's outline, while the pointer is not there to say whose it is.
        var label: Point?
        /// The pointer still glides: draw again next frame.
        var moving = false
        /// When to draw again if nothing else happens (the next fade), or nil.
        var next: Double?
    }

    static func drawing(_ motion: CursorMotion, _ anchor: Point?, _ camera: Camera, _ vp: Viewport, _ now: Double) -> Drawing {
        var d = Drawing()
        let position = motion.position(now)
        let quiet = now - motion.lastMoved
        d.still = quiet >= tagFadeMs
        d.moving = motion.moving(now)
        if let position, quiet < idleMs {
            d.next = motion.lastMoved + (quiet < tagFadeMs ? tagFadeMs : idleMs)
            switch placeCursor(position, camera, vp) {
            case .inside(let p): d.cursor = p
            case .edge(let p): d.edge = p
            case nil: break
            }
        }
        if d.cursor == nil { d.label = anchor }
        return d
    }
}

/// Where a remote pointer is drawn: from its last drawn spot towards the newest position the room reported, gliding
/// over the time the last update took.
struct CursorMotion: Equatable, Sendable {
    private var from: Point?
    /// The newest reported position.
    private(set) var target: Point?
    private var start = 0.0
    private var duration = 0.0
    private var changedAt = -Double.infinity
    /// When the pointer last moved (or appeared).
    private(set) var lastMoved = -Double.infinity

    init() {}

    /// `smooth` false (reduced motion): jump.
    mutating func update(_ next: Point?, _ now: Double, _ smooth: Bool = true) {
        guard let next else {
            from = nil
            target = nil
            return
        }
        guard let was = target else {
            // Appearing (first time, or back on the board): no glide from a stale spot.
            from = next
            target = next
            duration = 0
            start = now
            changedAt = now
            lastMoved = now
            return
        }
        if was == next { return }
        let gap = now - changedAt
        from = position(now) ?? next
        target = next
        start = now
        // After a pause the gap says nothing about the pace: assume the room's.
        duration = smooth ? max(0, min(Presence.maxGlideMs, gap > Presence.maxGlideMs ? Contract.livePresenceMs : gap)) : 0
        changedAt = now
        lastMoved = now
    }

    /// The drawn position, or nil when the pointer is off the board.
    func position(_ now: Double) -> Point? {
        guard let to = target, let from else { return nil }
        if duration <= 0 || now >= start + duration { return to }
        let k = max(0, (now - start) / duration)
        return Point(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k)
    }

    /// True while the pointer is still gliding towards its target.
    func moving(_ now: Double) -> Bool { target != nil && duration > 0 && now < start + duration }
}

/// Passes this person's pointer and selection on, at most once every `interval` ms (the engine's pace; the last change
/// always goes out) and only when something changed. Selections are capped at Contract.liveMaxSelection.
@MainActor
final class PresenceReporter {
    private struct Report: Equatable {
        var cursor: Point?
        var selection: [String]
    }

    private let send: @MainActor (Point?, [String]) -> Void
    private let interval: Double
    private let timers: any LiveTimers
    private let now: () -> Double
    private var wanted: Report?
    private var sent: Report?
    private var sentAt = -Double.infinity
    private var timer: Int?
    private var disposed = false

    init(
        _ send: @escaping @MainActor (Point?, [String]) -> Void, _ interval: Double = LiveSync.presenceSendMs,
        timers: any LiveTimers = SystemTimers.shared, now: @escaping () -> Double = SystemTimers.now
    ) {
        self.send = send
        self.interval = interval
        self.timers = timers
        self.now = now
    }

    func update(_ cursor: Point?, _ selection: some Collection<String>) {
        if disposed { return }
        wanted = Report(cursor: cursor, selection: Array(selection.prefix(Contract.liveMaxSelection)))
        if timer != nil { return }
        let wait = sentAt + interval - now()
        if wait <= 0 { return flush() }
        timer = timers.setTimeout({ [weak self] in
            self?.timer = nil
            self?.flush()
        }, wait)
    }

    /// Stops the timer; nothing is sent afterwards.
    func dispose() {
        disposed = true
        if let timer { timers.clearTimeout(timer) }
        timer = nil
    }

    private func flush() {
        guard let wanted, !disposed, wanted != sent else { return }
        sent = wanted
        sentAt = now()
        send(wanted.cursor, wanted.selection)
    }
}
