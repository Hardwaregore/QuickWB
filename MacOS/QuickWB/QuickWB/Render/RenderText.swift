import AppKit
import CoreGraphics
import CoreText
import Foundation
import os

/// One line of text turned into glyphs at Constants.refFontPx: what drawing needs of a CTLine, safe to share between threads.
struct ShapedLine: @unchecked Sendable {
    struct Run {
        let font: CTFont
        let glyphs: [CGGlyph]
        let positions: [CGPoint]
    }
    let runs: [Run]
    /// REF units.
    let width: Double

    init(_ line: CTLine, width: Double? = nil) {
        var glyphs = Glyphs()
        glyphs.add(line)
        runs = glyphs.runs
        self.width = width ?? glyphs.width
    }

    /// One line of an element's text, however long.
    init(_ text: String, _ family: FontFamily) {
        var glyphs = Glyphs()
        TextMetrics.eachPiece(text, family) { glyphs.add($0) }
        runs = glyphs.runs
        width = TextMetrics.measureLine(text, family)
    }

    /// Gathers the glyphs of lines that stand one after the other.
    private struct Glyphs {
        private struct Part {
            let font: CTFont
            var glyphs: [CGGlyph] = []
            var positions: [CGPoint] = []
        }
        private var parts: [Part] = []
        /// Once there are many runs, those with one font are one: Latin and Chinese letters in turn make one for each letter.
        private var places: [CTFont: Int] = [:]
        private(set) var width = 0.0
        var runs: [Run] { parts.map { Run(font: $0.font, glyphs: $0.glyphs, positions: $0.positions) } }

        mutating func add(_ line: CTLine) {
            for run in (CTLineGetGlyphRuns(line) as? [CTRun]) ?? [] {
                let n = CTRunGetGlyphCount(run)
                guard n > 0, let any = (CTRunGetAttributes(run) as NSDictionary)[kCTFontAttributeName] else { continue }
                let font = any as! CTFont
                var glyphs = [CGGlyph](repeating: 0, count: n)
                var positions = [CGPoint](repeating: .zero, count: n)
                CTRunGetGlyphs(run, CFRange(location: 0, length: 0), &glyphs)
                CTRunGetPositions(run, CFRange(location: 0, length: 0), &positions)
                if width != 0 { for i in positions.indices { positions[i].x += width } }
                if parts.count >= 64, let k = places[font] {
                    parts[k].glyphs.append(contentsOf: glyphs)
                    parts[k].positions.append(contentsOf: positions)
                } else {
                    places[font] = parts.count
                    parts.append(Part(font: font, glyphs: glyphs, positions: positions))
                }
            }
            width += CTLineGetTypographicBounds(line, nil, nil, nil)
        }
    }

    /// Fills the glyphs with the context's fill colour, baseline at the origin (y up). `shown`: the part of the line that can be
    /// seen (REF units). CoreGraphics makes every glyph, also those far outside of the clip.
    func draw(_ cg: CGContext, shown: ClosedRange<Double>? = nil) {
        let m = cg.ctm
        // Slanted text: glyphs stand at quarters of a pixel, as in browsers. CoreGraphics keeps a bitmap for every fraction of a
        // pixel it meets and looks through them one by one: a page of slanted text would take seconds.
        let slanted = m.b != 0 && cg.width > 0 && Constants.refFontPx * hypot(m.a, m.b) <= 256
        let back = m.inverted()
        // Not on the edge between two fractions, where rounding would decide.
        func quarter(_ v: Double) -> Double { ((v * 4).rounded() + 0.01) / 4 }
        for run in runs {
            var part = run.positions[...]
            if let shown, part.count > 200 {
                // Glyphs may reach beyond their place in the line.
                let box = CTFontGetBoundingBox(run.font), margin = 4 * Constants.refFontPx
                let from = shown.lowerBound - max(0, box.maxX) - margin, to = shown.upperBound - min(0, box.minX) + margin
                let isShown = { (p: CGPoint) in p.x >= from && p.x <= to }
                guard let first = part.firstIndex(where: isShown), let last = part.lastIndex(where: isShown) else { continue }
                part = part[first...last]
            }
            let glyphs = run.glyphs[part.indices]
            if slanted {
                part = part.map { p in
                    let at = p.applying(m)
                    return CGPoint(x: quarter(at.x), y: quarter(at.y)).applying(back)
                }[...]
            }
            glyphs.withUnsafeBufferPointer { g in
                part.withUnsafeBufferPointer { p in
                    if let g = g.baseAddress, let p = p.baseAddress { CTFontDrawGlyphs(run.font, g, p, part.count, cg) }
                }
            }
        }
    }
}

