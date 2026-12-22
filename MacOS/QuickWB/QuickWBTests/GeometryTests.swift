import XCTest
@testable import QuickWB

final class GeometryTests: XCTestCase {
    func testGolden() throws {
        typealias G = GeometryGolden
        try G.replay("geometry") { name, a in
            func n(_ i: Int) -> Double { G.num(a[i]) }
            func p(_ i: Int) -> Point { G.point(a[i]) }
            func r(_ i: Int) -> Rect { G.rect(a[i]) }
            func sized(_ v: JSONValue) -> WBElement {
                WBElement(ElementData(
                    id: "e", x: 0, y: 0, w: G.num(v["w"]), h: G.num(v["h"]), style: self.fullStyle(v["style"]),
                    content: .shape(ShapeKind(rawValue: G.text(v["type"]))!, text: "x")))
            }
            switch name {
            case "rectFromPoints": return G.json(Geometry.rectFromPoints(p(0), p(1)))
            case "boundsOfPoints": return Geometry.boundsOfPoints(G.points(a[0])).map(G.json) ?? .null
            case "boundsOfFlat": return Geometry.boundsOfFlat(G.nums(a[0])).map(G.json) ?? .null
            case "unionRects": return G.json(Geometry.unionRects(r(0), r(1)))
            case "expandRect": return G.json(Geometry.expandRect(r(0), n(1)))
            case "rectsIntersect": return .bool(Geometry.rectsIntersect(r(0), r(1)))
            case "rectContainsRect": return .bool(Geometry.rectContainsRect(r(0), r(1)))
            case "rectContainsPoint": return .bool(Geometry.rectContainsPoint(r(0), p(1)))
            case "rectCenter": return G.json(Geometry.rectCenter(r(0)))
            case "rotatePoint": return G.json(Geometry.rotatePoint(p(0), p(1), n(2)))
            case "distance": return .number(Geometry.distance(p(0), p(1)))
            case "distanceToSegment": return .number(Geometry.distanceToSegment(p(0), p(1), p(2)))
            case "segmentsIntersect": return .bool(Geometry.segmentsIntersect(p(0), p(1), p(2), p(3)))
            case "segmentIntersectsRect": return .bool(Geometry.segmentIntersectsRect(p(0), p(1), r(2)))
            case "pointInPolygon": return .bool(Geometry.pointInPolygon(p(0), G.points(a[1])))
            case "ellipseLevel": return .number(Geometry.ellipseLevel(p(0), n(1), n(2)))
            case "distanceToEllipse": return .number(Geometry.distanceToEllipse(p(0), n(1), n(2)))
            case "segmentEllipseDistance": return .number(Geometry.segmentEllipseDistance(p(0), p(1), n(2), n(3), G.bool(a[4])))
            case "simplifyPoints": return G.json(Geometry.simplifyPoints(G.points(a[0]), n(1)))
            case "normalizeAngle": return .number(Geometry.normalizeAngle(n(0)))
            case "snapAngle": return .number(Geometry.snapAngle(n(0), n(1)))
            case "curveThroughPoint": return G.json(Geometry.curveThroughPoint(p(0), p(1), p(2), n(3)))
            case "curveControlPoint": return G.json(Geometry.curveControlPoint(p(0), p(1), p(2)))
            case "flatToPoints": return G.json(Geometry.flatToPoints(G.nums(a[0])))
            case "pointsToFlat": return G.json(Geometry.pointsToFlat(G.points(a[0])))

            case "clampZoom": return .number(CameraMath.clampZoom(n(0)))
            case "worldToScreen": return G.json(CameraMath.worldToScreen(G.camera(a[0]), p(1)))
            case "screenToWorld": return G.json(CameraMath.screenToWorld(G.camera(a[0]), p(1)))
            case "worldRectToScreen": return G.json(CameraMath.worldRectToScreen(G.camera(a[0]), r(1)))
            case "visibleWorldRect": return G.json(CameraMath.visibleWorldRect(G.camera(a[0]), G.viewport(a[1])))
            case "panBy": return G.json(CameraMath.panBy(G.camera(a[0]), n(1), n(2)))
            case "zoomAt": return G.json(CameraMath.zoomAt(G.camera(a[0]), p(1), n(2)))
            case "fitRect":
                return G.json(CameraMath.fitRect(
                    r(0), G.viewport(a[1]), n(2), maxZoom: G.optional(a[3]["maxZoom"]), fallbackZoom: G.optional(a[3]["fallbackZoom"])))
            case "stepZoom": return .number(CameraMath.stepZoom(n(0), Int(n(1))))
            case "formatZoom": return .string(CameraMath.formatZoom(n(0)))

            case "cornerRadiusValue": return Corners.cornerRadiusValue(n(0)).map(JSONValue.number) ?? .null
            case "takesCornerRadius":
                let type = G.text(a[0])
                XCTAssertEqual(Corners.takesCornerRadius(ElementType(rawValue: type)!), Corners.takesCornerRadius(type))
                return .bool(Corners.takesCornerRadius(type))
            case "defaultCornerShare": return .number(Corners.defaultCornerShare(ShapeKind(rawValue: G.text(a[0]))!))
            case "boxCornerRadius":
                return .number(Corners.boxCornerRadius(ShapeKind(rawValue: G.text(a[0]))!, n(1), n(2), self.fullStyle(a[3])))
            case "cornerShare": return .number(Corners.cornerShare(sized(a[0])))
            case "labelInset": return .number(Corners.labelInset(sized(a[0])))
            case "diamondFillets":
                guard let f = Corners.diamondFillets(n(0), n(1), n(2)) else { return .null }
                return .array(f.map { ["cx": .number($0.cx), "cy": .number($0.cy), "r": .number($0.r), "from": .number($0.from), "to": .number($0.to)] })
            default: return nil
            }
        }
    }

    private func fullStyle(_ v: JSONValue?) -> Style { GeometryGolden.style(v) }

    func testJSRound() {
        for (v, want) in [(0.5, 1.0), (1.5, 2), (2.5, 3), (-0.5, 0), (-1.5, -1), (-2.5, -2), (0.49999999999999994, 0), (4503599627370497.5, 4503599627370498), (1e300, 1e300), (.infinity, .infinity)] {
            XCTAssertEqual(Geometry.jsRound(v), want)
        }
        XCTAssertTrue(Geometry.jsRound(.nan).isNaN)
    }

    func testStepZoomIsMonotonicAndReversible() {
        var z = Constants.minZoom
        var count = 0
        while z < Constants.maxZoom && count < 400 {
            let next = CameraMath.stepZoom(z, 1)
            XCTAssertGreaterThan(next, z)
            if next < Constants.maxZoom && z > Constants.minZoom * 1.3 {
                XCTAssertTrue(TestSupport.close(CameraMath.stepZoom(next, -1), z, 1e-6))
            }
            z = next
            count += 1
        }
        XCTAssertEqual(z, Constants.maxZoom)
    }

    func testWorldScreenRoundTripAtExtremeZooms() {
        for z in [1e-12, 1e-6, 1, 1e6, 1e12] {
            let cam = Camera(x: 3 / z, y: -7 / z, z: z)
            let p = CameraMath.worldToScreen(cam, CameraMath.screenToWorld(cam, Point(123, 456)))
            XCTAssertEqual(p.x, 123, accuracy: 1e-9)
            XCTAssertEqual(p.y, 456, accuracy: 1e-9)
        }
    }
}
