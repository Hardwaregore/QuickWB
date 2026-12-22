import Foundation
import Observation

/// src/solve/settings.ts: the Solve settings (API key, whose key, model and answer options): never in a board, never in
/// a .qwb file.
///
/// Signed out they are kept on this Mac: in LocalStorage under `settingsKey`, the API key apart from them in the keychain.
/// Signed in (useAccountSettings) they come from the account: a copy in memory, saving writes through to the server, and
/// what is kept on this Mac is neither read nor written.
///
/// All windows share one account, so they share these. The state is observable: a view that reads it (also through
/// Actions.solveBlock) follows it, which is what the web's SOLVE_AVAILABILITY_EVENT is for.
@MainActor enum SolveSettingsStore {
    @Observable final class State {
        fileprivate var account: SolveSettings?
        /// Goes up when the settings of this Mac change; `local` itself is read lazily, also while a view is drawn.
        fileprivate var localChanges = 0
        @ObservationIgnored fileprivate var local: SolveSettings?
        /// What checkKeySource found out about each organization (KeySources).
        var orgs: [String: KeySources.OrgSourceState] = [:]
    }

    static let state = State()

    /// One screen that brought the account's settings along. `detach()` when it goes away.
    @MainActor final class Attachment {
        fileprivate let write: (AccountSettings) -> Void
        fileprivate init(_ write: @escaping (AccountSettings) -> Void) { self.write = write }

        func detach() {
            attachments.removeAll { $0 === self }
            // Without a way to store them they are not the account's any more.
            if attachments.isEmpty { state.account = nil }
        }
    }

    private static var attachments: [Attachment] = []

    nonisolated static let settingsKey = "quickwb.solve"
    /// Stands in the stored settings while the keychain has a key, so that it is asked only then.
    private static let keyMark = "keyInKeychain"

    /// Where the key of this Mac is kept. A run with a folder of its own (QUICKWB_STORAGE) has an item of its own too, and
    /// unit tests do not touch the keychain unless they set this.
    static var secrets: any SecretStore = standardSecrets(ProcessInfo.processInfo.environment) {
        didSet { forgetLocalCopy() }
    }
    nonisolated static func standardSecrets(_ environment: [String: String], testing: Bool = NSClassFromString("XCTestCase") != nil) -> any SecretStore {
        if testing { return MemorySecret() }
        let service = "com.hardwaregore.QuickWB.solve"
        guard let path = environment["QUICKWB_STORAGE"], !path.isEmpty else { return KeychainSecret(service: service) }
        return KeychainSecret(service: "\(service).test.\(Pointers.hashText(path))")
    }
    /// There is a key in the keychain that could not be read: saving other settings must not remove it.
    private static var keyUnreadable = false

    nonisolated static let defaultSolveSettings = SolveSettings()
    nonisolated private static let maxKeyChars = 300

    /// Switch to the account's settings (`initial` is what the server has, nil for none). `write` stores later changes;
    /// with several windows the newest one's is used.
    @discardableResult
    static func useAccountSettings(_ initial: AccountSettings?, _ write: @escaping (AccountSettings) -> Void) -> Attachment {
        let made = Attachment(write)
        attachments.append(made)
        state.account = sanitizeSolveSettings(initial?.json)
        return made
    }

    /// Signed out: the account's settings go, whoever attached them.
    static func forgetAccount() {
        attachments = []
        state.account = nil
        KeySources.forgetOrgSources()
    }

    enum Location { case mac, account }
    static func solveSettingsLocation() -> Location { state.account == nil ? .mac : .account }

    static let solveSignInNote = Actions.solveSignInNote

    /// Solve needs an account: its key and settings live there.
    static func solveAvailable() -> Bool { state.account != nil }

    /// Remove the settings kept on this Mac (the key moved into an account).
    static func forgetBrowserSolveSettings() {
        LocalStorage.remove(settingsKey)
        secrets.remove()
        forgetLocalCopy()
    }

    /// Current settings (sanitized).
    static func loadSolveSettings() -> SolveSettings { state.account ?? localSettings() }

    /// Store sanitized settings and return them.
    @discardableResult
    static func saveSolveSettings(_ settings: SolveSettings) -> SolveSettings {
        let clean = sanitizeSolveSettings(settings.account.json)
        if state.account != nil {
            state.account = clean
            attachments.last?.write(clean.account)
        } else {
            saveLocal(clean)
        }
        return clean
    }

    // MARK: On this Mac

    private static func localSettings() -> SolveSettings {
        _ = state.localChanges
        if let known = state.local { return known }
        let stored = LocalStorage.json(settingsKey)
        var out = sanitizeSolveSettings(stored)
        out.apiKey = ""
        keyUnreadable = false
        if stored?[keyMark] == .bool(true) {
            switch secrets.read() {
            case .secret(let key): out.apiKey = sanitizeSolveSettings(["apiKey": .string(key)]).apiKey
            case .unreadable: keyUnreadable = true
            case .none: break
            }
        }
        state.local = out
        return out
    }

