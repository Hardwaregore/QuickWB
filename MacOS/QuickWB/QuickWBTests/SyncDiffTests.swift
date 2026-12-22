import Foundation
import XCTest
@testable import QuickWB

/// LiveOps and LiveDiff against the web client's own answers (Tools/golden/{liveops,livediff}.gen.mjs).
final class SyncDiffTests: XCTestCase {
    private func strings(_ v: JSONValue?) -> [String] { v?.arrayValue?.compactMap(\.stringValue) ?? [] }

    // MARK: LiveOps

    func testBatchesOverBoards() throws {
        let cases = try XCTUnwrap(Fixtures.json("liveops")["cases"]?.arrayValue)
        XCTAssertGreaterThan(cases.count, 100)
        for (n, c) in cases.enumerated() {
            let ops = try XCTUnwrap(LiveOps.parseOps(c["ops"], Contract.liveMaxOps), "case \(n)")
            var doc = LiveOps.docFrom(try XCTUnwrap(c["elements"]?.arrayValue))
            let start = doc
            let before = LiveOps.docElements(doc)
            XCTAssertEqual(LiveOps.applyOps(&doc, ops), strings(c["ignored"]), "case \(n)")
            assertJSON(.array(LiveOps.docElements(doc).map(JSONValue.object)), c["after"], "case \(n)")
            XCTAssertEqual(LiveOps.docElements(start), before, "the document it was copied from changed")
            // One by one gives the same.
            var single = start
            for op in ops { LiveOps.applyOp(&single, op) }
            XCTAssertEqual(LiveOps.docElements(single), LiveOps.docElements(doc), "case \(n), one by one")
            XCTAssertEqual(Set(doc.order), Set(doc.els.keys))
        }
    }

    func testParsingAndMerging() throws {
        let fixture = try Fixtures.json("liveops")
        for c in try XCTUnwrap(fixture["parse"]?.arrayValue) {
            let value = c["value"] ?? .null
            let op = LiveOps.parseOp(value)
            XCTAssertEqual(op?.json ?? .null, c["op"], value.jsonString())
        }
        for c in try XCTUnwrap(fixture["merges"]?.arrayValue) {
            let out = LiveOps.mergeProps(try XCTUnwrap(c["el"]?.objectValue), try XCTUnwrap(c["props"]?.objectValue), c["unset"].map(strings))
            XCTAssertEqual(.object(out), c["out"])
        }
        XCTAssertNil(LiveOps.parseOps(["t"], 5))
        XCTAssertNil(LiveOps.parseOps(.null, 5))
        XCTAssertNil(LiveOps.parseOps([["t": "del", "id": "a"], ["t": "del", "id": "b"]], 1), "too many")
        XCTAssertNil(LiveOps.parseOps([["t": "del", "id": "a"], ["t": "del"]], 5), "one bad operation refuses all")
        XCTAssertEqual(LiveOps.parseOps([], 5), [])
    }

    func testElementsKeepTheirIdentityWhenUntouched() {
        var doc = LiveOps.docFrom((0..<300).map { ["id": .string("e\($0)"), "type": "rect"] })
        let old = doc.els
        LiveOps.applyOps(&doc, [.set(id: "e3", props: ["x": 1], unset: nil)] + (10..<30).map { .move(id: "e\($0)", after: .top) })
        for (id, el) in doc.els { XCTAssertEqual(old[id] === el, id != "e3", id) }
    }

    // MARK: LiveDiff

    private func changes(_ c: LocalChanges) -> JSONValue {
        [
            "dels": JSONValue(c.dels.list), "news": JSONValue(c.news.list),
            "fields": .array(c.fields.map { [.string($0.key), JSONValue($0.value.sorted())] }.sorted { $0.jsonString() < $1.jsonString() }),
            "replace": JSONValue(c.replace.list), "moved": JSONValue(c.moved.list),
        ]
    }

    private func sorted(_ want: JSONValue?) -> JSONValue? {
        guard var o = want?.objectValue else { return want }
        o["fields"] = .array((o["fields"]?.arrayValue ?? []).sorted { $0.jsonString() < $1.jsonString() })
        return .object(o)
    }

