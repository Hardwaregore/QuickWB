import XCTest
@testable import QuickWB

final class StrokeWidthsTests: XCTestCase {
    func testSanitize() {
        XCTAssertEqual(StrokeWidths.sanitize([0.5, 1], 2), [0.5, 1])
        XCTAssertEqual(StrokeWidths.sanitize([0, 9], 2), [0.02, 4])
        XCTAssertNil(StrokeWidths.sanitize([0.5, 1], 3))
        XCTAssertNil(StrokeWidths.sanitize([0.5, .nan], 2))
        XCTAssertNil(StrokeWidths.sanitize([], 0))
        XCTAssertNil(StrokeWidths.sanitize(nil as [Double]?, 2))
        XCTAssertEqual(StrokeWidths.sanitize([-1, 1] as JSONValue, 2), [0.02, 1])
        for bad in ["x", [1, "2"], [1, nil], ["0": 1], nil] as [JSONValue] { XCTAssertNil(StrokeWidths.sanitize(bad, 2)) }
        XCTAssertEqual(StrokeWidths.stored([0.12349, 7, .nan, 0.0001]), [0.123, 4, 1, 0.02])
    }

    func testMaxFactor() {
        XCTAssertEqual(StrokeWidths.maxFactor(nil), 1)
        XCTAssertEqual(StrokeWidths.maxFactor([]), 1)
        XCTAssertEqual(StrokeWidths.maxFactor([0.2, 0.5, 0.1]), 0.5)
    }

    func testSimplifyKeepsWhatShows() {
        // A straight line whose width swells in the middle: the centre line alone would drop everything.
        let points = (0...20).map { Point(Double($0) * 5, 0) }
        let widths = (0...20).map { 1 + sin(Double($0) / 20 * .pi) }
        let out = StrokeWidths.simplify(points: points, widths: widths, tolerance: 0.5, strokeWidth: 20)
        XCTAssertEqual(out.points.first, points.first)
        XCTAssertEqual(out.points.last, points.last)
        XCTAssertGreaterThan(out.points.count, 3)
        XCTAssertLessThan(out.points.count, 15)
        XCTAssertEqual(out.points.count, out.widths.count)
        // Hairline: the swelling does not show.
        XCTAssertEqual(StrokeWidths.simplify(points: points, widths: widths, tolerance: 0.5, strokeWidth: 0.4).points.count, 2)
        // Even widths: exactly the ordinary simplification.
        let wavy = (0...60).map { Point(Double($0), 6 * sin(Double($0) / 7)) }
        let even = StrokeWidths.simplify(points: wavy, widths: Array(repeating: 1, count: 61), tolerance: 0.4, strokeWidth: 9)
        XCTAssertEqual(even.points, Geometry.simplifyPoints(wavy, 0.4))
    }

    /// Whatever is dropped, the ink edge stays within the tolerance, at any scale.
    func testSimplifyNeverMovesTheEdgeByMore() {
        var random = StrokeRandom(seed: 7)
        for scale in [1, 1e-10, 1e10] {
            for _ in 0..<20 {
                var p = Point(0, 0)
                var points: [Point] = []
                var widths: [Double] = []
                for i in 0..<80 {
                    p = Point(p.x + random.next() * 6 * scale, p.y + (random.next() - 0.5) * 8 * scale)
                    points.append(p)
                    widths.append(StrokeWidths.round3(1 + 0.8 * sin(Double(i) / 6) + random.next() * 0.1))
                }
                let tolerance = 1.5 * scale
                let strokeWidth = 12 * scale
                let out = StrokeWidths.simplify(points: points, widths: widths, tolerance: tolerance, strokeWidth: strokeWidth)
                XCTAssertLessThan(out.points.count, 80)
                var k = 0
                for (i, q) in points.enumerated() {
                    if k + 1 < out.points.count, out.points[k + 1] == q { k += 1 }
                    guard k + 1 < out.points.count else { continue }
                    let (a, b) = (out.points[k], out.points[k + 1])
                    let off = Geometry.distanceToSegment(q, a, b)
                    let t = max(0, min(1, ((q.x - a.x) * (b.x - a.x) + (q.y - a.y) * (b.y - a.y)) / (pow(b.x - a.x, 2) + pow(b.y - a.y, 2))))
                    let w = out.widths[k] + t * (out.widths[k + 1] - out.widths[k])
                    XCTAssertLessThanOrEqual(off + abs(w - widths[i]) * strokeWidth / 2, tolerance * 1.0000001)
                }
            }
        }
    }

    func testSimplifyLeavesOddInputAlone() {
        let two = [Point(0, 0), Point(1, 1)]
        XCTAssertEqual(StrokeWidths.simplify(points: two, widths: [1, 2], tolerance: 9, strokeWidth: 1).points, two)
        let three = two + [Point(2, 2)]
        XCTAssertEqual(StrokeWidths.simplify(points: three, widths: [1, 1], tolerance: 9, strokeWidth: 1).points, three)
        XCTAssertEqual(StrokeWidths.simplify(points: three, widths: [1, 1, 1], tolerance: 0, strokeWidth: 1).points, three)
        // The pen stands still while the pressure goes up and down.
        let still = StrokeWidths.simplify(
            points: Array(repeating: Point(3, 3), count: 5), widths: [0.1, 0.6, 1, 0.5, 0.1], tolerance: 0.5, strokeWidth: 10)
        XCTAssertTrue(still.widths.contains(1))
    }

    /// A ring around the view, almost as thick as its radius: without a limit over 300 000 pieces, and with other sizes
    /// millions (tests/widths.test.ts has the same).
    func testAGiantStrokeIsNotHalvedForever() {
        func ring(_ n: Int, _ radius: Double) -> Int {
            let turns = (0..<n).map { Double($0) / Double(n) * 2 * Double.pi }
            return WidthOutline.flattenWidths(
                turns.map { 50 + radius * cos($0) }, turns.map { 50 + radius * sin($0) }, turns.map { _ in radius - 997 },
                Box(x0: -1000, y0: -1000, x1: 1000, y1: 1000)
            ).half.count
        }
        XCTAssertLessThan(ring(900, 1.68e9), 21_000)
        // A stroke of many points keeps them all.
        XCTAssertGreaterThanOrEqual(ring(30_000, 100), 30_000)
    }
}

private struct StrokeRandom {
    private var a: UInt32
    init(seed: UInt32) { a = seed }
    mutating func next() -> Double {
        a = a &+ 0x6d2b_79f5
        var t = a
        t = (t ^ (t >> 15)) &* (t | 1)
        t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
        return Double(t ^ (t >> 14)) / 4_294_967_296
    }
}
