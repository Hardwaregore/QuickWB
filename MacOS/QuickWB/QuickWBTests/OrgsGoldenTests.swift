import Foundation
import XCTest
@testable import QuickWB

/// org-logic.ts, org-keys-model.ts and admin-model.ts, case for case (Tools/golden/accountorgs.gen.mjs).
final class OrgsGoldenTests: XCTestCase {
    private let us = Locale(identifier: "en_US")

    // MARK: reading the fixtures

    private func same(_ got: JSONValue, _ want: JSONValue?, _ about: @autoclosure () -> String, line: UInt = #line) {
        if got != want { XCTFail("\(about()): got \(got.jsonString()), want \(want?.jsonString() ?? "nothing")", line: line) }
    }
    private func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    private func opt(_ v: Double?) -> JSONValue { v.map(JSONValue.number) ?? .null }
    private func ids(_ v: [String]) -> JSONValue { JSONValue(v) }

    private func switches(_ v: JSONValue?) -> AiSwitches { OrgsClient.toAiSwitches(v) }
    private func json(_ ai: AiSwitches) -> JSONValue { OrgPolicy.json(ai) }
    private func user(_ v: JSONValue?) -> PublicUser {
        PublicUser(id: text(v?["id"]), username: text(v?["username"]), displayName: text(v?["displayName"]), avatar: 0)
    }
    private func member(_ v: JSONValue) -> OrgMember {
        OrgMember(
            user: user(v["user"]), role: OrgRole(rawValue: text(v["role"])) ?? .member, status: OrgStatus(rawValue: text(v["status"])) ?? .active,
            access: MemberAccess(rawValue: text(v["access"])) ?? .default, ai: switches(v["ai"]), joinedAt: v["joinedAt"]?.doubleValue ?? 0)
    }
    private func summary(_ v: JSONValue?) -> OrgSummary {
        OrgSummary(
            id: text(v?["id"]), name: text(v?["name"]), role: OrgRole(rawValue: text(v?["role"])) ?? .member,
            status: OrgStatus(rawValue: text(v?["status"])) ?? .active, members: v?["members"]?.intValue ?? 0, invitedBy: nil)
    }
    private func limits(_ v: JSONValue?) -> SpendLimits {
        SpendLimits(dailyCents: v?["dailyCents"]?.doubleValue, weeklyCents: v?["weeklyCents"]?.doubleValue, monthlyCents: v?["monthlyCents"]?.doubleValue)
    }
    private func spend(_ v: JSONValue?) -> Spend {
        Spend(day: v?["day"]?.doubleValue ?? 0, week: v?["week"]?.doubleValue ?? 0, month: v?["month"]?.doubleValue ?? 0)
    }
    private func pooled(_ v: JSONValue) -> PooledKey {
        PooledKey(
            id: text(v["id"]), label: text(v["label"]), owner: user(v["owner"]), mine: v["mine"]?.boolValue ?? false, enabled: v["enabled"]?.boolValue ?? false,
            hint: text(v["hint"]), limits: limits(v["limits"]),
            you: KeyGrantState(enabled: v["you"]?["enabled"]?.boolValue ?? false, limits: limits(v["you"]?["limits"]), spent: spend(v["you"]?["spent"])),
            total: v["total"]?.isNull == false ? spend(v["total"]) : nil, createdAt: v["createdAt"]?.doubleValue ?? 0)
    }
    private func grant(_ v: JSONValue) -> KeyGrant {
        KeyGrant(enabled: v["enabled"]?.boolValue ?? false, limits: limits(v["limits"]), spent: spend(v["spent"]), user: user(v["user"]), custom: v["custom"]?.boolValue ?? false)
    }
    private func texts(_ v: JSONValue?) -> OrgKeysModel.LimitTexts { .init(day: text(v?["day"]), week: text(v?["week"]), month: text(v?["month"])) }
    private func json(_ t: OrgKeysModel.LimitTexts) -> JSONValue { ["day": .string(t.day), "week": .string(t.week), "month": .string(t.month)] }
    private func json(_ e: OrgKeysModel.LimitErrors) -> JSONValue { .object(Dictionary(uniqueKeysWithValues: e.map { ($0.key.rawValue, JSONValue.string($0.value)) })) }
    private func person(_ v: JSONValue) -> AdminUser {
        AdminUser(
            id: text(v["id"]), username: text(v["username"]), displayName: text(v["displayName"]), avatar: 0, role: UserRole(rawValue: text(v["role"])) ?? .user,
            status: UserStatus(rawValue: text(v["status"])) ?? .active, createdAt: v["createdAt"]?.doubleValue ?? 0, lastSeen: v["lastSeen"]?.doubleValue ?? 0,
            storageBytes: v["storageBytes"]?.doubleValue ?? 0, quotaBytes: v["quotaBytes"]?.doubleValue, boards: v["boards"]?.intValue ?? 0, banReason: text(v["banReason"]))
    }
    private func settings(_ v: JSONValue?) -> ServerSettings {
        ServerSettings(signup: SignupMode(rawValue: text(v?["signup"])) ?? .open, maxUsers: v?["maxUsers"]?.intValue ?? 0, defaultQuotaBytes: v?["defaultQuotaBytes"]?.doubleValue ?? 0)
    }

