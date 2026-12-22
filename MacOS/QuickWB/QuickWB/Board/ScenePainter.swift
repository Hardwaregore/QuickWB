import CoreGraphics
import Foundation
import IOSurface

/// Everything a picture of the board depends on: two pictures of equal states are the same picture.
struct SceneState: Sendable {
    var elements: ElementList
    /// The element being created: drawn above all others.
    var draft: WBElement?
    /// Its `x`, `y` is the top left corner of the picture.
    var camera: Camera
    /// Pixels.
    var width: Int
    var height: Int
    /// Pixels per point.
    var ratio: Double
    var theme: ThemeName
    var editingId: String?
    var faded: Set<String> = []
    /// Members of a multi-selection: each has a thin outline.
    var outlined: Set<String> = []
    /// Counts up when an image or page has more to show.
    var images = 0
    /// TextMetrics.layoutGeneration().
    var layouts = 0

    var viewport: Viewport { Viewport(w: Double(width) / ratio, h: Double(height) / ratio) }

    /// The same apart from where the camera is.
    func showsSame(as o: SceneState) -> Bool {
        elements === o.elements && draft === o.draft && ratio == o.ratio && theme == o.theme && editingId == o.editingId && images == o.images
            && layouts == o.layouts && faded == o.faded && outlined == o.outlined
    }

    /// How many pixels further right / down the corner of this picture is than that of `o`, when that is a whole number
    /// and pixels can be taken over from it.
    func shift(from o: SceneState) -> (x: Int, y: Int)? {
        guard camera.z == o.camera.z, ratio == o.ratio, theme == o.theme, layouts == o.layouts else { return nil }
        let x = (camera.x - o.camera.x) * camera.z * ratio
        let y = (camera.y - o.camera.y) * camera.z * ratio
        guard abs(x) < Double(o.width), abs(y) < Double(o.height), abs(x - x.rounded()) < 0.02, abs(y - y.rounded()) < 0.02 else { return nil }
        return (Int(x.rounded()), Int(y.rounded()))
    }
}

/// The memory of a picture, which the window server shows as it is.
final class ScenePicture: @unchecked Sendable {
    let surface: IOSurface
    let width: Int
    let height: Int
    /// What the pixels show; nil: nothing yet. Belongs to the painter while it paints.
    var state: SceneState?

    init?(_ width: Int, _ height: Int) {
        let row = IOSurfaceAlignProperty(kIOSurfaceBytesPerRow, width * 4)
        guard width > 0, height > 0,
            let surface = IOSurface(properties: [
                .width: width, .height: height, .bytesPerElement: 4, .bytesPerRow: row, .allocSize: row * height,
                .pixelFormat: 0x4247_5241 as UInt32,  // BGRA
            ])
        else { return nil }
        // The same colours as the web page's canvas, on any display.
        if let profile = PixelBuffer.sRGB.copyPropertyList() { IOSurfaceSetValue(surface, kIOSurfaceColorSpace, profile) }
        self.surface = surface
        self.width = width
        self.height = height
    }

    var target: PixelTarget { PixelTarget(base: surface.baseAddress, width: width, height: height, bytesPerRow: surface.bytesPerRow) }
}

/// Paints pictures of the board: the parts that differ from what the memory (or the picture before) already shows, on
/// all cores.
enum ScenePainter {
    private static let tile = 128

    /// Which parts of a picture have to be painted.
    struct Damage {
        let cols: Int
        let rows: Int
        let width: Int
        let height: Int
        private(set) var tiles: [Bool]
        private(set) var count = 0

        init(_ width: Int, _ height: Int) {
            self.width = width
            self.height = height
            cols = (width + tile - 1) / tile
            rows = (height + tile - 1) / tile
            tiles = Array(repeating: false, count: cols * rows)
        }

        var isAll: Bool { count == tiles.count }

        mutating func add(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double) {
            guard x1 > 0, y1 > 0, x0 < Double(width), y0 < Double(height) else {
                if x0.isNaN || y0.isNaN || x1.isNaN || y1.isNaN { addAll() }
                return
            }
            let c0 = Int(max(0, x0)) / tile
            let c1 = Int(min(Double(width - 1), x1)) / tile
            let r0 = Int(max(0, y0)) / tile
            let r1 = Int(min(Double(height - 1), y1)) / tile
            for r in r0...max(r0, r1) {
                for c in c0...max(c0, c1) where !tiles[r * cols + c] {
                    tiles[r * cols + c] = true
                    count += 1
                }
            }
        }

