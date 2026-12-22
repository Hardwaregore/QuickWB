import AppKit
import Foundation
import UniformTypeIdentifiers

/// src/io/download.ts: names for files that leave the app, and the system's open and save panels. The panels are
/// replaceable, so that tests never show one.
enum Download {
    /// What JavaScript's \s and trim() take away.
    static func isSpace(_ c: UInt16) -> Bool {
        switch c {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    static func trimEnd(_ s: String) -> String {
        guard let last = s.utf16.lastIndex(where: { !isSpace($0) }) else { return "" }
        return String(s[...last])
    }

    /// Strips path separators, control and reserved characters; never empty; at most 120 characters (extension kept).
    static func sanitizeFilename(_ name: String) -> String {
        var units: [UInt16] = []
        var replaced = false
        for c in name.utf16 {
            let bad = c < 0x20 || c == 0x7F || [0x3C, 0x3E, 0x3A, 0x22, 0x2F, 0x5C, 0x7C, 0x3F, 0x2A].contains(c)
            if !bad { units.append(c) } else if !replaced { units.append(0x5F) }
            replaced = bad
        }
        let edge = { (c: UInt16) in c == 0x2E || isSpace(c) }
        var clean = Array(units.drop(while: edge))
        while let last = clean.last, edge(last) { clean.removeLast() }
        if clean.isEmpty { clean = Array("download".utf16) }
        if clean.count > 120 {
            var ext: ArraySlice<UInt16> = []
            if let dot = clean.lastIndex(of: 0x2E), dot > 0, clean.count - dot <= 16 { ext = clean[dot...] }
            clean = Array(clean.prefix(120 - ext.count) + ext)
        }
        return String(decoding: clean, as: UTF16.self)
    }

    /// 'board-2026-01-31-1542' style timestamped base name.
    static func timestampedName(_ prefix: String, _ date: Date = Date()) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let d = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let p = { (n: Int?) -> String in let n = n ?? 0; return n < 10 ? "0\(n)" : "\(n)" }
        return "\(prefix)-\(d.year ?? 0)-\(p(d.month))-\(p(d.day))-\(p(d.hour))\(p(d.minute))"
    }

    // MARK: Panels

    /// The system's open panel; [] when cancelled. `types` empty: anything.
    @MainActor static var pickFiles: (_ types: [UTType], _ multiple: Bool, _ prompt: String?, _ window: NSWindow?) async -> [URL] = { types, multiple, prompt, window in
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = multiple
        panel.allowedContentTypes = types
        if let prompt { panel.prompt = prompt }
        return await run(panel, window) ? panel.urls : []
    }

    /// The system's save panel, which asks before it replaces a file; nil when cancelled. `type` nil: any extension.
    @MainActor static var chooseDestination: (_ name: String, _ type: UTType?, _ window: NSWindow?) async -> URL? = { name, type, window in
        let panel = NSSavePanel()
        panel.nameFieldStringValue = sanitizeFilename(name)
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        if let type { panel.allowedContentTypes = [type] }
        return await run(panel, window) ? panel.url : nil
    }

    @MainActor private static func run(_ panel: NSSavePanel, _ window: NSWindow?) async -> Bool {
        // A window that shows a sheet already cannot take another one.
        if let window, window.isVisible, window.attachedSheet == nil { return await panel.beginSheetModal(for: window) == .OK }
        return await panel.begin() == .OK
    }

    // MARK: Writing

    /// Writes a file in one step (never half of one), away from the main thread. `fromElsewhere`: its content came with a
    /// board and is not to be trusted: the system asks before it opens a program.
    static func write(_ data: Data, to url: URL, fromElsewhere: Bool = false) async throws {
        try await Task.detached(priority: .userInitiated) {
            try data.write(to: url, options: .atomic)
            guard fromElsewhere else { return }
            var url = url
            var values = URLResourceValues()
            values.quarantineProperties = [
                kLSQuarantineAgentNameKey as String: Constants.appName, kLSQuarantineTypeKey as String: kLSQuarantineTypeOtherDownload as String,
            ]
            try? url.setResourceValues(values)
        }.value
    }
}