    // MARK: org-logic

    private func json(_ p: OrgPlace) -> JSONValue {
        switch p {
        case .list: ["kind": "list"]
        case .org(let id, let tab): ["kind": "org", "orgId": .string(id), "tab": .string(tab.rawValue)]
        case .member(let id, let userId): ["kind": "member", "orgId": .string(id), "userId": .string(userId)]
        }
    }

    func testPlacesAndWords() throws {
        let f = try Fixtures.json("account-orgs")
        for c in f["places"]?.arrayValue ?? [] {
            let row = c.arrayValue!, path = row[0].arrayValue!.map(text)
            let place = OrgLogic.placeOf(path)
            same(json(place), row[1], "\(path)")
            same(ids(OrgLogic.pathOf(place)), row[2], "path of \(path)")
        }
        for w in f["words"]?.arrayValue ?? [] {
            let access = try XCTUnwrap(OrgPolicy.DefaultAccess(rawValue: text(w["access"])))
            let policy = OrgPolicy(defaultAccess: access)
            XCTAssertEqual(OrgLogic.defaultAccessLabel(access), text(w["label"]))
            XCTAssertEqual(OrgLogic.defaultAccessConsequence(access), text(w["consequence"]))
            same(.array(OrgLogic.accessOptions(policy).map { ["value": .string($0.value.rawValue), "label": .string($0.label)] }), w["options"], "options")
            for e in w["each"]?.arrayValue ?? [] {
                let x = try XCTUnwrap(MemberAccess(rawValue: text(e.arrayValue![0])))
                XCTAssertEqual(OrgLogic.accessConsequence(x, policy), text(e.arrayValue![1]))
                for r in e.arrayValue![2].arrayValue! {
                    let row = r.arrayValue!, role = try XCTUnwrap(OrgRole(rawValue: text(row[0])))
                    XCTAssertEqual(OrgLogic.effectiveAccess(role, x, policy).rawValue, text(row[1]))
                    XCTAssertEqual(OrgLogic.accessFact(role, x, policy), text(row[2]))
                    XCTAssertEqual(OrgLogic.accessFact(role, x, policy, .you), text(row[3]))
                }
            }
        }
        let fixed = f["fixed"]
        same(.array(OrgTab.allCases.map { JSONValue([$0.rawValue, $0.label]) }), fixed?["tabs"], "tabs")
        same(.array(OrgRole.allCases.map { role in
            let r = OrgLogic.orgRights(role)
            return [.string(role.rawValue), .string(OrgLogic.roleLabel(role)), .string(OrgLogic.roleTone(role).rawValue),
                ["rename": .bool(r.rename), "policy": .bool(r.policy), "invite": .bool(r.invite), "inviteAdmins": .bool(r.inviteAdmins), "leave": .bool(r.leave), "leaveReason": .string(r.leaveReason)]]
        }), fixed?["roles"], "roles")
        same(ids([true, false].map(OrgLogic.createBoardsConsequence)), fixed?["create"], "create")
        same(ids([true, false].map(OrgLogic.outsideSharingConsequence)), fixed?["outside"], "outside")
        same(.array(AiTool.allCases.map { JSONValue([$0.rawValue, OrgLogic.aiToolInfo($0).label, OrgLogic.aiToolInfo($0).hint, OrgKeysModel.toolLabel($0)]) }), fixed?["tools"], "tools")
        same(ids([OrgLogic.aiScope(), OrgLogic.aiScope(.you)]), fixed?["aiScope"], "aiScope")
        same([JSONValue(OrgLogic.filterFrom), JSONValue(OrgKeysModel.filterFrom)], fixed?["filterFrom"], "filterFrom")
        same(.array(SpendWindow.allCases.map { JSONValue([$0.rawValue, $0.label, $0.limitLabel]) }), fixed?["windows"], "windows")
        same(.array(SignupMode.allCases.map { JSONValue([$0.rawValue, AdminModel.signupLabel($0), AdminModel.signupHint($0)]) }), fixed?["signup"], "signup")
    }

