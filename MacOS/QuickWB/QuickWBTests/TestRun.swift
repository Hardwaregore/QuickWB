import Foundation
import XCTest
@testable import QuickWB

/// The principal class of the test bundle: XCTest makes one when it loads the bundle into the app. A run takes its own
/// files with it, and what runs left that were stopped, all of it in the app's container.
@objc(TestRun) final class TestRun: NSObject, XCTestObservation {
    override init() {
        super.init()
        XCTestObservationCenter.shared.addTestObserver(self)
        Self.sweep()
    }

    /// While the display sleeps or the Mac is locked, windows are not brought up to date and have no picture to look at.
    static func needsTheScreen() throws {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let locked = session?["CGSSessionScreenIsLocked"] as? Bool ?? false
        try XCTSkipIf(locked || CGDisplayIsAsleep(CGMainDisplayID()) != 0, "the screen is off or locked, and macOS draws no windows then: run it again with the screen on")
    }

    /// A window that a test leaves open gets in the way of one that comes much later: say whose it is.
    func testCaseDidFinish(_ testCase: XCTestCase) {
        MainActor.assumeIsolated {
            let left = AppModel.shared.windows.map { Route.hashFor($0.route) }
            if !left.isEmpty { print("LEFT OPEN by \(testCase.name): \(left)") }
        }
    }

    /// The app's folder in this run (tests change the environment it came from).
    private let storage = AppModel.launchEnvironment()["QUICKWB_STORAGE"] ?? ""

    func testBundleDidFinish(_ testBundle: Bundle) {
        for folder in [TestSupport.scratch.path, storage] where folder.hasPrefix(FileManager.default.temporaryDirectory.path) { Self.remove(folder) }
    }

    /// A folder of a run and the settings that belong to it.
    private static func remove(_ folder: String) {
        try? FileManager.default.removeItem(atPath: folder)
        let name = AppModel.settingsName(folder)
        UserDefaults.standard.removePersistentDomain(forName: name)
        try? FileManager.default.removeItem(at: settings.appending(path: "\(name).plist"))
    }

    private static var settings: URL { .libraryDirectory.appending(path: "Preferences") }

    /// The system writes emptied settings once more after a run, and a run may be stopped: what carries the number of a
    /// process that is gone goes now, emptied settings after ten minutes, anything else after three hours.
    private static func sweep() {
        let files = FileManager.default
        for (folder, prefixes) in [
            (files.temporaryDirectory, ["quickwb-"]), (settings, ["quickwb.tests.", "org.quickwb.tests.", "com.hardwaregore.QuickWB.test."]),
        ] {
            for item in (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            where prefixes.contains(where: item.lastPathComponent.hasPrefix) {
                let name = item.lastPathComponent
                if let pid = name.firstMatch(of: /^quickwb(?:-tests-|-files-|\.tests\.[\w-]+\.)(\d+)(?:\.plist)?$/).flatMap({ Int32($0.1) }) {
                    if kill(pid, 0) == 0 || errno != ESRCH { continue }
                } else {
                    guard let changed = try? item.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]), let date = changed.contentModificationDate,
                        date.timeIntervalSinceNow < (folder == settings && changed.fileSize ?? 0 < 64 ? -600 : -3 * 3600)
                    else { continue }
                }
                if folder == settings { try? files.removeItem(at: item) } else { remove(item.path) }
            }
        }
    }
}
