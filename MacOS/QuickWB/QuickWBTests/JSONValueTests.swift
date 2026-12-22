import XCTest
@testable import QuickWB

final class JSONValueTests: XCTestCase {
    func testNumbersRoundTrip() throws {
        for v in [0, -0.0, 1, -1, 0.1, 1.5e-7, 1e21, 123456789012345680, 5e-324, 1.7976931348623157e308, 0.30000000000000004, -2.5, 1e15, 999999999999999] {
            let text = JSONValue.number(v).jsonString()
            XCTAssertEqual(try JSONValue(parsing: text).doubleValue, v, text)
        }
        for (text, v) in [("0.001", 0.001), ("100", 100), ("-12.5e2", -1250), ("3.141592653589793", Double.pi), ("1E+2", 100), ("0.00", 0)] {
            XCTAssertEqual(try JSONValue(parsing: text).doubleValue, v)
        }
    }

    func testStringsAndStructure() throws {
        let v = try JSONValue(parsing: #" {"a":[1,true,null,"x\n\"\\\u00e9\ud83d\ude00\ud800"],"b":{},"b":{"c":[]}} "#)
        XCTAssertEqual(v["a"]?.arrayValue?[3].stringValue, "x\n\"\\é😀\u{FFFD}")
        XCTAssertEqual(v["b"], ["c": []])
        XCTAssertEqual(try JSONValue(parsing: v.data()), v)
    }

    func testRefusesBrokenJSON() {
        for bad in ["", "{", "[1,]", "{\"a\" 1}", "01", "1.", "nul", "\"a", "[1] 2", "{'a':1}", "+1", "\"\u{01}\""] {
            XCTAssertThrowsError(try JSONValue(parsing: bad), bad)
        }
        XCTAssertThrowsError(try JSONValue(parsing: String(repeating: "[", count: 5000)))
    }

    // MARK: Nesting

    private func nested(_ inner: String, _ depth: Int) -> String {
        String(repeating: "[", count: depth) + inner + String(repeating: "]", count: depth)
    }

    /// As many lists as `v` has inside each other, and what is in the last one.
    private func unwrap(_ v: JSONValue) -> (Int, JSONValue?) {
        var depth = 0
        var v: JSONValue? = v
        while case .array(let items)? = v {
            depth += 1
            v = items.first
        }
        return (depth, v)
    }

    func testVeryDeepListsAndObjectsAreReadButCutOff() throws {
        let most = JSONValue.maxDepth
        for (depth, kept, last) in [(most - 1, most - 1, JSONValue.number(1)), (most, most, 1), (most + 1, most, .null), (2_000_000, most, .null)] {
            let (n, inner) = unwrap(try JSONValue(parsing: nested("1", depth)))
            XCTAssertEqual(n, kept)
            XCTAssertEqual(inner, last)
        }
        // What stands beside it is untouched.
        let deep = String(repeating: "{\"a\":", count: 100_000) + "1" + String(repeating: "}", count: 100_000)
        let v = try JSONValue(parsing: "{\"id\":\"a\",\"odd\":\(deep),\"more\":[\(deep),2],\"x\":5}")
        XCTAssertEqual(v["id"], "a")
        XCTAssertEqual(v["more"]?.arrayValue?.last, 2)
        XCTAssertEqual(v["x"], 5)
        XCTAssertEqual(try JSONValue(parsing: v.data()), v)
    }

    /// The part that is only skipped is held to the same rules as the rest.
    func testWhatIsCutOffHasToBeRightToo() {
        let good = ["[]", "{}", "[1]", "[[],{}]", "{\"a\":[]}", " [ 1 , \"]\" , { \"}\" : null } ] ", "{\"a\":{\"b\":[true,false]},\"c\":-1.5e3}"]
        let bad = [
            "[", "{", "[1", "[1,", "[1,]", "[,1]", "[1 2]", "[1}", "{]", "{\"a\"}", "{\"a\":}", "{\"a\":1,}", "{\"a\":1 \"b\":2}", "{1:2}", "[tru]", "[\"a]",
            "[01]", "[]]", "{\"a\":[1}]", "{,}", "[[],", "{\"a\":[],1}",
        ]
        for text in good { XCTAssertNoThrow(try JSONValue(parsing: nested(text, JSONValue.maxDepth)), text) }
        for text in bad { XCTAssertThrowsError(try JSONValue(parsing: nested(text, JSONValue.maxDepth)), text) }
        // Whatever the parser says further up, it says down there (the lists around it are more than a text can close).
        var random = SystemRandomNumberGenerator()
        let pieces = ["[", "]", "{", "}", ",", ":", "\"a\"", "1", "null", " "]
        var right = 0
        for n in 0..<60_000 {
            var text = n % 2 == 0 ? "" : good.randomElement(using: &random)!
            if n % 2 == 0 {
                for _ in 0..<Int.random(in: 1...9, using: &random) { text += pieces.randomElement(using: &random)! }
            } else {
                let at = text.index(text.startIndex, offsetBy: Int.random(in: 0...text.count, using: &random))
                text.insert(contentsOf: pieces.randomElement(using: &random)!, at: at)
            }
            let here = (try? JSONValue(parsing: nested(text, 20))) != nil
            if here { right += 1 }
            XCTAssertEqual((try? JSONValue(parsing: nested(text, JSONValue.maxDepth + 20))) != nil, here, text)
        }
        XCTAssertGreaterThan(right, 1000)
    }

    /// Bytes of stack `work` uses, on a thread of its own.
    private func stackUse(_ work: @escaping () -> Void) -> Int {
        let size = 8 << 20
        let stack = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: 1 << 14)
        defer { stack.deallocate() }
        stack.initializeMemory(as: UInt64.self, repeating: 0xA5A5_A5A5_A5A5_A5A5, count: size / 8)
        var attributes = pthread_attr_t()
        pthread_attr_init(&attributes)
        XCTAssertEqual(pthread_attr_setstack(&attributes, stack, size), 0)
        final class Box { let work: () -> Void; init(_ work: @escaping () -> Void) { self.work = work } }
        var thread: pthread_t?
        let made = pthread_create(&thread, &attributes, { Unmanaged<Box>.fromOpaque($0).takeRetainedValue().work(); return nil }, Unmanaged.passRetained(Box(work)).toOpaque())
        XCTAssertEqual(made, 0)
        if let thread { pthread_join(thread, nil) }
        let words = stack.assumingMemoryBound(to: UInt64.self)
        return size - (0..<size / 8).first { words[$0] != 0xA5A5_A5A5_A5A5_A5A5 }! * 8
    }

