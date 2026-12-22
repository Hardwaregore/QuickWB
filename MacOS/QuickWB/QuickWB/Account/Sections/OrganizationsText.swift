import Foundation

/// String rules of JavaScript that the organizations and admin logic depends on.
enum OrgText {
    /// What `\s` and `trim()` take for white space.
    static func isSpace(_ c: Unicode.Scalar) -> Bool {
        switch c.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
        default: return false
        }
    }

    static func trim(_ s: String) -> String {
        let all = s.unicodeScalars
        guard let from = all.firstIndex(where: { !isSpace($0) }), let to = all.lastIndex(where: { !isSpace($0) }) else { return "" }
        return String(all[from...to])
    }

    /// `split(/\s+/).filter(Boolean)`
    static func words(_ s: String) -> [String] { s.unicodeScalars.split(whereSeparator: isSpace).map { String($0) } }

    /// `includes`: by code units, not by characters or meaning.
    static func includes(_ hay: String, _ needle: String) -> Bool {
        needle.isEmpty || (hay as NSString).range(of: needle, options: .literal).location != NSNotFound
    }

    /// `replace(/^@/, '')`
    static func withoutAt(_ s: String) -> String { s.unicodeScalars.first == "@" ? String(s.unicodeScalars.dropFirst()) : s }

    /// Without accents, in lower case: "Zoë" -> "zoe".
    static func fold(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        for c in s.decomposedStringWithCanonicalMapping.unicodeScalars {
            switch c.properties.generalCategory {
            case .nonspacingMark, .spacingMark, .enclosingMark: continue
            default: out.append(c)
            }
        }
        return String(out).lowercased()
    }

    /// `localeCompare`; `base` ignores case and accents.
    static func compare(_ a: String, _ b: String, base: Bool = false, numeric: Bool = false, locale: Locale = .current) -> Int {
        var options: String.CompareOptions = base ? [.caseInsensitive, .diacriticInsensitive] : []
        if numeric { options.insert(.numeric) }
        return a.compare(b, options: options, range: nil, locale: locale).rawValue
    }

    /// `[...items].sort(order)`: stable; `order` gives a negative number when the first goes first.
    static func sorted<T>(_ items: [T], _ order: (T, T) -> Int) -> [T] {
        items.enumerated().sorted { a, b in
            let by = order(a.element, b.element)
            return by == 0 ? a.offset < b.offset : by < 0
        }.map(\.element)
    }

    /// The sign of a - b.
    static func order<N: Comparable>(_ a: N, _ b: N) -> Int { a < b ? -1 : a > b ? 1 : 0 }

    /// The first comparison that decides.
    static func first(_ orders: Int...) -> Int { orders.first { $0 != 0 } ?? 0 }
}
