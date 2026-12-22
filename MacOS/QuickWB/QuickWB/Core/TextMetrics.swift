import AppKit
import CoreText
import Foundation
import os

/// Measures the advance width of a single line at Constants.refFontPx.
typealias TextMeasurer = @Sendable (String, FontFamily) -> Double

struct TextLayout: Sendable {
    /// Visual lines after applying '\n' breaks and (optional) wrapping, as source text: a formula is never
    /// split, so joining them with '\n' gives text that lays out the same way.
    let lines: [String]
    /// Widest line, world units.
    let width: Double
    /// lines.count * lineHeight (more with tall math), world units. An empty string still has one line.
    let height: Double
    /// World units (fontSize * Constants.lineHeight).
    let lineHeight: Double
    /// Set when there is math markup: what to draw, in REF units (x fontSize / refFontPx).
    var rows: [MathLayout.MathRow]?
    /// Messages for the formulas that are not valid TeX.
    var errors: [String]?
}

/// src/core/text.ts: text measurement + layout shared by element sizing, the renderer and the text editor.
/// All measuring happens at Constants.refFontPx and is scaled by fontSize / refFontPx, so that it works for any
/// (tiny or huge) world font size. Everything here may be called from any thread.
enum TextMetrics {
    // ------------------------------------------------------------- fonts

    private struct FontKey: Hashable {
        let family: FontFamily
        let px: Double
    }

    private static let fonts = BoundedCache<FontKey, CTFont>(limit: 64)

    /// The font the web app's stacks (text.ts fontStack) resolve to on a Mac: the system UI font with the optical
    /// size and tracking of `px`, Georgia (then Times New Roman, as in the stack), SF Mono.
    /// The board lays out and draws text at refFontPx and scales it, so `px` is that unless there is a reason.
    static func font(_ family: FontFamily, _ px: Double = Constants.refFontPx) -> CTFont {
        let key = FontKey(family: family, px: px)
        if let hit = fonts[key] { return hit }
        let size = CGFloat(px.isFinite && px > 0 ? px : Constants.refFontPx)
        let made: CTFont
        switch family {
        case .sans: made = NSFont.systemFont(ofSize: size)
        case .serif: made = withFallback(CTFontCreateWithName("Georgia" as CFString, size, nil), ["Times New Roman", "Times"])
        // Chinese and Japanese in full-width cells, as browsers have it; on its own SF Mono sets them tighter.
        case .mono: made = withFallback(NSFont.monospacedSystemFont(ofSize: size, weight: .regular), ["PingFang SC"])
        }
        fonts[key] = made
        return made
    }

    /// The font with fonts to try for characters it does not have, before the system's own choice.
    private static func withFallback(_ font: CTFont, _ names: [String]) -> CTFont {
        let list = names.map { CTFontDescriptorCreateWithNameAndSize($0 as CFString, 0) }
        let stack = CTFontDescriptorCreateWithAttributes([kCTFontCascadeListAttribute: list] as CFDictionary)
        return CTFontCreateCopyWithAttributes(font, CTFontGetSize(font), nil, stack)
    }

    private static let leftToRight = paragraph(.leftToRight)
    private static let rightToLeft = paragraph(.rightToLeft)
    private static func paragraph(_ direction: CTWritingDirection) -> CTParagraphStyle {
        withUnsafePointer(to: direction) { p in
            var setting = CTParagraphStyleSetting(
                spec: .baseWritingDirection, valueSize: MemoryLayout<CTWritingDirection>.size, value: p)
            return CTParagraphStyleCreate(&setting, 1)
        }
    }

    /// A string of Core Foundation's own. A Swift string passed on as one is read unit by unit, and CoreText reads some texts
    /// (flags) over and over: a line of 2000 of them took seconds, more still with several threads at it.
    static func plain(_ text: String) -> CFString { plain(Array(text.utf16)[...]) }
    private static func plain(_ units: ArraySlice<UInt16>) -> CFString {
        units.withUnsafeBufferPointer { CFStringCreateWithCharacters(nil, $0.baseAddress, $0.count) } ?? "" as CFString
    }

