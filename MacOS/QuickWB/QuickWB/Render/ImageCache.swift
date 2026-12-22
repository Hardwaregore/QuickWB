import CoreGraphics
import Foundation

/// A decoded raster image at one level of detail.
struct DecodedImage: Sendable {
    let pixels: PixelBuffer
    let source: CGImage
    /// Natural pixel size (source-rect math is done in natural px).
    let width: Double
    let height: Double
    /// Pixel size of `source` (smaller than the natural size for a downscaled level).
    var sourceWidth: Double { Double(pixels.width) }
    var sourceHeight: Double { Double(pixels.height) }
}

/// On-screen size of the whole image in DEVICE px (points * pixelRatio).
struct WantedSize: Equatable, Sendable {
    var width: Double
    var height: Double
}

/// src/render/images.ts: decoded images for the renderer, from the board's assets. Everything may be called from any
/// thread unless it is marked otherwise.
///
/// Decoding is asynchronous: `picture` returns nil until the image is ready and `onReady` is called (on the main thread)
/// when it becomes available.
///
/// Level of detail (rasters): each image keeps power-of-two downscaled bitmaps ("levels", level k = natural size / 2^k)
/// decoded on demand; `picture(id, wanted)` returns the smallest level at least as large as the on-screen size, so
/// zoomed-out boards never sample full-resolution photos. Total decoded bytes are bounded by an LRU budget. Levels drawn in
/// the last couple of seconds are never evicted (the budget may be exceeded rather than re-decoding what is on screen).
///
/// PDF pages (image elements with `page`) and SVGs are not decoded here: they are rendered on demand at the size they are
/// shown (PdfPageCache), behind getPage / getVector. Renders that happen once (export, capture, thumbnails) go through
/// renderWhenReady.
final class ImageCache: @unchecked Sendable {
    /// LRU budget for decoded raster levels, bytes of RGBA.
    static let budgetBytes = 384 * 1024 * 1024
    /// Smallest level side worth making, px.
    private static let minLevelPx = 8.0

    enum Picture: Sendable {
        case raster(DecodedImage)
        /// An SVG of this size: draw what getVector gives.
        case vector(width: Double, height: Double)
    }

    private let shared: Shared
    /// Bitmaps rendered for one offscreen render, by element id.
    private let prepared: [String: PdfPageDraw]

    private init(_ shared: Shared, prepared: [String: PdfPageDraw]) {
        self.shared = shared
        self.prepared = prepared
    }

    /// Images of a board. The asset table is copied so that other threads can read it: call `prune()` when assets changed
    /// (one that was only added is found without it, a moment later).
    @MainActor
    convenience init(_ assets: AssetStore, budget: Int = budgetBytes, pages: Int = PdfPageCache.budgetBytes) {
        self.init(Shared(assets.all(), assets, budget: budget, pages: pages), prepared: [:])
        shared.connect()
    }

    /// Images of a fixed set of assets, for renders away from a board (thumbnails). Any thread.
    convenience init(assets: [Asset], budget: Int = budgetBytes, pages: Int = PdfPageCache.budgetBytes) {
        self.init(Shared(assets, nil, budget: budget, pages: pages), prepared: [:])
        shared.connect()
    }

    /// Called on the main thread whenever an image (or a level of it) finishes decoding (successfully or not).
    var onReady: (@MainActor @Sendable () -> Void)? {
        get { shared.lock.withLock { shared.onReady } }
        set { shared.lock.withLock { shared.onReady = newValue } }
    }

    /// Total bytes of decoded raster levels currently held.
    var decodedBytes: Int { shared.lock.withLock { shared.bytes } }

    // MARK: Levels

    /// Pixel size of level k of an image of natural size (w, h).
    static func levelSize(_ w: Int, _ h: Int, _ k: Int) -> (width: Int, height: Int) {
        let size = levelSize(Double(w), Double(h), k)
        return (Int(size.width), Int(size.height))
    }

    static func levelSize(_ w: Double, _ h: Double, _ k: Int) -> (width: Double, height: Double) {
        let f = pow(2, Double(k))
        return (max(1, (w / f).rounded(.up)), max(1, (h / f).rounded(.up)))
    }

