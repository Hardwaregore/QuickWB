import Foundation
import XCTest
@testable import QuickWB

/// Presence, People and LiveStatus (tests/presence.test.ts, the decisions of tests/liveboard.test.ts), and their
/// arithmetic against the web's (Tools/golden/presence.gen.mjs).
@MainActor
final class SyncPresenceTests: XCTestCase {
    private func peer(_ id: String, _ user: String? = nil, _ name: String? = nil, canEdit: Bool = true) -> LivePeer {
        LivePeer(peer: id, userId: user ?? "u-\(id)", name: name ?? "Name \(id)", color: "#0090ff", canEdit: canEdit)
    }

    private func rect(_ id: String, _ x: Double, _ y: Double, _ w: Double, _ h: Double, _ rotation: Double = 0) -> WBElement {
        Build.rect(id, x, y, w, h).with { $0.rotation = rotation }
    }

    private func point(_ v: JSONValue?) -> Point? {
        guard let v, let x = v["x"]?.doubleValue, let y = v["y"]?.doubleValue else { return nil }
        return Point(x, y)
    }

    private func close(_ a: Point?, _ b: Point?, _ message: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let a, let b else { return XCTAssertEqual(a, b, message, file: file, line: line) }
        XCTAssertTrue(TestSupport.close(a.x, b.x) && TestSupport.close(a.y, b.y), "\(message): \(a) is not \(b)", file: file, line: line)
    }

    // MARK: Against the web

    func testArithmeticMatchesTheWeb() throws {
        let fixture = try Fixtures.json("presence")
        for c in try XCTUnwrap(fixture["colors"]?.arrayValue) {
            let color = c.arrayValue![0].stringValue!
            XCTAssertTrue(TestSupport.close(Presence.luminance(color), c.arrayValue![1].doubleValue!), color)
            XCTAssertEqual(Presence.inkOn(color), c.arrayValue![2].stringValue, color)
        }
        func camera(_ c: JSONValue) -> Camera { Camera(x: c["camera"]!["x"]!.doubleValue!, y: c["camera"]!["y"]!.doubleValue!, z: c["camera"]!["z"]!.doubleValue!) }
        for (n, c) in try XCTUnwrap(fixture["cursors"]?.arrayValue).enumerated() {
            let vp = Viewport(w: c["vp"]!["w"]!.doubleValue!, h: c["vp"]!["h"]!.doubleValue!)
            let p = point(c["p"])!
            let want = point(c["place"])
            switch Presence.placeCursor(p, camera(c), vp) {
            case .inside(let at):
                XCTAssertEqual(c["place"]?["kind"], "in", "cursor \(n)")
                close(at, want, "cursor \(n)")
            case .edge(let at):
                XCTAssertEqual(c["place"]?["kind"], "edge", "cursor \(n)")
                close(at, want, "cursor \(n)")
            case nil: XCTAssertNil(want, "cursor \(n)")
            }
            let round = c["round"]!.arrayValue!.map { $0.doubleValue! }
            XCTAssertEqual(Presence.roundWorld(p, camera(c).z), Point(round[0], round[1]), "cursor \(n)")
        }
        for (n, c) in try XCTUnwrap(fixture["shapes"]?.arrayValue).enumerated() {
            let els = Dictionary(uniqueKeysWithValues: c["els"]!.arrayValue!.map { e -> (String, WBElement) in
                func v(_ k: String) -> Double { e[k]!.doubleValue! }
                let id = e["id"]!.stringValue!
                return (id, rect(id, v("x"), v("y"), v("w"), v("h"), v("rotation")))
            })
            let shape = Presence.selectionShape(c["ids"]!.arrayValue!.map { $0.stringValue! }, { els[$0] }, camera(c), Viewport(w: 900, h: 700))
            let want = c["outlines"]!.arrayValue!.map { $0.arrayValue!.map { $0.doubleValue! } }
            XCTAssertEqual(shape.outlines.map { $0.flatMap { [$0.x, $0.y] } }, want, "shape \(n)")
            close(shape.anchor, point(c["anchor"]), "shape \(n) anchor")
        }
        for (n, steps) in try XCTUnwrap(fixture["motions"]?.arrayValue).enumerated() {
            var m = CursorMotion()
            for (k, s) in steps.arrayValue!.enumerated() {
                let t = s["t"]!.doubleValue!
                if let to = s["to"] { m.update(point(to), t, s["smooth"]!.boolValue!) }
                close(m.position(t), point(s["at"]), "motion \(n).\(k)")
                XCTAssertEqual(m.moving(t), s["moving"]?.boolValue, "motion \(n).\(k)")
                XCTAssertEqual(m.lastMoved.isFinite ? m.lastMoved : nil, s["moved"]?.doubleValue, "motion \(n).\(k)")
            }
        }
    }

