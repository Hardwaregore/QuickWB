import Foundation

/// One person in the room (all their windows and tabs).
struct Person: Equatable, Sendable, Identifiable {
    /// "user:<id>" or, for a link guest, "peer:<peer id>".
    var key: String
    var name: String
    /// Their first connection: colour, picture.
    var info: LivePeer
    /// Every connection of theirs, in the room's order.
    var peers: [LivePeerState]
    var canEdit: Bool
    var id: String { key }
}

/// The people on a shared board, without the views (src/collab/peersbar.ts): grouping, the stack of pictures, labels and
/// announcements, and where "Go to" takes the camera. Someone with several windows open is one person here.
enum People {
    /// Pictures before "+N".
    static let maxShown = 4
    /// Several comings and goings within this time make one announcement.
    static let noticeDelayMs = 1000.0
    static let glideMs = 260.0

    static func personKey(_ info: LivePeer) -> String { info.userId.isEmpty ? "peer:\(info.peer)" : "user:\(info.userId)" }

    /// Everyone else in the room, one entry per person, in the order they came; this user's other windows are left out.
    static func peopleOf(_ peers: some Sequence<LivePeerState>, _ you: LivePeer?) -> [Person] {
        var byKey = OrderedMap<Person>()
        let mine = you.map(personKey)
        for p in peers where p.info.peer != you?.peer {
            let key = personKey(p.info)
            if key == mine { continue }
            if var person = byKey[key] {
                person.peers.append(p)
                person.canEdit = person.canEdit || p.info.canEdit
                byKey[key] = person
            } else {
                byKey[key] = Person(key: key, name: Presence.peerName(p.info), info: p.info, peers: [p], canEdit: p.info.canEdit)
            }
        }
        return byKey.map(\.value)
    }

    /// The pictures to show and the count behind "+N" (which takes one of the `max` places).
    static func stackOf<T>(_ people: [T], _ max: Int = maxShown) -> (shown: [T], more: Int) {
        let places = Swift.max(1, max)
        if people.count <= places { return (people, 0) }
        return (Array(people.prefix(places - 1)), people.count - places + 1)
    }

    /// "Ana", "Ana and Ben", "Ana, Ben and Cleo", "Ana, Ben, Cleo and 4 others".
    static func listNames(_ names: [String], _ limit: Int = 3) -> String {
        guard let last = names.last else { return "" }
        if names.count == 1 { return last }
        if names.count <= limit { return "\(names.dropLast().joined(separator: ", ")) and \(last)" }
        let rest = names.count - limit
        return "\(names.prefix(limit).joined(separator: ", ")) and \(rest) \(rest == 1 ? "other" : "others")"
    }

    /// The accessible name of the bar.
    static func barLabel(_ people: [Person]) -> String { "People on this board: \(listNames(people.map(\.name)))" }

    static func roleLabel(_ canEdit: Bool) -> String { canEdit ? "Editor" : "Viewer" }

    /// The heading of the list.
    static func listHeading(_ people: [Person]) -> String {
        people.count == 1 ? "1 other person here" : "\(people.count) other people here"
    }

    /// What to announce when the room changed from `before` to `after`, or "".
    static func changeNotice(_ before: [Person], _ after: [Person]) -> String {
        let was = Set(before.map(\.key))
        let now = Set(after.map(\.key))
        func part(_ names: [String], _ verb: String) -> String? {
            names.isEmpty ? nil : names.count <= 3 ? "\(listNames(names)) \(verb)." : "\(names.count) people \(verb)."
        }
        return [part(after.filter { !was.contains($0.key) }.map(\.name), "joined"), part(before.filter { !now.contains($0.key) }.map(\.name), "left")]
            .compactMap { $0 }.joined(separator: " ")
    }

    /// Where "go to" takes the camera for a person: their newest pointer, else nil.
    static func cursorOf(_ person: Person) -> Point? { person.peers.lazy.compactMap(\.cursor).first }

    /// Everything a person has selected (over their windows), without repeats.
    static func selectionOf(_ person: Person) -> [String] { OrderedIds(person.peers.flatMap(\.selection)).list }

    enum Destination: Equatable, Sendable {
        case cursor(Point)
        case selection(Rect)
        var hint: String {
            switch self {
            case .cursor: return "Go to their cursor"
            case .selection: return "Go to what they selected"
            }
        }
    }

    /// Where "go to" can take the camera, or nil when there is nothing to see.
    static func destination(_ person: Person, _ getElement: (String) -> WBElement?) -> Destination? {
        if let p = cursorOf(person) { return .cursor(p) }
        return Elements.elementsAABB(selectionOf(person).compactMap(getElement)).map(Destination.selection)
    }

    /// The camera that shows the destination: the pointer in the middle, or the selection fitted without zooming in.
    static func camera(_ destination: Destination, _ camera: Camera, _ vp: Viewport) -> Camera {
        switch destination {
        case .cursor(let p): return Camera(x: p.x - vp.w / (2 * camera.z), y: p.y - vp.h / (2 * camera.z), z: camera.z)
        case .selection(let r): return CameraMath.fitRect(r, vp, 96, maxZoom: camera.z, fallbackZoom: camera.z)
        }
    }

    /// The camera on its way from `from` to `to`, `ms` after it set out (at `to` from glideMs on).
    static func glide(_ from: Camera, _ to: Camera, _ vp: Viewport, _ ms: Double) -> Camera {
        let k = min(1, ms / glideMs)
        if k >= 1 { return to }
        let e = 1 - pow(1 - k, 3)
        // Zoom glides in log space so it feels even.
        let z = exp(log(from.z) + (log(to.z) - log(from.z)) * e)
        // The view centre glides; the corner follows from it at the current zoom.
        func between(_ a: Double, _ b: Double, _ size: Double) -> Double {
            let start = a + size / (2 * from.z)
            return start + (b + size / (2 * to.z) - start) * e - size / (2 * z)
        }
        return Camera(x: between(from.x, to.x, vp.w), y: between(from.y, to.y, vp.h), z: z)
    }
}

/// Turns the comings and goings in a room into sentences for VoiceOver: several close together make one.
@MainActor
final class PeopleAnnouncer {
    private let say: @MainActor (String) -> Void
    private let timers: any LiveTimers
    private var known: [Person]?
    private var from: [Person]?
    private var timer: Int?

    init(timers: any LiveTimers = SystemTimers.shared, _ say: @escaping @MainActor (String) -> Void) {
        self.timers = timers
        self.say = say
    }

    /// The people now; the first call only says who is there already.
    func update(_ people: [Person]) {
        guard let known else {
            known = people
            return
        }
        if from == nil { from = known }
        self.known = people
        if timer != nil { return }
        timer = timers.setTimeout({ [weak self] in
            guard let self, let from = self.from, let known = self.known else { return }
            self.timer = nil
            self.from = nil
            let text = People.changeNotice(from, known)
            if !text.isEmpty { self.say(text) }
        }, People.noticeDelayMs)
    }

    func dispose() {
        if let timer { timers.clearTimeout(timer) }
        timer = nil
        from = nil
    }
}
