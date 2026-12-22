import Foundation

enum SpendWindow: String, CaseIterable, Sendable {
    case day, week, month

    /// The rolling windows the server counts in, as people read them.
    var label: String {
        switch self {
        case .day: "Last 24 hours"
        case .week: "Last 7 days"
        case .month: "Last 30 days"
        }
    }

    /// The label of a limit field.
    var limitLabel: String {
        switch self {
        case .day: "Per day"
        case .week: "Per week"
        case .month: "Per month"
        }
    }

    fileprivate var limitWord: String {
        switch self {
        case .day: "a day"
        case .week: "a week"
        case .month: "a month"
        }
    }

    fileprivate var adjective: String {
        switch self {
        case .day: "daily"
        case .week: "weekly"
        case .month: "monthly"
        }
    }
}

extension Spend {
    subscript(_ w: SpendWindow) -> Double {
        switch w {
        case .day: day
        case .week: week
        case .month: month
        }
    }
}

/// The logic of an organization's "Shared API keys" tab without its views (src/account/sections/org-keys-model.ts):
/// money (limits are cents on the wire, spending is millionths of a dollar, "micros"), reading what was typed into a
/// money field, what a limit or a grant says in words, the order and filtering of lists, and the drafts of the
/// forms. Amounts are whole numbers throughout, so none ever shows a floating-point artefact.
enum OrgKeysModel {
    /// One cent is 10 000 micros.
    static let microsPerCent = 10_000.0
    /// The largest limit the server takes: $1,000,000.
    static let limitCentsMax = 100_000_000.0

    /// The names of the AI tools an organization can turn on and off.
    static func toolLabel(_ tool: AiTool) -> String {
        switch tool {
        case .solve: "Solve"
        case .handwriting: "Handwriting to LaTeX"
        case .annotate: "Writing on the board"
        case .figures: "LaTeX figures"
        }
    }

    static func limitOf(_ limits: SpendLimits, _ w: SpendWindow) -> Double? {
        switch w {
        case .day: limits.dailyCents
        case .week: limits.weeklyCents
        case .month: limits.monthlyCents
        }
    }

    static func limitsFrom(_ values: [SpendWindow: Double]) -> SpendLimits {
        SpendLimits(dailyCents: values[.day], weeklyCents: values[.week], monthlyCents: values[.month])
    }

    // MARK: money

    /// 1234567 -> "1,234,567".
    private static func grouped(_ whole: Double) -> String {
        let digits = Array(String(Int64(min(whole, 9e18))))
        var out = ""
        for (i, c) in digits.enumerated() {
            if i > 0, (digits.count - i) % 3 == 0 { out.append(",") }
            out.append(c)
        }
        return out
    }

    /// Math.round.
    private static func round(_ v: Double) -> Double { (v + 0.5).rounded(.down) }

    private static func twoDigits(_ v: Double) -> String { v < 10 ? "0\(Int(v))" : "\(Int(v))" }

    /// A whole number of cents as dollars with two decimals: 500 -> "$5.00", 123456 -> "$1,234.56".
    static func formatCentsExact(_ cents: Double) -> String {
        let c = cents.isFinite && cents > 0 ? round(cents) : 0
        return "$\(grouped((c / 100).rounded(.down))).\(twoDigits(c.truncatingRemainder(dividingBy: 100)))"
    }

    /// Micros as dollars. Two decimals from a cent up ("$0.40", "$1,250.00"); below a cent, up to four decimals so
    /// that a small request is not "$0.00" ("$0.0035", "$0.005"), and "under $0.0001" for less than that. `down`
    /// rounds down to whole cents instead (what is left: never more than there is).
    static func formatMicros(_ micros: Double, down: Bool = false) -> String {
        let m = micros.isFinite && micros > 0 ? round(micros) : 0
        if down { return formatCentsExact((m / microsPerCent).rounded(.down)) }
        if m == 0 { return "$0.00" }
        if m < microsPerCent {
            // In units of $0.0001 (100 micros).
            let units = Int(round(m / 100))
            if units == 0 { return "under $0.0001" }
            if units < 100 {
                var digits = String(repeating: "0", count: units < 10 ? 3 : 2) + String(units)
                if digits.hasSuffix("0") { digits.removeLast() }
                return "$0.\(digits)"
            }
        }
        return formatCentsExact(round(m / microsPerCent))
    }

    static func centsToMicros(_ cents: Double) -> Double { cents * microsPerCent }

    /// What is left of a limit in micros (never below 0); nil = no limit.
    static func remainingMicros(_ limitCents: Double?, _ spentMicros: Double) -> Double? {
        limitCents.map { max(0, centsToMicros($0) - max(0, spentMicros)) }
    }

