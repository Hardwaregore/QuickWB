import Foundation

/// The app's `localStorage`: small strings that are not part of a board (the last view, who was signed in ...).
/// Nothing secret, never board contents. Tests point `defaults` at a throwaway suite.
enum LocalStorage {
    nonisolated(unsafe) static var defaults: UserDefaults = .standard

    static func string(_ key: String) -> String? { defaults.string(forKey: key) }
    static func set(_ value: String, _ key: String) { defaults.set(value, forKey: key) }
    static func remove(_ key: String) { defaults.removeObject(forKey: key) }

    /// The parsed JSON under `key`, or nil (missing, corrupt).
    static func json(_ key: String) -> JSONValue? { string(key).flatMap { try? JSONValue(parsing: $0) } }
    static func setJSON(_ value: JSONValue, _ key: String) { set(value.jsonString(), key) }
}
