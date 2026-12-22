import AppKit
import Foundation
import Observation

/// What the whole process shares: the server, who is signed in, where files are kept, the open windows.
@MainActor @Observable final class AppModel {
    static let shared = AppModel(environment: launchEnvironment())

    /// The app that hosts its own unit tests makes its menu bar, and with it this model, before the first test: unless the
    /// run names them, nothing there may be the user's boards, settings, session or server.
    nonisolated static func launchEnvironment(_ given: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
        guard given["XCTestConfigurationFilePath"] != nil else { return given }
        let folder = FileManager.default.temporaryDirectory.appending(path: "quickwb-tests-\(ProcessInfo.processInfo.processIdentifier)", directoryHint: .isDirectory)
        return given.merging(["QUICKWB_SERVER": "http://127.0.0.1:9", "QUICKWB_STORAGE": folder.path, "QUICKWB_COOKIES": "memory"]) { given, _ in given }
    }

    nonisolated static let defaultServer = "https://quickwb.wenqian.org"
    nonisolated static let serverKey = "quickwb.server"
    private static let serverSeenKey = "quickwb.server-seen"
    /// A server that hangs must not hold up the app for long (account.ts).
    static let detectTimeoutMs = 4000.0

    /// Always ends in "/": the API's paths are relative to it.
    let serverURL: URL
    /// Boards of this Mac, caches.
    let storage: URL
    /// False for a run with a folder of its own (a test): the windows macOS opens again next time are the user's.
    let remembersWindows: Bool
    let api: Api

    /// What the last `detect()` found. A window keeps the one its view was built with (WindowModel.visit).
    private(set) var visit: Visit
    @ObservationIgnored private var visitedAt: Date?

