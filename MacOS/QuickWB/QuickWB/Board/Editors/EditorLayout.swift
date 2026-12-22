import AppKit
import CoreText
import Foundation

/// The text as it is typed (formulas as their source), laid out exactly as the renderer lays plain text out: the
/// lines break where TextMetrics.layoutText breaks them and are as wide as it measures them. REF units
/// (Constants.refFontPx per em); positions in the text are UTF-16 offsets.
struct EditorLayout {
    struct Line {
        /// What is shown: no line break, and not the space the line was broken at.
        let range: NSRange
        /// Where the next line begins.
        let end: Int
        /// It ends where the text was wrapped, not at a line break.
        let soft: Bool
        let shaped: Shaped
        /// From the left of the block.
        var x = 0.0
        var width: Double { shaped.width }
    }

    /// One line of text with the place of every UTF-16 unit in it. Kept while its text stays the same.
    final class Shaped {
        let text: String
        let ink: ShapedLine
        let width: Double
        /// Left and right edge of each unit, from the start of the line.
        private(set) var left: [Double]
        private(set) var right: [Double]
        /// 1 for what runs right to left, else 0.
        private(set) var levels: [UInt8]

        init(_ text: String, _ family: FontFamily) {
            self.text = text
            let line = TextMetrics.line(text, family)
            width = TextMetrics.measureLine(text, family)
            ink = ShapedLine(line, width: width)
            let n = text.utf16.count
            left = Array(repeating: 0, count: n)
            right = left
            levels = Array(repeating: 0, count: n)
            for run in (CTLineGetGlyphRuns(line) as? [CTRun]) ?? [] {
                let glyphs = CTRunGetGlyphCount(run)
                let range = CTRunGetStringRange(run)
                guard glyphs > 0, range.length > 0, range.location >= 0, range.location + range.length <= n else { continue }
                var positions = [CGPoint](repeating: .zero, count: glyphs)
                CTRunGetPositions(run, CFRange(location: 0, length: 0), &positions)
                let runLeft = Double(positions.map(\.x).min() ?? 0)
                let runRight = runLeft + CTRunGetTypographicBounds(run, CFRange(location: 0, length: 0), nil, nil, nil)
                let backwards = CTRunGetStatus(run).contains(.rightToLeft)
                let last = range.location + range.length
                for i in range.location..<last {
                    let from = i == range.location ? (backwards ? runRight : runLeft) : Double(CTLineGetOffsetForStringIndex(line, i, nil))
                    let to = i + 1 == last ? (backwards ? runLeft : runRight) : Double(CTLineGetOffsetForStringIndex(line, i + 1, nil))
                    left[i] = min(from, to)
                    right[i] = max(from, to)
                    levels[i] = backwards ? 1 : 0
                }
            }
        }

        /// Where the caret before unit `i` is (`i == count`: after the last one).
        func caret(_ i: Int) -> Double {
            if left.isEmpty { return 0 }
            if i >= left.count { return levels[left.count - 1] == 1 ? left[left.count - 1] : right[left.count - 1] }
            return levels[max(0, i)] == 1 ? right[max(0, i)] : left[max(0, i)]
        }
    }

    let family: FontFamily
    private(set) var lines: [Line] = []
    /// Of the area the lines are aligned in.
    private(set) var width = 0.0
    static let lineHeight = Constants.refFontPx * Constants.lineHeight
    var height: Double { Double(lines.count) * Self.lineHeight }
    /// The widest line.
    var widest: Double { lines.reduce(0) { max($0, $1.width) } }

    /// `wrap`: the width to break lines at, or nil.
    init(_ text: String, _ family: FontFamily, wrap: Double?, reusing old: EditorLayout? = nil) {
        self.family = family
        // (By its bytes: Swift takes "é" typed in two ways for one string, and they have not as many units.)
        var known: [[UInt8]: Shaped] = [:]
        for line in (old?.family == family ? old?.lines : nil) ?? [] {
            let key = Array(line.shaped.text.utf8)
            if known[key] == nil { known[key] = line.shaped }
        }
        var at = 0
        let paragraphs = text.utf8.split(separator: 0x0A, omittingEmptySubsequences: false)
        for (p, paragraph) in paragraphs.enumerated() {
            let pieces = wrap.map { Self.wrap(String(Substring(paragraph)), family, $0) } ?? [(String(Substring(paragraph)), false)]
            for (i, piece) in pieces.enumerated() {
                let length = piece.text.utf16.count
                let gap = i + 1 < pieces.count ? (piece.space ? 1 : 0) : p + 1 < paragraphs.count ? 1 : 0
                let key = Array(piece.text.utf8)
                let shaped = known[key] ?? Shaped(piece.text, family)
                known[key] = shaped
                lines.append(Line(range: NSRange(location: at, length: length), end: at + length + gap, soft: i + 1 < pieces.count, shaped: shaped))
                at += length + gap
            }
        }
    }

