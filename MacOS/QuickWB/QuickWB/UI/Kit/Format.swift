import Foundation

/// How the app writes sizes, dates, money and shares, and the arithmetic of the number-with-unit input
/// (src/account/page/format.ts).
enum Format {
    /// One step of a number-with-unit input: `factor` base units make one of these.
    struct Unit: Equatable, Hashable, Identifiable, Sendable {
        let id: String
        let label: String
        let factor: Double
    }

    private static let kb = 1024.0

    /// Storage limits are typed in megabytes or gigabytes and kept in bytes.
    static let storageUnits = [Unit(id: "mb", label: "MB", factor: 1_048_576), Unit(id: "gb", label: "GB", factor: 1_073_741_824)]
    /// Money is typed in dollars and kept in cents.
    static let dollars = [Unit(id: "usd", label: "$", factor: 100)]

    /// Math.round.
    private static func round(_ v: Double) -> Double { (v + 0.5).rounded(.down) }

    /// At most `digits` decimals, without trailing zeros: String(Number(value.toFixed(digits))).
    private static func trimmed(_ value: Double, _ digits: Int) -> String {
        // toFixed rounds an exact tie up, printf to even. A tie is a multiple of 1/2, 1/4 (one decimal) or 1/8 (two).
        let tie = value * Double(2 << digits)
        let scale = pow(10, Double(digits))
        let fixed = abs(value) < 1e12 && tie == tie.rounded() ? (abs(value) * scale + 0.5).rounded(.down) / scale * (value < 0 ? -1 : 1)
            : Double(String(format: "%.\(digits)f", value)) ?? value
        return JSONValue.number(fixed).jsonString()
    }

    /// "0 bytes", "512 bytes", "3.4 MB", "182 MB", "1.5 GB": powers of 1024, one decimal below 10.
    static func formatBytes(_ bytes: Double) -> String {
        let size = bytes.isFinite && bytes > 0 ? bytes : 0
        if size < kb {
            let whole = Int(round(size))
            return "\(whole) \(whole == 1 ? "byte" : "bytes")"
        }
        let units = ["KB", "MB", "GB", "TB"]
        var value = size / kb
        var unit = 0
        // 1023.96 MB would print as "1024 MB": move on while the rounded number has four digits.
        while unit < units.count - 1, round(value * 10) / 10 >= kb {
            value /= kb
            unit += 1
        }
        return "\(trimmed(value, value < 10 ? 1 : 0)) \(units[unit])"
    }
    static func formatBytes(_ bytes: Int) -> String { formatBytes(Double(bytes)) }

    enum Level: String, Sendable { case ok, near, full }

    struct Usage: Equatable, Sendable {
        /// 0...1, or nil when there is no limit to measure against.
        var ratio: Double?
        /// "9%"; "under 1%" for something that is not nothing; "" without a limit.
        var percent: String
        /// 'near' from 85% of the limit, 'full' from 100%.
        var level: Level
    }

    /// How full `quota` is. A quota of 0 is a limit nothing fits in; only a negative or non-finite one means no limit.
    static func usage(_ used: Double, _ quota: Double) -> Usage {
        let bytes = used.isFinite && used > 0 ? used : 0
        guard quota.isFinite, quota >= 0 else { return Usage(ratio: nil, percent: "", level: .ok) }
        if quota == 0 { return Usage(ratio: 1, percent: "100%", level: .full) }
        let ratio = min(1, bytes / quota)
        let whole = Int((ratio * 100).rounded(.down))
        return Usage(ratio: ratio, percent: bytes > 0 && whole < 1 ? "under 1%" : "\(whole)%", level: bytes >= quota ? .full : ratio >= 0.85 ? .near : .ok)
    }

