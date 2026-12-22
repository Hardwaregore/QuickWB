import Foundation

/// Writes the Solve settings of a signed-in user to the server (src/account/settingswriter.ts): one request at a time,
/// the latest value wins. A value that could not be written stays pending until retry(). Nothing is sent unless
/// verifyUser() confirms that the same user is still signed in (another window may have changed the session).
///
/// When the stored settings could not be read at start (`stored` is given), what the user saw were the defaults. So
/// only what was set to something else here replaces the stored value: an empty key, the default model and an absent
/// option mean "unknown" and keep what the server has. Once a field was set here, later values of it are sent as they
/// are (an empty key is then "Remove key").
@MainActor
final class SettingsWriter {
    private let defaultModel: String
    private let put: @MainActor (AccountSettings) async throws -> Void
    private let verifyUser: @MainActor () async throws -> Bool
    private let onError: @MainActor (Error) -> Void
    private let stored: (@MainActor () async throws -> AccountSettings?)?

    private var latest: AccountSettings?
    /// Counts the writes, to tell a newer value from an equal one.
    private var written = 0
    /// Fields set here to something the user chose.
    private var chosen = Set<String>()
    private var chain: Task<Void, Never>?

    /// `defaultModel`: DEFAULT_SOLVE_MODEL.
    init(
        defaultModel: String, put: @escaping @MainActor (AccountSettings) async throws -> Void,
        verifyUser: @escaping @MainActor () async throws -> Bool, onError: @escaping @MainActor (Error) -> Void,
        stored: (@MainActor () async throws -> AccountSettings?)? = nil
    ) {
        self.defaultModel = defaultModel
        self.put = put
        self.verifyUser = verifyUser
        self.onError = onError
        self.stored = stored
    }

    /// True while the server does not have the latest value.
    var pending: Bool { latest != nil }

    /// Returns when nothing is in flight.
    func idle() async { await chain?.value }

    func write(_ settings: AccountSettings) {
        latest = settings
        written += 1
        for field in SettingsWriter.fields {
            let set = field.has(settings) && !(field.name == "apiKey" && settings.apiKey.isEmpty) && !(field.name == "model" && settings.model == defaultModel)
            if set { chosen.insert(field.name) }
        }
        retry()
    }

    func retry() {
        let before = chain
        chain = Task { @MainActor in
            await before?.value
            await push()
        }
    }

    private func push() async {
        guard let settings = latest else { return }
        let which = written
        do {
            guard try await verifyUser() else { throw ApiFailure(401, "unauthenticated", "Signed in as someone else.") }
            var sent = settings
            if let stored { sent = merge(try await stored(), settings) }
            try await put(sent)
            if written == which { latest = nil }
        } catch {
            onError(error)
        }
    }

    /// `settings` over `kept`, field by field, as far as they were chosen here. (Chosen before and absent now: back to
    /// the default.)
    private func merge(_ kept: AccountSettings?, _ settings: AccountSettings) -> AccountSettings {
        guard var out = kept else {
            // Nothing stored: what was not chosen is left out, but the key and the model always go.
            var out = AccountSettings(apiKey: settings.apiKey, model: settings.model)
            for field in SettingsWriter.fields where chosen.contains(field.name) { field.copy(settings, &out) }
            return out
        }
        for field in SettingsWriter.fields where chosen.contains(field.name) { field.copy(settings, &out) }
        return out
    }

    private struct Field {
        let name: String
        let has: (AccountSettings) -> Bool
        let copy: (AccountSettings, inout AccountSettings) -> Void

        init(_ name: String, _ path: WritableKeyPath<AccountSettings, String>) {
            self.name = name
            has = { _ in true }
            copy = { $1[keyPath: path] = $0[keyPath: path] }
        }

        init<Value>(_ name: String, _ path: WritableKeyPath<AccountSettings, Value?>) {
            self.name = name
            has = { $0[keyPath: path] != nil }
            copy = { $1[keyPath: path] = $0[keyPath: path] }
        }
    }

    private static let fields = [
        Field("apiKey", \.apiKey), Field("model", \.model), Field("effort", \.effort), Field("showWork", \.showWork), Field("visuals", \.visuals),
        Field("instructions", \.instructions), Field("showThinking", \.showThinking), Field("keySource", \.keySource), Field("annotate", \.annotate),
    ]
}
