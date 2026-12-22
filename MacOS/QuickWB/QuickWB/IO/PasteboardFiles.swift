import AppKit
import Foundation
import Synchronization
import UniformTypeIdentifiers

/// Files and pictures on a pasteboard (paste, drag and drop): the web's `clipboardData.files`.
enum PasteboardFiles {
    /// Best first. A picture usually comes in several formats.
    private static let pictures: [(type: NSPasteboard.PasteboardType, ext: String, mime: String)] = [
        (.init("public.svg-image"), "svg", "image/svg+xml"), (.png, "png", "image/png"), (.init("public.jpeg"), "jpg", "image/jpeg"),
        (.init("com.compuserve.gif"), "gif", "image/gif"), (.init("org.webmproject.webp"), "webp", "image/webp"), (.init("public.heic"), "heic", "image/heic"),
        (.tiff, "tiff", "image/tiff"), (.pdf, "pdf", "application/pdf"),
    ]
    static let pictureTypes = pictures.map(\.type)

    /// Files copied in Finder or dragged from it. Reading them here also gives the sandbox access to them.
    static func urls(_ board: NSPasteboard) -> [URL] {
        let found = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        // A reference to a file, not to its place.
        return found.map { ($0 as NSURL).filePathURL ?? $0 }
    }

    /// The pictures on the board, one per item.
    static func pictures(_ board: NSPasteboard) -> [ImportedFile] {
        (board.pasteboardItems ?? []).compactMap { item in
            for p in pictures where item.types.contains(p.type) {
                guard let data = item.data(forType: p.type), !data.isEmpty else { continue }
                if p.ext == "svg", !SvgDocument.looksLikeSvg(data, "") { continue }
                return .data(data, name: "image.\(p.ext)", mime: p.mime)
            }
            return nil
        }
    }

    /// Whether the text on the board is what was copied, and a picture there only how it looks (cells of a spreadsheet).
    static func textFirst(_ board: NSPasteboard) -> Bool {
        let types = board.types ?? []
        guard types.contains(.string), types.contains(.rtf) || types.contains(.tabularText) || types.contains(.init("public.utf8-tab-separated-values-text"))
        else { return false }
        return !(board.string(forType: .string) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Files another app promised (a picture dragged out of a browser, a message, a photo), written to a new folder.
    /// The caller deletes `folder` once it has read them. What does not arrive within `timeout` is left out.
    @MainActor static func receive(_ receivers: [NSFilePromiseReceiver], timeout: Duration = .seconds(60)) async -> (folder: URL?, files: [URL]) {
        guard !receivers.isEmpty,
            let folder = try? FileManager.default.url(
                for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: FileManager.default.temporaryDirectory, create: true)
        else { return (nil, []) }
        struct State {
            var files: [(Int, URL)] = []
            var left: Int
            var finished: CheckedContinuation<Void, Never>?
        }
        let state = Mutex(State(left: receivers.count))
        let queue = OperationQueue()
        queue.qualityOfService = .userInitiated
        let end = { (all: Bool) in
            state.withLock { s -> CheckedContinuation<Void, Never>? in
                s.left -= 1
                guard all || s.left <= 0 else { return nil }
                defer { s.finished = nil }
                return s.finished
            }?.resume()
        }
        for (i, receiver) in receivers.enumerated() {
            // Of several files, all are waited for; how many there are is known once this returns.
            receiver.receivePromisedFiles(atDestination: folder, options: [:], operationQueue: queue) { url, error in
                if error == nil { state.withLock { $0.files.append((i, url)) } }
                end(false)
            }
            let more = receiver.fileNames.count - 1
            if more > 0 { state.withLock { $0.left += more } }
        }
        let timer = Task {
            try await Task.sleep(for: timeout)
            end(true)
        }
        await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
            let done = state.withLock { s -> Bool in
                if s.left <= 0 { return true }
                s.finished = k
                return false
            }
            if done { k.resume() }
        }
        timer.cancel()
        return (folder, state.withLock { $0.files }.sorted { $0.0 < $1.0 }.map(\.1))
    }
}