    private static func saveLocal(_ clean: SolveSettings) {
        let before = localSettings()
        var stored = clean.account.json.objectValue ?? [:]
        stored["apiKey"] = nil
        var kept = keyUnreadable
        if !clean.apiKey.isEmpty {
            // A key that cannot be kept lives until the app quits; `write` leaves no older one behind.
            let there = clean.apiKey == before.apiKey && LocalStorage.json(settingsKey)?[keyMark] == .bool(true)
            kept = there || secrets.write(clean.apiKey)
            keyUnreadable = false
        } else if !before.apiKey.isEmpty {
            secrets.remove()
        }
        if kept { stored[keyMark] = true }
        LocalStorage.setJSON(.object(stored), settingsKey)
        state.local = clean
        state.localChanges += 1
    }

    /// The next reader looks at what is stored.
    private static func forgetLocalCopy() {
        state.local = nil
        state.localChanges += 1
    }

    // MARK: Cleaning

    nonisolated private static let reControl = SolveText.regex(#"[\u0000-\u0008\u000B-\u001F\u007F-\u009F]"#)

    /// Custom instructions as they are stored and sent: unified newlines, no control characters, trimmed, capped.
    nonisolated static func cleanInstructions(_ value: String?) -> String {
        guard let value else { return "" }
        let lines = SolveText.unifyBreaks(value).replacingOccurrences(of: "\u{2028}", with: "\n").replacingOccurrences(of: "\u{2029}", with: "\n")
        return SolveText.cut(SolveText.trim(SolveText.replace(reControl, lines, "")), SolveTypes.instructionsMaxChars)
    }

    /// Organization ids as the server accepts them in AccountSettings.keySource.
    nonisolated private static let reOrgId = SolveText.regex(#"^[A-Za-z0-9_-]{1,200}\z"#)

    /// An organization key source ("org:<id>"); nil for "own", absent or anything malformed (which all mean the user's own key).
    nonisolated static func sanitizeKeySource(_ value: String?) -> KeySourceSetting? {
        guard let value, value.hasPrefix("org:") else { return nil }
        let id = String(value.dropFirst(4))
        return SolveText.matches(reOrgId, id) ? .org(id) : nil
    }

    /// Keep only the printable ASCII characters of the key (which drops the whitespace and line breaks a pasted key
    /// often carries, and anything else that could not be sent in an HTTP header) and cap it; an unknown model becomes
    /// the default. The options are kept only when they are valid and differ from the default, and so is keySource
    /// (only an organization). Anything but an object gives the defaults.
    nonisolated static func sanitizeSolveSettings(_ value: JSONValue?) -> SolveSettings {
        guard let value, let record = value.objectValue else { return defaultSolveSettings }
        var out = defaultSolveSettings
        if let key = record["apiKey"]?.stringValue {
            out.apiKey = String(String.UnicodeScalarView(key.unicodeScalars.filter { (0x21...0x7E).contains($0.value) }.prefix(maxKeyChars)))
        }
        if let model = record["model"]?.stringValue, let known = SolveTypes.solveModels.first(where: { SolveText.same($0.id, model) }) { out.model = known.id }
        if let effort = record["effort"]?.stringValue.flatMap(SolveEffort.init), effort != SolveTypes.defaultSolveEffort { out.effort = effort }
        if record["showWork"] == .bool(false) { out.showWork = false }
        if record["visuals"] == .bool(false) { out.visuals = false }
        let instructions = cleanInstructions(record["instructions"]?.stringValue)
        if !instructions.isEmpty { out.instructions = instructions }
        if record["showThinking"] == .bool(false) { out.showThinking = false }
        if record["annotate"] == .bool(false) { out.annotate = false }
        out.keySource = sanitizeKeySource(record["keySource"]?.stringValue)
        return out
    }

    /// "sk-ant-…1234": enough to recognise a key without showing it; "" for an empty key.
    nonisolated static func maskApiKey(_ apiKey: String) -> String {
        let key = Array(SolveText.trim(apiKey).utf16)
        if key.isEmpty { return "" }
        // A short string is not a real key; never echo more than a quarter of it back.
        if key.count < 24 { return "…" + Expr.string(key.suffix(min(4, key.count / 4))) }
        return Expr.string(key.prefix(7)) + "…" + Expr.string(key.suffix(4))
    }
}

extension SolveSettings {
    /// As the account API stores them.
    var account: AccountSettings {
        AccountSettings(
            apiKey: apiKey, model: model, effort: effort?.rawValue, showWork: showWork, visuals: visuals, instructions: instructions,
            showThinking: showThinking, keySource: keySource?.rawValue, annotate: annotate)
    }
}

/// The key must not turn up in a log or a crash report by way of string interpolation.
extension SolveSettings: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    var description: String { "SolveSettings(model: \(model), keySource: \(keySource?.rawValue ?? "own"), key: \(apiKey.isEmpty ? "none" : "set"))" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["model": model]) }
}
