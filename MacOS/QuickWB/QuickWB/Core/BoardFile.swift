import Foundation

/// An asset as stored in .qwb files and clipboard payloads.
struct AssetRecord: Equatable, Sendable {
    let id: String
    let name: String
    let mime: String
    /// base64 of the bytes
    let data: String

    var json: JSONValue { ["id": .string(id), "name": .string(name), "mime": .string(mime), "data": .string(data)] }
}

/// Why a file could not be opened, worded for the user.
struct BoardFileError: LocalizedError, Equatable {
    let message: String
    var errorDescription: String? { message }

    static let notABoard = BoardFileError(message: "This file is not a QuickWB board.")
    static let newer = BoardFileError(message: "This board was saved by a newer version of QuickWB.")
}

/// The .qwb file format (JSON):
/// {
///   "app": "quickwb", "version": 1,
///   "document": { "elements": [...], "camera": {...} },
///   "assets": [ { "id", "name", "mime", "data": "<base64>" }, ... ]   // only assets referenced by elements
/// }
/// Asset bytes are encoded and decoded in pieces, straight from and to the file, so that a board of large images
/// or PDFs never exists as base64 text in memory.
extension Serialize {
    // MARK: Writing

    static func serializeBoard(_ doc: DocumentData, _ assets: [Asset]) -> Data {
        var out = Data()
        emitBoard(doc, assets) { out.append($0) }
        return out
    }

