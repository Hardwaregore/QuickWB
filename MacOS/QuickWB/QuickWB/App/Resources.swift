import Foundation

/// Files the app carries (QuickWB/Resources). The unit tests also run from a Swift package
/// (Tools/lanetest.sh), where they sit in a "Resources" folder of the module's bundle.
enum AppResources {
    static func url(_ name: String) -> URL? {
        #if SWIFT_PACKAGE
        return Bundle.module.url(forResource: "Resources/" + name, withExtension: nil)
        #else
        return Bundle.main.url(forResource: name, withExtension: nil)
        #endif
    }

    static func data(_ name: String) -> Data? { url(name).flatMap { try? Data(contentsOf: $0) } }
    static func string(_ name: String) -> String? { data(name).map { String(decoding: $0, as: UTF8.self) } }
}
