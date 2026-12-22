import Foundation

/// Where floating cards leave room (src/ui/layout.ts). All values are screen points.
enum ScreenLayout {
    /// True when two rects overlap (touching edges do not count).
    static func rectsOverlap(_ a: Rect, _ b: Rect) -> Bool { a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h }

    /// The largest of the four strips of the viewport left free by `obstacle` (above, below, left of, right of it),
    /// each kept `margin` away from it. Without an obstacle in the viewport: all of it.
    static func largestFreeRect(_ viewport: Viewport, _ obstacle: Rect?, _ margin: Double = 0) -> Rect {
        let full = Rect(x: 0, y: 0, w: viewport.w, h: viewport.h)
        guard let obstacle, rectsOverlap(full, obstacle) else { return full }
        let top = obstacle.y - margin
        let bottom = obstacle.y + obstacle.h + margin
        let left = obstacle.x - margin
        let right = obstacle.x + obstacle.w + margin
        let strips = [
            Rect(x: 0, y: 0, w: viewport.w, h: top),
            Rect(x: 0, y: bottom, w: viewport.w, h: viewport.h - bottom),
            Rect(x: 0, y: 0, w: left, h: viewport.h),
            Rect(x: right, y: 0, w: viewport.w - right, h: viewport.h),
        ]
        func area(_ r: Rect) -> Double { max(0, r.w) * max(0, r.h) }
        var best = strips[0]
        for strip in strips where area(strip) > area(best) { best = strip }
        return Rect(x: best.x, y: best.y, w: max(0, best.w), h: max(0, best.h))
    }

    /// The camera that shows the world rect `rect` centred inside the screen area `area`, with `padding` of room around it.
    static func cameraFittingRect(_ rect: Rect, _ area: Rect, _ padding: Double) -> Camera {
        let cam = CameraMath.fitRect(rect, Viewport(w: max(1, area.w), h: max(1, area.h)), padding)
        return Camera(x: cam.x - area.x / cam.z, y: cam.y - area.y / cam.z, z: cam.z)
    }

    // MARK: the style panel beside the text being edited

    /// Room kept free around the text for the caret and the next characters.
    static let caretRoom = 12.0
    /// Between two cards.
    static let space = 8.0
    /// The card is never squeezed below this, even if it then covers some text.
    static let minCard = 120.0
    /// A card moved under the text is at least this tall, else the side that covers less wins.
    static let minCardBelow = 200.0

    struct CardPlace: Equatable, Sendable {
        var x: Double
        var y: Double
        var maxHeight: Double
    }

    /// Where the style panel goes (placeCard of src/ui/stylepanel.ts): at the left, unless it would cover the text
    /// being edited; then at the right, under Share; then below the text; then where it covers less.
    /// `top`: under the top cards; `bottomLeft` / `bottomRight`: where the card has to end at each side.
    static func placeCard(
        _ window: Viewport, card: Viewport, text: Rect?, gap: Double, top: Double, bottomLeft: Double, bottomRight: Double
    ) -> CardPlace {
        func room(_ from: Double, _ bottom: Double) -> Double { max(minCard, bottom - from) }
        let left = CardPlace(x: gap, y: top, maxHeight: room(top, bottomLeft))
        guard let text else { return left }
        func covering(_ place: CardPlace) -> Double {
            let w = min(text.x + text.w + caretRoom, place.x + card.w) - max(text.x - caretRoom, place.x)
            let h = min(text.y + text.h, place.y + min(card.h, place.maxHeight)) - max(text.y, place.y)
            return w > 0 && h > 0 ? w * h : 0
        }
        let onLeft = covering(left)
        if onLeft == 0 { return left }
        let right = CardPlace(x: window.w - gap - card.w, y: top, maxHeight: room(top, bottomRight))
        let onRight = covering(right)
        if onRight == 0 { return right }
        // Text across both sides: under it, if a usable card fits there.
        let below = text.y + text.h + space
        if bottomLeft - below >= minCardBelow { return CardPlace(x: gap, y: below, maxHeight: bottomLeft - below) }
        return onRight < onLeft ? right : left
    }
}

/// What the cards at the top of a board show at this width: the media queries of styles.css, home.css and
/// liveboard.css, worked out anew for a window whose traffic lights take the first 90 points.
struct ChromeRules: Equatable, Sendable {
    /// The board's name and the words of the save status (else only its dot).
    var showsName = true
    /// Room for the name.
    var nameWidth = 120.0
    /// "Share" beside its icon.
    var showsShareLabel = true
    /// The pictures of the other people on the board.
    var showsPeople = true
    /// The export bar: one row at the top, rows at the top, or a column at the right (short windows).
    var exportBar = ExportShape.row

    enum ExportShape: Sendable { case row, rows, column }

    init() {}

    /// `leading`: where the first card starts (WindowModel.leadingInset).
    init(width: Double, height: Double, leading: Double) {
        showsName = width - leading >= 970
        nameWidth = width >= 1440 ? 200 : 120
        showsShareLabel = width >= 880
        showsPeople = width >= 880
        // The row is up to 1030 wide, centred, and beside the traffic lights.
        exportBar = height < 500 ? .column : width - 2 * leading >= 1030 ? .row : .rows
    }
}