    /// A background thread has 512 KB: the deepest value there is has to leave most of it to its callers.
    func testTheDeepestValueNeedsLittleStack() throws {
        let element = "{\"id\":\"a\",\"type\":\"rect\",\"x\":1,\"y\":2,\"w\":3,\"h\":4,\"odd\":"
        let text = "[" + element + String(repeating: "{\"a\":[", count: 5000) + String(repeating: "]}", count: 5000) + "}]"
        nonisolated(unsafe) var a: JSONValue? = nil
        nonisolated(unsafe) var b: JSONValue? = nil
        nonisolated(unsafe) var elements: [WBElement] = []
        var equal = false
        let uses = [
            ("nothing", stackUse {}),
            ("read", stackUse { a = try? JSONValue(parsing: text) }),
            ("write", stackUse { b = a.flatMap { try? JSONValue(parsing: $0.data()) } }),
            ("compare", stackUse { equal = a == b }),
            ("sanitise", stackUse { elements = Serialize.sanitizeElements(a) }),
            ("free", stackUse { a = nil; b = nil }),
        ]
        print("stack of a value nested \(JSONValue.maxDepth) deep:", uses.map { "\($0) \($1 / 1024) KB" }.joined(separator: ", "))
        XCTAssertTrue(equal)
        XCTAssertEqual(elements.map(\.w), [3])
        for (what, bytes) in uses { XCTAssertLessThan(bytes, 256 << 10, what) }
    }
}
