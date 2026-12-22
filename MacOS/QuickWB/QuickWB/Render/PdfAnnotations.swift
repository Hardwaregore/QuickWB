import CoreGraphics
import CoreText
import Foundation
import PDFKit

/// The annotations of a page, as pdf.js 6.5 draws them for the web app (`page.render`, forms not interactive).
///
/// One rule holds against files nobody checked: PDFKit draws an annotation only from its own picture (the appearance stream, a
/// form like any on the page). From the other entries it draws whatever they say: QuadPoints that are not in groups of four are an
/// exception, which ends the app, and a field's text takes 30 MB per thousand points of its size. What has no picture is
/// drawn here, from values read with their type and kept within limits. Kinds without a drawing in pdf.js show nothing.
enum PdfAnnotations {
    /// What the annotations of a page may hold together (see `weigh`), and letters of a text that is drawn.
    private static let most = 1_000_000, mostLetters = 20_000

    /// `ctx` has the page's own coordinates.
    static func draw(_ page: PDFPage, in ctx: CGContext) {
        guard let ref = page.pageRef, let all = ref.dictionary.flatMap({ Entries($0).object("Annots") }) else { return }
        // A list may name the same large thing many times over, and PDFKit copies it each time.
        var left = most
        weigh(all, "Annots", &left)
        var list: CGPDFArrayRef?
        guard left >= 0, CGPDFObjectGetValue(all, .array, &list), let list, case let count = CGPDFArrayGetCount(list), count > 0 else { return }
        let form = ref.document?.catalog.flatMap { Entries($0).entries("AcroForm") }
        let kept = page.annotations
        var next = 0
        for i in 0..<count { autoreleasepool {
            var dict: CGPDFDictionaryRef?
            guard CGPDFArrayGetDictionary(list, i, &dict), let dict else { return }
            let mark = Mark(Entries(dict), form)
            // PDFKit has the same ones in the same order, without those it cannot read.
            let found = kept[next..<min(next + 50, kept.count)].firstIndex { mark.isThat($0) }
            if let found { next = found + 1 }
            let picture = mark.hidden ? .none : mark.picture
            if case .none = picture { return }
            ctx.saveGState()
            // (Highlights, above all. The page itself may take long, and is not kept from others.)
            SeeThrough.briefly {
                switch picture {
                case .none: break
                case .own(let off): if let found { stamp(kept[found], mark.rect, off, ctx) }
                case .drawn(let on): Pen(mark, ctx).draw(on)
                }
            }
            ctx.restoreGState()
        } }
    }

    /// Takes from `left` what PDFKit reads of an annotation, and as often as it does: an action by all ways that lead to it, two
    /// at each of 30 steps being a billion. Negative when that is not enough.
    private static func weigh(_ object: CGPDFObjectRef, _ key: String, _ left: inout Int) {
        if left < 0 { return }
        switch CGPDFObjectGetType(object) {
        case .array:
            var list: CGPDFArrayRef?
            guard CGPDFObjectGetValue(object, .array, &list), let list else { return }
            let count = CGPDFArrayGetCount(list)
            // (An annotation takes 2 KB, a number 100 bytes, a letter one or two.)
            left -= 20 + count
            for i in 0..<count where left >= 0 {
                var v: CGPDFObjectRef?
                // (A place to go to is a list with a page in it.)
                if CGPDFArrayGetObject(list, i, &v), let v, key == "Annots" || key == "Next" || CGPDFObjectGetType(v) != .dictionary { weigh(v, key, &left) }
            }
        case .dictionary:
            var dict: CGPDFDictionaryRef?
            guard CGPDFObjectGetValue(object, .dictionary, &dict), let dict else { return }
            var rest = left - 20
            var seen: Set<Int> = []
            CGPDFDictionaryApplyBlock(dict, { name, value, _ in
                rest -= 1
                let name = String(cString: name)
                if key == "Annots", !read.contains(name) { copy(value, &seen, &rest) }
                else if CGPDFObjectGetType(value) != .dictionary || key == "AA" || key == "AP" || followed.contains(name) { weigh(value, name, &rest) }
                return rest >= 0
            }, nil)
            left = rest
        case .string:
            var text: CGPDFStringRef?
            if CGPDFObjectGetValue(object, .string, &text), let text { left -= CGPDFStringGetLength(text) / 16 }
        default: break
        }
    }
    private static let followed: Set = ["A", "AA", "AP", "MK", "BS", "Next", "Parent"]
    /// What PDFKit reads of an annotation itself.
    private static let read: Set = [
        "Subtype", "Rect", "IRT", "A", "AA", "AC", "AP", "AS", "BC", "BG", "BS", "Border", "C", "CA", "Contents", "DA", "DV", "Dest", "F", "FT", "Ff", "H", "IC", "InkList", "L", "LE",
        "M", "MK", "MaxLen", "NM", "Name", "Open", "Opt", "P", "Parent", "Popup", "Q", "QuadPoints", "R", "RC", "T", "TU", "Type", "V", "Vertices",
    ]