    func testToolsAndRights() throws {
        let f = try Fixtures.json("account-orgs")
        for c in f["tools"]?.arrayValue ?? [] {
            let policy = OrgPolicy(ai: switches(c["policy"]?["ai"])), ai = switches(c["ai"])
            let tool = try XCTUnwrap(AiTool(rawValue: text(c["tool"]))), state = try XCTUnwrap(OrgLogic.ToolState(rawValue: text(c["state"])))
            XCTAssertEqual(OrgLogic.memberToolState(ai, tool).rawValue, text(c["stateOf"]))
            same(json(OrgLogic.withToolState(ai, tool, state)), c["next"], "withToolState")
            same(.bool(OrgLogic.toolOn(policy, tool)), c["on"], "toolOn")
            same(.bool(OrgLogic.toolOnFor(ai, policy, tool)), c["onFor"], "toolOnFor")
            same(JSONValue(OrgLogic.aiFact(ai, policy)), c["them"], "aiFact")
            same(JSONValue(OrgLogic.aiFact(ai, policy, .you)), c["you"], "aiFact you")
            same(json(OrgLogic.withPolicyTool(policy, tool, state == .on).ai), c["policyNext"], "withPolicyTool")
        }
        for c in f["rights"]?.arrayValue ?? [] {
            let r = c.arrayValue!, mine = r[3] == .bool(true)
            let target = OrgMember(
                user: PublicUser(id: mine ? "me" : "x", username: "x", displayName: "", avatar: 0), role: OrgRole(rawValue: text(r[1]))!, status: OrgStatus(rawValue: text(r[2]))!,
                access: .default, ai: [:], joinedAt: 0)
            let got = OrgLogic.memberRights(userId: "me", role: OrgRole(rawValue: text(r[0]))!, ownerBanned: r[4] == .bool(true), target)
            same([
                "role": .bool(got.role), "makeOwner": .bool(got.makeOwner), "takeOver": .bool(got.takeOver), "access": .bool(got.access), "ai": .bool(got.ai),
                "remove": .bool(got.remove), "leave": .bool(got.leave), "any": .bool(got.any),
            ], r[5], "rights \(r.prefix(5))")
        }
    }

    func testListsAndInput() throws {
        let f = try Fixtures.json("account-orgs")
        for c in f["groups"]?.arrayValue ?? [] {
            let members = c["members"]!.arrayValue!.map(member)
            let g = OrgLogic.groupMembers(members, locale: us)
            same(ids(g.active.map(\.user.id)), c["active"], "active \(g.active.map { ($0.role, $0.user.displayName, $0.user.username) })")
            same(ids(g.invited.map(\.user.id)), c["invited"], "invited")
            same(ids(OrgLogic.filterMembers(members, text(c["query"])).map(\.user.id)), c["found"], "filter \(text(c["query"]))")
        }
        for c in f["orgs"]?.arrayValue ?? [] {
            let s = OrgLogic.splitOrgs(c["list"]!.arrayValue!.map { summary($0) }, locale: us)
            same(ids(s.invitations.map(\.id)), c["invitations"], "invitations \(s.invitations.map(\.name))")
            same(ids(s.memberships.map(\.id)), c["memberships"], "memberships \(s.memberships.map(\.name))")
        }
        func json(_ c: OrgLogic.Checked, _ key: String) -> JSONValue {
            switch c {
            case .ok(let v): ["ok": true, key: .string(v)]
            case .refused(let reason): ["ok": false, "reason": .string(reason)]
            }
        }
        for c in f["names"]?.arrayValue ?? [] { same(json(OrgLogic.checkOrgName(text(c.arrayValue![0])), "name"), c.arrayValue![1], "name \(c.arrayValue![0].jsonString())") }
        for c in f["usernames"]?.arrayValue ?? [] { same(json(OrgLogic.checkUsername(text(c.arrayValue![0])), "username"), c.arrayValue![1], "username \(c.arrayValue![0].jsonString())") }
    }

