import Foundation
import XCTest
@testable import QuickWB

/// share-logic.ts and sharelink.ts, case for case (Tools/golden/share.gen.mjs).
final class ShareGoldenTests: XCTestCase {
    private let us = Locale(identifier: "en_US")

    private func same(_ got: JSONValue, _ want: JSONValue?, _ about: @autoclosure () -> String = "", line: UInt = #line) {
        assertJSON(got, want, about(), line: line)
    }
    private func rows(_ v: JSONValue?) -> [[JSONValue]] { v?.arrayValue?.compactMap(\.arrayValue) ?? [] }
    private func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    private func texts(_ v: [String]) -> JSONValue { JSONValue(v) }

    // MARK: reading and writing the shapes

    private func user(_ v: JSONValue?) -> PublicUser {
        PublicUser(id: text(v?["id"]), username: text(v?["username"]), displayName: text(v?["displayName"]), avatar: 0)
    }
    private func json(_ u: PublicUser) -> JSONValue {
        ["id": .string(u.id), "username": .string(u.username), "displayName": .string(u.displayName), "avatar": 0]
    }
    private func member(_ v: JSONValue) -> BoardMember {
        BoardMember(user: user(v["user"]), role: ShareRole(rawValue: text(v["role"])) ?? .viewer, addedAt: 1, viaLink: v["viaLink"]?.stringValue)
    }
    private func link(_ v: JSONValue) -> BoardLink {
        BoardLink(id: text(v["id"]), role: ShareRole(rawValue: text(v["role"])) ?? .viewer, token: text(v["token"]), createdAt: v["createdAt"]?.doubleValue ?? 0,
            openedAt: v["openedAt"]?.doubleValue)
    }
    private func sharing(_ v: JSONValue?) -> BoardSharing {
        BoardSharing(
            you: .owner, owner: user(v?["owner"]), members: v?["members"]?.arrayValue?.map(member) ?? [], links: v?["links"]?.arrayValue?.map(link) ?? [],
            overrides: v?["overrides"]?.arrayValue?.map { .init(user: user($0["user"]), access: MemberAccess(rawValue: text($0["access"])) ?? .default) } ?? [],
            outsideSharing: v?["outsideSharing"]?.boolValue ?? true)
    }
    private func json(_ s: BoardSharing) -> JSONValue {
        [
            "you": .string(s.you.rawValue), "owner": json(s.owner), "outsideSharing": .bool(s.outsideSharing),
            "members": .array(s.members.map {
                ["user": json($0.user), "role": .string($0.role.rawValue), "addedAt": .number($0.addedAt), "viaLink": JSONValue($0.viaLink)]
            }),
            "links": .array(s.links.map {
                [
                    "id": .string($0.id), "role": .string($0.role.rawValue), "token": .string($0.token), "createdAt": .number($0.createdAt),
                    "openedAt": $0.openedAt.map(JSONValue.number) ?? .null,
                ]
            }),
            "overrides": .array(s.overrides.map { ["user": json($0.user), "access": .string($0.access.rawValue)] }),
        ]
    }
    private func org(_ v: JSONValue?) -> OrgRef? { v?["id"]?.stringValue.map { OrgRef(id: $0, name: text(v?["name"])) } }
    private func policy(_ v: JSONValue?) -> OrgPolicy? { v?.objectValue == nil ? nil : OrgsClient.toPolicy(v) }
    private func summary(_ v: JSONValue) throws -> OrgSummary { try XCTUnwrap(OrgsClient.toOrgSummary(v)) }

    private func json(_ s: ShareLogic.InviteState) -> JSONValue {
        guard s != .empty else { return ["kind": "empty"] }
        var o: JSONObject = ["kind": .string(s.kind), "name": .string(s.name)]
        switch s {
        case .found(_, let user), .`self`(_, let user), .owner(_, let user): o["user"] = json(user)
        case .member(_, let user, let role):
            o["user"] = json(user)
            o["role"] = .string(role.rawValue)
        case .failed(_, let message): o["message"] = .string(message)
        default: break
        }
        return .object(o)
    }
    private func json(_ n: ShareLogic.InviteNote?) -> JSONValue {
        switch n {
        case nil: return .null
        case .quiet(let text)?: return ["tone": "quiet", "text": .string(text)]
        case .problem(let text)?: return ["tone": "problem", "text": .string(text)]
        case .person(let user, let text)?: return ["tone": "person", "user": json(user), "text": .string(text)]
        }
    }
    private func described(_ s: ShareLogic.InviteState) -> JSONValue {
        ["state": json(s), "note": json(ShareLogic.inviteNote(s)), "can": .bool(ShareLogic.canInvite(s)), "looks": .bool(ShareLogic.needsLookup(s) != nil)]
    }
    private func json(_ p: ShareLink.Problem) -> JSONValue {
        ["kind": .string(p.kind.rawValue), "title": .string(p.title), "message": .string(p.message), "retry": .bool(p.retry)]
    }