    /// Level for an on-screen size: the largest k whose level is still at least `wanted` in both axes (0 = full
    /// resolution; also when `wanted` is absent).
    static func levelFor(_ w: Double, _ h: Double, _ wanted: WantedSize?) -> Int {
        guard let wanted else { return 0 }
        let a = w / wanted.width
        let b = h / wanted.height
        let ratio = a.isNaN || b.isNaN ? .nan : min(a, b)
        if !(ratio >= 2) { return 0 }
        let most = max(0, log2(min(w, h) / minLevelPx).rounded(.down))
        var k = Int(max(0, min(most, log2(ratio).rounded(.down))))
        // The rounding up in levelSize can only make a level larger, so this is safe; guard float log2 edge cases.
        while k > 0 {
            let l = levelSize(w, h, k)
            if l.width >= wanted.width && l.height >= wanted.height { break }
            k -= 1
        }
        return k
    }

    // MARK: Drawing

    /// Ready image, or nil while loading / when missing / when decoding failed. Starts loading on first call. `wanted` =
    /// the image's on-screen size in device px: the result is then the smallest decoded level at least that large (decoding
    /// it in the background when needed and meanwhile returning the closest level held). Without `wanted`: full resolution.
    func picture(_ assetId: String, _ wanted: WantedSize? = nil) -> Picture? { shared.picture(assetId, wanted) }

    /// 'missing' = no such asset; 'error' = could not decode.
    func status(_ assetId: String) -> ImageStatus { shared.status(assetId) }

    /// The bitmaps of a PDF page element, or nil while there is nothing to show. `wantW` x `wantH` = the whole element in
    /// device px, `visible` = the part of it in view. Starts (or sharpens) the rendering as needed.
    func getPage(_ el: WBElement, _ wantW: Double, _ wantH: Double, _ visible: UnitRect) -> PdfPageDraw? {
        guard case .image(let assetId, let page?) = el.content else { return nil }
        return prepared[el.id] ?? shared.pages.get(assetId, page, wantW, wantH, visible)
    }

    /// The same for an SVG image element.
    func getVector(_ el: WBElement, _ wantW: Double, _ wantH: Double, _ visible: UnitRect) -> PdfPageDraw? {
        guard case .image(let assetId, nil) = el.content else { return nil }
        return prepared[el.id] ?? shared.vectors.get(assetId, 1, wantW, wantH, visible)
    }

    func pageStatus(_ el: WBElement) -> ImageStatus { el.assetId.map { shared.pages.status($0, el.page ?? 1) } ?? .missing }

    /// Everything drawn between the two is one frame: pages and SVGs shown in it are the ones that are kept and sharpened.
    /// They nest; Renderer.renderScene calls them.
    func beginFrame() {
        shared.pages.beginFrame()
        shared.vectors.beginFrame()
    }

    func endFrame() {
        shared.pages.endFrame()
        shared.vectors.endFrame()
    }

    /// Returns when all the given assets have finished decoding (ready or failed) with their FULL resolution held, so that
    /// a following render can draw every image at any scale.
    func ensure(_ assetIds: some Sequence<String>) async {
        for id in Set(assetIds) { await shared.ensure(id) }
    }

    /// Drop what belongs to assets that no longer exist, and take up the new ones.
    @MainActor
    func prune() { shared.prune() }

    /// For a render that happens once (export, capture): decode every image and render every PDF page and SVG `elements`
    /// will show with this camera, at the size they are shown, then call `draw` with the image cache to pass to the
    /// renderer. A page that can not be rendered is left to the placeholder.
    func renderWhenReady<T>(
        _ elements: some Sequence<WBElement>, _ camera: Camera, _ viewport: Viewport, _ pixelRatio: Double,
        _ draw: (ImageCache) throws -> T
    ) async rethrows -> T {
        var ready: [String: PdfPageDraw] = [:]
        for el in elements {
            guard case .image(let assetId, let page) = el.content else { continue }
            let z = camera.z
            let w = el.w * z
            let h = el.h * z
            let visible = PdfGeometry.visibleUnitRect(
                cx: (el.x + el.w / 2 - camera.x) * z, cy: (el.y + el.h / 2 - camera.y) * z, cos: cos(el.rotation), sin: sin(el.rotation), w: w, h: h,
                viewport)
            let source: PdfPageCache
            if page != nil {
                source = shared.pages
            } else {
                await shared.ensure(assetId)
                guard case .vector? = shared.picture(assetId, nil) else { continue }
                source = shared.vectors
            }
            guard let visible else { continue }
            ready[el.id] = try? await source.renderNow(
                assetId, page ?? 1, w * pixelRatio, h * pixelRatio, visible, Double(Constants.maxExportPixels))
        }
        return try draw(ImageCache(shared, prepared: ready))
    }

