import CoreGraphics
import Foundation

/// Draws pictures onto pages of a PDF file and adds copies of pages, leaving everything else in it as it is: vectors, text,
/// links, forms, outline, rotation and page boxes.
final class PdfStamper {
    private let file: PdfFile
    /// Balance of q and Q in the content of the original pages, by page index.
    private let original: OwnThread.Kept<CGPDFDocument>
    private let given: OwnThread.File

    final class Page {
        fileprivate let number: Int
        fileprivate var dict: PdfDict
        /// Its own number in the original, from 1; a copy has that of what it is a copy of.
        let source: Int
        fileprivate let resources: PdfObject
        fileprivate var drawn: Data = Data()
        fileprivate var pictures: [(name: String, object: PdfObject)] = []
        fileprivate var multiplies = false
        /// The shown part of the page, in its own coordinates.
        let box: PdfGeometry.PdfBox
        let rotation: Int

        fileprivate init(_ number: Int, _ dict: PdfDict, _ source: Int, _ resources: PdfObject, _ box: PdfGeometry.PdfBox, _ rotation: Int) {
            self.number = number; self.dict = dict; self.source = source; self.resources = resources; self.box = box; self.rotation = rotation
        }

        /// As it is shown, in points.
        var size: PageSize {
            let sideways = rotation == 90 || rotation == 270
            return PageSize(width: sideways ? box.height : box.width, height: sideways ? box.width : box.height)
        }
    }

    /// The pages of the original.
    private(set) var pages: [Page] = []
    private var copies: [Page] = []

    init(_ data: Data) throws {
        file = try PdfFile(data)
        given = OwnThread.File(data)
        let count: Int
        (original, count) = try Self.opened(given)
        guard let root = file.dict(file.trailer["Root"]) else { throw PdfEditFailure.damaged }
        var seen = Set<Int>()
        try walk(root["Pages"], [:], &seen, 0)
        // The system counts the same pages: then these are the ones the board shows.
        guard !pages.isEmpty, count == pages.count, !file.isExhausted else { throw PdfEditFailure.damaged }
    }

    /// The document as the system reads it, and its number of pages.
    private static func opened(_ file: OwnThread.File) throws -> (OwnThread.Kept<CGPDFDocument>, Int) {
        try system(file, -1) {
            guard let doc = CGDataProvider(data: file.data as CFData).flatMap({ CGPDFDocument($0) }) else { throw PdfEditFailure.damaged }
            return (OwnThread.Kept(doc), doc.numberOfPages)
        }
    }

    /// Something the system does with the file.
    private static func system<T>(_ file: OwnThread.File, _ part: Int, _ work: @escaping () throws -> T) throws -> T {
        do {
            return try OwnThread.wait(file, part, seconds: PdfSource.patience, work)
        } catch is OwnThread.GaveUp {
            throw PdfEditFailure.damaged
        }
    }

    private static let inherited = ["Resources", "MediaBox", "CropBox", "Rotate"]

    private func walk(_ node: PdfObject?, _ above: [String: PdfObject], _ seen: inout Set<Int>, _ depth: Int) throws {
        guard case .ref(let number, _)? = node, depth < 100 else { throw PdfEditFailure.unsupported }
        guard let d = file.dict(node) else { return }
        // A node that is met again would be its own ancestor, or a page used twice: that cannot be changed on its own.
        guard seen.insert(number).inserted else { throw PdfEditFailure.unsupported }
        var values = above
        for key in Self.inherited { if let v = d[key], !file.resolve(v).isNull { values[key] = v } }
        if let kids = file.resolve(d["Kids"]).array, d["Type"]?.isName("Page") != true {
            for kid in kids { try walk(kid, values, &seen, depth + 1) }
            return
        }
        let media = box(values["MediaBox"]) ?? PdfGeometry.PdfBox(x: 0, y: 0, width: 612, height: 792)
        let crop = box(values["CropBox"]) ?? media
        pages.append(Page(
            number, d, pages.count + 1, values["Resources"] ?? .dict(PdfDict()), PdfGeometry.visibleBox(crop, media),
            PdfGeometry.normalizeRotation(file.resolve(values["Rotate"]).double ?? 0)))
    }

    private func box(_ object: PdfObject?) -> PdfGeometry.PdfBox? {
        guard let a = file.resolve(object).array?.prefix(4).map({ file.resolve($0).double ?? .nan }), a.count == 4, a.allSatisfy(\.isFinite) else { return nil }
        return PdfGeometry.PdfBox(x: a[0], y: a[1], width: a[2] - a[0], height: a[3] - a[1])
    }

    // MARK: Copies

