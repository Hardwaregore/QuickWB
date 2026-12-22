import Foundation
import XCTest
@testable import QuickWB

/// Numbers of the renderer against the web app's (Tools/golden/render.gen.mjs).
final class RenderGoldenTests: XCTestCase {
    private typealias G = GeometryGolden
    private func box(_ v: JSONValue?) -> Box {
        let n = G.nums(v)
        return Box(x0: n[0], y0: n[1], x1: n[2], y1: n[3])
    }

    /// Same count, and every number equal to within `tol` relative to `scale` (rounding of far larger coordinates).
    private func same(_ a: [Double], _ b: [Double], _ tol: Double = 1e-9, scale: Double = 0) -> Bool {
        a.count == b.count && zip(a, b).allSatisfy { TestSupport.close($0, $1, tol) || abs($0 - $1) <= 1e-11 * max(1, scale) }
    }
    private func size(_ v: [Double]) -> Double { v.reduce(0) { max($0, abs($1)) } }

    func testCurves() throws {
        let data = try Fixtures.json("render-clip")
        let view = box(data["view"])
        let quads = G.list(data["quads"])
        XCTAssertEqual(quads.count, 90)
        for (i, c) in quads.enumerated() {
            let a = G.nums(c["a"])
            var out: [Double] = []
            var lens: [Double] = []
            Clip.flattenQuad(&out, a[0], a[1], a[2], a[3], a[4], a[5], view, 0.25, G.num(c["reach"]), &lens)
            XCTAssert(same(out, G.nums(c["out"]), scale: size(a)), "quad \(i)")
            XCTAssert(same(lens, G.nums(c["lens"]), scale: size(a)), "quad \(i) lengths")
            var plain: [Double] = []
            Clip.flattenQuad(&plain, a[0], a[1], a[2], a[3], a[4], a[5], view, 0.25, G.num(c["reach"]))
            XCTAssertEqual(plain, out)
        }
        let arcs = G.list(data["arcs"])
        XCTAssertEqual(arcs.count, 90)
        for (i, c) in arcs.enumerated() {
            let a = G.nums(c["a"])
            var out: [Double] = []
            var lens: [Double] = []
            Clip.flattenArc(&out, a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], view, 0.25, G.num(c["reach"]), &lens)
            XCTAssert(same(out, G.nums(c["out"]), scale: size(a)), "arc \(i)")
            XCTAssert(same(lens, G.nums(c["lens"]), 1e-8, scale: size(a)), "arc \(i) lengths")
        }
        for (i, c) in G.list(data["lengths"]).enumerated() {
            let q = G.nums(c["q"])
            let e = G.nums(c["e"])
            XCTAssert(TestSupport.close(Clip.quadLength(q[0], q[1], q[2], q[3], q[4], q[5]), G.num(c["quad"]), 1e-7), "quad length \(i)")
            XCTAssert(TestSupport.close(Clip.arcLength(e[0], e[1], e[2], e[3], e[4], e[5]), G.num(c["arc"]), 1e-9), "arc length \(i)")
        }
    }

    func testClipping() throws {
        let data = try Fixtures.json("render-clip")
        let view = box(data["view"])
        for (i, c) in G.list(data["segments"]).enumerated() {
            let a = G.nums(c["a"])
            let hit = Clip.clipSegment(a[0], a[1], a[2], a[3], view)
            let want = G.nums(c["out"])
            XCTAssert(same(hit.map { [$0.0, $0.1] } ?? [], want), "segment \(i)")
        }
        for (i, c) in G.list(data["polylines"]).enumerated() {
            let pts = G.nums(c["pts"])
            let lens = c["lens"] == .null ? nil : G.nums(c["lens"])
            let pieces = Clip.clipPolyline(pts[...], G.bool(c["closed"]), view, lens?[...])
            let want = G.list(c["pieces"])
            XCTAssertEqual(pieces.count, want.count, "polyline \(i)")
            for (p, w) in zip(pieces, want) {
                XCTAssert(same(p.pts, G.nums(w["pts"]), scale: size(pts)), "polyline \(i)")
                XCTAssert(TestSupport.close(p.offset, G.num(w["offset"]), 1e-9), "polyline \(i) offset")
            }
            XCTAssert(same(Clip.clipPolygon(pts[...], view), G.nums(c["polygon"]), scale: size(pts)), "polygon \(i)")
        }
        let outlines = G.list(data["outlines"])
        XCTAssertEqual(outlines.count, 45)
        for (i, c) in outlines.enumerated() {
            let lines = G.list(c["lines"]).map { Clip.Polyline(pts: G.nums($0["pts"])[...], closed: G.bool($0["closed"]), lens: nil) }
            let out = Clip.strokeOutline(lines, G.num(c["r"]), c["dash"] == .null ? nil : G.nums(c["dash"]), view)
            let want = G.list(c["out"]).map(G.nums)
            let scale = max(G.num(c["r"]), lines.reduce(0) { max($0, size(Array($1.pts))) })
            XCTAssertEqual(out.count, want.count, "outline \(i)")
            for (p, w) in zip(out, want) { XCTAssert(same(p, w, 1e-8, scale: scale), "outline \(i)") }
        }
    }

    func testWidths() throws {
        let data = try Fixtures.json("render-path")
        let view = box(data["view"])
        for (i, c) in G.list(data["widths"]).enumerated() {
            let xs = G.nums(c["xs"])
            let line = WidthOutline.flattenWidths(xs, G.nums(c["ys"]), G.nums(c["half"]), view)
            let scale = size(xs)
            XCTAssert(same(line.pts, G.nums(c["pts"]), scale: scale) && same(line.half, G.nums(c["out"]), scale: scale), "line \(i)")
            let polys = WidthOutline.widthsOutline(line, view)
            let want = G.list(c["polys"]).map(G.nums)
            XCTAssertEqual(polys.count, want.count, "ink \(i)")
            for (p, w) in zip(polys, want) { XCTAssert(same(p, w, 1e-8, scale: scale), "ink \(i)") }
        }
    }

    func testScreenOutline() throws {
        let data = try Fixtures.json("render-path")
        let cases = G.list(data["outlines"])
        XCTAssertEqual(cases.count, 80)
        let elements = Serialize.sanitizeElements(.array(cases.compactMap { $0["el"] }))
        XCTAssertEqual(elements.count, 80)
        for (i, c) in cases.enumerated() {
            let p = Renderer.elementScreenOutline(elements[i], G.camera(c["cam"]), Viewport(w: 1000, h: 750), G.num(c["margin"]))
            let want = G.list(c["subs"])
            XCTAssertEqual(p.subs.count, want.count, "outline \(i)")
            for (s, w) in zip(p.subs, want) {
                let pts = G.nums(w["pts"])
                XCTAssertEqual(s.closed, G.bool(w["closed"]))
                XCTAssert(same(Array(p.points(s)), pts, 1e-7, scale: size(pts)), "outline \(i) \(elements[i].type)")
            }
        }
    }

    func testPureHelpers() throws {
        let data = try Fixtures.json("render-pure")
        for c in G.list(data["colors"]).map(G.list) {
            XCTAssertEqual(Renderer.resolveColor(G.text(c[0]), ThemeName(rawValue: G.text(c[1]))!), G.text(c[2]))
        }
        for c in G.list(data["texts"]) {
            var el = try XCTUnwrap(Serialize.sanitizeElements(.array([c["el"]!])).first)
            // The sanitiser replaces colours that are none.
            el = el.with {
                $0.style.stroke = G.text(c["el"]?["style"]?["stroke"])
                $0.style.fill = G.text(c["el"]?["style"]?["fill"])
            }
            XCTAssertEqual(Renderer.textColor(el, .light), G.text(c["light"]))
            XCTAssertEqual(Renderer.textColor(el, .dark), G.text(c["dark"]))
        }
        for (i, c) in G.list(data["edges"]).enumerated() {
            let a = G.nums(c["a"])
            XCTAssertEqual(Renderer.pixelEdges(a[0], a[1], Int(a[2]), Int(a[3]), a[4], a[5], a[6], a[7]), G.nums(c["out"]), "edges \(i)")
        }
        for c in G.list(data["starts"]) {
            let parts = G.list(c["parts"]).map { (x: G.num($0["x"]), width: G.num($0["width"])) }
            let (starts, grown) = Renderer.drawnStarts(parts, G.nums(c["drawn"]))
            XCTAssertEqual(starts, G.nums(c["starts"]))
            XCTAssertEqual(grown, G.num(c["grown"]))
        }
        for c in G.list(data["bytes"]).map(G.list) { XCTAssertEqual(Renderer.formatBytes(G.num(c[0])), G.text(c[1])) }
        XCTAssertEqual(Renderer.formatBytes(.nan), "0 B")
        for c in G.list(data["cuts"]).map(G.list) {
            XCTAssertEqual(Renderer.ellipsize(G.text(c[0]), G.num(c[1])) { TestSupport.fixedMeasurer($0, .sans) }, G.text(c[2]))
        }
        for c in G.list(data["levels"]) {
            let (w, h) = (G.num(c["w"]), G.num(c["h"]))
            let want = c["want"] == .null ? nil : WantedSize(width: G.num(c["want"]?["width"]), height: G.num(c["want"]?["height"]))
            let k = ImageCache.levelFor(w, h, want)
            XCTAssertEqual(k, Int(G.num(c["k"])))
            let size = ImageCache.levelSize(w, h, k)
            XCTAssertEqual([size.width, size.height], [G.num(c["size"]?["width"]), G.num(c["size"]?["height"])])
        }
        for c in G.list(data["boxes"]).map(G.list) {
            let a = G.nums(c[0])
            XCTAssertEqual(PathBuilder.viewBox(a[0], a[1], a[2]), box(c[1]))
        }
    }

    func testPaper() throws {
        TextMetrics.setMeasurer(TestSupport.fixedMeasurer)
        defer { TextMetrics.setMeasurer(nil) }
        let cases = G.list(try Fixtures.json("render-pure")["pages"])
        XCTAssertEqual(cases.count, 60)
        var seen: Set<String> = []
        for (i, c) in cases.enumerated() {
            let pages = Serialize.sanitizeElements(c["els"])
            let el = try XCTUnwrap(Serialize.sanitizeElements(.array([c["el"]!])).first)
            let bounds = Elements.renderBounds(el)
            let known = G.rect(c["bounds"])
            XCTAssert(same([bounds.x, bounds.y, bounds.w, bounds.h], [known.x, known.y, known.w, known.h]), "bounds \(i)")
            let under: JSONValue
            switch Paper.paperUnder(el, pages) {
            case nil: under = .null
            case .whole?: under = "whole"
            case .partly(let touched)?: under = .array(touched.map { .string($0.id) })
            }
            XCTAssertEqual(under, c["under"], "under \(i)")
            seen.insert(under == .null ? "off" : under == "whole" ? "whole" : "partly")
            let list = G.bool(c["list"]) ? [el] + pages : pages + [el]
            XCTAssertEqual(Paper.themeOnPaper(el, list, .dark).rawValue, G.text(c["theme"]), "theme \(i)")
        }
        XCTAssertEqual(seen, ["off", "whole", "partly"])
    }

    func testPdfGeometry() throws {
        let data = try Fixtures.json("render-pdf")
        func unit(_ v: JSONValue?) -> UnitRect { UnitRect(u0: G.num(v?["u0"]), v0: G.num(v?["v0"]), u1: G.num(v?["u1"]), v1: G.num(v?["v1"])) }
        func list(_ r: UnitRect) -> [Double] { [r.u0, r.v0, r.u1, r.v1] }
        func page(_ v: JSONValue?) -> PageSize { PageSize(width: G.num(v?["width"]), height: G.num(v?["height"])) }
        func pdfBox(_ v: JSONValue?) -> PdfGeometry.PdfBox {
            .init(x: G.num(v?["x"]), y: G.num(v?["y"]), width: G.num(v?["width"]), height: G.num(v?["height"]))
        }
        for (i, c) in G.list(data["plans"]).enumerated() {
            let size = page(c["page"])
            let want = G.nums(c["want"])
            let scale = PdfGeometry.wantedScale(size, want[0], want[1])
            XCTAssert(TestSupport.close(scale, G.num(c["scale"])))
            let plan = PdfGeometry.planPage(size, scale)
            let p = c["plan"]
            XCTAssert(same([plan.scale, plan.width, plan.height], [G.num(p?["scale"]), G.num(p?["width"]), G.num(p?["height"])]), "plan \(i)")
            XCTAssertEqual(plan.capped, G.bool(p?["capped"]))
            XCTAssert(TestSupport.close(PdfGeometry.regionScale(size, scale), G.num(c["regionScale"])))
            let visible = unit(c["visible"])
            let region = G.bool(c["margin"]) ? PdfGeometry.planRegion(size, scale, visible) : PdfGeometry.planRegion(size, scale, visible, 0, 1e6)
            let r = c["region"]
            XCTAssert(same(
                [region.scale, region.x, region.y, region.width, region.height] + list(region.part),
                [G.num(r?["scale"]), G.num(r?["x"]), G.num(r?["y"]), G.num(r?["width"]), G.num(r?["height"])] + list(unit(r))), "region \(i)")
            XCTAssertEqual(PdfGeometry.covers(visible, unit(c["other"])), G.bool(c["covers"]))
            XCTAssertEqual(PdfGeometry.unionUnit(visible, unit(c["other"])), unit(c["union"]))
        }
        for c in G.list(data["good"]).map(G.list) { XCTAssertEqual(PdfGeometry.scaleIsGood(G.num(c[0]), G.num(c[1])), G.bool(c[2])) }
        for (i, c) in G.list(data["seen"]).enumerated() {
            let e = c["el"]
            let out = PdfGeometry.visibleUnitRect(
                cx: G.num(e?["cx"]), cy: G.num(e?["cy"]), cos: G.num(e?["cos"]), sin: G.num(e?["sin"]), w: G.num(e?["w"]), h: G.num(e?["h"]),
                Viewport(w: 1000, h: 750))
            XCTAssert(same(out.map(list) ?? [], c["out"] == .null ? [] : list(unit(c["out"]))), "seen \(i)")
        }
        for c in G.list(data["stacks"]) {
            let stack = PdfGeometry.stackPages(G.list(c["sizes"]).map(page), 24)
            XCTAssertEqual(stack.rects.count, G.list(c["rects"]).count)
            for (a, b) in zip(stack.rects, G.list(c["rects"]).map(G.rect)) { XCTAssert(same([a.x, a.y, a.w, a.h], [b.x, b.y, b.w, b.h])) }
            XCTAssert(same([stack.w, stack.h], [G.num(c["w"]), G.num(c["h"])]))
        }
        for (i, c) in G.list(data["stamps"]).enumerated() {
            let visible = PdfGeometry.visibleBox(pdfBox(c["crop"]), pdfBox(c["media"]))
            let v = pdfBox(c["visible"])
            XCTAssert(same([visible.x, visible.y, visible.width, visible.height], [v.x, v.y, v.width, v.height]), "box \(i)")
            XCTAssertEqual(PdfGeometry.normalizeRotation(G.num(c["rotation"])), Int(G.num(c["turn"])))
            let s = PdfGeometry.stampPlacement(visible, G.num(c["rotation"]), unit(c["part"]))
            let w = c["stamp"]
            XCTAssert(same([s.x, s.y, s.width, s.height], [G.num(w?["x"]), G.num(w?["y"]), G.num(w?["width"]), G.num(w?["height"])]), "stamp \(i)")
            XCTAssertEqual(Double(s.rotate), G.num(w?["rotate"]))
        }
    }
}
