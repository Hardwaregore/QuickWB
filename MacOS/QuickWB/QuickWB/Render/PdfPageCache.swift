import CoreGraphics
import Foundation

/// An opened document whose pages can be drawn at any scale: a PDF (PdfSource), or an SVG (one page, SvgSource).
protocol PageSource: Sendable {
    var numPages: Int { get }
    /// Size of a page (1-based) in points, as displayed.
    func size(_ page: Int) async throws -> PageSize
    /// A new bitmap showing the pixel rect (x, y, width, height) of the page at `scale` px per point.
    func render(_ page: Int, _ scale: Double, _ x: Double, _ y: Double, _ width: Int, _ height: Int) async throws -> CGImage
}

/// One bitmap and the part of the page it shows.
struct PdfLayer: Sendable {
    let source: CGImage
    let width: Double
    let height: Double
    let part: UnitRect
}

/// What to draw for a page: the whole page, then the sharp region over it.
struct PdfPageDraw: Sendable {
    let base: PdfLayer?
    let detail: PdfLayer?
}

enum ImageStatus: Sendable { case ready, loading, error, missing }

/// src/pdf/pages.ts: bitmaps of PDF pages, rendered on demand at the size they are shown. Used through ImageCache, which
/// draws SVG images the same way.
///
/// `get` never blocks: it hands out what is held (possibly coarser than wanted) and renders something sharper in the
/// background, then calls `onReady`. Each page has a whole-page bitmap, and, once magnified beyond a sensible size for
/// that, a second one of just the visible region at full resolution.
///
/// Only pages asked for in the latest frame are rendered. Once a page has something to show, a new bitmap waits until its
/// size and position have held still for a moment (zooming would otherwise render at every step). Held bitmaps are bounded
/// by a byte budget, least recently shown released first; what the latest frame shows is kept even over budget.
///
/// A frame is what lies between beginFrame and endFrame (they nest: several threads may draw parts of one frame), or,
/// without them, everything asked for in one go. All methods may be called from any thread.
final class PdfPageCache: @unchecked Sendable {
    static let budgetBytes = 256 * 1024 * 1024
    static let settleTime = 0.12
    /// Renders running at once.
    private static let concurrency = 2
    /// Documents kept open while idle.
    private static let openDocs = 3

    typealias Open = @Sendable (Asset) async throws -> PageSource

    private struct Held {
        let layer: PdfLayer
        let scale: Double
        let bytes: Int
        var used: Double
    }

    private enum Kind: CaseIterable { case base, detail }

    private struct Key: Hashable {
        let assetId: String
        let page: Int
    }

    private final class State {
        let key: Key
        let asset: Asset
        var size: PageSize?
        var base: Held?
        var detail: Held?
        /// Latest wanted size (device px of the whole page) and visible part; the union over one frame.
        var wantW = 0.0
        var wantH = 0.0
        var visible = UnitRect.whole
        /// The frame it was last asked for in.
        var asked = 0
        /// What the last frame wanted, to notice changes.
        var seen: (w: Double, h: Double, visible: UnitRect)?
        var changed = 0.0
        var busy = false
        var error = false
        var disposed = false
        init(_ key: Key, _ asset: Asset) { self.key = key; self.asset = asset }

        subscript(kind: Kind) -> Held? {
            get { kind == .base ? base : detail }
            set { if kind == .base { base = newValue } else { detail = newValue } }
        }
    }

    private final class Doc {
        let asset: Asset
        let source: Task<PageSource, Error>
        var users = 0
        var used = 0.0
        init(_ asset: Asset, _ source: Task<PageSource, Error>) { self.asset = asset; self.source = source }
    }

    /// Called on the main thread when a page has something new to show (or failed).
    var onReady: (@MainActor @Sendable () -> Void)? {
        get { lock.withLock { ready } }
        set { lock.withLock { ready = newValue } }
    }

