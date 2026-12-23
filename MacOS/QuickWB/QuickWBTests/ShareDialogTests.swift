import SwiftUI
import XCTest
@testable import QuickWB

/// The Share dialog's behaviour (sharedialog.ts, share-model.ts, share-people.ts, share-links.ts, share-org.ts) against a
/// server made of closures, and pictures of it (RENDER_DIR).
@MainActor final class ShareDialogTests: XCTestCase {
    private typealias F = ShareFixture
    private let ada = ShareFixture.user("ada", "Ada Lovelace"), bob = ShareFixture.user("bob"), cy = ShareFixture.user("cyr", "Cyrus")
    private let server = ShareStub()
    private var window: WindowModel!
    private var changes = 0

    override func setUp() async throws {
        ShellTestSupport.prepare()
        window = WindowModel(route: .board(id: "b1"))
        changes = 0
    }

    private func model(_ who: String = "ada", timers: any LiveTimers = SystemTimers.shared) -> ShareModel {
        ShareModel(
            window: window, api: Api(base: URL(string: "https://quickwb.example/")!, transport: server), boardId: "b1", boardName: "Physics notes",
            me: F.me(who, who == "ada" ? "Ada Lovelace" : ""), timers: timers) { [weak self] in self?.changes += 1 }
    }

    private func board(_ sharing: JSONValue, _ meta: JSONValue? = nil) {
        server.on("GET boards/b1/sharing", sharing)
        server.on("GET boards", ["boards": [meta ?? F.meta("b1", "Physics notes", ada)]])
        server.on("GET orgs", ["orgs": []])
    }

    // MARK: opening

    func testAManagerSeesWhoHasAccess() async throws {
        board(F.sharing(ada, members: [F.member(cy), F.member(bob, "viewer", link: "l1")], links: [F.link("l1", "viewer"), F.link("l2", "editor", opened: Format.nowMs)]))
        let m = model()
        await m.load()
        XCTAssertEqual(m.title, "Share “Physics notes”")
        XCTAssertTrue(m.manages && m.isOwner)
        XCTAssertEqual(m.members.map(\.user.username), ["bob", "cyr"])
        XCTAssertEqual(m.peopleHeading, "People · 3")
        XCTAssertEqual(m.links.map(\.id), ["l2", "l1"])
        XCTAssertEqual(m.linksHeading, "Links · 2")
        XCTAssertEqual(m.linkDetail(m.links[1]), "1 person joined through it")
        XCTAssertEqual(m.linkDetail(m.links[0]), "Last opened today")
        XCTAssertEqual(m.linkUrl(m.links[0]), "https://quickwb.example/#s/token-of-l2")
        XCTAssertEqual(m.linksNote, "Anyone with an edit link can change the board without an account. Files they add count against your storage.")
        try await shareUntil("the organizations") { m.orgs.value != nil }
        XCTAssertFalse(m.showsMove || m.showsExceptions, "no organizations: that part is not there")
        XCTAssertEqual(m.notice, "")
    }

    func testAnUnnamedBoardAndAFailedLoad() async throws {
        let m = ShareModel(window: window, api: Api(base: URL(string: "https://quickwb.example/")!, transport: server), boardId: "b1", boardName: "  ", me: F.me("ada"))
        XCTAssertEqual(m.title, "Share “Untitled board”")
        server.refuse("GET boards/b1/sharing", 404, "not_found")
        server.on("GET boards", ["boards": []])
        await m.load()
        XCTAssertNil(m.board)
        XCTAssertEqual(m.loadError, "This board is not available any more, or you no longer have access to it.")
        board(F.sharing(ada))
        await m.load()
        XCTAssertNotNil(m.board)
        XCTAssertEqual(m.loadError, "")
        XCTAssertEqual(m.peopleHeading, "People")
    }