        mutating func addAll() {
            tiles = Array(repeating: true, count: tiles.count)
            count = tiles.count
        }

        /// Pixel rects that cover the damage once, small enough to share out.
        var rects: [PixelRect] {
            // Mostly everything: whole-width bands cost least.
            if count * 2 > tiles.count {
                let cores = ProcessInfo.processInfo.activeProcessorCount
                let band = max(32, (height + cores * 3 - 1) / (cores * 3))
                return stride(from: 0, to: height, by: band).map { PixelRect(x: 0, y: $0, w: width, h: min(band, height - $0)) }
            }
            var out: [PixelRect] = []
            var above: [Int: Int] = [:]
            for r in 0..<rows {
                var here: [Int: Int] = [:]
                var c = 0
                while c < cols {
                    guard tiles[r * cols + c] else {
                        c += 1
                        continue
                    }
                    var end = c
                    while end < cols, tiles[r * cols + end], end - c < 12 { end += 1 }
                    let rect = PixelRect(
                        x: c * tile, y: r * tile, w: min(width, end * tile) - c * tile, h: min(height, (r + 1) * tile) - r * tile)
                    // Joins the one above when both are equally wide.
                    if let i = above[c], out[i].w == rect.w, out[i].h < 2 * tile {
                        out[i].h += rect.h
                        here[c] = i
                    } else {
                        here[c] = out.count
                        out.append(rect)
                    }
                    c = end
                }
                above = here
            }
            return out
        }
    }

    struct PixelRect: Sendable {
        var x: Int
        var y: Int
        var w: Int
        var h: Int
    }

    /// An element's box in the picture, pixels, with room for antialiasing, rounding to whole pixels, and glyphs that
    /// overhang their box. Nil: anywhere.
    private static func box(_ el: WBElement, _ bounds: Rect?, _ s: SceneState) -> (x0: Double, y0: Double, x1: Double, y1: Double)? {
        guard let b = bounds else { return nil }
        let z = s.camera.z
        let room = 3 + (el.type == .text ? min(1e6, abs(el.style.fontSize * z) * 0.3) : 0)
        let box = (
            ((b.x - s.camera.x) * z - room) * s.ratio, ((b.y - s.camera.y) * z - room) * s.ratio,
            ((b.x + b.w - s.camera.x) * z + room) * s.ratio, ((b.y + b.h - s.camera.y) * z + room) * s.ratio
        )
        return box.0.isFinite && box.1.isFinite && box.2.isFinite && box.3.isFinite ? box : nil
    }

    private static func add(_ el: WBElement, _ s: SceneState, _ d: inout Damage) {
        if let b = box(el, ElementFacts(el).bounds, s) { d.add(b.x0, b.y0, b.x1, b.y1) } else { d.addAll() }
    }

    // MARK: What changed

    /// Parts of `new` that do not look like `old`, which shows the same place at the same zoom, `shift` pixels further on.
    static func damage(_ old: SceneState, _ new: SceneState, shift: (x: Int, y: Int)) -> Damage {
        var d = Damage(new.width, new.height)
        // Not covered by the old picture.
        let x0 = -shift.x
        let y0 = -shift.y
        let w = Double(new.width)
        let h = Double(new.height)
        if x0 > 0 { d.add(0, 0, Double(x0), h) }
        if y0 > 0 { d.add(0, 0, w, Double(y0)) }
        if x0 + old.width < new.width { d.add(Double(x0 + old.width), 0, w, h) }
        if y0 + old.height < new.height { d.add(0, Double(y0 + old.height), w, h) }

        diff(old.elements, new.elements, new, &d)
        if d.isAll { return d }
        var ids = old.faded.symmetricDifference(new.faded)
        ids.formUnion(old.outlined.symmetricDifference(new.outlined))
        if old.editingId != new.editingId {
            if let id = old.editingId { ids.insert(id) }
            if let id = new.editingId { ids.insert(id) }
        }
        if ids.count > 64 {
            for el in new.elements where ids.contains(el.id) { add(el, new, &d) }
        } else {
            for id in ids { if let el = new.elements.element(id) { add(el, new, &d) } }
        }
        if old.images != new.images { for el in new.elements where el.type == .image { add(el, new, &d) } }
        if old.draft !== new.draft { draftDamage(old.draft, new.draft, new, &d) }
        return d
    }