    // MARK: share-logic

    func testWords() throws {
        let w = try XCTUnwrap(Fixtures.json("share")["words"])
        for r in rows(w["roles"]) {
            let role = try XCTUnwrap(BoardRole(rawValue: text(r[0])))
            XCTAssertEqual([ShareLogic.roleLabel(role), ShareLogic.youCanText(role)], [text(r[1]), text(r[2])])
        }
        same(.array(ShareLogic.roleOptions.map { ["value": .string($0.rawValue), "label": .string(ShareLogic.roleLabel($0))] }), w["options"])
        for r in rows(w["links"]) {
            let role = try XCTUnwrap(ShareRole(rawValue: text(r[0])))
            XCTAssertEqual([ShareLogic.linkTitle(role), ShareLink.guestLabel(role)], [text(r[1]), text(r[2])])
        }
        for r in rows(w["counts"]) {
            let n = r[0].intValue ?? -1
            XCTAssertEqual(ShareLogic.people(n), text(r[1]))
        }
        let now = try XCTUnwrap(w["now"]?.doubleValue), details = rows(w["linkDetails"])
        XCTAssertEqual(details.count, 30)
        for r in details {
            let link = BoardLink(id: "l", role: .viewer, token: "t", createdAt: r[2].doubleValue ?? -1, openedAt: r[1].doubleValue)
            XCTAssertEqual(ShareLogic.linkDetail(link, joined: r[0].intValue ?? -1, now: now), text(r[3]))
        }
        for r in rows(w["names"]) {
            let u = user(r[0])
            XCTAssertEqual(
                [ShareLogic.nameOf(u), ShareLogic.storageOwner(u, "u-ada"), ShareLogic.linksNote(u, "u-ada")], [text(r[1]), text(r[2]), text(r[3])])
        }
        for r in rows(w["access"]) {
            let access = try XCTUnwrap(MemberAccess(rawValue: text(r[0]))), fallback = try XCTUnwrap(OrgPolicy.DefaultAccess(rawValue: text(r[1])))
            XCTAssertEqual(ShareLogic.accessLabel(access, fallback), text(r[2]))
        }
        XCTAssertEqual(ShareLogic.accessOrder.map(\.rawValue), ["default", "none", "view", "edit"])
        for r in rows(w["via"]) {
            let via = try XCTUnwrap(BoardAccessInfo.Via(rawValue: text(r[0])))
            XCTAssertEqual(ShareLogic.viaText(via, org(r[1])), text(r[2]))
            XCTAssertEqual(ShareLogic.canLeave(via), r[3].boolValue)
        }
        XCTAssertEqual(ShareLogic.liveNotice, text(w["live"]))
        XCTAssertEqual(ShareLogic.lookupDelayMs, w["delay"]?.doubleValue)
        XCTAssertEqual(ShareLogic.exceptionFilterFrom, w["filterFrom"]?.intValue)
    }

    func testRefusalsAndProblems() throws {
        let f = try Fixtures.json("share")
        let actions = f["actions"]?.arrayValue?.compactMap { $0.stringValue.flatMap(ShareLogic.Action.init) } ?? []
        XCTAssertEqual(actions.count, ShareLogic.Action.allCases.count)
        for c in f["errors"]?.arrayValue ?? [] {
            let error = ApiFailure(c["status"]?.intValue ?? 0, text(c["code"]), text(c["message"])), about = "\(error.code) \(error.message)"
            same(texts(actions.map { ShareLogic.shareErrorText(error, $0) }), c["texts"], about)
            XCTAssertEqual(ShareLogic.isStale(error), c["stale"]?.boolValue, about)
            same(json(ShareLink.shareProblem(error)), c["problem"], about)
            XCTAssertEqual(ShareLink.joinFallsBack(error), c["guest"]?.boolValue, about)
        }
        struct Boom: Error {}
        same(texts(actions.map { ShareLogic.shareErrorText(Boom(), $0) }), f["other"]?["plain"])
        XCTAssertFalse(ShareLogic.isStale(Boom()) || ShareLink.joinFallsBack(Boom()))
        same(json(ShareLink.shareProblem(ShareLink.NoToken())), f["other"]?["noToken"])
        same(json(ShareLink.shareProblem(nil)), f["other"]?["nothing"])
        same(json(ShareLink.shareProblem(BoardLoadError("The saved board is damaged and cannot be read."))), f["other"]?["load"])
    }

