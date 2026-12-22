import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

/// src/io/export.ts: whole exports. Sizes and sessions against the web app are in IOGoldenTests.
@MainActor final class IOExportTests: XCTestCase {
    private var dir: URL!
    override func setUp() async throws { dir = try IOTest.folder("export") }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir) }

    private func filled(_ id: String, _ x: Double, _ y: Double, _ w: Double, _ h: Double, _ fill: String) -> WBElement {
        var style = Elements.defaultPrefs()
        style.fill = fill
        style.stroke = fill
        return WBElement(ElementData(id: id, x: x, y: y, w: w, h: h, style: style, content: .shape(.rect, text: "")))
    }

    private func board(_ zoom: Double = 1) throws -> IOBoard {
        let board = IOBoard()
        let buffer = try XCTUnwrap(PixelBuffer(10, 10, opaque: true))
        try XCTUnwrap(buffer.context()).setFillColor(CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))
        let cg = try XCTUnwrap(buffer.context())
        cg.setFillColor(CGColor(srgbRed: 0, green: 1, blue: 0, alpha: 1))
        cg.fill(CGRect(x: 0, y: 0, width: 10, height: 10))
        board.store.assets.put(Asset(id: "green", data: try XCTUnwrap(FileImport.encode(try XCTUnwrap(buffer.image), .png)), mime: "image/png", name: "g.png"))
        board.store.loadDocument(DocumentData(elements: [
            filled("r", 0, 0, 200, 100, "#e03131"), Elements.createImage("green", Rect(x: 300, y: 0, w: 100, h: 100), Elements.defaultPrefs()),
        ], camera: nil))
        board.store.setCamera(Camera(x: -50, y: -50, z: zoom))
        return board
    }

    private func pixels(_ data: Data) throws -> (PixelBuffer, CGImage) {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let out = try XCTUnwrap(PixelBuffer(image.width, image.height))
        try XCTUnwrap(out.context()).draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return (out, image)
    }

    private func near(_ c: CGColor, _ want: [CGFloat], _ message: String = "") {
        XCTAssertTrue(zip(c.components ?? [], want).allSatisfy { abs($0 - $1) < 0.02 }, "\(message) \(c.components ?? []) \(want)")
    }

    func testPng() async throws {
        for theme in [ThemeName.light, .dark] {
            for (multiplier, background, zoom) in [(1.0, true, 1.0), (2, false, 1), (4, true, 0.5), (1, false, 2)] {
                let board = try board(zoom)
                board.store.setTheme(theme)
                ExportIO.beginExport(board.store)
                board.store.setCrop(Rect(x: -20, y: -10, w: 440, h: 120))
                let url = dir.appending(path: "\(UUID().uuidString).png")
                let asked = IOBoard.panels(save: url)
                let ok = await ExportIO.exportAndDownload(board.app, .init(format: .png, multiplier: multiplier, background: background))
                XCTAssertTrue(ok)
                XCTAssertNotNil(asked.names[0].wholeMatch(of: #/quickwb-\d{4}-\d\d-\d\d-\d{4}\.png/#), asked.names[0])
                XCTAssertEqual(asked.types, ["public.png"])
                XCTAssertEqual(board.toasts, ["Exported PNG"])
                XCTAssertEqual(board.store.mode, .board)
                XCTAssertEqual(board.store.camera, Camera(x: -50, y: -50, z: zoom))
                let (p, image) = try pixels(Data(contentsOf: url))
                let z = multiplier * zoom
                XCTAssertEqual([image.width, image.height], [Int(440 * z), Int(120 * z)])
                XCTAssertEqual(image.colorSpace?.name, CGColorSpace.sRGB)
                let at = { (x: Double, y: Double) in p.color(Int((x + 20) * z), Int((y + 10) * z)) }
                near(at(350, 50), [0, 1, 0, 1], "the picture was waited for")
                let paper = ExportIO.hexToRgb(ThemeColors.of(theme).background)
                let red = at(100, 50)
                XCTAssertGreaterThan(red.components![0], 0.7)
                XCTAssertEqual(red.alpha, 1)
                if background { near(at(-10, 50), [CGFloat(paper.0) / 255, CGFloat(paper.1) / 255, CGFloat(paper.2) / 255, 1]) } else { XCTAssertEqual(at(-10, 50).alpha, 0) }
            }
        }
    }

    /// The page has the size of the crop at 1x whatever the resolution of the picture on it.
    func testPdf() async throws {
        let board = try board(2)
        for multiplier in [1.0, 4] {
            ExportIO.beginExport(board.store)
            board.store.setCrop(Rect(x: -20, y: -10, w: 440, h: 120))
            let url = dir.appending(path: "a\(multiplier).pdf")
            let asked = IOBoard.panels(save: url)
            let ok = await ExportIO.exportAndDownload(board.app, .init(format: .pdf, multiplier: multiplier, background: false))
            XCTAssertTrue(ok)
            XCTAssertEqual(asked.types, ["com.adobe.pdf"])
            XCTAssertEqual(board.toasts.last, "Exported PDF")
            let data = try Data(contentsOf: url)
            let source = try PdfSource(data)
            let size = try source.pageSize(1)
            XCTAssertEqual(size.width, 440 * 2 * 0.75, accuracy: 1e-3)
            XCTAssertEqual(size.height, 120 * 2 * 0.75, accuracy: 1e-3)
            XCTAssertNotNil(data.range(of: Data("/Width \(Int(880 * multiplier)) /Height \(Int(240 * multiplier))".utf8)))
            let image = try source.draw(1, 1, 0, 0, 660, 180)
            let p = try XCTUnwrap(PixelBuffer(660, 180))
            try XCTUnwrap(p.context()).draw(image, in: CGRect(x: 0, y: 0, width: 660, height: 180))
            near(p.color(Int(370 * 1.5), 90), [0, 1, 0, 1])
            near(p.color(8, 90), [1, 1, 1, 1], "always on paper")
            if let out = PDFStampTests.out {
                try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
                try data.write(to: out.appending(path: "export-\(Int(multiplier)).pdf"))
            }
        }
    }

    func testRefusalsAndCancel() async throws {
        let empty = IOBoard()
        let asked = IOBoard.panels(save: nil)
        empty.store.setMode(.export)
        let nothing = await ExportIO.exportAndDownload(empty.app, .init())
        XCTAssertFalse(nothing)
        XCTAssertEqual(empty.toasts, ["There is nothing to export."])
        XCTAssertEqual(asked.names, [])
        let board = try board()
        ExportIO.beginExport(board.store)
        let cancelled = await ExportIO.exportAndDownload(board.app, .init())
        XCTAssertFalse(cancelled)
        XCTAssertEqual(board.toasts, [])
        XCTAssertEqual(board.store.mode, .export, "still there to try again")
        _ = IOBoard.panels(save: URL(filePath: "/nonexistent/a.png"))
        let failed = await ExportIO.exportAndDownload(board.app, .init())
        XCTAssertFalse(failed)
        XCTAssertEqual(board.toasts, ["The file could not be saved there. Choose another place."])
        XCTAssertEqual(board.store.mode, .export)
    }

    /// The largest picture there is: 64 million pixels.
    func testTheLargest() async throws {
        let board = try board()
        ExportIO.beginExport(board.store)
        board.store.setCrop(Rect(x: 0, y: 0, w: 20000, h: 20000))
        let start = ContinuousClock.now
        for format in ExportIO.ExportFormat.allCases {
            let data = try await ExportIO.exportData(board.app, .init(format: format, multiplier: 4))
            if format == .png {
                let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
                let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
                XCTAssertEqual(info?[kCGImagePropertyPixelWidth] as? Int, 8000)
                XCTAssertEqual(info?[kCGImagePropertyPixelHeight] as? Int, 8000)
            } else {
                XCTAssertEqual(try PdfSource(data).pageSize(1).width, 14400, accuracy: 0.01)
            }
        }
        print("TIME 64 MP as PNG and PDF:", ContinuousClock.now - start)
    }
}
