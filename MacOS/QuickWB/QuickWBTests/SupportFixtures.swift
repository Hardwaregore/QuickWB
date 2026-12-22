import Foundation
import Network
import XCTest
@testable import QuickWB

/// QuickWBTests/Fixtures/<name>.json, written by Tools/golden from the web app's own code.
enum Fixtures {
    private final class Token {}
    static func url(_ file: String) -> URL? {
        #if SWIFT_PACKAGE
        return Bundle.module.url(forResource: "Fixtures/" + file, withExtension: nil)
        #else
        return Bundle(for: Token.self).url(forResource: file, withExtension: nil)
        #endif
    }

    static func json(_ name: String) throws -> JSONValue {
        let url = try XCTUnwrap(url(name + ".json"), "no fixture \(name).json: run Tools/golden/run.sh")
        return try JSONValue(parsing: Data(contentsOf: url))
    }
}

enum TestSupport {
    /// The name of settings that only this process uses: several test runs share the app's container.
    static func suite(_ name: String) -> String { "quickwb.tests.\(name).\(ProcessInfo.processInfo.processIdentifier)" }
    /// Empty settings of its own, never the user's.
    static func settings(_ name: String) -> UserDefaults {
        let settings = UserDefaults(suiteName: suite(name))!
        settings.removePersistentDomain(forName: suite(name))
        return settings
    }

    /// Where this process may leave files behind (TestRun deletes it).
    static var scratch: URL { FileManager.default.temporaryDirectory.appending(path: "quickwb-files-\(ProcessInfo.processInfo.processIdentifier)", directoryHint: .isDirectory) }

    /// What a listener in this process ran into. The app's sandbox forbids to listen, and that skips the test: Tools/testall.sh
    /// runs it in a copy of the app that may. Anything else is the test's failure.
    static func listening(_ error: any Error) -> any Error {
        if case NWError.posix(.EPERM)? = error as? NWError { return XCTSkip("the sandbox of the app allows no listening socket") }
        return error
    }

    /// The measurer of Tools/golden/lib.mjs: width at 100 px, counted in UTF-16 units like JavaScript.
    static let fixedMeasurer: @Sendable (String, FontFamily) -> Double = { text, family in
        Double(text.utf16.count) * 100 * (family == .mono ? 0.6 : 0.55)
    }

    /// Relative comparison that also works for astronomically large or tiny values.
    static func close(_ a: Double, _ b: Double, _ tolerance: Double = 1e-9) -> Bool {
        if a == b { return true }
        if a.isNaN && b.isNaN { return true }
        return abs(a - b) <= tolerance * max(abs(a), abs(b), 1e-300) || abs(a - b) <= 1e-12
    }
}
