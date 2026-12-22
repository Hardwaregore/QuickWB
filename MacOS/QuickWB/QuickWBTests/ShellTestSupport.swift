import AppKit
import Foundation
import XCTest
@testable import QuickWB

/// For tests that make windows, boards or screens: AppModel.shared then has a throwaway folder and settings, no kept
/// cookies, and a server address where nothing answers. Call `prepare` first, in `setUp`.
@MainActor enum ShellTestSupport {
    private static var folder: URL?

    /// `live`: for classes with tests that call `needServer`.
    static func prepare(live: Bool = false) {
        // (Inside the app this model was made at launch, from the environment of the run: AppModel.launchEnvironment.)
        if folder == nil {
            let dir = FileManager.default.temporaryDirectory.appending(path: "quickwb-tests-\(UUID().uuidString)", directoryHint: .isDirectory)
            setenv("QUICKWB_STORAGE", dir.path, 1)
            setenv("QUICKWB_SERVER", live ? server ?? "http://127.0.0.1:9" : "http://127.0.0.1:9", 1)
            setenv("QUICKWB_COOKIES", "memory", 1)
            folder = dir
            _ = AppModel.shared
        }
        try? FileManager.default.createDirectory(at: AppModel.shared.storage, withIntermediateDirectories: true)
        let defaults = TestSupport.settings("shell")
        LocalStorage.defaults = defaults
        AppPrefs.useDefaults(defaults)
    }

    static func cleanUp() {
        _ = TestSupport.settings("shell")
        if let folder { try? FileManager.default.removeItem(at: folder) }
    }

    /// Before a window is ordered in: outside the app the test process must not get a place in the Dock. (The running app
    /// has one already, and would lose the events of its first moments if this changed then.)
    static func stayAway() { if !NSApplication.shared.isRunning { NSApp.setActivationPolicy(.prohibited) } }

    private static var server: String? { ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"] }

    /// For whole screens against a real throwaway server: the app starts anew with it, nobody signed in, nothing kept.
    /// Skips the test when the run has no server, or AppModel.shared another one (Tools/testall.sh gives it this one).
    static func needServer() async throws {
        guard let server else { throw XCTSkip("QUICKWB_TEST_SERVER is not set") }
        let app = AppModel.shared
        try XCTSkipUnless(app.serverURL == AppModel.parseServer(server), "the app talks to \(app.serverURL): QUICKWB_SERVER has to be QUICKWB_TEST_SERVER")
        app.worksAlone = false
        try? await app.api.logout()
        for item in (try? FileManager.default.contentsOfDirectory(at: app.storage, includingPropertiesForKeys: nil)) ?? [] { try FileManager.default.removeItem(at: item) }
        await app.detect()
        prepare()
    }
}

/// Stands in for quitting, which would open the app again without what this run set for it.
@MainActor enum Quits {
    static var asked = 0

    static func during(_ body: () async throws -> Void) async throws {
        asked = 0
        let own = class_getInstanceMethod(NSApplication.self, #selector(NSApplication.terminate(_:)))!
        let before = method_setImplementation(own, imp_implementationWithBlock({ _, _ in MainActor.assumeIsolated { asked += 1 } } as @convention(block) (NSApplication, Any?) -> Void))
        defer { method_setImplementation(own, before) }
        try await body()
    }
}
