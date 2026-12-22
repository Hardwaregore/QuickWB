import Foundation

/// Lines of text with formulas in them (src/math/layout.ts). Everything is in REF units (font size
/// Constants.refFontPx); TextMetrics scales the result. A formula is never split by wrapping, loaded or not.
enum MathLayout {
    /// MathJax's em relative to the text's: its x-height is smaller than the system fonts'.
    static let mathScale = 1.15

    enum RowPart: Sendable {
        /// Text to fill; `error` marks the source of a formula that is not valid TeX.
        case text(x: Double, width: Double, text: String, error: Bool)
        /// `scale` = REF units per graphic unit.
        case graphic(x: Double, width: Double, graphic: MathGraphic, scale: Double, tex: String)

        var x: Double {
            switch self {
            case .text(let x, _, _, _), .graphic(let x, _, _, _, _): return x
            }
        }
        var width: Double {
            switch self {
            case .text(_, let w, _, _), .graphic(_, let w, _, _, _): return w
            }
        }
    }

    struct MathRow: Sendable {
        /// Top of the row, from the top of the layout.
        let y: Double
        let height: Double
        let width: Double
        /// Extra room above the normal text baseline, for tall inline math.
        let above: Double
        /// A display formula: its baseline from the row top (the row is centred). nil for a text row.
        let baseline: Double?
        let parts: [RowPart]
    }

    struct RichLayout: Sendable {
        /// Source of each visual line: joined with '\n' it lays out the same way.
        let lines: [String]
        let rows: [MathRow]
        let width: Double
        let height: Double
        /// Error messages of the formulas that are not valid TeX.
        let errors: [String]
    }

    /// `typeset` is for tests: the engine is one for the whole process.
    static func layoutMath(
        _ segments: [MathSegments.Segment], _ measure: (String) -> Double, _ maxRef: Double?, _ shrink: Bool,
        typeset: (String, Bool) -> MathEngine.Typeset? = MathEngine.typeset
    ) -> RichLayout {
        withoutActuallyEscaping(measure) { measure in
            withoutActuallyEscaping(typeset) { typeset in
                var run = Run(measure: measure, typeset: typeset, maxRef: maxRef, shrink: shrink)
                return run.layout(segments)
            }
        }
    }

    // MARK: -

    private static let strut = Constants.refFontPx * Constants.lineHeight
    /// Room a line box has above / below its baseline before it must grow.
    private static let above = Constants.refFontPx * 0.98
    private static let below = strut - above
    private static let gap = Constants.refFontPx * 0.04
    private static let displayPad = Constants.refFontPx * 0.18
    private static let unit = (Constants.refFontPx / 1000) * mathScale
    /// The steps that the formulas of one text may take together; those after them stay source. As on the web (src/math/layout.ts).
    private static let maxSteps = 40_000_000

    /// An unsplittable stretch: some text, or one formula.
    private struct Piece {
        var src: String
        /// Shown as text (plain text, or a formula not typeset).
        var text: String
        var formula = false
        var error = false
        var graphic: MathGraphic?
        var tex = ""

        static func plain(_ s: String) -> Piece { Piece(src: s, text: s) }
        var isBlank: Bool { !formula && text.utf16.allSatisfy(MathSegments.isSpace) }
    }
    private typealias Word = [Piece]

    private struct Line {
        let src: String
        let words: [Word]
        let display: Bool
    }

    private struct Run {
        let measure: (String) -> Double
        let typeset: (String, Bool) -> MathEngine.Typeset?
        let maxRef: Double?
        let shrink: Bool
        var errors: [String] = []
        private var steps = 0

        init(measure: @escaping (String) -> Double, typeset: @escaping (String, Bool) -> MathEngine.Typeset?, maxRef: Double?, shrink: Bool) {
            self.measure = measure; self.typeset = typeset; self.maxRef = maxRef; self.shrink = shrink
        }

