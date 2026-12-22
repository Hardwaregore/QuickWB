import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import QuickWB

final class MathDrawTests: XCTestCase {
    /// The web app's drawing (Tools/golden/math-draw.gen.mjs) and ours, compared in cells of 8 x 8 px.
    func testLooksLikeTheWebApp() throws {
        XCTAssertTrue(MathEngine.loadMathNow())
        let fixture = try Fixtures.json("math-draw")
        let scale = fixture["scale"]!.doubleValue!, pad = fixture["pad"]!.doubleValue!, cell = fixture["cell"]!.intValue!
        for (k, c) in fixture["cases"]!.arrayValue!.enumerated() {
            let c = c.arrayValue!, tex = c[0].stringValue!, w = c[1].intValue!, h = c[2].intValue!
            let g = try XCTUnwrap(MathEngine.typeset(tex, true)?.graphic, tex)
            let ctx = try XCTUnwrap(CGContext(
                data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
            ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
            // y down, as on the board.
            ctx.translateBy(x: 0, y: CGFloat(h))
            ctx.scaleBy(x: 1, y: -1)
            ctx.translateBy(x: pad, y: pad + g.ascent * scale)
            ctx.scaleBy(x: scale, y: scale)
            let text = ctx.textMatrix
            MathDraw.drawGraphic(ctx, g, fixture["color"]!.stringValue!)
            XCTAssertEqual(ctx.textMatrix, text)
            if let dir = ProcessInfo.processInfo.environment["MATH_PNG"], let image = ctx.makeImage(),
                let out = CGImageDestinationCreateWithURL(URL(fileURLWithPath: "\(dir)/mac-\(k).png") as CFURL, UTType.png.identifier as CFString, 1, nil)
            {
                CGImageDestinationAddImage(out, image, nil)
                CGImageDestinationFinalize(out)
            }
            let data = try XCTUnwrap(ctx.data).assumingMemoryBound(to: UInt8.self)
            guard let cells = c[3].arrayValue?.map({ $0.doubleValue! }) else {
                XCTAssertTrue((0..<(w * h)).contains { data[$0 * 4] < 100 }, "nothing drawn: \(tex)")
                continue
            }
            var worst = 0.0
            var i = 0
            for y in stride(from: 0, to: h, by: cell) {
                for x in stride(from: 0, to: w, by: cell) {
                    for channel in 0..<3 {
                        var sum = 0
                        for dy in 0..<cell { for dx in 0..<cell { sum += Int(data[((y + dy) * w + x + dx) * 4 + channel]) } }
                        worst = max(worst, abs(Double(sum) / Double(cell * cell) - cells[i]))
                        i += 1
                    }
                }
            }
            XCTAssertLessThan(worst, 9, "\(tex) differs from the web app")
        }
    }
}
