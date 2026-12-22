import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Drives the real app: its own windows (MainWindowController and all that is in them) with events sent through
/// NSApplication's queue, as the window server sends them, and pictures of what the window server shows. The windows are
/// far outside every screen, and neither the mouse, the keyboard, the clipboard nor the app in front is touched.
/// Run with Tools/e2e.sh, which starts a throwaway server.
@MainActor final class AppDriver {
    let controller: MainWindowController
    var model: WindowModel { controller.model }
    var window: NSWindow { controller.window! }
    var app: BoardApp { model.board! }
    var store: Store { app.store }
    var canvas: BoardCanvas { app.canvas }
    var root: NSView { window.contentView! }

    // MARK: this run

    struct User: Decodable { var username: String, password: String, id: String }
    struct Run: Decodable { var url: String, control: URL, users: [User] }

    /// What Tools/e2e.sh started; skips the test without it.
    static func run() throws -> Run {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_E2E"] else { throw XCTSkip("run Tools/e2e.sh") }
        let run = try JSONDecoder().decode(Run.self, from: Data(text.utf8))
        let server = AppModel.shared.serverURL
        try XCTSkipUnless(server.host() == "127.0.0.1" && server == AppModel.parseServer(run.url), "the app has another server: \(server)")
        try XCTSkipUnless(AppModel.shared.storage.path.hasPrefix(FileManager.default.temporaryDirectory.path) , "not a throwaway folder")
        FakeFront.install()
        return run
    }

    /// Everything that was kept is gone, nobody is signed in, and the server was seen before.
    static func fresh(seen: Bool = true, firstVisit: Bool = false) async throws {
        let app = AppModel.shared
        try await network(true)
        app.worksAlone = false
        for w in app.windows { w.leaveHandler = nil; w.nsWindow?.close() }
        try? await app.api.logout()
        for item in (try? FileManager.default.contentsOfDirectory(at: app.storage, includingPropertiesForKeys: nil)) ?? [] { try FileManager.default.removeItem(at: item) }
        for key in LocalStorage.defaults.dictionaryRepresentation().keys where key.hasPrefix("quickwb") { LocalStorage.defaults.removeObject(forKey: key) }
        AppPrefs.setEquationMode(false)
        AppPrefs.resetAppPrefsCache()
        // (Asking is what makes the next visit not the first.)
        if !firstVisit { _ = Pointers.firstVisit() }
        await app.detect()
        if !seen { LocalStorage.defaults.removeObject(forKey: "quickwb.server-seen") }
    }

    /// Offline (false): the server is gone, with every connection to it. `fresh` brings it back.
    static func network(_ on: Bool) async throws {
        _ = try await URLSession.shared.data(from: run().control.appending(path: on ? "open" : "close"))
    }

    static func signIn(_ user: User) async throws {
        _ = try await AppModel.shared.api.login(Credentials(username: user.username, password: user.password))
        await AppModel.shared.detect()
    }

    // MARK: windows

    /// New windows are shown, without the app coming to the front: for what only happens in step with a display. Short, and
    /// in small windows.
    static var onScreen = false

    /// Opens a window on `route` and waits for its screen.
    static func open(_ route: Route, size: NSSize = NSSize(width: 1440, height: 900), theme: ThemeName? = nil, recalled: Bool = false) async throws -> AppDriver {
        if let theme { Route.rememberView(Route.recall().route ?? .home, theme) }
        let driver = AppDriver(MainWindowController(route, recalled: recalled), size)
        try await until("the screen of \(route)") { driver.model.visit != nil }
        return driver
    }

    /// Opens a board and waits until it can be drawn on.
    static func openBoard(_ route: Route, size: NSSize = NSSize(width: 1440, height: 900), theme: ThemeName? = nil) async throws -> AppDriver {
        let driver = try await open(route, size: size, theme: theme)
        try await driver.untilBoard()
        return driver
    }

    init(_ controller: MainWindowController, _ size: NSSize = NSSize(width: 1440, height: 900)) {
        self.controller = controller
        window.setContentSize(size)
        window.setFrameOrigin(Self.onScreen ? NSScreen.main?.visibleFrame.origin ?? .zero : NSPoint(x: -20000, y: -20000))
        if Self.onScreen { window.orderFrontRegardless() } else { window.orderBack(nil) }
        toFront()
    }