    /// Everything else an annotation has is copied, with all it leads to, each thing once: for each annotation anew, and a call
    /// deeper for each level.
    private static func copy(_ object: CGPDFObjectRef, _ seen: inout Set<Int>, _ left: inout Int) {
        if left < 0 { return }
        switch CGPDFObjectGetType(object) {
        case .array:
            var list: CGPDFArrayRef?
            guard CGPDFObjectGetValue(object, .array, &list), let list, seen.insert(unsafeBitCast(list, to: Int.self)).inserted else { return }
            let count = CGPDFArrayGetCount(list)
            left -= 20 + count
            for i in 0..<count where left >= 0 {
                var v: CGPDFObjectRef?
                if CGPDFArrayGetObject(list, i, &v), let v { copy(v, &seen, &left) }
            }
        case .dictionary:
            var dict: CGPDFDictionaryRef?
            guard CGPDFObjectGetValue(object, .dictionary, &dict), let dict, seen.insert(unsafeBitCast(dict, to: Int.self)).inserted else { return }
            var (rest, met) = (left - 20, seen)
            // (Held once only, or it would be copied at each level.)
            seen = []
            CGPDFDictionaryApplyBlock(dict, { _, value, _ in
                rest -= 1
                copy(value, &met, &rest)
                return rest >= 0
            }, nil)
            (left, seen) = (rest, met)
        case .string:
            var text: CGPDFStringRef?
            if CGPDFObjectGetValue(object, .string, &text), let text { left -= CGPDFStringGetLength(text) / 16 }
        default: break
        }
    }

    /// The appearance stream, the only thing PDFKit draws of an annotation of a kind it does not know.
    private static func stamp(_ annotation: PDFAnnotation, _ rect: CGRect, _ off: Bool, _ ctx: CGContext) {
        let type = annotation.type
        // Without its page it lies where the file says and may be changed in a protected document too. (With it, the page's
        // rotation and corner would count a second time.)
        annotation.page = nil
        annotation.bounds = rect
        if off {
            // Only a button can show its other picture. Nothing is left for it to draw besides.
            for key in ["/MK", "/DA", "/Border", "/V"] { annotation.removeValue(forAnnotationKey: PDFAnnotationKey(rawValue: key)) }
            annotation.type = "Widget"
            annotation.widgetFieldType = .button
            annotation.buttonWidgetState = .offState
        } else {
            annotation.type = "QuickWB"
        }
        annotation.draw(with: .mediaBox, in: ctx)
        annotation.type = type
    }

    /// A dictionary, read with types.
    fileprivate struct Entries {
        let dict: CGPDFDictionaryRef
        init(_ dict: CGPDFDictionaryRef) { self.dict = dict }

        func object(_ key: String) -> CGPDFObjectRef? {
            var v: CGPDFObjectRef?
            return CGPDFDictionaryGetObject(dict, key, &v) ? v.flatMap { CGPDFObjectGetType($0) == .null ? nil : $0 } : nil
        }
        func has(_ key: String) -> Bool { object(key) != nil }
        func entries(_ key: String) -> Entries? {
            var v: CGPDFDictionaryRef?
            return CGPDFDictionaryGetDictionary(dict, key, &v) ? v.map(Entries.init) : nil
        }
        func array(_ key: String) -> CGPDFArrayRef? {
            var v: CGPDFArrayRef?
            return CGPDFDictionaryGetArray(dict, key, &v) ? v : nil
        }
        func isStream(_ key: String) -> Bool {
            var v: CGPDFStreamRef?
            return CGPDFDictionaryGetStream(dict, key, &v)
        }
        func name(_ key: String) -> String? {
            var v: UnsafePointer<CChar>?
            return CGPDFDictionaryGetName(dict, key, &v) ? v.map { String(cString: $0) } : nil
        }
        func text(_ key: String) -> String? {
            var v: CGPDFStringRef?
            return CGPDFDictionaryGetString(dict, key, &v) ? v.flatMap(PdfAnnotations.text) : nil
        }
        func integer(_ key: String) -> Int? {
            var v: CGPDFInteger = 0
            return CGPDFDictionaryGetInteger(dict, key, &v) ? v : nil
        }
        func number(_ key: String) -> Double? {
            var v: CGPDFReal = 0
            return CGPDFDictionaryGetNumber(dict, key, &v) ? PdfAnnotations.held(v) : nil
        }
        func flag(_ key: String) -> Bool {
            var v: CGPDFBoolean = 0
            return CGPDFDictionaryGetBoolean(dict, key, &v) && v != 0
        }
        func numbers(_ key: String) -> [Double]? { array(key).flatMap(PdfAnnotations.numbers) }

        /// Of the field itself, or of those it is part of.
        func inherited<T>(_ read: (Entries) -> T?) -> T? {
            var at = self
            for _ in 0..<32 {
                if let v = read(at) { return v }
                guard let up = at.entries("Parent") else { return nil }
                at = up
            }
            return nil
        }
    }