    func testErrorsAndDetails() throws {
        let f = try Fixtures.json("account-orgs")
        let actions: [String: OrgAction] = [
            "load": .load, "create": .create, "invite": .invite, "lookup": .lookup, "answer": .answer, "change": .change, "remove": .remove, "leave": .leave,
            "rename": .rename, "policy": .policy, "delete": .delete,
        ]
        for c in f["errors"]?.arrayValue ?? [] {
            let r = c.arrayValue!, failure = ApiFailure(409, text(r[0]), "server words")
            XCTAssertEqual(OrgLogic.orgErrorText(failure, actions[text(r[1])]!), text(r[2]), text(r[0]))
            XCTAssertEqual(OrgLogic.orgGone(failure), r[3] == .bool(true))
        }
        for c in f["details"]?.arrayValue ?? [] {
            let d = c["detail"]!
            let detail = OrgDetail(org: summary(d["org"]), policy: .standard, members: d["members"]!.arrayValue!.map(member), aiAllowed: [], ownerBanned: false)
            func short(_ d: OrgDetail) -> JSONValue {
                [.array(d.members.map { JSONValue([$0.user.id, $0.role.rawValue, $0.status.rawValue]) }), JSONValue(d.org.members)]
            }
            same(short(OrgLogic.withMember(detail, member(c["one"]!))), c["with"], "withMember")
            same(short(OrgLogic.withoutMember(detail, text(c["out"]))), c["without"], "withoutMember")
            same(JSONValue(OrgLogic.findMember(detail, text(c["out"]))?.user.id), c["found"], "findMember")
        }
    }

    // MARK: org-keys-model

    private func read<T>(_ r: OrgKeysModel.Read<T>, _ value: (T) -> JSONValue, _ key: String) -> JSONValue {
        switch r {
        case .value(let v): .object([key: value(v)])
        case .errors(let e): ["errors": json(e)]
        }
    }

    func testMoney() throws {
        let f = try Fixtures.json("account-orgkeys")
        for c in f["cents"]?.arrayValue ?? [] { XCTAssertEqual(OrgKeysModel.formatCentsExact(c.arrayValue![0].doubleValue!), text(c.arrayValue![1])) }
        for c in f["micros"]?.arrayValue ?? [] {
            let m = c.arrayValue![0].doubleValue!
            XCTAssertEqual(OrgKeysModel.formatMicros(m), text(c.arrayValue![1]), "\(m)")
            XCTAssertEqual(OrgKeysModel.formatMicros(m, down: true), text(c.arrayValue![2]), "\(m) down")
        }
        for c in f["left"]?.arrayValue ?? [] {
            let r = c.arrayValue!
            same(opt(OrgKeysModel.remainingMicros(r[0].doubleValue, r[1].doubleValue!)), r[2], "left")
        }
        for c in f["amounts"]?.arrayValue ?? [] {
            let typed = text(c.arrayValue![0])
            let got: JSONValue =
                switch OrgKeysModel.parseAmount(typed) {
                case .empty: ["kind": "empty"]
                case .value(let cents): ["kind": "value", "cents": .number(cents)]
                case .invalid(let reason): ["kind": "invalid", "reason": .string(reason)]
                }
            same(got, c.arrayValue![1], "amount \(c.arrayValue![0].jsonString())")
        }
        for c in f["texts"]?.arrayValue ?? [] { XCTAssertEqual(OrgKeysModel.amountText(c.arrayValue![0].doubleValue), text(c.arrayValue![1])) }
        for c in f["read"]?.arrayValue ?? [] {
            let r = c.arrayValue!
            same(read(OrgKeysModel.readLimits(texts(r[0]), r[1] == .bool(true)), \.json, "limits"), r[2], "read \(r[0].jsonString())")
        }
    }