    func testAMemberSeesTheOwnerAndCanLeave() async throws {
        board(F.sharing(ada, you: "viewer"), F.meta("b1", "Physics notes", ada, role: "viewer", manage: false, via: "member", shared: true))
        let m = model("bob")
        await m.load()
        XCTAssertFalse(m.manages)
        XCTAssertTrue(m.canLeave)
        XCTAssertFalse(server.asked.contains("GET orgs"), "only the owner may move the board")
        var left = false
        m.onLeft = { left = true }
        server.refuse("DELETE boards/b1/members/u-bob", 0, "network")
        var leaving = Task { await m.leave() }
        let question = try await window.shareAnswer(true)
        XCTAssertEqual(question.title, "Leave this board?")
        XCTAssertEqual(question.message, "It leaves your list, and you can no longer open it. Ada Lovelace can invite you again.")
        await leaving.value
        XCTAssertEqual(m.leaveError, "Cannot reach the server. Check your connection and try again.")
        XCTAssertFalse(left)
        server.on("DELETE boards/b1/members/u-bob", [:])
        leaving = Task { await m.leave() }
        try await window.shareAnswer(false)
        await leaving.value
        XCTAssertFalse(left)
        leaving = Task { await m.leave() }
        try await window.shareAnswer(true)
        await leaving.value
        XCTAssertTrue(left)
        XCTAssertEqual(m.leaveError, "")
    }

    func testAMemberThroughAnOrganizationCannotLeave() async throws {
        board(F.sharing(ada, you: "editor"), F.meta("b1", "Physics notes", ada, role: "editor", manage: false, via: "org", org: ("o1", "Physics lab"), shared: true))
        let m = model("bob")
        await m.load()
        XCTAssertFalse(m.manages || m.canLeave)
        // Not in the list (it should be): only the owner is sure to manage it.
        server.on("GET boards", ["boards": []])
        await m.load()
        XCTAssertEqual(m.board?.access, BoardAccessInfo(role: .editor, manage: false, via: .member))
    }

    func testTheDialogOpensOnceAndTellsHowItWasClosed() async throws {
        board(F.sharing(ada, you: "viewer"), F.meta("b1", "Physics notes", ada, role: "viewer", manage: false, via: "member", shared: true))
        server.on("DELETE boards/b1/members/u-bob", [:])
        let api = Api(base: URL(string: "https://quickwb.example/")!, transport: server)
        var told: [String] = []
        let first = Task {
            await ShareDialog.open(window: window, api: api, boardId: "b1", boardName: "Physics notes", me: F.me("bob"), onLeft: { told.append("left") }, onExport: { told.append("export") })
            told.append("closed")
        }
        try await shareUntil("the dialog") { window.modals.count == 1 }
        await ShareDialog.open(window: window, api: api, boardId: "b1", boardName: "Physics notes", me: F.me("bob"))
        XCTAssertEqual(window.modals.count, 1)
        let dialog = try XCTUnwrap(window.shareFront(ShareDialog.self))
        await dialog.model.load()
        let leaving = Task { await dialog.model.leave() }
        try await window.shareAnswer(true)
        await leaving.value
        await first.value
        XCTAssertEqual(told, ["left", "closed"])
        XCTAssertEqual(window.modals.count, 0)
        let again = Task { await ShareDialog.open(window: window, api: api, boardId: "b1", boardName: "Physics notes", me: F.me("bob"), onExport: { told.append("export") }) }
        try await shareUntil("the dialog") { window.modals.count == 1 }
        window.shareFront(ShareDialog.self)?.onExport?()
        await again.value
        XCTAssertEqual(told, ["left", "closed", "export"])
    }

    // MARK: people

    func testInvitingSomeone() async throws {
        board(F.sharing(ada, members: [F.member(cy)]), F.meta("b1", "Physics notes", ada, shared: true))
        let clock = VirtualClock(), m = model(timers: clock)
        await m.load()
        try await shareUntil("the organizations") { m.orgs.value != nil }
        server.on("GET users/lookup?name=bob", F.json(bob))
        m.inviteText = "b"
        XCTAssertEqual(m.invite, .typing("b"))
        m.inviteText = "bobb"
        m.inviteText = " @bob"
        XCTAssertEqual(m.invite, .pending("bob"))
        let before = server.asked.count
        await clock.advance(349)
        XCTAssertEqual(server.asked.count, before, "it waits for a pause in the typing")
        await clock.advance(1)
        try await shareUntil("the answer") { m.invite == .found("bob", bob) }
        XCTAssertEqual(server.asked.count, before + 1, "one lookup for all the typing")
        server.on("POST boards/b1/members", F.member(bob, "viewer"))
        m.inviteRole = .viewer
        await m.sendInvite()
        XCTAssertEqual(server.body("POST boards/b1/members"), ["username": "bob", "role": "viewer"])
        XCTAssertEqual(m.members.map(\.user.username), ["bob", "cyr"])
        XCTAssertEqual(m.inviteText, "")
        XCTAssertEqual(m.invite, .empty)
        XCTAssertEqual(m.status.text, "bob can view now.")
        XCTAssertEqual(m.notice, "", "it was shared before")
        XCTAssertEqual(changes, 1)
    }

