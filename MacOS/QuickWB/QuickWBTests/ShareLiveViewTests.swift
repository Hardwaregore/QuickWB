import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// The people on a live board as they are shown (src/collab/presence.ts, src/collab/peersbar.ts): the overlay, the row of
/// pictures and its list, this person's own pointer and selection, and going to somebody.
@MainActor final class ShareLiveViewTests: XCTestCase {
    /// A room without a server.
    final class Source: PresenceSource {
        var peers: [LivePeerState] = []
        var you: LivePeer? = LivePeer(peer: "me", userId: "u1", name: "Olga", color: "#5b5bd6", canEdit: true)
        private(set) var sent: [(cursor: Point?, selection: [String])] = []
        private var listeners: [@MainActor (LiveSyncEvent) -> Void] = []
        func peerState(_ peer: String) -> LivePeerState? { peers.first { $0.info.peer == peer } }
        func subscribe(_ listener: @escaping @MainActor (LiveSyncEvent) -> Void) -> @MainActor () -> Void {
            listeners.append(listener)
            let at = listeners.count - 1
            return { [weak self] in self?.listeners[at] = { _ in } }
        }
        func setPresence(_ cursor: Point?, _ selection: [String]) { sent.append((cursor, selection)) }
        func emit(_ event: LiveSyncEvent) { for listener in listeners { listener(event) } }

        func join(_ peer: String, _ name: String, _ color: String, user: String? = nil, canEdit: Bool = true, at cursor: Point? = nil, _ selection: [String] = []) {
            peers.append(LivePeerState(info: LivePeer(peer: peer, userId: user ?? "u-\(peer)", name: name, color: color, canEdit: canEdit), cursor: cursor, selection: selection))
            emit(.peers)
        }
        func move(_ peer: String, _ cursor: Point?, _ selection: [String]? = nil) {
            guard let i = peers.firstIndex(where: { $0.info.peer == peer }) else { return }
            peers[i].cursor = cursor
            if let selection { peers[i].selection = selection }
            emit(.presence(peer: peer))
        }
        func leave(_ peer: String) {
            peers.removeAll { $0.info.peer == peer }
            emit(.peers)
        }
    }

    private let clock = VirtualClock()
    private let source = Source()
    private let store = Store()
    private var said: [String] = []

    override func setUp() async throws { await MainActor.run { ShellTestSupport.prepare() } }

    private func room() -> LiveRoom {
        store.setViewport(Viewport(w: 800, h: 500))
        return LiveRoom(source, store, timers: clock, now: { [clock] in MainActor.assumeIsolated { clock.now } }) { [weak self] in self?.said.append($0) }
    }
    private func overlay(_ room: LiveRoom) -> PresenceOverlay {
        let view = PresenceOverlay(store: store, timers: clock, now: { [clock] in MainActor.assumeIsolated { clock.now } })
        view.reducedMotion = true
        view.frame = NSRect(x: 0, y: 0, width: 800, height: 500)
        view.show(room)
        return view
    }

    // MARK: this person's own

