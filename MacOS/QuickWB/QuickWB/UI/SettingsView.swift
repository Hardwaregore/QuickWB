import AppKit
import Darwin
import SwiftUI

enum SettingsTab: String, CaseIterable {
    case general, pen, shortcuts

    /// Which tab the Settings window shows next.
    @MainActor static func show(_ tab: SettingsTab) { SettingsTabs.shared.tab = tab }
}

@MainActor @Observable private final class SettingsTabs {
    static let shared = SettingsTabs()
    var tab = SettingsTab.general
}

/// The Settings window (Command-comma).
struct SettingsView: View {
    var body: some View {
        @Bindable var tabs = SettingsTabs.shared
        TabView(selection: $tabs.tab) {
            Tab("General", systemImage: "gearshape", value: SettingsTab.general) { GeneralSettings() }
            Tab("Pen", systemImage: "pencil.tip", value: SettingsTab.pen) { PenSettingsView() }
            Tab("Shortcuts", systemImage: "keyboard", value: SettingsTab.shortcuts) { ShortcutSettings() }
        }
        .frame(width: 760)
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct GeneralSettings: View {
    /// The look a new window starts with is the one used last.
    @State private var theme = Route.recall().theme ?? Theme.ofSystem

    var body: some View {
        let watch = ChromeWatch.shared
        SwiftUI.Form {
            Section {
                Picker(selection: Binding { watch.wheelMode } set: { watch.setWheelMode($0) }) {
                    ForEach(AppPrefs.wheelModes, id: \.mode) { Text($0.label).tag($0.mode) }
                } label: {
                    Text("Scroll wheel")
                    Text(ChromeWatch.wheelNote)
                }
                Toggle(isOn: Binding { watch.equationMode } set: { watch.setEquationMode($0) }) {
                    Text("Equation mode")
                    Text("Text boxes are typed as equations. The switch is also in the style panel.")
                }
            } header: { Text("Board") }
            Section {
                Picker(selection: Binding { theme } set: { theme = $0; Route.rememberTheme($0) }) {
                    Text("Light").tag(ThemeName.light)
                    Text("Dark").tag(ThemeName.dark)
                } label: {
                    Text("Theme of new windows")
                    Text("Every window has its own theme (View > Theme). New ones start with the theme chosen last.")
                }
            } header: { Text("Look") }
            ServerSection()
        }
        .formStyle(.grouped)
        .frame(height: 480)
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { _ in theme = Route.recall().theme ?? Theme.ofSystem }
    }
}

private extension View {
    func settingsNote() -> some View { font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
}

extension Route {
    /// The theme windows open with, without changing the view they open with.
    static func rememberTheme(_ theme: ThemeName) { rememberView(recall().route ?? .home, theme) }
}

/// Which server boards of an account are on.
@MainActor @Observable final class ServerChoice {
    enum Answer: Equatable {
        case ok(URL)
        case problem(String)
    }

    var address: String { didSet { if address != oldValue { answer = nil } } }
    private(set) var checking = false
    private(set) var answer: Answer?
    /// The server of the next start, when it is another one than now.
    private(set) var chosen: URL?
    /// Signing out and changing it, which may wait for a window that asks something.
    private(set) var changing = false
    /// Why the server was not changed.
    private(set) var held = ""

    /// Set by tests.
    @ObservationIgnored var probe: (URL) async -> Api.SessionProbe = { await Api(base: $0, transport: URLSessionTransport.inMemory()).probeSession(8000) }

    @ObservationIgnored private let defaults: UserDefaults
    /// The app was started with a server of its own (QUICKWB_SERVER): the setting would not be used.
    let fixed: Bool

    init(_ defaults: UserDefaults = .standard, fixed: Bool = ProcessInfo.processInfo.environment["QUICKWB_SERVER"]?.isEmpty == false) {
        self.defaults = defaults
        self.fixed = fixed
        address = AppModel.shared.serverURL.absoluteString
        if !fixed { readChosen() }
    }

    private func readChosen() {
        let stored = [defaults.string(forKey: AppModel.serverKey), AppModel.defaultServer].compactMap { $0.flatMap(AppModel.parseServer) }.first
        chosen = stored == AppModel.shared.serverURL ? nil : stored
    }

    func check() async {
        guard !checking else { return }
        guard let url = AppModel.parseServer(address) else {
            answer = .problem("That is not a web address. It looks like https://quickwb.example.org.")
            return
        }
        // macOS refuses such a connection as well, but only as "no answer".
        if url.scheme == "http", !Self.isLocal(url.host() ?? "") {
            answer = .problem("Without https the server has to be this Mac (localhost), an address in your network such as 192.168.1.20, or a name that ends in .local.")
            return
        }
        let asked = address
        checking = true
        let found = await probe(url)
        checking = false
        guard asked == address else { return }
        let host = Self.name(url)
        answer = switch found {
        case .server: .ok(url)
        case .notServer: .problem("\(host) answers, but it is not a QuickWB server.")
        case .unreachable:
            .problem(
                url.scheme == "https" && Self.isLocal(url.host() ?? "")
                    ? "\(host) does not answer with https. For a server without it, start the address with http://."
                    : "\(host) does not answer. Check the address and your connection.")
        }
        AccessibilityNotification.Announcement(message ?? "").post()
    }

    var message: String? {
        switch answer {
        case .ok(let url)?: url == AppModel.shared.serverURL ? "Connected. This is the server in use." : "This is a QuickWB server."
        case .problem(let text)?: text
        case nil: nil
        }
    }

    /// The checked server, when it is not the one of the next start already.
    var next: URL? { if case .ok(let url)? = answer, url != chosen ?? AppModel.shared.serverURL { url } else { nil } }

    static func name(_ url: URL) -> String { (url.host() ?? "") + (url.port.map { ":\($0)" } ?? "") }

    /// This Mac or something in its own network: only there is a connection without https accepted.
    nonisolated static func isLocal(_ host: String) -> Bool {
        var host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if host.hasSuffix(".") { host.removeLast() }
        if host == "localhost" || host.hasSuffix(".local") { return true }
        var v4 = in_addr(), v6 = in6_addr()
        if inet_pton(AF_INET, host, &v4) == 1 {
            let a = UInt32(bigEndian: v4.s_addr)
            return a >> 24 == 127 || a >> 24 == 10 || a >> 20 == 0xAC1 || a >> 16 == 0xC0A8 || a >> 16 == 0xA9FE
        }
        guard inet_pton(AF_INET6, String(host.prefix { $0 != "%" }), &v6) == 1 else { return false }
        let b = withUnsafeBytes(of: v6) { Array($0) }
        return b[0] & 0xFE == 0xFC || (b[0] == 0xFE && b[1] & 0xC0 == 0x80) || (b.dropLast().allSatisfy { $0 == 0 } && b[15] == 1)
    }

    /// Signs out here and starts with the other server the next time. What is open is saved first; a window may say no.
    func use(_ url: URL) async {
        guard !changing else { return }
        changing = true
        held = ""
        defer { changing = false }
        let app = AppModel.shared
        if app.serverURL != url {
            var windows: [WindowModel] { app.windows.filter { $0.route != .board(id: nil) } }
            let stays = await AppModel.whoStays(windows) { window in
                // It may have a question, behind the Settings window.
                let raise = Task { [weak window] in
                    try await Task.sleep(for: .seconds(1))
                    window?.nsWindow?.makeKeyAndOrderFront(nil)
                }
                defer { raise.cancel() }
                return await window.mayLeave(.home)
            }
            if let stays {
                held = "The server was not changed: “\(stays.title)” has work that is not finished."
                return
            }
            // Nothing may change on their boards from here on: it would never be saved. The reload takes the dialogs away.
            let open = windows
            for window in open { _ = window.busy("One moment…") }
            // Without the network the session there ends by itself. Here it is forgotten in any case.
            _ = try? await app.api.logout()
            (app.api.wire.transport as? URLSessionTransport)?.clearSession(for: app.serverURL)
            SolveSettingsStore.forgetAccount()
            ThumbnailCache.shared.clear()
            Pointers.clearPointer()
            for window in open { window.reload(window.route.isShare ? nil : .home) }
        }
        Self.store(url, defaults)
        readChosen()
    }

    static func store(_ url: URL, _ defaults: UserDefaults = .standard) {
        if url.absoluteString == AppModel.parseServer(AppModel.defaultServer)?.absoluteString { defaults.removeObject(forKey: AppModel.serverKey) }
        else { defaults.set(url.absoluteString, forKey: AppModel.serverKey) }
    }

    /// Opens the app again when it ends.
    private static var opener: (any NSObjectProtocol)?
    static var reopens: Bool { opener != nil }

    /// Quits, and opens the app again once every window has saved.
    static func restart() {
        if opener == nil {
            opener = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { _ in
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.createsNewApplicationInstance = true
                let opened = DispatchSemaphore(value: 0)
                NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { _, _ in opened.signal() }
                _ = opened.wait(timeout: .now() + 3)
            }
        }
        // A quit that still waits for a window goes on as it is, and opens the app again as well. Its question may be behind this one.
        if AppModel.shared.quitting {
            AppModel.shared.askedToQuit?.nsWindow?.makeKeyAndOrderFront(nil)
            return
        }
        NSApp.terminate(nil)
        stayOpen()
    }

    /// Still here: a window said no. The next quit is an ordinary one.
    static func stayOpen() {
        if let opener { NotificationCenter.default.removeObserver(opener) }
        opener = nil
    }
}

struct ServerSection: View {
    @State var choice = ServerChoice()
    @State private var asking = false

    var body: some View {
        Section {
            HStack(spacing: 8) {
                TextField("Address", text: $choice.address, prompt: Text(AppModel.defaultServer)).onSubmit { check() }
                if choice.checking { ProgressView().controlSize(.small) }
                SwiftUI.Button("Check", action: check).disabled(choice.checking || choice.address.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .disabled(choice.fixed || choice.changing)
            if let message = choice.message {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    let problem = if case .problem? = choice.answer { true } else { false }
                    Label(message, systemImage: problem ? "exclamationmark.triangle" : "checkmark.circle")
                        .foregroundStyle(problem ? Theme.danger : SwiftUI.Color.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    if let next = choice.next {
                        // Back to the one in use: nothing is lost by it.
                        if next == AppModel.shared.serverURL { SwiftUI.Button("Keep This Server") { Task { await choice.use(next) } } }
                        else { SwiftUI.Button("Use This Server…") { asking = true }.disabled(choice.changing) }
                    }
                }
            }
            if !choice.held.isEmpty { Text(choice.held).foregroundStyle(Theme.danger).fixedSize(horizontal: false, vertical: true) }
            if let chosen = choice.chosen {
                HStack(spacing: 8) {
                    Text("\(ServerChoice.name(chosen)) is used once QuickWB has quit and opened again. Until then the app stays with \(AppModel.shared.serverName).")
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    SwiftUI.Button("Quit and Reopen") { ServerChoice.restart() }.disabled(choice.changing)
                }
            }
            Text(choice.fixed ? "This copy of the app was started with the server \(AppModel.shared.serverName)."
                : "Your account and its boards are on this server. Changing it signs you out, and QuickWB has to quit and open again to use the new one. Boards kept on this Mac stay.")
                .settingsNote()
        } header: { Text("Server") }
        .confirmationDialog("Change the server?", isPresented: $asking) {
            SwiftUI.Button("Sign Out and Change") { if let next = choice.next { Task { await choice.use(next) } } }
            SwiftUI.Button("Cancel", role: .cancel) {}
        } message: {
            Text("You will be signed out of \(AppModel.shared.serverName), and boards of your account there can no longer be opened in this app. The new server is used once QuickWB has quit and opened again.")
        }
    }

    private func check() { Task { await choice.check() } }
}

/// The Shortcuts tab: the list of the "Keyboard shortcuts" dialog.
private struct ShortcutSettings: View {
    @State private var rebinder = ShortcutRebinder()

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(ShortcutsView.hint).foregroundStyle(Theme.ink2).fixedSize(horizontal: false, vertical: true).padding(.top, 16)
            ScrollView { ShortcutsList(rebinder: rebinder).padding(.trailing, 12) }.padding(.trailing, -12).padding(.top, 4)
            ShortcutsFoot(rebinder: rebinder) {}
        }
        .padding(.horizontal, 20)
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
        .frame(height: 600)
    }
}
