import Foundation

/// How a pen's pressure and tilt become the width of a stroke. The factors are of the chosen stroke width.
struct PenModel: Equatable, Sendable {
    static let minRange = 0.05...0.9
    static let maxRange = 1.1...StrokeWidths.maxFactor

    /// Pressure changes the width.
    var pressure = true
    /// The pressure (0 ... 1) at which a stroke has exactly the chosen width. A Wacom pen reports about 0.3 to 0.5 when
    /// writing, under 0.2 for a light touch, and more than 0.8 only when pressed on purpose.
    var mid = 0.42
    /// Factor at no pressure and at full pressure.
    var minFactor = 0.3
    var maxFactor = 1.9
    /// A pen laid on its side draws broad strokes, like a pencil.
    var tilt = true
    /// 0 ... 1.
    var tiltStrength = 0.6

    /// From here on a lean counts as laying the pen down: most hands write at 25 to 45 degrees.
    static let leanFrom = 45.0 * Double.pi / 180
    /// The most a Wacom pen reports.
    static let leanFull = 60.0 * Double.pi / 180

    /// Factor for a pressure: from minFactor to maxFactor along a power curve through 1 at `mid`.
    func pressureFactor(_ p: Double) -> Double {
        guard pressure else { return 1 }
        let low = min(Self.minRange.upperBound, max(Self.minRange.lowerBound, minFactor))
        let high = min(Self.maxRange.upperBound, max(Self.maxRange.lowerBound, maxFactor))
        let mid = min(0.9, max(0.05, mid))
        let bend = log((1 - low) / (high - low)) / log(mid)
        return low + (high - low) * pow(min(1, max(0, p.isFinite ? p : 0)), bend)
    }

    /// How much longer than wide the mark of the pen is, by its lean.
    func breadth(_ lean: Double) -> Double {
        guard tilt, lean.isFinite else { return 1 }
        let t = min(1, max(0, (lean - Self.leanFrom) / (Self.leanFull - Self.leanFrom)))
        return 1 + 2.5 * min(1, max(0, tiltStrength)) * t * t * (3 - 2 * t)
    }

    /// Factor for a pen that leans towards `azimuth` and draws in `direction` (radians): the mark is an ellipse that lies
    /// along the lean, so a stroke across it is broad and a stroke along it is not.
    func tiltFactor(lean: Double, azimuth: Double, direction: Double?) -> Double {
        let k = breadth(lean)
        if k <= 1 { return 1 }
        // No direction yet: the same area as a round mark.
        guard let direction else { return k.squareRoot() }
        let a = direction - azimuth
        return hypot(cos(a), k * sin(a))
    }
}

/// The widths of a pen stroke while it is drawn. Positions are screen points; one width for every point that `add` kept.
///
/// The width at a point is an average over what the pen did shortly before and after it, so noise never shows and the
/// width does not lag behind the hand. Near the tip only the past is known: the last few widths of a running stroke
/// still settle.
struct PenStroke: Sendable {
    /// Points closer together than this are one.
    static let minStep = 0.75
    /// Reach of the averaging: time, and for slow strokes distance.
    private static let smoothTime = 0.011
    private static let smoothPx = 2.2
    /// A tablet tells the tilt in whole degrees, and they flicker. A hand turns a pen slowly: this much later nobody sees.
    private static let tiltTime = 0.04
    private static let window = 40

    let model: PenModel
    /// Stroke width on screen, points.
    let strokePx: Double
    /// Distance on each side from which the direction of the stroke is read. The edge of a broad stroke shows more of what
    /// is wrong with it.
    private let chord: Double

    private(set) var points: [Point] = []
    private(set) var widths: [Double] = []
    private var pressures: [Double] = []
    /// Lean and azimuth, without their flicker.
    private var pens: [PenReading] = []
    /// The lean so far, as a way on the tablet (tangents).
    private var leaning = Point(0, 0)
    private var leaned = false
    private var times: [Double] = []
    /// Length of the stroke up to each point.
    private var lengths: [Double] = []
    private var raw: [Double] = []
    /// The pen's last report: how long it has rested on the last point and how far it is from it.
    private var restedUntil = 0.0
    private var loose = 0.0
    /// Any pressure at all: a pen that never reports one draws even strokes.
    private(set) var felt = false