        mutating func formulaPiece(_ src: String, _ tex: String, _ display: Bool) -> Piece {
            let result = steps < maxSteps ? typeset(tex, display) : .error("Too many formulas in one text")
            steps += result?.steps ?? 0
            if let graphic = result?.graphic { return Piece(src: src, text: "", formula: true, graphic: graphic, tex: tex) }
            if let error = result?.error { errors.append(error) }
            return Piece(src: src, text: MathLayout.joinLines(src), formula: true, error: result != nil, tex: tex)
        }

        /// Width of one formula before any shrinking.
        func naturalWidth(_ p: Piece) -> Double { p.graphic.map { $0.width * unit } ?? measure(p.text) }
        /// 1, or less when a label's formula alone is wider than the line.
        func fit(_ p: Piece) -> Double {
            guard shrink, let maxRef, p.formula else { return 1 }
            let w = naturalWidth(p)
            return w > maxRef && w > 0 ? max(0.05, maxRef / w) : 1
        }

        /// The words of one line as positioned parts: neighbouring text is filled in one go.
        func partsOf(_ words: [Word]) -> (parts: [RowPart], width: Double) {
            var parts: [RowPart] = []
            var x = 0.0
            var run = ""
            func flush() {
                if run.isEmpty { return }
                let width = measure(run)
                parts.append(.text(x: x, width: width, text: run, error: false))
                x += width
                run = ""
            }
            for (i, word) in words.enumerated() {
                if i > 0 { run += " " }
                for p in word {
                    if !p.formula {
                        run += p.text
                        continue
                    }
                    flush()
                    let k = fit(p)
                    let width = naturalWidth(p) * k
                    if let graphic = p.graphic {
                        parts.append(.graphic(x: x, width: width, graphic: graphic, scale: unit * k, tex: p.tex))
                    } else {
                        parts.append(.text(x: x, width: width, text: p.text, error: p.error))
                    }
                    x += width
                }
            }
            flush()
            return (parts, x)
        }

        func widthOf(_ words: [Word]) -> Double { partsOf(words).width }
        func textLine(_ words: [Word]) -> Line {
            Line(src: words.map { $0.map(\.src).joined() }.joined(separator: " "), words: words, display: false)
        }

        /// Break a word wider than the line between characters; formulas stay whole.
        func breakWord(_ word: Word, _ limit: Double) -> [Word] {
            let atoms = word.flatMap { p in
                p.formula || !p.src.utf8.elementsEqual(p.text.utf8) ? [p] : p.text.unicodeScalars.map { Piece.plain(String($0)) }
            }
            var out: [Word] = []
            var from = 0
            repeat {
                let more = TextMetrics.fitting(atoms.count - from - 1) { !(widthOf([Word(atoms[from...from + $0])]) > limit) }
                let to = min(from + 1 + more, atoms.count)
                out.append(Word(atoms[from..<to]))
                from = to
            } while from < atoms.count
            return out
        }

        func wrap(_ words: [Word]) -> [Line] {
            guard let maxRef, !(widthOf(words) <= maxRef) else { return [textLine(words)] }
            var lines: [Line] = []
            var cur: [Word] = []
            var i = 0
            while i < words.count {
                if !cur.isEmpty {
                    let more = TextMetrics.fitting(words.count - i) { widthOf(cur + words[i..<i + $0]) <= maxRef }
                    cur += words[i..<i + more]
                    i += more
                    if i == words.count { break }
                    lines.append(textLine(cur))
                }
                let word = words[i]
                i += 1
                if widthOf([word]) <= maxRef {
                    cur = [word]
                } else {
                    let chunks = breakWord(word, maxRef)
                    for chunk in chunks.dropLast() { lines.append(textLine([chunk])) }
                    cur = [chunks[chunks.count - 1]]
                }
            }
            if !cur.isEmpty { lines.append(textLine(cur)) }
            return lines
        }