    /// One line of plain text as the canvas of the web app shapes it (kerning, ligatures, font fallback, left to
    /// right; white space characters count as spaces). Drawn with the context's fill colour.
    static func line(_ text: String, _ family: FontFamily, _ px: Double = Constants.refFontPx) -> CTLine {
        line(shown(text)[...], font(family, px), leftToRight)
    }

    private static func shown(_ text: String) -> [UInt16] {
        text.utf16.map { $0 >= 0x09 && $0 <= 0x0D && $0 != 0x0B ? 0x20 : $0 }
    }

    private static func line(_ units: ArraySlice<UInt16>, _ font: CTFont, _ direction: CTParagraphStyle) -> CTLine {
        let attributes: [CFString: Any] = [
            kCTFontAttributeName: font, kCTForegroundColorFromContextAttributeName: true,
            kCTParagraphStyleAttributeName: direction,
            // The web app's page is English: it decides which font draws Chinese and Japanese.
            kCTLanguageAttributeName: "en",
        ]
        let string = CFAttributedStringCreate(nil, plain(units), attributes as CFDictionary)
        return CTLineCreateWithAttributedString(string ?? CFAttributedStringCreateMutable(nil, 0))
    }

    /// The same line for measuring and drawing, in pieces if it is very long (see LongLine): `body` gets them from left to right.
    static func eachPiece(_ text: String, _ family: FontFamily, _ body: (CTLine) -> Void) {
        let units = shown(text)
        let font = font(family)
        for piece in LongLine.pieces(units) {
            // What CoreText leaves behind is many times the text.
            autoreleasepool { body(line(units[piece.range], font, piece.rightToLeft ? rightToLeft : leftToRight)) }
        }
    }

    private static let defaultMeasurer: TextMeasurer = { text, family in
        var width = 0.0
        eachPiece(text, family) { width += CTLineGetTypographicBounds($0, nil, nil, nil) }
        return width
    }

    // ------------------------------------------------------------- measuring

    /// Text compared unit by unit, as JavaScript does ("é" typed in two ways is two texts).
    private struct TextKey: Hashable {
        let text: String
        let family: FontFamily

        static func == (a: TextKey, b: TextKey) -> Bool {
            a.family == b.family && a.text.utf8.count == b.text.utf8.count && a.text.utf8.elementsEqual(b.text.utf8)
        }

        func hash(into hasher: inout Hasher) {
            hasher.combine(family)
            var text = text
            text.withUTF8 { hasher.combine(bytes: UnsafeRawBufferPointer($0)) }
        }
    }

    private struct RichKey: Hashable {
        let generation: Int
        let maxRef: Double?
        let shrink: Bool
        let text: TextKey
    }

    private struct Measuring: Sendable {
        var measure: TextMeasurer
        /// Counts the measurers, so that a width from an old one is never remembered.
        var generation = 0
    }

    private static let measuring = OSAllocatedUnfairLock(initialState: Measuring(measure: defaultMeasurer))
    private static let cache = BoundedCache<TextKey, Double>(limit: 20_000)
    /// The same for lines over 4096 bytes. Few: twenty thousand beginnings of a very long line are gigabytes.
    private static let longCache = BoundedCache<TextKey, Double>(limit: 8)
    // Typesetting is cheap to reuse and dear to redo: renderBounds lays labels out every frame.
    private static let richCache = BoundedCache<RichKey, MathLayout.RichLayout?>(limit: 1_000)

    /// Replace the measurer (tests, or nil to restore the default).
    static func setMeasurer(_ m: TextMeasurer?) {
        measuring.withLock {
            $0.measure = m ?? defaultMeasurer
            $0.generation += 1
        }
        cache.removeAll()
        longCache.removeAll()
        richCache.removeAll()
    }