    init(_ model: PenModel, strokePx: Double) {
        self.model = model
        self.strokePx = strokePx
        chord = min(12, max(3, strokePx * 0.6))
    }

    /// Whether the widths say anything.
    var varies: Bool { (model.pressure && felt) || (model.tilt && leaned) }

    private mutating func steady(_ pen: PenReading, _ time: Double) -> PenReading {
        let lean = pen.lean.isFinite ? min(1.5, max(0, pen.lean)) : 0
        let azimuth = pen.azimuth.isFinite ? pen.azimuth : 0
        let to = Point(tan(lean) * cos(azimuth), tan(lean) * sin(azimuth))
        if points.isEmpty {
            leaning = to
        } else {
            let share = 1 - exp(-min(1, max(0.002, time - restedUntil)) / Self.tiltTime)
            leaning.x += (to.x - leaning.x) * share
            leaning.y += (to.y - leaning.y) * share
        }
        let far = hypot(leaning.x, leaning.y)
        return PenReading(pressure: pen.pressure, lean: atan(far), azimuth: far == 0 ? 0 : atan2(leaning.y, leaning.x))
    }

    /// True when the point was kept, false when it is part of the one before.
    @discardableResult mutating func add(_ screen: Point, _ pen: PenReading, _ time: Double) -> Bool {
        let p = pen.pressure.isFinite ? min(1, max(0, pen.pressure)) : 0
        if p > 0 { felt = true }
        let pen = steady(pen, time)
        if pen.lean > PenModel.leanFrom { leaned = true }
        restedUntil = max(restedUntil, time)
        loose = 0
        if let last = points.last {
            let step = Geometry.distance(screen, last)
            if step < Self.minStep {
                loose = step
                // The pen rests: the ink is what the firmest moment left. A pen that is lifted leaves no more.
                if p > pressures[pressures.count - 1] {
                    pressures[pressures.count - 1] = p
                    settle(from: points.count - 1)
                }
                return false
            }
            lengths.append(lengths[lengths.count - 1] + step)
            times.append(max(times[times.count - 1], time))
        } else {
            lengths.append(0)
            times.append(time)
        }
        points.append(screen)
        pressures.append(p)
        pens.append(pen)
        raw.append(1)
        widths.append(1)
        settle(from: points.count - 1)
        return true
    }

    /// Works out the widths again that what happened at `changed` and later has a say in.
    private mutating func settle(from changed: Int) {
        var first = changed
        // The direction at a point reads this far ahead.
        while first > 0, lengths[changed] - lengths[first - 1] <= chord + 1, changed - first < Self.window { first -= 1 }
        for i in first..<points.count { raw[i] = target(i) }
        var from = first
        while from > 0, first - from < Self.window, reach(from - 1, first) < 3 { from -= 1 }
        for i in from..<points.count { widths[i] = smoothed(i) }
    }

    private func target(_ i: Int) -> Double {
        let pen = pens[i]
        let pressure = felt ? model.pressureFactor(pressures[i]) : 1
        return StrokeWidths.clamp(pressure * model.tiltFactor(lean: pen.lean, azimuth: pen.azimuth, direction: direction(i)))
    }

    /// The way the stroke goes at a point, from a chord around it.
    private func direction(_ i: Int) -> Double? {
        var a = i
        var b = i
        while a > 0, lengths[i] - lengths[a] < chord { a -= 1 }
        while b < points.count - 1, lengths[b] - lengths[i] < chord { b += 1 }
        var from = points[a]
        var to = points[b]
        // A turn on the spot (hatching): the chord across it says nothing, the longer side does.
        if Geometry.distance(from, to) < 0.5 * (lengths[b] - lengths[a]) {
            if lengths[i] - lengths[a] >= lengths[b] - lengths[i] { to = points[i] } else { from = points[i] }
        }
        let dx = to.x - from.x
        let dy = to.y - from.y
        return dx == 0 && dy == 0 ? nil : atan2(dy, dx)
    }