    func testStatusTextsAndNamesMatchTheWeb() throws {
        let fixture = try Fixtures.json("presence")
        for c in try XCTUnwrap(fixture["statuses"]?.arrayValue) {
            let s = c["state"]!
            let state = LiveState(
                status: SyncStatus(rawValue: s["status"]!.stringValue!)!, message: s["message"]!.stringValue!, mayEdit: s["mayEdit"]!.boolValue!,
                unsaved: s["unsaved"]!.boolValue!)
            let v = LiveStatus.shown(state)
            assertJSON(["status": .string(v.status), "tone": .string("\(v.tone)"), "text": .string(v.text), "message": .string(v.message)], c["view"], "\(state)")
        }
        for c in try XCTUnwrap(fixture["names"]?.arrayValue) {
            let out = BoardTransfer.boardName(c["name"]!.stringValue!, c["suffix"]!.stringValue!)
            XCTAssertEqual(Array(out.utf16), Array(c["out"]!.stringValue!.utf16), c["name"]!.jsonString())
        }
    }

    // MARK: Names, colours, placement

    func testNamesAndColours() {
        XCTAssertEqual(Presence.peerName(peer("a", nil, "Ana")), "Ana")
        XCTAssertEqual(Presence.peerName(peer("a", nil, "  ")), "Guest")
        func color(_ c: String) -> String {
            var p = peer("a")
            p.color = c
            return Presence.peerColor(p)
        }
        XCTAssertEqual(color("#E5484D"), "#E5484D")
        XCTAssertEqual(color("red"), Presence.fallbackColor)
        XCTAssertEqual(color("url(x)"), Presence.fallbackColor)
        for c in ["#e5484d", "#0090ff", "#30a46c", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#3e63dd", "#ad7f58", "#e54666", "#5b5bd6", "#978365"] {
            let l = Presence.luminance(c)
            let ink = Presence.inkOn(c)
            let contrast = ink == "#ffffff" ? 1.05 / (l + 0.05) : (l + 0.05) / (Presence.luminance(ink) + 0.05)
            XCTAssertGreaterThanOrEqual(contrast, 3, c)
        }
        XCTAssertEqual(Presence.roundWorld(Point(5, 5), .nan), Point(5, 5))
        XCTAssertNil(Presence.placeCursor(Point(.infinity, 1), Camera(x: 0, y: 0, z: 1), Viewport(w: 800, h: 600)))
    }

    func testAFrameOfAPointer() {
        let vp = Viewport(w: 800, h: 600)
        let camera = Camera(x: 0, y: 0, z: 1)
        var m = CursorMotion()
        XCTAssertEqual(Presence.drawing(m, Point(5, 5), camera, vp, 0), .init(still: true, label: Point(5, 5)))
        m.update(Point(100, 100), 1000)
        XCTAssertEqual(Presence.drawing(m, nil, camera, vp, 1000), .init(cursor: Point(100, 100), next: 4000))
        m.update(Point(180, 100), 1080)
        var d = Presence.drawing(m, Point(5, 5), camera, vp, 1120)
        XCTAssertEqual(d.cursor, Point(140, 100))
        XCTAssertTrue(d.moving)
        XCTAssertNil(d.label, "the pointer says whose selection it is")
        d = Presence.drawing(m, nil, camera, vp, 1080 + Presence.tagFadeMs)
        XCTAssertTrue(d.still)
        XCTAssertEqual(d.next, 1080 + Presence.idleMs)
        XCTAssertEqual(Presence.drawing(m, nil, camera, vp, 1080 + Presence.idleMs), .init(still: true))
        XCTAssertEqual(Presence.drawing(m, nil, Camera(x: 1000, y: 0, z: 1), vp, 1200).edge?.x ?? 0, 10, accuracy: 1e-9)
    }

