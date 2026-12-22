import AppKit
import ObjectiveC
import WebKit
import XCTest
@testable import QuickWB

/// Copy on the web app in Safari's engine, paste here, and the reverse. The page is the real one, from a throwaway server:
///   node Tools/server/start.mjs   then QUICKWB_TEST_SERVER=<its url>
/// Nothing comes on screen, and the page gets a pasteboard of its own: the user's clipboard is not touched.
@MainActor final class IOClipboardWebTests: XCTestCase {
    private var web: WKWebView!
    private var window: NSWindow!
    private var board: NSPasteboard!
    private let loading = Loading()

    private final class Loading: NSObject, WKNavigationDelegate {
        var problem: String?
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { problem = "\(error)" }
    }

    override func setUp() async throws {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"], let url = URL(string: text) else {
            throw XCTSkip("only with QUICKWB_TEST_SERVER")
        }
        ShellTestSupport.prepare()
        board = NSPasteboard.ioInstead()
        ClipboardIO.pasteboard = board
        ClipboardIO.webOrigin = { ClipboardIO.origin(url) }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(
            WKUserScript(source: "localStorage.setItem('quickwb.signin-prompted','1')", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800), configuration: config)
        web.navigationDelegate = loading
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.borderless], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = web
        web.load(URLRequest(url: try XCTUnwrap(URL(string: url.absoluteString + "#board"))))
        try await wait("document.documentElement.dataset.ready === 'true' && !!window.__quickwb")
    }

    override func tearDown() async throws {
        web = nil
        window = nil
    }

    private func js(_ code: String) async throws -> Any? { try await web.callAsyncJavaScript(code, contentWorld: .page) }

    private func wait(_ condition: String) async throws {
        for _ in 0..<600 {
            if (try? await js("return (\(condition)) === true")) as? Bool == true { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        let state = try? await js("return location.href + ' ' + JSON.stringify(document.documentElement.dataset) + ' ' + document.body?.innerText.slice(0, 300)")
        throw IOTest.Timeout(what: "\(condition) at \(state ?? "nothing"), \(web.url?.absoluteString ?? "no address"), \(loading.problem ?? "")")
    }

    func testFromTheWebAndBack() async throws {
        // A picture, a drawing with text and a line, selected on the web and copied there.
        _ = try await js("""
            const { store } = window.__quickwb;
            const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
            store.assets.put({ id: 'webpic', name: 'dot.png', mime: 'image/png', blob: new Blob([png], { type: 'image/png' }) });
            const style = { ...store.prefs };
            const base = { rotation: 0, style };
            store.addElements([
              { id: 'a', type: 'rect', x: 0, y: 0, w: 100, h: 50, text: 'é漢 label', ...base },
              { id: 'b', type: 'image', x: 200, y: 0, w: 40, h: 40, assetId: 'webpic', ...base },
              { id: 'c', type: 'line', x: 0, y: 100, w: 10, h: 10, points: [0, 0, 10, 10], ...base },
            ]);
            store.commit();
            store.setSelection(['a', 'b', 'c']);
            """)
        // The page prepares the picture a moment after it was selected.
        try await Task.sleep(for: .milliseconds(400))
        let count = board.changeCount
        web.perform(NSSelectorFromString("copy:"), with: nil)
        try await IOTest.until("the page to copy") { self.board.changeCount != count && self.board.types?.contains(WebClipboard.webkit) == true }
        XCTAssertEqual(board.string(forType: .string), "é漢 label")

        let mac = IOBoard()
        await ClipboardIO.paste(mac.app)
        XCTAssertEqual(mac.toasts, [])
        XCTAssertEqual(mac.store.elements.map(\.type), [.rect, .image, .line])
        XCTAssertEqual(mac.store.elements.first?.text, "é漢 label")
        XCTAssertEqual(mac.store.assets.get("webpic")?.data.count, 70)

        // And back, with something of this side.
        mac.store.assets.put(IOTest.asset("macpic"))
        mac.store.addElements([IOTest.image("macpic"), Elements.createText(Point(0, 300), "from the Mac 😀", Elements.defaultPrefs())], select: true)
        mac.store.commit()
        mac.store.setSelection(Set(mac.store.elements.map(\.id)))
        XCTAssertTrue(ClipboardIO.copySelection(mac.app))
        _ = try await js("window.__quickwb.store.setElements([]); window.__quickwb.store.commit()")
        web.perform(NSSelectorFromString("paste:"), with: nil)
        try await wait("window.__quickwb.store.elements.length === 5")
        let got = try await js("""
            const { store } = window.__quickwb;
            const blob = store.assets.get('macpic').blob;
            return JSON.stringify([store.elements.map((e) => e.type), store.elements[4].text, await blob.text(), blob.type]);
            """) as? String
        XCTAssertEqual(got, #"[["rect","image","line","image","text"],"from the Mac 😀","bytes","image/png"]"#)

        // Text and pictures of other apps go in as ever.
        board.clearContents()
        board.setString("plain", forType: .string)
        web.perform(NSSelectorFromString("paste:"), with: nil)
        try await wait("window.__quickwb.store.elements.length === 6")
        XCTAssertTrue(NSPasteboard.ioRealIsUntouched())
    }
}

extension NSPasteboard {
    private nonisolated(unsafe) static var instead: NSPasteboard?
    private nonisolated(unsafe) static var realCount = 0

    /// From now on the general pasteboard of this process is another one.
    static func ioInstead() -> NSPasteboard {
        if let instead { return instead }
        realCount = NSPasteboard.general.changeCount
        let made = NSPasteboard(name: .init("quickwb-test-\(UUID().uuidString)"))
        instead = made
        for (from, to) in [("generalPasteboard", #selector(NSPasteboard.ioGeneral)), ("pasteboardWithName:", #selector(NSPasteboard.ioNamed(_:)))] {
            method_exchangeImplementations(
                class_getClassMethod(NSPasteboard.self, NSSelectorFromString(from))!, class_getClassMethod(NSPasteboard.self, to)!)
        }
        return made
    }
    static func ioRealIsUntouched() -> Bool { ioGeneral().changeCount == realCount }

    @objc private class func ioGeneral() -> NSPasteboard { instead! }
    @objc private class func ioNamed(_ name: NSPasteboard.Name) -> NSPasteboard { name == .general ? instead! : ioNamed(name) }
}
