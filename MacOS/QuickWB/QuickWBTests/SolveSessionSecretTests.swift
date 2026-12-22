import Foundation
import Security
import XCTest
@testable import QuickWB

/// Signed out: the Solve settings on this Mac, with the key in the real keychain, under a service of these tests' own that
/// is removed again.
@MainActor final class SolveSessionSecretTests: XCTestCase {
    private var service = ""

    override func setUp() async throws {
        ShellTestSupport.prepare()
        service = "com.hardwaregore.QuickWB.tests.\(UUID().uuidString)"
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.secrets = KeychainSecret(service: service)
    }

    override func tearDown() async throws {
        SolveSettingsStore.forgetAccount()
        SolveSettingsStore.forgetBrowserSolveSettings()
        XCTAssertEqual(items().count, 0, "left in the keychain")
        SolveSettingsStore.secrets = MemorySecret()
        ShellTestSupport.cleanUp()
    }

    /// The items of these tests, without what is in them.
    private func items() -> [[String: Any]] {
        var found: CFTypeRef?
        let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecMatchLimit: kSecMatchLimitAll, kSecReturnAttributes: true]
        return SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess ? found as? [[String: Any]] ?? [] : []
    }
    /// What the app finds when it is started again.
    private func restart() { SolveSettingsStore.secrets = KeychainSecret(service: service) }
    private var stored: JSONValue? { LocalStorage.json(SolveSettingsStore.settingsKey) }

    func testTheKeychainItem() {
        let secret = KeychainSecret(service: service)
        XCTAssertEqual(secret.read(), .none)
        secret.remove()
        XCTAssertTrue(secret.write("one"))
        XCTAssertTrue(secret.write("two é"))
        XCTAssertEqual(secret.read(), .secret("two é"))
        XCTAssertEqual(items().count, 1)
        XCTAssertNotEqual(items().first?[kSecAttrSynchronizable as String] as? Bool, true)
        XCTAssertEqual(KeychainSecret(service: service + ".other").read(), .none)
        secret.remove()
        XCTAssertEqual(secret.read(), .none)
        XCTAssertEqual(items().count, 0)
    }

    func testSettingsOutliveTheAppAndTheKeyIsOnlyInTheKeychain() throws {
        var settings = SolveSettings(apiKey: " sk-ant-of-this-mac\n", model: "claude-opus-5-5")
        settings.showWork = false
        settings.instructions = "Short."
        SolveSettingsStore.saveSolveSettings(settings)
        XCTAssertEqual(stored, ["model": "claude-opus-5-5", "showWork": false, "instructions": "Short.", "keyInKeychain": true])
        settings.apiKey = "sk-ant-of-this-mac"
        restart()
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings(), settings)
        XCTAssertEqual(SolveSettingsStore.solveSettingsLocation(), .mac)
        XCTAssertFalse(SolveSettingsStore.solveAvailable())

        // Other settings change: the key stays. Then it is taken out.
        settings.showWork = nil
        SolveSettingsStore.saveSolveSettings(settings)
        restart()
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings(), settings)
        settings.apiKey = ""
        SolveSettingsStore.saveSolveSettings(settings)
        XCTAssertEqual(items().count, 0)
        XCTAssertEqual(stored, ["model": "claude-opus-5-5", "instructions": "Short."])
        restart()
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings(), settings)
    }

    func testAnAccountsSettingsAreNotKeptHere() {
        SolveSettingsStore.saveSolveSettings(SolveSettings(apiKey: "sk-ant-guest"))
        let before = stored
        let account = SolveSettingsStore.useAccountSettings(AccountSettings(apiKey: "sk-ant-account", model: "claude-opus-5-5")) { _ in }
        SolveSettingsStore.saveSolveSettings(SolveSettings(apiKey: "sk-ant-account-2", model: "claude-opus-5-5"))
        XCTAssertEqual(stored, before)
        XCTAssertEqual(KeychainSecret(service: service).read(), .secret("sk-ant-guest"))
        account.detach()
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "sk-ant-guest")
        SolveSettingsStore.forgetBrowserSolveSettings()
        XCTAssertNil(stored)
        XCTAssertEqual(items().count, 0)
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings(), SolveSettingsStore.defaultSolveSettings)
    }

    private final class Stub: SecretStore, @unchecked Sendable {
        var answer = SecretRead.none
        var writes = true
        var calls: [String] = []
        func read() -> SecretRead { calls.append("read"); return answer }
        func write(_ secret: String) -> Bool { calls.append("write \(secret)"); return writes }
        func remove() { calls.append("remove") }
    }

    func testAKeychainThatDoesNotAnswer() {
        let stub = Stub()
        SolveSettingsStore.secrets = stub
        // Nobody asks it while no key was ever kept.
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "")
        SolveSettingsStore.saveSolveSettings(SolveSettings(model: "claude-opus-5-5"))
        XCTAssertEqual(stub.calls, [])

        // One that takes nothing: the key lasts until the app quits.
        stub.writes = false
        SolveSettingsStore.saveSolveSettings(SolveSettings(apiKey: "a"))
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "a")
        XCTAssertNil(stored?["keyInKeychain"])
        stub.writes = true
        SolveSettingsStore.saveSolveSettings(SolveSettings(apiKey: "a"))
        XCTAssertEqual(stub.calls, ["write a", "write a"])

        // Locked: other settings can be changed without losing it.
        stub.answer = .unreadable
        let again = Stub()
        again.answer = .unreadable
        SolveSettingsStore.secrets = again
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "")
        var settings = SolveSettings()
        settings.visuals = false
        SolveSettingsStore.saveSolveSettings(settings)
        XCTAssertEqual(again.calls, ["read"])
        let open = Stub()
        open.answer = .secret("a")
        SolveSettingsStore.secrets = open
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().apiKey, "a")
        XCTAssertEqual(SolveSettingsStore.loadSolveSettings().visuals, false)
        SolveSettingsStore.secrets = KeychainSecret(service: service)
    }

    func testWhichKeychainItemARunUses() throws {
        func service(_ environment: [String: String]) -> String? { (SolveSettingsStore.standardSecrets(environment, testing: false) as? KeychainSecret)?.service }
        XCTAssertEqual(service([:]), "com.hardwaregore.QuickWB.solve")
        let test = try XCTUnwrap(service(["QUICKWB_STORAGE": "/tmp/a"]))
        XCTAssertTrue(test.hasPrefix("com.hardwaregore.QuickWB.solve.test."))
        XCTAssertNotEqual(test, service(["QUICKWB_STORAGE": "/tmp/b"]))
        XCTAssertTrue(SolveSettingsStore.standardSecrets([:]) is MemorySecret)
    }
}
