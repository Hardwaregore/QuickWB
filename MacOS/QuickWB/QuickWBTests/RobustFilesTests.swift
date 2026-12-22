import CoreGraphics
import Foundation
import Synchronization
import XCTest
@testable import QuickWB

/// PDFs and SVGs somebody else made. Every size is such that the old code would have ended by itself, soon, but for the first
/// test: an exception of PDFKit ended the process.
final class RobustFilesTests: XCTestCase {
    /// One page of 100 x 100 points. Object 4 is a blue square in the middle of a form of 60 x 60, 5 a magenta one in its corner,
    /// 6 the annotation, and `more` begins at 7.
    private static func pdf(_ annotation: String, page: String = "", form: String = "", annotations: String = "6 0 R", _ more: [String] = []) -> Data {
        let picture = { (s: String) in "<< /Type /XObject /Subtype /Form /BBox [0 0 60 60] /Length \(s.utf8.count) >>\nstream\n\(s)\nendstream" }
        return RobustHostileTests.pdf(
            [
                "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] \(form) >> >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                "<< /Type /Page /Parent 2 0 R \(page.contains("MediaBox") ? "" : "/MediaBox [0 0 100 100]") \(page) /Annots [\(annotations)] >>",
                picture("0 0 1 rg 10 10 40 40 re f"), picture("1 0 1 rg 0 0 15 15 re f"), "<< /Type /Annot /Rect [20 20 80 80] \(annotation) >>",
            ] + more, "/Root 1 0 R")
    }

    /// The colours, a letter for each, of points of the picture (from its upper left corner).
    private static func colors(_ data: Data, _ points: [(Int, Int)] = [(50, 50), (27, 72), (21, 50)]) throws -> String {
        let source = try PdfSource(data), size = try source.pageSize(1)
        func look() throws -> String {
            let pixels = try XCTUnwrap(PixelBuffer(Int(size.width), Int(size.height)))
            pixels.context()?.draw(try source.draw(1, 1, 0, 0, pixels.width, pixels.height), in: CGRect(x: 0, y: 0, width: pixels.width, height: pixels.height))
            return points.map { x, y in
                let c = (pixels.color(x, y).components ?? []).prefix(3).map { $0 > 0.6 }
                return [[true, true, true]: "w", [true, false, false]: "r", [false, true, false]: "g", [false, false, true]: "b", [true, false, true]: "m", [false, false, false]: "k"][c] ?? "?"
            }.joined()
        }
        let first = try look()
        // Drawing changes nothing in the file.
        XCTAssertEqual(try look(), first)
        return first
    }

    private static let quads = "/QuadPoints [20 80 80 80 20 20 80 20]"

    /// Points that are not in groups of four, for every kind that has them.
    func testPointsInOddNumbers() throws {
        for kind in ["Redact", "Highlight", "Underline", "StrikeOut", "Squiggly"] {
            for n in [0, 1, 2, 4, 5, 6, 10, 14] {
                let some = "/QuadPoints [\((0..<n).map { "\($0 * 7 % 50 + 20)" }.joined(separator: " "))]"
                XCTAssertEqual(try Self.colors(Self.pdf("/Subtype /\(kind) /C [1 0 0] /IC [1 0 0] \(some)")), "www", "\(kind) \(n)")
            }
        }
    }