    private let assets: @Sendable (String) -> Asset?
    private let open: Open
    private let budget: Int
    private let settle: Double
    private let queue = DispatchQueue(label: "quickwb.pages", qos: .userInitiated)

    // Guarded by `lock`.
    private let lock = NSRecursiveLock()
    private var ready: (@MainActor @Sendable () -> Void)?
    private var states: [Key: State] = [:]
    private var docs: [String: Doc] = [:]
    private var bytes = 0
    private var frame = 0
    private var depth = 0
    /// A frame nobody announced is open until `queue` gets to end it.
    private var implicit = false
    private var running = 0
    /// Counts the timers set, so that an old one does nothing.
    private var timer = 0

    init(
        _ assets: @escaping @Sendable (String) -> Asset?, open: @escaping Open = { try PdfSource($0.data) }, budget: Int = budgetBytes,
        settle: Double = settleTime
    ) {
        self.assets = assets
        self.open = open
        self.budget = budget
        self.settle = settle
    }

    private static func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

    /// Bytes of bitmaps currently held.
    var heldBytes: Int { lock.withLock { bytes } }

    func beginFrame() {
        lock.withLock {
            if depth == 0 && !implicit { frame += 1 }
            implicit = false
            depth += 1
        }
    }

    func endFrame() {
        lock.withLock {
            depth -= 1
            if depth == 0 { closeFrame() }
        }
    }

    /// The bitmaps held for a page, or nil when there is nothing to show yet. `wantW` x `wantH` is the size of the whole
    /// page on screen in device px and `visible` the part of it in view.
    func get(_ assetId: String, _ page: Int, _ wantW: Double, _ wantH: Double, _ visible: UnitRect) -> PdfPageDraw? {
        lock.withLock {
            guard let s = state(assetId, page) else { return nil }
            if depth == 0 && !implicit {
                implicit = true
                frame += 1
                queue.async { [weak self] in
                    self?.lock.withLock {
                        guard let self, self.implicit else { return }
                        self.implicit = false
                        self.closeFrame()
                    }
                }
            }
            if s.asked == frame {
                // Shown twice in one frame: satisfy both.
                s.wantW = max(s.wantW, wantW)
                s.wantH = max(s.wantH, wantH)
                s.visible = PdfGeometry.unionUnit(s.visible, visible)
            } else {
                s.asked = frame
                s.wantW = wantW
                s.wantH = wantH
                s.visible = visible
            }
            // A region bitmap the whole page now does better is just memory.
            if s.detail != nil, let size = s.size, !PdfGeometry.planPage(size, PdfGeometry.wantedScale(size, s.wantW, s.wantH)).capped {
                drop(s, .detail)
            }
            let t = Self.now()
            s.base?.used = t
            s.detail?.used = t
            return s.base != nil || s.detail != nil ? PdfPageDraw(base: s.base?.layer, detail: s.detail?.layer) : nil
        }
    }

    func status(_ assetId: String, _ page: Int) -> ImageStatus {
        guard assets(assetId) != nil else { return .missing }
        return lock.withLock {
            let s = states[Key(assetId: assetId, page: page)]
            if s?.base != nil || s?.detail != nil { return .ready }
            return s?.error == true ? .error : .loading
        }
    }

    /// Displayed size of a page in points.
    func size(_ asset: Asset, _ page: Int) async throws -> PageSize { try await withDoc(asset) { try await $0.size(page) } }

    /// Render now, past the cache, the visible part of a page at exactly the wanted size (up to `maxPixels`), for an export
    /// or a capture. Throws when the page can not be rendered.
    func renderNow(
        _ assetId: String, _ page: Int, _ wantW: Double, _ wantH: Double, _ visible: UnitRect, _ maxPixels: Double
    ) async throws -> PdfPageDraw {
        guard let asset = assets(assetId) else { throw PageError.missing }
        return try await withDoc(asset) { doc in
            let size = try await doc.size(page)
            let plan = PdfGeometry.planRegion(size, PdfGeometry.wantedScale(size, wantW, wantH), visible, 0, maxPixels)
            let image = try await Self.render(doc, page, plan)
            return PdfPageDraw(base: PdfLayer(source: image, width: plan.width, height: plan.height, part: plan.part), detail: nil)
        }
    }

