import Foundation

/// src/io/decode.ts: decoding imported text files without losing data.
enum TextDecoding {
    /// Share of control characters above which decoded text is treated as binary.
    private static let maxControlShare = 0.02
    /// Max share of non-ASCII bytes (among non-whitespace bytes) in text accepted as windows-1252 (a few are always allowed).
    private static let maxLatinHighShare = 0.3
    private static let minLatinHighAllowed = 4.0

    /// True when the text holds NUL or too many control characters (other than tab / newline / CR / form feed).
    private static func looksBinary(_ text: String) -> Bool {
        var control = 0
        var count = 0
        for c in text.utf16 {
            if c == 0 { return true }
            count += 1
            if (c < 0x20 && c != 9 && c != 10 && c != 13 && c != 12) || (0x7F...0x9F).contains(c) { control += 1 }
        }
        return Double(control) > Double(count) * maxControlShare
    }

    /// True when non-UTF-8 bytes plausibly are Latin (windows-1252 / Latin-1) text: mostly ASCII, with non-ASCII bytes
    /// appearing alone or in pairs (accented letters, smart quotes, euro sign). Multi-byte legacy encodings (Shift_JIS, GBK,
    /// Big5, EUC-*) and single-byte non-Latin ones (cp1251, cp1253 ...) produce long runs of high bytes and are rejected, so
    /// such files stay file cards with their original bytes instead of becoming mojibake.
    private static func plausiblyLatin(_ bytes: Data) -> Bool {
        var high = 0, solid = 0, run = 0
        for b in bytes {
            if b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
                run = 0
                continue
            }
            solid += 1
            if b >= 0x80 {
                high += 1
                run += 1
                if run > 2 { return false }
            } else {
                run = 0
            }
        }
        return Double(high) <= max(minLatinHighAllowed, Double(solid) * maxLatinHighShare)
    }

    /// The bytes 0x80...0x9F of windows-1252 (the five it leaves open are control characters, as browsers have them).
    private static let latinExtra: [UInt16] = [
        0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
        0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178,
    ]

    private static func utf16(_ bytes: Data, littleEndian: Bool) -> String? {
        guard bytes.count % 2 == 0 else { return nil }
        let all = [UInt8](bytes)
        let units = stride(from: 2, to: all.count, by: 2).map { i in
            littleEndian ? UInt16(all[i]) | UInt16(all[i + 1]) << 8 : UInt16(all[i]) << 8 | UInt16(all[i + 1])
        }
        // Half of a surrogate pair: not UTF-16.
        return String(validating: units, as: UTF16.self)
    }

    /// Decodes the bytes of a text file, or nil when they do not look like text (the caller then keeps the file as a file card
    /// so the bytes are preserved).
    ///  - UTF-16 with a byte-order mark is decoded as such.
    ///  - Otherwise strict UTF-8 (a UTF-8 BOM is dropped); on invalid UTF-8, windows-1252 (which also covers Latin-1 text) but
    ///    only when the bytes plausibly are Latin text (see plausiblyLatin); other legacy encodings (Shift_JIS, GBK, cp1251
    ///    ...) give nil.
    ///  - Text containing NUL or more than 2% control characters counts as binary.
    static func decodeTextBytes(_ bytes: Data) -> String? {
        let text: String?
        if bytes.starts(with: [0xFF, 0xFE]) {
            text = utf16(bytes, littleEndian: true)
        } else if bytes.starts(with: [0xFE, 0xFF]) {
            text = utf16(bytes, littleEndian: false)
        } else if let utf8 = String(validating: bytes.starts(with: [0xEF, 0xBB, 0xBF]) ? bytes.dropFirst(3) : bytes, as: UTF8.self) {
            text = utf8
        } else if plausiblyLatin(bytes) {
            text = String(decoding: bytes.map { (0x80...0x9F).contains($0) ? latinExtra[Int($0) - 0x80] : UInt16($0) }, as: UTF16.self)
        } else {
            text = nil
        }
        return text.flatMap { looksBinary($0) ? nil : $0 }
    }
}