    func testManySelectionsAreQuick() {
        let els = Dictionary(uniqueKeysWithValues: (0..<10_000).map { i in
            ("e\(i)", rect("e\(i)", Double(i % 100) * 5, Double(i / 100) * 3, 4, 2, Double(i) * 0.01))
        })
        let ids = (0..<10_000).map { "e\($0)" }
        let start = ContinuousClock.now
        for p in 0..<50 {
            _ = Presence.selectionShape(Array(ids[p * 200..<p * 200 + 200]), { els[$0] }, Camera(x: 0, y: 0, z: 1), Viewport(w: 400, h: 300))
        }
        XCTAssertLessThan(ContinuousClock.now - start, .milliseconds(500))
    }

    // MARK: Reporting

    func testReportsAtOnceThenAtMostOncePerInterval() async {
        let clock = VirtualClock()
        var sent: [(Point?, [String])] = []
        let r = PresenceReporter({ sent.append(($0, $1)) }, 66, timers: clock, now: { MainActor.assumeIsolated { clock.now } })
        r.update(Point(1, 1), [])
        XCTAssertEqual(sent.map(\.0), [Point(1, 1)])
        r.update(Point(2, 2), [])
        r.update(Point(3, 3), [])
        XCTAssertEqual(sent.count, 1)
        await clock.advance(66)
        XCTAssertEqual(sent.map(\.0), [Point(1, 1), Point(3, 3)], "always ending with the newest")
        // Nothing when nothing changed.
        await clock.advance(100)
        r.update(Point(3, 3), [])
        await clock.advance(100)
        XCTAssertEqual(sent.count, 2)
        r.update(nil, ["a"])
        r.update(nil, (0..<Contract.liveMaxSelection + 50).map { "e\($0)" })
        await clock.advance(100)
        XCTAssertEqual(sent.last?.1.count, Contract.liveMaxSelection)
        r.update(Point(9, 9), [])
        r.update(Point(8, 8), [])
        let count = sent.count
        r.dispose()
        XCTAssertEqual(clock.pending, 0)
        await clock.advance(200)
        r.update(Point(7, 7), [])
        XCTAssertEqual(sent.count, count)
    }

    // MARK: People

    func testGroupsWindowsByPerson() {
        let list = People.peopleOf(
            [
                LivePeerState(info: peer("a", "u-2", "Ana"), cursor: Point(1, 2)), LivePeerState(info: peer("me2", "u-1", "Me")),
                LivePeerState(info: peer("g1", "", "Guest")), LivePeerState(info: peer("a2", "u-2", "Ana", canEdit: false), selection: ["x", "y"]),
                LivePeerState(info: peer("g2", "", "")),
            ], peer("me", "u-1"))
        XCTAssertEqual(list.map(\.key), ["user:u-2", "peer:g1", "peer:g2"])
        XCTAssertEqual(list[0].peers.count, 2)
        XCTAssertTrue(list[0].canEdit)
        XCTAssertEqual(list[2].name, "Guest")
        XCTAssertEqual(People.cursorOf(list[0]), Point(1, 2))
        XCTAssertEqual(People.selectionOf(list[0]), ["x", "y"])
        XCTAssertNil(People.cursorOf(list[1]))
        // A guest window that is this one.
        XCTAssertEqual(People.peopleOf([LivePeerState(info: peer("g1", "")), LivePeerState(info: peer("g2", ""))], peer("g1", "")).map(\.key), ["peer:g2"])
    }

