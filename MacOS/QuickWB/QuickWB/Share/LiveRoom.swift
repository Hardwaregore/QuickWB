import Foundation
import Observation

/// What presence needs of the live engine (PresenceSource of src/collab/presence.ts; LiveSync fits).
@MainActor protocol PresenceSource: AnyObject {
    /// Everyone else in the room, in the order they came.
    var peers: [LivePeerState] { get }
    func peerState(_ peer: String) -> LivePeerState?
    /// This window as the room sees it (nil before the first hello).
    var you: LivePeer? { get }
    @discardableResult func subscribe(_ listener: @escaping @MainActor (LiveSyncEvent) -> Void) -> @MainActor () -> Void
    func setPresence(_ cursor: Point?, _ selection: [String])
}

extension LiveSync: PresenceSource {}

/// The people on a live board: who is there, for the row of pictures (src/collab/peersbar.ts), and this person's own
/// pointer and selection reported to the room (the second half of mountPresence in src/collab/presence.ts). The others'
/// pointers are drawn by PresenceOverlay. One per engine.
@MainActor @Observable final class LiveRoom {
    /// Everyone else in the room, one entry per person.
    private(set) var people: [Person] = []
    private(set) var you: LivePeer?

    @ObservationIgnored let source: any PresenceSource
    @ObservationIgnored let store: Store
    @ObservationIgnored private let reporter: PresenceReporter
    @ObservationIgnored private let announcer: PeopleAnnouncer
    @ObservationIgnored private var stops: [@MainActor () -> Void] = []
    @ObservationIgnored private var disposed = false
    /// Where the pointer is, in screen points of the board; nil when it is not over it.
    @ObservationIgnored private var pointer: Point?
    @ObservationIgnored private var selection: [String] = []
    @ObservationIgnored private let timers: any LiveTimers
    @ObservationIgnored private let now: () -> Double
    /// The camera on its way to somebody.
    @ObservationIgnored private var glide: Int?

    /// `say`: what VoiceOver is told of comings and goings.
    init(
        _ source: any PresenceSource, _ store: Store, timers: any LiveTimers = SystemTimers.shared, now: @escaping () -> Double = SystemTimers.now,
        say: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        self.source = source
        self.store = store
        self.timers = timers
        self.now = now
        reporter = PresenceReporter({ [weak source] in source?.setPresence($0, $1) }, timers: timers, now: now)
        announcer = PeopleAnnouncer(timers: timers, say)
        stops.append(source.subscribe { [weak self] event in if event == .peers { self?.peersChanged() } })
        stops.append(store.subscribe { [weak self] kinds in self?.storeChanged(kinds) })
        selection = selectedIds()
        peersChanged()
        report()
    }

    private func peersChanged() {
        if disposed { return }
        you = source.you
        people = People.peopleOf(source.peers, source.you)
        announcer.update(people)
    }

    // MARK: this person's own

    /// The mouse or the pen (also while it only hovers) is at this place of the board; nil: it left.
    func pointerMoved(_ world: Point?) {
        pointer = world.map { CameraMath.worldToScreen(store.camera, $0) }
        report()
    }

    private func storeChanged(_ kinds: Set<ChangeKind>) {
        if kinds.contains(.selection) { selection = selectedIds() }
        // The pointer rests on another spot of the board once the camera moves.
        if !kinds.isDisjoint(with: [.camera, .viewport, .selection]) { report() }
    }

    private func selectedIds() -> [String] { Array(store.selection.sorted().prefix(Contract.liveMaxSelection)) }

    private func report() {
        if disposed { return }
        let camera = store.camera
        reporter.update(pointer.map { Presence.roundWorld(CameraMath.screenToWorld(camera, $0), camera.z) }, selection)
    }

    // MARK: going to somebody

    /// Where "go to" would take the camera now, or nil. (Pointers and selections move without the people changing.)
    func destination(_ key: String) -> People.Destination? {
        People.peopleOf(source.peers, source.you).first { $0.key == key }.flatMap { People.destination($0, store.getElement) }
    }

    /// Takes the camera to a person's pointer, or to what they have selected.
    func goTo(_ key: String, reducedMotion: Bool = false) {
        guard let destination = destination(key) else { return }
        let from = store.camera, viewport = store.viewport
        let to = People.camera(destination, from, viewport)
        stopGlide()
        if reducedMotion { return store.setCamera(to) }
        let start = now()
        var last = from
        func step() {
            glide = nil
            // The user took over.
            if disposed || store.camera != last { return }
            let ms = now() - start
            store.setCamera(People.glide(from, to, store.viewport, ms))
            last = store.camera
            if ms < People.glideMs { glide = timers.setTimeout(step, 1000 / 120) }
        }
        step()
    }

    private func stopGlide() {
        if let glide { timers.clearTimeout(glide) }
        glide = nil
    }

    /// Leaves nothing behind on the other screens.
    func dispose() {
        if disposed { return }
        reporter.dispose()
        source.setPresence(nil, [])
        disposed = true
        stopGlide()
        announcer.dispose()
        for stop in stops { stop() }
        stops = []
    }
}