    func testDifferencesAndOperations() throws {
        let fixture = try Fixtures.json("livediff")
        let table = try ObjectTable(fixture)
        func list(_ v: JSONValue?) throws -> ElementList { ElementList(try XCTUnwrap(v?.arrayValue).map(table.element)) }
        func wire(_ v: JSONValue?) throws -> [JSONValue] {
            try XCTUnwrap(v?.arrayValue).map { op in
                guard var o = op.objectValue, o["t"] == "put" else { return op }
                o["el"] = try table.element(o["el"]).json
                return .object(o)
            }
        }
        func sent(_ ops: [LiveOp]) -> [JSONValue] {
            ops.map { op in
                if case .set(let id, let props, let unset?) = op { return LiveOp.set(id: id, props: props, unset: unset.sorted()).json }
                return op.json
            }
        }
        for (n, c) in try XCTUnwrap(fixture["cases"]?.arrayValue).enumerated() {
            let base = try list(c["base"])
            let local = try list(c["local"])
            let prefer = Set(strings(c["prefer"]))
            let known = Set(strings(c["known"]))
            let skip = Set(strings(c["skip"]))
            let diff = LiveDiff.diffLists(base, local) { prefer.contains($0) }
            assertJSON(changes(diff), sorted(c["changes"]), "case \(n)")
            let ops = LiveDiff.buildOps(diff, local) { known.contains($0) }
            assertJSON(.array(sent(ops)), .array(try wire(c["ops"])), "case \(n)")
            let some = LiveDiff.buildOps(diff, local, { known.contains($0) }, { skip.contains($0) })
            assertJSON(.array(sent(some)), .array(try wire(c["skipped"])), "case \(n), skipping")
            assertJSON(changes(LiveDiff.changesOf(ops) { known.contains($0) }), sorted(c["back"]), "case \(n), back")
            for p in LiveDiff.planOps(diff, local, { known.contains($0) }) {
                let size = LiveDiff.jsonSize(p.op.json)
                XCTAssertEqual(size, p.op.json.data().count)
                XCTAssertLessThanOrEqual(size, p.sizeBound)
            }
            // The operations turn the base into the local list, whatever the room knows.
            if known.count == base.count {
                var doc = LiveOps.docFrom(base.map(\.json))
                LiveOps.applyOps(&doc, ops)
                let made = Serialize.sanitizeElements(LiveOps.docElements(doc).map(JSONValue.object))
                assertJSON(.array(made.map(\.json)), .array(local.map(\.json)), "case \(n), applied")
            }
        }
    }

    func testOverlays() throws {
        let fixture = try Fixtures.json("livediff")
        let table = try ObjectTable(fixture)
        func fields(_ c: LiveDiff.FieldChange) -> JSONValue {
            if case .fields(let names) = c { return JSONValue(names.sorted()) }
            return c == .none ? .null : "type"
        }
        for (n, c) in try XCTUnwrap(fixture["overlays"]?.arrayValue).enumerated() {
            let base = try table.element(c["base"])
            let server = try table.element(c["server"])
            let local = try table.element(c["local"])
            assertJSON(fields(LiveDiff.changedFields(base, local, false)), c["plain"], "case \(n)")
            let change = LiveDiff.changedFields(base, local)
            assertJSON(fields(change), c["fields"], "case \(n)")
            var out = server
            if case .fields(let names) = change { out = LiveDiff.overlay(server, local, names) }
            // (Also when only the widths that go by themselves were in the way, where the web makes an equal copy.)
            XCTAssertEqual(out === local, out.same(as: local), "case \(n)")
            if c["isLocal"] == true { XCTAssertTrue(out === local, "case \(n)") }
            assertJSON(out.json, try table.element(c["out"]).json, "case \(n)")
        }
    }

    func testLostChanges() throws {
        for (n, c) in try XCTUnwrap(Fixtures.json("livediff")["lost"]?.arrayValue).enumerated() {
            let ops = try XCTUnwrap(LiveOps.parseOps(c["ops"], 100))
            let fresh = LiveOps.docFrom(try XCTUnwrap(c["fresh"]?.arrayValue))
            let known = LiveOps.docFrom(try XCTUnwrap(c["known"]?.arrayValue))
            let lost = LiveDiff.lostChanges(ops, { fresh.els[$0]?.raw }, { known.els[$0]?.raw })
            assertJSON(changes(lost), sorted(c["changes"]), "case \(n)")
        }
    }

    func testPlacingAndSizes() throws {
        let fixture = try Fixtures.json("livediff")
        for (n, c) in try XCTUnwrap(fixture["placing"]?.arrayValue).enumerated() {
            let base = strings(c["base"])
            XCTAssertEqual(LiveDiff.placeAbove(base, strings(c["lift"])) { c["anchors"]?[$0]?.stringValue }, strings(c["out"]), "case \(n)")
            let prefer = Set(strings(c["prefer"]))
            XCTAssertEqual(LiveDiff.movedIds(base, strings(c["to"])) { prefer.contains($0) }.list, strings(c["moved"]), "case \(n)")
        }
        for c in try XCTUnwrap(fixture["sizes"]?.arrayValue) {
            let value = c["value"] ?? .null
            // (A few numbers are written longer than JavaScript does; what counts is what this app sends.)
            XCTAssertEqual(LiveDiff.jsonSize(value), value.data().count, value.jsonString())
            if value.objectValue == nil { XCTAssertEqual(Double(LiveDiff.jsonSize(value)), c["size"]?.doubleValue ?? 0, accuracy: 1, value.jsonString()) }
        }
    }

    func testSameTellsTextApartAsJavaScriptDoes() {
        XCTAssertFalse(LiveDiff.same("e\u{301}", "\u{e9}"))
        XCTAssertTrue(LiveDiff.same(nil, nil))
        XCTAssertFalse(LiveDiff.same(nil, .null))
        XCTAssertTrue(LiveDiff.same(["a": [1, .null]], ["a": [1, .null]]))
        XCTAssertFalse(LiveDiff.same(["a": 1, "b": 2], ["a": 1, "c": 2]))
    }
}
