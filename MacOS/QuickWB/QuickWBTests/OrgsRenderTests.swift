import SwiftUI
import XCTest
@testable import QuickWB

/// Pictures of the Organizations and Admin sections, to look at while working on them: set RENDER_DIR to a folder.
@MainActor final class OrgsRenderTests: XCTestCase {
    override func setUp() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        ShellTestSupport.prepare()
    }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    nonisolated private static let now = Date().timeIntervalSince1970 * 1000
    nonisolated private static func ago(_ days: Double) -> JSONValue { .number(now - days * 86_400_000) }
    nonisolated private static func user(_ name: String) -> JSONValue {
        let id = name.components(separatedBy: " ")[0].lowercased()
        return ["id": .string("u-\(id)"), "username": .string(id), "displayName": .string(name), "avatar": 0]
    }
    nonisolated private static func member(_ name: String, _ role: String = "member", _ more: JSONObject = [:]) -> JSONValue {
        .object(["user": user(name), "role": .string(role), "status": "active", "access": "default", "ai": [:], "joinedAt": ago(40)].merging(more) { $1 })
    }
    nonisolated private static let names = ["Bob Stone", "Chloé Martin", "Dan Okafor", "Eve Larsen", "Finn Weber", "Grace Hopper", "Hiro Tanaka", "Ines Costa"]

    nonisolated private static func detail(_ role: String, _ members: [JSONValue], ownerBanned: Bool = false) -> JSONValue {
        [
            "org": ["id": "o1", "name": "Maths club", "role": .string(role), "status": "active", "members": JSONValue(members.count { $0["status"] == "active" })],
            "policy": ["defaultAccess": "view", "membersCreateBoards": true, "outsideSharing": false, "ai": ["figures": false]], "members": .array(members),
            "aiAllowed": ["solve", "handwriting", "figures"], "ownerBanned": .bool(ownerBanned),
        ]
    }
    nonisolated private static func limits(_ d: Double?, _ w: Double?, _ m: Double?) -> JSONValue {
        func v(_ x: Double?) -> JSONValue { x.map(JSONValue.number) ?? .null }
        return ["dailyCents": v(d), "weeklyCents": v(w), "monthlyCents": v(m)]
    }
    nonisolated private static func spent(_ d: Double, _ w: Double, _ m: Double) -> JSONValue { ["day": .number(d), "week": .number(w), "month": .number(m)] }
    nonisolated private static func key(_ id: String, _ label: String, _ owner: String, mine: Bool = false, enabled: Bool = true, you: Bool = true) -> JSONValue {
        [
            "id": .string(id), "label": .string(label), "owner": user(owner), "mine": .bool(mine), "enabled": .bool(enabled), "hint": "Zx9q", "limits": limits(500, 2000, 5000),
            "you": ["enabled": .bool(you), "limits": limits(500, 2000, nil), "spent": spent(41_200, 3_150_000, 9_990_000)],
            "total": mine ? spent(1_250_000, 8_400_000, 41_730_000) : .null, "createdAt": ago(20),
        ]
    }

    private func bench(_ prepare: (OrgsStub) -> Void) -> OrgsBench {
        let stub = OrgsStub()
        prepare(stub)
        return OrgsBench(Api(base: URL(string: "http://stub.test/")!, transport: stub), User(id: "u-ada", username: "ada", displayName: "Ada Lovelace", avatar: 0, role: .admin))
    }

    private func column(_ name: String, settle: Duration = .milliseconds(250), _ view: some View) async throws {
        try await ShellRenderTests.render("orgs-\(name)", width: 740, settle: settle, VStack(alignment: .leading, spacing: 16) { view }.padding(30))
    }
    private func section(_ name: String, _ bench: OrgsBench, _ path: [String] = []) async throws {
        let ctx = await bench.visit("organizations", path)
        let view = AccountSection.organizations.content(ctx)
        try await Task.sleep(for: .milliseconds(150))
        try await column(name, view)
    }

    // MARK: organizations

    func testLists() async throws {
        try await section("list-empty", bench { $0.on("GET orgs", ["orgs": []]) })
        let full = bench {
            $0.on("GET orgs", ["orgs": [
                ["id": "o1", "name": "Maths club", "role": "owner", "status": "active", "members": 12],
                ["id": "o2", "name": "Class 9b, physics and chemistry", "role": "admin", "status": "active", "members": 1],
                ["id": "o3", "name": "Chess", "role": "member", "status": "active", "members": 4],
                ["id": "o4", "name": "Robotics", "role": "admin", "status": "invited", "members": 7, "invitedBy": Self.user("Grace Hopper")],
                ["id": "o5", "name": "Reading group", "role": "member", "status": "invited", "members": 3],
            ]])
        }
        try await section("list", full)
        let list = OrgList(await full.visit("organizations"))
        await list.orgs.reload()
        list.openForm()
        await list.create()
        try await column("list-form", OrgListView(list: list))
        try await section("list-failed", bench { $0.refuse("GET orgs", 500, "internal") })
    }

    func testTabs() async throws {
        let many = [Self.member("Ada Lovelace", "owner")] + Self.names.enumerated().map { i, name in
            Self.member(name, i < 2 ? "admin" : "member", i == 3 ? ["access": "none", "ai": ["solve": false]] : i == 5 ? ["ai": ["figures": true]] : [:])
        } + [Self.member("Zoe Brown", "member", ["status": "invited", "joinedAt": Self.ago(2)])]
        for role in ["owner", "member"] {
            let bench = bench {
                $0.on("GET orgs/o1", Self.detail(role, role == "owner" ? many : [Self.member("Ada Lovelace"), Self.member("Bob Stone", "owner"), Self.member("Dan Okafor", "admin")]))
                $0.on("GET orgs/o1/keys", ["keys": [], "pool": ["orgId": "o1", "keys": 0, "limits": Self.limits(0, 0, 0), "spent": Self.spent(0, 0, 0), "available": false, "tools": ["solve"]]])
            }
            for tab in ["members", "access", "ai", "keys", "settings"] { try await section("\(role)-\(tab)", bench, ["o1", tab]) }
            if role == "owner" {
                try await section("member-owner", bench, ["o1", "members", "u-bob"])
                try await section("member-plain", bench, ["o1", "members", "u-eve"])
                try await section("member-invited", bench, ["o1", "members", "u-zoe"])
                try await section("member-missing", bench, ["o1", "members", "u-nobody"])
            }
        }
        let banned = bench { $0.on("GET orgs/o1", Self.detail("admin", [Self.member("Ada Lovelace", "admin"), Self.member("Bob Stone", "owner")], ownerBanned: true)) }
        try await section("member-takeover", banned, ["o1", "members", "u-ada"])
        try await section("gone", bench { _ in }, ["o9"])
    }

    func testInviting() async throws {
        let bench = bench {
            $0.on("GET orgs/o1", Self.detail("owner", [Self.member("Ada Lovelace", "owner")]))
            $0.on("GET users/lookup", Self.user("Grace Hopper"))
        }
        let page = try await bench.page(["o1"])
        page.model!.invite.username = "a b"
        await page.model!.invite.find()
        try await column("invite-problem", OrgPageView(page: page))
        page.model!.invite.username = "grace"
        await page.model!.invite.find()
        try await column("invite-found", OrgPageView(page: page))
    }

    func testKeys() async throws {
        let bench = bench {
            $0.on("GET orgs/o1", Self.detail("owner", [Self.member("Ada Lovelace", "owner")]))
            $0.on("GET orgs/o1/keys", [
                "keys": [
                    Self.key("k1", "Club key", "Ada Lovelace", mine: true), Self.key("k2", "Teacher’s key for the whole school year 2026 and the holidays", "Grace Hopper", you: false),
                    Self.key("k3", "Old key", "Bob Stone", enabled: false),
                ],
                "pool": [
                    "orgId": "o1", "keys": 2, "limits": Self.limits(500, 2000, nil), "spent": Self.spent(41_200, 18_150_000, 29_990_000), "available": true,
                    "tools": ["solve", "handwriting", "annotate"],
                ],
            ])
            $0.on("GET orgs/o1/keys/k1/grants", ["grants": .array((["Ada Lovelace"] + Self.names).enumerated().map { i, name in
                [
                    "user": Self.user(name), "enabled": .bool(i != 3), "custom": .bool(i == 2), "limits": i == 2 ? Self.limits(100, nil, 1000) : Self.limits(500, 2000, 5000),
                    "spent": Self.spent(0, 120_000, i == 1 ? 12_340_000 : 990_000),
                ]
            })])
        }
        try await section("keys", bench, ["o1", "keys"])
        let page = try await bench.page(["o1", "keys"]), keys = page.model!.keys
        await keys.answer.reload()
        keys.share.open()
        keys.share.label = "Club key 2"
        keys.share.secret = "x"
        keys.share.type(.day, "5")
        keys.share.type(.week, "1.234")
        await keys.share.submit()
        try await column("keys-share", OrgPageView(page: page))
        keys.share.close()
        await keys.open(keys.answer.value!.keys[0])
        let own = keys.page!
        try await until("the people") { own.people.value != nil }
        own.people.value![2].isOpen = true
        own.people.value![4].isOpen = true
        await own.people.value![5].setEnabled(false)
        try await column("key-page", OrgPageView(page: page))
    }

    // MARK: admin

    func testAdmin() async throws {
        func person(_ name: String, _ status: String = "active", role: String = "user", bytes: Double = 0, quota: Double? = nil, boards: Int = 0, seen: Double = 0.2, reason: String = "") -> JSONValue {
            .object(Self.user(name).objectValue!.merging([
                "role": .string(role), "status": .string(status), "createdAt": Self.ago(120), "lastSeen": seen < 0 ? 0 : Self.ago(seen), "storageBytes": .number(bytes),
                "quotaBytes": quota.map(JSONValue.number) ?? .null, "boards": JSONValue(boards), "banReason": .string(reason),
            ]) { $1 })
        }
        let gb = 1_073_741_824.0
        let bench = bench {
            $0.on("GET admin/overview", [
                "settings": ["signup": "approval", "maxUsers": 20, "defaultQuotaBytes": .number(2 * gb)],
                "stats": ["users": 8, "pending": 2, "banned": 1, "boards": 41, "orgs": 3, "storageBytes": .number(3.4 * gb), "databaseBytes": 24_600_000, "liveConnections": 4],
            ])
            $0.on("GET admin/users", ["users": [
                person("Ada Lovelace", role: "admin", bytes: 0.9 * gb, boards: 12), person("Bob Stone", bytes: 1.9 * gb, boards: 14, seen: 3),
                person("Chloé Martin", role: "admin", bytes: 0.4 * gb, quota: 10 * gb, boards: 9, seen: 40), person("Dan Okafor", "banned", bytes: 81_000_000, boards: 5, seen: 12, reason: "Spam on every board of the club, again and again"),
                person("Eve Larsen", bytes: 0, quota: 0, boards: 1, seen: -1), person("Finn Weber", "pending"), person("Grace Hopper", "pending"),
            ]])
            $0.on("POST admin/users/u-chloé/role", person("Chloé Martin", bytes: 0.4 * gb, quota: 10 * gb, boards: 9, seen: 40))
            $0.on("GET admin/audit", ["entries": .array([
                ("user.ban", "dan", "Spam on every board of the club, again and again"), ("user.quota", "chloé", "10737418240"), ("settings.update", "signup", "open -> approval"),
                ("user.role", "chloé", "admin"), ("user.signout", "bob", ""), ("user.delete", "gone", ""), ("admin.first", "ada", ""),
            ].enumerated().map { i, e in ["at": Self.ago(Double(i) * 0.7), "actor": "ada", "action": .string(e.0), "target": .string(e.1), "detail": .string(e.2)] })])
        }
        for tab in ["people", "server", "activity"] {
            let admin = AdminPage(await bench.visit("admin", [tab]))
            try await until("the people") { admin.people.value != nil }
            if tab == "people" { await admin.start(.removeAdmin, admin.store.state.users![2]) }
            if tab == "server" {
                await admin.settings.reload()
                admin.settings.value!.most = "5"
            }
            if tab == "activity" { await admin.activity.reload() }
            try await column("admin-\(tab)", AdminView(admin: admin))
            // Otherwise the next visit asks about it.
            admin.settings.value?.discard()
        }
        let quota = AdminQuotaDraft(try XCTUnwrap(AdminClient.toAdminUser(person("Bob Stone", bytes: 1.9 * gb, quota: gb))), 2 * gb)
        try await column("admin-dialogs", HStack(alignment: .top, spacing: 20) {
            Kit.FormDialog(title: "Storage limit for Bob", message: "Bob stores 1.9 GB now, on 14 boards.", confirmLabel: "Save limit", content: AdminQuotaField(draft: quota), submit: { "" }, finish: { _ in })
                .background(Theme.surface2)
        })
    }
}
