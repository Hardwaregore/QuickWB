import CoreGraphics
import Foundation

/// A rectangle, in the coordinates of `m`, that drawing is limited to.
struct MathClip: Sendable, Equatable {
    let m: CGAffineTransform
    let rect: CGRect
}

/// 'currentColor' (= the element's ink) or another CSS colour; nil for none.
typealias MathPaint = String

/// SVG path data, parsed once. Shared by every formula that has the glyph.
final class MathOutline: @unchecked Sendable {
    let d: String
    let path: CGPath
    init(_ d: String) { self.d = d; path = SVGPathData.parse(d) }
}

/// One drawing step of a formula (src/math/svg.ts MathOp).
enum MathOp: Sendable {
    case path(PathOp)
    /// A character the TeX font does not have, drawn with a system font.
    case text(TextOp)

    struct PathOp: Sendable {
        let m: CGAffineTransform
        let clips: [MathClip]
        let outline: MathOutline
        let fill: MathPaint?
        let stroke: MathPaint?
        let strokeWidth: Double
        let dash: [Double]?
        let cap: CGLineCap

        var d: String { outline.d }
        var path: CGPath { outline.path }
    }

    struct TextOp: Sendable {
        let m: CGAffineTransform
        let clips: [MathClip]
        let text: String
        /// CSS font shorthand: "italic 700 884px serif".
        let font: String
        let fill: MathPaint?
    }

    var m: CGAffineTransform {
        switch self {
        case .path(let op): return op.m
        case .text(let op): return op.m
        }
    }
    var clips: [MathClip] {
        switch self {
        case .path(let op): return op.clips
        case .text(let op): return op.clips
        }
    }
    var fill: MathPaint? {
        switch self {
        case .path(let op): return op.fill
        case .text(let op): return op.fill
        }
    }
}

/// A compiled formula: a flat list of paths. Units are MathJax's (1000 per em), y pointing down, origin at the
/// left end of the formula's baseline. A class, so that it can be a cache key by identity.
final class MathGraphic: Sendable {
    let width: Double
    let ascent: Double
    let descent: Double
    let ops: [MathOp]

    init(width: Double, ascent: Double, descent: Double, ops: [MathOp]) {
        self.width = width; self.ascent = ascent; self.descent = descent; self.ops = ops
    }
}

extension MathGraphic {
    /// From the JSON of the web app's compiler (Resources/mathjax-bundle.js). nil when it is not one.
    /// `outline` parses path data (the engine shares glyphs between formulas).
    static func decode(_ v: JSONValue, outline: (String) -> MathOutline = { MathOutline($0) }) -> MathGraphic? {
        guard let width = v["width"]?.doubleValue, let ascent = v["ascent"]?.doubleValue, let descent = v["descent"]?.doubleValue,
            let list = v["ops"]?.arrayValue
        else { return nil }
        var ops: [MathOp] = []
        ops.reserveCapacity(list.count)
        for item in list {
            guard let m = matrix(item["m"]) else { return nil }
            var clips: [MathClip] = []
            for c in item["clips"]?.arrayValue ?? [] {
                guard let cm = matrix(c["m"]), let x = c["x"]?.doubleValue, let y = c["y"]?.doubleValue, let w = c["w"]?.doubleValue,
                    let h = c["h"]?.doubleValue
                else { return nil }
                clips.append(MathClip(m: cm, rect: CGRect(x: x, y: y, width: w, height: h)))
            }
            let fill = item["fill"]?.stringValue
            switch item["type"]?.stringValue {
            case "path":
                guard let d = item["d"]?.stringValue else { return nil }
                let cap: CGLineCap
                switch item["cap"]?.stringValue {
                case "round": cap = .round
                case "square": cap = .square
                default: cap = .butt
                }
                ops.append(.path(MathOp.PathOp(
                    m: m, clips: clips, outline: outline(d), fill: fill, stroke: item["stroke"]?.stringValue,
                    strokeWidth: item["strokeWidth"]?.doubleValue ?? 0, dash: item["dash"]?.arrayValue?.compactMap(\.doubleValue), cap: cap)))
            case "text":
                guard let text = item["text"]?.stringValue, let font = item["font"]?.stringValue else { return nil }
                ops.append(.text(MathOp.TextOp(m: m, clips: clips, text: text, font: font, fill: fill)))
            default: return nil
            }
        }
        return MathGraphic(width: width, ascent: ascent, descent: descent, ops: ops)
    }

    /// Canvas order [a, b, c, d, e, f] is CoreGraphics' too.
    private static func matrix(_ v: JSONValue?) -> CGAffineTransform? {
        guard let n = v?.arrayValue?.compactMap(\.doubleValue), n.count == 6 else { return nil }
        return CGAffineTransform(a: n[0], b: n[1], c: n[2], d: n[3], tx: n[4], ty: n[5])
    }
}