    /// Natural size of an image (used when importing it). Throws when the data is not a decodable image. SVGs without
    /// intrinsic size fall back to their viewBox or 300 x 150.
    static func measureImage(_ data: Data, _ mime: String) async throws -> (width: Double, height: Double) {
        if SvgDocument.looksLikeSvg(data, mime) {
            let svg = try SvgSource(data)
            // Proves that it can be drawn.
            _ = try await svg.render(1, min(1, 64 / max(svg.document.width, svg.document.height)), 0, 0, 16, 16)
            return (svg.document.width, svg.document.height)
        }
        let decoder = try ImageDecoder(data)
        guard decoder.level(max(decoder.firstLevel, levelFor(Double(decoder.width), Double(decoder.height), WantedSize(width: 64, height: 64)))) != nil
        else { throw ImageDecoder.Failure.notAnImage }
        return (Double(decoder.width), Double(decoder.height))
    }

    /// Whether `asset` still is what the table holds (`now`): bytes replaced under the same id count as another asset.
    static func isCurrent(_ asset: Asset, _ now: Asset?) -> Bool {
        guard let now, now.data.count == asset.data.count else { return false }
        return now.data.withUnsafeBytes { a in
            asset.data.withUnsafeBytes { b in a.baseAddress == b.baseAddress || memcmpEqual(a, b) }
        }
    }

    private static func memcmpEqual(_ a: UnsafeRawBufferPointer, _ b: UnsafeRawBufferPointer) -> Bool {
        guard let p = a.baseAddress, let q = b.baseAddress else { return a.count == b.count }
        return memcmp(p, q, a.count) == 0
    }
}

// MARK: -

/// What all ImageCache values made from one another have in common.
private final class Shared: @unchecked Sendable {
    typealias Picture = ImageCache.Picture

    private struct Level {
        let image: DecodedImage
        /// When it was last drawn / pinned.
        var used: Double
    }

    private final class Entry {
        /// What it was decoded from (an asset replaced under the same id invalidates it).
        let asset: Asset
        var state = ImageStatus.loading
        /// Natural size of an SVG.
        var vector: (width: Double, height: Double)?
        var decoder: ImageDecoder?
        var levels: [Int: Level] = [:]
        var pending: Set<Int> = []
        var failed: Set<Int> = []
        /// Largest on-screen size asked for while the first decode was running.
        var want: WantedSize?
        var wantFull = false
        var disposed = false
        var waiting: [CheckedContinuation<Void, Never>] = []
        init(_ asset: Asset) { self.asset = asset }
        var natural: (width: Double, height: Double)? { decoder.map { (Double($0.width), Double($0.height)) } }
    }

    let lock = NSRecursiveLock()
    // Guarded by `lock`.
    var onReady: (@MainActor @Sendable () -> Void)?
    var bytes = 0
    private var entries: [String: Entry] = [:]
    private var lastEvict = 0.0

    /// Taken last: PdfPageCache asks for assets with its own lock held.
    private let tableLock = NSLock()
    // Guarded by `tableLock`.
    private var table: [String: Asset]
    private var missed: Set<String> = []

