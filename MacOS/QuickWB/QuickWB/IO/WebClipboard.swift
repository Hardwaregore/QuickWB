import AppKit
import Foundation

/// How browsers keep a page's own clipboard types ("application/x-quickwb") on the macOS pasteboard: each in one blob, under
/// a type of its own. Reading takes anything a page (or anybody) may have put there.
enum WebClipboard {
    /// Chromium: a base::Pickle: byte count, then the number of (type, value) pairs of UTF-16 strings, each with its length in
    /// units and padded to four bytes. Little-endian.
    static let chromium = NSPasteboard.PasteboardType("org.chromium.web-custom-data")
    /// Safari: version, origin, a map of (type, value), the types in order. Only a page of that origin gets to see them.
    static let webkit = NSPasteboard.PasteboardType("com.apple.WebKit.custom-pasteboard-data")
    /// Firefox: tagged records of type and value, lengths in bytes, numbers big-endian, strings UTF-16LE.
    static let firefox = NSPasteboard.PasteboardType("org.mozilla.custom-clipdata")

    // MARK: Writing

    /// The numbers are little-endian unless said otherwise.
    private static func add(_ n: UInt32, _ out: inout Data) { withUnsafeBytes(of: n.littleEndian) { out.append(contentsOf: $0) } }
    private static func addBig(_ n: UInt32, _ out: inout Data) { withUnsafeBytes(of: n.bigEndian) { out.append(contentsOf: $0) } }
    private static func add64(_ n: UInt64, _ out: inout Data) { withUnsafeBytes(of: n.littleEndian) { out.append(contentsOf: $0) } }
    private static func units(_ s: String) -> [UInt16] { s.utf16.map(\.littleEndian) }

    static func chromiumData(_ type: String, _ value: String) -> Data {
        var body = Data()
        add(1, &body)
        for s in [type, value] {
            let u = units(s)
            add(UInt32(u.count), &body)
            u.withUnsafeBytes { body.append(contentsOf: $0) }
            if u.count % 2 == 1 { body.append(contentsOf: [0, 0]) }
        }
        var out = Data()
        add(UInt32(body.count), &out)
        return out + body
    }

    static func webkitData(_ type: String, _ value: String, origin: String) -> Data {
        var out = Data()
        func string(_ s: String) {
            let latin = s.unicodeScalars.allSatisfy { $0.value < 0x100 }
            let u = units(s)
            add(UInt32(u.count), &out)
            out.append(latin ? 1 : 0)
            if latin { out.append(contentsOf: s.unicodeScalars.map { UInt8($0.value) }) } else { u.withUnsafeBytes { out.append(contentsOf: $0) } }
        }
        add(1, &out)
        string(origin)
        add64(2, &out)
        string(type)
        string(value)
        // The plain text is where every app looks for it.
        string("text/plain")
        add(.max, &out)
        add64(2, &out)
        string(type)
        string("text/plain")
        return out
    }

    static func firefoxData(_ type: String, _ value: String) -> Data {
        var out = Data()
        addBig(1, &out)
        for s in [type, value] {
            let u = units(s)
            addBig(UInt32(u.count * 2), &out)
            u.withUnsafeBytes { out.append(contentsOf: $0) }
        }
        addBig(0, &out)
        return out
    }

    // MARK: Reading

    private struct Reader {
        let bytes: Data
        var at = 0
        init(_ data: Data) { bytes = data.startIndex == 0 ? data : Data(data) }

        mutating func take(_ n: Int) -> Data? {
            guard n >= 0, n <= bytes.count - at else { return nil }
            defer { at += n }
            return bytes[at..<(at + n)]
        }
        mutating func u32(big: Bool = false) -> UInt32? {
            take(4).map { d in (big ? Array(d) : d.reversed()).reduce(0) { $0 << 8 | UInt32($1) } }
        }
        mutating func u64() -> UInt64? { take(8).map { d in d.reversed().reduce(0) { $0 << 8 | UInt64($1) } } }
        mutating func utf16(_ count: Int) -> String? {
            guard count <= bytes.count / 2, let d = take(count * 2) else { return nil }
            var units = [UInt16](repeating: 0, count: count)
            _ = units.withUnsafeMutableBytes { d.copyBytes(to: $0) }
            return String(decoding: units.map(UInt16.init(littleEndian:)), as: UTF16.self)
        }
    }

    static func readChromium(_ data: Data, _ type: String) -> String? {
        var r = Reader(data)
        guard r.u32() != nil, let count = r.u32() else { return nil }
        func string() -> String? {
            guard let n = r.u32(), n <= UInt32(Int32.max), let s = r.utf16(Int(n)) else { return nil }
            if n % 2 == 1 { _ = r.take(2) }
            return s
        }
        for _ in 0..<min(count, 1000) {
            guard let key = string(), let value = string() else { return nil }
            if key == type { return value }
        }
        return nil
    }

    static func readWebkit(_ data: Data, _ type: String) -> String? {
        var r = Reader(data)
        // .some(nil): the null string.
        func string() -> String?? {
            guard let n = r.u32() else { return nil }
            if n == .max { return .some(nil) }
            guard n <= UInt32(Int32.max), let latin = r.take(1)?.first else { return nil }
            if latin == 0 { return r.utf16(Int(n)).map { .some($0) } }
            return r.take(Int(n)).map { .some(String(decoding: $0.map(UInt16.init), as: UTF16.self)) }
        }
        guard r.u32() == 1, string() != nil, let count = r.u64() else { return nil }
        for _ in 0..<min(count, 1000) {
            guard let key = string(), let value = string() else { return nil }
            if key == type { return value }
        }
        return nil
    }

    static func readFirefox(_ data: Data, _ type: String) -> String? {
        var r = Reader(data)
        while r.u32(big: true) == 1 {
            guard let n = r.u32(big: true), n <= UInt32(Int32.max), let key = r.utf16(Int(n) / 2), let m = r.u32(big: true), m <= UInt32(Int32.max),
                let value = r.utf16(Int(m) / 2)
            else { return nil }
            if key == type { return value }
        }
        return nil
    }

    /// What a page put on `board` as `type`, whichever browser it runs in.
    static func string(_ board: NSPasteboard, _ type: String) -> String? {
        let readers = [(chromium, readChromium), (webkit, readWebkit), (firefox, readFirefox)]
        for (kind, read) in readers {
            if let data = board.data(forType: kind), let found = read(data, type), !found.isEmpty { return found }
        }
        return nil
    }
}
