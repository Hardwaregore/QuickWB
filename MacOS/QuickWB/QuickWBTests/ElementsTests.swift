import XCTest
@testable import QuickWB

final class ElementsTests: XCTestCase {
    override func setUp() { TextMetrics.setMeasurer(TestSupport.fixedMeasurer) }
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    func testQueriesGolden() throws {
        typealias G = GeometryGolden
        let cases = G.list(try Fixtures.json("elements-queries"))
        XCTAssertGreaterThan(cases.count, 250)
        var failures = 0
        var checks = 0
        func check(_ got: JSONValue, _ want: JSONValue?, _ what: String, _ el: JSONValue, _ scale: Double) {
            checks += 1
            guard let d = G.difference(got, want ?? .null, scale) else { return }
            failures += 1
            if failures <= 10 { XCTFail("\(what)\(d)\n  \(el.jsonString().prefix(500))") }
        }
        for item in cases {
            let c = G.list(item)
            let el = G.element(c[0])
            let scale = G.num(c[1])
            let want = c[2]
            let p = G.point(want["p"])
            let outline = Elements.elementOutline(el, 8)
            func verify(_ key: String, _ got: JSONValue) { check(got, want[key], key, c[0], scale) }
            verify("center", G.json(Elements.elementCenter(el)))
            verify("aabb", G.json(Elements.elementAABB(el)))
            verify("bounds", G.json(Elements.renderBounds(el)))
            verify("corners", G.json(Elements.elementCorners(el)))
            verify("outline", G.json(outline.points))
            verify("closed", .bool(outline.closed))
            verify("local", G.json(Elements.toLocal(el, p)))
            verify("world", G.json(Elements.toWorld(el, p)))
            verify("erasable", .bool(Elements.isErasable(el)))
            if want["points"] != nil { verify("points", G.json(Elements.worldPoints(el))) }
            if want["ends"] != nil {
                let e = Elements.lineEnds(el)
                verify("ends", ["start": G.json(e.start), "end": G.json(e.end), "mid": G.json(e.mid)])
            }
            for hit in G.list(c[3]).map(G.list) {
                check(.bool(Elements.hitTest(el, G.point(hit[0]), G.num(hit[1]))), hit[2], "hitTest \(hit[0].jsonString())", c[0], scale)
                check(.bool(Elements.elementContainsPoint(el, G.point(hit[0]))), hit[3], "contains \(hit[0].jsonString())", c[0], scale)
            }
            for r in G.list(c[4]).map(G.list) {
                check(.bool(Elements.elementIntersectsRect(el, G.rect(r[0]))), r[1], "intersects \(r[0].jsonString())", c[0], scale)
            }
            for s in G.list(c[5]).map(G.list) {
                check(.bool(Elements.segmentHitsElement(el, G.point(s[0]), G.point(s[1]), G.num(s[2]))), s[3], "sweep \(s)", c[0], scale)
            }
        }
        XCTAssertEqual(failures, 0)
        print("golden elements-queries: \(cases.count) elements, \(checks) checks")
    }

    func testTransformsGolden() throws {
        typealias G = GeometryGolden
        try G.replay("elements-transforms") { name, a in
            func n(_ i: Int) -> Double { G.num(a[i]) }
            func p(_ i: Int) -> Point { G.point(a[i]) }
            func els(_ i: Int) -> [WBElement] { G.list(a[i]).map { G.element($0) } }
            switch name {
            case "resize":
                let out = Elements.resizeElements(
                    els(0), G.frame(a[1]), HandleId(rawValue: G.text(a[2]))!, p(3), keepAspect: G.bool(a[4]), fromCenter: G.bool(a[5]))
                return [.array(out.elements.map(G.json)), G.json(out.frame)]
            case "rotate": return .array(Elements.rotateElements(els(0), p(1), n(2)).map(G.json))
            case "translate": return G.json(Elements.translateElement(G.element(a[0]), n(1), n(2)))
            case "relayout": return G.json(Elements.relayout(G.element(a[0])))
            case "clone": return G.json(Elements.cloneElement(G.element(a[0]), n(1), n(2)))
            case "moveLinePoint":
                return G.json(Elements.moveLinePoint(G.element(a[0]), HandleId(rawValue: G.text(a[1]))!, p(2), n(3)))
            case "styleForTool": return G.json(Elements.styleForTool(G.style(a[0]), n(1), ToolId(rawValue: G.text(a[2]))!))
            case "defaultPrefs": return G.json(Elements.defaultPrefs())
            case "createPath": return G.json(Elements.createPath(G.points(a[0]), G.style(a[1]), G.bool(a[2])))
            case "createLine": return G.json(Elements.createLine(p(0), p(1), G.style(a[2])))
            case "createShape": return G.json(Elements.createShape(ShapeKind(rawValue: G.text(a[0]))!, G.rect(a[1]), G.style(a[2])))
            case "createText": return G.json(Elements.createText(p(0), G.text(a[1]), G.style(a[2])))
            case "createFile":
                return G.json(Elements.createFile((G.text(a[0]), G.text(a[1]), G.text(a[2]), n(3)), p(4), n(5), G.style(a[6])))
            default: return nil
            }
        }
    }