    /// No page is this large, and Core Graphics counts well up to here.
    fileprivate static func held(_ v: CGPDFReal) -> Double { v.isFinite ? min(max(Double(v), -1e7), 1e7) : 0 }

    /// nil when something else is among them.
    fileprivate static func numbers(_ list: CGPDFArrayRef) -> [Double]? {
        let count = CGPDFArrayGetCount(list)
        var out: [Double] = []
        out.reserveCapacity(count)
        for i in 0..<count {
            var v: CGPDFReal = 0
            guard CGPDFArrayGetNumber(list, i, &v) else { return nil }
            out.append(held(v))
        }
        return out
    }

    fileprivate static func text(_ s: CGPDFStringRef) -> String? {
        // (A letter has two bytes at most here.)
        guard CGPDFStringGetLength(s) <= 50 * mostLetters else { return nil }
        return CGPDFStringCopyTextString(s).map { String(($0 as String).prefix(mostLetters)) }
    }

    /// One annotation: what it is and which picture of it is shown.
    fileprivate struct Mark {
        enum Picture { case none, own(off: Bool), drawn(on: Bool) }

        let e: Entries
        /// AcroForm.
        let form: Entries?
        let type: String
        let rect: CGRect
        let kind: String
        let fieldFlags: Int

        init(_ e: Entries, _ form: Entries?) {
            self.e = e
            self.form = form
            type = e.name("Subtype") ?? ""
            let r = e.numbers("Rect") ?? []
            rect = r.count == 4 ? CGRect(x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1]).standardized : .zero
            kind = type == "Widget" ? e.inherited { $0.name("FT") } ?? "" : ""
            fieldFlags = type == "Widget" ? e.inherited { $0.integer("Ff") } ?? 0 : 0
        }

        func isThat(_ a: PDFAnnotation) -> Bool {
            let b = a.bounds
            func near(_ x: Double, _ y: Double) -> Bool { abs(x - y) <= 0.01 + abs(y) * 1e-5 }
            guard near(b.minX, rect.minX), near(b.maxY, rect.maxY), a.type == type else { return false }
            // (It makes notes smaller.)
            return type == "Text" || near(b.maxX, rect.maxX) && near(b.minY, rect.minY)
        }

        /// Kinds that are drawn from their data, and the others pdf.js knows. What it does not know can be invisible.
        private static let drawn: Set = ["FreeText", "Line", "Square", "Circle", "PolyLine", "Polygon", "Ink", "Highlight", "Underline", "Squiggly", "StrikeOut"]
        private static let known: Set = ["Link", "Popup", "Text", "Widget", "Caret", "Stamp", "FileAttachment", "RichMedia", "Screen", "Sound"]
        var hidden: Bool {
            let flags = e.integer("F") ?? 0
            return flags & (2 | 32) != 0 || flags & 1 != 0 && !Self.known.contains(type) && !Self.drawn.contains(type)
        }
        var isButton: Bool { kind == "Btn" }
        var isRadio: Bool { isButton && fieldFlags & 1 << 15 != 0 }
        var isPush: Bool { isButton && fieldFlags & 1 << 16 != 0 }
        /// The file wants its fields drawn from their values.
        var fresh: Bool { form?.flag("NeedAppearances") == true }