    func testThePointerFollowsTheCameraAndIsReportedWhereItPoints() async {
        let room = room()
        store.loadDocument(DocumentData(elements: [Build.rect("b"), Build.rect("a", 50)], camera: nil))
        await clock.advance(1000)
        let start = source.sent.count
        room.pointerMoved(Point(10, 20))
        XCTAssertEqual(source.sent.count, start + 1)
        XCTAssertEqual(source.sent.last?.cursor, Point(10, 20))
        // Panned with the pointer resting: another spot of the board.
        store.setCamera(Camera(x: 100, y: 0, z: 1))
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.cursor, Point(110, 20))
        store.setSelection(["b", "a"])
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.selection, ["a", "b"])
        room.pointerMoved(nil)
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.cursor, nil)
        let sent = source.sent.count
        await clock.advance(1000)
        XCTAssertEqual(source.sent.count, sent, "nothing new, nothing sent")
        // Nothing stays behind on the other screens.
        room.dispose()
        XCTAssertEqual(source.sent.last?.selection, [])
        room.pointerMoved(Point(1, 1))
        await clock.advance(200)
        XCTAssertNil(source.sent.last?.cursor)
    }

    /// A pen held over the tablet points as the mouse does, before it draws, while it draws, and until it is gone.
    func testAHoveringPenPoints() async throws {
        let model = WindowModel(route: .home)
        let app = BoardApp(window: model, store: store)
        let canvas = BoardCanvas(store: store, images: app.images)
        app.canvasView = canvas
        let tools = ToolController(canvas: canvas, app: app)
        app.tools = tools
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 800, height: 500), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = canvas
        let room = room()
        let stop = tools.onPointerMove { room.pointerMoved($0) }
        func pen(_ type: CGEventType, _ x: Double, _ y: Double, pressure: Double = 0) throws -> NSEvent {
            let at = window.convertPoint(toScreen: canvas.convert(NSPoint(x: x, y: y), to: nil))
            let cg = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: CGPoint(x: at.x, y: (NSScreen.screens.first?.frame.maxY ?? 0) - at.y), mouseButton: .left))
            cg.setIntegerValueField(.mouseEventSubtype, value: Int64(CGEventMouseSubtype.tabletPoint.rawValue))
            cg.setDoubleValueField(.mouseEventPressure, value: pressure)
            cg.setDoubleValueField(.tabletEventPointPressure, value: pressure)
            cg.setIntegerValueField(.tabletEventPointButtons, value: pressure > 0 ? 1 : 0)
            cg.setIntegerValueField(.tabletEventDeviceID, value: 7)
            return try XCTUnwrap(NSEvent(cgEvent: cg))
        }
        store.setCamera(Camera(x: 100, y: 0, z: 2))
        store.setTool(.pen)
        await clock.advance(1000)
        canvas.mouseMoved(with: try pen(.mouseMoved, 40, 60))
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.cursor, Point(120, 30), "hovering")
        canvas.mouseDown(with: try pen(.leftMouseDown, 40, 60, pressure: 0.4))
        canvas.mouseDragged(with: try pen(.leftMouseDragged, 200, 60, pressure: 0.4))
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.cursor, Point(200, 30), "drawing")
        canvas.mouseUp(with: try pen(.leftMouseUp, 200, 60))
        XCTAssertEqual(store.elements.count, 1)
        canvas.mouseMoved(with: try pen(.mouseMoved, 300, 100))
        await clock.advance(200)
        XCTAssertEqual(source.sent.last?.cursor, Point(250, 50), "hovering again")
        canvas.mouseExited(with: try pen(.mouseMoved, 300, 100))
        await clock.advance(200)
        XCTAssertNil(source.sent.last?.cursor)
        stop()
        room.dispose()
        tools.destroy()
        canvas.dispose()
        app.dispose()
        window.close()
        model.dispose()
    }

    // MARK: people

    func testPeopleComeAndGo() async {
        source.join("p1", "Ana", "#e5484d", user: "ana")
        let room = room()
        XCTAssertEqual(room.people.map(\.name), ["Ana"])
        source.join("p2", "Ana", "#e5484d", user: "ana")
        source.join("p3", "Olga", "#e5484d", user: "u1")
        XCTAssertEqual(room.people.count, 1, "several windows are one person, one's own none")
        source.join("p4", "", "#30a46c", user: "", canEdit: false)
        XCTAssertEqual(room.people.count, 2)
        await clock.advance(People.noticeDelayMs)
        XCTAssertEqual(said, ["Guest joined."])
        source.leave("p4")
        await clock.advance(People.noticeDelayMs)
        XCTAssertEqual(said.last, "Guest left.")
        room.dispose()
        source.leave("p1")
        await clock.advance(People.noticeDelayMs)
        XCTAssertEqual(said.count, 2)
    }

    func testGoingToSomebody() async {
        store.loadDocument(DocumentData(elements: [Build.rect("a", 2000, 100, 100, 100)], camera: nil))
        source.join("p1", "Ana", "#e5484d", user: "ana", at: Point(5000, 4000))
        source.join("p2", "Ben", "#30a46c", user: "ben", ["a"])
        source.join("p3", "Cleo", "#30a46c", user: "cleo")
        let room = room()
        XCTAssertEqual(room.destination("user:ana")?.hint, "Go to their cursor")
        XCTAssertEqual(room.destination("user:ben")?.hint, "Go to what they selected")
        XCTAssertNil(room.destination("user:cleo"))
        XCTAssertNil(room.destination("user:nobody"))
        room.goTo("user:ana")
        await clock.advance(People.glideMs / 2)
        XCTAssertGreaterThan(store.camera.x, 0)
        XCTAssertLessThan(store.camera.x, 4600)
        await clock.advance(People.glideMs)
        XCTAssertEqual(store.camera, Camera(x: 4600, y: 3750, z: 1))
        // The user takes over on the way.
        room.goTo("user:ben")
        await clock.advance(50)
        store.setCamera(Camera(x: 1, y: 1, z: 1))
        await clock.advance(People.glideMs * 2)
        XCTAssertEqual(store.camera, Camera(x: 1, y: 1, z: 1))
        room.goTo("user:ben", reducedMotion: true)
        XCTAssertEqual(CameraMath.worldToScreen(store.camera, Point(2050, 150)), Point(400, 250))
        room.goTo("user:cleo")
        XCTAssertEqual(CameraMath.worldToScreen(store.camera, Point(2050, 150)), Point(400, 250))
    }

    // MARK: the overlay

    func testOthersAreDrawnWhereTheyPoint() async throws {
        store.loadDocument(DocumentData(elements: [Build.rect("a", 100, 100, 100, 60)], camera: nil))
        source.join("p1", "Ana", "#e5484d", at: Point(50, 60))
        let view = overlay(room())
        view.render()
        XCTAssertEqual(view.drawings["p1"]?.cursor, Point(50, 60))
        XCTAssertNil(view.hitTest(NSPoint(x: 50, y: 60)))
        // The name goes when they rest, the pointer after a minute.
        XCTAssertEqual(view.drawings["p1"]?.still, false)
        await clock.advance(Presence.tagFadeMs + 20)
        XCTAssertEqual(view.drawings["p1"]?.still, true)
        XCTAssertNotNil(view.drawings["p1"]?.cursor)
        await clock.advance(Presence.idleMs)
        XCTAssertNil(view.drawings["p1"]?.cursor)
        XCTAssertEqual(clock.pending, 0, "nothing to wake up for")
        // Beyond the edge: a mark there; with a selection in view its label.
        source.move("p1", Point(5000, 250), ["a", "gone"])
        view.render()
        XCTAssertNil(view.drawings["p1"]?.cursor)
        XCTAssertEqual(view.drawings["p1"]?.edge, Point(790, 250))
        XCTAssertNotNil(view.drawings["p1"]?.label)
        // The element moves, the outline with it.
        let label = view.drawings["p1"]?.label
        store.applyRemote([.put(Build.rect("a", 140, 100, 100, 60), after: .top)])
        view.render()
        XCTAssertEqual(view.drawings["p1"]?.label?.x, label.map { $0.x + 40 })
        source.leave("p1")
        XCTAssertTrue(view.drawings.isEmpty)
        view.dispose()
    }

    func testPointersMoveWithTheCanvas() async throws {
        source.join("p1", "Ana", "#e5484d", at: Point(50, 60))
        let view = overlay(room())
        var frame: ((Camera) -> Void)?
        var stopped = false
        view.follow { frame = $0; return { stopped = true } }
        view.render()
        frame?(Camera(x: 10, y: 0, z: 2))
        XCTAssertEqual(view.drawings["p1"]?.cursor, Point(80, 120))
        view.dispose()
        XCTAssertTrue(stopped)
    }

    func testPointersGlideOnADisplayLinkThatSleeps() async throws {
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 800, height: 500), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        source.join("p1", "Ana", "#e5484d", at: Point(0, 0))
        store.setViewport(Viewport(w: 800, h: 500))
        let live = LiveRoom(source, store)
        let view = PresenceOverlay(store: store)
        view.reducedMotion = false
        view.frame = NSRect(x: 0, y: 0, width: 800, height: 500)
        window.contentView = view
        window.orderBack(nil)
        view.show(live)
        try await Task.sleep(for: .milliseconds(60))
        source.move("p1", Point(100, 0))
        XCTAssertTrue(view.isAnimating)
        try await shareUntil("it arrives") { view.drawings["p1"]?.cursor == Point(100, 0) }
        try await shareUntil("and rests") { !view.isAnimating }
        view.dispose()
        live.dispose()
        window.close()
    }

    func testTheOverlayCostsLittle() {
        let elements = (0..<2000).map { Build.rect("e\($0)", Double($0 % 50) * 30, Double($0 / 50) * 30, 20, 20) }
        store.loadDocument(DocumentData(elements: elements, camera: nil))
        for i in 0..<30 { source.join("p\(i)", "Person \(i)", "#e5484d", at: Point(Double(i) * 20, 40), (0..<60).map { "e\((i * 60 + $0) % 2000)" }) }
        let view = overlay(room())
        view.render()
        // The best of a few rounds: other work on this Mac only ever adds time.
        var ms = Double.infinity
        for round in 0..<5 {
            let start = Date()
            for i in 0..<40 {
                store.setCamera(Camera(x: Double(round * 40 + i), y: 0, z: 1))
                view.render()
            }
            ms = min(ms, Date().timeIntervalSince(start) * 1000 / 40)
        }
        print("overlay with 30 people and 1800 outlines: \(ms) ms a frame")
        XCTAssertLessThan(ms, 8)
    }

    // MARK: the list

    func testTheListOfPeople() async throws {
        store.loadDocument(DocumentData(elements: [Build.rect("a", 2000, 100, 100, 100)], camera: nil))
        source.join("p1", "Ana", "#e5484d", user: "ana", at: Point(5, 5))
        source.join("p2", "Ben", "#30a46c", user: "ben", canEdit: false)
        let room = room()
        var went: [String] = []
        let menu = PeopleMenu.make(room, avatarUrl: { _ in nil }) { went.append($0) }
        XCTAssertEqual(menu.items.map(\.title), ["2 other people here", "Ana", "Ben", "", "Olga (you)"])
        XCTAssertEqual([1, 2, 4].map { menu.items[$0].isEnabled }, [true, false, false], "nothing to go to, nothing to choose")
        XCTAssertEqual(menu.items[1].view?.accessibilityLabel(), "Ana, editor. Go to their cursor")
        XCTAssertEqual(menu.items[2].view?.accessibilityLabel(), "Ben, viewer")
        menu.performActionForItem(at: 1)
        XCTAssertEqual(went, ["user:ana"])
    }

    // MARK: looks

    func testPictures() async throws {
        guard let dir = ProcessInfo.processInfo.environment["RENDER_DIR"] else { throw XCTSkip("no RENDER_DIR") }
        store.loadDocument(DocumentData(
            elements: [
                Build.rect("a", 60, 220, 180, 90, "Read chapter 3"), Build.rect("b", 320, 220, 160, 90), Build.rect("c", 560, 230, 140, 100).with { $0.rotation = 0.35 },
            ], camera: nil))
        for (i, (name, color)) in [("Ana", "#e5484d"), ("Bartholomew Featherstonehaugh-Smythe", "#f5d90a"), ("李小龙", "#30a46c"), ("Yan", "#111111"), ("Zoe", "#ffffff"), ("Ben", "#5b5bd6")].enumerated() {
            source.join("p\(i)", name, color, canEdit: i != 2, at: Point(70 + Double(i % 3) * 230, 60 + Double(i / 3) * 90))
        }
        source.join("s1", "Selecting", "#e5484d", ["a"])
        source.join("s2", "Both", "#0091ff", ["b", "c"])
        source.join("e1", "Far", "#e5484d", at: Point(3000, 260))
        source.join("e2", "Up", "#30a46c", at: Point(500, -400))
        let room = room()
        for theme in [ThemeName.light, .dark] {
            store.setTheme(theme)
            let view = overlay(room)
            view.render()
            let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: 1600, pixelsHigh: 1000, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            let context = NSGraphicsContext(bitmapImageRep: rep)!.cgContext
            context.setFillColor(PresenceOverlay.color(theme == .dark ? "#17171a" : "#ffffff"))
            context.fill(CGRect(x: 0, y: 0, width: 1600, height: 1000))
            context.translateBy(x: 0, y: 1000)
            context.scaleBy(x: 2, y: -2)
            context.setStrokeColor(theme == .dark ? CGColor(gray: 0.9, alpha: 1) : CGColor(gray: 0.1, alpha: 1))
            context.setLineWidth(2)
            for el in store.elements {
                context.addLines(between: Presence.outlineCorners(el, store.camera, 0).map { CGPoint(x: $0.x, y: $0.y) })
                context.closePath()
                context.strokePath()
            }
            view.layer!.render(in: context)
            let file = URL(filePath: dir).appending(path: "presence-\(theme.rawValue).png")
            try rep.representation(using: .png, properties: [:])!.write(to: file)
            print("IMAGE \(file.path)")
            view.dispose()
        }
        for i in 0..<9 { source.join("m\(i)", "Member \(i)", "#0091ff") }
        try await ShellRenderTests.render("people-bar", width: 260, height: 56, PeersBarView(room: room))
        let rows = PeopleMenu.RowState(), on = PeopleMenu.RowState()
        on.highlighted = true
        try await ShellRenderTests.render("people-list", width: PeopleMenu.width, VStack(spacing: 0) {
            PeopleRow(person: room.people[0], name: "Ana", hint: "Go to their cursor", url: nil, state: rows)
            PeopleRow(person: room.people[0], name: "Ana", hint: "Go to their cursor", url: nil, state: on)
                .background(SwiftUI.Color.accentColor, in: .rect(cornerRadius: 6)).padding(.horizontal, 5)
            PeopleRow(person: room.people[1], name: room.people[1].name, hint: "", url: nil, state: rows)
            PeopleRow(person: room.people[2], name: "李小龙", hint: "Go to what they selected", url: nil, state: rows)
        })
    }
}
