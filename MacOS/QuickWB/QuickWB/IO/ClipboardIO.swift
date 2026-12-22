import AppKit
import Foundation

/// src/io/clipboard.ts: copy / cut / paste of the board. Text fields and the text editor take these commands themselves; here
/// they are ignored while text is edited and in export mode.
///  - copy/cut: the elements as JSON { elements, sourceId, assets }, as this app keeps them and as the web app's pages find
///    them in Chromium, Safari and Firefox (WebClipboard), and the text of the selected text-bearing elements as plain text.
///    `assets` carries the selection's image/file data as base64 when they total <= 5 MB. Also kept in memory with all of
///    its data, for every window of the app.
///  - paste, in priority order:
///      1. copied elements -> fresh ids -> inserted centred on the pointer if it is over the board, else in the middle of the
///         view; repeated pastes cascade by 16 points. Image/file elements whose asset is not available are dropped, with a
///         toast.
///      2. files and pictures (screenshots, copied images) -> importFiles.
///      3. text -> a text element (current prefs), cap 20000 chars.
@MainActor enum ClipboardIO {
    nonisolated static let clipboardMime = "application/x-quickwb"
    /// Where this app keeps the same JSON (UTF-8).
    nonisolated static let ownType = NSPasteboard.PasteboardType("com.hardwaregore.quickwb.elements")
    private static let maxPasteChars = 20000
    private static let cascadePx = 16.0
    /// Most asset bytes carried inside a clipboard payload.
    private static let maxClipAssetBytes = 5 * 1024 * 1024

    /// The pasteboard in use (tests give their own).
    static var pasteboard = NSPasteboard.general {
        // Its count says nothing about another one.
        didSet { memory = nil }
    }
    /// Safari shows a page only what a page of the same site copied: the address of the server in use.
    static var webOrigin: () -> String = { origin(AppModel.shared.serverURL) }

    private struct Clip {
        let elements: [WBElement]
        let assets: [String: Asset]
        let sourceId: String
        /// The pasteboard as it was after copying: anything copied since makes this one old.
        let changeCount: Int
    }

    private static var memory: Clip?
    private static var lastPasteSource: String?
    private static var pasteCount = 0

    /// "https://example.org:8443", as a browser writes it.
    nonisolated static func origin(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? "https"
        let port = url.port.flatMap { (scheme == "https" && $0 == 443) || (scheme == "http" && $0 == 80) ? nil : ":\($0)" } ?? ""
        return "\(scheme)://\(url.host(percentEncoded: true)?.lowercased() ?? "")\(port)"
    }

    private static func ignored(_ app: BoardApp) -> Bool { app.store.mode == .export || app.store.editingId != nil }

    // MARK: Copy

