import Foundation
import LocalAuthentication
import Security
import os

/// Where the API key of somebody who is not signed in is kept. Tests give SolveSettingsStore one of their own.
protocol SecretStore: Sendable {
    func read() -> SecretRead
    /// False when it could not be kept.
    func write(_ secret: String) -> Bool
    func remove()
}

enum SecretRead: Equatable, Sendable {
    case none
    case secret(String)
    /// There is one, but it cannot be read now (the keychain is locked, or it belongs to a build signed differently).
    case unreadable
}

/// Forgets with the process.
final class MemorySecret: SecretStore {
    private let kept = OSAllocatedUnfairLock<String?>(initialState: nil)
    func read() -> SecretRead { kept.withLock { $0.map(SecretRead.secret) ?? .none } }
    func write(_ secret: String) -> Bool {
        kept.withLock { $0 = secret }
        return true
    }
    func remove() { kept.withLock { $0 = nil } }
}

/// One item of this Mac's keychain, for this app only and never synchronised. No call ever asks the user anything: what
/// would need a question fails instead.
///
/// The data protection keychain is used when the app may (it needs an application identifier, so a team). An app that is
/// only signed to run on this Mac may not (errSecMissingEntitlement) and uses the login keychain. An item there opens
/// for the very build that made it and no other: after an update of such an app the old item cannot be read any more
/// (`unreadable`), and writing puts a new one in its place.
struct KeychainSecret: SecretStore {
    let service: String
    private static let account = "api-key"

    private func query(_ protected: Bool, _ more: [CFString: Any] = [:]) -> CFDictionary {
        var q: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: Self.account]
        if protected { q[kSecUseDataProtectionKeychain] = true }
        return q.merging(more) { $1 } as CFDictionary
    }

    func read() -> SecretRead {
        var locked = false
        for protected in [true, false] {
            let context = LAContext()
            context.interactionNotAllowed = true
            var found: CFTypeRef?
            let status = Quietly.run {
                SecItemCopyMatching(query(protected, [kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne, kSecUseAuthenticationContext: context]), &found)
            }
            switch status {
            case errSecSuccess:
                if let data = found as? Data, let text = String(data: data, encoding: .utf8) { return .secret(text) }
                locked = true
            case errSecItemNotFound, errSecMissingEntitlement: break
            default: locked = true
            }
        }
        return locked ? .unreadable : .none
    }

    func write(_ secret: String) -> Bool {
        // Never changed in place: an item of another build would not allow it.
        remove()
        let item: [CFString: Any] = [
            kSecValueData: Data(secret.utf8), kSecAttrLabel: "QuickWB API key", kSecAttrSynchronizable: false,
        ]
        return Quietly.run {
            let status = SecItemAdd(query(true, item.merging([kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { $1 }), nil)
            return status == errSecSuccess ? status : SecItemAdd(query(false, item), nil)
        } == errSecSuccess
    }

    func remove() {
        for protected in [true, false] { _ = Quietly.run { SecItemDelete(query(protected)) } }
    }

    /// The login keychain asks by itself, whatever the query says, unless the process is told not to.
    private enum Quietly {
        private static let lock = NSLock()
        private typealias Get = @convention(c) (UnsafeMutablePointer<DarwinBoolean>) -> OSStatus
        private typealias Set = @convention(c) (DarwinBoolean) -> OSStatus

        // SecKeychain… is deprecated without a replacement for this.
        private static let functions: (get: Get, set: Set)? = {
            let all = UnsafeMutableRawPointer(bitPattern: -2)
            guard let get = dlsym(all, "SecKeychainGetUserInteractionAllowed"), let set = dlsym(all, "SecKeychainSetUserInteractionAllowed") else { return nil }
            return (unsafeBitCast(get, to: Get.self), unsafeBitCast(set, to: Set.self))
        }()

        static func run(_ work: () -> OSStatus) -> OSStatus {
            guard let functions else { return errSecInteractionNotAllowed }
            return lock.withLock {
                var before = DarwinBoolean(true)
                _ = functions.get(&before)
                guard functions.set(false) == errSecSuccess else { return errSecInteractionNotAllowed }
                defer { _ = functions.set(before) }
                return work()
            }
        }
    }
}