/// SVG path data ("M10 20L30 40Q…Z") as a CGPath, what `new Path2D(d)` does: broken data gives the part before the error.
enum SVGPathData {
    static func parse(_ d: String) -> CGPath {
        var d = d
        let path = CGMutablePath()
        d.withUTF8 { bytes in
            var p = Reader(bytes: bytes)
            p.run(into: path)
        }
        return path.copy() ?? path
    }

    private struct Reader {
        let bytes: UnsafeBufferPointer<UInt8>
        var i = 0

        init(bytes: UnsafeBufferPointer<UInt8>) { self.bytes = bytes }

        mutating func skip() {
            while i < bytes.count, bytes[i] == 0x20 || bytes[i] == 0x2C || (bytes[i] >= 0x09 && bytes[i] <= 0x0D) { i += 1 }
        }

        mutating func number() -> Double? {
            skip()
            let start = i
            var j = i
            if j < bytes.count, bytes[j] == 0x2D || bytes[j] == 0x2B { j += 1 }
            var digits = 0
            var whole = 0.0
            while j < bytes.count, bytes[j] >= 0x30, bytes[j] <= 0x39 { whole = whole * 10 + Double(bytes[j] - 0x30); j += 1; digits += 1 }
            var simple = digits <= 15
            if j < bytes.count, bytes[j] == 0x2E {
                simple = false
                j += 1
                while j < bytes.count, bytes[j] >= 0x30, bytes[j] <= 0x39 { j += 1; digits += 1 }
            }
            guard digits > 0 else { return nil }
            if j < bytes.count, bytes[j] == 0x65 || bytes[j] == 0x45 {
                var k = j + 1
                if k < bytes.count, bytes[k] == 0x2D || bytes[k] == 0x2B { k += 1 }
                if k < bytes.count, bytes[k] >= 0x30, bytes[k] <= 0x39 {
                    simple = false
                    while k < bytes.count, bytes[k] >= 0x30, bytes[k] <= 0x39 { k += 1 }
                    j = k
                }
            }
            i = j
            if simple { return bytes[start] == 0x2D ? -whole : whole }
            let v = Double(String(decoding: UnsafeBufferPointer(rebasing: bytes[start..<j]), as: UTF8.self))
            return v.flatMap { $0.isFinite ? $0 : nil }
        }

        mutating func flag() -> Bool? {
            skip()
            guard i < bytes.count, bytes[i] == 0x30 || bytes[i] == 0x31 else { return nil }
            defer { i += 1 }
            return bytes[i] == 0x31
        }

        mutating func numbers(_ n: Int) -> [Double]? {
            var out: [Double] = []
            for _ in 0..<n {
                guard let v = number() else { return nil }
                out.append(v)
            }
            return out
        }