    private static func diff(_ old: ElementList, _ new: ElementList, _ s: SceneState, _ d: inout Damage) {
        if old === new { return }
        let a = old.items
        let b = new.items
        var start = 0
        let least = min(a.count, b.count)
        while start < least, a[start] === b[start] { start += 1 }
        var endA = a.count
        var endB = b.count
        while endA > start, endB > start, a[endA - 1] === b[endB - 1] {
            endA -= 1
            endB -= 1
        }
        if endA == endB {
            // Usually the same elements at the same places, some of them changed.
            var i = start
            while i < endA, a[i] === b[i] || a[i].id == b[i].id { i += 1 }
            if i == endA {
                for i in start..<endA where a[i] !== b[i] {
                    add(a[i], s, &d)
                    add(b[i], s, &d)
                    if d.isAll { return }
                }
                return
            }
        }
        let left = Set(a[start..<endA].map(ObjectIdentifier.init))
        let right = Set(b[start..<endB].map(ObjectIdentifier.init))
        for el in a[start..<endA] where !right.contains(ObjectIdentifier(el)) { add(el, s, &d) }
        for el in b[start..<endB] where !left.contains(ObjectIdentifier(el)) { add(el, s, &d) }
        // What stayed, but not in this order.
        let keptA = a[start..<endA].filter { right.contains(ObjectIdentifier($0)) }
        let keptB = b[start..<endB].filter { left.contains(ObjectIdentifier($0)) }
        if keptA.count != keptB.count { return d.addAll() }
        for (x, y) in zip(keptA, keptB) where x !== y {
            add(x, s, &d)
            add(y, s, &d)
        }
    }

    /// A stroke that got longer differs only near its tip.
    private static func draftDamage(_ old: WBElement?, _ new: WBElement?, _ s: SceneState, _ d: inout Damage) {
        guard let old, let new, case .path(let p, let hp, let pw) = old.content, case .path(let q, let hq, let qw) = new.content, hp == hq,
            old.style == new.style, (pw == nil) == (qw == nil)
        else {
            if let old { add(old, s, &d) }
            if let new { add(new, s, &d) }
            return
        }
        let close = 0.01 / (s.camera.z * s.ratio)
        let count = min(p.count, q.count) / 2
        var same = 0
        while same < count, abs(old.x + p[2 * same] - new.x - q[2 * same]) < close, abs(old.y + p[2 * same + 1] - new.y - q[2 * same + 1]) < close,
            pw?[same] == qw?[same]
        { same += 1 }
        for (el, flat, widths) in [(old, p, pw), (new, q, qw)] {
            let first = max(0, same - 3)
            guard first < flat.count / 2 else { continue }
            var b = Geometry.BoundsBuilder()
            for i in first..<(flat.count / 2) { b.add(el.x + flat[2 * i], el.y + flat[2 * i + 1]) }
            let reach = el.style.strokeWidth / 2 * StrokeWidths.maxFactor(widths)
            if let r = box(el, Geometry.expandRect(b.rect, reach), s) { d.add(r.x0, r.y0, r.x1, r.y1) } else { d.addAll() }
        }
    }

    // MARK: Painting

    /// Makes `picture` show `want`, reusing what it shows already or what `front` shows. Returns the share painted.
    @discardableResult static func paint(_ picture: ScenePicture, _ want: SceneState, front: ScenePicture?, images: ImageCache?) -> Double {
        var damage: Damage
        let surface = picture.surface
        surface.lock(options: [], seed: nil)
        defer { surface.unlock(options: [], seed: nil) }
        let own = picture.state
        picture.state = nil
        if let own, let s = want.shift(from: own), s.x == 0, s.y == 0 {
            damage = Self.damage(own, want, shift: s)
        } else if let front, front !== picture, let old = front.state, let s = want.shift(from: old) {
            damage = Self.damage(old, want, shift: s)
            if damage.count * 5 < damage.tiles.count * 4 { copy(front, to: picture, shift: s) } else { damage.addAll() }
        } else {
            damage = Damage(want.width, want.height)
            damage.addAll()
        }
        draw(picture.target, want, damage, images)
        picture.state = want
        return Double(damage.count) / Double(max(1, damage.tiles.count))
    }

    private static func copy(_ from: ScenePicture, to: ScenePicture, shift: (x: Int, y: Int)) {
        from.surface.lock(options: .readOnly, seed: nil)
        defer { from.surface.unlock(options: .readOnly, seed: nil) }
        let src = from.target
        let dst = to.target
        let x0 = max(0, -shift.x)
        let x1 = min(dst.width, src.width - shift.x)
        let y0 = max(0, -shift.y)
        let y1 = min(dst.height, src.height - shift.y)
        guard x1 > x0, y1 > y0 else { return }
        let chunk = 128
        nonisolated(unsafe) let a = src.base
        nonisolated(unsafe) let b = dst.base
        DispatchQueue.concurrentPerform(iterations: (y1 - y0 + chunk - 1) / chunk) { k in
            for y in (y0 + k * chunk)..<min(y1, y0 + (k + 1) * chunk) {
                memcpy(b + y * dst.bytesPerRow + x0 * 4, a + (y + shift.y) * src.bytesPerRow + (x0 + shift.x) * 4, (x1 - x0) * 4)
            }
        }
    }

