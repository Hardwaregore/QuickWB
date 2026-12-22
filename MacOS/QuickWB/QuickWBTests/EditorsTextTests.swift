import AppKit
import XCTest
@testable import QuickWB

/// The text editor (Board/Editors/TextEditorController): layout and picture against the renderer, then its rules.
@MainActor final class EditorsTextTests: XCTestCase {
    private var bench: EditorsBench!
    override func tearDown() async throws {
        bench?.close()
        bench = nil
    }

    private static func style(_ change: (inout Style) -> Void = { _ in }) -> Style {
        var s = Style(
            stroke: "ink", fill: "transparent", strokeWidth: 2, dash: .solid, opacity: 1, fontSize: 24, fontFamily: .sans, textAlign: .left, arrowStart: .none,
            arrowEnd: .none)
        change(&s)
        return s
    }

    private func text(_ s: String, at p: Point = Point(100, 100), _ change: (inout Style) -> Void = { _ in }) -> WBElement {
        Elements.createText(p, s, Self.style(change))
    }

    private func shape(_ kind: ShapeKind, _ s: String, _ r: Rect = Rect(x: 100, y: 100, w: 220, h: 160), _ change: (inout Style) -> Void = { _ in }) -> WBElement {
        Elements.relayout(Elements.createShape(kind, r, Self.style(change)).with { $0.text = s })
    }

    // MARK: Layout

    func testLinesAreTheRenderers() {
        let words = ["a", "the", "whiteboard", "Supercalifragilisticexpialidocious", "naïve", "日本語のテキスト", "שלום", "مرحبا", "👩‍👩‍👧", "fi", "AVAVA", "", "-", "x\u{301}", "12", "Ω"]
        var random = SeededEditorsRandom(7)
        for round in 0..<400 {
            let text = (0..<Int.random(in: 0...9, using: &random)).map { _ in words.randomElement(using: &random)! + ["", " ", " ", " ", "  ", "\n", "\t"].randomElement(using: &random)! }.joined()
            let family = FontFamily.allCases[round % 3]
            let wrap = round % 4 == 0 ? nil : Double([40, 200, 333.3, 700, 1500].randomElement(using: &random)!)
            let style = Self.style { $0.fontFamily = family; $0.fontSize = Constants.refFontPx }
            let want = TextMetrics.layoutText(text, style, wrap)
            let got = EditorLayout(text, family, wrap: wrap)
            XCTAssertEqual(got.lines.map(\.shaped.text), want.lines, "\(text.debugDescription) \(String(describing: wrap))")
            XCTAssertEqual(got.widest, want.width, accuracy: 1e-9)
            XCTAssertEqual(got.height, want.height, accuracy: 1e-9)
            // The ranges cover the text: nothing lost but the spaces and line breaks at the ends.
            let units = Array(text.utf16)
            var at = 0
            for line in got.lines {
                XCTAssertEqual(line.range.location, at)
                XCTAssertEqual(String(decoding: units[line.range.location..<NSMaxRange(line.range)], as: UTF16.self), line.shaped.text)
                at = line.end
            }
            XCTAssertEqual(at, units.count)
        }
    }

    /// Swift takes "é" and "e" with an accent after it for the same string; they are one and two units long.
    func testTheSameLetterWrittenInTwoWays() async throws {
        let one = "caf\u{e9}", two = "cafe\u{301}", both = "\(one)\n\(two)\n\(one)"
        for text in [both, "\(two)\n\(one)"] {
            let layout = EditorLayout(text, .sans, wrap: nil)
            XCTAssertEqual(layout.lines.map(\.shaped.left.count), layout.lines.map(\.range.length))
            let again = EditorLayout(two, .sans, wrap: nil, reusing: EditorLayout(one, .sans, wrap: nil))
            XCTAssertEqual(again.lines[0].shaped.left.count, 5)
        }
        // Typed and pasted (file names on a Mac are written the long way), then every place a caret can be at.
        let bench = EditorsBench([text(one)])
        self.bench = bench
        let el = bench.store.elements.items[0]
        bench.store.setEditing(el.id)
        let input = try XCTUnwrap(bench.input)
        input.insertText(two, replacementRange: NSRange(location: 0, length: one.utf16.count))
        XCTAssertEqual(bench.store.getElement(el.id)?.text.map { Array($0.utf16) }, Array(two.utf16))
        input.insertText(both, replacementRange: NSRange(location: 0, length: two.utf16.count))
        for i in 0...both.utf16.count {
            input.setSelectedRange(NSRange(location: i, length: 0))
            _ = bench.screenshot(ratio: 1)
        }
        bench.press("\u{1b}", code: 53)
        XCTAssertEqual(bench.store.getElement(el.id)?.text.map { Array($0.utf16) }, Array(both.utf16))
    }

