import Foundation
import XCTest
@testable import QuickWB

/// Tools/golden/net.gen.mjs: every call of the web app's client, its request and what it makes of good and broken answers.
final class NetGoldenTests: XCTestCase {
    private func limits(_ d: Double?, _ w: Double?, _ m: Double?) -> SpendLimits { SpendLimits(dailyCents: d, weeklyCents: w, monthlyCents: m) }

    private func call(_ api: Api, _ name: String, _ args: [JSONValue]) async throws -> Any? {
        func s(_ i: Int) -> String { args[i].stringValue ?? "" }
        let bytes = Data("bytes".utf8)
        let key = "0123456789abcdef0123456789abcdef"
        switch name {
        case "session":
            let info = try await api.session()
            var o = NetTest.json(info).objectValue ?? [:]
            o["app"] = "quickwb"
            return JSONValue.object(o)
        case "register", "registerPending":
            let r = try await api.register(Credentials(username: "bob", password: name == "register" ? "pä\"ss" : "pw"))
            if case .user(let u) = r { return u }
            XCTAssertTrue(r.isPending)
            return ["pending": true] as JSONValue
        case "login": return try await api.login(Credentials(username: "bob", password: "pw"))
        case "logout": try await api.logout()
        case "changePassword": try await api.changePassword(PasswordChange(currentPassword: "old", newPassword: "new"))
        case "deleteAccount": try await api.deleteAccount("pw")
        case "getSettings": return try await api.getSettings()
        case "putSettings": try await api.putSettings(AccountSettings(apiKey: "k", model: "m", effort: "low", keySource: "own", annotate: false))
        case "listBoards": return try await api.listBoards()
        case "createBoard": return try await api.createBoard(s(0), args.count > 1 ? s(1) : nil)
        case "getBoard": return try await api.getBoard(s(0))
        case "saveBoard": return try await api.saveBoard(s(0), "{\"version\":3}")
        case "renameBoard": return try await api.renameBoard(s(0), s(1))
        case "deleteBoard": try await api.deleteBoard(s(0))
        case "saveView": try await api.saveView(s(0), BoardView(camera: ["x": 1], prefs: nil, theme: "dark"))
        case "putAsset": try await api.putAsset(s(0), s(1), Asset(id: s(1), data: bytes, mime: s(3), name: s(2)))
        case "profileGet": return try await api.profile.get()
        case "profileUpdate": return try await api.profile.update(displayName: s(0))
        case "setAvatar": return try await api.profile.setAvatar(Data("png".utf8), s(0))
        case "removeAvatar": return try await api.profile.removeAvatar()
        case "lookupUser": return try await api.lookupUser(s(0))
        case "adminOverview": return try await api.admin.overview()
        case "adminUpdateSettings": return try await api.admin.updateSettings(ServerSettingsPatch(signup: .closed, maxUsers: 7))
        case "adminUsers": return try await api.admin.users()
        case "adminApprove": return try await api.admin.approve(s(0))
        case "adminDeny": try await api.admin.deny(s(0))
        case "adminBan": return try await api.admin.ban(s(0), args.count > 1 ? s(1) : nil)
        case "adminUnban": return try await api.admin.unban(s(0))
        case "adminSetRole": return try await api.admin.setRole(s(0), UserRole(rawValue: s(1))!)
        case "adminSetQuota": return try await api.admin.setQuota(s(0), args[1].doubleValue)
        case "adminSignOut": try await api.admin.signOut(s(0))
        case "adminDeleteUser": try await api.admin.deleteUser(s(0))
        case "adminAudit": return try await api.admin.audit()
        case "sharingGet": return try await api.sharing.get(s(0))
        case "sharingInvite": return try await api.sharing.invite(s(0), s(1), ShareRole(rawValue: s(2))!)
        case "sharingSetRole": return try await api.sharing.setRole(s(0), s(1), ShareRole(rawValue: s(2))!)
        case "sharingRemove": try await api.sharing.remove(s(0), s(1))
        case "sharingCreateLink": return try await api.sharing.createLink(s(0), ShareRole(rawValue: s(1))!)
        case "sharingDeleteLink": try await api.sharing.deleteLink(s(0), s(1), keepMembers: args[2].boolValue!)
        case "sharingSetOrg": return try await api.sharing.setOrg(s(0), args[1].stringValue)
        case "sharingSetAccess": try await api.sharing.setAccess(s(0), s(1), MemberAccess(rawValue: s(2))!)
        case "sharingLinkInfo": return try await api.sharing.linkInfo(s(0))
        case "sharingJoin": return try await api.sharing.join(s(0))
        case "orgsList": return try await api.orgs.list()
        case "orgsCreate": return try await api.orgs.create(s(0))
        case "orgsGet": return try await api.orgs.get(s(0))
        case "orgsUpdateName": return try await api.orgs.update(s(0), name: s(1))
        case "orgsUpdatePolicy":
            return try await api.orgs.update(s(0), policy: OrgPolicy(defaultAccess: .noAccess, membersCreateBoards: true, outsideSharing: false, ai: [.solve: false]))
        case "orgsRemove": try await api.orgs.remove(s(0))
        case "orgsInvite": return try await api.orgs.invite(s(0), s(1), OrgRole(rawValue: s(2))!)
        case "orgsAccept": return try await api.orgs.accept(s(0))
        case "orgsDecline": try await api.orgs.decline(s(0))
        case "orgsUpdateMember": return try await api.orgs.updateMember(s(0), s(1), OrgMemberChange(access: .noAccess, ai: [.figures: false]))
        case "orgsRemoveMember": try await api.orgs.removeMember(s(0), s(1))
        case "keysList":
            let (keys, pool) = try await api.keys.list(s(0))
            return ["keys": NetTest.json(keys), "pool": NetTest.json(pool)] as JSONValue
        case "keysAdd": return try await api.keys.add(s(0), label: "Lab", apiKey: "sk", limits: limits(1, 2, nil))
        case "keysUpdate": return try await api.keys.update(s(0), s(1), label: "x", enabled: false)
        case "keysRemove": try await api.keys.remove(s(0), s(1))
        case "keysGrants": return try await api.keys.grants(s(0), s(1))
        case "keysSetGrant": return try await api.keys.setGrant(s(0), s(1), s(2), enabled: false, limits: nil)
        case "keysPool": return try await api.keys.pool(s(0))
        case "tokensList": return try await api.tokens.list()
        case "tokensCreate": return try await api.tokens.create(s(0), TokenScope(rawValue: s(1))!)
        case "tokensRemove": try await api.tokens.remove(s(0))
        case "appsList": return try await api.connectedApps.list()
        case "appsRemove": try await api.connectedApps.remove(s(0))
        case "sendOps":
            let ops: [LiveOp] = [
                .put(el: ["id": "a", "type": "rect", "x": 1.5], after: .bottom), .put(el: ["id": "b", "type": "new", "foo": [1, nil]], after: .above("a")),
                .put(el: ["id": "c", "type": "rect"], after: .top), .set(id: "a", props: ["x": 2, "style": ["fill": "ink"]], unset: ["widths"]),
                .set(id: "a", props: [:], unset: nil), .del(id: "b"), .move(id: "a", after: .above("c")), .move(id: "a", after: .bottom), .move(id: "c", after: .top),
            ]
            return try await api.live.sendOps(s(0), LiveBatch(id: "x1", peer: "p1", epoch: "e", ops: ops, assetIds: ["i1"]), key)
        case "sendPresence":
            try await api.live.sendPresence(s(0), LivePresence(peer: "p1", cursor: Point(1.5, -2), selection: (0..<205).map { "e\($0)" }), key)
        default: XCTFail("unknown call \(name)")
        }
        return nil
    }

