import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the account page, to look at while working on it: set RENDER_DIR to a folder.
@MainActor final class AccountRenderTests: XCTestCase {
    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        ShellTestSupport.prepare()
    }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    nonisolated private static let day = 86_400_000.0

    /// A server with a few of everything.
    private func bench(_ section: String?, full: Bool = true) -> AccountTestBench {
        let now = Date().timeIntervalSince1970 * 1000, day = Self.day
        let bench = AccountTestBench(.account(section: section), admin: full) { r in
            let path = r.url!.path
            let user: JSONValue = ["id": "u-ada", "username": "ada", "displayName": "Ada Lovelace", "avatar": 0, "role": "admin"]
            if r.httpMethod == "POST" {
                return .json(["token": ["id": "t9", "name": "Work laptop", "scope": "write", "createdAt": .number(now), "lastUsed": 0], "secret": "qwb_9vJ3kQxW2mTzR7bLcY5nHd8sFgPa4eUoXi1tKq6wZrM"], 201)
            }
            if path.hasSuffix("profile") { return .json(["user": user, "createdAt": .number(now - 300 * day), "storageBytes": 190_840_832, "quotaBytes": 2_147_483_648, "boards": 12]) }
            if path.hasSuffix("tokens") {
                return .json(["tokens": full ? [
                    ["id": "t1", "name": "Claude Code", "scope": "write", "createdAt": .number(now - 40 * day), "lastUsed": .number(now - 300_000)],
                    ["id": "t2", "name": "Backup script on the server", "scope": "read", "createdAt": .number(now - 80 * day), "lastUsed": 0],
                    ["id": "t3", "name": "Cleaner", "scope": "full", "createdAt": .number(now - 90 * day), "lastUsed": .number(now - 60 * day)],
                ] : []])
            }
            if path.hasSuffix("grants") {
                return .json(["grants": full ? [["id": "g1", "clientName": "Claude", "sentTo": "claude.ai", "scope": "write", "createdAt": .number(now - 3 * day), "lastUsed": .number(now - 3_700_000)]] : []])
            }
            if path.hasSuffix("orgs") { return .json(["orgs": full ? [["id": "o1", "name": "Maths club", "role": "member", "status": "active", "members": 3]] : []]) }
            if path.hasSuffix("pool") {
                return .json([
                    "orgId": "o1", "keys": 2, "tools": ["solve", "handwriting"], "available": true, "limits": ["dailyCents": 500, "weeklyCents": nil, "monthlyCents": nil],
                    "spent": ["day": 350, "week": 350, "month": 350],
                ])
            }
            return .empty(404)
        }
        if full { bench.user.displayName = "Ada Lovelace" }
        return bench
    }

    private func page(_ name: String, _ bench: AccountTestBench, width: CGFloat = 1000, height: CGFloat = 760, _ prepare: (AccountShell) async throws -> Void = { _ in }) async throws {
        let shell = bench.shell()
        try await prepare(shell)
        try await Self.shoot("account-\(name)", width: width, height: height, AccountFrame(shell: shell))
    }

    /// As the window server draws it, glass and all: the window is far outside every screen and never key.
    static func shoot(_ name: String, width: CGFloat, height: CGFloat, _ view: some View) async throws {
        typealias Capture = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
        let dir = try XCTUnwrap(ProcessInfo.processInfo.environment["RENDER_DIR"])
        let symbol = try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage"))
        let capture = unsafeBitCast(symbol, to: Capture.self)
        for theme in [ThemeName.light, .dark] {
            let window = NSWindow(contentRect: NSRect(x: -20000, y: -20000, width: width, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = Theme.appearance(theme)
            window.contentView = NSHostingView(rootView: view.frame(width: width, height: height).background(Theme.bg).environment(\.controlActiveState, .key))
            window.orderBack(nil)
            try await Task.sleep(for: .milliseconds(700))
            // Only this window, without its shadow.
            let image = try XCTUnwrap(capture(.null, 1 << 3, UInt32(window.windowNumber), 1 << 0)?.takeRetainedValue(), "not captured")
            window.close()
            let file = URL(filePath: dir).appending(path: "\(name)-\(theme.rawValue).png")
            try XCTUnwrap(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])).write(to: file)
            print("IMAGE \(file.path) \(image.width)x\(image.height)")
        }
    }

    func testSections() async throws {
        let settings = AccountSettings(apiKey: "sk-ant-api03-not-a-real-key-Zx9q", model: SolveTypes.defaultSolveModel)
        let attachment = SolveSettingsStore.useAccountSettings(settings) { _ in }
        defer { attachment.detach() }
        for section in ["profile", "ai", "security", "connections", "danger"] {
            try await page(section, bench(section), height: section == "connections" ? 2700 : section == "ai" ? 1240 : 900)
        }
    }

    func testEmptySections() async throws {
        let attachment = SolveSettingsStore.useAccountSettings(nil) { _ in }
        defer { attachment.detach() }
        for section in ["profile", "ai", "connections"] { try await page("\(section)-plain", bench(section, full: false), width: 1440, height: 900) }
        try await page("narrow", bench("connections"), width: 720, height: 900)
    }

    func testParts() async throws {
        let ctx = { (bench: AccountTestBench) in bench.shell([AccountSection(id: "x", label: "x", icon: .user) { _ in EmptyView() }]).current!.ctx }
        func column(_ name: String, _ view: some View) async throws {
            try await ShellRenderTests.render("account-part-\(name)", width: 740, settle: .milliseconds(300), VStack(alignment: .leading, spacing: 16) { view }.padding(30))
        }
        let connections = ConnectionsState(ctx(bench(nil)))
        await connections.tokens.reload()
        await connections.apps.reload()
        connections.openForm()
        connections.name = "Claude Code"
        await connections.make()
        try await column("newtoken", ConnectionsSection(model: connections))
        connections.name = "Work laptop"
        connections.scope = .full
        await connections.make()
        try await column("secret", ConnectionsSection(model: connections))

        let profile = ProfileModel(ctx(bench(nil)))
        profile.take(AccountTestBench.picture(900, 600))
        for _ in 0..<100 where profile.editor == nil { try await Task.sleep(for: .milliseconds(10)) }
        profile.editor?.setZoom(1.6)
        profile.name = "Countess of Lovelace"
        try await column("picture", ProfileSection(model: profile))
    }
}