    func testOrderAndChanges() throws {
        let f = try Fixtures.json("share"), c = try XCTUnwrap(f["changes"])
        let full = sharing(c["from"]), none = BoardSharing(you: .owner, owner: full.owner, members: [], links: [], overrides: [], outsideSharing: true)
        func who(_ id: String) -> PublicUser { full.members.first { $0.user.id == id }!.user }
        let bob = who("u-bob"), cy = who("u-cy"), zoe = who("u-zoe")
        same(json(full), c["from"], "the reader")
        same(texts(ShareLogic.sortMembers(full.members, locale: us).map(\.user.id)), f["orders"]?["members"])
        same(texts(ShareLogic.sortLinks(full.links).map(\.id)), f["orders"]?["links"])
        let asViewer = BoardMember(user: bob, role: .viewer, addedAt: 1)
        same(json(ShareLogic.withMember(full, asViewer)), c["withMember"])
        same(json(ShareLogic.withMember(none, asViewer)), c["withNew"])
        same(json(ShareLogic.withRole(full, bob.id, .viewer)), c["withRole"])
        same(json(ShareLogic.withRole(full, "nobody", .viewer)), c["withRoleOfNobody"])
        same(json(ShareLogic.withoutMember(full, bob.id)), c["withoutMember"])
        same(json(ShareLogic.withLink(full, BoardLink(id: "l2", role: .editor, token: "tokl2", createdAt: 40, openedAt: nil))), c["withLink"])
        same(json(ShareLogic.withoutLink(full, "l1", false)), c["withoutLink"])
        same(json(ShareLogic.withoutLink(full, "l1", true)), c["withoutLinkKept"])
        same(json(ShareLogic.withOverride(full, bob, .view)), c["withOverride"])
        same(json(ShareLogic.withOverride(full, zoe, .edit)), c["withNewOverride"])
        same(json(ShareLogic.withOverride(full, cy, .default)), c["withoutOverride"])
        XCTAssertEqual(full.links.map { ShareLogic.joinedThrough(full, $0.id) }, c["joined"]?.arrayValue?.compactMap(\.intValue))
        let everyone = rows(f["words"]?["names"]).map { user($0[0]).id }
        same(texts(everyone.map { ShareLogic.overrideOf(full, $0).rawValue }), c["overrides"])
        var got: [JSONValue] = []
        var one = none, two = none
        one.members = [BoardMember(user: bob, role: .editor, addedAt: 1)]
        two.links = [full.links[0]]
        for s in [full, none, one, two] {
            for o in [nil, OrgRef(id: "o-a", name: "Physics lab")] {
                got.append([.bool(ShareLogic.isShared(s, o)), .bool(ShareLogic.becameShared(false, s, o)), .bool(ShareLogic.becameShared(true, s, o))])
            }
        }
        same(.array(got), c["shared"])
    }

    func testTheUsernameField() throws {
        let f = try Fixtures.json("share")
        for r in rows(f["typed"]) { same(described(ShareLogic.inviteTyped(text(r[0]))), r[1], r[0].jsonString()) }
        let ctx = ShareLogic.InviteContext(
            meId: text(f["ctx"]?["meId"]), ownerId: text(f["ctx"]?["ownerId"]), members: f["ctx"]?["members"]?.arrayValue?.map(member) ?? [])
        let zoe = try XCTUnwrap(rows(f["words"]?["names"]).map { user($0[0]) }.first { $0.id == "u-zoe" })
        var later = ctx
        later.members = [BoardMember(user: zoe, role: .viewer, addedAt: 1)]
        for r in rows(f["answered"]) {
            let answer: Result<PublicUser, any Error>
            if let error = r[2]["error"]?.arrayValue { answer = .failure(ApiFailure(error[0].intValue ?? 0, text(error[1]), "")) }
            else { answer = .success(user(r[2]["user"])) }
            let got = ShareLogic.inviteAnswered(ShareLogic.inviteTyped(text(r[0])), text(r[1]), answer, ctx)
            same(described(got), r[3], "\(r[0]) \(r[1]) \(r[2].jsonString())")
            same(described(ShareLogic.inviteRecheck(got, later)), r[4], "again: \(r[0]) \(r[1]) \(r[2].jsonString())")
        }
    }