    /// Changes whenever layouts computed before are stale: another measurer, or the math engine arrived.
    static func layoutGeneration() -> Int {
        measuring.withLock { $0.generation } &* 1_000_003 &+ MathEngine.mathGeneration()
    }

    /// Width of one line at refFontPx, cached.
    private static func measureRef(_ text: String, _ family: FontFamily) -> Double {
        if text.isEmpty { return 0 }
        let key = TextKey(text: text, family: family)
        let cache = text.utf8.count <= 4096 ? cache : longCache
        if let hit = cache[key] { return hit }
        let current = measuring.withLock { $0 }
        let raw = current.measure(text, family)
        let w = raw.isFinite && raw > 0 ? raw : 0
        if measuring.withLock({ $0.generation }) == current.generation { cache[key] = w }
        return w
    }

    /// Width of one line at refFontPx taken literally (no math): file names, plain runs.
    static func measureLine(_ text: String, _ family: FontFamily) -> Double { measureRef(text, family) }

    // ------------------------------------------------------------- layout

    private static func richLayout(_ text: String, _ family: FontFamily, _ maxRef: Double?, _ shrink: Bool) -> MathLayout.RichLayout? {
        let key = RichKey(generation: layoutGeneration(), maxRef: maxRef, shrink: shrink, text: TextKey(text: text, family: family))
        if let hit = richCache[key] { return hit }
        let segments = MathSegments.parseMath(text)
        // Nothing but plain text after all ("$5 and $10"): the plain path handles it.
        // Remembered too: unclosed delimiters make parsing the expensive part.
        let literal = segments.allSatisfy(\.isLiteral)
        let rich = literal ? nil : MathLayout.layoutMath(segments, { measureRef($0, family) }, maxRef, shrink)
        richCache[key] = .some(rich)
        return rich
    }

    private static func split(_ text: String, _ separator: UInt8) -> [String] {
        text.utf8.split(separator: separator, omittingEmptySubsequences: false).map { String(Substring($0)) }
    }

    /// The most of `n` parts, one after the other, that fit in a line. Past the first hundred parts not each number is
    /// tried: measuring every beginning of a line of ten thousand letters takes seconds.
    static func fitting(_ n: Int, _ fits: (Int) -> Bool) -> Int {
        var most = 0
        while most < min(n, 100) {
            if !fits(most + 1) { return most }
            most += 1
        }
        var over = n + 1
        var step = most
        while over - most > 1 {
            let next = over > n ? min(n, most + step) : (most + over) / 2
            if fits(next) { most = next } else { over = next }
            step *= 2
        }
        return most
    }

    /// Break a word that is wider than maxRef into chunks (at least one char each).
    private static func breakWord(_ word: String, _ family: FontFamily, _ maxRef: Double) -> [String] {
        let chars = Array(word.unicodeScalars)
        var out: [String] = []
        var from = 0
        repeat {
            func part(_ n: Int) -> String { String(String.UnicodeScalarView(chars[from..<from + n])) }
            let n = max(min(1, chars.count), fitting(chars.count - from) { measureRef(part($0), family) <= maxRef })
            out.append(part(n))
            from += n
        } while from < chars.count
        return out
    }

    private static func wrapParagraph(_ par: String, _ family: FontFamily, _ maxRef: Double) -> [String] {
        if measureRef(par, family) <= maxRef { return [par] }
        let words = par.utf8.split(separator: 0x20, omittingEmptySubsequences: false)
        func text(_ from: String.Index, _ to: String.Index) -> String { String(Substring(par.utf8[from..<to])) }
        var lines: [String] = []
        // The line being filled: a stretch of the paragraph.
        var line: (from: String.Index, to: String.Index)?
        var i = 0
        while i < words.count {
            let from = line?.from ?? words[i].startIndex
            let n = fitting(words.count - i) { measureRef(text(from, words[i + $0 - 1].endIndex), family) <= maxRef }
            if n > 0 { line = (from, words[i + n - 1].endIndex) }
            i += n
            if i == words.count { break }
            if let line { lines.append(text(line.from, line.to)) }
            line = (words[i].startIndex, words[i].endIndex)
            let word = text(words[i].startIndex, words[i].endIndex)
            if measureRef(word, family) > maxRef {
                let parts = breakWord(word, family, maxRef)
                lines.append(contentsOf: parts.dropLast())
                line?.from = par.utf8.index(words[i].endIndex, offsetBy: -(parts.last?.utf8.count ?? 0))
            }
            i += 1
        }
        if let line { lines.append(text(line.from, line.to)) }
        return lines.isEmpty ? [""] : lines
    }