        mutating func run(into path: CGMutablePath) {
            var at = CGPoint.zero, start = CGPoint.zero
            var control: CGPoint? // of the previous C/S (cubic) or Q/T (quadratic)
            var wasCubic = false
            var command: UInt8 = 0
            var open = false // a subpath has begun since the last Z
            while true {
                skip()
                guard i < bytes.count else { return }
                let b = bytes[i]
                if (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) {
                    command = b
                    i += 1
                } else if command == 0 || command == 0x5A || command == 0x7A {
                    return // numbers without a command
                } else if command == 0x4D { // further pairs of a move are lines
                    command = 0x4C
                } else if command == 0x6D {
                    command = 0x6C
                }
                let relative = command >= 0x61
                let kind = relative ? command - 0x20 : command
                if path.isEmpty && kind != 0x4D { return }
                func point(_ x: Double, _ y: Double) -> CGPoint { relative ? CGPoint(x: at.x + x, y: at.y + y) : CGPoint(x: x, y: y) }
                func begin() {
                    if !open { path.move(to: start); open = true }
                }
                var next: CGPoint? = nil
                switch kind {
                case 0x4D: // M
                    guard let n = numbers(2) else { return }
                    at = point(n[0], n[1])
                    start = at
                    path.move(to: at)
                    open = true
                case 0x4C: // L
                    guard let n = numbers(2) else { return }
                    begin()
                    at = point(n[0], n[1])
                    path.addLine(to: at)
                case 0x48: // H
                    guard let x = number() else { return }
                    begin()
                    at = CGPoint(x: relative ? at.x + x : x, y: at.y)
                    path.addLine(to: at)
                case 0x56: // V
                    guard let y = number() else { return }
                    begin()
                    at = CGPoint(x: at.x, y: relative ? at.y + y : y)
                    path.addLine(to: at)
                case 0x51: // Q
                    guard let n = numbers(4) else { return }
                    begin()
                    let c = point(n[0], n[1])
                    at = point(n[2], n[3])
                    path.addQuadCurve(to: at, control: c)
                    next = c
                    wasCubic = false
                case 0x54: // T
                    guard let n = numbers(2) else { return }
                    begin()
                    let c = !wasCubic ? control.map { CGPoint(x: 2 * at.x - $0.x, y: 2 * at.y - $0.y) } ?? at : at
                    at = point(n[0], n[1])
                    path.addQuadCurve(to: at, control: c)
                    next = c
                    wasCubic = false
                case 0x43: // C
                    guard let n = numbers(6) else { return }
                    begin()
                    let c1 = point(n[0], n[1]), c2 = point(n[2], n[3])
                    at = point(n[4], n[5])
                    path.addCurve(to: at, control1: c1, control2: c2)
                    next = c2
                    wasCubic = true
                case 0x53: // S
                    guard let n = numbers(4) else { return }
                    begin()
                    let c1 = wasCubic ? control.map { CGPoint(x: 2 * at.x - $0.x, y: 2 * at.y - $0.y) } ?? at : at
                    let c2 = point(n[0], n[1])
                    at = point(n[2], n[3])
                    path.addCurve(to: at, control1: c1, control2: c2)
                    next = c2
                    wasCubic = true
                case 0x41: // A
                    guard let r = numbers(3), let large = flag(), let sweep = flag(), let n = numbers(2) else { return }
                    begin()
                    let to = point(n[0], n[1])
                    SVGPathData.arc(path, from: at, to: to, rx: r[0], ry: r[1], degrees: r[2], large: large, sweep: sweep)
                    at = to
                case 0x5A: // Z
                    if open { path.closeSubpath() }
                    at = start
                    open = false
                default: return
                }
                control = next
            }
        }
    }

    /// The SVG arc command (SVG 1.1, F.6.5) as cubic curves.
    private static func arc(
        _ path: CGMutablePath, from p0: CGPoint, to p1: CGPoint, rx: Double, ry: Double, degrees: Double, large: Bool, sweep: Bool
    ) {
        var rx = abs(rx), ry = abs(ry)
        if p0 == p1 { return }
        guard rx > 0, ry > 0 else { return path.addLine(to: p1) }
        let phi = degrees * .pi / 180
        let (cosPhi, sinPhi) = (cos(phi), sin(phi))
        let dx = Double(p0.x - p1.x) / 2, dy = Double(p0.y - p1.y) / 2
        let x1 = cosPhi * dx + sinPhi * dy, y1 = -sinPhi * dx + cosPhi * dy
        let lambda = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry)
        if lambda > 1 { rx *= lambda.squareRoot(); ry *= lambda.squareRoot() }
        let den = rx * rx * y1 * y1 + ry * ry * x1 * x1
        let k = (max(0, rx * rx * ry * ry - den) / den).squareRoot() * (large == sweep ? -1 : 1)
        let cx1 = k * rx * y1 / ry, cy1 = -k * ry * x1 / rx
        let cx = cosPhi * cx1 - sinPhi * cy1 + Double(p0.x + p1.x) / 2, cy = sinPhi * cx1 + cosPhi * cy1 + Double(p0.y + p1.y) / 2
        let a0 = atan2((y1 - cy1) / ry, (x1 - cx1) / rx)
        var sweepAngle = atan2((-y1 - cy1) / ry, (-x1 - cx1) / rx) - a0
        if sweep, sweepAngle < 0 { sweepAngle += 2 * .pi }
        if !sweep, sweepAngle > 0 { sweepAngle -= 2 * .pi }
        // Radii whose squares overflow leave no centre and no angle.
        guard sweepAngle.isFinite, cx.isFinite, cy.isFinite else { return path.addLine(to: p1) }
        let n = max(1, Int((abs(sweepAngle) / (.pi / 2)).rounded(.up)))
        let step = sweepAngle / Double(n)
        let h = 4 / 3 * tan(step / 4)
        func at(_ x: Double, _ y: Double) -> CGPoint {
            CGPoint(x: cx + cosPhi * rx * x - sinPhi * ry * y, y: cy + sinPhi * rx * x + cosPhi * ry * y)
        }
        for s in 0..<n {
            let a = a0 + Double(s) * step, b = a + step
            path.addCurve(
                to: s == n - 1 ? p1 : at(cos(b), sin(b)), control1: at(cos(a) - h * sin(a), sin(a) + h * cos(a)),
                control2: at(cos(b) + h * sin(b), sin(b) - h * cos(b)))
        }
    }
}