    static func textOf(_ els: some Sequence<WBElement>) -> String {
        els.compactMap(\.text).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: "\n\n")
    }

    /// The payload the web app reads.
    static func serializeClip(_ elements: [WBElement], _ sourceId: String, _ assets: [Asset]) -> Data {
        let fits = assets.reduce(0) { $0 + $1.data.count } <= maxClipAssetBytes
        return JSONValue.object([
            "elements": .array(elements.map(\.json)), "sourceId": .string(sourceId),
            "assets": .array(fits ? assets.map { Serialize.assetToRecord($0).json } : []),
        ]).data()
    }

    /// Puts the selection on the pasteboard. False when nothing is selected.
    @discardableResult static func copySelection(_ app: BoardApp) -> Bool {
        if ignored(app) { return false }
        let els = app.store.selectedElements()
        if els.isEmpty { return false }
        let assets = Serialize.referencedAssetIds(els).sorted().compactMap(app.store.assets.get)
        let sourceId = Elements.newId()
        let data = serializeClip(els, sourceId, assets)
        let json = String(decoding: data, as: UTF8.self)
        let board = pasteboard
        let plain = textOf(els)
        // An empty text would only be in the way of apps that look for something to paste.
        board.declareTypes([ownType, WebClipboard.chromium, WebClipboard.webkit, WebClipboard.firefox] + (plain.isEmpty ? [] : [.string]), owner: nil)
        board.setData(data, forType: ownType)
        board.setData(WebClipboard.chromiumData(clipboardMime, json), forType: WebClipboard.chromium)
        board.setData(WebClipboard.webkitData(clipboardMime, json, origin: webOrigin()), forType: WebClipboard.webkit)
        board.setData(WebClipboard.firefoxData(clipboardMime, json), forType: WebClipboard.firefox)
        if !plain.isEmpty { board.setString(plain, forType: .string) }
        memory = Clip(
            elements: els, assets: Dictionary(assets.map { ($0.id, $0) }, uniquingKeysWith: { $1 }), sourceId: sourceId, changeCount: board.changeCount)
        return true
    }

    static func cutSelection(_ app: BoardApp) {
        if app.store.readOnly { app.store.onRefused?(); return }
        if copySelection(app) { BoardActions.deleteSelection(app.store) }
    }

    // MARK: Paste

    /// Pointer position if it is over the board, else nil (= the middle of the view).
    private static func pasteCenter(_ app: BoardApp) -> Point? {
        app.tools?.pointerWorld().flatMap { $0.x.isFinite && $0.y.isFinite ? $0 : nil }
    }

    /// Insert copies of already-sanitised elements. Image/file elements whose asset is not available are dropped with a toast.
    /// Returns false when there was nothing to paste.
    private static func pasteElements(_ app: BoardApp, _ elements: [WBElement], _ sourceId: String, _ at: Point?) -> Bool {
        let store = app.store
        let usable = elements.filter { el in Serialize.referencedAssetIds([el]).allSatisfy(store.assets.has) }
        let dropped = elements.count - usable.count
        if dropped > 0 {
            let what = dropped == 1 ? "A copied image or file" : "\(dropped) copied images or files"
            app.toast("\(what) could not be pasted: the data is not available here.", .error)
        }
        if usable.isEmpty { return dropped > 0 }
        if sourceId == lastPasteSource { pasteCount += 1 } else {
            lastPasteSource = sourceId
            pasteCount = 0
        }
        let d = cascadePx * Double(pasteCount) / store.camera.z
        let base = at ?? pasteCenter(app) ?? BoardActions.viewportCenter(store)
        BoardActions.insertElements(store, Elements.cloneElements(usable, 0, 0), Point(base.x + d, base.y + d))
        return true
    }

    private static func pasteJson(_ app: BoardApp, _ json: Data, _ at: Point?) -> Bool {
        guard let parsed = try? JSONValue(parsing: json), parsed.objectValue != nil else { return false }
        let elements = Serialize.sanitizeElements(parsed["elements"])
        // Restore assets this board does not have (e.g. copied elsewhere) from the payload.
        let missing = Serialize.referencedAssetIds(elements).filter { !app.store.assets.has($0) }
        if !missing.isEmpty { for asset in Serialize.sanitizeAssetRecords(parsed["assets"], missing) { app.store.assets.put(asset) } }
        let sourceId = Serialize.prefix(parsed["sourceId"]?.stringValue ?? String(decoding: json.prefix(64), as: UTF8.self), 64)
        return pasteElements(app, elements, sourceId, at)
    }

    @discardableResult static func pasteText(_ app: BoardApp, _ raw: String, _ at: Point? = nil) -> Bool {
        let store = app.store
        if store.readOnly { store.onRefused?(); return false }
        var text = Download.trimEnd(raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n"))
        // Blank lines at the start (/^\s*\n/).
        let units = Array(text.utf16)
        if let first = units.firstIndex(where: { !Download.isSpace($0) }), let line = units[..<first].lastIndex(of: 0x0A) {
            text = String(decoding: units[(line + 1)...], as: UTF16.self)
        }
        text = Serialize.prefix(text, maxPasteChars)
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
        let el = Elements.createText(Point(0, 0), text, Elements.styleForTool(store.prefs, store.camera.z, .text))
        BoardActions.insertElements(store, [el], at ?? pasteCenter(app))
        return true
    }

    /// Something that `paste` would take is on the pasteboard (for menus; it asks for types only, never for the content).
    static func canPaste() -> Bool {
        let board = pasteboard
        return board.availableType(
            from: [ownType, WebClipboard.chromium, WebClipboard.webkit, WebClipboard.firefox, .fileURL, .string] + PasteboardFiles.pictureTypes) != nil
    }

    /// Paste at `at` (default: the pointer, else the middle of the view).
    static func paste(_ app: BoardApp, _ at: Point? = nil) async {
        if ignored(app) { return }
        let store = app.store
        if store.readOnly { store.onRefused?(); return }
        let board = pasteboard
        if let clip = memory, clip.changeCount == board.changeCount {
            for (id, asset) in clip.assets where !store.assets.has(id) { store.assets.put(asset) }
            if pasteElements(app, clip.elements, clip.sourceId, at) { return }
        } else {
            // Something else was copied since: its data is of no more use.
            memory = nil
        }
        if let json = board.data(forType: ownType) ?? WebClipboard.string(board, clipboardMime).map({ Data($0.utf8) }), pasteJson(app, json, at) { return }
        let urls = PasteboardFiles.urls(board)
        if !urls.isEmpty { return await FileImport.importFiles(app, urls.map(ImportedFile.url), at ?? pasteCenter(app)) }
        if !PasteboardFiles.textFirst(board) {
            let pictures = PasteboardFiles.pictures(board)
            if !pictures.isEmpty { return await FileImport.importFiles(app, pictures, at ?? pasteCenter(app)) }
        }
        if let text = board.string(forType: .string), pasteText(app, text, at) { return }
        app.toast("There is nothing to paste.")
    }
}