        var picture: Picture {
            let normal = e.entries("AP")
            if isButton && !isPush, fresh && !isRadio || normal?.isStream("N") != true { return button(normal?.entries("N")) }
            if fresh, kind == "Ch" || kind == "Tx" && fieldFlags & 1 << 13 == 0 { return .drawn(on: true) }
            if normal?.isStream("N") == true { return .own(off: false) }
            if let states = normal?.entries("N") {
                if let state = e.name("AS"), states.isStream(state) { return .own(off: state == "Off") }
            }
            return Self.drawn.contains(type) ? .drawn(on: true) : .none
        }

        private func button(_ states: Entries?) -> Picture {
            let value = e.name("AS") ?? (isRadio ? e.entries("Parent")?.name("V") : e.inherited { $0.name("V") ?? $0.text("V") })
            if !fresh, let state = e.name("AS"), states?.isStream(state) == true { return .own(off: state == "Off") }
            let on = value.map { $0 != "Off" } ?? false
            // A radio button needs its states, to know its name.
            guard let states else { return isRadio ? .none : .drawn(on: on) }
            // (Its value may be that of another one of the group.)
            let mine = on && value.map { states.has($0) } == true
            if fresh { return .drawn(on: mine) }
            if mine, let value { return states.isStream(value) ? .own(off: false) : .drawn(on: true) }
            return states.isStream("Off") ? .own(off: true) : .none
        }
    }

    /// Draws one that has no picture.
    fileprivate struct Pen {
        private let mark: Mark
        private let e: Entries
        private let rect: CGRect
        private let ctx: CGContext

        init(_ mark: Mark, _ ctx: CGContext) {
            self.mark = mark
            e = mark.e
            rect = mark.rect
            self.ctx = ctx
        }

        func draw(_ on: Bool) {
            switch mark.type {
            case "Highlight", "Underline", "StrikeOut", "Squiggly": quads()
            case "Line", "Square", "Circle", "PolyLine", "Polygon", "Ink": shape()
            case "FreeText": freeText()
            case "Widget": field(on)
            default: break
            }
        }

        private static let black = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1)

        /// nil: an empty list, which is no colour. `missing` for none or an unknown one.
        private func color(_ e: Entries, _ key: String, _ missing: CGColor?) -> CGColor? {
            guard let list = e.array(key), CGPDFArrayGetCount(list) <= 4, let v = PdfAnnotations.numbers(list) else { return missing }
            return v.isEmpty ? nil : Self.color(v) ?? missing
        }
        private static func color(_ v: [Double]) -> CGColor? {
            let c = v.map { min(max($0, 0), 1) }
            switch c.count {
            case 1: return CGColor(srgbRed: c[0], green: c[0], blue: c[0], alpha: 1)
            case 3: return CGColor(srgbRed: c[0], green: c[1], blue: c[2], alpha: 1)
            case 4: return CGColor(genericCMYKCyan: c[0], magenta: c[1], yellow: c[2], black: c[3], alpha: 1)
            default: return nil
            }
        }
        private var opacity: Double { e.number("CA").flatMap { $0 >= 0 && $0 <= 1 ? $0 : nil } ?? 1 }

        /// Width of the border, 0 without one; nil when nothing is said about it.
        private var border: Double? {
            var width = 1.0
            if e.has("BS") {
                if let style = e.entries("BS"), style.name("Type") ?? "Border" == "Border" { width = style.name("W") != nil ? 0 : style.number("W") ?? 1 }
            } else if let list = e.array("Border") {
                if CGPDFArrayGetCount(list) == 0 { return 0 }
                var v: CGPDFReal = 0
                if CGPDFArrayGetNumber(list, 2, &v) { width = PdfAnnotations.held(v) }
            } else if !e.has("Border") {
                return nil
            }
            if rect.width > 0, rect.height > 0, width > rect.width / 2 || width > rect.height / 2 { return 1 }
            return max(width, 0)
        }

        private func stroke(_ path: CGPath, _ color: CGColor, _ width: Double, _ alpha: Double, points: Int = 2) {
            guard width > 0 else { return }
            ctx.setLineWidth(width)
            SeeThrough.line(ctx, color.copy(alpha: alpha) ?? color, points: points, box: path.boundingBox.insetBy(dx: -10 * width - 1, dy: -10 * width - 1), alone: true) {
                ctx.setStrokeColor($0)
                ctx.addPath(path)
                ctx.strokePath()
            }
        }
        private func fill(_ path: CGPath, _ color: CGColor, _ alpha: Double) {
            ctx.setFillColor(color.copy(alpha: alpha) ?? color)
            ctx.addPath(path)
            ctx.fillPath()
        }

        /// Marked text: four points for each line of it.
        private func quads() {
            guard let v = e.numbers("QuadPoints"), !v.isEmpty, v.count % 8 == 0 else { return }
            let alpha = opacity
            let quads = stride(from: 0, to: v.count, by: 8).map { i in
                let x = stride(from: i, to: i + 8, by: 2).map { v[$0] }, y = stride(from: i + 1, to: i + 8, by: 2).map { v[$0] }
                return CGRect(x: x.min()!, y: y.min()!, width: x.max()! - x.min()!, height: y.max()! - y.min()!)
            }
            if mark.type == "Highlight" {
                ctx.setBlendMode(.multiply)
                let paint = color(e, "C", Self.black) ?? CGColor(srgbRed: 1, green: 1, blue: 0, alpha: 1)
                for q in quads { fill(CGPath(rect: q, transform: nil), paint, alpha) }
                return
            }
            let paint = color(e, "C", Self.black) ?? Self.black
            let squiggly = mark.type == "Squiggly"
            ctx.clip(to: quads.reduce(CGRect.null) { $0.union(squiggly ? $1.insetBy(dx: 0, dy: -$1.height / 3) : $1) })
            // (A step of a zigzag is two points wide.)
            let shown = ctx.boundingBoxOfClipPath
            var steps = 0
            for q in quads {
                let path = CGMutablePath()
                switch mark.type {
                case "Underline":
                    path.move(to: CGPoint(x: q.minX, y: q.minY + 1.3))
                    path.addLine(to: CGPoint(x: q.maxX, y: q.minY + 1.3))
                case "StrikeOut":
                    path.move(to: CGPoint(x: q.minX, y: q.midY))
                    path.addLine(to: CGPoint(x: q.maxX, y: q.midY))
                default:
                    var up = true
                    var x = q.minX + max(((shown.minX - q.minX) / 4).rounded(.down), 0) * 4
                    path.move(to: CGPoint(x: x, y: q.minY + q.height / 6))
                    repeat {
                        x += 2
                        steps += 1
                        up.toggle()
                        path.addLine(to: CGPoint(x: x, y: q.minY + (up ? q.height / 6 : 0)))
                    } while x < min(q.maxX, shown.maxX) && steps < PdfAnnotations.most
                }
                stroke(path, paint, mark.type == "Underline" ? 0.571 : 1, alpha, points: squiggly ? .max : 2)
            }
        }

        private func shape() {
            let line = color(e, "C", Self.black), inside = color(e, "IC", nil), alpha = opacity
            var width = border ?? 0
            if mark.type == "Square" || mark.type == "Circle" {
                if width == 0 && inside == nil { return }
                let box = CGRect(x: rect.minX + width / 2, y: rect.minY + width / 2, width: max(rect.width - width, 0), height: max(rect.height - width, 0))
                let path = mark.type == "Square" ? CGPath(rect: box, transform: nil) : CGPath(ellipseIn: box, transform: nil)
                ctx.clip(to: rect)
                if let inside { fill(path, inside, alpha) }
                return stroke(path, line ?? Self.black, width, alpha)
            }
            if width == 0 { width = 1 }
            // (Each line of a drawing by itself: Core Graphics takes long over many in one path.)
            var lines: [[Double]] = []
            switch mark.type {
            case "Line":
                if let v = e.numbers("L"), v.count == 4 { lines = [v] }
            case "Ink":
                guard let lists = e.array("InkList") else { return }
                for i in 0..<CGPDFArrayGetCount(lists) {
                    var list: CGPDFArrayRef?
                    if CGPDFArrayGetArray(lists, i, &list), let v = list.flatMap(PdfAnnotations.numbers), v.count > 1 { lines.append(v) }
                }
            default:
                if let v = e.numbers("Vertices"), v.count > 1, v.count % 2 == 0 { lines = [v] }
            }
            let paths = lines.map { v in
                let path = CGMutablePath()
                path.move(to: CGPoint(x: v[0], y: v[1]))
                for i in stride(from: 2, to: v.count - 1, by: 2) { path.addLine(to: CGPoint(x: v[i], y: v[i + 1])) }
                return path
            }
            // Shown within Rect, unless the lines lie elsewhere.
            let box = paths.reduce(CGRect.null) { $0.union($1.boundingBox) }.insetBy(dx: -2 * width, dy: -2 * width)
            let shown = rect.intersects(box) ? rect : box
            ctx.clip(to: mark.type == "Line" ? shown.insetBy(dx: -width, dy: -width) : shown)
            for (path, v) in zip(paths, lines) {
                if mark.type.hasPrefix("Poly"), let inside {
                    fill(path, inside, alpha)
                    if line == nil || line == inside { continue }
                }
                stroke(path, line ?? Self.black, width, alpha, points: v.count / 2)
            }
        }

        // MARK: Text

        /// A default appearance: "/Helv 12 Tf 0 g".
        private struct Look {
            var size = 0.0
            var font = "Helvetica"
            var color = Pen.black

            init(_ text: String?) {
                var last: [Substring] = []
                for word in (text ?? "").prefix(1000).replacingOccurrences(of: "/", with: " /").split(whereSeparator: \.isWhitespace) {
                    let v = last.compactMap { Double($0) }.map { PdfAnnotations.held($0) }
                    switch word {
                    case "Tf":
                        if let s = v.last, s > 0 { size = s }
                        if last.count > 1 { font = Self.known(last[last.count - 2].lowercased()) }
                    case "g": if let c = Pen.color(v.suffix(1)) { color = c }
                    case "rg": if v.count >= 3, let c = Pen.color(v.suffix(3)) { color = c }
                    case "k": if v.count >= 4, let c = Pen.color(v.suffix(4)) { color = c }
                    default:
                        last.append(word)
                        continue
                    }
                    last = []
                }
            }

            /// One of the fonts every reader has. (Names from the file are not looked for.)
            private static func known(_ name: String) -> String {
                let bold = name.contains("bo")
                if name.contains("cour") || name.hasPrefix("/cobo") { return bold ? "Courier-Bold" : "Courier" }
                if name.hasPrefix("/ti") || name.contains("times") { return bold ? "Times-Bold" : "Times-Roman" }
                return bold ? "Helvetica-Bold" : "Helvetica"
            }
        }

        /// Text in one font, measured at size 1.
        private struct Letters {
            private let attributes: [NSAttributedString.Key: Any]

            init(_ font: String, _ color: CGColor) {
                attributes = [
                    NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName(font as CFString, 100, nil),
                    NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
                ]
            }

            private func line(_ s: String) -> CTLine { CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: attributes)) }
            func width(_ s: String) -> Double { CTLineGetTypographicBounds(line(s), nil, nil, nil) / 100 }

            func draw(_ s: String, _ x: Double, _ y: Double, _ size: Double, _ ctx: CGContext) {
                guard size > 0, !s.isEmpty else { return }
                ctx.saveGState()
                ctx.translateBy(x: x, y: y)
                ctx.scaleBy(x: size / 100, y: size / 100)
                ctx.textMatrix = .identity
                ctx.textPosition = .zero
                CTLineDraw(line(s), ctx)
                ctx.restoreGState()
            }

            /// Lines of `s` no wider than `width`; nil for more than `most`.
            func wrapped(_ s: String, _ width: Double, most: Int) -> [String]? {
                let text = s as NSString
                let setter = CTTypesetterCreateWithAttributedString(NSAttributedString(string: s, attributes: attributes))
                var out: [String] = []
                var at = 0
                while at < text.length {
                    if out.count >= most { return nil }
                    let n = max(CTTypesetterSuggestLineBreak(setter, at, max(width, 0) * 100), 1)
                    out.append(text.substring(with: NSRange(location: at, length: min(n, text.length - at))))
                    at += n
                }
                return out.isEmpty ? [""] : out
            }
        }

        private static func lines(_ s: String) -> [String] { s.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init) }

        /// Moves the origin to the lower-left corner of the box, turned as MK or Rotate says, and clips to it.
        private func turned() -> CGSize? {
            guard rect.width > 0, rect.height > 0 else { return nil }
            let angle = (e.has("MK") ? e.entries("MK")?.integer("R") : e.integer("Rotate")) ?? 0
            ctx.clip(to: rect)
            ctx.translateBy(x: rect.minX, y: rect.minY)
            switch (angle % 360 + 360) % 360 {
            case 90: ctx.concatenate(CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: rect.width, ty: 0))
            case 180: ctx.concatenate(CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: rect.width, ty: rect.height))
            case 270: ctx.concatenate(CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: rect.height))
            default: return rect.size
            }
            return angle % 180 == 0 ? rect.size : CGSize(width: rect.height, height: rect.width)
        }

        /// The font size for a box of `size`: larger ones would show nothing but a part of a letter.
        private func held(_ font: Double, _ size: CGSize) -> Double { min(font, 10 * max(size.width, size.height)) }

        /// How many lines of `step` a box has room for. (With letters of next to no size more than an Int can say.)
        private func rows(_ size: CGSize, _ step: Double) -> Int {
            let n = size.height / step
            return n >= 1 ? Int(min(n, 5000)) : 0
        }

        private func freeText() {
            guard let text = e.text("Contents"), !text.isEmpty, let size = turned() else { return }
            let look = Look(e.text("DA") ?? mark.form?.text("DA"))
            let letters = Letters("Helvetica", look.color.copy(alpha: opacity) ?? look.color)
            let lines = Self.lines(text), font = held(look.size > 0 ? look.size : 10, size), step = 1.35 * font
            let widest = lines.prefix(1000).map { letters.width($0) * font }.max() ?? 0
            let shrink = min(widest > size.width ? size.width / widest : 1, min(size.height / (step * Double(lines.count)), 1))
            for (i, line) in lines.enumerated() {
                let y = size.height + 0.35 * font - step * Double(i + 1)
                if y < -font { break }
                letters.draw(line, 0, y, font * shrink, ctx)
            }
        }

        private func field(_ on: Bool) {
            guard let size = turned() else { return }
            let look = Look(e.inherited { $0.text("DA") } ?? mark.form?.text("DA"))
            let mk = e.entries("MK")
            let sign = (mk?.text("CA")).flatMap { Self.signs[String($0.prefix(1))] } ?? (mark.isRadio ? "\u{25cf}" : "\u{2713}")
            frame(mk, size, round: mark.isRadio && sign == "\u{25cf}")
            if mark.isButton {
                guard on else { return }
                let letters = Letters("ZapfDingbatsITC", look.color)
                let font = look.size > 0 ? held(look.size, size) : min(size.width, size.height) * 0.8
                letters.draw(sign, (size.width - letters.width(sign) * font) / 2, (size.height - 0.705 * font) / 2, font, ctx)
            } else if mark.kind == "Ch", mark.fieldFlags & 1 << 17 == 0 {
                list(look, size)
            } else {
                value(look, size)
            }
        }
        /// Characters of Zapf Dingbats that boxes are ticked with.
        private static let signs = [
            "3": "\u{2713}", "4": "\u{2714}", "5": "\u{2715}", "6": "\u{2716}", "7": "\u{2717}", "8": "\u{2718}", "H": "\u{2605}", "l": "\u{25cf}", "n": "\u{25a0}",
            "u": "\u{25c6}",
        ]

        private func frame(_ mk: Entries?, _ size: CGSize, round: Bool) {
            guard let mk else { return }
            let line = color(mk, "BC", nil), ground = color(mk, "BG", nil)
            let width = line == nil ? 0 : border ?? 1
            let d = max(min(size.width, size.height) - width, 0)
            let path =
                round
                ? CGPath(ellipseIn: CGRect(x: (size.width - d) / 2, y: (size.height - d) / 2, width: d, height: d), transform: nil)
                : CGPath(rect: CGRect(origin: .zero, size: size), transform: nil)
            if let ground { fill(path, ground, 1) }
            if let line { stroke(path, line, width, 1) }
        }

        private func options() -> [(value: String, shown: String)] {
            guard let list = e.inherited({ $0.array("Opt") }) else { return [] }
            return (0..<min(CGPDFArrayGetCount(list), 5000)).map { i in
                func string(_ list: CGPDFArrayRef, _ i: Int) -> String {
                    var s: CGPDFStringRef?
                    return CGPDFArrayGetString(list, i, &s) ? s.flatMap(PdfAnnotations.text).map { String($0.prefix(500)) } ?? "" : ""
                }
                var pair: CGPDFArrayRef?
                if CGPDFArrayGetArray(list, i, &pair), let pair { return (string(pair, 0), string(pair, 1)) }
                let s = string(list, i)
                return (s, s)
            }
        }
        private var values: String? { e.inherited { $0.text("V") ?? $0.name("V") } ?? e.inherited { $0.text("DV") ?? $0.name("DV") } }

        /// The text of a text field or a pop-up menu.
        private func value(_ look: Look, _ size: CGSize) {
            guard var text = values else { return }
            while text.last?.isWhitespace == true { text.removeLast() }
            if mark.kind == "Ch" { text = options().first { $0.value == text }?.shown ?? text }
            if text.isEmpty { return }
            // 1 in the middle, 2 at the right.
            let align = e.inherited { $0.integer("Q") } ?? mark.form?.integer("Q") ?? 0
            let letters = Letters(look.font, look.color)
            let w = size.width - 4, h = size.height - 2
            if look.size == 0 && (w <= 0 || h <= 0) { return }
            func put(_ s: String, _ y: Double, _ font: Double) {
                let free = size.width - letters.width(s) * font
                letters.draw(s, align == 1 ? free / 2 : align == 2 ? free - 2 : 2, y, font, ctx)
            }
            if mark.kind == "Tx", mark.fieldFlags & 1 << 12 != 0 {
                let paragraphs = Self.lines(text)
                func broken(_ font: Double, _ most: Int) -> [String]? {
                    var out: [String] = []
                    for p in paragraphs {
                        guard out.count < most, let some = letters.wrapped(p, w / font, most: most - out.count) else { return nil }
                        out += some
                    }
                    return out
                }
                var font = held(look.size, size)
                if font == 0 {
                    // The largest at which all of it fits.
                    var low = 0, high = max(Int((h / 16.2).rounded()), min(paragraphs.count, 1000), 1)
                    func fits(_ n: Int) -> Bool { broken(h / Double(n) / 1.35, n * 27 / 20) != nil }
                    while high < 2000, !fits(high) { (low, high) = (high, high * 2) }
                    while low > 0, high - low > 1 {
                        let mid = (low + high) / 2
                        if fits(mid) { high = mid } else { low = mid }
                    }
                    font = h / Double(high) / 1.35
                }
                let step = 1.35 * font, room = rows(size, step) + 2
                var shown: [String] = []
                for p in paragraphs where shown.count < room { shown += letters.wrapped(p, w / font, most: PdfAnnotations.mostLetters) ?? [] }
                for (i, line) in shown.prefix(room).enumerated() { put(line, size.height - 1 - step * Double(i + 1) + 0.35 * font, font) }
                return
            }
            text = Self.lines(text).joined()
            let font = look.size > 0 ? held(look.size, size) : min(h / 1.35, w / max(letters.width(text), 0.01))
            let y = (size.height - 0.925 * font) / 2 + 0.207 * font
            let most = e.inherited { $0.integer("MaxLen") } ?? 0
            guard mark.kind == "Tx", mark.fieldFlags & 1 << 24 != 0, mark.fieldFlags & 1 << 20 == 0, most > 0 else { return put(text, y, font) }
            // A cell for each letter.
            let cell = size.width / Double(most), cells = text.prefix(min(most, 1000))
            let start = align == 1 ? Double((most - cells.count) / 2) * cell : align == 2 ? size.width - cell * Double(cells.count) : 0
            for (i, c) in cells.enumerated() { letters.draw(String(c), start + cell * (Double(i) + 0.5) - letters.width(String(c)) * font / 2, y, font, ctx) }
        }

        /// A list of which some are chosen.
        private func list(_ look: Look, _ size: CGSize) {
            let all = options(), chosen = values
            if all.isEmpty { return }
            let letters = Letters(look.font, look.color)
            var font = held(look.size, size)
            if font == 0 {
                let widest = all.prefix(1000).map { letters.width($0.shown) }.max() ?? 0
                font = min((size.height - 1) / Double(all.count) / 1.35, max(size.width - 4, 0) / max(widest, 0.01))
            }
            guard font > 0 else { return }
            let step = 1.35 * font, fit = rows(size, step)
            let picked = e.array("I").flatMap(PdfAnnotations.numbers)?.map { Int($0) }.filter { all.indices.contains($0) } ?? all.indices.filter { all[$0].value == chosen }
            let first = picked.isEmpty ? 0 : min(max(picked.max()! - fit + 1, 0), picked.min()!)
            for i in first..<min(first + fit + 1, all.count) {
                let bottom = size.height - Double(i - first + 1) * step
                if picked.contains(i) { fill(CGPath(rect: CGRect(x: 1, y: bottom, width: size.width, height: step), transform: nil), CGColor(srgbRed: 0.6, green: 0.757, blue: 0.855, alpha: 1), 1) }
                letters.draw(all[i].shown, 2, bottom + 0.175 * font, font, ctx)
            }
        }
    }
}