    /// Forget pages and documents whose asset is gone or was replaced.
    func prune() {
        lock.withLock {
            for s in Array(states.values) where !ImageCache.isCurrent(s.asset, assets(s.key.assetId)) { dispose(s) }
            for (id, doc) in docs where doc.users == 0 && !ImageCache.isCurrent(doc.asset, assets(id)) { docs[id] = nil }
        }
    }

    enum PageError: Error { case missing, unreadable, locked, tooLarge }

    // MARK: - Everything below runs with the lock held, except where a job awaits.

    private func state(_ assetId: String, _ page: Int) -> State? {
        guard let asset = assets(assetId) else { return nil }
        let key = Key(assetId: assetId, page: page)
        if let s = states[key] {
            if ImageCache.isCurrent(s.asset, asset) { return s }
            dispose(s)
        }
        let s = State(key, asset)
        states[key] = s
        return s
    }

    private static func close(_ a: Double, _ b: Double) -> Bool { abs(a - b) <= max(abs(a), abs(b)) * 0.005 }

    private func closeFrame() {
        let t = Self.now()
        for s in states.values where s.asked == frame {
            let v = s.visible
            if let seen = s.seen, Self.close(seen.w, s.wantW), Self.close(seen.h, s.wantH), PdfGeometry.covers(seen.visible, v),
                PdfGeometry.covers(v, seen.visible)
            {
                continue
            }
            s.seen = (s.wantW, s.wantH, v)
            s.changed = t
        }
        pump()
    }

    /// What a page still needs, most urgent first.
    private enum Need: Int { case anything, sharper, region }

    private func need(_ s: State) -> Need? {
        if s.error || s.busy || s.disposed { return nil }
        guard let size = s.size, s.base != nil || s.detail != nil else { return .anything }
        let raw = PdfGeometry.wantedScale(size, s.wantW, s.wantH)
        let plan = PdfGeometry.planPage(size, raw)
        guard let base = s.base, PdfGeometry.scaleIsGood(base.scale, plan.scale) else { return .sharper }
        if !plan.capped { return nil }
        // Compared with what a render would actually produce (the pixel limit may lower the scale), or it would never be met.
        let scale = PdfGeometry.planRegion(size, raw, s.visible).scale
        if scale <= plan.scale * 1.02 { return nil }
        if let d = s.detail, PdfGeometry.scaleIsGood(d.scale, scale), PdfGeometry.covers(d.layer.part, s.visible) { return nil }
        return .region
    }

    private func pump() {
        timer += 1
        let t = Self.now()
        var wait = Double.infinity
        var jobs: [(state: State, need: Need)] = []
        for s in states.values where s.asked == frame {
            guard let need = need(s) else { continue }
            let left = s.base != nil || s.detail != nil ? s.changed + settle - t : 0
            if left > 0 { wait = min(wait, left) } else { jobs.append((s, need)) }
        }
        jobs.sort { ($0.need.rawValue, $0.state.key.page) < ($1.need.rawValue, $1.state.key.page) }
        for job in jobs {
            if running >= Self.concurrency { break }
            start(job.state, job.need)
        }
        if wait < .infinity {
            let mine = timer
            queue.asyncAfter(deadline: .now() + wait) { [weak self] in
                self?.lock.withLock { if self?.timer == mine { self?.pump() } }
            }
        }
    }

