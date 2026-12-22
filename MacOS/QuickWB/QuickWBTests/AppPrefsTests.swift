import XCTest
@testable import QuickWB

@MainActor final class AppPrefsTests: XCTestCase {
    private var settings: UserDefaults!

    override func setUp() async throws {
        settings = TestSupport.settings("prefs")
        AppPrefs.useDefaults(settings)
    }

    override func tearDown() async throws {
        AppPrefs.useDefaults(TestSupport.settings("prefs"))
    }

    func testDefaultsAndSaving() {
        XCTAssertEqual(AppPrefs.wheelMode(), .auto)
        XCTAssertFalse(AppPrefs.equationMode())
        AppPrefs.setWheelMode(.pan)
        AppPrefs.setEquationMode(true)
        AppPrefs.resetAppPrefsCache()
        XCTAssertEqual(AppPrefs.wheelMode(), .pan)
        XCTAssertTrue(AppPrefs.equationMode())
        XCTAssertEqual(AppPrefs.readStored(AppPrefs.prefsKey), ["wheel": "pan", "equation": true])
    }

    func testStoredDataIsNotTrusted() {
        XCTAssertEqual(AppPrefs.sanitizeAppPrefs(["wheel": "spin", "equation": 1]), AppPrefs())
        XCTAssertEqual(AppPrefs.sanitizeAppPrefs("zoom"), AppPrefs())
        XCTAssertEqual(AppPrefs.sanitizeAppPrefs(nil), AppPrefs())
        settings.set("{broken", forKey: AppPrefs.prefsKey)
        AppPrefs.resetAppPrefsCache()
        XCTAssertNil(AppPrefs.readStored(AppPrefs.prefsKey))
        XCTAssertEqual(AppPrefs.wheelMode(), .auto)
        AppPrefs.writeStored("other", [1, nil])
        XCTAssertEqual(AppPrefs.readStored("other"), [1, nil])
    }

    func testEquationListeners() {
        var calls = 0
        let stop = AppPrefs.onEquationModeChange { calls += 1 }
        AppPrefs.setEquationMode(true)
        AppPrefs.setEquationMode(true)
        XCTAssertEqual(calls, 1)
        stop()
        AppPrefs.setEquationMode(false)
        XCTAssertEqual(calls, 1)
    }
}