    // MARK: Picture

    /// Board with the text drawn by the canvas, against board without it plus the editor's own: what a person sees
    /// change when editing starts.
    private func compare(_ name: String, _ el: WBElement, camera: Camera = Camera(x: 0, y: 0, z: 1), theme: ThemeName = .light, line: UInt = #line) throws {
        let bench = EditorsBench([el], camera: camera, theme: theme)
        defer { bench.close() }
        let before = EditorsBench.bitmap(1600, 1200)
        before.draw(try XCTUnwrap(bench.board(editing: false)), in: CGRect(x: 0, y: 0, width: 1600, height: 1200))
        bench.store.setEditing(el.id)
        XCTAssertEqual(bench.store.camera, camera, "\(name): the camera stays", line: line)
        bench.input?.setSelectedRange(NSRange(location: 0, length: 0))
        bench.find(EditorBox.self, in: bench.editor.view)?.isHidden = true  // no caret
        let after = bench.screenshot()
        let d = EditorsBench.difference(before, after)
        EditorsBench.save(before, "text-\(name)-a")
        EditorsBench.save(after, "text-\(name)-b")
        XCTAssertLessThanOrEqual(d.max, 3, "\(name): \(d.count) pixels", line: line)
    }

    func testTextDoesNotMove() throws {
        let lines = "The quick brown fox\njumps over ()[] AVAVA\n\nthe lazy dog, 日本 שלום"
        try compare("plain", text(lines))
        for (i, z) in [0.61, 1.37, 2.9].enumerated() {
            try compare("zoom\(i)", text(lines, at: Point(40, 40)) { $0.fontSize = 18 }, camera: Camera(x: 11.37, y: 7.123, z: z))
        }
        try compare("center", text(lines) { $0.textAlign = .center; $0.fontFamily = .serif })
        try compare("right", text(lines) { $0.textAlign = .right; $0.fontFamily = .mono; $0.stroke = "#e03131" })
        try compare("faint", text(lines) { $0.opacity = 0.4 }, theme: .dark)
        try compare("turned", text(lines, at: Point(200, 200)).with { $0.rotation = 0.4 }, camera: Camera(x: 3.3, y: 2.2, z: 1.3))
        try compare("upside", text(lines, at: Point(200, 200)).with { $0.rotation = .pi })
    }

    func testLabelsDoNotMove() throws {
        let words = "Notes wrap their text at the edge and unbelievablylongwordsthatdonotfitarebroken too"
        try compare("note", shape(.note, words) { $0.fill = "#fff3bf" })
        try compare("note-dark", shape(.note, words) { $0.fill = "#fff3bf"; $0.textAlign = .right }, theme: .dark)
        try compare("rect", shape(.rect, "Centred label of a box\n\nin lines") { $0.cornerRadius = 0.3; $0.fill = "#a5d8ff" }, camera: Camera(x: 1.2, y: 3.4, z: 1.71))
        try compare("ellipse", shape(.ellipse, words) { $0.fontSize = 14 })
        try compare("diamond", shape(.diamond, "Yes or no?").with { $0.rotation = -0.7 })
        try compare("overflow", shape(.rect, words + words, Rect(x: 200, y: 260, w: 90, h: 40)) { $0.fontSize = 13 })
    }
}

struct SeededEditorsRandom: RandomNumberGenerator {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