    func testKeys() throws {
        let f = try Fixtures.json("account-orgkeys")
        for c in f["keyWords"]?.arrayValue ?? [] {
            let key = pooled(c["key"]!)
            XCTAssertEqual(OrgKeysModel.keyState(key).rawValue, text(c["state"]))
            XCTAssertEqual(OrgKeysModel.grantSummary(key), text(c["summary"]))
            XCTAssertEqual(OrgKeysModel.spentSummary(key.you.spent), text(c["spent"]))
            same(JSONValue(key.total.map { OrgKeysModel.spentSummary($0, "Everyone") }), c["everyone"], "everyone")
            XCTAssertEqual(OrgKeysModel.hintText(key.hint), text(c["hint"]))
            XCTAssertEqual(OrgKeysModel.describeLimits(key.limits), text(c["limits"]))
            same(.bool(OrgKeysModel.grantsNothing(key.limits)), c["nothing"], "nothing")
        }
        for c in f["pools"]?.arrayValue ?? [] {
            let p = c["pool"]!
            let pool = PoolStatus(
                orgId: "o", keys: p["keys"]!.intValue!, limits: limits(p["limits"]), spent: spend(p["spent"]), available: p["available"] == .bool(true),
                tools: p["tools"]!.arrayValue!.isEmpty ? [] : [.solve])
            XCTAssertEqual(OrgKeysModel.poolState(pool).rawValue, text(c["state"]))
            same(.array(OrgKeysModel.poolWindows(pool.limits, pool.spent).map { w in
                [
                    "window": .string(w.window.rawValue), "label": .string(w.label), "limitCents": opt(w.limitCents), "spentMicros": .number(w.spentMicros),
                    "leftMicros": opt(w.leftMicros), "headline": .string(w.headline), "detail": .string(w.detail),
                ]
            }), c["windows"], "windows")
        }
        for c in f["keyLists"]?.arrayValue ?? [] { same(ids(OrgKeysModel.sortKeys(c["list"]!.arrayValue!.map(pooled), locale: us).map(\.id)), c["sorted"], "keys") }
        for c in f["grantLists"]?.arrayValue ?? [] {
            let list = c["list"]!.arrayValue!.map(grant)
            same(ids(OrgKeysModel.sortGrants(list, text(c["me"]), locale: us).map(\.user.id)), c["sorted"], "grants")
            same(ids(OrgKeysModel.filterGrants(list, text(c["query"])).map(\.user.id)), c["found"], "filter \(text(c["query"]))")
        }
        for c in f["labels"]?.arrayValue ?? [] { XCTAssertEqual(OrgKeysModel.labelProblem(text(c.arrayValue![0])), text(c.arrayValue![1]), c.arrayValue![0].jsonString()) }
        for c in f["secrets"]?.arrayValue ?? [] { XCTAssertEqual(OrgKeysModel.apiKeyProblem(text(c.arrayValue![0])), text(c.arrayValue![1]), c.arrayValue![0].jsonString()) }
    }

    func testDrafts() throws {
        for c in try Fixtures.json("account-orgkeys")["drafts"]?.arrayValue ?? [] {
            let g = grant(c["grant"]!)
            var draft = OrgKeysModel.draftOf(g)
            for s in c["steps"]!.arrayValue! {
                let change: OrgKeysModel.DraftChange =
                    switch text(s["type"]) {
                    case "mode": .mode(OrgKeysModel.LimitMode(rawValue: text(s["mode"]))!, defaults: limits(s["defaults"]))
                    case "text": .text(SpendWindow(rawValue: text(s["window"]))!, text(s["text"]))
                    default: .enabled(s["enabled"] == .bool(true))
                    }
                draft = OrgKeysModel.updateDraft(draft, change)
            }
            same(["enabled": .bool(draft.enabled), "mode": .string(draft.mode.rawValue), "texts": json(draft.texts)], c["draft"], "draft")
            same(read(OrgKeysModel.readDraft(draft), { ["enabled": .bool($0.enabled), "limits": $0.limits?.json ?? .null] }, "grant"), c["read"], "read")
            same(.bool(OrgKeysModel.draftChanged(draft, g)), c["changed"], "changed \(c["draft"]!.jsonString())")
        }
    }

    // MARK: admin-model

    func testPeople() throws {
        for c in try Fixtures.json("account-admin")["people"]?.arrayValue ?? [] {
            let users = c["users"]!.arrayValue!.map(person)
            for sort in PeopleSort.allCases {
                let got = AdminModel.visiblePeople(users, query: text(c["query"]), sort: sort, locale: us)
                same(ids(got.map(\.id)), c["sorted"]?[sort.rawValue], "\(sort) \(got.map { "\($0.displayName)|\($0.username)" })")
            }
            same(JSONValue(AdminModel.biggestUser(users)?.id), c["biggest"], "biggest")
            let admins = AdminModel.activeAdminCount(users)
            same(JSONValue(admins), c["admins"], "admins")
            for r in c["rows"]!.arrayValue! {
                let row = r.arrayValue!, u = users.first { $0.id == text(row[0]) }!
                let use = AdminModel.storageUse(u, c["def"]?.doubleValue)
                same([
                    "used": .number(use.used), "limit": opt(use.limit), "own": .bool(use.own), "ratio": .number(use.ratio), "level": .string(use.level.rawValue),
                    "text": .string(use.text), "spoken": .string(use.spoken),
                ], row[1], "storage")
                func json(_ a: AdminModel.PersonActions) -> JSONValue { ["actions": ids(a.actions.map(\.rawValue)), "withheld": .string(a.withheld)] }
                same(json(AdminModel.personActions(u, "u1", admins)), row[2], "actions")
                same(json(AdminModel.personActions(u, "nobody", 2)), row[3], "actions")
            }
        }
    }