    /// A copy of an original page, put behind it and behind its earlier copies. Make them before drawing anything.
    func copy(_ page: Page) -> Page {
        var d = page.dict
        // Places in the structure and article threads belong to one page only.
        for key in ["StructParents", "B", "Tabs", "PieceInfo"] { d[key] = nil }
        let number: Int
        if case .ref(let n, _) = file.add(.dict(d)) { number = n } else { number = 0 }
        // (With too much to copy save() refuses the file.)
        if (try? file.charge(d.keys.count)) != nil, let notes = file.resolve(d["Annots"]).array {
            // An annotation belongs to one page as well.
            d["Annots"] = .array(notes.compactMap { note in
                guard var a = file.dict(note), a["Subtype"]?.isName("Popup") != true, (try? file.charge(a.keys.count)) != nil else { return nil }
                a["P"] = .ref(number, 0)
                for key in ["Popup", "StructParent", "NM", "IRT"] { a[key] = nil }
                return file.add(.dict(a))
            })
        }
        file.set(number, .dict(d))
        let copy = Page(number, d, page.source, page.resources, page.box, page.rotation)
        copies.append(copy)
        return copy
    }

    /// Hooks the copies into the page tree.
    private func insertCopies() throws {
        for source in Set(copies.map(\.source)) {
            let page = pages[source - 1]
            guard case .ref(let parent, _)? = page.dict["Parent"], var node = file.dict(page.dict["Parent"]), var kids = file.resolve(node["Kids"]).array else { continue }
            // (The list is copied as it is, which is quick.)
            try file.charge(node.keys.count + kids.count / 16)
            let mine = copies.filter { $0.source == source }
            let at = kids.firstIndex { if case .ref(page.number, _) = $0 { true } else { false } } ?? kids.count - 1
            kids.insert(contentsOf: mine.map { .ref($0.number, 0) }, at: at + 1)
            node["Kids"] = .array(kids)
            file.set(parent, .dict(node))
            // Every node above counts its pages.
            var up: PdfObject? = page.dict["Parent"]
            for _ in 0..<100 {
                guard case .ref(let n, _)? = up, var d = file.dict(up) else { break }
                try file.charge(d.keys.count)
                d["Count"] = .number((file.resolve(d["Count"]).int ?? 0) + mine.count)
                file.set(n, .dict(d))
                up = d["Parent"]
            }
        }
    }

    // MARK: Drawing

    /// Draws a picture over a page. `part`: where, as fractions of the page as it is shown. `multiply`: like ink, so that
    /// what is under it stays readable.
    func draw(_ pixels: PixelBuffer, on page: Page, part: UnitRect, multiply: Bool) throws {
        let (color, alpha) = Self.planes(pixels)
        var mask = PdfDict(["Type": .name("XObject"), "Subtype": .name("Image"), "Width": .number(pixels.width), "Height": .number(pixels.height)])
        mask["BitsPerComponent"] = .number(8)
        mask["Filter"] = .name("FlateDecode")
        var picture = mask
        mask["ColorSpace"] = .name("DeviceGray")
        picture["ColorSpace"] = .name("DeviceRGB")
        if let alpha { picture["SMask"] = file.add(mask, try Flate.deflated(alpha)) }
        let object = file.add(picture, try Flate.deflated(color))
        let name = "QwbIm\(page.pictures.count)"
        page.pictures.append((name, object))

        let at = PdfGeometry.stampPlacement(page.box, Double(page.rotation), part)
        let angle = Double(at.rotate) * .pi / 180
        let c = cos(angle), s = sin(angle)
        let matrix = [at.width * c, at.width * s, -at.height * s, at.height * c, at.x, at.y].map(Self.number).joined(separator: " ")
        page.multiplies = page.multiplies || multiply
        page.drawn.append(contentsOf: "q \(multiply ? "/QwbMultiply gs " : "")\(matrix) cm /\(name) Do Q\n".utf8)
    }

    private static func number(_ v: Double) -> String {
        // Six decimals: a matrix of a small picture has small numbers.
        guard v.isFinite else { return "0" }
        let whole = v.rounded(.towardZero)
        let rest = Int(((v - whole).magnitude * 1e6).rounded())
        if rest == 0 { return String(Int(max(-1e15, min(1e15, whole)))) }
        if rest == 1_000_000 { return String(Int(max(-1e15, min(1e15, v.rounded())))) }
        var digits = String(rest + 1_000_000).dropFirst()
        while digits.last == "0" { digits.removeLast() }
        return (v < 0 ? "-" : "") + "\(Int(min(1e15, whole.magnitude))).\(digits)"
    }

