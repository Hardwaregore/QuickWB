import Foundation
import XCTest
@testable import QuickWB

/// Compares JSON and says where it differs, not all of it.
func assertJSON(_ got: JSONValue?, _ want: JSONValue?, _ message: @autoclosure () -> String = "", file: StaticString = #filePath, line: UInt = #line) {
    guard let path = SyncJSON.difference(got, want) else { return }
    XCTFail("\(message()): \(path)", file: file, line: line)
}

enum SyncJSON {
    static func difference(_ a: JSONValue?, _ b: JSONValue?, _ path: String = "$") -> String? {
        switch (a, b) {
        case (.object(let x)?, .object(let y)?):
            for key in Set(x.keys).union(y.keys).sorted() {
                if let d = difference(x[key], y[key], "\(path).\(key)") { return d }
            }
            return nil
        case (.array(let x)?, .array(let y)?):
            if x.count != y.count, x.allSatisfy({ $0.stringValue != nil }) { break }
            for i in 0..<max(x.count, y.count) {
                if let d = difference(i < x.count ? x[i] : nil, i < y.count ? y[i] : nil, "\(path)[\(i)]") { return d }
            }
            return nil
        default: if a == b { return nil }
        }
        func text(_ v: JSONValue?) -> String { v.map { String($0.jsonString().prefix(300)) } ?? "nothing" }
        return "\(path) is \(text(a)), not \(text(b))"
    }
}