    /// '\r\n' and a lone '\r' become '\n'.
    private static func normalizeBreaks(_ text: String) -> String {
        if !text.utf8.contains(0x0D) { return text }
        var out = String.UnicodeScalarView()
        var afterReturn = false
        for c in text.unicodeScalars {
            if c == "\r" {
                out.append("\n")
            } else if !(c == "\n" && afterReturn) {
                out.append(c)
            }
            afterReturn = c == "\r"
        }
        return String(out)
    }

    /// Lay out `text` for a style (uses fontSize + fontFamily; world units in and out). When `maxWidth` is a
    /// number, lines are word-wrapped to it (words longer than the width are broken by character); nil means no
    /// wrapping. `shrink` (labels): scale down a formula that is wider than `maxWidth` on its own.
    static func layoutText(_ text: String, _ style: Style, _ maxWidth: Double?, shrink: Bool = false) -> TextLayout {
        let fontSize = style.fontSize.isFinite && style.fontSize > 0 ? style.fontSize : 0
        let family = style.fontFamily
        let scale = fontSize / Constants.refFontPx
        let lineHeight = fontSize * Constants.lineHeight
        let source = normalizeBreaks(text)
        // Compare in REF units so wrapping is identical at any world scale.
        let maxRef = maxWidth.flatMap { $0.isFinite && scale != 0 ? max(0, $0) / scale : nil }
        if MathSegments.hasMathMarkup(source), let rich = richLayout(source, family, maxRef, shrink) {
            return TextLayout(
                lines: rich.lines, width: rich.width * scale, height: rich.height * scale, lineHeight: lineHeight,
                rows: rich.rows, errors: rich.errors)
        }
        var lines = split(source, 0x0A)
        if let maxRef { lines = lines.flatMap { wrapParagraph($0, family, maxRef) } }
        if lines.isEmpty { lines = [""] }
        var widest = 0.0
        for line in lines { widest = max(widest, measureRef(line, family)) }
        return TextLayout(lines: lines, width: widest * scale, height: Double(lines.count) * lineHeight, lineHeight: lineHeight)
    }

    /// Inner padding between a shape/note edge and its label, world units (0.5 * fontSize).
    static func labelPadding(_ style: Style) -> Double {
        style.fontSize.isFinite && style.fontSize > 0 ? style.fontSize * 0.5 : 0
    }
}

/// A dictionary behind a lock that forgets its oldest entry when it is full.
final class BoundedCache<Key: Hashable, Value>: @unchecked Sendable {
    private let limit: Int
    private let lock = NSLock()
    private var values: [Key: Value] = [:]
    /// Insertion order; once full, a ring whose oldest key is at `oldest`.
    private var order: [Key] = []
    private var oldest = 0

    init(limit: Int) { self.limit = max(1, limit) }

    subscript(key: Key) -> Value? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return values[key]
        }
        set {
            guard let newValue else { return }
            lock.lock()
            defer { lock.unlock() }
            if values.updateValue(newValue, forKey: key) != nil { return }
            if order.count < limit {
                order.append(key)
            } else {
                values.removeValue(forKey: order[oldest])
                order[oldest] = key
                oldest = (oldest + 1) % limit
            }
        }
    }

    func removeAll() {
        lock.lock()
        defer { lock.unlock() }
        values.removeAll()
        order.removeAll()
        oldest = 0
    }

    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return values.count
    }
}