    private func start(_ s: State, _ need: Need) {
        s.busy = true
        running += 1
        let asset = s.asset
        let page = s.key.page
        // Only touched with the lock held.
        nonisolated(unsafe) let s = s
        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else { return }
            var failed = false
            do {
                try await self.withDoc(asset) { doc in
                    var known = self.lock.withLock { s.size }
                    if known == nil {
                        let size = try await doc.size(page)
                        self.lock.withLock { s.size = size }
                        known = size
                    }
                    guard let size = known else { return }
                    let plan: PdfGeometry.RegionPlan
                    let kind: Kind
                    (plan, kind) = self.lock.withLock {
                        let raw = PdfGeometry.wantedScale(size, s.wantW, s.wantH)
                        let whole = PdfGeometry.planPage(size, raw)
                        if need == .region && whole.capped { return (PdfGeometry.planRegion(size, raw, s.visible), .detail) }
                        return (PdfGeometry.RegionPlan(scale: whole.scale, x: 0, y: 0, width: whole.width, height: whole.height, part: .whole), .base)
                    }
                    if self.lock.withLock({ s.disposed }) { return }
                    let image = try await Self.render(doc, page, plan)
                    self.lock.withLock {
                        if s.disposed { return }
                        self.drop(s, kind)
                        let layer = PdfLayer(source: image, width: plan.width, height: plan.height, part: plan.part)
                        let held = Held(layer: layer, scale: plan.scale, bytes: Int(plan.width * plan.height) * 4, used: Self.now())
                        s[kind] = held
                        self.bytes += held.bytes
                    }
                }
            } catch {
                failed = true
            }
            self.lock.withLock {
                // Not retried: the same bytes would fail the same way.
                if failed { s.error = true }
                s.busy = false
                self.running -= 1
                self.evict()
                if !s.disposed, let ready = self.ready { Task { @MainActor in ready() } }
                self.pump()
            }
        }
    }

    private static func render(_ doc: PageSource, _ page: Int, _ plan: PdfGeometry.RegionPlan) async throws -> CGImage {
        guard plan.scale > 0, plan.width >= 1, plan.height >= 1, plan.width <= PdfGeometry.maxCanvasSide, plan.height <= PdfGeometry.maxCanvasSide
        else { throw PageError.tooLarge }
        return try await doc.render(page, plan.scale, plan.x, plan.y, Int(plan.width), Int(plan.height))
    }

    private func drop(_ s: State, _ kind: Kind) {
        guard let held = s[kind] else { return }
        bytes -= held.bytes
        s[kind] = nil
    }

    private func evict() {
        if bytes <= budget { return }
        var all: [(state: State, kind: Kind, used: Double)] = []
        for s in states.values where s.asked != frame {
            for kind in Kind.allCases { if let held = s[kind] { all.append((s, kind, held.used)) } }
        }
        all.sort { $0.used < $1.used }
        for item in all {
            if bytes <= budget { break }
            drop(item.state, item.kind)
        }
    }

    private func dispose(_ s: State) {
        s.disposed = true
        drop(s, .base)
        drop(s, .detail)
        states[s.key] = nil
    }

    private func withDoc<T: Sendable>(_ asset: Asset, _ use: (PageSource) async throws -> T) async throws -> T {
        nonisolated(unsafe) let doc = lock.withLock {
            if let doc = docs[asset.id], ImageCache.isCurrent(doc.asset, asset) {
                doc.users += 1
                return doc
            }
            let open = open
            let doc = Doc(asset, Task.detached(priority: .userInitiated) { try await open(asset) })
            docs[asset.id] = doc
            doc.users = 1
            return doc
        }
        defer {
            lock.withLock {
                doc.users -= 1
                doc.used = Self.now()
                closeIdleDocs()
            }
        }
        let source: PageSource
        do {
            source = try await doc.source.value
        } catch {
            // A document that did not open is tried again next time.
            lock.withLock { if docs[asset.id] === doc { docs[asset.id] = nil } }
            throw error
        }
        return try await use(source)
    }

    private func closeIdleDocs() {
        if docs.count <= Self.openDocs { return }
        for (id, _) in docs.filter({ $0.value.users == 0 }).sorted(by: { $0.value.used < $1.value.used }) {
            if docs.count <= Self.openDocs { break }
            docs[id] = nil
        }
    }
}