    /// Colours with the alpha taken out, and the alpha, unless the picture has no transparency.
    private static func planes(_ p: PixelBuffer) -> (Data, Data?) {
        let count = p.width * p.height
        var color = Data(count: count * 3), alpha = Data(count: count)
        var opaque = true
        color.withUnsafeMutableBytes { (c: UnsafeMutableRawBufferPointer) in
            alpha.withUnsafeMutableBytes { (a: UnsafeMutableRawBufferPointer) in
                var i = 0
                for y in 0..<p.height {
                    let row = p.base.advanced(by: y * p.bytesPerRow).assumingMemoryBound(to: UInt32.self)
                    for x in 0..<p.width {
                        let v = row[x]
                        let k = p.opaque ? 255 : v >> 24
                        a[i] = UInt8(k)
                        if k == 255 {
                            c[i * 3] = UInt8(v >> 16 & 255)
                            c[i * 3 + 1] = UInt8(v >> 8 & 255)
                            c[i * 3 + 2] = UInt8(v & 255)
                        } else {
                            opaque = false
                            if k > 0 {
                                c[i * 3] = UInt8(min(255, ((v >> 16 & 255) * 255 + k / 2) / k))
                                c[i * 3 + 1] = UInt8(min(255, ((v >> 8 & 255) * 255 + k / 2) / k))
                                c[i * 3 + 2] = UInt8(min(255, ((v & 255) * 255 + k / 2) / k))
                            }
                        }
                        i += 1
                    }
                }
            }
        }
        return (color, opaque ? nil : alpha)
    }

    /// Puts what was drawn on a page into its object.
    private func finish(_ page: Page) throws {
        var d = page.dict
        // The original drawing between q and Q, as many as it takes to undo what it leaves open.
        let original = original
        let (lowest, last) = try Self.system(given, -1 - page.source) { Self.balance(original.object, page.source) }
        let before = Data((String(repeating: "q ", count: 1 - lowest) + "\n").utf8)
        var after = Data(("\n" + String(repeating: "Q ", count: 1 - lowest + last) + "\n/Artifact BMC\n").utf8)
        after.append(page.drawn)
        after.append(contentsOf: "EMC\n".utf8)
        var contents: [PdfObject] = []
        if let given = d["Contents"] {
            switch file.resolve(given) {
            case .array(let parts): contents = parts
            case .stream: contents = [given]
            default: break
            }
        }
        d["Contents"] = .array([file.add(PdfDict(), before)] + contents + [file.add(PdfDict(), after)])

        // Its own resources: the ones it has may be shared.
        var resources = file.dict(page.resources) ?? PdfDict()
        var objects = file.dict(resources["XObject"]) ?? PdfDict()
        try file.charge(d.keys.count + contents.count + resources.keys.count + objects.keys.count)
        for p in page.pictures { objects[p.name] = p.object }
        resources["XObject"] = .dict(objects)
        if page.multiplies {
            var states = file.dict(resources["ExtGState"]) ?? PdfDict()
            try file.charge(states.keys.count)
            states["QwbMultiply"] = .dict(PdfDict(["Type": .name("ExtGState"), "BM": .name("Multiply")]))
            resources["ExtGState"] = .dict(states)
        }
        d["Resources"] = .dict(resources)
        file.set(page.number, .dict(d))
    }

    /// Of the q and Q operators of a page: the lowest depth reached (0 or less) and the one at the end.
    private static func balance(_ doc: CGPDFDocument, _ page: Int) -> (lowest: Int, last: Int) {
        final class Depth { var now = 0, lowest = 0 }
        guard let page = doc.page(at: page), let table = CGPDFOperatorTableCreate() else { return (0, 0) }
        defer { CGPDFOperatorTableRelease(table) }
        CGPDFOperatorTableSetCallback(table, "q") { _, info in
            if let info { Unmanaged<Depth>.fromOpaque(info).takeUnretainedValue().now += 1 }
        }
        CGPDFOperatorTableSetCallback(table, "Q") { _, info in
            guard let info else { return }
            let depth = Unmanaged<Depth>.fromOpaque(info).takeUnretainedValue()
            depth.now -= 1
            depth.lowest = min(depth.lowest, depth.now)
        }
        let depth = Depth()
        let stream = CGPDFContentStreamCreateWithPage(page)
        defer { CGPDFContentStreamRelease(stream) }
        let scanner = CGPDFScannerCreate(stream, table, Unmanaged.passUnretained(depth).toOpaque())
        defer { CGPDFScannerRelease(scanner) }
        _ = withExtendedLifetime(depth) { CGPDFScannerScan(scanner) }
        // A page that says nonsense is left alone.
        return (max(-64, depth.lowest), max(max(-64, depth.lowest), min(64, depth.now)))
    }

    /// The new file. Throws when the system cannot read it as it should be.
    func save() throws -> Data {
        try insertCopies()
        for page in pages + copies where !page.pictures.isEmpty { try finish(page) }
        if file.isExhausted { throw PdfEditFailure.damaged }
        let out = file.write()
        guard try Self.opened(OwnThread.File(out)).1 == pages.count + copies.count else { throw PdfEditFailure.damaged }
        return out
    }
}