    func testStacksListsAndLabels() {
        let six = [1, 2, 3, 4, 5, 6]
        func stack(_ list: [Int], _ max: Int) -> [Int] { let s = People.stackOf(list, max); return s.shown + [-s.more] }
        XCTAssertEqual(stack(six, 4), [1, 2, 3, -3])
        XCTAssertEqual(stack(Array(six.prefix(4)), 4), [1, 2, 3, 4, 0])
        XCTAssertEqual(stack(six, 2), [1, -5])
        XCTAssertEqual(stack(six, 0), [-6])
        XCTAssertEqual(People.listNames(["Ana"]), "Ana")
        XCTAssertEqual(People.listNames(["Ana", "Ben"]), "Ana and Ben")
        XCTAssertEqual(People.listNames(["Ana", "Ben", "Cleo"]), "Ana, Ben and Cleo")
        XCTAssertEqual(People.listNames(["Ana", "Ben", "Cleo", "Dan"]), "Ana, Ben, Cleo and 1 other")
        XCTAssertEqual(People.listNames(["A", "B", "C", "D", "E"]), "A, B, C and 2 others")
        XCTAssertEqual(People.listNames([]), "")
        XCTAssertEqual(People.roleLabel(true), "Editor")
        XCTAssertEqual(People.roleLabel(false), "Viewer")
        XCTAssertEqual(People.barLabel(people("Ana", "Guest")), "People on this board: Ana and Guest")
    }

    private func people(_ names: String...) -> [Person] {
        names.map { Person(key: "user:\($0)", name: $0, info: peer($0), peers: [LivePeerState(info: peer($0))], canEdit: true) }
    }

    func testAnnouncesWhoCameAndWent() async {
        XCTAssertEqual(People.changeNotice([], people("Ana")), "Ana joined.")
        XCTAssertEqual(People.changeNotice(people("Ana"), []), "Ana left.")
        XCTAssertEqual(People.changeNotice(people("Ana"), people("Ben")), "Ben joined. Ana left.")
        XCTAssertEqual(People.changeNotice([], people("A", "B", "C", "D")), "4 people joined.")
        XCTAssertEqual(People.changeNotice(people("Ana"), people("Ana")), "")
        // Several within a second make one sentence, and somebody who came back is none.
        let clock = VirtualClock()
        var said: [String] = []
        let announcer = PeopleAnnouncer(timers: clock) { said.append($0) }
        announcer.update(people("Ana"))
        announcer.update(people("Ana", "Ben"))
        announcer.update(people("Ben"))
        announcer.update(people("Ben", "Cleo"))
        await clock.advance(People.noticeDelayMs)
        XCTAssertEqual(said, ["Ben and Cleo joined. Ana left."])
        announcer.update(people("Ben"))
        announcer.update(people("Ben", "Cleo"))
        await clock.advance(People.noticeDelayMs)
        XCTAssertEqual(said.count, 1)
        announcer.dispose()
    }

    func testGoingToAPerson() {
        let vp = Viewport(w: 800, h: 600)
        let el = rect("x", 1000, 1000, 100, 100)
        var ana = people("Ana")[0]
        XCTAssertNil(People.destination(ana) { _ in el })
        ana.peers[0].selection = ["x"]
        XCTAssertEqual(People.destination(ana) { _ in el }, .selection(Rect(x: 1000, y: 1000, w: 100, h: 100)))
        XCTAssertNil(People.destination(ana) { _ in nil })
        ana.peers[0].cursor = Point(50, 60)
        XCTAssertEqual(People.destination(ana) { _ in el }, .cursor(Point(50, 60)))
        let from = Camera(x: 0, y: 0, z: 2)
        let to = People.camera(.cursor(Point(50, 60)), from, vp)
        XCTAssertEqual(to, Camera(x: -150, y: -90, z: 2))
        XCTAssertLessThanOrEqual(People.camera(.selection(Rect(x: 1000, y: 1000, w: 100, h: 100)), from, vp).z, 2, "never zooms in")
        XCTAssertEqual(People.glide(from, to, vp, 0).x, from.x, accuracy: 1e-9)
        XCTAssertEqual(People.glide(from, to, vp, People.glideMs), to)
        let half = People.glide(from, Camera(x: -150, y: -90, z: 0.5), vp, People.glideMs / 2)
        XCTAssertEqual(half.z, exp(log(2) + (log(0.5) - log(2)) * 0.875), accuracy: 1e-9)
    }