    /// What pdf.js shows for each (`page.render`): the picture an annotation has; without one the lines, shapes and marks, and the
    /// text of a form only when the form asks for it.
    func testAnnotationsAsOnTheWeb() throws {
        let own = "/AP << /N 4 0 R >>", states = "/AP << /N << /Yes 4 0 R /Off 5 0 R >> >>", red = "/C [1 0 0]", green = "/IC [0 1 0]", field = "/Subtype /Widget /FT /Tx /V (Hello) /DA (/Helv 12 Tf 0 g)"
        let fresh = "/NeedAppearances true", corner = "/MediaBox [10 10 90 99]", turned = "/MediaBox [0 5 80 100] /Rotate 90"
        for (name, annotation, page, form, colors) in [
            ("redaction, own picture", "/Subtype /Redact \(Self.quads) \(own)", "", "", "bww"), ("redaction", "/Subtype /Redact \(Self.quads) /IC [0 0 0]", "", "", "www"),
            ("highlight", "/Subtype /Highlight \(red) \(Self.quads)", "", "", "rrr"), ("strikeout", "/Subtype /StrikeOut \(red) \(Self.quads)", "", "", "rwr"),
            ("square", "/Subtype /Square \(red) \(green) /BS << /W 3 >>", "", "", "ggr"), ("circle", "/Subtype /Circle \(red) \(green) /BS << /W 3 >>", "", "", "gwr"),
            ("square, own picture", "/Subtype /Square \(red) \(green) \(own)", "", "", "bww"), ("no border, no colour", "/Subtype /Square \(red)", "", "", "www"),
            ("line", "/Subtype /Line \(red) /L [20 50 80 50] /BS << /W 6 >>", "", "", "rwr"), ("drawing", "/Subtype /Ink \(red) /InkList [[20 50 80 50] [20 28 80 28]] /BS << /W 6 >>", "", "", "rrr"),
            ("polygon", "/Subtype /Polygon \(red) \(green) /Vertices [25 25 75 25 75 75 25 75] /BS << /W 2 >>", "", "", "ggw"),
            ("hidden", "/Subtype /Square \(green) /BS << /W 3 >> /F 2", "", "", "www"), ("no view", "/Subtype /Square \(own) /F 32", "", "", "www"),
            ("note, own picture", "/Subtype /Text \(own)", "", "", "bww"), ("note", "/Subtype /Text /Name /Note", "", "", "www"), ("stamp", "/Subtype /Stamp /Name /Draft", "", "", "www"),
            ("link, own picture", "/Subtype /Link \(own)", "", "", "bww"), ("off", "/Subtype /Square \(states) /AS /Off", "", "", "wmw"),
            ("box, ticked", "/Subtype /Widget /FT /Btn /V /Yes /AS /Yes \(states)", "", "", "bww"), ("box, off for all its value says", "/Subtype /Widget /FT /Btn /V /Yes /AS /Off \(states)", "", "", "wmw"),
            ("box, one picture for all", "/Subtype /Widget /FT /Btn /AS /Off \(own)", "", "", "bww"),
            ("box without a picture", "/Subtype /Widget /FT /Btn /AS /Yes /MK << /BG [0 1 0] /CA (n) >> /DA (/ZaDb 0 Tf 1 0 0 rg)", "", "", "rgg"),
            ("field, own picture", "\(field) \(own)", "", "", "bww"), ("field", "\(field) /MK << /BG [0 1 0] >>", "", "", "www"), ("field to be drawn", "\(field) /MK << /BG [0 1 0] >> \(own)", "", fresh, "ggg"),
            ("another corner, own picture", "/Subtype /Square \(own)", corner, "", "bwb"), ("another corner", "/Subtype /Square \(green) /BS << /W 1 >>", corner, "", "ggg"),
            ("turned, own picture", "/Subtype /Square \(own)", turned, "", "bww"), ("turned, off", "/Subtype /Square \(states) /AS /Off", turned, "", "www"),
        ] {
            XCTAssertEqual(try Self.colors(Self.pdf(annotation, page: page, form: form)), colors, name)
        }
        // On its side the lower left corner is the upper left one.
        XCTAssertEqual(try Self.colors(Self.pdf("/Subtype /Square \(states) /AS /Off", page: turned), [(22, 27), (22, 60), (68, 27)]), "mww")
    }

    /// PDFKit's text of a field took 30 MB for a thousand points of its size.
    func testGiantLetters() throws {
        for (name, annotation, form) in [
            ("field", "/Subtype /Widget /FT /Tx /V (Hello) /DA (/Helv 4000 Tf 0 g)", ""), ("field to be drawn", "/Subtype /Widget /FT /Tx /V (Hello) /DA (/Helv 4000 Tf 0 g)", "/NeedAppearances true"),
            ("lines", "/Subtype /Widget /FT /Tx /Ff 4096 /V (Hello) /DA (/Helv 4000 Tf 0 g)", "/NeedAppearances true"), ("text", "/Subtype /FreeText /Contents (Hello) /DA (/Helv 4000 Tf 0 g)", ""),
        ] {
            let source = try PdfSource(Self.pdf(annotation, form: form))
            var image: CGImage?
            let more = MemoryLimit.run { image = try? source.draw(1, 1, 0, 0, 100, 100) }
            XCTAssertEqual(image?.width, 100, name)
            XCTAssertLessThan(more, 40, name)
        }
    }

    /// More lines of tiny letters fit into a field than an Int can count, which ended the app.
    func testTinyLetters() throws {
        for size in ["0.001", "0.0000000000000000001", "0.\(String(repeating: "0", count: 300))1"] {
            for kind in ["/FT /Tx /Ff 4096 /V (Hello)", "/FT /Tx /V (Hello)", "/FT /Tx /Ff 16777216 /MaxLen 5 /V (Hello)", "/FT /Ch /Opt [(a) (b)] /V (c)", "/FT /Ch /Ff 131072 /Opt [(a) (b)] /V (a)"] {
                let annotation = "/Subtype /Widget \(kind) /DA (/Helv \(size) Tf 0 g)"
                XCTAssertEqual(try Self.colors(Self.pdf(annotation, form: "/NeedAppearances true")), "www", "\(size) \(kind)")
            }
        }
    }

