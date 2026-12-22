import Foundation
import os

/// 'auto': a mouse wheel zooms, a trackpad scroll pans.
enum WheelMode: String, Sendable, CaseIterable { case auto, zoom, pan }

/// src/core/appprefs.ts: settings of this Mac that are not part of a board. Kept in UserDefaults as JSON text
/// under the web app's key names (readStored / writeStored, which Keymap uses too). Stored data is untrusted:
/// anything unknown falls back to the default.
struct AppPrefs: Equatable, Sendable {
    var wheel: WheelMode = .auto
    /// Text boxes are typed as equations.
    var equation = false

    static let wheelModes: [(mode: WheelMode, label: String)] = [
        (.auto, "Automatic"), (.zoom, "Always zooms"), (.pan, "Always pans"),
    ]

    static let prefsKey = "quickwb.prefs"

    /// Where settings are kept; tests give a suite of their own.
    nonisolated(unsafe) private static var defaults = UserDefaults.standard
    private static let cached = OSAllocatedUnfairLock<AppPrefs?>(initialState: nil)

    static func useDefaults(_ other: UserDefaults) {
        defaults = other
        resetAppPrefsCache()
    }

    /// The parsed JSON stored under `key`, or nil (missing, corrupt).
    static func readStored(_ key: String) -> JSONValue? {
        guard let raw = defaults.string(forKey: key) else { return nil }
        return try? JSONValue(parsing: raw)
    }

    static func writeStored(_ key: String, _ value: JSONValue) {
        defaults.set(value.jsonString(), forKey: key)
    }

    static func sanitizeAppPrefs(_ raw: JSONValue?) -> AppPrefs {
        guard case .object? = raw else { return AppPrefs() }
        var prefs = AppPrefs()
        if case .string(let wheel)? = raw?["wheel"], let mode = WheelMode(rawValue: wheel) { prefs.wheel = mode }
        prefs.equation = raw?["equation"] == .bool(true)
        return prefs
    }

    private static func prefs() -> AppPrefs {
        if let known = cached.withLock({ $0 }) { return known }
        let read = sanitizeAppPrefs(readStored(prefsKey))
        cached.withLock { $0 = read }
        return read
    }

    private static func save(_ prefs: AppPrefs) {
        cached.withLock { $0 = prefs }
        writeStored(prefsKey, ["wheel": .string(prefs.wheel.rawValue), "equation": .bool(prefs.equation)])
    }

    static func wheelMode() -> WheelMode { prefs().wheel }

    static func setWheelMode(_ wheel: WheelMode) {
        var p = prefs()
        p.wheel = wheel
        save(p)
    }

    static func equationMode() -> Bool { prefs().equation }

    @MainActor private static var equationListeners: [(id: Int, listener: @MainActor () -> Void)] = []
    @MainActor private static var nextListener = 0

    @MainActor static func setEquationMode(_ equation: Bool) {
        var p = prefs()
        if equation == p.equation { return }
        p.equation = equation
        save(p)
        for entry in equationListeners { entry.listener() }
    }

    /// Called when setEquationMode changes it. Returns an unsubscribe function.
    @MainActor static func onEquationModeChange(_ listener: @escaping @MainActor () -> Void) -> @MainActor () -> Void {
        nextListener += 1
        let id = nextListener
        equationListeners.append((id, listener))
        return { equationListeners.removeAll { $0.id == id } }
    }

    /// Forget what was read (tests).
    static func resetAppPrefsCache() { cached.withLock { $0 = nil } }
}