    // ----- identity, ids, copies

    private func shape(_ kind: ShapeKind = .rect, x: Double = 0, locked: Bool = false, group: String? = nil) -> WBElement {
        Elements.createShape(kind, Rect(x: x, y: 0, w: 10, h: 10), GeometryGolden.base).with {
            $0.locked = locked
            $0.group = group
        }
    }

    func testNewIdIsUrlSafeAndUnique() {
        let ids = (0..<2000).map { _ in Elements.newId() }
        XCTAssertEqual(Set(ids).count, 2000)
        XCTAssertTrue(ids.allSatisfy { $0.range(of: "^[A-Za-z0-9_-]{16}$", options: .regularExpression) != nil })
    }

    func testUnchangedElementsKeepTheirIdentity() {
        let el = shape()
        XCTAssertTrue(Elements.translateElement(el, 0, .nan) === el)
        XCTAssertTrue(Elements.relayout(el) === el)
        XCTAssertTrue(Elements.withoutLock(el) === el)
        XCTAssertTrue(Elements.moveLinePoint(el, .start, Point(.nan, 0), 1) === el)
        XCTAssertTrue(Elements.rotateElements([el], Point(0, 0), 0)[0] === el)
        let text = Elements.createText(Point(1, 2), "abc", GeometryGolden.base)
        XCTAssertTrue(Elements.relayout(text) === text)
        let note = Elements.relayout(shape(.note).with { $0.text = "some words in a note" })
        XCTAssertTrue(Elements.relayout(note) === note)
    }

    func testClonesKeepTheirGroupingButJoinNoOldGroup() {
        let els = [shape(group: "a"), shape(group: "a"), shape(group: "b"), shape(locked: true)]
        let copies = Elements.cloneElements(els, 5, .infinity)
        XCTAssertEqual(copies[0].group, copies[1].group)
        XCTAssertNotEqual(copies[0].group, copies[2].group)
        XCTAssertTrue(Set(copies.compactMap(\.group)).isDisjoint(with: ["a", "b"]))
        XCTAssertNil(copies[3].group)
        XCTAssertFalse(copies[3].locked)
        XCTAssertEqual(copies.map(\.x), [5, 5, 5, 5])
        XCTAssertEqual(copies.map(\.y), [0, 0, 0, 0])
        XCTAssertTrue(Set(copies.map(\.id)).isDisjoint(with: els.map(\.id)))
        XCTAssertEqual(Elements.cloneElement(els[0], 0, 0).group, "a")
    }

    func testHitTestAllTakesTheTopmostAndSkipsLocked() {
        let filled = GeometryGolden.base.filled("#ffffff")
        let a = Elements.createShape(.rect, Rect(x: 0, y: 0, w: 10, h: 10), filled)
        let b = Elements.createShape(.rect, Rect(x: 5, y: 0, w: 10, h: 10), filled).with { $0.locked = true }
        let list = ElementList([a, b])
        XCTAssertTrue(Elements.hitTestAll(list, Point(7, 5), 0) === a)
        XCTAssertTrue(Elements.hitTestAll(list, Point(7, 5), 0, includeLocked: true) === b)
        XCTAssertTrue(Elements.hitTestAll([a, b], Point(14, 5), 0) == nil)
        XCTAssertNil(Elements.hitTestAll(list, Point(.nan, 5), 0))
    }