    // MARK: Which engine, which mode

    private func record(_ role: BoardRole = .owner, live: Bool = false, name: String = "Board", aiOff: [AiTool] = []) -> BoardRecord {
        BoardRecord(
            meta: BoardMeta(
                id: "b1", name: name, updatedAt: 1, version: 1, access: BoardAccessInfo(role: role, manage: role == .owner, via: .owner),
                owner: PublicUser(id: "u1", username: "alice", displayName: "", avatar: 0), org: nil, shared: live, withOthers: live),
            data: nil, assets: [], live: live ? LiveInfo(epoch: "e", seq: 3) : nil, aiOff: aiOff)
    }

    func testEngineAndMode() {
        XCTAssertEqual(LiveStatus.engineFor(record()), .private)
        XCTAssertEqual(LiveStatus.engineFor(record(live: true)), .live)
        XCTAssertEqual(LiveStatus.accessMode(.private, .owner), .edit)
        XCTAssertEqual(LiveStatus.accessMode(.live, .owner), .live)
        XCTAssertEqual(LiveStatus.accessMode(.live, .editor), .live)
        XCTAssertEqual(LiveStatus.accessMode(.live, .viewer), .view)
        XCTAssertTrue(LiveStatus.isSharedConflict(ApiFailure(409, "shared", "")))
        XCTAssertFalse(LiveStatus.isSharedConflict(ApiFailure(409, "conflict", "")))
        XCTAssertFalse(LiveStatus.isSharedConflict(CancellationError()))
    }

    func testAFreshReadOfTheRecord() {
        func change(_ engine: BoardEngine, canEdit: Bool = true, _ r: BoardRecord) -> RecordChange {
            LiveStatus.recordChange(engine: engine, canEdit: canEdit, name: "Board", aiOff: [], r)
        }
        XCTAssertEqual(change(.live, record(.editor, live: true)), RecordChange(role: nil, name: nil, aiOff: nil, becameLive: false))
        XCTAssertEqual(change(.live, record(.viewer, name: "New", aiOff: [.solve])), RecordChange(role: .view, name: "New", aiOff: [.solve], becameLive: false))
        XCTAssertEqual(change(.live, canEdit: false, record(.editor)).role, .edit)
        XCTAssertTrue(LiveStatus.roleChangeText(.view).contains("only view"))
        XCTAssertTrue(change(.private, record(live: true)).becameLive)
        XCTAssertFalse(change(.private, record()).becameLive)
    }

    func testFileTypesAndThrottle() {
        func type(_ bytes: UInt8...) -> String { LiveStatus.sniffMime(Data(bytes)) }
        XCTAssertEqual(type(0x89, 0x50, 0x4e, 0x47, 0x0d), "image/png")
        XCTAssertEqual(type(0xff, 0xd8, 0xff, 0xe0), "image/jpeg")
        XCTAssertEqual(type(0x47, 0x49, 0x46, 0x38, 0x39), "image/gif")
        XCTAssertEqual(type(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50), "image/webp")
        XCTAssertEqual(type(0x52, 0x49, 0x46, 0x46), "application/octet-stream")
        XCTAssertEqual(type(), "application/octet-stream")
        XCTAssertEqual(LiveStatus.sniffMime(Data("%PDF-1.7".utf8)), "application/pdf")
        XCTAssertEqual(LiveStatus.sniffMime(Data("<?xml version=\"1.0\"?>\n<!-- a -->\r\n<svg xmlns=\"x\">".utf8)), "image/svg+xml")
        XCTAssertEqual(LiveStatus.sniffMime(Data("hello".utf8)), "application/octet-stream")
        // A slice, whose indices do not start at 0.
        XCTAssertEqual(LiveStatus.sniffMime(Data("xx%PDF-1.7".utf8).dropFirst(2)), "application/pdf")
        var t = 0.0
        let may = LiveStatus.throttle(1000) { t }
        XCTAssertTrue(may())
        t = 999
        XCTAssertFalse(may())
        t = 1000
        XCTAssertTrue(may())
    }
}