    /// PDFKit reads an action by all ways that lead to it, and a large thing for each annotation that names it: a kilobyte became
    /// gigabytes. With sizes like these it took a fifth of a second.
    func testAnnotationsThatShare() throws {
        let square = "7 0 R", green = "<< /Type /Annot /Subtype /Square /Rect [20 20 80 80] /C [0 1 0] /IC [0 1 0] /BS << /W 1 >> >>"
        let steps = { (n: Int) in (0..<n).map { "<< /S /URI /URI (a) /Next [\($0 + 1 < n ? "\($0 + 9) 0 R \($0 + 9) 0 R" : "")] >>" } }
        for (name, data, colors) in [
            ("a few steps", Self.pdf("/Subtype /Link /A 8 0 R", annotations: "\(square) 6 0 R", [green] + steps(6)), "ggg"),
            ("two at each step", Self.pdf("/Subtype /Link /A 8 0 R", annotations: "\(square) 6 0 R", [green] + steps(16)), "www"),
            ("one line, often", Self.pdf("/Subtype /Ink /InkList [\(String(repeating: "8 0 R ", count: 1_000))]", annotations: "\(square) 6 0 R", [green, "[\(String(repeating: "1 2 ", count: 1_000))]"]), "www"),
            ("fields in a circle", Self.pdf("/Subtype /Widget /Parent 6 0 R", annotations: "\(square) 6 0 R", [green]), "www"),
        ] {
            let start = ContinuousClock.now
            XCTAssertEqual(try Self.colors(data), colors, name)
            XCTAssertLessThan(ContinuousClock.now - start, .seconds(2), name)
        }
    }

    /// PDFKit copies what it does not know, for each annotation anew and a call deeper for each level: a page of a few KB could
    /// take 10 GB, or all of the stack.
    func testThingsNobodyKnows() throws {
        let square = "7 0 R", green = "<< /Type /Annot /Subtype /Square /Rect [20 20 80 80] /C [0 1 0] /IC [0 1 0] /BS << /W 1 >> >>"
        // 400 lists in one another, the innermost with the next 400 in it.
        let deep = { (n: Int) in (0..<n).map { String(repeating: "[", count: 400) + ($0 + 1 < n ? "\($0 + 9) 0 R" : "0") + String(repeating: "]", count: 400) } }
        let letters = "(\(String(repeating: "a", count: 200_000)))", often = square + String(repeating: " 6 0 R", count: 100)
        for (name, data, colors) in [
            ("a large text", Self.pdf("/Subtype /Link /Zz << /K 8 0 R >>", annotations: "\(square) 6 0 R", [green, letters]), "ggg"),
            ("a large text, often", Self.pdf("/Subtype /Link /Zz << /K [<< /K 8 0 R >>] >>", annotations: often, [green, letters]), "www"),
            ("deep", Self.pdf("/Subtype /Link /Zz << /K 8 0 R >>", annotations: "\(square) 6 0 R", [green] + deep(20)), "ggg"),
            ("too deep", Self.pdf("/Subtype /Link /Zz << /K 8 0 R >>", annotations: "\(square) 6 0 R", [green] + deep(150)), "www"),
            ("in a circle", Self.pdf("/Subtype /Link /Zz << /K [6 0 R 3 0 R] >>", annotations: "\(square) 6 0 R", [green]), "ggg"),
        ] {
            XCTAssertEqual(try Self.colors(data), colors, name)
        }
    }

    /// Files older than version 1.4, as macOS itself writes them: PDFKit left the pictures of marked text out.
    func testMarksInAnOldFile() throws {
        for kind in ["Highlight", "Underline", "StrikeOut", "Squiggly", "Square"] {
            var data = Self.pdf("/Subtype /\(kind) \(Self.quads) /AP << /N 4 0 R >>")
            for version in ["1.7", "1.4", "1.3", "1.0"] {
                data.replaceSubrange(5..<8, with: Data(version.utf8))
                XCTAssertEqual(try Self.colors(data), "bww", "\(kind) \(version)")
            }
        }
    }