    func testTheFirstPersonMakesTheBoardLive() async throws {
        board(F.sharing(ada))
        let clock = VirtualClock(), m = model(timers: clock)
        await m.load()
        try await shareUntil("the organizations") { m.orgs.value != nil }
        server.on("POST boards/b1/members", F.member(bob))
        m.inviteText = "bob"
        // Pressed before the lookup answered: the server decides.
        await m.sendInvite()
        XCTAssertEqual(m.notice, "This board is shared now, so it saves live for everyone on it.")
        XCTAssertEqual(m.status.text, "bob can edit now.")
        await clock.advance(1000)
        XCTAssertFalse(server.asked.contains("GET users/lookup?name=bob"), "the lookup is not needed any more")
        XCTAssertEqual(m.board?.shared, true)
    }

    func testRefusedInvitations() async throws {
        board(F.sharing(ada))
        let clock = VirtualClock(), m = model(timers: clock)
        await m.load()
        try await shareUntil("the organizations") { m.orgs.value != nil }
        await m.sendInvite()
        XCTAssertEqual(m.inviteError, "Type the username of the person to invite.")
        m.inviteText = "a b"
        XCTAssertEqual(m.inviteError, "")
        await m.sendInvite()
        XCTAssertEqual(m.inviteError, "", "the line below says what is wrong with it")
        XCTAssertEqual(ShareLogic.inviteNote(m.invite), .problem("Usernames have 3 to 32 letters, digits, dots, dashes or underscores."))
        m.inviteText = "ada"
        server.on("GET users/lookup?name=ada", F.json(ada))
        await clock.advance(400)
        try await shareUntil("the answer") { m.invite == .`self`("ada", ada) }
        m.inviteText = "bob"
        server.refuse("POST boards/b1/members", 409, "not_ready")
        await m.sendInvite()
        XCTAssertEqual(m.inviteError, "They need to sign in once before they can be invited.")
        XCTAssertEqual(m.inviteText, "bob", "nothing is lost")
        // Somebody else added them meanwhile: what the dialog shows is out of date.
        server.refuse("POST boards/b1/members", 409, "already_member")
        server.on("GET boards/b1/sharing", F.sharing(ada, members: [F.member(bob, "viewer")]))
        await m.sendInvite()
        XCTAssertEqual(m.inviteError, "They already have access to this board.")
        try await shareUntil("a fresh list") { m.members.count == 1 }
        XCTAssertEqual(changes, 0)
    }

    func testRolesShowAtOnceAndAreTakenBack() async throws {
        board(F.sharing(ada, members: [F.member(bob)]))
        let m = model(), gate = ShareStub.Gate(), viewer = F.member(bob, "viewer")
        await m.load()
        server.on("PATCH boards/b1/members/u-bob") { _ in
            await gate.wait()
            return .success(viewer)
        }
        let change = Task { await m.setRole("u-bob", .viewer) }
        try await shareUntil("it asks") { m.busyMembers == ["u-bob"] }
        XCTAssertEqual(m.members[0].role, .viewer)
        gate.open()
        await change.value
        XCTAssertEqual(m.status.text, "bob can view now.")
        XCTAssertTrue(m.busyMembers.isEmpty)
        server.refuse("PATCH boards/b1/members/u-bob", 429, "rate_limited")
        await m.setRole("u-bob", .editor)
        XCTAssertEqual(m.members[0].role, .viewer)
        XCTAssertEqual(m.status.text, "Too many changes in a short time. Wait a moment and try again.")
        XCTAssertEqual(m.status.tone, .problem)
        // The same role again asks nothing.
        let asked = server.asked.count
        await m.setRole("u-bob", .viewer)
        XCTAssertEqual(server.asked.count, asked)
        XCTAssertEqual(changes, 1)
    }

    func testRemovingSomeone() async throws {
        board(F.sharing(ada, members: [F.member(bob), F.member(cy)]))
        let m = model()
        await m.load()
        server.on("DELETE boards/b1/members/u-cyr", [:])
        var task = Task { await m.removeMember("u-cyr") }
        let question = try await window.shareAnswer(true)
        XCTAssertEqual(question.title, "Remove Cyrus?")
        XCTAssertEqual(question.message, "Cyrus loses access to this board at once, also if they have it open. You can invite them again later.")
        XCTAssertTrue(question.danger)
        await task.value
        XCTAssertEqual(m.members.map(\.user.username), ["bob"])
        XCTAssertEqual(m.status.text, "Cyrus no longer has access.")
        server.refuse("DELETE boards/b1/members/u-bob", 404, "not_found")
        server.on("GET boards/b1/sharing", F.sharing(ada))
        task = Task { await m.removeMember("u-bob") }
        try await window.shareAnswer(true)
        await task.value
        XCTAssertEqual(m.status.text, "They no longer have access to this board.")
        try await shareUntil("a fresh list") { m.members.isEmpty }
    }

