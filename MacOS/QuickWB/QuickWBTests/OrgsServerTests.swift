import Foundation
import XCTest
@testable import QuickWB

/// The Organizations and Admin sections against a real server, with several people signed in at once. Skipped unless
/// QUICKWB_TEST_SERVER holds the url of a throwaway one whose admin is "boss":
///   node Tools/server/start.mjs --users boss
@MainActor final class OrgsServerTests: XCTestCase {
    private var transports: [URLSessionTransport] = []
    private var base: URL!
    private var boss: OrgsBench!

    private static let password = "correct horse battery"
    private static let run = String(UInt32.random(in: 0 ... .max), radix: 36)
    private static var seq = 0
    /// Looks like a key and is none; the server never uses it in these tests.
    private static let notAKey = "sk-ant-test-0123456789"

    override func setUp() async throws {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"], let url = URL(string: text) else {
            throw XCTSkip("QUICKWB_TEST_SERVER is not set")
        }
        ShellTestSupport.prepare()
        base = url
        let api = client()
        boss = OrgsBench(api, try await api.login(Credentials(username: "boss", password: Self.password)))
        _ = try await api.admin.updateSettings(ServerSettingsPatch(signup: .open, maxUsers: 5000, defaultQuotaBytes: nil))
    }

    override func tearDown() async throws {
        if let boss { _ = try? await boss.api.admin.updateSettings(ServerSettingsPatch(signup: .open, maxUsers: nil, defaultQuotaBytes: nil)) }
        transports.forEach { $0.invalidate() }
        transports = []
        ShellTestSupport.cleanUp()
    }

    /// Cookies of its own, and an address of its own for the limit on registering.
    private struct Elsewhere: HTTPTransport {
        let inner: URLSessionTransport
        let address = "10.\(Int.random(in: 1...250)).\(Int.random(in: 0...250)).\(Int.random(in: 1...250))"
        private func with(_ r: URLRequest) -> URLRequest {
            var r = r
            r.setValue(address, forHTTPHeaderField: "x-forwarded-for")
            return r
        }
        func data(for r: URLRequest) async throws -> (Data, HTTPURLResponse) { try await inner.data(for: with(r)) }
        func stream(for r: URLRequest) async throws -> HTTPStream { try await inner.stream(for: with(r)) }
    }

    private func client() -> Api {
        let t = URLSessionTransport.inMemory()
        transports.append(t)
        return Api(base: base, transport: Elsewhere(inner: t))
    }

    private func name(_ start: String) -> String {
        Self.seq += 1
        return "\(start)_\(Self.run)_\(Self.seq)"
    }

    private func someone(_ start: String) async throws -> OrgsBench {
        let api = client()
        guard case .user(let user) = try await api.register(Credentials(username: name(start), password: Self.password)) else { throw ApiFailure(0, "test", "waiting for approval") }
        return OrgsBench(api, user)
    }

    /// An organization of `owner` that `members` have joined.
    private func club(_ owner: OrgsBench, _ members: [(OrgsBench, OrgRole)], name: String = "Maths club") async throws -> String {
        let org = try await owner.api.orgs.create(name)
        for (who, role) in members {
            _ = try await owner.api.orgs.invite(org.id, who.user.username, role)
            _ = try await who.api.orgs.accept(org.id)
        }
        return org.id
    }

    // MARK: organizations

    func testMakingInvitingAndAnswering() async throws {
        let ada = try await someone("ada"), bob = try await someone("bob"), carl = try await someone("carl")
        let list = OrgList(await ada.visit("organizations"))
        try await until("the list") { list.orgs.value != nil }
        XCTAssertEqual(list.orgs.value?.count, 0)
        list.openForm()
        await list.create()
        XCTAssertFalse(list.nameProblem.isEmpty)
        list.name = "  Maths   club "
        await list.create()
        try await until("the new page") { ada.at.count == 2 }
        let id = ada.at[1]
        XCTAssertEqual(ada.unsaved, [])

        let page = try await ada.page([id]), model = page.model!
        XCTAssertEqual(model.detail.org.name, "Maths club")
        XCTAssertEqual(model.role, .owner)
        let invite = model.invite
        func find(_ text: String) async {
            invite.username = text
            await invite.find()
        }
        await find("a b")
        XCTAssertFalse(invite.problem.isEmpty)
        await find("@" + ada.user.username.uppercased())
        XCTAssertEqual(invite.problem, "That is you.")
        await find(name("nobody"))
        XCTAssertEqual(invite.problem, "There is no account with that username.")
        await find(" @\(bob.user.username) ")
        XCTAssertEqual(invite.problem, "")
        XCTAssertEqual(invite.found?.id, bob.user.id)
        invite.role = .admin
        await invite.send()
        XCTAssertEqual(invite.status.text, "Invited \(bob.user.username). They see the invitation the next time they open QuickWB.")
        XCTAssertEqual(invite.username, "")
        XCTAssertEqual(invite.role, .member)
        XCTAssertEqual(model.member(bob.user.id)?.status, .invited)
        XCTAssertEqual(model.member(bob.user.id)?.role, .admin)
        await find(bob.user.username)
        XCTAssertEqual(invite.problem, "They are already invited.")
        await find(carl.user.username)
        await invite.send()
        XCTAssertEqual(model.detail.org.members, 1, "invited people are not counted")

        let bobs = OrgList(await bob.visit("organizations"))
        try await until("the invitation") { bobs.orgs.value?.count == 1 }
        let asked = bobs.invitation(bobs.orgs.value![0])
        XCTAssertEqual(asked.org.invitedBy?.id, ada.user.id)
        XCTAssertEqual(asked.org.role, .admin)
        await bobs.accept(asked)
        XCTAssertEqual(bobs.said.text, "You joined Maths club.")
        XCTAssertEqual(bobs.orgs.value?.first?.status, .active)

        let carls = OrgList(await carl.visit("organizations"))
        try await until("the invitation") { carls.orgs.value?.count == 1 }
        let his = carls.invitation(carls.orgs.value![0])
        var answering = Task { await carls.decline(his) }
        try await carl.answer(false)
        await answering.value
        XCTAssertEqual(carls.orgs.value?.count, 1)
        answering = Task { await carls.decline(his) }
        let asked1 = try await carl.answer(true)
        XCTAssertEqual(asked1.title, "Decline the invitation to Maths club?")
        await answering.value
        XCTAssertEqual(carls.orgs.value?.count, 0)
        // Taken back meanwhile: the answer says so.
        await carls.accept(his)
        XCTAssertEqual(his.problem, "This invitation is no longer there. It may have been taken back.")

        // An admin may invite, but not admins; and takes an invitation back.
        let bobPage = try await bob.page([id]), bobModel = bobPage.model!
        XCTAssertFalse(bobModel.invite.mayPickRole)
        bobModel.invite.role = .admin
        bobModel.invite.username = carl.user.username
        await bobModel.invite.find()
        await bobModel.invite.send()
        XCTAssertEqual(bobModel.member(carl.user.id)?.role, .member)
        let removing = Task { await bobModel.remove(bobModel.member(carl.user.id)!) }
        let asked2 = try await bob.answer(true)
        XCTAssertEqual(asked2.confirmLabel, "Take back invitation")
        await removing.value
        XCTAssertNil(bobModel.member(carl.user.id))
        XCTAssertEqual(bob.toasts.last, "Took back the invitation to \(carl.user.username).")
        try await until("the members") { bob.at == ["organizations", id] }
    }

    func testChangingMembersAndThePolicy() async throws {
        let ada = try await someone("ada"), bob = try await someone("bob"), carl = try await someone("carl")
        let id = try await club(ada, [(bob, .member), (carl, .member)])
        let model = try await ada.page([id, "members", bob.user.id]).model!
        let bobs: @MainActor @Sendable () -> OrgMember = { model.member(bob.user.id)! }

        // Three changes at once: each is sent on top of the one before.
        async let a: Void = model.change(bobs(), .access(.view), model.memberAccessStatus)
        async let b: Void = model.change(bobs(), .tool(.solve, .off), model.memberAiStatus)
        async let c: Void = model.change(bobs(), .tool(.figures, .on), model.memberAiStatus)
        _ = await (a, b, c)
        XCTAssertEqual(model.memberAiStatus.text, "Saved")
        var stored = try await ada.api.orgs.get(id)
        var his = try XCTUnwrap(OrgLogic.findMember(stored, bob.user.id))
        XCTAssertEqual(his, bobs())
        XCTAssertEqual(his.access, .view)
        XCTAssertEqual(his.ai, [.solve: false, .figures: true])
        await model.change(bobs(), .tool(.solve, .default), model.memberAiStatus)
        await model.change(bobs(), .role(.admin), model.roleStatus)
        XCTAssertEqual(bobs().role, .admin)
        XCTAssertEqual(bobs().ai, [.figures: true])

        async let d: Void = model.changePolicy(model.accessStatus) { var p = $0; p.defaultAccess = .view; return p }
        async let e: Void = model.changePolicy(model.accessStatus) { var p = $0; p.membersCreateBoards.toggle(); return p }
        async let f: Void = model.changePolicy(model.accessStatus) { var p = $0; p.outsideSharing.toggle(); return p }
        async let g: Void = model.changePolicy(model.aiStatus) { OrgLogic.withPolicyTool($0, .annotate, false) }
        _ = await (d, e, f, g)
        stored = try await bob.api.orgs.get(id)
        XCTAssertEqual(stored.policy, model.detail.policy)
        XCTAssertEqual(model.policy, model.detail.policy)
        var wanted = OrgPolicy.standard
        wanted.defaultAccess = .view
        wanted.membersCreateBoards.toggle()
        wanted.outsideSharing.toggle()
        wanted.ai = [.annotate: false]
        XCTAssertEqual(stored.policy, wanted)

        // Someone who may not: refused, and shown as it was.
        let carls = try await carl.page([id, "access"]).model!
        XCTAssertFalse(OrgLogic.orgRights(carls.role).policy)
        await carls.changePolicy(carls.accessStatus) { var p = $0; p.outsideSharing.toggle(); return p }
        XCTAssertEqual(carls.accessStatus.text, "Your role in this organization does not allow that.")
        XCTAssertEqual(carls.policy, wanted)
        XCTAssertFalse(carls.detail.aiAllowed.contains(.annotate))

        // Changing someone who has left.
        try await carl.api.orgs.removeMember(id, carl.user.id)
        await model.change(model.member(carl.user.id)!, .access(.edit), model.memberAccessStatus)
        XCTAssertEqual(model.memberAccessStatus.text, "That person is no longer in the organization.")
        XCTAssertEqual(model.shown(model.member(carl.user.id)!).access, .default)

        // Renaming.
        let rename = model.rename
        rename.name = "Chess  club"
        XCTAssertEqual(ada.unsaved, ["org-name"])
        await rename.save()
        XCTAssertEqual(rename.name, "Chess club")
        XCTAssertEqual(rename.status.text, "Saved")
        XCTAssertEqual(ada.unsaved, [])
        stored = try await bob.api.orgs.get(id)
        XCTAssertEqual(stored.org.name, "Chess club")
        his = try XCTUnwrap(OrgLogic.findMember(stored, bob.user.id))
        XCTAssertEqual(his.role, .admin)
    }

    func testHandingOverLeavingRemovingAndDeleting() async throws {
        let ada = try await someone("ada"), bob = try await someone("bob"), carl = try await someone("carl")
        let id = try await club(ada, [(bob, .member), (carl, .member)])
        let page = try await ada.page([id, "members", bob.user.id]), before = page.model!
        XCTAssertTrue(before.rights(page.person!).makeOwner)
        var work = Task { await before.handOver(page.person!) }
        let asked3 = try await ada.answer(true)
        XCTAssertEqual(asked3.title, "Make \(bob.user.username) the owner?")
        await work.value
        XCTAssertEqual(ada.toasts.last, "\(bob.user.username) is now the owner of Maths club.")
        XCTAssertFalse(page.model === before)
        XCTAssertEqual(page.model?.role, .admin)
        XCTAssertEqual(page.person?.role, .owner)
        XCTAssertFalse(page.model!.rights(page.person!).any)

        // The new owner removes someone, whose username has to be typed.
        let bobs = try await bob.page([id, "members", carl.user.id])
        XCTAssertEqual(bobs.model?.role, .owner)
        work = Task { await bobs.model!.remove(bobs.person!) }
        let question = try await bob.answer(true)
        XCTAssertEqual(question.typed, carl.user.username)
        XCTAssertTrue(question.danger)
        await work.value
        try await until("the members") { bob.at == ["organizations", id] }
        guard case .gone = try await carl.page([id]).state else { return XCTFail("carl is out") }

        // An owner cannot leave; the old one can.
        let owner = try await bob.page([id, "settings"]).model!
        XCTAssertFalse(OrgLogic.orgRights(owner.role).leave)
        let old = try await ada.page([id, "settings"]).model!
        work = Task { await old.leave() }
        try await ada.answer(true)
        await work.value
        XCTAssertEqual(ada.toasts.last, "You left Maths club.")
        try await until("the list") { ada.at == ["organizations"] }

        work = Task { await owner.delete() }
        let asked4 = try await bob.answer(true)
        XCTAssertEqual(asked4.typed, "Maths club")
        await work.value
        XCTAssertEqual(bob.toasts.last, "Deleted Maths club.")
        try await until("the list") { bob.at == ["organizations"] }
        let left = try await bob.api.orgs.list()
        XCTAssertEqual(left, [])
    }

    func testTakingOverFromASuspendedOwner() async throws {
        let ada = try await someone("ada"), bob = try await someone("bob"), carl = try await someone("carl")
        let id = try await club(ada, [(bob, .admin), (carl, .member)])
        // It is offered on the admin's own page, once the owner cannot act.
        var page = try await bob.page([id, "members", bob.user.id])
        XCTAssertFalse(page.model!.rights(page.person!).takeOver)
        _ = try await boss.api.admin.ban(ada.user.id, "test")
        page = try await bob.page([id, "members", bob.user.id])
        XCTAssertTrue(page.model!.rights(page.person!).takeOver)
        let carls = try await carl.page([id, "members", carl.user.id])
        XCTAssertFalse(carls.model!.rights(carls.person!).takeOver)
        let model = page.model!, me = page.person!
        let work = Task { await model.takeOver(me) }
        let question = try await bob.answer(true)
        XCTAssertEqual(question.title, "Become the owner of Maths club?")
        await work.value
        XCTAssertEqual(bob.toasts.last, "You are now the owner of Maths club.")
        XCTAssertEqual(page.model?.role, .owner)
        XCTAssertEqual(page.person?.role, .owner)
        XCTAssertEqual(page.model?.member(ada.user.id)?.role, .admin)
    }

    // MARK: shared keys

    private func keys(_ who: OrgsBench, _ id: String) async throws -> OrgKeys {
        let keys = try await who.page([id, "keys"]).model!.keys
        try await until("the keys") { keys.answer.value != nil }
        return keys
    }

    func testSharedKeys() async throws {
        let ada = try await someone("ada"), bob = try await someone("bob"), carl = try await someone("carl")
        let id = try await club(ada, [(bob, .member), (carl, .member)])
        let bobs = try await keys(bob, id)
        XCTAssertEqual(bobs.answer.value.map { OrgKeysModel.poolState($0.pool) }, .noKeys)

        // Sharing: what is missing is said field by field, and nothing is sent.
        let share = bobs.share
        share.open()
        share.secret = "short"
        share.type(.day, "5")
        share.type(.week, "x")
        XCTAssertEqual(bob.unsaved, ["org-keys-share"])
        await share.submit()
        XCTAssertFalse(share.labelProblem.isEmpty)
        XCTAssertEqual(share.secretProblem, "That does not look like an API key.")
        XCTAssertEqual(Set(share.limitProblems.keys), [.week, .month])
        share.label = " Club key "
        share.secret = Self.notAKey
        share.type(.week, "20")
        XCTAssertNil(share.limitProblems[.week])
        share.type(.month, "50.50")
        await share.submit()
        XCTAssertFalse(share.isOpen)
        XCTAssertEqual(share.secret, "", "the key is not kept")
        XCTAssertEqual(bob.unsaved, [])
        XCTAssertEqual(bobs.status.text, "“Club key” is shared. The key cannot be shown again.")
        let key = try XCTUnwrap(bobs.answer.value?.keys.first)
        XCTAssertTrue(key.mine)
        XCTAssertEqual(key.hint, "6789")
        XCTAssertEqual(key.limits, SpendLimits(dailyCents: 500, weeklyCents: 2000, monthlyCents: 5050))
        XCTAssertEqual(bobs.answer.value.map { OrgKeysModel.poolState($0.pool) }, .ready)

        // The key's own page: on / off, name and limits.
        await bobs.open(key)
        let page = try XCTUnwrap(bobs.page)
        try await until("the people") { page.people.value != nil }
        XCTAssertEqual(page.people.value?.count, 3)
        XCTAssertEqual(page.people.value?.first?.isMe, true)
        await page.setEnabled(false)
        XCTAssertEqual(page.overviewStatus.text, "Turned off")
        XCTAssertFalse(page.key.enabled)
        XCTAssertEqual(bobs.answer.value?.keys.first?.enabled, false, "the list behind knows")
        await page.setEnabled(true)
        page.label = "Chess key"
        page.type(.month, "")
        XCTAssertEqual(bob.unsaved, ["org-keys-edit"])
        await page.save()
        XCTAssertEqual(Set(page.limitProblems.keys), [.month])
        page.type(.month, "40")
        await page.save()
        XCTAssertEqual(page.editStatus.text, "Saved")
        XCTAssertEqual(page.key.label, "Chess key")
        XCTAssertEqual(page.key.limits.monthlyCents, 4000)
        XCTAssertFalse(page.editChanged)
        XCTAssertEqual(bob.unsaved, [])

        // One person: their own limits, then off, then back to the defaults.
        let carls = try XCTUnwrap(page.people.value?.first { $0.grant.user.id == carl.user.id })
        XCTAssertEqual(carls.grant.custom, false)
        carls.isOpen = true
        carls.setMode(.own)
        XCTAssertEqual(carls.draft.texts, .init(day: "5", week: "20", month: "40"), "own limits start from the key's")
        carls.type(.day, "1.234")
        await carls.save()
        XCTAssertNotNil(carls.problems[.day])
        carls.type(.day, "1")
        carls.type(.week, "")
        XCTAssertEqual(bob.unsaved, ["org-keys-grant-\(carl.user.id)"])
        async let saving: Void = carls.save()
        async let flipping: Void = carls.setEnabled(false)
        _ = await (saving, flipping)
        XCTAssertEqual(carls.grant.limits, SpendLimits(dailyCents: 100, weeklyCents: nil, monthlyCents: 4000))
        XCTAssertTrue(carls.grant.custom)
        XCTAssertFalse(carls.grant.enabled)
        XCTAssertFalse(carls.isOn)
        XCTAssertEqual(bob.unsaved, [])
        var seen = try await carl.api.keys.list(id)
        XCTAssertEqual(seen.keys, [], "a key that gives nothing is not listed")
        XCTAssertEqual(OrgKeysModel.poolState(seen.pool), .noKeys)
        await carls.setEnabled(true)
        seen = try await carl.api.keys.list(id)
        XCTAssertEqual(seen.keys.first?.you.limits.dailyCents, 100)
        XCTAssertNil(seen.keys.first?.total, "only the one who shared it sees everyone's spending")
        carls.setMode(.default)
        XCTAssertTrue(carls.changed)
        carls.cancel()
        XCTAssertEqual(carls.draft.mode, .own)
        carls.setMode(.default)
        await carls.save()
        XCTAssertFalse(carls.grant.custom)

        // Replacing the key.
        XCTAssertFalse(page.mayReplace)
        page.secret = "sk ant"
        await page.replace()
        XCTAssertEqual(page.secretProblem, "An API key has no spaces in it.")
        page.secret = Self.notAKey + "wxyz"
        await page.replace()
        XCTAssertEqual(page.replaceStatus.text, "Replaced. Ends in wxyz.")
        XCTAssertEqual(page.secret, "")
        XCTAssertEqual(page.key.hint, "wxyz")

        // Leaving the page with something typed asks first.
        page.secret = "sk-ant-"
        var work = Task { await page.back() }
        let discard = try await bob.answer(false)
        XCTAssertEqual(discard.title, "Discard your changes?")
        await work.value
        XCTAssertNotNil(bobs.page)
        work = Task { await page.back() }
        try await bob.answer(true)
        await work.value
        XCTAssertNil(bobs.page)

        // Someone else's key: a plain member may do nothing with it, an admin of the organization may delete it.
        let adas = try await keys(ada, id), hers = try XCTUnwrap(adas.answer.value?.keys.first)
        XCTAssertTrue(adas.manages)
        XCTAssertFalse(hers.mine)
        await adas.setEnabled(hers, false)
        XCTAssertTrue(adas.status.text.hasPrefix("Not changed. "), adas.status.text)
        let theirs = try await keys(carl, id)
        XCTAssertFalse(theirs.manages)
        work = Task { await adas.remove(hers, adas.status) }
        let question = try await ada.answer(true)
        XCTAssertEqual(question.typed, "Chess key")
        XCTAssertTrue(question.message.contains("It was shared by \(bob.user.username)."))
        await work.value
        XCTAssertEqual(adas.status.text, "“Chess key” is deleted.")
        XCTAssertEqual(adas.answer.value?.keys, [])
        // Already gone: the list only catches up.
        work = Task { await bobs.remove(key, bobs.status) }
        try await bob.answer(true)
        await work.value
        XCTAssertEqual(bobs.answer.value?.keys, [])
    }

    // MARK: admin

    private func admin() async throws -> AdminPage {
        let page = AdminPage(await boss.visit("admin"))
        try await until("the people") { page.people.value != nil }
        try await page.store.overview()
        return page
    }

    func testTheQueue() async throws {
        let page = try await admin(), form = AdminSettingsForm(page.ctx, page.store, try await page.store.overview().settings)
        form.signup = .approval
        await form.save()
        XCTAssertTrue(form.status.text.hasPrefix("Saved. Requires approval, up to 5000 accounts"), form.status.text)
        let ann = Credentials(username: name("ann"), password: Self.password), ben = Credentials(username: name("ben"), password: Self.password)
        let annApi = client()
        for (api, who) in [(annApi, ann), (client(), ben)] {
            let result = try await api.register(who)
            XCTAssertTrue(result.isPending)
        }
        await page.refresh()
        XCTAssertEqual(page.overviewStatus.text, "Up to date")
        func waiting(_ who: Credentials) -> AdminUser? { page.store.state.users?.first { $0.username == who.username } }
        XCTAssertEqual(waiting(ann)?.status, .pending)
        XCTAssertEqual(page.store.state.overview?.stats.pending, 2)
        await page.start(.approve, waiting(ann)!)
        XCTAssertEqual(page.store.state.overview?.stats.pending, 1)
        XCTAssertEqual(page.store.notes[waiting(ann)!.id]?.text, "Approved. They can sign in now.")
        let work = Task { await page.start(.deny, waiting(ben)!) }
        let asked6 = try await boss.answer(true)
        XCTAssertEqual(asked6.confirmLabel, "Deny request")
        await work.value
        XCTAssertNil(waiting(ben))
        let user = try await annApi.login(ann)
        XCTAssertEqual(user.username, ann.username)

        form.signup = .closed
        await form.save()
        do {
            _ = try await client().register(Credentials(username: name("late"), password: Self.password))
            XCTFail("sign-up is closed")
        } catch {}
        form.signup = .open
        form.quota = 5_368_709_120
        await form.save()
        await page.store.refreshOverview()
        XCTAssertEqual(page.store.defaultQuota, 5_368_709_120)

        let log = try await boss.api.admin.audit().map { AdminModel.auditLine($0, page.nameOf).text }
        XCTAssertTrue(log.contains("boss approved \(ann.username)’s account."), "\(log)")
        XCTAssertTrue(log.contains("boss turned down \(ben.username)’s request for an account."))
        XCTAssertTrue(log.contains("boss set sign-up to closed (it was requires approval)."))
        XCTAssertTrue(log.contains { $0.hasPrefix("boss set the default storage per person to 5 GB") })
        XCTAssertFalse(log.contains { $0.contains("(") && $0.hasPrefix("boss: ") }, "every action has a sentence: \(log)")
    }

    func testManagingPeople() async throws {
        let dan = try await someone("dan"), eve = try await someone("eve")
        let page = try await admin()
        func find(_ who: OrgsBench) -> AdminUser { page.store.state.users!.first { $0.id == who.user.id }! }

        // Roles.
        var work = Task { await page.start(.makeAdmin, find(dan)) }
        try await boss.answer(true)
        await work.value
        XCTAssertEqual(find(dan).role, .admin)
        let dans = try await dan.api.admin.users()
        XCTAssertFalse(dans.isEmpty)
        await page.start(.removeAdmin, find(dan))
        XCTAssertEqual(find(dan).role, .user)
        do {
            _ = try await dan.api.admin.users()
            XCTFail("no admin any more")
        } catch { XCTAssertEqual((error as? ApiFailure)?.status, 403) }

        // Storage: an own limit, and back.
        work = Task { await page.start(.quota, find(dan)) }
        try await until("the dialog") { !boss.window.modals.isEmpty }
        let quota: Kit.FormDialog<AdminQuotaField> = try boss.dialog()
        quota.content.draft.bytes = 1_048_576
        let saved = try await quota.submit()
        XCTAssertEqual(saved, "")
        quota.finish(true)
        await work.value
        XCTAssertEqual(find(dan).quotaBytes, 1_048_576)
        XCTAssertEqual(AdminModel.storageUse(find(dan), page.store.defaultQuota).limit, 1_048_576)
        await page.start(.quotaDefault, find(dan))
        XCTAssertNil(find(dan).quotaBytes)

        // Signed out everywhere: the next request says so.
        work = Task { await page.start(.signout, find(dan)) }
        try await boss.answer(true)
        await work.value
        do {
            _ = try await dan.api.orgs.list()
            XCTFail("signed out")
        } catch { XCTAssertEqual((error as? ApiFailure)?.status, 401) }

        // Banned with a reason, which they are told; then let in again.
        work = Task { await page.start(.ban, find(dan)) }
        try await until("the dialog") { !boss.window.modals.isEmpty }
        let ban: Kit.FormDialog<AdminBanField> = try boss.dialog()
        ban.content.reason.text = " Spam on every board "
        let banned = try await ban.submit()
        XCTAssertEqual(banned, "")
        ban.finish(true)
        await work.value
        XCTAssertEqual(find(dan).status, .banned)
        XCTAssertEqual(find(dan).banReason, "Spam on every board")
        do {
            _ = try await client().login(Credentials(username: dan.user.username, password: Self.password))
            XCTFail("banned")
        } catch { XCTAssertEqual((error as? ApiFailure)?.code, "banned") }
        work = Task { await page.start(.unban, find(dan)) }
        let asked7 = try await boss.answer(true)
        XCTAssertTrue(asked7.message.contains("“Spam on every board”"))
        await work.value
        XCTAssertEqual(find(dan).status, .active)

        // Another admin was quicker: the list catches up.
        let outdated = find(eve)
        try await boss.api.admin.deleteUser(eve.user.id)
        await page.start(.removeAdmin, outdated)
        XCTAssertFalse(page.store.state.users!.contains { $0.id == eve.user.id })

        // Oneself: refused by the server too.
        let me = page.store.state.users!.first { $0.id == boss.user.id }!
        let refused = await page.store.run(me, .ban(reason: ""))
        XCTAssertEqual(refused, .refused("boss is the only admin of this server. Make someone else an admin first."))

        work = Task { await page.start(.delete, find(dan)) }
        let asked8 = try await boss.answer(true)
        XCTAssertEqual(asked8.typed, dan.user.username)
        await work.value
        XCTAssertFalse(page.store.state.users!.contains { $0.id == dan.user.id })
        XCTAssertTrue(page.store.auditStale)
        page.select(.activity)
        XCTAssertEqual(boss.at, ["admin", "activity"])
        await page.activity.reload()
        XCTAssertFalse(page.store.auditStale)
        XCTAssertEqual(page.activity.value?.first?.action, "user.delete")
    }
}
