import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Where the cursor goes when a form is refused, in a window that is never put on a screen.
@MainActor final class OrgsWindowTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    private static let me = User(id: "me", username: "me", displayName: "Me", avatar: 0, role: .admin)

    /// Not the bench's own window: the app would attach its dialogs to that one as sheets.
    private func window(_ view: some View) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 1400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: VStack(alignment: .leading, spacing: 16) { view }.frame(width: 700).frame(maxHeight: .infinity, alignment: .top))
        window.contentView?.layoutSubtreeIfNeeded()
        return window
    }

    /// The text fields of a window, from the top down and then from left to right.
    private func fields(_ window: NSWindow) -> [NSTextField] {
        var found: [(field: NSTextField, at: NSRect)] = []
        func look(_ view: NSView) {
            if let field = view as? NSTextField, field.isEditable { found.append((field, field.convert(field.bounds, to: nil))) }
            view.subviews.forEach(look)
        }
        window.contentView?.layoutSubtreeIfNeeded()
        window.contentView.map(look)
        found.sort { a, b in
            if abs(a.at.midY - b.at.midY) > 4 { return a.at.midY > b.at.midY }
            return a.at.minX < b.at.minX
        }
        return found.map(\.field)
    }

    /// Which of them has the cursor.
    private func cursor(_ window: NSWindow) -> Int? {
        guard let editor = window.firstResponder as? NSTextView, let field = editor.delegate as? NSTextField else { return nil }
        return fields(window).firstIndex(of: field)
    }

    private func pressReturn(_ window: NSWindow, in field: Int) throws {
        XCTAssertTrue(window.makeFirstResponder(fields(window)[field]))
        window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "\r",
            charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)))
    }

    func testTheCursorGoesToTheFirstProblem() async throws {
        let stub = OrgsStub()
        stub.on("GET orgs", ["orgs": []])
        stub.on("GET orgs/o1", [
            "org": ["id": "o1", "name": "Club", "role": "owner", "status": "active", "members": 1], "policy": OrgPolicy.standard.json, "aiAllowed": [], "ownerBanned": false,
            "members": [["user": ["id": "me", "username": "me", "displayName": "Me", "avatar": 0], "role": "owner", "status": "active", "access": "default", "ai": [:], "joinedAt": 1]],
        ])
        stub.on("GET orgs/o1/keys", ["keys": [], "pool": ["orgId": "o1", "keys": 0, "limits": ["dailyCents": 0, "weeklyCents": 0, "monthlyCents": 0], "spent": ["day": 0, "week": 0, "month": 0], "available": false, "tools": []]])
        let bench = OrgsBench(Api(base: URL(string: "http://stub.test/")!, transport: stub), Self.me)
        let page = try await bench.page(["o1", "keys"]), keys = page.model!.keys
        try await until("the keys") { keys.answer.value != nil }
        let share = keys.share
        share.open()
        let window = window(OrgKeysTab(keys: keys))
        defer { window.close() }
        try await until("the form") { fields(window).count == 5 }
        try await until("the cursor in the first field") { cursor(window) == 0 }

        try pressReturn(window, in: 4)
        try await until("the name") { cursor(window) == 0 && !share.labelProblem.isEmpty }
        share.label = "Club key"
        try pressReturn(window, in: 0)
        try await until("the key") { cursor(window) == 1 && share.labelProblem.isEmpty }
        share.secret = "sk-ant-test-0123456789"
        share.type(.day, "5")
        share.type(.week, "x")
        try pressReturn(window, in: 1)
        try await until("the second amount") { cursor(window) == 3 }
        XCTAssertFalse(stub.asked.contains("POST orgs/o1/keys"))
    }

    func testTheOtherForms() async throws {
        let bench = OrgsBench(Api(base: URL(string: "http://stub.test/")!, transport: OrgsStub()), Self.me)
        let ctx = await bench.visit("organizations"), list = OrgList(ctx)
        list.openForm()
        let form = window(OrgListView(list: list))
        try await until("the form") { fields(form).count == 1 }
        try pressReturn(form, in: 0)
        try await until("the name") { cursor(form) == 0 && !list.nameProblem.isEmpty }
        form.close()

        // The storage limit's dialog: the cursor starts in it and comes back to it.
        let person = AdminUser(id: "u", username: "uma", displayName: "", avatar: 0, role: .user, status: .active, createdAt: 1, lastSeen: 1, storageBytes: 0, quotaBytes: nil, boards: 0, banReason: "")
        let admin = AdminPage(ctx, service: OrgsFakeAdmin([person]))
        let asking = Task { await admin.start(.quota, person) }
        try await until("the dialog") { !bench.window.modals.isEmpty }
        let dialog: Kit.FormDialog<AdminQuotaField> = try bench.dialog()
        let quota = window(dialog)
        defer { quota.close() }
        try await until("the cursor in it") { cursor(quota) == 0 }
        dialog.content.draft.problem = "Enter a number."
        quota.makeFirstResponder(nil)
        XCTAssertNil(cursor(quota))
        // SwiftUI hears of it a moment later.
        try await Task.sleep(for: .milliseconds(200))
        _ = try? await dialog.submit()
        try await until("the cursor in it again") { cursor(quota) == 0 }
        dialog.finish(false)
        await asking.value
    }

    func testTheSettingsOfTheServer() async throws {
        let bench = OrgsBench(Api(base: URL(string: "http://stub.test/")!, transport: OrgsStub()), Self.me)
        let admin = AdminPage(await bench.visit("admin", ["server"]), service: OrgsFakeAdmin([]))
        let window = window(AdminView(admin: admin))
        defer { window.close() }
        try await until("the form") { admin.settings.value != nil && fields(window).count == 2 }
        let form = admin.settings.value!
        form.most = ""
        try pressReturn(window, in: 1)
        try await until("most accounts") { cursor(window) == 0 && !form.mostError.isEmpty }
        form.most = "30"
        form.quota = nil
        try pressReturn(window, in: 0)
        try await until("the storage") { cursor(window) == 1 && !form.quotaError.isEmpty }
        form.discard()
    }
}