    // MARK: links

    func testMakingAndDeletingLinks() async throws {
        board(F.sharing(ada, members: [F.member(bob, link: "l1"), F.member(cy)], links: [F.link("l1", "editor")]))
        let m = model()
        await m.load()
        let now = Format.nowMs
        server.on("POST boards/b1/links", F.link("l2", "viewer", now, opened: 0))
        await m.createLink()
        XCTAssertEqual(server.body("POST boards/b1/links"), ["role": "viewer"])
        XCTAssertEqual(m.links.map(\.id), ["l1", "l2"])
        XCTAssertEqual(m.newLink, "l2")
        XCTAssertEqual(m.linkDetail(m.links[1]), "Not opened yet · Made today")
        XCTAssertEqual(m.status.text, "Link created. Copy it to share it.")

        server.on("DELETE boards/b1/links/l1?members=keep", [:])
        server.on("DELETE boards/b1/links/l1", [:])
        server.on("DELETE boards/b1/links/l2", [:])
        func delete(_ id: String, _ answer: DeleteLinkAnswer, joined: Int) async throws {
            let task = Task { await m.deleteLink(id) }
            try await shareUntil("a question") { window.shareFront(DeleteLinkDialog.self) != nil }
            let dialog = try XCTUnwrap(window.shareFront(DeleteLinkDialog.self))
            XCTAssertEqual(dialog.joined, joined)
            dialog.finish(answer)
            await task.value
        }
        try await delete("l1", .cancel, joined: 1)
        XCTAssertEqual(m.links.count, 2)
        try await delete("l1", .keepMembers, joined: 1)
        XCTAssertEqual(server.asked.last, "DELETE boards/b1/links/l1?members=keep")
        XCTAssertEqual(m.members.count, 2)
        XCTAssertEqual(m.status.text, "Link deleted.")
        try await delete("l2", .removeMembers, joined: 0)
        XCTAssertEqual(server.asked.last, "DELETE boards/b1/links/l2")
        XCTAssertEqual(m.links.count, 0)

        board(F.sharing(ada, members: [F.member(bob, link: "l1"), F.member(cy)], links: [F.link("l1", "editor")]))
        await m.load()
        try await delete("l1", .removeMembers, joined: 1)
        XCTAssertEqual(server.asked.last, "DELETE boards/b1/links/l1")
        XCTAssertEqual(m.members.map(\.user.username), ["cyr"])
        XCTAssertEqual(m.status.text, "Link deleted, and the 1 person who joined through it no longer have access.")
        server.refuse("POST boards/b1/links", 409, "limit")
        await m.createLink()
        XCTAssertEqual(m.status.text, "A board can have at most 20 links. Delete one first.")
    }

    func testAnOrganizationWithoutOutsideSharing() async throws {
        board(
            F.sharing(ada, members: [F.member(bob), F.member(cy)], links: [F.link("l1", "viewer")], outside: false),
            F.meta("b1", "Physics notes", ada, org: ("o1", "Physics lab"), shared: true))
        server.on("GET orgs/o1", F.orgDetail(F.org("o1", "Physics lab"), F.policy(outside: false), [F.orgMember(ada, "owner"), F.orgMember(cy)]))
        let m = model()
        await m.load()
        try await shareUntil("the organization") { m.orgDetail.value != nil }
        XCTAssertFalse(m.sharesOutside)
        XCTAssertEqual(m.paused, ["u-bob"])
        XCTAssertEqual(
            m.peopleUnavailable,
            "Physics lab does not allow sharing with people outside it, so no one can be invited by name here. Its members get access through the organization. People marked Paused are not in it: they are kept, but cannot open the board until outside sharing is allowed again.")
        XCTAssertEqual(
            m.linksUnavailable, "Physics lab does not allow sharing outside it, so links cannot be made and the ones below do not work while the board is in it.")
        XCTAssertEqual(m.linksNote, "")
    }

    // MARK: organization