/// The lines (or rows with formulas) of one element's text, shaped when first drawn.
final class TextFacts: Sendable {
    /// Which font: the family's, or the file cards' small capitals.
    enum Face: Hashable, Sendable {
        case family(FontFamily)
        case semibold
    }

    let lines: [String]
    let rows: [MathLayout.MathRow]?
    /// World units.
    let height: Double
    let width: Double
    let lineHeight: Double
    let face: Face
    /// Index in `shaped` of each row's first part.
    private let rowStart: [Int]
    private let shaped: OSAllocatedUnfairLock<[ShapedLine?]>

    init(_ layout: TextLayout, _ face: Face) {
        lines = layout.lines
        rows = layout.rows
        width = layout.width
        height = layout.height
        lineHeight = layout.lineHeight
        self.face = face
        var starts: [Int] = []
        var n = 0
        for row in layout.rows ?? [] {
            starts.append(n)
            n += row.parts.count
        }
        rowStart = starts
        shaped = OSAllocatedUnfairLock(initialState: Array(repeating: nil, count: layout.rows == nil ? layout.lines.count : n))
    }

    func line(_ i: Int) -> ShapedLine { get(i, lines[i]) }
    func part(_ row: Int, _ part: Int, _ text: String) -> ShapedLine { get(rowStart[row] + part, text) }

    private func get(_ i: Int, _ text: String) -> ShapedLine {
        if let hit = shaped.withLock({ $0[i] }) { return hit }
        return Self.shaping.with(ObjectIdentifier(self).hashValue &+ i) {
            if let hit = shaped.withLock({ $0[i] }) { return hit }
            let made: ShapedLine
            switch face {
            case .family(let family): made = ShapedLine(text, family)
            case .semibold: made = ShapedLine(Self.semiboldLine(text))
            }
            shaped.withLock { $0[i] = made }
            return made
        }
    }

    private static let shaping = OneByOne()

    // MARK: Fonts

    /// "Semibold" is 590 on the system font's own scale; a browser asks for the number.
    private static let semibold: CTFont = {
        let base = NSFont.systemFont(ofSize: Constants.refFontPx, weight: .semibold) as CTFont
        let exact = CTFontDescriptorCreateWithAttributes([kCTFontVariationAttribute: [NSNumber(value: 0x7767_6874): 600]] as CFDictionary)
        return CTFontCreateCopyWithAttributes(base, CGFloat(Constants.refFontPx), nil, exact)
    }()

    private static func semiboldLine(_ text: String) -> CTLine {
        let attributes = [kCTFontAttributeName: semibold, kCTForegroundColorFromContextAttributeName: true] as CFDictionary
        return CTLineCreateWithAttributedString(CFAttributedStringCreate(nil, TextMetrics.plain(text), attributes) ?? CFAttributedStringCreateMutable(nil, 0))
    }

    /// Ascent and descent at refFontPx, in whole units as browsers round them: they centre the content area in the line box.
    static func metrics(_ face: Face) -> (ascent: Double, descent: Double) {
        switch face {
        case .semibold, .family(.sans): return sans
        case .family(.serif): return serif
        case .family(.mono): return mono
        }
    }

    private static let sans = rounded(.sans)
    private static let serif = rounded(.serif)
    private static let mono = rounded(.mono)
    private static func rounded(_ family: FontFamily) -> (ascent: Double, descent: Double) {
        let font = TextMetrics.font(family)
        return (CTFontGetAscent(font).rounded(), CTFontGetDescent(font).rounded())
    }
}