    private let store: AssetStore?
    private let budget: Int
    /// Levels drawn this recently are kept even over budget.
    private let recent = 2.0
    private(set) var pages: PdfPageCache!
    private(set) var vectors: PdfPageCache!
    private let decoding: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "quickwb.images"
        queue.qualityOfService = .userInitiated
        queue.maxConcurrentOperationCount = max(2, ProcessInfo.processInfo.activeProcessorCount / 2)
        return queue
    }()

    init(_ assets: [Asset], _ store: AssetStore?, budget: Int, pages: Int) {
        table = Dictionary(assets.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        self.store = store
        self.budget = budget
        let lookup: @Sendable (String) -> Asset? = { [weak self] in self?.asset($0) }
        self.pages = PdfPageCache(lookup, budget: pages)
        vectors = PdfPageCache(lookup, open: { try SvgSource($0.data) }, budget: pages / 2)
    }

    func connect() {
        pages.onReady = { [weak self] in self?.announceNow() }
        vectors.onReady = { [weak self] in self?.announceNow() }
    }

    @MainActor private func announceNow() { lock.withLock { onReady }?() }

    private func announce() { Task { @MainActor [weak self] in self?.announceNow() } }

    private static func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

    // MARK: Assets

    func asset(_ id: String) -> Asset? {
        tableLock.withLock {
            if let known = table[id] { return known }
            guard let store else { return nil }
            // Added since the last look: ask the store, which lives on the main thread.
            if missed.insert(id).inserted, missed.count == 1 {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let found = self.tableLock.withLock { () -> Bool in
                        var found = false
                        for id in self.missed {
                            if let asset = store.get(id) {
                                self.table[id] = asset
                                found = true
                            }
                        }
                        self.missed.removeAll()
                        return found
                    }
                    if found { self.announceNow() }
                }
            }
            return nil
        }
    }

    @MainActor
    func prune() {
        if let store {
            let all = Dictionary(store.all().map { ($0.id, $0) }, uniquingKeysWith: { $1 })
            tableLock.withLock { table = all }
        }
        lock.withLock {
            for (id, entry) in entries where !ImageCache.isCurrent(entry.asset, asset(id)) { dispose(id, entry) }
        }
        pages.prune()
        vectors.prune()
    }

    // MARK: Entries (the lock is held)

    private func entry(_ id: String) -> Entry? {
        guard let asset = asset(id) else { return nil }
        if let known = entries[id] {
            if ImageCache.isCurrent(known.asset, asset) { return known }
            dispose(id, known)
        }
        let entry = Entry(asset)
        entries[id] = entry
        nonisolated(unsafe) let e = entry
        decoding.addOperation { [weak self] in self?.load(e) }
        return entry
    }

    private func dispose(_ id: String, _ entry: Entry) {
        entry.disposed = true
        for level in entry.levels.values { bytes -= level.image.pixels.byteCount }
        entry.levels = [:]
        entries[id] = nil
        for k in entry.waiting { k.resume() }
        entry.waiting = []
    }

    private func add(_ entry: Entry, _ k: Int, _ pixels: PixelBuffer?) {
        guard !entry.disposed else { return }
        guard let pixels, let image = pixels.image, let natural = entry.natural else {
            entry.failed.insert(k)
            return
        }
        if let old = entry.levels[k] { bytes -= old.image.pixels.byteCount }
        entry.levels[k] = Level(image: DecodedImage(pixels: pixels, source: image, width: natural.width, height: natural.height), used: Self.now())
        bytes += pixels.byteCount
    }

    /// First decode, away from the lock.
    private func load(_ entry: Entry) {
        let asset = entry.asset
        var vector: (Double, Double)?
        var decoder: ImageDecoder?
        if SvgDocument.looksLikeSvg(asset.data, asset.mime) {
            vector = SvgDocument(asset.data).map { ($0.width, $0.height) }
        } else {
            decoder = try? ImageDecoder(asset.data)
        }
        lock.withLock {
            entry.vector = vector
            entry.decoder = decoder
        }
        if let decoder {
            let k = lock.withLock {
                max(decoder.firstLevel, entry.wantFull ? 0 : ImageCache.levelFor(Double(decoder.width), Double(decoder.height), entry.want))
            }
            let pixels = decoder.level(k)
            lock.withLock { add(entry, k, pixels) }
        }
        lock.withLock {
            entry.state = entry.vector != nil || !entry.levels.isEmpty ? .ready : .error
            evict()
            for k in entry.waiting { k.resume() }
            entry.waiting = []
            if !entry.disposed { announce() }
        }
    }

    /// Start decoding level k unless it is held or already on its way.
    private func request(_ entry: Entry, _ k: Int) {
        guard let decoder = entry.decoder, !entry.failed.contains(k), entry.pending.insert(k).inserted else { return }
        // From the closest larger level held, else from the file.
        let from = (0..<max(k, 0)).reversed().lazy.compactMap { entry.levels[$0]?.image }.first
        nonisolated(unsafe) let entry = entry
        decoding.addOperation { [weak self] in
            let size = ImageCache.levelSize(decoder.width, decoder.height, k)
            let pixels = from.flatMap { ImageDecoder.draw($0.source, size.width, size.height) } ?? decoder.level(k)
            guard let self else { return }
            self.lock.withLock {
                entry.pending.remove(k)
                if entry.disposed { return }
                self.add(entry, k, pixels)
                self.evict()
                for k in entry.waiting { k.resume() }
                entry.waiting = []
                self.announce()
            }
        }
    }

    /// Drop least recently used levels until under budget (recently drawn ones are kept).
    private func evict() {
        if bytes <= budget { return }
        lastEvict = Self.now()
        var all: [(entry: Entry, k: Int, used: Double)] = []
        for entry in entries.values { for (k, level) in entry.levels { all.append((entry, k, level.used)) } }
        all.sort { $0.used < $1.used }
        let cutoff = Self.now() - recent
        for item in all {
            if bytes <= budget || item.used > cutoff { break }
            if let level = item.entry.levels.removeValue(forKey: item.k) { bytes -= level.image.pixels.byteCount }
        }
    }

    // MARK: Asking

    func picture(_ id: String, _ wanted: WantedSize?) -> Picture? {
        lock.withLock {
            guard let e = entry(id) else { return nil }
            if e.state == .loading {
                if let wanted {
                    e.want = WantedSize(width: max(e.want?.width ?? 0, wanted.width), height: max(e.want?.height ?? 0, wanted.height))
                } else {
                    e.wantFull = true
                }
            }
            if e.state != .ready { return nil }
            if let v = e.vector { return .vector(width: v.width, height: v.height) }
            // Levels that stopped being drawn (e.g. full resolution pinned for an export) are released over time.
            if bytes > budget && Self.now() - lastEvict > recent / 4 { evict() }
            guard let decoder = e.decoder else { return nil }
            let k = max(decoder.firstLevel, ImageCache.levelFor(Double(decoder.width), Double(decoder.height), wanted))
            var found = k
            if e.levels[k] == nil {
                request(e, k)
                guard let near = (0..<k).reversed().first(where: { e.levels[$0] != nil }) ?? e.levels.keys.filter({ $0 > k }).min() else { return nil }
                found = near
            }
            guard let level = e.levels[found] else { return nil }
            e.levels[found]?.used = Self.now()
            return .raster(level.image)
        }
    }

    func status(_ id: String) -> ImageStatus {
        let (state, vector) = lock.withLock { () -> (ImageStatus, Bool) in
            guard let e = entry(id) else { return (.missing, false) }
            return (e.state, e.vector != nil)
        }
        return vector ? vectors.status(id, 1) : state
    }

    func ensure(_ id: String) async {
        while true {
            await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
                lock.withLock {
                    guard let e = entry(id) else { return k.resume() }
                    if e.state == .loading {
                        e.wantFull = true
                        e.waiting.append(k)
                    } else if e.state == .ready, let decoder = e.decoder, e.levels[decoder.firstLevel] == nil, !e.failed.contains(decoder.firstLevel) {
                        e.waiting.append(k)
                        request(e, decoder.firstLevel)
                    } else {
                        k.resume()
                    }
                }
            }
            let settled = lock.withLock { () -> Bool in
                guard let e = entries[id] else { return true }
                if e.state == .loading { return false }
                guard let decoder = e.decoder, e.state == .ready else { return true }
                if e.levels[decoder.firstLevel] != nil {
                    e.levels[decoder.firstLevel]?.used = Self.now()
                    return true
                }
                return e.failed.contains(decoder.firstLevel)
            }
            if settled { return }
        }
    }
}