    func testMovingABoard() async throws {
        board(F.sharing(ada, members: [F.member(bob)]))
        server.on("GET orgs", ["orgs": [F.org("o1", "Physics lab"), F.org("o2", "Chess", role: "member"), F.org("o3", "Drama", role: "member"), F.org("o4", "Invited", status: "invited")]])
        server.on("GET orgs/o1", F.orgDetail(F.org("o1", "Physics lab"), F.policy("view", outside: false), [F.orgMember(ada, "owner"), F.orgMember(cy)]))
        server.on("GET orgs/o2", F.orgDetail(F.org("o2", "Chess", role: "member"), F.policy(), []))
        server.on("GET orgs/o3", F.orgDetail(F.org("o3", "Drama", role: "member"), F.policy(members: false), []))
        let m = model()
        await m.load()
        try await shareUntil("the rules of the organizations") { m.places.count == 2 }
        XCTAssertTrue(m.showsMove && m.canMove && !m.showsExceptions)
        XCTAssertEqual(m.places, [.init(id: "o2", label: "Chess"), .init(id: "o1", label: "Physics lab")])
        m.choose("o1")
        XCTAssertEqual(m.place, "o1")
        XCTAssertEqual(m.moveLabel, "Move to Physics lab")
        try await shareUntil("what it changes") { m.moveSentence.contains("they can view it") }
        XCTAssertTrue(m.moveSentence.hasSuffix("Physics lab does not allow sharing outside it, so links and people outside it lose access while the board is there."))

        server.refuse("PUT boards/b1/org", 403, "forbidden", "Only the organization’s admins can add boards to it.")
        await m.move()
        XCTAssertEqual(m.moveError, "Only the organization’s admins can add boards to it.")
        m.choose("o1")
        XCTAssertEqual(m.moveError, "")
        server.on("PUT boards/b1/org", F.meta("b1", "Physics notes", ada, org: ("o1", "Physics lab"), shared: true))
        server.on("GET boards/b1/sharing", F.sharing(ada, members: [F.member(bob)], outside: false))
        await m.move()
        XCTAssertEqual(server.body("PUT boards/b1/org"), ["orgId": "o1"])
        XCTAssertEqual(m.status.text, "Moved to Physics lab.")
        XCTAssertFalse(m.sharesOutside, "the new organization's rule holds at once")
        XCTAssertFalse(m.canMove, "the picker shows where the board is")
        XCTAssertEqual(m.places.map(\.label), ["Physics lab", "Personal board (no organization)", "Chess"])
        try await shareUntil("the exceptions") { m.exceptions.count == 1 }

        m.choose(ShareModel.personal)
        XCTAssertEqual(m.moveLabel, "Take out of Physics lab")
        XCTAssertEqual(m.moveBusyLabel, "Taking out…")
        server.on("PUT boards/b1/org", F.meta("b1", "Physics notes", ada, shared: true))
        let out = Task { await m.move() }
        let question = try await window.shareAnswer(true)
        XCTAssertEqual(question.title, "Take this board out of Physics lab?")
        XCTAssertEqual(
            question.message,
            "Members of Physics lab lose the access the organization gave them. People you added yourself keep theirs, and the board still belongs to you.")
        await out.value
        XCTAssertEqual(server.body("PUT boards/b1/org"), ["orgId": .null])
        XCTAssertEqual(m.status.text, "Taken out of Physics lab. It is a personal board again.")
        XCTAssertFalse(m.showsExceptions)
        XCTAssertEqual(changes, 2)
    }

    func testTheOnlyOrganizationNeedsNoPicker() async throws {
        board(F.sharing(ada))
        server.on("GET orgs", ["orgs": [F.org("o1", "Physics lab")]])
        server.on("GET orgs/o1", F.orgDetail(F.org("o1", "Physics lab"), F.policy(), [F.orgMember(ada, "owner")]))
        let m = model()
        await m.load()
        try await shareUntil("the organizations") { m.canMove }
        XCTAssertTrue(m.places.isEmpty)
        XCTAssertEqual(m.moveLabel, "Move to Physics lab")
        server.on("PUT boards/b1/org", F.meta("b1", "Physics notes", ada, org: ("o1", "Physics lab"), shared: true))
        await m.move()
        XCTAssertEqual(m.notice, ShareLogic.liveNotice)
        XCTAssertTrue(m.places.isEmpty && m.canMove)
        XCTAssertEqual(m.moveLabel, "Take out of Physics lab")
        try await shareUntil("the members") { m.orgDetail.value != nil }
        XCTAssertEqual(m.noExceptions, "There is no one else in Physics lab to set an exception for.")
    }