    /// A limit in words: "$5.00 a day", "no daily limit".
    static func limitText(_ limits: SpendLimits, _ w: SpendWindow) -> String {
        limitOf(limits, w).map { "\(formatCentsExact($0)) \(w.limitWord)" } ?? "no \(w.adjective) limit"
    }

    /// All three: "$5.00 a day, $20.00 a week, no monthly limit"; "No limit" when none has one.
    static func describeLimits(_ limits: SpendLimits) -> String {
        if SpendWindow.allCases.allSatisfy({ limitOf(limits, $0) == nil }) { return "No limit" }
        let text = SpendWindow.allCases.map { limitText(limits, $0) }.joined(separator: ", ")
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    /// The same inside a sentence: "no limit", "no daily limit, ...".
    static func describeLimitsInline(_ limits: SpendLimits) -> String {
        let text = describeLimits(limits)
        return text.hasPrefix("N") ? "n" + text.dropFirst() : text
    }

    /// A window with a limit of nothing makes a key give nothing at all.
    static func grantsNothing(_ limits: SpendLimits) -> Bool { SpendWindow.allCases.contains { limitOf(limits, $0) == 0 } }

    // MARK: typed amounts

    enum Amount: Equatable, Sendable {
        case empty
        case value(cents: Double)
        case invalid(reason: String)
    }

    /// A money field's text in whole cents, without floating point: "5", "2.50", "$12", "0,5" (a comma before one or
    /// two digits is a decimal mark), "1,250.00" (commas between thousands). More than two decimals that are not
    /// zeros is refused rather than rounded.
    static func parseAmount(_ text: String) -> Amount {
        let notAmount = Amount.invalid(reason: "Enter an amount in dollars, such as 5 or 2.50.")
        let tooMuch = Amount.invalid(reason: "Enter at most \(formatCentsExact(limitCentsMax)).")
        var clean = Array(text.unicodeScalars.filter { !OrgText.isSpace($0) })
        if clean.first == "$" { clean.removeFirst() }
        if clean.isEmpty { return .empty }
        func digits(_ s: ArraySlice<Unicode.Scalar>) -> Bool { s.allSatisfy { ("0"..."9").contains($0) } }
        // Each part keeps its place: "1,,000" has an empty one.
        let commas = clean.split(separator: ",", omittingEmptySubsequences: false)
        if commas.count > 1 {
            let last = commas[commas.count - 1].split(separator: ".", omittingEmptySubsequences: false)
            let thousands = (1...3).contains(commas[0].count) && digits(commas[0])
                && commas[1..<(commas.count - 1)].allSatisfy { $0.count == 3 && digits($0) }
                && last.count <= 2 && last[0].count == 3 && last.allSatisfy(digits)
            if thousands {
                clean.removeAll { $0 == "," }
            } else if commas.count == 2, digits(commas[0]), (1...2).contains(commas[1].count), digits(commas[1]) {
                clean[commas[0].count] = "."
            }
        }
        let parts = clean.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count <= 2, parts.allSatisfy(digits), parts.contains(where: { !$0.isEmpty }) else { return notAmount }
        let whole = parts[0].drop { $0 == "0" }
        var frac = parts.count > 1 ? parts[1] : []
        if frac.count > 2 {
            if frac.dropFirst(2).contains(where: { $0 != "0" }) { return .invalid(reason: "Use at most two decimals.") }
            frac = frac.prefix(2)
        }
        if whole.count > 9 { return tooMuch }
        func number(_ s: ArraySlice<Unicode.Scalar>) -> Double { s.reduce(0) { $0 * 10 + Double($1.value - 0x30) } }
        let cents = number(whole) * 100 + number(frac) * (frac.count == 1 ? 10 : 1)
        return cents > limitCentsMax ? tooMuch : .value(cents: cents)
    }

    /// Cents as they go back into a money field: "5", "2.50", "" for none.
    static func amountText(_ cents: Double?) -> String {
        guard let cents, cents.isFinite else { return "" }
        let c = min(9e15, max(0, round(cents)))
        let rest = c.truncatingRemainder(dividingBy: 100)
        let whole = String(Int64((c / 100).rounded(.down)))
        return rest == 0 ? whole : "\(whole).\(twoDigits(rest))"
    }

    struct LimitTexts: Equatable, Sendable {
        var day = ""
        var week = ""
        var month = ""
        subscript(_ w: SpendWindow) -> String {
            get {
                switch w {
                case .day: day
                case .week: week
                case .month: month
                }
            }
            set {
                switch w {
                case .day: day = newValue
                case .week: week = newValue
                case .month: month = newValue
                }
            }
        }
        var isBlank: Bool { SpendWindow.allCases.allSatisfy { self[$0].isEmpty } }
    }
    typealias LimitErrors = [SpendWindow: String]

    static func limitTexts(_ limits: SpendLimits?) -> LimitTexts {
        LimitTexts(day: amountText(limits?.dailyCents), week: amountText(limits?.weeklyCents), month: amountText(limits?.monthlyCents))
    }

    enum Read<T: Equatable & Sendable>: Equatable, Sendable {
        case value(T)
        case errors(LimitErrors)
        var errors: LimitErrors { if case .errors(let e) = self { return e } else { return [:] } }
    }

    /// Three typed limits. `required`: every window needs an amount (a key's defaults); otherwise an empty window
    /// means no limit (a member's own).
    static func readLimits(_ texts: LimitTexts, _ required: Bool) -> Read<SpendLimits> {
        var errors: LimitErrors = [:]
        var values: [SpendWindow: Double] = [:]
        for w in SpendWindow.allCases {
            switch parseAmount(texts[w]) {
            case .invalid(let reason): errors[w] = reason
            case .empty: if required { errors[w] = "Enter an amount; 0 is allowed." }
            case .value(let cents): values[w] = cents
            }
        }
        return errors.isEmpty ? .value(limitsFrom(values)) : .errors(errors)
    }

    // MARK: the key's name and the key itself

    /// "" when fine, else what is wrong. Mirrors the server's checks.
    static func labelProblem(_ label: String) -> String {
        let clean = OrgText.trim(label)
        if clean.isEmpty { return "Give the key a name, such as “Maths club key”." }
        if clean.unicodeScalars.count > Contract.keyLabelMax { return "Use at most \(Contract.keyLabelMax) characters." }
        if clean.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) { return "The name has characters that cannot be used." }
        return ""
    }

