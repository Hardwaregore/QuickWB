import AppKit
import CoreGraphics
import Foundation
import libxml2
import WebKit

/// An SVG image: its size and a sanitised copy of its source (src/render/images.ts svgIntrinsicSize, sanitizeSvgDocument).
struct SvgDocument: Sendable {
    let width: Double
    let height: Double
    let clean: Data
    /// So many copies by way of <use> that drawing it would take for ever.
    let endless: Bool
    private static let maxCopies = 300_000.0

    static let fallbackSize = (width: 300.0, height: 150.0)
    /// Removed: a browser does not show foreignObject on a canvas, and scripts never run in images anyway.
    private static let strip: Set<String> = ["foreignobject", "script"]
    /// How deep data: SVGs nested inside SVGs are sanitised; deeper ones are removed.
    private static let maxNesting = 4

    static func isSvg(_ mime: String) -> Bool { mime.lowercased().hasPrefix("image/svg") }

    /// Also sniffs content without a usable type.
    static func looksLikeSvg(_ data: Data, _ mime: String) -> Bool {
        if isSvg(mime) { return true }
        // Assets without a type are stored as octet-stream.
        guard ["", "text/xml", "application/xml", "application/octet-stream"].contains(mime.lowercased()) else { return false }
        let head = String(decoding: data.prefix(1024), as: UTF8.self)
        return head.range(of: "<svg[\\s>]", options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// nil when it is not an SVG document.
    init?(_ data: Data) {
        var spent = SvgLimits.Spent()
        guard let doc = Self.parse(data, &spent) else { return nil }
        let size = Self.intrinsicSize(doc.root)
        Self.sanitize(doc.root, 0, &spent)
        endless = Self.copies(doc.root) > Self.maxCopies
        if !size.explicit {
            // Set, so that every renderer draws it alike.
            xmlSetProp(doc.root, "width", JSONValue.number(size.width).jsonString())
            xmlSetProp(doc.root, "height", JSONValue.number(size.height).jsonString())
        }
        guard let clean = doc.text else { return nil }
        width = size.width
        height = size.height
        self.clean = clean
    }

    private static func parse(_ data: Data, _ spent: inout SvgLimits.Spent) -> SvgTree? {
        guard let doc = SvgLimits.parse(data, &spent), name(doc.root.pointee.name) == "svg" else { return nil }
        return doc
    }

    /// Without its namespace prefix.
    private static func name(_ name: UnsafePointer<xmlChar>?) -> String { name.map { String(cString: $0).lowercased() } ?? "" }

    private static func value(_ attribute: xmlAttrPtr) -> String {
        guard let text = xmlNodeGetContent(UnsafeMutableRawPointer(attribute).assumingMemoryBound(to: xmlNode.self)) else { return "" }
        defer { xmlFree(text) }
        return String(cString: text)
    }

    private static func value(_ el: xmlNodePtr, _ name: String) -> String? { xmlHasNsProp(el, name, nil).map(value) }

    /// Size from the root's width / height or viewBox; `explicit`: it has an absolute width AND height.
    private static func intrinsicSize(_ root: xmlNodePtr) -> (width: Double, height: Double, explicit: Bool) {
        // Only plain / px lengths are intrinsic ("100%", "10em" are not).
        func length(_ name: String) -> Double? {
            // (A regular expression takes 200 bytes for each character.)
            guard var number = value(root, name)?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
            if number.hasSuffix("px") { number.removeLast(2) }
            guard number.utf8.allSatisfy({ (0x30...0x39).contains($0) || $0 == 0x2E }) else { return nil }
            // parseFloat stops at a second point.
            let parts = number.split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
            return Double(parts.prefix(2).joined(separator: ".")).flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        }
        let w = length("width")
        let h = length("height")
        // (Not all of a million numbers.)
        let box = (value(root, "viewBox") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            .split(maxSplits: 4) { $0.isWhitespace || $0 == "," }.map { Double($0) ?? .nan }
        var ratio: Double?
        if box.count == 4, box[2].isFinite, box[2] > 0, box[3].isFinite, box[3] > 0 { ratio = box[2] / box[3] }
        if let w, let h { return (w, h, true) }
        if let w, let ratio { return (w, w / ratio, false) }
        if let h, let ratio { return (h * ratio, h, false) }
        if ratio != nil { return (box[2], box[3], false) }
        return (fallbackSize.width, fallbackSize.height, false)
    }

    /// Removes foreignObject, script, event handlers and references to anything outside the document, whatever namespace
    /// prefix they use. SVGs embedded as data: URLs are sanitised the same way and embedded again; one that does not parse,
    /// nests too deep or is `endless`, is removed.
    private static func sanitize(_ root: xmlNodePtr, _ depth: Int, _ spent: inout SvgLimits.Spent) {
        var stack = [root]
        while let el = stack.popLast() {
            var nextAttribute = el.pointee.properties
            while let attribute = nextAttribute {
                nextAttribute = attribute.pointee.next
                let name = name(attribute.pointee.name)
                if name.hasPrefix("on") {
                    xmlRemoveProp(attribute)
                } else if name == "href" || name == "src" {
                    let value = value(attribute).trimmingCharacters(in: .whitespacesAndNewlines)
                    if value.hasPrefix("#") { continue }
                    let lower = value.prefix(64).lowercased()
                    if !lower.hasPrefix("data:") {
                        // Never loaded inside an image; a link is only a link.
                        if self.name(el.pointee.name) != "a" { xmlRemoveProp(attribute) }
                    } else if lower.range(of: "^data:\\s*image/svg\\+xml\\s*[;,]", options: .regularExpression) != nil {
                        if depth + 1 < maxNesting, let inner = sanitizeDataURL(value, depth + 1, &spent) {
                            xmlSetNsProp(el, attribute.pointee.ns, attribute.pointee.name, inner)
                        } else {
                            xmlRemoveProp(attribute)
                        }
                    }
                }
            }
            var nextChild = el.pointee.children
            while let child = nextChild {
                nextChild = child.pointee.next
                guard child.pointee.type == XML_ELEMENT_NODE else { continue }
                if strip.contains(name(child.pointee.name)) {
                    xmlUnlinkNode(child)
                    xmlFreeNode(child)
                } else {
                    stack.append(child)
                }
            }
        }
    }

    /// How many more elements there are to draw once every <use> has its copy.
    private static func copies(_ root: xmlNodePtr) -> Double {
        // In document order: where the subtree of each element ends, the ones with an id, and what is used where.
        var ends: [Int] = []
        var ids: [String: Int] = [:]
        var uses: [(at: Int, id: String)] = []
        var stack: [(el: xmlNodePtr?, index: Int)] = [(root, 0)]
        while let (el, index) = stack.popLast() {
            guard let el else {
                ends[index] = ends.count
                continue
            }
            let own = ends.count
            ends.append(own + 1)
            if let id = value(el, "id"), ids[id] == nil { ids[id] = own }
            if name(el.pointee.name) == "use" {
                var link = el.pointee.properties
                while let attribute = link, name(attribute.pointee.name) != "href" { link = attribute.pointee.next }
                if let link = link.map(value), link.hasPrefix("#") { uses.append((own, String(link.dropFirst()))) }
            }
            stack.append((nil, own))
            var child = el.pointee.last
            while let next = child {
                if next.pointee.type == XML_ELEMENT_NODE { stack.append((next, 0)) }
                child = next.pointee.prev
            }
        }
        if uses.isEmpty { return 0 }
        var known: [Int: Double] = [:]
        func count(_ i: Int, _ depth: Int) -> Double {
            if let n = known[i] { return n }
            if depth > 100 { return .infinity }
            // (One that uses itself is not drawn.)
            known[i] = 0
            var n = Double(ends[i] - i)
            // The first one in it.
            var (u, above) = (0, uses.count)
            while u < above {
                let middle = (u + above) / 2
                if uses[middle].at < i { u = middle + 1 } else { above = middle }
            }
            // (No further than it takes to see that there are too many.)
            while u < uses.count, uses[u].at < ends[i], n - (i == 0 ? Double(ends.count) : 0) <= maxCopies {
                if let target = ids[uses[u].id] { n += count(target, depth + 1) }
                u += 1
            }
            known[i] = n
            return n
        }
        return count(0, 0) - Double(ends.count)
    }

    private static func sanitizeDataURL(_ url: String, _ depth: Int, _ spent: inout SvgLimits.Spent) -> String? {
        guard let comma = url.firstIndex(of: ",") else { return nil }
        let payload = String(url[url.index(after: comma)...])
        let data: Data?
        let head = url[..<comma].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if head.hasSuffix("base64"), head.dropLast(6).trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix(";") {
            data = Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
        } else {
            data = payload.removingPercentEncoding.map { Data($0.utf8) }
        }
        guard let data, let doc = parse(data, &spent), copies(doc.root) <= maxCopies else { return nil }
        sanitize(doc.root, depth, &spent)
        return doc.text.map { "data:image/svg+xml;base64," + $0.base64EncodedString() }
    }
}

/// An SVG as a one-page document, so that PdfPageCache keeps it sharp at any zoom.
final class SvgSource: PageSource, Sendable {
    let document: SvgDocument
    fileprivate let file: OwnThread.File
    /// Ways to draw it, each of which may be too hard.
    fileprivate enum Way { static let web = 0, simple = 1 }
    /// Seconds to wait for either.
    fileprivate static let patience = 8.0
    var numPages: Int { 1 }

    init(_ data: Data) throws {
        guard let document = SvgDocument(data) else { throw PdfPageCache.PageError.unreadable }
        self.document = document
        file = OwnThread.File(document.clean)
    }

    func size(_ page: Int) async throws -> PageSize { PageSize(width: document.width, height: document.height) }

    func render(_ page: Int, _ scale: Double, _ x: Double, _ y: Double, _ width: Int, _ height: Int) async throws -> CGImage {
        let place = SvgPlace(x: x, y: y, width: width, height: height, fullWidth: document.width * scale, fullHeight: document.height * scale)
        switch await SvgRenderer.shared.render(self, place) {
        case .image(let image): return image
        case .broken: throw PdfPageCache.PageError.unreadable
        case .unavailable:
            if document.endless { throw PdfPageCache.PageError.unreadable }
            do {
                return try await OwnThread.run(file, Way.simple, seconds: Self.patience) { try self.drawSimply(place) }
            } catch is OwnThread.GaveUp {
                throw PdfPageCache.PageError.unreadable
            }
        }
    }

    /// Without the web engine: the system's own SVG support, which knows less (no markers, no hsl colours, ...).
    func drawSimply(_ place: SvgPlace) throws -> CGImage {
        // (NSImage itself first makes a bitmap of all of it, however little is asked for: 10 GB for a picture zoomed far in.)
        guard let picture = NSImage(data: document.clean)?.representations.first, let buffer = PixelBuffer(place.width, place.height), let ctx = buffer.context()
        else { throw PdfPageCache.PageError.unreadable }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        picture.draw(in: NSRect(x: -place.x, y: Double(place.height) + place.y - place.fullHeight, width: place.fullWidth, height: place.fullHeight))
        guard let image = buffer.image else { throw PdfPageCache.PageError.tooLarge }
        return image
    }
}

/// The pixel rect (x, y, width, height) of a picture that is fullWidth x fullHeight pixels.
struct SvgPlace: Sendable {
    let x: Double
    let y: Double
    let width: Int
    let height: Int
    let fullWidth: Double
    let fullHeight: Double
}

/// Draws SVGs with WebKit, inside an <img> as browsers do: there, nothing in them runs or loads anything (the page around
/// it allows neither scripts nor any address but data:). One at a time.
@MainActor
private final class SvgRenderer: NSObject, WKNavigationDelegate {
    enum Result { case image(CGImage), broken, unavailable }

    static let shared = SvgRenderer()
    /// Tries that failed in a row; after a few of them WebKit is left alone for a minute.
    private var failures = 0
    private var restUntil = ContinuousClock.now
    private var view: WKWebView?
    /// What the page shows.
    private weak var shown: SvgSource?
    private var loading: ((Bool?) -> Void)?
    private var last: Task<Result, Never>?

    func render(_ source: SvgSource, _ place: SvgPlace) async -> Result {
        let before = last
        let task = Task { () -> Result in
            _ = await before?.value
            return await self.run(source, place)
        }
        last = task
        return await task.value
    }

    private func run(_ source: SvgSource, _ place: SvgPlace) async -> Result {
        if source.document.endless || ContinuousClock.now < restUntil || OwnThread.isHopeless(source.file, SvgSource.Way.web) { return .unavailable }
        let view = view ?? makeView()
        let scale = max(1, NSScreen.main?.backingScaleFactor ?? 1)
        view.setFrameSize(NSSize(width: (Double(place.width) / scale).rounded(.up), height: (Double(place.height) / scale).rounded(.up)))
        let style = "left:\(-place.x / scale)px;top:\(-place.y / scale)px;width:\(place.fullWidth / scale)px;height:\(place.fullHeight / scale)px"
        if shown !== source {
            shown = nil
            let html = """
                <!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">\
                <style>html,body{margin:0;overflow:hidden;background:transparent}img{position:absolute;max-width:none}</style>\
                <img style="\(style)" src="data:image/svg+xml;base64,\(source.document.clean.base64EncodedString())">
                """
            guard await load(view, html),
                let width = await call(view, "const i = document.images[0]; try { await i.decode(); } catch {} return i.naturalWidth") as? Double
            else { return give(up: view, source) }
            if !(width > 0) { return .broken }
            shown = source
        } else {
            guard await call(view, "document.images[0].style.cssText = style; return true", ["style": style]) != nil else { return give(up: view, source) }
        }
        guard let image = await snapshot(view) else { return give(up: view, source) }
        failures = 0
        if image.width == place.width && image.height == place.height { return .image(image) }
        // Rounded up, or taken at another scale.
        guard let buffer = PixelBuffer(place.width, place.height), let ctx = buffer.context() else { return .unavailable }
        let k = scale * Double(view.frame.width) / Double(image.width)
        let h = Double(image.height) * k
        ctx.interpolationQuality = k == 1 ? .none : .high
        ctx.draw(image, in: CGRect(x: 0, y: Double(place.height) - h, width: Double(image.width) * k, height: h))
        return buffer.image.map { .image($0) } ?? .unavailable
    }

    private func makeView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.suppressesIncrementalRendering = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        view.setValue(false, forKey: "drawsBackground")
        self.view = view
        return view
    }

    /// It is not tried again: the others wait for their turn.
    private func give(up view: WKWebView, _ source: SvgSource) -> Result {
        OwnThread.giveUp(source.file, SvgSource.Way.web)
        failures += 1
        if failures >= 3 {
            failures = 0
            restUntil = .now + .seconds(60)
        }
        shown = nil
        view.navigationDelegate = nil
        view.stopLoading()
        // Its process would be busy until the app quits, also once the view is gone.
        let kill = NSSelectorFromString("_killWebContentProcessAndResetState")
        if view.responds(to: kill) { view.perform(kill) }
        if self.view === view { self.view = nil }
        return .unavailable
    }

    /// What `start` hands on, or nil after a while: a busy web process does not answer at all.
    private func answer<T>(_ start: (@escaping (T?) -> Void) -> Void) async -> T? {
        await withCheckedContinuation { k in
            var waiting: CheckedContinuation<T?, Never>? = k
            let answer = { (value: T?) in
                waiting?.resume(returning: value)
                waiting = nil
            }
            start(answer)
            Task {
                // (Not while the Mac is asleep.)
                try? await Task.sleep(for: .seconds(SvgSource.patience), clock: .suspending)
                answer(nil)
            }
        }
    }

    private func load(_ view: WKWebView, _ html: String) async -> Bool {
        await answer {
            loading = $0
            view.loadHTMLString(html, baseURL: nil)
        } ?? false
    }

    private func call(_ view: WKWebView, _ body: String, _ arguments: [String: Any] = [:]) async -> Any? {
        await answer { answer in
            view.callAsyncJavaScript(body, arguments: arguments, in: nil, in: .defaultClient) { answer(try? $0.get()) }
        }
    }

    private func snapshot(_ view: WKWebView) async -> CGImage? {
        let configuration = WKSnapshotConfiguration()
        configuration.afterScreenUpdates = true
        return await answer { answer in
            view.takeSnapshot(with: configuration) { image, _ in answer(image?.cgImage(forProposedRect: nil, context: nil, hints: nil)) }
        }
    }

    private func finish(_ ok: Bool) {
        loading?(ok)
        loading = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finish(true) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(false) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(false) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        shown = nil
        finish(false)
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.navigationType == .other && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel
    }
}