    /// Writes the file beside its destination first, then swaps it in: a failure leaves the old file as it was.
    static func writeBoard(_ doc: DocumentData, _ assets: [Asset], to url: URL) throws {
        let files = FileManager.default
        let dir = try files.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: url, create: true)
        defer { try? files.removeItem(at: dir) }
        let temp = dir.appendingPathComponent(url.lastPathComponent)
        guard files.createFile(atPath: temp.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
        let handle = try FileHandle(forWritingTo: temp)
        do {
            try emitBoard(doc, assets) { try handle.write(contentsOf: $0) }
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
        _ = try files.replaceItemAt(url, withItemAt: temp)
    }

    private static func emitBoard(_ doc: DocumentData, _ assets: [Asset], _ sink: (Data) throws -> Void) rethrows {
        let flushAt = 1 << 20
        var buffer = Array(#"{"app":"quickwb","version":\#(Constants.fileFormatVersion),"document":{"elements":["#.utf8)
        for (i, el) in doc.elements.enumerated() {
            if i > 0 { buffer.append(0x2C) }
            el.json.write(to: &buffer)
            if buffer.count >= flushAt {
                try sink(Data(buffer))
                buffer.removeAll(keepingCapacity: true)
            }
        }
        buffer.append(contentsOf: "]".utf8)
        if let camera = doc.camera {
            buffer.append(contentsOf: #","camera":"#.utf8)
            camera.json.write(to: &buffer)
        }
        buffer.append(contentsOf: #"},"assets":["#.utf8)
        let used = referencedAssetIds(doc.elements)
        var first = true
        for a in assets where used.contains(a.id) {
            if !first { buffer.append(0x2C) }
            first = false
            let head: JSONValue = ["id": .string(a.id), "name": .string(a.name), "mime": .string(a.mime)]
            head.write(to: &buffer)
            buffer.removeLast()
            buffer.append(contentsOf: #","data":""#.utf8)
            try sink(Data(buffer))
            buffer.removeAll(keepingCapacity: true)
            // A multiple of 3, so that the pieces join without padding.
            let step = 3 << 18
            var at = a.data.startIndex
            while at < a.data.endIndex {
                let end = min(at + step, a.data.endIndex)
                try autoreleasepool { try sink(a.data[at..<end].base64EncodedData()) }
                at = end
            }
            buffer.append(contentsOf: #""}"#.utf8)
        }
        buffer.append(contentsOf: "]}".utf8)
        try sink(Data(buffer))
    }

    // MARK: Reading

    /// Parses a .qwb file. Throws BoardFileError when it is not JSON or not a QuickWB board; otherwise sanitises
    /// (assets as in sanitizeAssetRecords).
    static func deserializeBoard(_ file: Data) throws -> (doc: DocumentData, assets: [Asset]) {
        let parts: BoardScanner.Parts
        do { parts = try BoardScanner.scan(file) } catch { throw BoardFileError.notABoard }
        guard let root = parts.root, root["app"]?.stringValue == "quickwb", root["document"]?.objectValue != nil,
            case .number(let version)? = root["version"], version.isFinite, version >= 1
        else { throw BoardFileError.notABoard }
        if version > Double(Constants.fileFormatVersion) { throw BoardFileError.newer }
        let doc = sanitizeDocument(root["document"])
        let assets = collect(parts.assets, referencedAssetIds(doc.elements)) { record in
            switch record.data {
            case .text(let range): return file.withUnsafeBytes { fromBase64(UnsafeRawBufferPointer(rebasing: $0[range])) }
            case .value(let v): return v?.stringValue.flatMap(fromBase64)
            }
        }
        return (doc, assets)
    }

    /// The same for a file on disk, which is mapped rather than read into memory.
    static func readBoard(_ url: URL) throws -> (doc: DocumentData, assets: [Asset]) {
        try deserializeBoard(Data(contentsOf: url, options: .mappedIfSafe))
    }

    // MARK: Asset records

    /// Encode an asset for a clipboard payload.
    static func assetToRecord(_ a: Asset) -> AssetRecord {
        AssetRecord(id: a.id, name: a.name, mime: a.mime, data: a.data.base64EncodedString())
    }

    /// Decodes UNTRUSTED asset records (see AssetRecord): keeps only well-formed entries whose id is in `wanted`
    /// (first one wins), with valid base64. Mime types are restricted to a safe list for images; anything else
    /// becomes 'application/octet-stream'.
    static func sanitizeAssetRecords(_ value: JSONValue?, _ wanted: Set<String>) -> [Asset] {
        guard case .array(let items)? = value else { return [] }
        let records = items.compactMap { item -> RawAssetRecord? in
            guard case .object(let o) = item else { return nil }
            return RawAssetRecord(id: o["id"], name: o["name"], mime: o["mime"], data: .value(o["data"]))
        }
        return collect(records, wanted) { record in
            guard case .value(let v) = record.data else { return nil }
            return v?.stringValue.flatMap(fromBase64)
        }
    }

    private static func collect(_ records: [RawAssetRecord], _ wanted: Set<String>, _ bytes: (RawAssetRecord) -> Data?) -> [Asset] {
        var assets: [Asset] = []
        var seen = Set<String>()
        for r in records {
            guard case .string(let id)? = r.id, !id.isEmpty, !longer(id, than: maxId), !seen.contains(id), wanted.contains(id),
                let data = bytes(r)
            else { continue }
            var mime = "application/octet-stream"
            if case .string(let raw)? = r.mime, safeImageMimes.contains(raw.lowercased()) { mime = raw.lowercased() }
            var name = "file"
            if case .string(let raw)? = r.name, !raw.isEmpty, !longer(raw, than: 1000) { name = raw }
            seen.insert(id)
            assets.append(Asset(id: id, data: data, mime: mime, name: name))
        }
        return assets
    }

    // MARK: base64

    private static let base64Values: [UInt8] = {
        var t = [UInt8](repeating: 255, count: 256)
        for (i, c) in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".utf8.enumerated() { t[Int(c)] = UInt8(i) }
        return t
    }()

    static func fromBase64(_ text: String) -> Data? {
        var text = text
        return text.withUTF8 { fromBase64(UnsafeRawBufferPointer($0)) }
    }

    /// Strict: padded, no line breaks, nothing outside the alphabet.
    static func fromBase64(_ text: UnsafeRawBufferPointer) -> Data? {
        guard text.count % 4 == 0 else { return nil }
        if text.isEmpty { return Data() }
        let pad = text[text.count - 1] != 0x3D ? 0 : text[text.count - 2] != 0x3D ? 1 : 2
        let digits = text.count - pad
        var out = Data(count: text.count / 4 * 3 - pad)
        let ok = out.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) -> Bool in
            base64Values.withUnsafeBufferPointer { table in
                var i = 0
                var o = 0
                while i + 4 <= digits {
                    let a = table[Int(text[i])]
                    let b = table[Int(text[i + 1])]
                    let c = table[Int(text[i + 2])]
                    let d = table[Int(text[i + 3])]
                    if (a | b | c | d) & 0x80 != 0 { return false }
                    dst[o] = a << 2 | b >> 4
                    dst[o + 1] = b << 4 | c >> 2
                    dst[o + 2] = c << 6 | d
                    i += 4
                    o += 3
                }
                // What is left before the padding: 2 or 3 digits.
                if i < digits {
                    let a = table[Int(text[i])]
                    let b = table[Int(text[i + 1])]
                    let c = i + 2 < digits ? table[Int(text[i + 2])] : 0
                    if (a | b | c) & 0x80 != 0 { return false }
                    dst[o] = a << 2 | b >> 4
                    if i + 2 < digits { dst[o + 1] = b << 4 | c >> 2 }
                }
                return true
            }
        }
        return ok ? out : nil
    }
}

private struct RawAssetRecord {
    enum Bytes {
        case value(JSONValue?)
        /// A plain string of the file, by its place there.
        case text(Range<Int>)
    }
    var id: JSONValue?
    var name: JSONValue?
    var mime: JSONValue?
    var data: Bytes = .value(nil)
}

/// Splits a board file into its parsed members and its asset records, whose data stays where it is in the file.
/// Every part goes through the strict JSON parser, so a file that is broken anywhere is refused as a whole.
private struct BoardScanner {
    struct Parts {
        /// The members except `assets`; nil when the file holds something other than an object.
        var root: JSONObject?
        var assets: [RawAssetRecord] = []
    }
    struct Broken: Error {}

    let bytes: UnsafeRawBufferPointer
    var i = 0

    static func scan(_ file: Data) throws -> Parts {
        try file.withUnsafeBytes { raw in
            var s = BoardScanner(bytes: raw)
            return try s.file()
        }
    }

    private mutating func file() throws -> Parts {
        if bytes.count >= 3, bytes[0] == 0xEF, bytes[1] == 0xBB, bytes[2] == 0xBF { i = 3 }
        skipSpace()
        guard i < bytes.count, bytes[i] == 0x7B else {
            _ = try parse(i..<bytes.count)
            return Parts()
        }
        var parts = Parts(root: [:])
        try members { s, key, value in
            if key == "assets", s.bytes[value.lowerBound] == 0x5B {
                parts.assets = try s.assetRecords(value)
            } else {
                if key == "assets" { parts.assets = [] }
                parts.root?[key] = try s.parse(value)
            }
        }
        skipSpace()
        if i != bytes.count { throw Broken() }
        return parts
    }

    private func assetRecords(_ range: Range<Int>) throws -> [RawAssetRecord] {
        var s = self
        s.i = range.lowerBound + 1
        var out: [RawAssetRecord] = []
        s.skipSpace()
        if s.i < range.upperBound, bytes[s.i] == 0x5D { return out }
        while true {
            s.skipSpace()
            guard s.i < range.upperBound else { throw Broken() }
            if bytes[s.i] == 0x7B {
                var record = RawAssetRecord()
                try s.members { s, key, value in
                    if key == "data", let plain = s.plainString(value) {
                        record.data = .text(plain)
                        return
                    }
                    let v = try s.parse(value)
                    switch key {
                    case "id": record.id = v
                    case "name": record.name = v
                    case "mime": record.mime = v
                    case "data": record.data = .value(v)
                    default: break
                    }
                }
                out.append(record)
            } else {
                let start = s.i
                try s.skipValue()
                _ = try parse(start..<s.i)
            }
            s.skipSpace()
            guard s.i < range.upperBound else { throw Broken() }
            defer { s.i += 1 }
            if bytes[s.i] == 0x2C { continue }
            if bytes[s.i] == 0x5D { return out }
            throw Broken()
        }
    }

    /// Reads the object at `i`, giving each member's name and the place of its value.
    private mutating func members(_ each: (BoardScanner, String, Range<Int>) throws -> Void) throws {
        i += 1
        skipSpace()
        if i < bytes.count, bytes[i] == 0x7D { i += 1; return }
        while true {
            skipSpace()
            guard i < bytes.count, bytes[i] == 0x22 else { throw Broken() }
            let nameStart = i
            try skipValue()
            guard case .string(let key) = try parse(nameStart..<i) else { throw Broken() }
            skipSpace()
            guard i < bytes.count, bytes[i] == 0x3A else { throw Broken() }
            i += 1
            skipSpace()
            let start = i
            try skipValue()
            try each(self, key, start..<i)
            skipSpace()
            guard i < bytes.count else { throw Broken() }
            defer { i += 1 }
            if bytes[i] == 0x2C { continue }
            if bytes[i] == 0x7D { return }
            throw Broken()
        }
    }

    private func parse(_ range: Range<Int>) throws -> JSONValue {
        guard !range.isEmpty, let base = bytes.baseAddress else { throw Broken() }
        // The parser skips a byte-order mark, which only the file itself may start with.
        if bytes[range.lowerBound] == 0xEF { throw Broken() }
        let part = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: base + range.lowerBound), count: range.count, deallocator: .none)
        return try JSONValue(parsing: part)
    }

    /// The inside of a string that needs no decoding.
    private func plainString(_ range: Range<Int>) -> Range<Int>? {
        guard range.count >= 2, bytes[range.lowerBound] == 0x22, bytes[range.upperBound - 1] == 0x22 else { return nil }
        let inside = range.lowerBound + 1..<range.upperBound - 1
        // (Not `for k in inside`: a debug build takes 40 s for 400 MB of it, this 1.5.)
        var k = inside.lowerBound
        while k < inside.upperBound {
            if bytes[k] < 0x20 || bytes[k] == 0x5C { return nil }
            k += 1
        }
        return inside
    }

    private mutating func skipSpace() {
        while i < bytes.count, bytes[i] == 0x20 || bytes[i] == 0x0A || bytes[i] == 0x0D || bytes[i] == 0x09 { i += 1 }
    }

    private mutating func skipString() throws {
        i += 1
        while i < bytes.count {
            let b = bytes[i]
            i += 1
            if b == 0x22 { return }
            if b == 0x5C { i += 1 }
        }
        throw Broken()
    }

    /// Finds the end of the value at `i`; parse() then checks what is inside.
    private mutating func skipValue() throws {
        guard i < bytes.count else { throw Broken() }
        var depth = 0
        repeat {
            guard i < bytes.count else { throw Broken() }
            switch bytes[i] {
            case 0x22: try skipString()
            case 0x7B, 0x5B:
                depth += 1
                i += 1
            case 0x7D, 0x5D:
                if depth == 0 { throw Broken() }
                depth -= 1
                i += 1
            default:
                let start = i
                while i < bytes.count {
                    let b = bytes[i]
                    if b == 0x22 || b == 0x7B || b == 0x5B || b == 0x7D || b == 0x5D { break }
                    if depth == 0, b == 0x2C || b == 0x20 || b == 0x0A || b == 0x0D || b == 0x09 { break }
                    i += 1
                }
                if i == start { throw Broken() }
            }
        } while depth > 0
    }
}