    private func outcome(_ name: String, _ args: [JSONValue], _ answer: FakeTransport.Answer?) async -> (JSONValue, URLRequest?) {
        let transport = FakeTransport { _ in
            guard let answer else { throw URLError(.notConnectedToInternet) }
            return answer
        }
        let api = Api(base: NetTest.base, transport: transport, linkToken: "tok_1")
        do {
            let value = try await call(api, name, args)
            return (["ok": value.map { NetTest.json($0) } ?? nil], transport.requests.first)
        } catch let e as ApiFailure {
            let fail: JSONValue = [
                "status": JSONValue(e.status), "code": .string(e.code), "message": .string(e.message),
                "version": e.version.map { JSONValue($0) } ?? nil, "text": .string(Api.errorText(e)), "transient": .bool(Api.isTransient(e)),
            ]
            return (["fail": fail], transport.requests.first)
        } catch {
            return (.string("threw \(error)"), nil)
        }
    }

    private func patched(_ v: JSONValue, _ path: ArraySlice<JSONValue>, _ value: JSONValue?) -> JSONValue {
        guard let k = path.first else { return value ?? .null }
        let rest = path.dropFirst()
        switch v {
        case .array(var a):
            let i = k.intValue!
            if rest.isEmpty, value == nil { a.remove(at: i) } else { a[i] = patched(a[i], rest, value) }
            return .array(a)
        case .object(var o):
            let key = k.stringValue!
            // Not `= nil`: that would be JSON null.
            if rest.isEmpty, value == nil { o.removeValue(forKey: key) } else { o[key] = patched(o[key]!, rest, value) }
            return .object(o)
        default: return v
        }
    }

