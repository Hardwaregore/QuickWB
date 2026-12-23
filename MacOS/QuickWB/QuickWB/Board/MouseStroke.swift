import Foundation

/// The points of a stroke drawn with a mouse, without its staircase.
///
/// The system tells where a mouse is in whole points, and up to a thousand times a second: a slanted line arrives as steps
/// of one point, close together, and drawn as they are they show. (A browser gets one position per frame, a pen reports
/// fractions.) Every point may move by about the half point that the rounding took from it, to where the line runs
/// smoothly: so the steps go, and corners and small writing stay. Points far apart hardly move, as the rounding does not
/// show in them.
///
/// Works while the stroke is drawn. The newest points still settle, by less than a point.
struct MouseStroke: Sendable {
    /// How far a point may move along each axis, screen points.
    private static let room = 0.6
    /// Closer than this the steps show in full; from `sparse` on not at all.
    private static let dense = 3.0
    private static let sparse = 12.0
    /// Reach of the first averaging, along the stroke.
    private static let sigma = 3.0
    /// Points that still settle, and how often with each new one and at the end.
    private static let window = 48
    private static let sweeps = 4
    private static let lastSweeps = 60

    /// Screen points per board unit when the stroke began: the smoothing works in screen points.
    private let zoom: Double
    private var raw: [Point] = []
    private var smooth: [Point] = []
    private var rooms: [Double] = []
    private var whole: [Bool] = []
    /// Length of the stroke up to each point.
    private var lengths: [Double] = []
    /// The points on the board.
    private(set) var points: [Point] = []

    init(zoom: Double) { self.zoom = zoom.isFinite && zoom > 0 ? zoom : 1 }

    /// `screen` tells whether the position was rounded.
    mutating func add(_ world: Point, screen: Point) {
        let p = Point(world.x * zoom, world.y * zoom)
        lengths.append(raw.last.map { lengths[lengths.count - 1] + Geometry.distance($0, p) } ?? 0)
        raw.append(p)
        smooth.append(p)
        rooms.append(0)
        whole.append(screen.x == screen.x.rounded() && screen.y == screen.y.rounded())
        points.append(world)
        let n = raw.count
        guard n > 2 else { return }
        rooms[n - 2] = room(n - 2)
        var i = n - 2
        let from = max(1, n - Self.window)
        while i >= from, lengths[n - 1] - lengths[i] < 3 * Self.sigma {
            smooth[i] = averaged(i)
            i -= 1
        }
        settle(Self.sweeps)
    }

    /// The stroke is complete.
    mutating func finish() { settle(Self.lastSweeps) }

    private func room(_ i: Int) -> Double {
        let gap = (lengths[i + 1] - lengths[i - 1]) / 2
        if gap >= Self.sparse { return 0 }
        return (whole[i] ? Self.room : Self.room / 2) * min(1, Self.dense / gap)
    }

    private func held(_ i: Int, _ to: Point) -> Point {
        let r = rooms[i]
        return Point(min(raw[i].x + r, max(raw[i].x - r, to.x)), min(raw[i].y + r, max(raw[i].y - r, to.y)))
    }

    /// The mean of the points around, less of them near the ends.
    private func averaged(_ i: Int) -> Point {
        let s = min(Self.sigma, lengths[i] / 2, (lengths[lengths.count - 1] - lengths[i]) / 2)
        guard s > 0.01 else { return raw[i] }
        var x = raw[i].x
        var y = raw[i].y
        var weight = 1.0
        for step in [-1, 1] {
            var j = i + step
            while j >= 0, j < raw.count {
                let d = abs(lengths[j] - lengths[i]) / s
                if d > 3 { break }
                let w = exp(-d * d / 2)
                x += w * raw[j].x
                y += w * raw[j].y
                weight += w
                j += step
            }
        }
        return held(i, Point(x / weight, y / weight))
    }

    /// Moves the newest points towards the least bent line.
    private mutating func settle(_ times: Int) {
        let n = raw.count
        guard n > 2 else { return }
        let from = max(1, n - Self.window)
        for _ in 0..<times {
            for i in from..<n - 1 {
                let a = smooth[i - 1]
                let b = smooth[i + 1]
                var to = Point((a.x + b.x) / 2, (a.y + b.y) / 2)
                if i > 1, i < n - 2 {
                    let before = smooth[i - 2]
                    let after = smooth[i + 2]
                    to = Point((4 * (a.x + b.x) - before.x - after.x) / 6, (4 * (a.y + b.y) - before.y - after.y) / 6)
                }
                smooth[i] = held(i, to)
            }
        }
        for i in from..<n - 1 where rooms[i] > 0 { points[i] = Point(smooth[i].x / zoom, smooth[i].y / zoom) }
    }
}