    /// Makes this window the one the keys and the menu bar go to.
    func toFront() { FakeFront.window = window }

    func untilBoard() async throws {
        try await until("the board") { [model] in model.board != nil }
        await settle(150)
    }

    func close() async {
        model.leaveHandler = nil
        window.close()
        if FakeFront.window === window { FakeFront.window = AppModel.shared.windows.last?.nsWindow }
        await settle(20)
    }

    /// The close button. False: the window stayed.
    func pressClose() async -> Bool {
        window.performClose(nil)
        // ("Saving…" is not a question.)
        for _ in 0..<250 where AppModel.shared.windows.contains(where: { $0 === model }) && model.modals.last?.dismissible != true { try? await Task.sleep(for: .milliseconds(20)) }
        return !AppModel.shared.windows.contains { $0 === model }
    }

    /// Everything posted so far is handled, and SwiftUI and the canvas had a moment. (No display drives a window that no
    /// screen shows.)
    func settle(_ ms: Int = 60) async {
        FakeFront.sync()
        await FakeFront.handleEvents()
        try? await Task.sleep(for: .milliseconds(ms))
        model.board?.canvas?.displayNow()
        CATransaction.flush()
        try? await Task.sleep(for: .milliseconds(10))
    }

    func until(_ what: String, _ seconds: Double = 10, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
        try await Self.until(what, seconds, file: file, line: line, done)
    }
    static func until(_ what: String, _ seconds: Double = 10, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !done() {
            if Date() > end {
                XCTFail("waited too long for \(what)", file: file, line: line)
                throw Stuck(what: what)
            }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }
    struct Stuck: Error { var what: String }

    // MARK: pictures

    /// Keeps <name>.png, and <name>-sheet.png for the dialog on top (Tools/e2e.sh -o writes them to its folder).
    func shoot(_ name: String, _ wait: Int = 250) async throws {
        await settle(wait)
        func keep(_ window: NSWindow, _ name: String) throws {
            // (The window server has nothing for a window of which it was just told, or is too busy.)
            var image = BoardShotTests.image(of: window)
            for _ in 0..<20 where image == nil {
                Thread.sleep(forTimeInterval: 0.05)
                image = BoardShotTests.image(of: window)
            }
            guard let image else { return XCTFail("no picture of \(name): \(window) visible \(window.isVisible) number \(window.windowNumber)") }
            try Self.keep("\(name).png", image, window)
        }
        try keep(window, name)
        if front !== window { try keep(front, "\(name)-sheet") }
    }

    /// While the screen is locked, a dialog, its window and Settings come out empty: then as the views draw themselves.
    static func keep(_ name: String, _ image: CGImage, _ window: NSWindow) throws {
        var picture = NSBitmapImageRep(cgImage: image)
        if picture.colorAt(x: image.width / 2, y: image.height / 2)?.alphaComponent == 0, let frame = window.contentView?.superview,
            let own = frame.bitmapImageRepForCachingDisplay(in: frame.bounds) {
            frame.cacheDisplay(in: frame.bounds, to: own)
            picture = own
        }
        keep(name, try XCTUnwrap(picture.representation(using: .png, properties: [:])), "public.png")
    }

    /// The app cannot write outside its sandbox: a file goes out as an attachment of the test.
    static func keep(_ name: String, _ data: Data, _ type: String = "public.plain-text") {
        XCTContext.runActivity(named: name) { activity in
            let file = XCTAttachment(uniformTypeIdentifier: type, name: "qwb_\(name)", payload: data)
            file.lifetime = .keepAlways
            activity.add(file)
        }
    }

    /// The window itself, or the dialog on top of it.
    var front: NSWindow {
        var top = window
        while let sheet = top.attachedSheet { top = sheet }
        return top
    }

    // MARK: mouse and pen (points from the top left of the window)

    /// Posted events get their place from the window server, and that draws every window smaller while the screen is locked.
    /// Right most of the time: FakeFront puts what AppKit hands to a window at its exact place, the rest goes to loops of
    /// controls that follow the mouse by themselves.
    private func at(_ p: Point, _ window: NSWindow) -> NSPoint {
        let want = NSPoint(x: p.x, y: window.contentView!.bounds.height - p.y), frame = window.frame
        let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window.windowNumber)) as? [[String: Any]]
        guard let bounds = list?.first?[kCGWindowBounds as String] as? NSDictionary, let shown = CGRect(dictionaryRepresentation: bounds),
            abs(shown.width - frame.width) > 2, let top = NSScreen.screens.first?.frame.maxY
        else { return want }
        let scale = shown.width / frame.width
        return NSPoint(x: shown.minX + want.x * scale - frame.minX, y: top - shown.maxY + want.y * scale - frame.minY)
    }

    private func mouse(_ type: NSEvent.EventType, _ p: Point, _ window: NSWindow, _ flags: NSEvent.ModifierFlags = [], clicks: Int = 1) -> NSEvent {
        NSEvent.mouseEvent(
            with: type, location: at(p, window), modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            eventNumber: FakeFront.wants(NSPoint(x: p.x, y: window.contentView!.bounds.height - p.y)), clickCount: clicks, pressure: type == .leftMouseUp ? 0 : 1)!
    }

    func move(_ p: Point) async {
        // (Twice: of the first one after a card, AppKit tells only the card. A real mouse sends dozens.)
        for _ in 0..<2 { NSApp.postEvent(mouse(.mouseMoved, p, front), atStart: false) }
        await settle(20)
    }

    func click(_ p: Point, _ flags: NSEvent.ModifierFlags = [], count: Int = 1, in given: NSWindow? = nil) async {
        let window = given ?? front
        for n in 1...count {
            // (Nobody is so fast that the window did not show what the press before did.)
            if n > 1 { await settle(20) }
            NSApp.postEvent(mouse(.leftMouseDown, p, window, flags, clicks: n), atStart: false)
            NSApp.postEvent(mouse(.leftMouseUp, p, window, flags, clicks: n), atStart: false)
        }
        await settle(90)
    }

    /// Two fingers on a trackpad, over whatever is there: the content moves by (dx, dy). (AppKit does not take posted ones.)
    func scroll(_ p: Point, dx: Double = 0, dy: Double, _ flags: CGEventFlags = []) async throws {
        let event = try BoardEvents(window: window, canvas: canvas).scroll(dx, dy, at: p, flags: flags)
        let view = root.hitTest(root.superview!.convert(NSPoint(x: p.x, y: root.bounds.height - p.y), from: nil))
        try XCTUnwrap(view).scrollWheel(with: event)
        await settle(60)
    }

    func rightClick(_ p: Point) async {
        NSApp.postEvent(mouse(.rightMouseDown, p, front), atStart: false)
        NSApp.postEvent(mouse(.rightMouseUp, p, front), atStart: false)
        await settle(90)
    }

    func drag(_ points: [Point], _ flags: NSEvent.ModifierFlags = []) async {
        let window = front
        FakeFront.button = true
        NSApp.postEvent(mouse(.leftMouseDown, points[0], window, flags), atStart: false)
        for p in points.dropFirst() {
            NSApp.postEvent(mouse(.leftMouseDragged, p, window, flags), atStart: false)
            try? await Task.sleep(for: .milliseconds(4))
        }
        FakeFront.button = false
        NSApp.postEvent(mouse(.leftMouseUp, points.last!, window, flags), atStart: false)
        await settle(60)
    }
    func drag(_ a: Point, _ b: Point, _ flags: NSEvent.ModifierFlags = []) async {
        await drag((0...12).map { Point(a.x + (b.x - a.x) * Double($0) / 12, a.y + (b.y - a.y) * Double($0) / 12) }, flags)
    }

    /// A line that waves, for something to draw.
    static func wave(_ x: Double, _ y: Double, _ width: Double, _ height: Double = 40) -> [Point] {
        (0...60).map { i in
            let t = Double(i) / 60
            return Point(x + t * width, y + sin(t * 10) * height)
        }
    }
    /// The pressure of a pen along it.
    static func pressed(_ points: [Point]) -> [(Point, Double)] { points.enumerated().map { ($1, 0.35 + 0.25 * sin(Double($0) / 9)) } }

    /// A stroke of a tablet's pen: the canvas gets the events AppKit makes of a tablet's.
    func pen(_ points: [(Point, Double)]) async throws {
        var events = BoardEvents(window: window, canvas: canvas)
        events.clock = ProcessInfo.processInfo.systemUptime
        func event(_ type: CGEventType, _ p: Point, _ pressure: Double) throws -> NSEvent {
            events.clock += 0.006
            return try events.mouse(type, p.x, p.y, pen: PenReading(pressure: pressure, lean: 0.5, azimuth: 0.7))
        }
        canvas.mouseDown(with: try event(.leftMouseDown, points[0].0, points[0].1))
        for (p, pressure) in points.dropFirst() {
            canvas.mouseDragged(with: try event(.leftMouseDragged, p, pressure))
            try? await Task.sleep(for: .milliseconds(4))
        }
        canvas.mouseUp(with: try event(.leftMouseUp, points.last!.0, 0))
        // (The mouse is taken for a palm for a moment.)
        await settle(300)
    }

    // MARK: keys

    private static let codes: [String: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "\r": 36,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "\t": 48, " ": 49, "`": 50, "\u{7f}": 51, "\u{1b}": 53,
    ]
    /// What Shift makes of a key (US layout).
    private static let shifted: [String: String] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";",
        "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
    ]
    private static let named: [String: (String, UInt16)] = [
        "Escape": ("\u{1b}", 53), "Return": ("\r", 36), "Tab": ("\t", 48), "Backspace": ("\u{7f}", 51), "Left": ("\u{f702}", 123), "Right": ("\u{f703}", 124),
        "Down": ("\u{f701}", 125), "Up": ("\u{f700}", 126), "Space": (" ", 49), "Delete": ("\u{f728}", 117), "Home": ("\u{f729}", 115), "End": ("\u{f72b}", 119),
    ]

    /// "p", "Escape", "cmd+z", "shift+cmd+z".
    func key(_ name: String, up: Bool = true) async {
        FakeFront.sync()
        var parts = name.count == 1 ? [name] : name.components(separatedBy: "+")
        let last = parts.removeLast()
        var flags: NSEvent.ModifierFlags = []
        for p in parts { flags.insert(["cmd": .command, "shift": .shift, "alt": .option, "ctrl": .control][p]!) }
        let plain = Self.shifted[last] ?? last.lowercased()
        let (text, code) = Self.named[last] ?? (last, Self.codes[plain] ?? 0)
        if last.count == 1, last != plain { flags.insert(.shift) }
        if ["Left", "Right", "Up", "Down"].contains(last) { flags.formUnion([.function, .numericPad]) }
        if ["Delete", "Home", "End"].contains(last) { flags.insert(.function) }
        // (Shift and Tab is a character of its own.)
        let typed = !flags.contains(.shift) ? text : last == "Tab" ? "\u{19}" : text.uppercased()
        for type in up ? [NSEvent.EventType.keyDown, .keyUp] : [.keyDown] {
            NSApp.postEvent(NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: front.windowNumber, context: nil,
                characters: typed, charactersIgnoringModifiers: typed, isARepeat: false, keyCode: code)!, atStart: false)
        }
        await settle(40)
    }

    /// Types with the keyboard, one key at a time.
    func type(_ text: String) async { for c in text { await key(c == "\n" ? "Return" : String(c)) } }

    // MARK: controls, by what VoiceOver reads

    struct Control {
        var element: NSObject
        var role: String
        var label: String
        var value: String
        var enabled: Bool
        /// Points from the top left of its window.
        var frame: CGRect
        var center: Point { Point(frame.midX, frame.midY) }
    }

    /// Everything in the window in front (the dialog, when there is one).
    func controls() -> [Control] {
        let all = read()
        // SwiftUI makes these nodes with the next change of a view after somebody asked for the first time.
        if all.contains(where: { !($0.element is NSView) }) { return all }
        let root = front.contentView!
        root.needsLayout = true
        root.setFrameSize(NSSize(width: root.frame.width, height: root.frame.height + 1))
        root.layoutSubtreeIfNeeded()
        root.setFrameSize(NSSize(width: root.frame.width, height: root.frame.height - 1))
        root.layoutSubtreeIfNeeded()
        CATransaction.flush()
        return read()
    }

    private func read() -> [Control] {
        let window = front
        var found: [Control] = [], seen = Set<ObjectIdentifier>()
        // (SwiftUI's nodes answer like NSAccessibilityProtocol without saying that they conform to it.)
        func get(_ object: NSObject, _ name: String, _ getter: String? = nil) -> Any? { object.responds(to: Selector(getter ?? name)) ? object.value(forKey: name) : nil }
        func text(_ value: Any?) -> String { value as? String ?? (value as? NSNumber)?.stringValue ?? (value as? NSAttributedString)?.string ?? "" }
        func visit(_ object: NSObject, _ depth: Int) {
            guard depth < 80, seen.insert(ObjectIdentifier(object)).inserted else { return }
            let frame = window.convertFromScreen((get(object, "accessibilityFrame") as? NSValue)?.rectValue ?? .zero)
            // (The label of an NSControl is on the control, and the cell stands in the tree.)
            let label = text(get((object as? NSCell)?.controlView ?? object, "accessibilityLabel")), title = text(get(object, "accessibilityTitle"))
            found.append(Control(
                element: object, role: text(get(object, "accessibilityRole")), label: label.isEmpty ? title : label, value: text(get(object, "accessibilityValue")),
                enabled: (get(object, "accessibilityEnabled", "isAccessibilityEnabled") as? Bool) ?? true,
                frame: CGRect(x: frame.minX, y: window.contentView!.bounds.height - frame.maxY, width: frame.width, height: frame.height)))
            for child in get(object, "accessibilityChildren") as? [Any] ?? [] { if let child = child as? NSObject { visit(child, depth + 1) } }
        }
        visit(window.contentView!, 0)
        return found
    }

    func find(_ label: String, role: String? = nil) -> Control? {
        let all = controls().filter { (role == nil || $0.role == role) && $0.frame.width > 0 }
        return all.first { $0.label == label } ?? all.first { $0.label.hasPrefix(label) }
    }

    /// Clicks the middle of a control.
    func press(_ label: String, role: String? = nil, file: StaticString = #filePath, line: UInt = #line) async throws {
        var control: Control?
        try await until("a control \"\(label)\"", 5, file: file, line: line) { control = find(label, role: role); return control != nil }
        await click(control!.center)
    }

    /// Clicks a line of the list in front (the account's sidebar): lists are AppKit's, and `controls` does not see their lines.
    func pressRow(_ index: Int, file: StaticString = #filePath, line: UInt = #line) async throws {
        func list(_ view: NSView) -> NSTableView? { view as? NSTableView ?? view.subviews.lazy.compactMap(list).first }
        try await until("a list", 5, file: file, line: line) { (list(front.contentView!)?.numberOfRows ?? 0) > index }
        let table = list(front.contentView!)!, place = table.convert(table.rect(ofRow: index), to: nil)
        // (On its icon: beside the words a line does not take the press that brings an app to the front, and this one never is.)
        await click(Point(place.minX + 32, front.contentView!.bounds.height - place.midY))
    }

    /// For looking at when something is not found.
    func dump() -> String {
        controls().map { "\(Swift.type(of: $0.element)) \($0.role) \"\($0.label)\" = \"\($0.value.prefix(40))\" \($0.frame.integral)\($0.enabled ? "" : " disabled")" }.joined(separator: "\n")
    }

    // MARK: menus

    /// The menu that was opened last (menus are not shown: they would take the mouse).
    var menu: NSMenu? { FakeFront.menu }

    /// Picks a line of the open menu, "Theme > Dark" for one of a submenu.
    func choose(_ path: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        try await until("a menu with \(path)", 5, file: file, line: line) { menu != nil }
        try Self.pick(XCTUnwrap(menu, file: file, line: line), path, file: file, line: line)
        FakeFront.menu = nil
        await settle(90)
    }

    /// A line of the menu bar ("Edit > Undo"), if it is enabled now.
    func menuBar(_ path: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        try Self.pick(XCTUnwrap(NSApp.mainMenu), path, file: file, line: line)
        await settle(90)
    }

    static func item(_ menu: NSMenu, _ path: String) -> NSMenuItem? {
        var menu: NSMenu? = menu, item: NSMenuItem?
        for part in path.components(separatedBy: " > ") {
            menu?.delegate?.menuNeedsUpdate?(menu!)
            menu?.update()
            item = menu?.items.first { $0.title == part } ?? menu?.items.first { $0.title.hasPrefix(part) }
            menu = item?.submenu
        }
        return item
    }

    private static func pick(_ menu: NSMenu, _ path: String, file: StaticString, line: UInt) throws {
        let item = try XCTUnwrap(item(menu, path), "no line \(path) in \(menu.items.map(\.title))", file: file, line: line)
        XCTAssertTrue(item.isEnabled, "\(path) is disabled", file: file, line: line)
        item.menu!.performActionForItem(at: item.menu!.index(of: item))
    }
}