    func testOrganizations() throws {
        let f = try Fixtures.json("share"), m = try XCTUnwrap(f["moves"])
        let orgs = try XCTUnwrap(m["orgs"]?.arrayValue).map(summary)
        for r in rows(m["targets"]) {
            let got = ShareLogic.moveTargets(orgs, org(r[0]), locale: us) { self.policy(m["policies"]?[$0]) }
            same(texts(got.map(\.id)), r[1], r[0].jsonString())
        }
        for r in rows(m["labels"]) { XCTAssertEqual(ShareLogic.moveLabel(org(r[0]), org(r[1])), text(r[2])) }
        for r in rows(m["sentences"]) {
            XCTAssertEqual(ShareLogic.moveSentence(org(r[0]), org(r[1]), policy(r[2]), r[3].boolValue ?? false), text(r[4]))
        }
        for c in f["exceptions"]?.arrayValue ?? [] {
            let detail = try XCTUnwrap(OrgsClient.toOrgDetail(c["detail"] ?? .null))
            var s = sharing(f["changes"]?["from"])
            s.outsideSharing = c["outside"]?.boolValue ?? true
            let got = ShareLogic.exceptionRows(detail, s, "u-ang", locale: us)
            same(.array(got.map { ["user": json($0.user), "access": .string($0.access.rawValue), "fallback": .string($0.fallback.rawValue)] }), c["rows"])
            for q in rows(c["filters"]) { same(texts(ShareLogic.filterRows(got, text(q[0])).map(\.user.id)), q[1], q[0].jsonString()) }
            XCTAssertEqual(["u-ada", "u-ang"].map { ShareLogic.mayEditExceptions(detail, $0, "u-ang") }, c["may"]?.arrayValue?.compactMap(\.boolValue))
            XCTAssertEqual(ShareLogic.pausedMembers(s, detail), Set(c["paused"]?.arrayValue?.compactMap(\.stringValue) ?? []))
        }
        XCTAssertFalse(ShareLogic.mayEditExceptions(nil, "a", "a"))
    }

    // MARK: sharelink

    func testGuests() throws {
        let g = try XCTUnwrap(Fixtures.json("share")["guests"])
        for r in rows(g["notes"]) {
            XCTAssertEqual(ShareLink.guestSignInNote(r[0].boolValue ?? false, r[1].stringValue.flatMap(SignupMode.init)), text(r[2]))
        }
        for r in rows(g["status"]) {
            let s = r[0]
            let state = LiveState(
                status: try XCTUnwrap(SyncStatus(rawValue: text(s["status"]))), message: text(s["message"]), mayEdit: s["mayEdit"]?.boolValue ?? false,
                unsaved: s["unsaved"]?.boolValue ?? false)
            let got = ShareLink.guestStatusView(state)
            same(["status": .string(got.status), "tone": .string("\(got.tone)"), "text": .string(got.text), "message": .string(got.message)], r[1], s.jsonString())
        }
        let ana = User(id: "u1", username: "ana", displayName: "", avatar: 0, role: .user)
        XCTAssertEqual(ShareLink.shareStart(.user(ana, signupAllowed: true)), .join)
        for s in [Startup.none, .guest(signupAllowed: true), .expired(username: "ana", signupAllowed: false), .offline(username: "ana", serverGone: false)] {
            XCTAssertEqual(ShareLink.shareStart(s), .guest)
        }
    }

    func testCopiedLinksAreTheWebs() {
        let token = "Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5"
        for base in ["https://quickwb.example/", "https://host.example/sub/"] {
            let api = Api(base: URL(string: base)!, transport: URLSessionTransport.inMemory())
            XCTAssertEqual(api.sharing.linkUrl(token), "\(base)#s/\(token)")
            XCTAssertEqual(Route.parseLink(api.sharing.linkUrl(token), server: URL(string: base)!), .route(.share(token: token)))
        }
    }
}