    /// Places the lines in an area of this width.
    mutating func align(_ align: TextAlign, in width: Double) {
        self.width = width
        for i in lines.indices {
            let room = width - lines[i].width
            lines[i].x = align == .center ? room / 2 : align == .right ? room : 0
        }
    }

    /// wrapParagraph of core/text.ts; `space`: the line ends at a space, which is not shown.
    private static func wrap(_ paragraph: String, _ family: FontFamily, _ max: Double) -> [(text: String, space: Bool)] {
        func fits(_ s: String) -> Bool { TextMetrics.measureLine(s, family) <= max }
        if fits(paragraph) { return [(paragraph, false)] }
        var out: [(text: String, space: Bool)] = []
        var cur: String?
        for piece in paragraph.utf8.split(separator: 0x20, omittingEmptySubsequences: false) {
            let word = String(Substring(piece))
            let cand = cur.map { "\($0) \(word)" } ?? word
            if fits(cand) {
                cur = cand
                continue
            }
            if let cur { out.append((cur, true)) }
            cur = word
            if fits(word) { continue }
            var part = ""
            for ch in word.unicodeScalars {
                var longer = part
                longer.unicodeScalars.append(ch)
                if !part.isEmpty && !fits(longer) {
                    out.append((part, false))
                    part = String(ch)
                } else {
                    part = longer
                }
            }
            cur = part
        }
        if let cur { out.append((cur, false)) }
        return out.isEmpty ? [("", false)] : out
    }

    // MARK: Asking

    /// The line the caret at `index` is on. `upstream`: where the text was wrapped, the end of the line before rather
    /// than the start of the next.
    func lineIndex(_ index: Int, upstream: Bool = false) -> Int {
        var lo = 0
        var hi = lines.count - 1
        while lo < hi {
            let mid = (lo + hi + 1) / 2
            if lines[mid].range.location <= index { lo = mid } else { hi = mid - 1 }
        }
        if upstream, lo > 0, lines[lo].range.location == index, lines[lo - 1].soft { return lo - 1 }
        return lo
    }

    /// Top of the caret, from the block's top left.
    func caret(_ index: Int, upstream: Bool = false) -> Point {
        guard !lines.isEmpty else { return Point(0, 0) }
        let i = lineIndex(index, upstream: upstream)
        let line = lines[i]
        return Point(line.x + line.shaped.caret(min(index - line.range.location, line.range.length)), Double(i) * Self.lineHeight)
    }

    /// Boxes behind a range of the text, a little more where it goes on to the next line.
    func boxes(_ range: NSRange) -> [Rect] {
        guard range.length > 0, !lines.isEmpty else { return [] }
        var out: [Rect] = []
        for i in lineIndex(range.location)..<lines.count {
            let line = lines[i]
            if line.range.location >= NSMaxRange(range) { break }
            let from = max(0, range.location - line.range.location)
            let to = min(line.range.length, NSMaxRange(range) - line.range.location)
            let y = Double(i) * Self.lineHeight
            var spans: [(Double, Double)] = []
            for u in from..<max(from, to) {
                let (l, r) = (line.shaped.left[u], line.shaped.right[u])
                if let last = spans.last, l <= last.1 + 0.01, r >= last.0 - 0.01 {
                    spans[spans.count - 1] = (min(last.0, l), max(last.1, r))
                } else {
                    spans.append((l, r))
                }
            }
            // The line break (or the space at the end of the line) is selected too.
            if NSMaxRange(range) > NSMaxRange(line.range) {
                let edge = line.width
                if let last = spans.last, abs(last.1 - edge) < 0.01 { spans[spans.count - 1].1 += Constants.refFontPx * 0.25 }
                else { spans.append((edge, edge + Constants.refFontPx * 0.25)) }
            }
            for s in spans { out.append(Rect(x: line.x + s.0, y: y, w: s.1 - s.0, h: Self.lineHeight)) }
        }
        return out
    }
}

