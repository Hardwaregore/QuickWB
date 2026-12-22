import Foundation

/// src/render/paper.ts: a PDF page is white paper in either theme, so what lies over one is shown there in light-theme
/// colours, as the annotated PDF export draws it: the dark theme's near-white ink would be invisible on it.
enum Paper {
    static func isPaper(_ el: WBElement) -> Bool { el.page != nil }

    /// True when the world point is on the (possibly turned) page.
    private static func onPage(_ page: WBElement, _ x: Double, _ y: Double) -> Bool {
        let c = cos(page.rotation)
        let s = sin(page.rotation)
        let dx = x - (page.x + page.w / 2)
        let dy = y - (page.y + page.h / 2)
        return abs(dx * c + dy * s) <= page.w / 2 && abs(dy * c - dx * s) <= page.h / 2
    }

    private static func contains(_ page: WBElement, _ r: Rect) -> Bool {
        onPage(page, r.x, r.y) && onPage(page, r.x + r.w, r.y) && onPage(page, r.x + r.w, r.y + r.h) && onPage(page, r.x, r.y + r.h)
    }

    enum Under {
        /// Lies entirely on one of the pages.
        case whole
        /// The pages it partly covers.
        case partly([WBElement])
    }

    /// How an element relates to the `pages` under it; nil = touches none.
    static func paperUnder(_ el: WBElement, _ pages: [WBElement]) -> Under? {
        if pages.isEmpty || isPaper(el) { return nil }
        let bounds = Elements.renderBounds(el)
        let touched = pages.filter { Geometry.rectsIntersect(Elements.renderBounds($0), bounds) }
        if touched.isEmpty { return nil }
        return touched.contains { contains($0, bounds) } ? .whole : .partly(touched)
    }

    /// The one theme for something that can not be split at the page's edge (the text editor): light when the element's
    /// centre is on a page under it.
    static func themeOnPaper(_ el: WBElement, _ elements: some Sequence<WBElement>, _ theme: ThemeName) -> ThemeName {
        if theme != .dark || isPaper(el) { return theme }
        let x = el.x + el.w / 2
        let y = el.y + el.h / 2
        for other in elements {
            if other.id == el.id { break }
            if isPaper(other) && onPage(other, x, y) { return .light }
        }
        return theme
    }
}