    /// Distance between two points in units of the averaging.
    private func reach(_ a: Int, _ b: Int) -> Double {
        let time = abs(times[b] - times[a]) / Self.smoothTime
        let way = abs(lengths[b] - lengths[a]) / max(Self.smoothPx, strokePx * 0.35)
        return min(time, way)
    }

    private func smoothed(_ i: Int) -> Double {
        var sum = raw[i]
        var weight = 1.0
        for step in [-1, 1] {
            var j = i + step
            var left = Self.window
            while j >= 0, j < raw.count, left > 0 {
                let d = reach(i, j)
                if d >= 3 { break }
                let w = exp(-d * d / 2)
                sum += w * raw[j]
                weight += w
                j += step
                left -= 1
            }
        }
        return sum / weight
    }

    // MARK: Ends

    /// The widths of the running stroke, for the draft. Its start already has its taper.
    var drafted: [Double] { shaped(ended: false) }
    /// The widths of the finished stroke.
    var finished: [Double] { shaped(ended: true) }

    /// What a board keeps of the finished stroke; `world` are the board's points for those that `add` kept. Nothing moves by
    /// more than a fifth of a point, or small writing would twitch when the pen lifts (a broad stroke hides more, and loses
    /// the trembling of the hand with it). The points lie on a grid too fine to see: that takes half the length out of
    /// their numbers.
    func stored(_ world: [Point], zoom: Double, strokeWidth: Double) -> (points: [Point], widths: [Double]) {
        let kept = StrokeWidths.simplify(
            points: world, widths: finished, tolerance: min(0.4, max(0.2, 0.05 * strokePx)) / zoom, strokeWidth: strokeWidth, corners: true)
        let grid = exp2(log2(Self.gridPx / zoom).rounded(.down))
        guard grid.isFinite, grid > 0 else { return kept }
        return (kept.points.map { Point(($0.x / grid).rounded() * grid, ($0.y / grid).rounded() * grid) }, kept.widths)
    }
    private static let gridPx = 1.0 / 64

    private func shaped(ended: Bool) -> [Double] {
        guard let length = lengths.last else { return [] }
        let total = length + loose
        var out = widths
        // A dot has to be seen: it is at least as wide as the stroke, also when the pen slides a little on the glass. A short
        // tick is something between a dot and a stroke.
        let dot = max(6, strokePx * 0.75)
        if total < dot {
            let floor = min(1, 1.25 * (1 - total / dot))
            for i in out.indices { out[i] = max(out[i], floor) }
            return out
        }
        // Pressure alone gives a slow stroke its ends. A quick one touches down and lifts between two reports: it starts
        // and ends in a point all the same, over the way the pen went in the time that takes.
        taper(&out, Array(out.indices.prefix(Self.window)), since: times[0], total)
        if ended { taper(&out, out.indices.suffix(Self.window).reversed(), since: restedUntil, total) }
        return out
    }

    /// `since`: when the pen touched down or lifted.
    private func taper(_ out: inout [Double], _ order: [Int], since: Double, _ total: Double) {
        guard let first = order.first else { return }
        // Speed near this end, points per second. A pen that rests there is slow: its end is round.
        var far = first
        for i in order {
            far = i
            if abs(times[i] - since) >= 0.02 { break }
        }
        let time = abs(times[far] - since)
        guard time > 0.004 else { return }
        let speed = abs(lengths[far] - lengths[first]) / time
        let length = min((speed - 250) * 0.018, strokePx * 4.5, total * 0.35, 60)
        guard length > 1 else { return }
        for i in order {
            let t = abs(lengths[i] - lengths[first]) / length
            if t >= 1 { break }
            let ease = t * (2 - t)
            out[i] = min(out[i], out[i] * (0.4 + 0.6 * ease))
        }
    }
}
