import Foundation
import XCTest
@testable import QuickWB

/// The state behind the Organizations and Admin sections, against stand-ins: what a refusal takes back, what is sent, in
/// which order, and what the admin store does with every kind of answer (tests/orgsui.test.ts, tests/adminui.test.ts).
@MainActor final class OrgsModelTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    // MARK: organizations

    private static let me = User(id: "me", username: "me", displayName: "Me", avatar: 0, role: .user)
    nonisolated private static func member(_ id: String, _ role: String, _ more: JSONObject = [:]) -> JSONValue {
        .object(["user": ["id": .string(id), "username": .string(id), "displayName": "", "avatar": 0], "role": .string(role), "status": "active", "access": "default", "ai": [:], "joinedAt": 1]
            .merging(more) { $1 })
    }
    nonisolated private static func detail(_ role: String, _ members: [JSONValue], policy: JSONValue = OrgPolicy.standard.json, name: String = "Club") -> JSONValue {
        [
            "org": ["id": "o1", "name": .string(name), "role": .string(role), "status": "active", "members": JSONValue(members.count)], "policy": policy,
            "members": .array(members), "aiAllowed": ["solve"], "ownerBanned": false,
        ]
    }

    private func bench() -> (OrgsBench, OrgsStub) {
        let stub = OrgsStub()
        stub.on("GET orgs/o1", Self.detail("owner", [Self.member("me", "owner"), Self.member("bob", "member")]))
        return (OrgsBench(Api(base: URL(string: "http://stub.test/")!, transport: stub), Self.me), stub)
    }

    func testWritesRunOneAfterAnother() async throws {
        let write = OrgWrites()
        struct Refused: Error {}
        var order: [String] = []
        async let a: Void = write {
            try? await Task.sleep(for: .milliseconds(30))
            order.append("a")
            throw Refused()
        }
        try await Task.sleep(for: .milliseconds(5))
        async let b = write {
            order.append("b")
            return "b"
        }
        do {
            try await a
            XCTFail("a was refused")
        } catch { XCTAssertTrue(error is Refused) }
        let got = try await b
        XCTAssertEqual(got, "b")
        XCTAssertEqual(order, ["a", "b"])
    }

    func testAPolicyChangeShowsAtOnceAndIsTakenBackWhenRefused() async throws {
        let (bench, stub) = bench()
        let model = try await bench.page(["o1", "access"]).model!
        let gate = OrgsGate()
        stub.on("PATCH orgs/o1") { _ in
            await gate.wait()
            return .failure(.init(status: 403, code: "forbidden"))
        }
        let work = Task { await model.changePolicy(model.accessStatus) { var p = $0; p.outsideSharing = !p.outsideSharing; return p } }
        try await until("it was sent") { stub.asked.contains("PATCH orgs/o1") }
        XCTAssertNotEqual(model.policy.outsideSharing, model.detail.policy.outsideSharing, "the switch moved already")
        XCTAssertEqual(model.accessStatus.text, "Saving…")
        await gate.open()
        await work.value
        XCTAssertEqual(model.policy, model.detail.policy)
        XCTAssertEqual(model.accessStatus.text, "Your role in this organization does not allow that.")
        XCTAssertEqual(model.accessStatus.tone, .problem)
    }

    /// The first of two changes is refused: the second one is built from what the server has, and stays.
    func testARefusedChangeLeavesTheNextOneAlone() async throws {
        let (bench, stub) = bench()
        let model = try await bench.page(["o1"]).model!
        let bob = try XCTUnwrap(model.member("bob"))
        let gate = OrgsGate()
        stub.on("PATCH orgs/o1/members/bob") { body in
            await gate.wait()
            if body["ai"]?["solve"] != nil, body["ai"]?["figures"] == nil { return .failure(.init(status: 500, code: "internal")) }
            return .success(Self.member("bob", "member", ["ai": body["ai"] ?? .null]))
        }
        let first = Task { await model.change(bob, .tool(.solve, .off), model.memberAiStatus) }
        let second = Task { await model.change(bob, .tool(.figures, .on), model.memberAiStatus) }
        try await until("both are shown") { model.shown(bob).ai == [.solve: false, .figures: true] }
        await gate.open()
        await first.value
        await second.value
        XCTAssertEqual(stub.body("PATCH orgs/o1/members/bob"), ["ai": ["figures": true]])
        XCTAssertEqual(model.member("bob")?.ai, [.figures: true])
        XCTAssertEqual(model.shown(try XCTUnwrap(model.member("bob"))).ai, [.figures: true])
        XCTAssertEqual(model.memberAiStatus.text, "Saved")
    }

    func testThePageDrawsItselfAgainWhenTheRoleChanges() async throws {
        let (bench, stub) = bench()
        let page = try await bench.page(["o1", "keys"])
        let before = page.model!
        XCTAssertEqual(page.tab, .keys)
        stub.on("GET orgs/o1", Self.detail("member", [Self.member("me", "member"), Self.member("bob", "owner")], name: "Club 2"))
        try await before.reload()
        let after = page.model!
        XCTAssertFalse(after === before)
        XCTAssertEqual(after.role, .member)
        XCTAssertEqual(page.tab, .keys, "the open tab stays")
        XCTAssertEqual(page.name, "Club 2")
        // What still comes back for the old page is dropped.
        before.set(before.detail)
        XCTAssertTrue(page.model === after)
    }

    func testAnOrganizationThatIsGone() async throws {
        let (bench, stub) = bench()
        stub.refuse("GET orgs/o1", 404, "not_found")
        guard case .gone = try await bench.page(["o1"]).state else { return XCTFail("it is gone") }
        stub.refuse("GET orgs/o1", 500, "internal")
        let page = try await bench.page(["o1"])
        guard case .failed(let text) = page.state else { return XCTFail("it failed") }
        XCTAssertFalse(text.isEmpty)
        stub.on("GET orgs/o1", Self.detail("owner", [Self.member("me", "owner")]))
        await page.load()
        XCTAssertNotNil(page.model)
        let missing = try await bench.page(["o1", "members", "nobody"])
        XCTAssertNotNil(missing.model)
        XCTAssertNil(missing.person)
    }

    func testTheNewOrganizationForm() async throws {
        let (bench, stub) = bench()
        stub.on("GET orgs", ["orgs": []])
        let ctx = await bench.visit("organizations"), list = OrgList(ctx)
        XCTAssertNil(ctx.onEscape)
        list.openForm()
        XCTAssertNotNil(ctx.onEscape, "Escape closes the empty form")
        list.name = "Lab"
        XCTAssertNil(ctx.onEscape)
        XCTAssertEqual(bench.unsaved, ["org-create"])
        stub.refuse("POST orgs", 409, "too_many")
        await list.create()
        XCTAssertFalse(list.nameProblem.isEmpty)
        list.name = "Lab 2"
        XCTAssertEqual(list.nameProblem, "")
        list.closeForm()
        XCTAssertEqual(bench.unsaved, [])
        XCTAssertFalse(list.isCreating)
        XCTAssertEqual(list.name, "")
    }

    func testRenamedElsewhere() async throws {
        let (bench, stub) = bench()
        let model = try await bench.page(["o1", "settings"]).model!
        let rename = model.rename
        XCTAssertFalse(rename.changed)
        stub.on("GET orgs/o1", Self.detail("owner", [Self.member("me", "owner")], name: "Chess"))
        try await model.reload()
        XCTAssertEqual(rename.name, "Chess")
        rename.name = "Chess club"
        XCTAssertEqual(bench.unsaved, ["org-name"])
        stub.on("GET orgs/o1", Self.detail("owner", [Self.member("me", "owner")], name: "Go"))
        try await model.reload()
        XCTAssertEqual(rename.name, "Chess club", "what is typed stays")
        rename.name = " Go "
        XCTAssertFalse(rename.changed)
        XCTAssertEqual(bench.unsaved, [])
    }

    // MARK: the admin store

    nonisolated private static func person(_ id: String, _ role: UserRole = .user, _ status: UserStatus = .active, name: String = "", bytes: Double = 0, boards: Int = 0) -> AdminUser {
        AdminUser(
            id: id, username: id, displayName: name, avatar: 0, role: role, status: status, createdAt: 1, lastSeen: 1, storageBytes: bytes, quotaBytes: nil, boards: boards, banReason: "")
    }

    private func store(_ api: OrgsFakeAdmin, failed: @escaping (Error) -> Bool = { _ in false }) -> AdminStore {
        AdminStore(api: api, failed: failed, okFor: .milliseconds(40))
    }
    private static var people: [AdminUser] { [person("me", .admin), person("p", .user, .pending), person("u", name: "Uma", bytes: 300, boards: 2)] }

    func testThePeopleAreAskedForOnce() async throws {
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        async let a = store.users(), b = store.users()
        let (x, y) = try await (a, b)
        XCTAssertEqual(x, y)
        let asked = await api.count("users")
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(store.state.users?.count, 3)
        store.dispose()
    }

    func testApproving() async throws {
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        try await store.users()
        try await store.overview()
        let result = await store.run(store.state.users![1], .approve)
        XCTAssertEqual(result, .ok)
        XCTAssertEqual(store.state.users![1].status, .active)
        XCTAssertEqual(store.state.overview?.stats.pending, 0)
        XCTAssertEqual(store.notes["p"], .init(text: "Approved. They can sign in now.", tone: .ok))
        XCTAssertTrue(store.auditStale)
        try await Task.sleep(for: .milliseconds(20))
        let asked = await api.count("overview")
        XCTAssertEqual(asked, 2, "the server's own figures follow")
        // The "it worked" line goes away by itself.
        try await until("the line went away") { store.notes["p"] == nil }
        store.dispose()
    }

    func testADeletedPersonIsSaidOnce() async throws {
        let store = store(OrgsFakeAdmin(Self.people))
        try await store.users()
        try await store.overview()
        var said: [String] = []
        store.onNotice = { said.append($0.text) }
        await store.run(store.state.users![2], .delete)
        XCTAssertEqual(store.state.users!.map(\.id), ["me", "p"])
        XCTAssertEqual(store.state.overview?.stats.users, 2)
        XCTAssertEqual(store.state.overview?.stats.boards, 0)
        XCTAssertEqual(store.state.overview?.stats.storageBytes, 0)
        await store.run(store.state.users![1], .deny)
        XCTAssertEqual(said, ["Deleted Uma’s account.", "Turned down p’s request."])
        store.dispose()
    }

    func testARefusalIsShownOrOnlyReturned() async throws {
        let store = store(OrgsFakeAdmin(Self.people))
        try await store.users()
        let me = store.state.users![0]
        let shown = await store.run(me, .ban(reason: ""))
        XCTAssertEqual(shown, .refused("You cannot ban your own account."))
        XCTAssertEqual(store.notes["me"], .init(text: "You cannot ban your own account.", tone: .problem))
        let quiet = await store.run(me, .ban(reason: "x"), quiet: true)
        XCTAssertNotEqual(quiet, .ok)
        XCTAssertNil(store.notes["me"])
        store.dispose()
    }

    func testABanReasonIsSentWhenThereIsOne() async throws {
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        try await store.users()
        let uma = store.state.users![2]
        await store.run(uma, .ban(reason: ""))
        await store.run(uma, .ban(reason: "spam"))
        let calls = await api.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("ban") }, ["ban u -", "ban u spam"])
        XCTAssertEqual(store.state.users![2].banReason, "spam")
        store.dispose()
    }

    func testAnOutdatedListIsBroughtUpToDate() async throws {
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        try await store.users()
        let refused = await store.run(store.state.users![2], .approve)
        XCTAssertEqual(refused, .refused("Uma is no longer waiting for approval. The list has been brought up to date."))
        try await Task.sleep(for: .milliseconds(20))
        let asked = await api.count("users")
        XCTAssertEqual(asked, 2)
        let gone = await store.run(Self.person("ghost"), .signout)
        XCTAssertEqual(gone, .refused("ghost’s account no longer exists."))
        store.dispose()
    }

    func testAnEndedSessionSaysNothingMore() async throws {
        let api = OrgsFakeAdmin(Self.people)
        let store = store(api) { ($0 as? ApiFailure)?.status == 401 }
        try await store.users()
        await api.fail("approve", ApiFailure(401, "unauthenticated", ""))
        let result = await store.run(store.state.users![1], .approve)
        XCTAssertEqual(result, .refused(""))
        XCTAssertNil(store.notes["p"])
        store.dispose()
    }

    func testSettingsGoIntoTheOverviewAndAFailedLoadIsTriedAgain() async throws {
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        await api.fail("users", ApiFailure(0, "network", ""))
        do {
            try await store.users()
            XCTFail("it failed")
        } catch {}
        let again = try await store.users()
        XCTAssertEqual(again.count, 3)
        try await store.overview()
        let answer = try await store.saveSettings(ServerSettingsPatch(signup: nil, maxUsers: nil, defaultQuotaBytes: 5e9))
        XCTAssertEqual(answer.defaultQuotaBytes, 5e9)
        XCTAssertEqual(store.defaultQuota, 5e9)
        store.dispose()
    }

    // MARK: the admin page

    func testTheSettingsForm() async throws {
        let (bench, _) = bench()
        let api = OrgsFakeAdmin(Self.people), store = store(api)
        let ctx = await bench.visit("admin")
        try await store.users()
        let form = AdminSettingsForm(ctx, store, try await store.overview().settings)
        XCTAssertFalse(form.changed)
        XCTAssertEqual(form.mostHint, "There are 3 accounts now, counting those waiting and banned. Sign-up stops at this number.")
        form.most = "2"
        XCTAssertTrue(form.mostHint.hasPrefix("That is fewer than the 3 accounts there are"))
        XCTAssertEqual(bench.unsaved, ["admin-settings"])
        form.most = "x"
        XCTAssertEqual(form.mostError, "Enter a whole number, such as 20.")
        form.most = ""
        XCTAssertEqual(form.mostError, "", "nothing is said while it is being typed")
        await form.save()
        XCTAssertEqual(form.mostError, "Enter a number.")
        form.most = "40"
        XCTAssertEqual(form.mostError, "")
        form.quota = nil
        await form.save()
        XCTAssertEqual(form.quotaError, "Enter a size, such as 2 GB.")
        form.quota = 0
        XCTAssertEqual(form.quotaHint, "With 0, people without a limit of their own cannot store anything. Nobody has a limit of their own yet.")
        form.signup = .approval
        await form.save()
        XCTAssertEqual(form.status.text, "Saved. Requires approval, up to 40 accounts, 0 bytes each.")
        XCTAssertFalse(form.changed)
        XCTAssertEqual(bench.unsaved, [])
        form.signup = .closed
        form.discard()
        XCTAssertEqual(form.signup, .approval)
        XCTAssertFalse(form.changed)
        store.dispose()
    }

    func testAPersonsMenuAndDialogs() async throws {
        let (bench, _) = bench()
        let api = OrgsFakeAdmin(Self.people), ctx = await bench.visit("admin"), admin = AdminPage(ctx, service: api)
        try await until("the people are there") { admin.people.value != nil }
        try await admin.store.overview()
        func labels(_ user: AdminUser) -> [String] {
            admin.entries(user).map { entry in
                switch entry {
                case .separator: "-"
                case .note(let text): text
                case .item(let item): item.label
                default: "?"
                }
            }
        }
        let uma = admin.store.state.users![2]
        XCTAssertEqual(labels(uma), ["Make admin…", "Set storage limit…", "Sign out everywhere…", "-", "Ban…", "Delete account…"])
        XCTAssertEqual(labels(admin.store.state.users![0]).first, "Set storage limit…")
        XCTAssertEqual(labels(admin.store.state.users![0]).last?.hasPrefix("This is you, the only admin."), true)
        XCTAssertEqual(labels(admin.store.state.users![1]), ["Approve", "-", "Deny request…"])

        // The storage limit: what cannot be read keeps the dialog, the same limit sends nothing.
        var asking = Task { await admin.start(.quota, uma) }
        try await until("the dialog") { !bench.window.modals.isEmpty }
        var quota: Kit.FormDialog<AdminQuotaField> = try bench.dialog()
        XCTAssertEqual(quota.message, "Uma stores 300 bytes now, on 2 boards.")
        XCTAssertEqual(quota.content.draft.hint, "Leave it empty to use the server default, 2 GB.")
        quota.content.draft.problem = "Enter a number."
        do {
            _ = try await quota.submit()
            XCTFail("it stays open")
        } catch { XCTAssertTrue(error is CancellationError) }
        quota.content.draft.problem = ""
        quota.content.draft.bytes = 100
        XCTAssertTrue(quota.content.draft.hint.hasPrefix("That is less than they store now"))
        var refusal = try await quota.submit()
        XCTAssertEqual(refusal, "")
        quota.finish(true)
        await asking.value
        XCTAssertEqual(admin.store.state.users![2].quotaBytes, 100)
        asking = Task { await admin.start(.quota, admin.store.state.users![2]) }
        try await until("the dialog") { !bench.window.modals.isEmpty }
        quota = try bench.dialog()
        refusal = try await quota.submit()
        XCTAssertEqual(refusal, "")
        quota.finish(true)
        await asking.value
        var calls = await api.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("quota") }, ["quota u 100"])

        // Banning oneself is refused in the dialog.
        asking = Task { await admin.start(.ban, admin.store.state.users![0]) }
        try await until("the dialog") { !bench.window.modals.isEmpty }
        let ban: Kit.FormDialog<AdminBanField> = try bench.dialog()
        ban.content.reason.text = "  why not "
        refusal = try await ban.submit()
        XCTAssertEqual(refusal, "You cannot ban your own account.")
        ban.finish(false)
        await asking.value
        calls = await api.calls
        XCTAssertEqual(calls.last { $0.hasPrefix("ban") }, "ban me why not")

        // Deleting needs the username typed; saying no does nothing.
        asking = Task { await admin.start(.delete, uma) }
        let question = try await bench.answer(false)
        XCTAssertEqual(question.typed, "u")
        XCTAssertTrue(question.message.contains("its 2 boards and every picture and file on them (300 bytes)"))
        await asking.value
        XCTAssertEqual(admin.store.state.users?.count, 3)
        await bench.shell.go(AccountPath(section: "profile"))
    }
}

