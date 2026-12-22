import Foundation

/// The picture of a solve as layout needs it: its pixel size and the world rectangle it covers.
struct SolvePicture: Equatable, Sendable {
    var width: Double
    var height: Double
    var rect: Rect
}

/// src/solve/vision.ts: pixel positions in the captured picture: what size the model sees it at, and how a
/// position it gives maps back onto the board.
///
/// The API resizes an image that is over its model's limits before the model sees it, and positions the model
/// gives are pixels of THAT image:
///   tier             models                 long edge   visual tokens
///   high-resolution  Claude 4.7 and later   2576 px     4784
///   standard         every other model      1568 px     1568
/// An image costs ceil(w / 28) * ceil(h / 28) visual tokens.
enum SolveVision {
    struct Limits: Equatable, Sendable {
        let maxEdge: Double
        let maxTokens: Double
    }
    struct Size: Equatable, Sendable {
        var width: Double
        var height: Double
        init(width: Double, height: Double) { self.width = width; self.height = height }
    }

    static let highResLimits = Limits(maxEdge: 2576, maxTokens: 4784)
    static let standardLimits = Limits(maxEdge: 1568, maxTokens: 1568)

    private static let reModel = SolveText.regex(#"^claude-(?:opus|sonnet|haiku|fable)-([0-9]+)(?:-([0-9]{1,2}))?(?:-|\z)"#)

    /// Claude 4.7 and later get the high-resolution limits; an id this does not recognise gets the standard ones.
    static func visionLimits(_ model: String) -> Limits {
        let ns = model as NSString
        guard let m = reModel.firstMatch(in: model, range: NSRange(location: 0, length: ns.length)) else { return standardLimits }
        let major = Double(Expr.group(m, 1, ns) ?? "") ?? 0
        // A date suffix (claude-sonnet-4-20250514) is not a minor version.
        let minor = Expr.group(m, 2, ns).flatMap(Double.init) ?? 0
        return major > 4 || (major == 4 && minor >= 7) ? highResLimits : standardLimits
    }

    private static func fits(_ w: Double, _ h: Double, _ limits: Limits) -> Bool {
        let across = (w / 28).rounded(.up)
        let down = (h / 28).rounded(.up)
        return across * 28 <= limits.maxEdge && down * 28 <= limits.maxEdge && across * down <= limits.maxTokens
    }

    /// The size the API resizes a `width` x `height` image to (before padding): the largest aspect-preserving size
    /// that fits both limits; the image itself when it fits already.
    static func resizedImageSize(_ width: Double, _ height: Double, _ limits: Limits) -> Size {
        let w0 = SolveText.max(1, Geometry.jsRound(width))
        let h0 = SolveText.max(1, Geometry.jsRound(height))
        guard w0.isFinite, h0.isFinite else { return Size(width: w0, height: h0) }
        if fits(w0, h0, limits) { return Size(width: w0, height: h0) }
        if h0 > w0 {
            let t = resizedImageSize(h0, w0, limits)
            return Size(width: t.height, height: t.width)
        }
        let aspect = w0 / h0
        // The API rounds as Python does: halves go to the even neighbour.
        func across(_ w: Double) -> Double { Swift.max((w / aspect).rounded(.toNearestOrEven), 1) }
        var lo = 1.0
        var hi = w0
        while lo + 1 < hi {
            let mid = ((lo + hi) / 2).rounded(.down)
            if fits(mid, across(mid), limits) { lo = mid } else { hi = mid }
        }
        return Size(width: lo, height: across(lo))
    }

    /// The size the model sees a sent `width` x `height` picture at.
    static func modelImageSize(_ width: Double, _ height: Double, _ model: String) -> Size {
        resizedImageSize(width, height, visionLimits(model))
    }

    /// A position the model gave (pixels of the image as it saw it, `seen`) as a position in the sent image
    /// (`sent`): clamped into the seen image, then scaled.
    static func toSentPixels(_ p: Point, _ seen: Size, _ sent: Size) -> Point {
        let x = Swift.max(0, Swift.min(seen.width, p.x.isFinite ? p.x : 0))
        let y = Swift.max(0, Swift.min(seen.height, p.y.isFinite ? p.y : 0))
        return Point(x * sent.width / seen.width, y * sent.height / seen.height)
    }

    /// A usable picture (positive sizes, finite rect), else nil.
    static func solvePicture(_ width: Double, _ height: Double, _ rect: Rect?) -> SolvePicture? {
        guard let rect, width > 0, height > 0, SolveText.isFinite(rect), rect.w > 0, rect.h > 0 else { return nil }
        return SolvePicture(width: width, height: height, rect: rect)
    }

    /// Pixel (px, py) of the sent picture as a world point (clamped into the picture).
    static func pictureToWorld(_ picture: SolvePicture, _ px: Double, _ py: Double) -> Point {
        let u = Swift.max(0, Swift.min(picture.width, px.isFinite ? px : 0))
        let v = Swift.max(0, Swift.min(picture.height, py.isFinite ? py : 0))
        return Point(picture.rect.x + u * picture.rect.w / picture.width, picture.rect.y + v * picture.rect.h / picture.height)
    }
}