        mutating func layout(_ segments: [MathSegments.Segment]) -> RichLayout {
            // ----- paragraphs ('\n' in plain text) of words (' '), display formulas on lines of their own
            var lines: [Line] = []
            var words: [Word] = [[]]
            var afterDisplay = false
            func endText(_ beforeDisplay: Bool) {
                var list = words[...]
                let isBlank = { (w: Word) in w.allSatisfy(\.isBlank) }
                // White space next to a display formula is not a line of its own.
                if afterDisplay { while let w = list.first, isBlank(w) { list = list.dropFirst() } }
                if beforeDisplay { while let w = list.last, isBlank(w) { list = list.dropLast() } }
                if !list.isEmpty {
                    lines.append(contentsOf: wrap(Array(list)))
                } else if !beforeDisplay && !afterDisplay {
                    lines.append(textLine([[]]))
                }
                words = [[]]
            }
            for seg in segments {
                switch seg {
                case .math(let src, let tex, let display):
                    let piece = formulaPiece(src, tex, display)
                    if display {
                        endText(true)
                        lines.append(Line(src: src, words: [[piece]], display: true))
                        afterDisplay = true
                    } else {
                        words[words.count - 1].append(piece)
                    }
                case .text(let src, let text):
                    if !seg.isLiteral {
                        words[words.count - 1].append(Piece(src: src, text: text))
                        continue
                    }
                    for (i, paragraph) in MathLayout.split(text, 0x0A).enumerated() {
                        if i > 0 {
                            endText(false)
                            afterDisplay = false
                        }
                        for (j, word) in MathLayout.split(paragraph, 0x20).enumerated() {
                            if j > 0 { words.append([]) }
                            if !word.isEmpty { words[words.count - 1].append(.plain(word)) }
                        }
                    }
                }
            }
            endText(false)
            if lines.isEmpty { lines.append(textLine([[]])) }

            // ----- rows
            var rows: [MathRow] = []
            rows.reserveCapacity(lines.count)
            var y = 0.0
            var widest = 0.0
            for line in lines {
                let (parts, width) = partsOf(line.words)
                var ascent = 0.0
                var descent = 0.0
                var hasGraphic = false
                for case .graphic(_, _, let graphic, let scale, _) in parts {
                    hasGraphic = true
                    ascent = max(ascent, graphic.ascent * scale)
                    descent = max(descent, graphic.descent * scale)
                }
                var height = strut
                var over = 0.0
                var baseline: Double?
                if line.display && hasGraphic {
                    height = max(strut, ascent + descent + 2 * displayPad)
                    baseline = (height - ascent - descent) / 2 + ascent
                } else {
                    if hasGraphic {
                        over = max(0, ascent + gap - above)
                        height += over + max(0, descent + gap - below)
                    }
                    // A display formula still showing its source is centred like the typeset one.
                    if line.display { baseline = above }
                }
                rows.append(MathRow(y: y, height: height, width: width, above: over, baseline: baseline, parts: parts))
                y += height
                widest = max(widest, width)
            }
            return RichLayout(lines: lines.map(\.src), rows: rows, width: widest, height: y, errors: errors)
        }
    }

    /// `split` on one ASCII character, by code unit (never by grapheme: "\r\n" or a space with a combining mark).
    private static func split(_ s: String, _ separator: UInt8) -> [String] {
        s.utf8.split(separator: separator, omittingEmptySubsequences: false).map { String(Substring($0)) }
    }

    /// `replace(/\s*\n\s*/g, ' ')`
    private static func joinLines(_ s: String) -> String {
        guard s.utf8.contains(0x0A) else { return s }
        var out: [UInt16] = []
        var spaces: [UInt16] = []
        for u in s.utf16 {
            if MathSegments.isSpace(u) {
                spaces.append(u)
                continue
            }
            out += spaces.contains(MathSegments.Unit.newline) ? [MathSegments.Unit.space] : spaces
            spaces = []
            out.append(u)
        }
        out += spaces.contains(MathSegments.Unit.newline) ? [MathSegments.Unit.space] : spaces
        return String(decoding: out, as: UTF16.self)
    }
}

typealias MathRow = MathLayout.MathRow
typealias RowPart = MathLayout.RowPart
typealias RichLayout = MathLayout.RichLayout