/// Gives NSTextView the lines of an EditorLayout, so that the pointer, the arrow keys and input methods find every
/// character where the renderer draws it.
final class EditorTypesetter: NSTypesetter {
    /// The layout of the text storage as it is now.
    var layout: () -> EditorLayout = { EditorLayout("", .sans, wrap: nil) }

    private func place(_ lm: NSLayoutManager, from start: Int) -> Int {
        guard let container = lm.textContainers.first, let storage = lm.textStorage else { return start }
        let layout = layout()
        let from = lm.characterIndexForGlyph(at: start)
        let width = max(1, layout.width)
        for (i, line) in layout.lines.enumerated() {
            let chars = NSRange(location: line.range.location, length: line.end - line.range.location)
            guard NSMaxRange(chars) > from, chars.length > 0, NSMaxRange(chars) <= storage.length else { continue }
            let glyphs = lm.glyphRange(forCharacterRange: chars, actualCharacterRange: nil)
            guard glyphs.length > 0 else { continue }
            let top = Double(i) * EditorLayout.lineHeight
            lm.setTextContainer(container, forGlyphRange: glyphs)
            lm.setLineFragmentRect(
                NSRect(x: line.x, y: top, width: max(width, line.width), height: EditorLayout.lineHeight), forGlyphRange: glyphs,
                usedRect: NSRect(x: line.x, y: top, width: line.width, height: EditorLayout.lineHeight))
            var levels: [UInt8] = []
            for g in glyphs.location..<NSMaxRange(glyphs) {
                let u = lm.characterIndexForGlyph(at: g) - line.range.location
                let shown = u < line.range.length
                lm.setLocation(
                    NSPoint(x: shown ? line.shaped.left[u] : line.width, y: Constants.refFontPx), forStartOfGlyphRange: NSRange(location: g, length: 1))
                levels.append(shown ? line.shaped.levels[u] : 0)
                if !shown { lm.setNotShownAttribute(true, forGlyphAt: g) }
            }
            currentTextStorageAndManager(storage, lm)
            levels.withUnsafeBufferPointer { setBidiLevels($0.baseAddress, forGlyphRange: glyphs) }
        }
        if let last = layout.lines.last, last.range.length == 0 {
            let box = NSRect(x: last.x, y: layout.height - EditorLayout.lineHeight, width: width, height: EditorLayout.lineHeight)
            lm.setExtraLineFragmentRect(box, usedRect: NSRect(x: box.minX, y: box.minY, width: 0, height: box.height), textContainer: container)
        }
        return lm.numberOfGlyphs
    }

    private func currentTextStorageAndManager(_ storage: NSTextStorage, _ lm: NSLayoutManager) {
        if attributedString !== storage { attributedString = storage }
    }

    override func layoutGlyphs(
        in layoutManager: NSLayoutManager, startingAtGlyphIndex start: Int, maxNumberOfLineFragments: Int, nextGlyphIndex next: UnsafeMutablePointer<Int>
    ) {
        next.pointee = place(layoutManager, from: start)
    }

    override func layoutCharacters(in range: NSRange, for layoutManager: NSLayoutManager, maximumNumberOfLineFragments: Int) -> NSRange {
        _ = place(layoutManager, from: layoutManager.glyphIndexForCharacter(at: range.location))
        return NSRange(location: range.location, length: (layoutManager.textStorage?.length ?? 0) - range.location)
    }
}

/// Lays the whole text out again after every change: a word can move to the line before it.
final class EditorLayoutManager: NSLayoutManager {
    var changed: () -> Void = {}

    override func processEditing(
        for textStorage: NSTextStorage, edited editMask: NSTextStorageEditActions, range: NSRange, changeInLength delta: Int, invalidatedRange: NSRange
    ) {
        changed()
        super.processEditing(
            for: textStorage, edited: editMask, range: range, changeInLength: delta,
            invalidatedRange: NSRange(location: 0, length: textStorage.length))
    }
}