/// The app is not in front while tests run, and must not be: these windows are told that they are, menus are kept instead
/// of shown, and AppKit does not move a window back onto a screen. Only in a run of Tools/e2e.sh.
@MainActor enum FakeFront {
    static weak var window: NSWindow? {
        didSet {
            guard window !== oldValue else { return }
            sync()
            if let window { NotificationCenter.default.post(name: NSWindow.didBecomeMainNotification, object: window) }
        }
    }
    static var menu: NSMenu?
    /// The left mouse button is down.
    static var button = false
    private static var installed = false

    /// The window with the keys: the dialog on top.
    static var key: NSWindow? {
        var top = window
        while let sheet = top?.attachedSheet { top = sheet }
        return top
    }

    private static var marks = (posted: 0, seen: 0)

    /// Waits until the app has come to the end of its queue of events as it is now (a busy Mac takes a while), at most a second.
    static func handleEvents() async {
        marks.posted += 1
        let mark = marks.posted
        guard let event = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, subtype: 77, data1: mark, data2: 0) else { return }
        // (Again after a while: a text view throws away what waits when it has followed the mouse.)
        for n in 0..<1000 where marks.seen < mark {
            if n % 50 == 0 { NSApp.postEvent(event, atStart: false) }
            try? await Task.sleep(for: .milliseconds(1))
        }
    }

    private static var places: [Int: NSPoint] = [:]
    private static var lastPlace = 0

    /// The number for an event that has to arrive at this place of its window. (An event keeps 16 bits of it.)
    static func wants(_ place: NSPoint) -> Int {
        lastPlace = lastPlace % 30_000 + 1
        places[lastPlace] = place
        return lastPlace
    }

    private static func atItsPlace(_ e: NSEvent) -> NSEvent {
        guard let place = places.removeValue(forKey: e.eventNumber), hypot(place.x - e.locationInWindow.x, place.y - e.locationInWindow.y) > 0.01 else { return e }
        return NSEvent.mouseEvent(
            with: e.type, location: place, modifierFlags: e.modifierFlags, timestamp: e.timestamp, windowNumber: e.windowNumber, context: nil,
            eventNumber: e.eventNumber, clickCount: e.clickCount, pressure: e.pressure) ?? e
    }

    private static weak var told: NSWindow?

    /// Tells the windows who has the keys now (a dialog came or went). NSApplication hands keys only to the window that it
    /// has noted down itself.
    static func sync() {
        for (name, window) in [("_keyWindow", key), ("_mainWindow", window)] {
            if let slot = class_getInstanceVariable(NSApplication.self, name) { object_setIvar(NSApp, slot, window) }
        }
        let now = key
        if now === told { return }
        let last = told
        told = now
        if let last { NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: last) }
        if let now { NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: now) }
    }

    static func install() {
        guard !installed else { return }
        installed = true
        NSEvent.addLocalMonitorForEvents(matching: .applicationDefined) { event in
            if event.subtype.rawValue == 77 { MainActor.assumeIsolated { marks.seen = max(marks.seen, event.data1) } }
            return event
        }
        NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .mouseMoved]) { event in
            nonisolated(unsafe) var event = event
            MainActor.assumeIsolated { event = atItsPlace(event) }
            return event
        }
        // SwiftUI makes nodes for `AppDriver.controls` only while something on this Mac asks for them: say so for this process.
        NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true as NSNumber, with: "AXEnhancedUserInterface")
        func swap(_ type: AnyClass, _ a: Selector, _ b: Selector) {
            method_exchangeImplementations(class_getInstanceMethod(type, a)!, class_getInstanceMethod(type, b)!)
        }
        swap(NSWindow.self, #selector(getter: NSWindow.isKeyWindow), #selector(getter: NSWindow.e2eIsKey))
        swap(NSWindow.self, #selector(getter: NSWindow.isMainWindow), #selector(getter: NSWindow.e2eIsMain))
        swap(NSWindow.self, #selector(NSWindow.constrainFrameRect(_:to:)), #selector(NSWindow.e2eConstrain(_:to:)))
        swap(NSApplication.self, #selector(getter: NSApplication.keyWindow), #selector(getter: NSApplication.e2eKeyWindow))
        swap(NSApplication.self, #selector(getter: NSApplication.mainWindow), #selector(getter: NSApplication.e2eMainWindow))
        swap(NSApplication.self, Selector(("_handleKeyEquivalent:")), #selector(NSApplication.e2eKeyEquivalent(_:)))
        // (AppKit keeps the first press on an app that is not in front from every view that does not ask for it.)
        for type in [NSView.self, NSTextView.self, BoardCanvas.self] as [AnyClass] {
            let own = class_getInstanceMethod(type, #selector(NSView.acceptsFirstMouse(for:)))!
            method_setImplementation(own, imp_implementationWithBlock({ _, _ in true } as @convention(block) (NSView, NSEvent?) -> Bool))
        }
        // (Sliders and the like follow the mouse only as long as a button is down.)
        method_exchangeImplementations(class_getClassMethod(NSEvent.self, #selector(getter: NSEvent.pressedMouseButtons))!, class_getClassMethod(NSEvent.self, #selector(getter: NSEvent.e2eButtons))!)
        swap(NSMenu.self, #selector(NSMenu.popUp(positioning:at:in:)), #selector(NSMenu.e2ePopUp(positioning:at:in:)))
    }
}

extension NSWindow {
    @objc var e2eIsKey: Bool { MainActor.assumeIsolated { self === FakeFront.key } }
    @objc var e2eIsMain: Bool { MainActor.assumeIsolated { self === FakeFront.window } }
    @objc func e2eConstrain(_ frame: NSRect, to screen: NSScreen?) -> NSRect { frame }
}
extension NSEvent {
    @objc class var e2eButtons: Int { MainActor.assumeIsolated { FakeFront.button ? 1 : 0 } }
}
extension NSApplication {
    @objc var e2eKeyWindow: NSWindow? { MainActor.assumeIsolated { FakeFront.key } }
    @objc var e2eMainWindow: NSWindow? { MainActor.assumeIsolated { FakeFront.window } }
    /// An app in front asks its key window what a key with Command does, then the menu bar. One that is not asks the menu bar alone.
    @objc func e2eKeyEquivalent(_ event: NSEvent) -> Bool {
        nonisolated(unsafe) let event = event
        return MainActor.assumeIsolated {
            guard event.type == .keyDown, event.modifierFlags.contains(.command), let key = FakeFront.key else { return e2eKeyEquivalent(event) }
            return key.performKeyEquivalent(with: event) || mainMenu?.performKeyEquivalent(with: event) == true
        }
    }
}
extension NSMenu {
    @objc func e2ePopUp(positioning item: NSMenuItem?, at: NSPoint, in view: NSView?) -> Bool {
        MainActor.assumeIsolated { FakeFront.menu = self }
        return true
    }
}