    /// Every open window, in the order they were opened.
    private(set) var windows: [WindowModel] = []
    /// The window the menu bar acts on (nil when none is open).
    private(set) var frontWindow: WindowModel?
    /// (Set by tests.)
    @ObservationIgnored weak var startWindow: WindowModel?
    /// A quit waits for its windows (AppDelegate). NSApp.terminate must not be called again until it is over: the second call
    /// does not wait, and ends the app over an open question or in the middle of saving.
    @ObservationIgnored var quitting = false
    /// The window that it waits for.
    @ObservationIgnored weak var askedToQuit: WindowModel?

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        let stored = UserDefaults.standard.string(forKey: Self.serverKey) // also reads `-quickwb.server <url>`
        serverURL = [environment["QUICKWB_SERVER"], stored, Self.defaultServer].compactMap { $0.flatMap(Self.parseServer) }.first!
        if let path = environment["QUICKWB_STORAGE"], !path.isEmpty {
            storage = URL(filePath: path, directoryHint: .isDirectory)
            remembersWindows = false
            // A test run must not touch what the user's own app remembers.
            if let suite = UserDefaults(suiteName: Self.settingsName(path)) {
                LocalStorage.defaults = suite
                AppPrefs.useDefaults(suite)
            }
        } else {
            storage = URL.applicationSupportDirectory.appending(path: "QuickWB", directoryHint: .isDirectory)
            remembersWindows = true
        }
        try? FileManager.default.createDirectory(at: storage, withIntermediateDirectories: true)
        api = Api(base: serverURL, transport: environment["QUICKWB_COOKIES"] == "memory" ? URLSessionTransport.inMemory() : URLSessionTransport.shared)
        visit = Visit(api: api, startup: .none)
    }

    /// The settings of a run with a folder of its own.
    nonisolated static func settingsName(_ storage: String) -> String {
        "com.hardwaregore.QuickWB.test.\(Pointers.hashText(storage).replacingOccurrences(of: ":", with: "-"))"
    }

    /// "quickwb.example", "http://localhost:8787/sub" -> a base address with a trailing slash; nil for anything else.
    nonisolated static func parseServer(_ text: String) -> URL? {
        var text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard var parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(), scheme == "https" || scheme == "http",
              parts.host?.isEmpty == false else { return nil }
        parts.scheme = scheme
        parts.query = nil
        parts.fragment = nil
        if !parts.path.hasSuffix("/") { parts.path += "/" }
        return parts.url
    }

    /// How the server is named to the user: "quickwb.wenqian.org", "localhost:8787".
    var serverName: String { (serverURL.host() ?? "") + (serverURL.port.map { ":\($0)" } ?? "") }

    /// The link of a board or a share link, for the browser and for this app.
    func link(_ route: Route) -> URL? { route.webLink(server: serverURL) }

    /// The user chose to go on without the server on a first launch (until the app quits).
    var worksAlone = false

    // MARK: who is signed in

    /// This Mac has reached the server at least once: a server that does not answer is then "offline", not "wrong".
    var serverSeen: Bool { LocalStorage.string(Self.serverSeenKey) != nil }

    /// Asks the server who is signed in. Never throws; gives up after `detectTimeoutMs`.
    @discardableResult func detect() async -> Visit {
        let probe = await api.probeSession(Self.detectTimeoutMs)
        let startup = Startup.decideStartup(probe, Pointers.readPointer())
        let found: Visit
        if case .server(let info) = probe {
            if !serverSeen { LocalStorage.set("1", Self.serverSeenKey) }
            found = Visit(api: api, startup: startup, signup: info.signup, features: info.features)
        } else {
            found = Visit(api: api, startup: startup, unreachable: probe == .unreachable)
        }
        visit = found
        visitedAt = Date()
        return found
    }

    /// The visit for a view that is about to open: the last one while it is a few seconds old and the server
    /// answered, so that moving between views does not wait for the network.
    func currentVisit(maxAge: TimeInterval = 15) async -> Visit {
        if let at = visitedAt, Date().timeIntervalSince(at) < maxAge {
            switch visit.startup {
            case .user, .guest: return visit
            case .none, .expired, .offline: break
            }
        }
        return await detect()
    }

    // MARK: windows

    /// Opens a new window. The first launch and Finder use the same way in.
    func openWindow(_ route: Route) { MainWindowController.open(route) }

    /// The window of a launch, or of a click on the Dock icon with none open: the view of the window used last.
    /// A link that started the app arrives a moment later and takes this window over.
    func openStartWindow() {
        MainWindowController.open(Route.currentStartRoute(), recalled: true)
        startWindow = windows.last
        Task {
            try? await Task.sleep(for: .seconds(2))
            startWindow = nil
        }
    }

    /// Shows `route` in the window that already has it, else in a new one (links opened from outside).
    func showRoute(_ route: Route) {
        if let start = startWindow, windows.count == 1 {
            startWindow = nil
            guard Route.hashFor(start.route) != Route.hashFor(route) else { return }
            // Something may have been drawn in it already: it saves first, and keeps what cannot be saved.
            Task { if await start.mayLeave(route) { start.reload(route) } else { openWindow(route) } }
        } else if let there = windows.first(where: { Route.hashFor($0.route) == Route.hashFor(route) }), let window = there.nsWindow {
            window.makeKeyAndOrderFront(nil)
        } else {
            openWindow(route)
        }
    }

    func didOpen(_ window: WindowModel) {
        if !windows.contains(where: { $0 === window }) { windows.append(window) }
        if frontWindow == nil { frontWindow = window }
    }
    func didClose(_ window: WindowModel) {
        windows.removeAll { $0 === window }
        if frontWindow === window { frontWindow = windows.last }
    }

    /// Asks one window after the other whether it may be left; the first that says no. One that agreed goes on working
    /// while another has a question: when something was done in it since (drawn, a Solve begun, a form of the account page
    /// filled in), it is asked (and saves) once more. So is one that opened or finished loading its board only then:
    /// `windows` is read again each time.
    static func whoStays(_ windows: @autoclosure () -> [WindowModel], _ ask: (WindowModel) async -> Bool) async -> WindowModel? {
        var agreed: [ObjectIdentifier: ElementList?] = [:]
        func isDone(_ window: WindowModel) -> Bool {
            guard window.leaveHandler != nil else { return true }
            guard let before = agreed[ObjectIdentifier(window)] else { return false }
            guard let board = window.board else { return AccountShell.on(window)?.unsaved.isEmpty != false }
            // What is being typed into the graph panel shows on the board only now.
            board.graphEditor?.focus.commit()
            return before === board.store.elements && board.store.editingId == nil && board.tools?.isBusy() != true && board.store.solve?.phase != .working
        }
        while let window = windows().first(where: { !isDone($0) }) {
            guard await ask(window) else { return window }
            agreed[ObjectIdentifier(window)] = .some(window.board?.store.elements)
        }
        return nil
    }
    func didBecomeFront(_ window: WindowModel) { if frontWindow !== window { frontWindow = window } }

    // MARK: opening from outside

    /// A link or a .qwb file handed over by Finder, a browser or `open`.
    func open(_ urls: [URL]) {
        let files = urls.filter(\.isFileURL)
        for url in urls where !url.isFileURL { openLink(url.absoluteString) }
        if !files.isEmpty { openFiles(files) }
    }

    /// Opens a pasted or clicked link. False (and a toast in the front window) when it is not one of this server's.
    @discardableResult func openLink(_ text: String) -> Bool {
        switch Route.parseLink(text, server: serverURL) {
        case .route(let route): showRoute(route); return true
        case .otherServer(let host): say("That link belongs to \(host). This app is connected to \(serverName).")
        case .notALink: say("That is not a QuickWB link.")
        }
        return false
    }

    /// .qwb files from Finder become boards of their own: added on the home page of a window that shows it, else of a new
    /// one, which goes on to the board when it is a single one. A board on screen is never replaced by them, and a dialog
    /// on the home page stays with what was typed into it.
    func openFiles(_ files: [URL]) {
        guard let window = ([frontWindow].compactMap { $0 } + windows).first(where: { $0.route == .home && !$0.hasModal }) else {
            MainWindowController.open(.home, files: files)
            return
        }
        window.nsWindow?.makeKeyAndOrderFront(nil)
        if let take = window.openFiles { take(files) } else { window.pendingFiles += files }
    }

    private func say(_ message: String) {
        if frontWindow == nil { openStartWindow() }
        frontWindow?.toast(message, .error)
    }
}