    func testExceptions() async throws {
        let crowd = (1...9).map { ShareFixture.user("member\($0)", $0 == 3 ? "Zoë" : "") }
        board(F.sharing(bob, you: "editor"), F.meta("b1", "Physics notes", bob, role: "editor", via: "org", org: ("o1", "Physics lab"), shared: true))
        server.refuse("GET orgs/o1", 503, "error")
        let m = model()
        await m.load()
        try await shareUntil("the failure") { m.orgDetail.failed }
        XCTAssertEqual(m.exceptionsProblem, "The members of Physics lab could not be loaded.")
        XCTAssertFalse(m.isOwner || m.showsMove)
        XCTAssertEqual(m.otherOwner, "bob")
        server.on("GET orgs/o1", F.orgDetail(F.org("o1", "Physics lab", role: "admin"), F.policy("view"), [F.orgMember(ada, "admin"), F.orgMember(bob)] + crowd.map { F.orgMember($0) }))
        m.loadDetail()
        try await shareUntil("the members") { m.exceptions.count == 9 }
        XCTAssertTrue(m.filtersExceptions)
        m.exceptionQuery = "zoe"
        XCTAssertEqual(m.shownExceptions.map(\.id), ["u-member3"])
        m.exceptionQuery = " nobody "
        XCTAssertEqual(m.noExceptions, "No member matches “nobody”.")
        server.on("PUT boards/b1/access/u-member3", [:])
        await m.setException("u-member3", .noAccess)
        XCTAssertEqual(server.body("PUT boards/b1/access/u-member3"), ["access": "none"])
        XCTAssertEqual(m.status.text, "Zoë: no access on this board.")
        await m.setException("u-member3", .default)
        XCTAssertEqual(m.status.text, "Zoë follows the organization’s setting again.")
        server.refuse("PUT boards/b1/access/u-member3", 404, "not_found")
        await m.setException("u-member3", .edit)
        XCTAssertEqual(m.status.text, "They are no longer in the organization.")
        XCTAssertEqual(m.exceptions.first { $0.id == "u-member3" }?.access, .default)
        XCTAssertEqual(changes, 2)
    }

    // MARK: pictures

    func testPictures() async throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["RENDER_DIR"] == nil, "only with RENDER_DIR")
        func picture(_ name: String, _ m: ShareModel, export: Bool = true) async throws {
            try await ShellRenderTests.render(name, width: 560, settle: .milliseconds(300), ShareDialog(model: m, maxHeight: 900, onExport: export ? {} : nil, close: {}).background(Theme.surface))
        }
        board(F.sharing(ada))
        var m = model()
        await m.load()
        try await picture("share-private", m)
        board(
            F.sharing(ada, members: [F.member(bob, "viewer"), F.member(cy, link: "l1")], links: [F.link("l1", "editor", Format.nowMs - 3 * 86_400_000), F.link("l2", "viewer", 0)]),
            F.meta("b1", "Physics notes", ada, org: ("o1", "Physics lab"), shared: false))
        server.on("GET orgs", ["orgs": [F.org("o1", "Physics lab"), F.org("o2", "Chess club")]])
        server.on("GET orgs/o1", F.orgDetail(F.org("o1", "Physics lab"), F.policy(), [F.orgMember(ada, "owner"), F.orgMember(bob), F.orgMember(cy, access: "view")]))
        server.on("GET orgs/o2", F.orgDetail(F.org("o2", "Chess club"), F.policy("none", outside: false), []))
        server.on("GET users/lookup?name=dee", F.json(F.user("dee", "Deirdre")))
        server.on("POST boards/b1/links", F.link("l2", "viewer", 0))
        m = model()
        await m.load()
        await m.createLink()
        m.inviteText = "dee"
        m.choose("o2")
        try await shareUntil("everything") { m.exceptions.count == 2 && m.invite.kind == "found" && m.moveSentence.contains("(") }
        try await picture("share-full", m)
        board(F.sharing(ada, you: "viewer"), F.meta("b1", "Physics notes", ada, role: "viewer", manage: false, via: "member", shared: true))
        m = model("bob")
        await m.load()
        try await picture("share-member", m)
        server.refuse("GET boards/b1/sharing", 0, "network")
        await m.load()
        try await picture("share-failed", m, export: false)
        try await ShellRenderTests.render("share-delete-link", width: 440, DeleteLinkDialog(joined: 3) { _ in }.background(Theme.surface))
    }
}
