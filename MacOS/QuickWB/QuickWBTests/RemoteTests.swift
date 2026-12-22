import Foundation
import XCTest
@testable import QuickWB

/// The numbered objects of a fixture (Tools/golden/elementgen.mjs objectTable). A number stands for one object
/// of the web app, so it must stand for one object here too: `check` compares identity both ways.
final class ObjectTable {
    private let styles: [JSONValue]
    private let objects: [JSONValue]
    private var made: [Int: WBElement] = [:]
    private var numbers: [ObjectIdentifier: Int] = [:]

    init(_ fixture: JSONValue) throws {
        styles = try XCTUnwrap(fixture["styles"]?.arrayValue)
        objects = try XCTUnwrap(fixture["objects"]?.arrayValue)
    }

    private func json(_ n: Int) throws -> JSONValue {
        var o = try XCTUnwrap(objects[n].objectValue)
        o["style"] = styles[try XCTUnwrap(o["style"]?.intValue)]
        return .object(o)
    }

    func element(_ value: JSONValue?) throws -> WBElement {
        let n = try XCTUnwrap(value?.intValue)
        if let el = made[n] { return el }
        let el = try Build.element(json(n))
        made[n] = el
        numbers[ObjectIdentifier(el)] = n
        return el
    }

    func check(_ els: some Collection<WBElement>, _ want: JSONValue?, _ message: String) throws {
        let want = try XCTUnwrap(want?.arrayValue).map { try XCTUnwrap($0.intValue) }
        guard els.count == want.count else { return XCTFail("\(message): \(els.count) elements, not \(want.count)") }
        for (i, (el, n)) in zip(els, want).enumerated() {
            if let known = made[n] {
                if known !== el { XCTFail("\(message): [\(i)] is another object: \(el.json.jsonString()) for \(known.json.jsonString())") }
            } else if let other = numbers[ObjectIdentifier(el)] {
                XCTFail("\(message): [\(i)] is object \(other), not a new one (\(n))")
            } else {
                XCTAssertEqual(el.json, try json(n), "\(message): [\(i)]")
                made[n] = el
                numbers[ObjectIdentifier(el)] = n
            }
        }
    }

    func change(_ c: JSONValue) throws -> RemoteChange {
        func after() -> RemoteAnchor {
            guard let v = c["after"] else { return .top }
            return v.stringValue.map(RemoteAnchor.above) ?? .bottom
        }
        func strings(_ v: JSONValue?) -> [String]? { v?.arrayValue?.compactMap(\.stringValue) }
        let id = c["id"]?.stringValue ?? ""
        switch c["t"]?.stringValue {
        case "put": return .put(try element(c["el"]), after: after(), order: strings(c["order"]))
        case "set": return .set(id: id, fields: strings(c["fields"]) ?? [], from: try element(c["from"]))
        case "del": return .del(id)
        case "order": return .order(strings(c["ids"]) ?? [])
        case "move": return .move(id, after: after(), order: strings(c["order"]))
        default: throw JSONValue.ParseError(offset: 0, reason: "unknown change")
        }
    }
}

/// The same for lists.
struct ListTable {
    private var lists: [Int: ElementList] = [:]
    private var numbers: [ObjectIdentifier: Int] = [:]

    mutating func check(_ list: ElementList, _ want: JSONValue?, _ message: String) throws {
        let n = try XCTUnwrap(want?.intValue)
        if let known = lists[n] {
            XCTAssertTrue(known === list, "\(message): another list")
        } else {
            XCTAssertNil(numbers[ObjectIdentifier(list)], "\(message): the list should be a new one")
            lists[n] = list
            numbers[ObjectIdentifier(list)] = n
        }
    }

    func list(_ n: JSONValue?) -> ElementList? { n?.intValue.flatMap { lists[$0] } }
}

final class RemoteTests: XCTestCase {
    func testRebaseMatchesTheWeb() throws {
        let fixture = try Fixtures.json("remote")
        let objects = try ObjectTable(fixture)
        let cases = try XCTUnwrap(fixture["cases"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 200)
        for (n, c) in cases.enumerated() {
            var table = ListTable()
            let lists = try XCTUnwrap(c["lists"]?.arrayValue).map { l -> ElementList in
                if let known = table.list(l["list"]) { return known }
                let list = ElementList(try XCTUnwrap(l["els"]?.arrayValue).map(objects.element))
                try table.check(list, l["list"], "case \(n)")
                return list
            }
            let rebase = RemoteRebase(try XCTUnwrap(c["changes"]?.arrayValue).map(objects.change))
            for (i, (list, want)) in zip(lists, try XCTUnwrap(c["out"]?.arrayValue)).enumerated() {
                let out = rebase.list(list, i == 0)
                try objects.check(out, want["els"], "case \(n), list \(i)")
                try table.check(out, want["list"], "case \(n), list \(i)")
                // A shared index must be the list's own.
                XCTAssertEqual(out.byId, ElementList(out.items).byId, "case \(n), list \(i)")
            }
        }
    }

    func testPatchKeepsTheObjectWhenNothingChanges() {
        let a = Build.rect("a")
        XCTAssertTrue(Remote.patchElement(a, ["x", "text", "style"], Build.rect("other")) === a)
        let b = Remote.patchElement(a, ["id", "x"], Build.rect("evil", 7))
        XCTAssertEqual(b.id, "a")
        XCTAssertEqual(b.x, 7)
    }
}