    /// "" when it looks like a key the server takes.
    static func apiKeyProblem(_ key: String) -> String {
        let clean = OrgText.trim(key)
        if clean.isEmpty { return "Paste the API key." }
        if clean.unicodeScalars.contains(where: OrgText.isSpace) { return "An API key has no spaces in it." }
        if !(8...Contract.apiKeyMax).contains(clean.utf16.count) || !clean.unicodeScalars.allSatisfy({ (0x21...0x7E).contains($0.value) }) {
            return "That does not look like an API key."
        }
        return ""
    }

    /// The last four characters the server keeps readable (PooledKey.hint), as shown.
    static func hintText(_ hint: String) -> String { hint.isEmpty ? "Key hidden" : "Ends in \(hint)" }

    // MARK: what a key is to the reader

    enum KeyState: String, Sendable {
        case off
        case notForYou = "not-for-you"
        case nothing, active
    }

    /// What a key does for the reader right now.
    static func keyState(_ key: PooledKey) -> KeyState {
        if !key.enabled { return .off }
        if !key.you.enabled { return .notForYou }
        return grantsNothing(key.you.limits) ? .nothing : .active
    }

    /// The key's line about the reader: "For you: $5.00 a day, ..." or why it gives nothing.
    static func grantSummary(_ key: PooledKey) -> String {
        switch keyState(key) {
        case .off: key.mine ? "Turned off: nobody can use it" : "Turned off by the person who shared it"
        case .notForYou: "Not for you"
        case .nothing: "Gives you nothing: one of your limits is $0.00"
        case .active: "For you: \(describeLimitsInline(key.you.limits))"
        }
    }

    /// "You spent $0.40 in 30 days".
    static func spentSummary(_ spent: Spend, _ who: String = "You") -> String { "\(who) spent \(formatMicros(spent.month)) in 30 days" }

    // MARK: the pool

    struct WindowView: Equatable, Sendable, Identifiable {
        var window: SpendWindow
        var label: String
        var limitCents: Double?
        var spentMicros: Double
        /// nil = no limit.
        var leftMicros: Double?
        /// The big number: "$4.60 left", "No limit".
        var headline: String
        /// The line under it: "$0.40 of $5.00 spent", "$0.40 spent".
        var detail: String
        var id: SpendWindow { window }
    }

