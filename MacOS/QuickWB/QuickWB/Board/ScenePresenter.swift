import AppKit
import IOSurface

/// Shows the board's elements: a picture a little larger than the view, painted off the main thread and moved or scaled
/// with the camera until the next one is ready.
@MainActor final class ScenePresenter {
    /// What the board should show now.
    struct Request {
        var elements: ElementList
        var draft: WBElement?
        var camera: Camera
        var viewport: Viewport
        var ratio: Double
        var theme: ThemeName
        var editingId: String?
        var faded: Set<String>
        var outlined: Set<String>
        /// The camera rests.
        var still = true
    }

    /// Room around the view, points: panning shows it before the next picture is there.
    private static let margin = 128.0
    /// Sizes are whole multiples of this, so that resizing the window does not need new memory all the time.
    private static let step = 128

    private final class Job: @unchecked Sendable {
        let picture: ScenePicture
        let done = DispatchSemaphore(value: 0)
        /// Written before `done` is signalled.
        var time = 0.0
        var share = 0.0
        /// Main thread only.
        var installed = false
        init(_ picture: ScenePicture) { self.picture = picture }
    }

    let layer = CALayer()
    /// A picture that was not waited for is ready to be shown.
    var onReady: (() -> Void)?
    /// Of the last pictures, for measuring.
    private(set) var lastTime = 0.0
    private(set) var painted = 0
    /// Share of the last picture that had to be painted.
    private(set) var lastShare = 0.0

    private let images: ImageCache?
    private let queue = DispatchQueue(label: "quickwb.scene", qos: .userInteractive)
    private var pool: [ScenePicture] = []
    private var front: ScenePicture?
    private var previous: ScenePicture?
    private var job: Job?
    private var imagesVersion = 0
    private var lastCamera: Camera?

    init(images: ImageCache?) {
        self.images = images
        layer.anchorPoint = .zero
        layer.contentsGravity = .resize
        layer.isOpaque = true
        layer.magnificationFilter = .linear
        layer.minificationFilter = .linear
    }

    /// Pictures kept (tests).
    var memory: Int { pool.count }
    /// What the picture on screen shows.
    var shown: SceneState? { front?.state }
    var isPainting: Bool { job != nil }

    func imagesChanged() { imagesVersion += 1 }