    /// Others who paint see-through wait for a second and no longer, however long a line in a file is.
    func testALongLineHoldsNobodyUp() throws {
        var n: UInt32 = 1
        let points = (0..<48_000).map { _ in
            n = n &* 1_664_525 &+ 1_013_904_223
            return "\((n >> 8) % 600) \((n >> 16) % 800)"
        }
        let line = "<< /Type /Annot /Subtype /Ink /Rect [0 0 600 800] /C [1 0 0] /CA 0.5 /InkList [[\(points.joined(separator: " "))]] >>"
        let source = try PdfSource(RobustHostileTests.pdf(
            ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 0 R] >>", line], "/Root 1 0 R"))
        let done = expectation(description: "drawn")
        let going = Mutex(true)
        Thread.detachNewThread {
            _ = try? source.draw(1, 2, 0, 0, 1_200, 1_600)
            going.withLock { $0 = false }
            done.fulfill()
        }
        var longest = Duration.zero
        while going.withLock({ $0 }) {
            let start = ContinuousClock.now
            SeeThrough.with(CGColor(srgbRed: 1, green: 0, blue: 0, alpha: 0.5)) {}
            longest = max(longest, ContinuousClock.now - start)
            usleep(2_000)
        }
        wait(for: [done], timeout: 1)
        XCTAssertLessThan(longest, .seconds(1.7))
    }

    /// NSImage made a bitmap of all of the picture for a tile of it: 200 MB here, 10 GB for one of 50,000 pixels.
    func testATileOfALargeSvg() throws {
        let source = try SvgSource(RobustHostileTests.svg("<rect width='100' height='100' fill='red'/><rect x='100' width='100' height='50' fill='lime'/>"))
        let place = SvgPlace(x: 4_990, y: 2_490, width: 20, height: 20, fullWidth: 10_000, fullHeight: 5_000)
        var tile: CGImage?
        let more = MemoryLimit.run { tile = try? source.drawSimply(place) }
        XCTAssertLessThan(more, 40)
        let pixels = try XCTUnwrap(PixelBuffer(20, 20))
        pixels.context()?.draw(try XCTUnwrap(tile), in: CGRect(x: 0, y: 0, width: 20, height: 20))
        let colors = [(2, 2), (17, 2), (2, 17), (17, 17)].map { x, y in (pixels.color(x, y).components ?? []).map { $0.rounded() } }
        XCTAssertEqual(colors, [[1, 0, 0, 1], [0, 1, 0, 1], [1, 0, 0, 1], [0, 0, 0, 0]])
    }

    /// An odd byte is a letter that cannot be read, not the end of the picture. The limits hold for what is made of it.
    func testSvgWithOddBytes() throws {
        func svg(_ head: String, _ bytes: [UInt8], _ more: String = "") -> Data {
            Data("\(head)<svg xmlns='http://www.w3.org/2000/svg' width='20' height='10'><!-- ".utf8) + Data(bytes) + Data(" --><title>".utf8) + Data(bytes) + Data("</title>\(more)</svg>".utf8)
        }
        let declared = { (name: String) in "<?xml version='1.0' encoding='\(name)'?>" }
        for (name, data, title) in [
            ("nothing said", svg("", [0x61, 0xE9]), "a\u{FFFD}"), ("utf-8", svg(declared("utf-8"), [0xA9]), "\u{FFFD}"), ("ascii", svg(declared("us-ascii"), [0xA9]), "\u{FFFD}"),
            ("marked", Data([0xEF, 0xBB, 0xBF]) + svg("", [0xFF]), "\u{FFFD}"), ("windows", svg(declared("windows-1252"), [0x81]), "\u{FFFD}"), ("latin 1 is read", svg(declared("iso-8859-1"), [0xE9]), "\u{E9}"),
            ("valid", svg("", [0xC3, 0xA9]), "\u{E9}"),
        ] {
            let doc = try XCTUnwrap(SvgDocument(data), name)
            XCTAssertTrue(String(decoding: doc.clean, as: UTF8.self).contains("<title>\(title)</title>"), name)
        }
        // Half of a pair in UTF-16, either way round.
        for little in [true, false] {
            let text = Array("<svg xmlns='http://www.w3.org/2000/svg'><title>".utf16) + [0xD800] + Array("</title></svg>".utf16)
            let data = Data(([0xFEFF] + text).flatMap { little ? [UInt8($0 & 255), UInt8($0 >> 8)] : [UInt8($0 >> 8), UInt8($0 & 255)] })
            XCTAssertTrue(String(decoding: try XCTUnwrap(SvgDocument(data)).clean, as: UTF8.self).contains("<title>\u{FFFD}</title>"))
        }
        XCTAssertNil(SvgDocument(svg("", [0xFF], String(repeating: "<g>", count: 1_900) + String(repeating: "</g>", count: 1_900))))
        XCTAssertNil(SvgDocument(svg("", [0xFF], "\u{0}")))
        XCTAssertNil(SvgDocument(svg("", [UInt8](repeating: 0xFF, count: 3 << 20))))
    }
}
