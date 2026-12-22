import XCTest
@testable import QuickWB

final class HandlesTests: XCTestCase {
    override func setUp() { TextMetrics.setMeasurer(TestSupport.fixedMeasurer) }
    override func tearDown() { TextMetrics.setMeasurer(nil) }

    func testGolden() throws {
        typealias G = GeometryGolden
        func handle(_ v: JSONValue) -> Handle {
            Handle(id: HandleId(rawValue: G.text(v["id"]))!, x: G.num(v["x"]), y: G.num(v["y"]), cursor: CursorKind(rawValue: G.text(v["cursor"]))!)
        }
        try G.replay("handles") { name, a in
            switch name {
            case "selectionFrame": return Handles.selectionFrame(G.list(a[0]).map { G.element($0) }).map(G.json) ?? .null
            case "frameCorners": return G.json(Handles.frameCorners(G.frame(a[0])))
            case "frameAABB": return G.json(Handles.frameAABB(G.frame(a[0])))
            case "frameHandles": return .array(Handles.frameHandles(G.frame(a[0]), G.camera(a[1])).map(G.json))
            case "isSmallFrame": return .bool(Handles.isSmallFrame(G.frame(a[0]), G.camera(a[1])))
            case "lineHandles": return .array(Handles.lineHandles(G.element(a[0]), G.camera(a[1])).map(G.json))
            case "lineHandleRadius": return .number(Handles.lineHandleRadius(G.element(a[0]), G.camera(a[1])))
            case "hitHandle":
                let handles = G.list(a[0]).map(handle)
                let hit = a.count > 2 ? Handles.hitHandle(handles, G.point(a[1]), G.num(a[2])) : Handles.hitHandle(handles, G.point(a[1]))
                return hit.map(G.json) ?? .null
            case "cropHandles": return .array(Handles.cropHandles(G.rect(a[0]), G.camera(a[1])).map(G.json))
            case "resizeCrop": return G.json(Handles.resizeCrop(G.rect(a[0]), HandleId(rawValue: G.text(a[1]))!, G.point(a[2])))
            default: return nil
            }
        }
    }
}