    /// Bring the picture up to date, waiting up to `wait` seconds for it. False: more is to come (onReady, or call again).
    @discardableResult func update(_ r: Request, wait: Double) -> Bool {
        guard r.viewport.w > 0, r.viewport.h > 0, r.ratio > 0, r.camera.z > 0 else { return true }
        if let job, job.done.wait(timeout: .now()) == .success { install(job) }
        guard let want = wanted(r) else { return true }
        // Something is there to look at: a late picture is better than a late frame.
        let usable = front?.state.map { coverage($0, r) > 0.5 } ?? false
        let patience = usable ? (lastTime < 0.006 || wait >= 1 ? wait : 0) : 1
        if job != nil {
            guard patience > 0, let job, job.done.wait(timeout: .now() + patience) == .success else { return false }
            install(job)
            return update(r, wait: wait)
        }
        guard let picture = free(want) else { return false }
        let job = Job(picture)
        self.job = job
        let base = front
        let images = images
        queue.async { [weak self] in
            let start = DispatchTime.now().uptimeNanoseconds
            job.share = ScenePainter.paint(picture, want, front: base, images: images)
            job.time = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9
            job.done.signal()
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, !job.installed else { return }
                    self.onReady?()
                }
            }
        }
        guard patience > 0, job.done.wait(timeout: .now() + patience) == .success else { return false }
        install(job)
        return true
    }

    private func install(_ job: Job) {
        job.installed = true
        self.job = nil
        lastTime = job.time
        lastShare = job.share
        painted += 1
        previous = front
        front = job.picture
        layer.contents = job.picture.surface
    }

    /// The state a new picture has to have, or nil when the one on screen will do.
    private func wanted(_ r: Request) -> SceneState? {
        let margin = Self.margin * r.ratio
        let vw = (r.viewport.w * r.ratio).rounded()
        let vh = (r.viewport.h * r.ratio).rounded()
        func side(_ v: Double) -> Int { Int(((v + 2 * margin) / Double(Self.step)).rounded(.up)) * Self.step }
        var next = SceneState(
            elements: r.elements, draft: r.draft, camera: r.camera, width: side(vw), height: side(vh), ratio: r.ratio, theme: r.theme,
            editingId: r.editingId, faded: r.faded, outlined: r.outlined, images: imagesVersion, layouts: TextMetrics.layoutGeneration())
        let unit = 1 / (r.camera.z * r.ratio)
        defer { lastCamera = r.camera }

        guard let old = front?.state, old.camera.z == r.camera.z, old.ratio == r.ratio else {
            next.camera.x -= Double((next.width - Int(vw)) / 2) * unit
            next.camera.y -= Double((next.height - Int(vh)) / 2) * unit
            return next
        }
        // Room left on each side of the view.
        let left = (r.camera.x - old.camera.x) / unit
        let top = (r.camera.y - old.camera.y) / unit
        let right = Double(old.width) - left - vw
        let bottom = Double(old.height) - top - vh
        let isOff = abs(left - left.rounded()) > 0.02 || abs(top - top.rounded()) > 0.02
        // Text being edited lies over its element to the pixel.
        let exact = r.editingId != nil && r.still && isOff
        let fits = min(left, top, right, bottom) >= margin * 0.4 && old.width <= next.width + 2 * Self.step && old.height <= next.height + 2 * Self.step
        if fits, !exact {
            next.camera = old.camera
            next.width = old.width
            next.height = old.height
            return next.showsSame(as: old) ? nil : next
        }
        // More room where the camera is going.
        let last = lastCamera ?? r.camera
        func room(_ extra: Int, _ from: Double, _ to: Double) -> Double {
            let speed = min(1, max(-1, (to - from) / unit / (30 * r.ratio)))
            return (Double(extra) / 2 * (1 - 0.6 * speed)).rounded()
        }
        let mx = room(next.width - Int(vw), last.x, r.camera.x)
        let my = room(next.height - Int(vh), last.y, r.camera.y)
        // Whole pixels from the old picture, so that its pixels can stay.
        next.camera.x = exact ? r.camera.x - mx * unit : old.camera.x + (left.rounded() - mx) * unit
        next.camera.y = exact ? r.camera.y - my * unit : old.camera.y + (top.rounded() - my) * unit
        return next
    }

    /// Share of the view that a picture covers, 0 when it is scaled beyond recognition.
    private func coverage(_ s: SceneState, _ r: Request) -> Double {
        let k = r.camera.z / s.camera.z
        guard k > 0.05, k < 20 else { return 0 }
        let x = (s.camera.x - r.camera.x) * r.camera.z
        let y = (s.camera.y - r.camera.y) * r.camera.z
        let w = min(r.viewport.w, x + s.viewport.w * k) - max(0, x)
        let h = min(r.viewport.h, y + s.viewport.h * k) - max(0, y)
        return w > 0 && h > 0 ? w * h / (r.viewport.w * r.viewport.h) : 0
    }

    /// A picture nobody looks at.
    private func free(_ want: SceneState) -> ScenePicture? {
        let ready = pool.filter { $0 !== front && $0 !== previous && !$0.surface.isInUse }
        pool.removeAll { p in ready.contains { $0 === p } && (p.width != want.width || p.height != want.height) }
        let fitting = ready.filter { $0.width == want.width && $0.height == want.height }
        // Best: one that already shows this place.
        if let known = fitting.first(where: { $0.state.flatMap { want.shift(from: $0) }.map { $0.x == 0 && $0.y == 0 } ?? false }) { return known }
        if let any = fitting.first { return any }
        guard pool.count < 5, let made = ScenePicture(want.width, want.height) else { return nil }
        pool.append(made)
        return made
    }

    /// Puts the picture where it belongs for `camera`. Returns the camera it is really shown at: moved pictures lie on
    /// whole pixels, up to half a pixel off.
    func place(_ camera: Camera) -> Camera {
        guard let s = front?.state else {
            layer.isHidden = true
            return camera
        }
        layer.isHidden = false
        layer.contentsScale = s.ratio
        layer.bounds = CGRect(x: 0, y: 0, width: Double(s.width) / s.ratio, height: Double(s.height) / s.ratio)
        let k = camera.z / s.camera.z
        var x = (s.camera.x - camera.x) * camera.z
        var y = (s.camera.y - camera.y) * camera.z
        var shown = camera
        if k == 1 {
            x = (x * s.ratio).rounded() / s.ratio
            y = (y * s.ratio).rounded() / s.ratio
            shown.x = s.camera.x - x / camera.z
            shown.y = s.camera.y - y / camera.z
        }
        layer.position = CGPoint(x: x, y: y)
        layer.transform = k == 1 ? CATransform3DIdentity : CATransform3DMakeScale(k, k, 1)
        return shown
    }

    /// The part of the picture that shows, at the size it is painted (tests).
    func image() -> CGImage? {
        guard let front, let s = front.state else { return nil }
        front.surface.lock(options: .readOnly, seed: nil)
        defer { front.surface.unlock(options: .readOnly, seed: nil) }
        return front.target.context(1)?.makeImage().flatMap { $0.width == s.width ? $0 : nil }
    }

    func dispose() {
        if let job { _ = job.done.wait(timeout: .now() + 2) }
        job = nil
        layer.contents = nil
        front = nil
        previous = nil
        pool = []
        onReady = nil
    }
}