    func testCollectionsBounds() {
        XCTAssertNil(Elements.elementsAABB([]))
        XCTAssertNil(Elements.contentBounds(ElementList.empty))
        let els = [shape(), shape(x: 100)]
        XCTAssertEqual(Elements.elementsAABB(els), Rect(x: 0, y: 0, w: 110, h: 10))
        XCTAssertEqual(Elements.contentBounds(els), Rect(x: -1, y: -1, w: 112, h: 12))
    }

    func testLabelBoundsFollowTheMeasurer() {
        let el = shape().with {
            $0.w = 100
            $0.text = "a label far too long for the little box"
        }
        let wide = Elements.renderBounds(el)
        XCTAssertEqual(Elements.renderBounds(el), wide)
        TextMetrics.setMeasurer { _, _ in 1 }
        XCTAssertLessThan(Elements.renderBounds(el).h, wide.h)
    }

    func testImagePage() {
        XCTAssertEqual(Elements.createImage("a", Rect(x: 0, y: 0, w: 1, h: 1), GeometryGolden.base, page: 3).page, 3)
        XCTAssertNil(Elements.createImage("a", Rect(x: 0, y: 0, w: 1, h: 1), GeometryGolden.base).page)
    }

    // ----- pressure

    func testPathWidths() {
        let pts = [Point(0, 0), Point(10, 0), Point(.nan, 0), Point(20, 0)]
        let el = Elements.createPath(pts, GeometryGolden.base, false, widths: [0.5, 9, 1, 0.12345])
        XCTAssertEqual(el.widths, [0.5, 4, 0.123], "the width of a dropped point goes too")
        XCTAssertNil(Elements.createPath(pts, GeometryGolden.base, false, widths: [1, 1]).widths)
        XCTAssertNil(Elements.createPath(pts, GeometryGolden.base, false).widths)
        // Widths are factors: resizing keeps them.
        let frame = Handles.selectionFrame([el])!
        let big = Elements.resizeElements([el], frame, .e, Point(40, 0)).elements[0]
        XCTAssertEqual(big.widths, el.widths)
        XCTAssertEqual(big.w, 40)
    }

    func testWidthsDecideBoundsAndHits() {
        let pts = [Point(0, 0), Point(100, 0)]
        let wide = Elements.createPath(pts, GeometryGolden.base.stroked(10), false, widths: [1, 3])
        XCTAssertEqual(Elements.renderBounds(wide), Rect(x: -15, y: -15, w: 130, h: 30))
        XCTAssertTrue(Elements.hitTest(wide, Point(50, 14), 0))
        XCTAssertFalse(Elements.hitTest(wide, Point(50, 16), 0))
        XCTAssertTrue(Elements.segmentHitsElement(wide, Point(50, 14), Point(50, 30), 0))
        XCTAssertFalse(Elements.segmentHitsElement(wide, Point(50, 16), Point(50, 30), 0))
        let fine = Elements.createPath(pts, GeometryGolden.base.stroked(10), false, widths: [0.1, 0.2])
        XCTAssertEqual(Elements.renderBounds(fine), Rect(x: -5, y: -5, w: 110, h: 10))
        XCTAssertTrue(Elements.hitTest(fine, Point(50, 0.9), 0))
        XCTAssertFalse(Elements.hitTest(fine, Point(50, 2), 0))
        // Dashed strokes and highlighters are drawn even.
        var dashed = GeometryGolden.base.stroked(10)
        dashed.dash = .dashed
        XCTAssertFalse(Elements.hitTest(Elements.createPath(pts, dashed, false, widths: [1, 3]), Point(50, 14), 0))
        XCTAssertFalse(Elements.hitTest(Elements.createPath(pts, GeometryGolden.base.stroked(10), true, widths: [1, 3]), Point(50, 14), 0))
    }
}

private extension Style {
    func filled(_ c: Color) -> Style { StylePatch(fill: c).applied(to: self) }
    func stroked(_ w: Double) -> Style { StylePatch(strokeWidth: w).applied(to: self) }
}