    func testEveryCallSendsTheSameRequest() async throws {
        for op in try Fixtures.json("net-api")["ops"]!.arrayValue! {
            let name = op["name"]!.stringValue!
            let status = op["status"]!.intValue!
            let body = op["answer"]!.isNull ? FakeTransport.Answer.empty(status) : .json(op["answer"]!, status)
            let (result, request) = await outcome(name, op["args"]!.arrayValue!, body)
            XCTAssertEqual(result.withoutNulls, op["result"]!.withoutNulls, name)
            let r = try XCTUnwrap(request, name)
            let want = op["request"]!
            XCTAssertEqual(r.httpMethod, want["method"]?.stringValue, name)
            XCTAssertEqual(r.url?.absoluteString, want["url"]?.stringValue, name)
            XCTAssertEqual(r.cachePolicy, .reloadIgnoringLocalCacheData)
            var headers: [String: JSONValue] = [:]
            for (k, v) in r.allHTTPHeaderFields ?? [:] { headers[k.lowercased()] = .string(v) }
            XCTAssertEqual(headers, want["headers"]?.objectValue, name)
            if let text = want["body"]?.stringValue {
                let sent = String(decoding: r.httpBody ?? Data(), as: UTF8.self)
                if let a = try? JSONValue(parsing: text) { XCTAssertEqual(r.json, a, name) } else { XCTAssertEqual(sent, text, name) }
            } else {
                XCTAssertNil(r.httpBody, name)
            }
        }
    }

    func testBrokenAnswersAreReadTheSame() async throws {
        let f = try Fixtures.json("net-api")
        let ops = f["ops"]!.arrayValue!
        var checked = 0
        for c in f["cases"]!.arrayValue! {
            let op = ops[c["op"]!.intValue!]
            let answer: FakeTransport.Answer
            if let status = c["status"]?.intValue {
                answer = c["text"]?.stringValue.map { .text($0, status) } ?? .empty(status)
            } else {
                let value: JSONValue? = c["gone"] == nil ? c["value"] : Optional.none
                answer = .json(patched(op["answer"]!, c["path"]!.arrayValue![...], value), op["status"]!.intValue!)
            }
            let (result, _) = await outcome(op["name"]!.stringValue!, op["args"]!.arrayValue!, answer)
            let want = (c["same"] == true ? op["result"]! : c["result"]!).withoutNulls
            if result.withoutNulls != want {
                XCTFail("\(op["name"]!.stringValue!) \(c.jsonString().prefix(300))\n got \(result.withoutNulls.jsonString().prefix(600))\nwant \(want.jsonString().prefix(600))")
            }
            checked += 1
        }
        XCTAssertGreaterThan(checked, 2000)
        let (offline, _) = await outcome("session", [], nil)
        XCTAssertEqual(offline.withoutNulls, f["offline"]!.withoutNulls)
    }

    func testPureFunctionsAndErrorTexts() throws {
        let f = try Fixtures.json("net-api")
        for p in f["pure"]!.arrayValue! {
            let text = p["text"]!.stringValue!
            XCTAssertEqual(Wire.plainName(text), p["plain"]!.stringValue!)
            XCTAssertEqual(Wire.seg(text), p["seg"]!.stringValue!)
            XCTAssertEqual(Wire.safeMime(text), p["mime"]!.stringValue!, text)
        }
        for t in f["texts"]!.arrayValue! {
            let a = t.arrayValue!.map { $0.stringValue! }
            XCTAssertEqual(Api.errorText(ApiFailure(400, a[0], a[1])), a[2], a[0])
        }
        XCTAssertEqual(Api.errorText(URLError(.timedOut)), "Something went wrong.")
    }

    func testLiveEventsAreReadTheSame() throws {
        for e in try Fixtures.json("net-live")["events"]!.arrayValue! {
            let frame = SseFrame(event: e["event"]!.stringValue!, data: e["data"]!.stringValue!)
            let got: JSONValue
            switch LiveEvents.toLiveEvent(frame) {
            case .broken: got = "broken"
            case .skip: got = "skip"
            case .event(let event): got = NetTest.event(event)
            }
            // Exactly, nulls included: `after: null` is not `after` absent.
            XCTAssertEqual(got, e["out"]!, frame.data)
        }
    }

    func testEventStreamsGiveTheSameFramesHoweverTheyAreSplit() throws {
        var random = SystemRandomNumberGenerator()
        for s in try Fixtures.json("net-live")["streams"]!.arrayValue! {
            let bytes = Data(base64Encoded: s["bytes"]!.stringValue!)!
            let want = s["frames"]!.arrayValue!.map { SseFrame(event: $0.arrayValue![0].stringValue!, data: $0.arrayValue![1].stringValue!) }
            for most in [bytes.count, 1, 2, 3, 9, 30] {
                var parser = SseParser()
                var frames: [SseFrame] = []
                var i = 0
                while i < bytes.count {
                    let n = most <= 2 || most == bytes.count ? most : Int.random(in: 1...most, using: &random)
                    try parser.push(bytes.subdata(in: i..<min(bytes.count, i + n))) { frames.append($0) }
                    i += n
                }
                parser.end()
                // Element by element in UTF-8: Swift's == calls some different strings equal.
                XCTAssertEqual(frames.map { Array($0.data.utf8) }, want.map { Array($0.data.utf8) }, "\(bytes.base64EncodedString()) by \(most)")
                XCTAssertEqual(frames.map { Array($0.event.utf8) }, want.map { Array($0.event.utf8) })
            }
        }
    }
}