    /// "12 March 2026" in the reader's own language; "" for no date. `ms` since the epoch.
    static func formatDay(_ ms: Double, locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard ms.isFinite, ms > 0 else { return "" }
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = timeZone
        f.setLocalizedDateFormatFromTemplate("dMMMMy")
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    /// How many calendar days in the reader's time zone lie between `then` and `now` (0 = the same day; negative
    /// when `then` is later). Whole days across a change of the clocks.
    static func calendarDays(_ then: Double, _ now: Double, timeZone: TimeZone = .current) -> Int {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        func midnight(_ ms: Double) -> Double { calendar.startOfDay(for: Date(timeIntervalSince1970: ms / 1000)).timeIntervalSince1970 }
        return Int(round((midnight(now) - midnight(then)) / 86_400))
    }

    static var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    /// "today", "yesterday", "5 days ago" (calendar days), then the date. `never` is said for 0.
    static func formatAgo(_ ms: Double, _ now: Double = nowMs, never: String = "never", locale: Locale = .current, timeZone: TimeZone = .current) -> String {
        guard ms.isFinite, ms > 0 else { return never }
        let days = calendarDays(ms, now, timeZone: timeZone)
        if days <= 0 { return "today" }
        if days == 1 { return "yesterday" }
        return days < 30 ? "\(days) days ago" : formatDay(ms, locale: locale, timeZone: timeZone)
    }

    /// "$0.05", "$12", "$1,250.50".
    static func formatCents(_ cents: Double) -> String {
        let whole = Int(cents.isFinite ? min(9e15, max(0, round(cents))) : 0)
        let dollars = String(whole / 100)
        var grouped = ""
        for (i, c) in dollars.enumerated() {
            if i > 0, (dollars.count - i) % 3 == 0 { grouped.append(",") }
            grouped.append(c)
        }
        return "$" + grouped + (whole % 100 == 0 ? "" : String(format: ".%02d", whole % 100))
    }

    /// "1 board", "3 boards".
    static func count(_ n: Int, _ one: String, _ many: String) -> String { "\(n) \(n == 1 ? one : many)" }

    /// The unit a stored value reads best in: the largest one that shows it with at most two decimals, else the smallest.
    static func pickUnit(_ base: Double, _ units: [Unit]) -> Unit {
        let sorted = units.sorted { $0.factor > $1.factor }
        for unit in sorted {
            let value = base / unit.factor
            if value >= 1, abs(value * 100 - round(value * 100)) < 1e-6 { return unit }
        }
        return sorted.last ?? Unit(id: "", label: "", factor: 1)
    }

    /// The text of `base` in `unit`: at most two decimals, none when whole.
    static func unitText(_ base: Double, _ unit: Unit) -> String { trimmed(base / unit.factor, 2) }

    enum UnitValue: Equatable, Sendable {
        /// Nothing typed: "no limit" / "the default".
        case empty
        case value(base: Double)
        case invalid(reason: String)

        /// The reason to show under the field, "" when there is none (Kit.Field error).
        var problem: String { if case .invalid(let reason) = self { return reason } else { return "" } }
    }

    /// What the user typed, in base units (whole numbers). A comma is read as the decimal mark. `min` and `max` are
    /// in base units.
    static func parseUnitValue(_ text: String, _ unit: Unit, min: Double? = nil, max: Double? = nil) -> UnitValue {
        let clean = String(String.UnicodeScalarView(text.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) && $0 != "\u{FEFF}" }))
        if clean.isEmpty { return .empty }
        let bytes = Array(clean.utf8)
        let marks = bytes.indices.filter { bytes[$0] == 0x2E || bytes[$0] == 0x2C }
        guard marks.count <= 1, bytes.last != 0x2E, bytes.last != 0x2C, bytes.allSatisfy({ (0x30...0x39).contains($0) || $0 == 0x2E || $0 == 0x2C }),
              let typed = Double("0" + clean.replacingOccurrences(of: ",", with: ".")) else { return .invalid(reason: "Enter a number.") }
        let base = round(typed * unit.factor)
        guard base <= 9_007_199_254_740_991 else { return .invalid(reason: "That number is too large.") }
        let least = min ?? 0
        if base < least { return .invalid(reason: "Enter at least \(unitText(least, unit)).") }
        if let max, base > max { return .invalid(reason: "Enter at most \(unitText(max, unit)).") }
        return .value(base: base)
    }
}