    private static func draw(_ target: PixelTarget, _ s: SceneState, _ damage: Damage, _ images: ImageCache?) {
        images?.beginFrame()
        defer { images?.endFrame() }
        let rects = damage.rects
        let viewport = s.viewport
        let index = SceneIndex.of(s.elements)
        let scene = VisibleScene(index, s.camera, viewport, s.theme)
        let options = RenderOptions(theme: s.theme, pixelRatio: s.ratio, images: images, editingId: s.editingId, faded: s.faded)
        let items = scene.items
        let boxes = items.map { box($0.el, $0.facts.bounds, s) }
        let outlined = s.outlined.isEmpty ? [] : items.indices.filter { s.outlined.contains(items[$0].el.id) }
        let pages = s.draft != nil && s.theme == .dark && index.hasPages ? items.map(\.el).filter(Paper.isPaper) : []
        let paper = MathDraw.cssColor(ThemeColors.of(s.theme).background)
        let accent = MathDraw.cssColor(ThemeColors.of(s.theme).accent)
        // Images that show but are not painted now still have to be asked for, or they would count as gone.
        if images != nil, !damage.isAll {
            let missed = items.indices.filter { i in
                guard items[i].el.type == .image, let b = boxes[i] else { return false }
                return !rects.contains { Double($0.x) < b.x1 && Double($0.x + $0.w) > b.x0 && Double($0.y) < b.y1 && Double($0.y + $0.h) > b.y0 }
            }
            if !missed.isEmpty, let speck = PixelBuffer(1, 1), let cg = PixelTarget(speck).context(s.ratio) {
                cg.clip(to: .zero)
                let painter = ElementPainter(cg, s.camera, viewport, options)
                for i in missed { painter.draw(items[i]) }
            }
        }

        let paint = { (k: Int) in
            let r = rects[k]
            guard let cg = target.context(s.ratio) else { return }
            let band = Rect(x: Double(r.x) / s.ratio, y: Double(r.y) / s.ratio, w: Double(r.w) / s.ratio, h: Double(r.h) / s.ratio)
            cg.clip(to: band.cg)
            if let paper {
                cg.setFillColor(paper)
                cg.fill(band.cg)
            }
            Renderer.drawGrid(cg, s.camera, viewport, s.theme)
            let painter = ElementPainter(cg, s.camera, viewport, options, band: band)
            let x0 = Double(r.x)
            let x1 = Double(r.x + r.w)
            let y0 = Double(r.y)
            let y1 = Double(r.y + r.h)
            for i in items.indices {
                if let b = boxes[i], b.x1 < x0 || b.x0 > x1 || b.y1 < y0 || b.y0 > y1 { continue }
                painter.draw(items[i])
            }
            if let draft = s.draft { Renderer.drawOverPaper(cg, draft, pages, s.camera, viewport, options) }
            if !outlined.isEmpty, let accent {
                cg.setLineJoin(.round)
                cg.setLineCap(.round)
                cg.setLineWidth(1)
                cg.setAlpha(0.5)
                for i in outlined {
                    var box: CGRect?
                    if let b = boxes[i] {
                        if b.x1 < x0 || b.x0 > x1 || b.y1 < y0 || b.y0 > y1 { continue }
                        box = CGRect(x: b.x0 / s.ratio - 2, y: b.y0 / s.ratio - 2, width: (b.x1 - b.x0) / s.ratio + 4, height: (b.y1 - b.y0) / s.ratio + 4)
                            .intersection(band.cg)
                    }
                    let line = Renderer.elementScreenOutline(items[i].el, s.camera, viewport)
                    // Even where it crosses itself.
                    SeeThrough.line(cg, accent, 0.5, points: line.pts.count / 2, box: box) {
                        cg.setStrokeColor($0)
                        PathBuilder.strokePath(cg, line)
                    }
                }
            }
        }
        withoutActuallyEscaping(paint) { paint in
            nonisolated(unsafe) let paint = paint
            DispatchQueue.concurrentPerform(iterations: rects.count) { paint($0) }
        }
    }
}