    /// The three windows of what the reader can still spend.
    static func poolWindows(_ limits: SpendLimits, _ spent: Spend) -> [WindowView] {
        SpendWindow.allCases.map { w in
            let limit = limitOf(limits, w)
            let left = remainingMicros(limit, spent[w])
            return WindowView(
                window: w, label: w.label, limitCents: limit, spentMicros: spent[w], leftMicros: left,
                headline: left.map { "\(formatMicros($0, down: true)) left" } ?? "No limit",
                detail: limit.map { "\(formatMicros(spent[w])) of \(formatCentsExact($0)) spent" } ?? "\(formatMicros(spent[w])) spent")
        }
    }

    enum PoolState: String, Sendable {
        case ready
        case usedUp = "used-up"
        case noTools = "no-tools"
        case noKeys = "no-keys"
    }

    static func poolState(_ pool: PoolStatus) -> PoolState {
        if pool.keys == 0 { return .noKeys }
        if pool.tools.isEmpty { return .noTools }
        return pool.available ? .ready : .usedUp
    }

    // MARK: lists

    /// The reader's own keys first, then by name, then oldest first.
    static func sortKeys(_ keys: [PooledKey], locale: Locale = .current) -> [PooledKey] {
        OrgText.sorted(keys) { a, b in
            if a.mine != b.mine { return a.mine ? -1 : 1 }
            let by = OrgText.compare(a.label, b.label, locale: locale)
            return by != 0 ? by : OrgText.order(a.createdAt, b.createdAt)
        }
    }

    /// The reader first, then everyone by name.
    static func sortGrants(_ grants: [KeyGrant], _ meId: String, locale: Locale = .current) -> [KeyGrant] {
        OrgText.sorted(grants) { a, b in
            if (a.user.id == meId) != (b.user.id == meId) { return a.user.id == meId ? -1 : 1 }
            let by = OrgText.compare(OrgLogic.nameOf(a.user).lowercased(), OrgLogic.nameOf(b.user).lowercased(), locale: locale)
            return by != 0 ? by : OrgText.compare(a.user.username, b.user.username, locale: locale)
        }
    }

    /// The grants whose name or username contains every word of `query` (case and accents ignored).
    static func filterGrants(_ grants: [KeyGrant], _ query: String) -> [KeyGrant] {
        let words = OrgText.words(OrgText.fold(query))
        if words.isEmpty { return grants }
        return grants.filter { g in
            let hay = OrgText.fold("\(g.user.displayName) \(g.user.username) @\(g.user.username)")
            return words.allSatisfy { OrgText.includes(hay, $0) }
        }
    }

    /// From how many people a filter box is worth having.
    static let filterFrom = 8

    // MARK: a member's row

    enum LimitMode: String, CaseIterable, Sendable {
        /// The key's defaults.
        case `default`
        /// The three amounts of the draft.
        case own
    }

    struct GrantDraft: Equatable, Sendable {
        var enabled: Bool
        var mode: LimitMode
        var texts: LimitTexts
    }

    static func draftOf(_ grant: KeyGrant) -> GrantDraft {
        GrantDraft(enabled: grant.enabled, mode: grant.custom ? .own : .default, texts: limitTexts(grant.custom ? grant.limits : nil))
    }

    enum DraftChange: Sendable {
        case mode(LimitMode, defaults: SpendLimits)
        case text(SpendWindow, String)
        case enabled(Bool)
    }

    /// The draft after a change. Choosing own limits starts from the key's defaults when nothing is typed yet.
    static func updateDraft(_ draft: GrantDraft, _ change: DraftChange) -> GrantDraft {
        var next = draft
        switch change {
        case .enabled(let on): next.enabled = on
        case .text(let w, let text): next.texts[w] = text
        case .mode(let mode, let defaults):
            next.mode = mode
            if mode == .own, draft.texts.isBlank { next.texts = limitTexts(defaults) }
        }
        return next
    }

    struct GrantChange: Equatable, Sendable {
        var enabled: Bool
        /// nil = the key's defaults.
        var limits: SpendLimits?
    }

    /// What would be sent.
    static func readDraft(_ draft: GrantDraft) -> Read<GrantChange> {
        if draft.mode == .default { return .value(GrantChange(enabled: draft.enabled, limits: nil)) }
        switch readLimits(draft.texts, false) {
        case .errors(let errors): return .errors(errors)
        case .value(let limits): return .value(GrantChange(enabled: draft.enabled, limits: limits))
        }
    }

    /// True when saving the draft would change the member's grant. A draft that does not parse counts as changed
    /// (Save then says why).
    static func draftChanged(_ draft: GrantDraft, _ grant: KeyGrant) -> Bool {
        if draft.enabled != grant.enabled || (draft.mode == .own) != grant.custom { return true }
        if draft.mode == .default { return false }
        guard case .value(let change) = readDraft(draft) else { return true }
        return change.limits != grant.limits
    }
}