/// Holds answers back until it is opened.
actor OrgsGate {
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    func wait() async { if !isOpen { await withCheckedContinuation { waiting.append($0) } } }
    func open() {
        isOpen = true
        waiting.forEach { $0.resume() }
        waiting = []
    }
}

/// The admin API over a list in memory.
actor OrgsFakeAdmin: AdminService {
    private var people: [AdminUser]
    private var settings = ServerSettings(signup: .open, maxUsers: 20, defaultQuotaBytes: 2_147_483_648)
    private(set) var calls: [String] = []
    private var failures: [String: ApiFailure] = [:]

    init(_ people: [AdminUser]) { self.people = people }
    func count(_ call: String) -> Int { calls.count { $0 == call } }
    /// The next call of that name fails.
    func fail(_ call: String, _ failure: ApiFailure) { failures[call] = failure }

    private func called(_ name: String, _ rest: String = "") throws {
        calls.append(rest.isEmpty ? name : "\(name) \(rest)")
        if let failure = failures.removeValue(forKey: name) { throw failure }
    }
    private func find(_ id: String) throws -> Int {
        guard let at = people.firstIndex(where: { $0.id == id }) else { throw ApiFailure(404, "not_found", "There is no such user.") }
        return at
    }
    private func change(_ id: String, _ edit: (inout AdminUser) -> Void) throws -> AdminUser {
        let at = try find(id)
        edit(&people[at])
        return people[at]
    }

    func overview() throws -> AdminOverview {
        try called("overview")
        return AdminOverview(
            settings: settings,
            stats: ServerStats(
                users: people.count, pending: people.count { $0.status == .pending }, banned: people.count { $0.status == .banned }, boards: people.reduce(0) { $0 + $1.boards }, orgs: 0,
                storageBytes: people.reduce(0) { $0 + $1.storageBytes }, databaseBytes: 1, liveConnections: 0))
    }
    func updateSettings(_ patch: ServerSettingsPatch) throws -> ServerSettings {
        try called("settings")
        settings.signup = patch.signup ?? settings.signup
        settings.maxUsers = patch.maxUsers ?? settings.maxUsers
        settings.defaultQuotaBytes = patch.defaultQuotaBytes ?? settings.defaultQuotaBytes
        return settings
    }
    func users() throws -> [AdminUser] {
        try called("users")
        return people
    }
    func approve(_ id: String) throws -> AdminUser {
        try called("approve", id)
        if try people[find(id)].status != .pending { throw ApiFailure(409, "wrong_state", "") }
        return try change(id) { $0.status = .active }
    }
    func deny(_ id: String) throws {
        try called("deny", id)
        people.remove(at: try find(id))
    }
    func ban(_ id: String, _ reason: String?) throws -> AdminUser {
        try called("ban", "\(id) \(reason ?? "-")")
        if id == "me" { throw ApiFailure(409, "self", "") }
        return try change(id) { $0.status = .banned; $0.banReason = reason ?? "" }
    }
    func unban(_ id: String) throws -> AdminUser { try change(id) { $0.status = .active; $0.banReason = "" } }
    func setRole(_ id: String, _ role: UserRole) throws -> AdminUser { try change(id) { $0.role = role } }
    func setQuota(_ id: String, _ bytes: Double?) throws -> AdminUser {
        try called("quota", "\(id) \(bytes.map { String(Int($0)) } ?? "-")")
        return try change(id) { $0.quotaBytes = bytes }
    }
    func signOut(_ id: String) throws {
        try called("signout", id)
        _ = try find(id)
    }
    func deleteUser(_ id: String) throws {
        try called("delete", id)
        people.remove(at: try find(id))
    }
    func audit() throws -> [AuditEntry] { [] }
}
