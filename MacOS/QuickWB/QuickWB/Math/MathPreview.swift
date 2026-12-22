import Foundation

/// The card with the typeset math below the text editor, which itself shows the source (src/math/preview.ts):
/// what it shows and where it goes. The view that owns it draws `element` with the board's renderer.
enum MathPreview {
    static let fontPx = 18.0
    static let maxWidth = 420.0
    static let maxHeight = 220.0
    /// Keep the card (its padding and border) inside the window.
    static let edge = 8.0
    static let cardExtra = 22.0
    static let maxErrors = 2

    struct Card: Sendable {
        /// What to draw: with `camera`, on a transparent ground of `size`.
        let element: WBElement
        let camera: Camera
        let size: Viewport
        /// Messages for the formulas that are not valid TeX, below the drawing.
        let errors: [String]
        /// Same key (and theme, scale): same picture.
        let key: String
    }

    /// The card for the text being typed into `element`, on a layer `layerWidth` wide. nil: no card (no formula, or
    /// the engine is still loading: it is asked for, and onMathReady tells when to look again).
    static func card(_ element: WBElement, _ text: String, _ layerWidth: Double) -> Card? {
        let value = trimEnd(text)
        guard MathSegments.hasMathMarkup(value), MathSegments.parseMath(value).contains(where: \.isMath) else { return nil }
        if !MathEngine.mathReady() {
            MathEngine.preload()
            return nil
        }
        let maxW = max(80, min(maxWidth, layerWidth - 2 * edge - cardExtra))
        var style = element.style
        style.fontSize = fontPx
        style.opacity = 1
        // A note's text colour is for its own paper, not for this card.
        if element.shapeKind == .note { style.stroke = "ink" }
        let isText = element.type == .text
        let layout = TextMetrics.layoutText(value, style, isText ? nil : maxW, shrink: true)
        let k = layout.width > maxW ? maxW / layout.width : 1
        let w = max(1, (layout.width * k).rounded(.up) + 4)
        let h = max(1, (min(maxHeight, max(layout.height, fontPx * Constants.lineHeight) * k)).rounded(.up) + 4)
        let shown = WBElement(ElementData(
            id: "math-preview", x: 0, y: 0, w: layout.width, h: layout.height, style: style,
            content: .text(isText ? value : layout.lines.joined(separator: "\n"))))
        let key = [value, style.fontFamily.rawValue, style.textAlign.rawValue, style.stroke, "\(isText)", "\(maxW)"].joined(separator: "\0")
        return Card(
            element: shown, camera: Camera(x: -2 / k, y: -2 / k, z: k), size: Viewport(w: w, h: h),
            errors: Array((layout.errors ?? []).prefix(maxErrors)), key: key)
    }

    /// Top-left corner of a card of `size` for an editor whose box on the layer spans `left`, `top`...`bottom`:
    /// below it, else above it, else at the bottom of the layer.
    static func position(_ size: Viewport, left: Double, top: Double, bottom: Double, layer: Viewport) -> Point {
        let below = bottom + edge
        let above = top - edge - size.h
        let y = below + size.h <= layer.h - edge ? below : above >= edge ? above : max(edge, layer.h - edge - size.h)
        return Point(x: max(edge, min(left, layer.w - edge - size.w)), y: y)
    }

    private static func trimEnd(_ s: String) -> String {
        let t = Array(s.utf16)
        guard let last = t.lastIndex(where: { !MathSegments.isSpace($0) }) else { return "" }
        return last == t.count - 1 ? s : String(decoding: t[...last], as: UTF16.self)
    }
}
