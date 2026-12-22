//
//  QuickWBUITests.swift
//  QuickWBUITests
//
//  Created by Wenqian Wang on 12/21/26.
//

import XCTest

/// The app started without these talks to the real server and uses the boards and settings of whoever runs the tests, so
/// nothing is launched unless the run names a throwaway server and folder:
/// TEST_RUNNER_QUICKWB_SERVER=... TEST_RUNNER_QUICKWB_STORAGE=... xcodebuild test ...
@MainActor func throwawayApp() throws -> XCUIApplication {
    let given = ProcessInfo.processInfo.environment
    guard let server = given["QUICKWB_SERVER"], let storage = given["QUICKWB_STORAGE"] else { throw XCTSkip("QUICKWB_SERVER and QUICKWB_STORAGE are not set") }
    let app = XCUIApplication()
    app.launchEnvironment = ["QUICKWB_SERVER": server, "QUICKWB_STORAGE": storage, "QUICKWB_COOKIES": "memory"]
    app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
    return app
}

final class QuickWBUITests: XCTestCase {

    override func setUpWithError() throws {
        // Put setup code here. This method is called before the invocation of each test method in the class.

        // In UI tests it is usually best to stop immediately when a failure occurs.
        continueAfterFailure = false

        // In UI tests it’s important to set the initial state - such as interface orientation - required for your tests before they run. The setUp method is a good place to do this.
    }

    override func tearDownWithError() throws {
        // Put teardown code here. This method is called after the invocation of each test method in the class.
    }

    @MainActor
    func testExample() throws {
        // UI tests must launch the application that they test.
        let app = try throwawayApp()
        app.launch()

        // Use XCTAssert and related functions to verify your tests produce the correct results.
        // XCUIAutomation Documentation
        // https://developer.apple.com/documentation/xcuiautomation
    }

    @MainActor
    func testLaunchPerformance() throws {
        // This measures how long it takes to launch your application.
        let app = try throwawayApp()
        measure(metrics: [XCTApplicationLaunchMetric()]) {
            app.launch()
        }
    }
}