    func testChanges() throws {
        func stats(_ v: JSONValue?) -> ServerStats {
            func n(_ k: String) -> Int { v?[k]?.intValue ?? 0 }
            return ServerStats(
                users: n("users"), pending: n("pending"), banned: n("banned"), boards: n("boards"), orgs: n("orgs"), storageBytes: v?["storageBytes"]?.doubleValue ?? 0,
                databaseBytes: v?["databaseBytes"]?.doubleValue ?? 0, liveConnections: n("liveConnections"))
        }
        func overview(_ v: JSONValue?) -> AdminOverview? { v?.isNull == false ? AdminOverview(settings: settings(v?["settings"]), stats: stats(v?["stats"])) : nil }
        for c in try Fixtures.json("account-admin")["changes"]?.arrayValue ?? [] {
            let state = AdminModel.State(users: c["state"]?["users"]?.arrayValue?.map(person), overview: overview(c["state"]?["overview"]))
            let change: AdminModel.Change =
                switch text(c["change"]?["kind"]) {
                case "user": .user(person(c["change"]!["user"]!))
                case "removed": .removed(userId: text(c["change"]?["userId"]))
                default: .settings(settings(c["change"]?["settings"]))
                }
            let next = AdminModel.reduce(state, change)
            same(next.users.map { .array($0.map { JSONValue([$0.id, $0.status.rawValue]) }) } ?? .null, c["users"], "users")
            XCTAssertEqual(next.overview, overview(c["overview"]))
        }
    }

    func testAdminWords() throws {
        let f = try Fixtures.json("account-admin")
        for c in f["wholes"]?.arrayValue ?? [] {
            let got: JSONValue =
                switch AdminModel.parseWholeNumber(text(c.arrayValue![0])) {
                case .value(let v): ["kind": "value", "value": JSONValue(v)]
                case .invalid(let reason): ["kind": "invalid", "reason": .string(reason)]
                }
            same(got, c.arrayValue![1], c.arrayValue![0].jsonString())
        }
        for c in f["refusals"]?.arrayValue ?? [] {
            let r = c.arrayValue!
            same(JSONValue(AdminModel.refusalText(text(r[0]), PersonAction(rawValue: text(r[1]))!, "Ada")), r[2], "refusal \(r)")
        }
        for c in f["audit"]?.arrayValue ?? [] {
            let e = c.arrayValue![0]
            let entry = AuditEntry(at: 1, actor: text(e["actor"]), action: text(e["action"]), target: text(e["target"]), detail: text(e["detail"]))
            let line = AdminModel.auditLine(entry) { ["ada": "Ada", "bob": "Bob"][$0] ?? $0 }
            same(["kind": .string(line.kind.rawValue), "text": .string(line.text)], c.arrayValue![1], e.jsonString())
        }
        let all = f["summaries"]?.arrayValue ?? [], first = settings(all.first?.arrayValue?[0])
        for c in all {
            let s = settings(c.arrayValue![0])
            XCTAssertEqual(AdminModel.settingsSummary(s), text(c.arrayValue![1]))
            same(AdminModel.settingsPatch(first, s)?.json ?? .null, c.arrayValue![2], "patch")
        }
        let zone = TimeZone(identifier: "Europe/Berlin")!
        for c in f["when"]?.arrayValue ?? [] {
            let r = c.arrayValue!
            for (i, id) in ["en_GB", "en_US", "de_DE"].enumerated() {
                let got = AdminModel.formatWhen(r[0].doubleValue!, r[1].doubleValue!, locale: Locale(identifier: id), timeZone: zone)
                // macOS writes a narrow space before AM and PM; V8 turns it into a plain one.
                XCTAssertEqual(got.replacingOccurrences(of: "\u{202F}", with: " "), text(r[2 + i]))
            }
        }
    }
}
