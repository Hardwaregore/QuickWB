import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import QuickWB

/// The client against the real server. Skipped unless QUICKWB_TEST_SERVER holds the url of a throwaway one:
///   node Tools/server/start.mjs     (prints it)
@MainActor
final class NetServerTests: XCTestCase {
    private var transports: [URLSessionTransport] = []
    private var base: URL!

    override func setUp() async throws {
        guard let text = ProcessInfo.processInfo.environment["QUICKWB_TEST_SERVER"], let url = URL(string: text) else {
            throw XCTSkip("QUICKWB_TEST_SERVER is not set")
        }
        base = url
    }

    override func tearDown() async throws {
        transports.forEach { $0.invalidate() }
        transports = []
    }

    // MARK: Helpers

    private static let password = "correct horse battery"
    private static let ids = Counter()
    private static let run = String(UInt32.random(in: 0 ... .max), radix: 36)

    /// Each client has cookies of its own, and an address of its own for the server's limits on registering.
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

    private func client(link: String? = nil) -> (Api, URLSessionTransport) {
        let t = URLSessionTransport.inMemory()
        transports.append(t)
        return (Api(base: base, transport: Elsewhere(inner: t), linkToken: link), t)
    }

    private func register(_ name: String) async throws -> (Api, User) {
        let (api, _) = client()
        let r = try await api.register(Credentials(username: "\(name)_\(Self.run)_\(Self.ids.next())", password: Self.password))
        guard case .user(let user) = r else { throw ApiFailure(0, "test", "waiting for approval") }
        return (api, user)
    }

    private func fails(_ code: String, _ status: Int, line: UInt = #line, _ work: () async throws -> Any) async {
        do {
            _ = try await work()
            XCTFail("it went through", line: line)
        } catch {
            XCTAssertEqual((error as? ApiFailure)?.code, code, "\(error)", line: line)
            XCTAssertEqual((error as? ApiFailure)?.status, status, "\(error)", line: line)
        }
    }

    private func rect(_ id: String, _ x: Double = 0) -> JSONObject {
        [
            "id": .string(id), "type": "rect", "x": .number(x), "y": 1.25, "width": 100, "height": 50,
            "style": ["stroke": "ink", "fill": "transparent", "strokeWidth": 2, "opacity": 1], "later": ["kept": [1, nil, "日本 é"]],
        ]
    }

    private func document(_ elements: [JSONObject]) -> BoardData {
        BoardData(
            document: ["elements": .array(elements.map(JSONValue.object)), "camera": ["x": 1, "y": -2, "zoom": 0.5]], prefs: ["grid": "dots"], theme: "dark")
    }

    private func elements(_ r: BoardRecord) -> [String] {
        (r.data?.document["elements"]?.arrayValue ?? []).compactMap { $0["id"]?.stringValue }
    }

    private func png(_ side: Int) -> Data {
        let c = CGContext(
            data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        c.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.9, alpha: 1))
        c.fill(CGRect(x: 0, y: 0, width: side, height: side))
        let out = NSMutableData()
        let d = CGImageDestinationCreateWithData(out, "public.png" as CFString, 1, nil)!
        CGImageDestinationAddImage(d, c.makeImage()!, nil)
        CGImageDestinationFinalize(d)
        return out as Data
    }

    /// A shared board of `owner` that `other` may edit.
    private func shared(_ owner: Api, with other: User) async throws -> BoardMeta {
        let meta = try await owner.createBoard("Shared \(Self.ids.next())")
        _ = try await owner.sharing.invite(meta.id, other.username, .editor)
        return meta
    }

    private func join(_ api: Api, _ boardId: String, _ peer: String, epoch: String = "", seq: Int = 0, key: String? = nil) async throws -> LiveRecorder {
        let r = LiveRecorder(api.live, boardId, peer: peer, epoch: epoch, seq: seq, key: key)
        await r.wait(1)
        _ = try XCTUnwrap(r.hello, "\(r.closes)")
        return r
    }

    // MARK: Accounts

    func testRegisterLoginSessionLogout() async throws {
        let (api, cookies) = client()
        guard case .server(let before) = await api.probeSession(5000) else { return XCTFail("no server") }
        XCTAssertNil(before.user)
        XCTAssertTrue(before.signupAllowed)
        XCTAssertFalse(cookies.hasSession(for: base))
        await fails("unauthenticated", 401) { try await api.listBoards() }

        let name = "mac_\(Self.run)"
        let c = Credentials(username: name, password: Self.password)
        let made = try await api.register(c)
        guard case .user(let user) = made else { return XCTFail("pending") }
        XCTAssertEqual(user.username, name)
        XCTAssertTrue(cookies.hasSession(for: base))
        var session = try await api.session()
        XCTAssertEqual(session.user, user)
        await fails("username_taken", 409) { try await self.client().0.register(c) }

        // Another Mac.
        let (second, _) = client()
        await fails("bad_credentials", 401) { try await second.login(Credentials(username: name, password: "wrong password")) }
        let again = try await second.login(c)
        XCTAssertEqual(again, user)

        try await api.changePassword(PasswordChange(currentPassword: Self.password, newPassword: "another long password"))
        await fails("unauthenticated", 401) { try await second.listBoards() }
        session = try await api.session()
        XCTAssertEqual(session.user, user, "this session goes on")
        try await api.logout()
        session = try await api.session()
        XCTAssertNil(session.user)
        XCTAssertFalse(cookies.hasSession(for: base), "the server took its cookie back")

        _ = try await api.login(Credentials(username: name, password: "another long password"))
        cookies.clearSession(for: base)
        await fails("unauthenticated", 401) { try await api.listBoards() }
        _ = try await api.login(Credentials(username: name, password: "another long password"))
        try await api.deleteAccount("another long password")
        await fails("bad_credentials", 401) { try await api.login(Credentials(username: name, password: "another long password")) }
    }

    func testSettingsAndProfile() async throws {
        let (api, user) = try await register("ann")
        let none = try await api.getSettings()
        XCTAssertNil(none)
        // Not a key: this only checks that what is stored comes back.
        let s = AccountSettings(apiKey: "", model: "claude-opus-4-6", effort: "low", showWork: false, instructions: "Kurz, é.\nBitte", keySource: "own", annotate: false)
        try await api.putSettings(s)
        let back = try await api.getSettings()
        XCTAssertEqual(back, s)

        var p = try await api.profile.get()
        XCTAssertEqual(p.user, user)
        XCTAssertEqual(p.boards, 0)
        XCTAssertGreaterThan(p.quotaBytes, 0)
        let named = try await api.profile.update(displayName: "Änn 🦊")
        XCTAssertEqual(named.displayName, "Änn 🦊")
        XCTAssertNil(api.avatarUrl(named))

        let picture = png(256)
        let withPicture = try await api.profile.setAvatar(picture, "image/png")
        XCTAssertGreaterThan(withPicture.avatar, 0)
        let url = try XCTUnwrap(api.avatarUrl(withPicture))
        let (bytes, head) = try await api.wire.transport.data(for: URLRequest(url: url))
        XCTAssertEqual(head.statusCode, 200)
        XCTAssertEqual(head.value(forHTTPHeaderField: "content-type"), "image/png")
        XCTAssertEqual(bytes, picture)
        await fails("invalid", 400) { try await api.profile.setAvatar(Data("GIF89a".utf8), "image/gif") }
        let without = try await api.profile.removeAvatar()
        XCTAssertEqual(without.avatar, 0)
        p = try await api.profile.get()
        XCTAssertEqual(p.user, without)

        let (other, _) = try await register("bea")
        let found = try await other.lookupUser(user.username)
        XCTAssertEqual(found, PublicUser(id: user.id, username: user.username, displayName: "Änn 🦊", avatar: 0))
        await fails("user_not_found", 404) { try await other.lookupUser("nobody_\(Self.run)") }
    }

    // MARK: Boards

    func testBoardsAndAssets() async throws {
        let (api, _) = try await register("carl")
        var meta = try await api.createBoard("Notes")
        XCTAssertEqual(meta.version, 0)
        XCTAssertEqual(meta.access, BoardAccessInfo(role: .owner, manage: true, via: .owner))
        var record = try await api.getBoard(meta.id)
        XCTAssertNil(record.data)
        XCTAssertNil(record.live)

        let data = document([rect("a"), rect("b", 1.0 / 3)])
        let saved = try await api.saveBoard(meta.id, BoardSave(version: 0, data: data, assetIds: ["img1"]).json.data())
        XCTAssertEqual(saved.version, 1)
        XCTAssertEqual(saved.missingAssets, ["img1"])
        let file = Data((0..<300_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        try await api.putAsset(meta.id, "img1", Asset(id: "img1", data: file, mime: "application/octet-stream", name: "Übung 1 / α.bin"))
        record = try await api.getBoard(meta.id)
        XCTAssertEqual(record.data, data, "everything comes back as it was, unknown fields too")
        XCTAssertEqual(record.assets, [AssetMeta(id: "img1", name: "Übung 1 / α.bin", mime: "application/octet-stream", size: 300_000)])
        let got = try await api.getAsset(meta.id, "img1")
        XCTAssertEqual(got, file)
        await fails("not_found", 404) { try await api.getAsset(meta.id, "img2") }

        // Saved from an old version: refused, with the one there is.
        do {
            _ = try await api.saveBoard(meta.id, BoardSave(version: 0, data: data, assetIds: []).json.data())
            XCTFail("saved")
        } catch let e as ApiFailure { XCTAssertEqual([e.code, "\(e.status)", "\(e.version ?? -1)"], ["conflict", "409", "1"]) }

        meta = try await api.renameBoard(meta.id, "Notes, tidied")
        let list = try await api.listBoards()
        XCTAssertEqual(list.map(\.name), ["Notes, tidied"])
        XCTAssertFalse(list[0].withOthers)
        // Nobody else's business.
        let (other, _) = try await register("dora")
        await fails("not_found", 404) { try await other.getBoard(meta.id) }
        try await api.deleteBoard(meta.id)
        await fails("not_found", 404) { try await api.getBoard(meta.id) }
    }

    func testALargeBoardAndALargeFile() async throws {
        let (api, _) = try await register("emil")
        let meta = try await api.createBoard("Big")
        let many: [JSONObject] = (0..<40_000).map { i in
            var r = rect("e\(i)", Double(i) * 1.1)
            r["note"] = .string(String(repeating: "x", count: 200))
            return r
        }
        let data = document(many)
        let body = BoardSave(version: 0, data: data, assetIds: ["f"]).json.data()
        XCTAssertGreaterThan(body.count, 15 << 20)
        let start = ContinuousClock.now
        _ = try await api.saveBoard(meta.id, body)
        let record = try await api.getBoard(meta.id)
        XCTAssertEqual(record.data, data)
        let file = Data((0..<(20 << 20)).map { UInt8(truncatingIfNeeded: $0 >> 7) })
        try await api.putAsset(meta.id, "f", Asset(id: "f", data: file, mime: "video/mp4", name: "f.mp4"))
        let got = try await api.getAsset(meta.id, "f")
        XCTAssertEqual(got, file)
        print("large board (\(body.count >> 20) MB) and file (20 MB), there and back: \(ContinuousClock.now - start)")
    }

    // MARK: Sharing

    func testSharingWithPeopleAndLinks() async throws {
        let (owner, ownerUser) = try await register("fay")
        let (other, otherUser) = try await register("gus")
        let meta = try await owner.createBoard("Plan")
        await fails("user_not_found", 404) { try await owner.sharing.invite(meta.id, "nobody_\(Self.run)", .viewer) }
        let member = try await owner.sharing.invite(meta.id, otherUser.username, .viewer)
        XCTAssertEqual(member.user.id, otherUser.id)
        await fails("already_member", 409) { try await owner.sharing.invite(meta.id, otherUser.username, .viewer) }

        var theirs = try await other.listBoards()
        XCTAssertEqual(theirs.map(\.access), [BoardAccessInfo(role: .viewer, manage: false, via: .member)])
        XCTAssertEqual(theirs[0].owner.id, ownerUser.id)
        XCTAssertTrue(theirs[0].shared && theirs[0].withOthers)
        // Its owner does not save it any more either.
        await fails("shared", 409) { try await owner.saveBoard(meta.id, BoardSave(version: 0, data: self.document([]), assetIds: []).json.data()) }
        await fails("read_only", 403) { try await other.renameBoard(meta.id, "Mine") }
        let view = BoardView(camera: ["x": 5, "y": 6, "zoom": 2], prefs: ["grid": "none"], theme: "light")
        try await other.saveView(meta.id, view)
        let record = try await other.getBoard(meta.id)
        XCTAssertEqual(record.view, view)
        XCTAssertNotNil(record.live)

        _ = try await owner.sharing.setRole(meta.id, otherUser.id, .editor)
        let link = try await owner.sharing.createLink(meta.id, .viewer)
        XCTAssertEqual(owner.sharing.linkUrl(link.token), base.absoluteString + "#s/\(link.token)")
        var sharing = try await owner.sharing.get(meta.id)
        XCTAssertEqual(sharing.members.map(\.role), [.editor])
        XCTAssertEqual(sharing.links, [link])

        // A guest: no account, only the link.
        let (guest, _) = client(link: link.token)
        let info = try await guest.sharing.linkInfo(link.token)
        XCTAssertEqual(info.boardId, meta.id)
        XCTAssertEqual(info.role, .viewer)
        XCTAssertEqual(link.openedAt, 0)
        let opened = try await owner.sharing.get(meta.id).links.first?.openedAt
        XCTAssertGreaterThan(opened ?? 0, 0, "the owner sees that the link was opened")
        XCTAssertEqual(info.boardName, "Plan")
        let seen = try await guest.getBoard(meta.id)
        XCTAssertEqual(seen.meta.access, BoardAccessInfo(role: .viewer, manage: false, via: .link))
        await fails("unauthenticated", 401) { try await guest.sharing.join(link.token) }

        // Someone with an account joins by it, and loses the board with the link.
        let (third, _) = try await register("hal")
        let joined = try await third.sharing.join(link.token)
        XCTAssertEqual(joined.access.via, .member)
        try await owner.sharing.deleteLink(meta.id, link.id)
        theirs = try await third.listBoards()
        XCTAssertEqual(theirs, [])
        await fails("not_found", 404) { try await guest.getBoard(meta.id) }
        await fails("not_found", 404) { try await guest.sharing.linkInfo(link.token) }
        try await other.sharing.remove(meta.id, otherUser.id)
        sharing = try await owner.sharing.get(meta.id)
        XCTAssertEqual(sharing.members, [])
    }

    func testOrganizationsAndTokens() async throws {
        let (owner, user) = try await register("ida")
        let (other, otherUser) = try await register("jan")
        let org = try await owner.orgs.create("Lab")
        XCTAssertEqual(org.role, .owner)
        _ = try await owner.orgs.invite(org.id, otherUser.username, .member)
        let invited = try await other.orgs.list()
        XCTAssertEqual(invited.map(\.status), [.invited])
        _ = try await other.orgs.accept(org.id)
        let board = try await owner.createBoard("Org board", org.id)
        XCTAssertEqual(board.org, OrgRef(id: org.id, name: "Lab"))
        let detail = try await owner.orgs.get(org.id)
        XCTAssertEqual(Set(detail.members.map(\.user.id)), [user.id, otherUser.id])
        let updated = try await owner.orgs.update(org.id, name: "Lab 2")
        XCTAssertEqual(updated.org.name, "Lab 2")
        let keys = try await owner.keys.list(org.id)
        XCTAssertEqual(keys.0, [])

        let token = try await owner.tokens.create("agent", .read)
        XCTAssertTrue(token.secret.hasPrefix(Contract.tokenPrefix))
        var tokens = try await owner.tokens.list()
        XCTAssertEqual(tokens.map(\.id), [token.token.id])
        try await owner.tokens.remove(token.token.id)
        tokens = try await owner.tokens.list()
        XCTAssertEqual(tokens, [])
        let apps = try await owner.connectedApps.list()
        XCTAssertEqual(apps, [])
        if user.role != .admin { await fails("forbidden", 403) { try await owner.admin.overview() } }
    }

    // MARK: Live

    func testTwoClientsEditTheSameBoard() async throws {
        let (alice, _) = try await register("alice")
        let (bob, bobUser) = try await register("bob")
        _ = try await bob.profile.update(displayName: "Bob B.")
        let board = try await shared(alice, with: bobUser)
        let start = try await alice.getBoard(board.id)
        let live = try XCTUnwrap(start.live)

        let a = try await join(alice, board.id, "peer-a", epoch: live.epoch, seq: live.seq)
        let ha = a.hello!
        XCTAssertFalse(ha.resync)
        XCTAssertTrue(Contract.isLiveKey(ha.key))
        let b = try await join(bob, board.id, "peer-b", epoch: live.epoch, seq: live.seq)
        let hb = b.hello!
        XCTAssertEqual(hb.peers.map(\.peer), ["peer-a"])
        XCTAssertEqual(hb.you.name, "Bob B.")
        XCTAssertNotEqual(hb.you.color, ha.you.color)
        await a.wait { $0.events.contains(.join(peer: hb.you)) }

        // Alice draws, with a picture: Bob sees it, she gets the ack in its place of the order.
        let one = LiveBatch(id: "one", peer: "peer-a", epoch: ha.epoch, ops: [.put(el: rect("r1"), after: .top), .put(el: rect("r0"), after: .bottom)], assetIds: ["pic"])
        let ack = try await alice.live.sendOps(board.id, one, ha.key)
        XCTAssertEqual(ack, LiveAck(seq: ha.seq + 1, missingAssets: ["pic"]))
        await b.wait { $0.events.contains { if case .ops = $0 { true } else { false } } }
        XCTAssertEqual(b.events.last, .ops(seq: ack.seq, from: "peer-a", ops: one.ops))
        await a.wait { $0.events.contains(.ack(seq: ack.seq, batch: "one", ignored: [])) }
        // The same batch again (its answer was lost): the same answer, and nothing happens twice.
        let repeated = try await alice.live.sendOps(board.id, one, ha.key)
        XCTAssertEqual(repeated, ack)

        let pic = Data("picture".utf8)
        try await alice.putAsset(board.id, "pic", Asset(id: "pic", data: pic, mime: "image/png", name: "p.png"))
        await b.wait { $0.events.contains(.asset(id: "pic")) }
        let fetched = try await bob.getAsset(board.id, "pic")
        XCTAssertEqual(fetched, pic)

        // Bob changes one thing and names one that is gone.
        let two = LiveBatch(
            id: "two", peer: "peer-b", epoch: hb.epoch,
            ops: [.set(id: "r1", props: ["x": 0.1], unset: ["later"]), .set(id: "gone", props: ["x": 1], unset: nil), .move(id: "r1", after: .bottom)])
        let bobs = try await bob.live.sendOps(board.id, two, hb.key)
        XCTAssertEqual(bobs, LiveAck(seq: ack.seq + 1, ignored: ["gone"]))
        await a.wait { $0.events.contains(.ops(seq: bobs.seq, from: "peer-b", ops: two.ops)) }

        try await bob.live.sendPresence(board.id, LivePresence(peer: "peer-b", cursor: Point(3.5, -4), selection: ["r1"]), hb.key)
        await a.wait { $0.events.contains(.presence(peer: "peer-b", cursor: Point(3.5, -4), selection: ["r1"])) }
        _ = try await alice.renameBoard(board.id, "New name")
        await b.wait { $0.events.contains(.meta(name: "New name")) }
        // The room saves by itself.
        await a.wait { $0.events.contains(.saved(seq: bobs.seq)) }
        XCTAssertTrue(a.events.contains(.saved(seq: bobs.seq)))
        let stored = try await bob.getBoard(board.id)
        XCTAssertEqual(elements(stored), ["r1", "r0"])
        XCTAssertEqual(stored.data?.document["elements"]?.arrayValue?[0]["x"], 0.1)
        XCTAssertNil(stored.data?.document["elements"]?.arrayValue?[0]["later"])
        XCTAssertEqual(stored.live, LiveInfo(epoch: ha.epoch, seq: bobs.seq))

        // Someone else cannot post as Alice, nor with a wrong key.
        let forged = LiveBatch(id: "x", peer: "peer-a", epoch: ha.epoch, ops: [.del(id: "r1")])
        await fails("unknown_peer", 409) { try await bob.live.sendOps(board.id, forged, ha.key) }
        await fails("peer_taken", 409) { try await alice.live.sendOps(board.id, forged, String(repeating: "0", count: 32)) }
        await fails("stale_epoch", 409) { try await alice.live.sendOps(board.id, LiveBatch(id: "y", peer: "peer-a", epoch: "old", ops: [.del(id: "r1")]), ha.key) }

        // Bob's connection drops, Alice draws on, Bob catches up from where he was.
        b.conn.close()
        let closed = await b.conn.closed
        XCTAssertEqual(closed, .aborted)
        await a.wait { $0.events.contains(.leave(peer: "peer-b")) }
        let three = LiveBatch(id: "three", peer: "peer-a", epoch: ha.epoch, ops: [.del(id: "r0")])
        let last = try await alice.live.sendOps(board.id, three, ha.key)
        let back = try await join(bob, board.id, "peer-b", epoch: hb.epoch, seq: bobs.seq, key: hb.key)
        await back.wait(2)
        XCTAssertEqual(back.hello?.resync, false)
        XCTAssertEqual(back.hello?.key, hb.key)
        XCTAssertEqual(back.events.dropFirst().first, .ops(seq: last.seq, from: "peer-a", ops: three.ops))

        // The board goes: both are told.
        try await alice.deleteBoard(board.id)
        let ends = await (a.conn.closed, back.conn.closed)
        XCTAssertEqual(ends.0, .ended)
        XCTAssertEqual(ends.1, .ended)
        XCTAssertTrue(back.events.contains(.access(change: .gone)), "\(back.events)")
    }

    /// The server takes an element of any depth and passes it on; no client may stumble over it, live or opening the board.
    func testAVeryDeepElementReachesTheOthers() async throws {
        let (alice, transport) = client()
        _ = try await alice.register(Credentials(username: "deep_\(Self.run)_\(Self.ids.next())", password: Self.password))
        let (bob, bobUser) = try await register("bob")
        let board = try await shared(alice, with: bobUser)
        let a = try await join(alice, board.id, "a")
        let b = try await join(bob, board.id, "b")
        for (n, depth) in [600, 5000, 400_000].enumerated() {
            let deep = String(repeating: "{\"a\":[", count: depth / 2) + String(repeating: "]}", count: depth / 2)
            var r = URLRequest(url: base.appending(path: "api/boards/\(board.id)/live/ops"))
            r.httpMethod = "POST"
            r.httpBody = Data("{\"id\":\"n\(n)\",\"peer\":\"a\",\"epoch\":\"\(a.hello!.epoch)\",\"ops\":[{\"t\":\"put\",\"el\":{\"id\":\"d\(n)\",\"type\":\"rect\",\"x\":\(n),\"odd\":\(deep)}}]}".utf8)
            for (name, value) in ["content-type": "application/json", "x-quickwb": "1", Contract.liveKeyHeader: a.hello!.key] { r.setValue(value, forHTTPHeaderField: name) }
            let (_, answer) = try await transport.data(for: r)
            XCTAssertEqual(answer.statusCode, 200)
        }
        _ = try await alice.live.sendOps(board.id, LiveBatch(id: "last", peer: "a", epoch: a.hello!.epoch, ops: [.put(el: rect("last"), after: .top)]), a.hello!.key)
        await b.wait { $0.events.contains { if case .ops(4, _, _) = $0 { true } else { false } } }
        XCTAssertEqual(b.closes, [])
        let ids = b.events.flatMap { event -> [String] in
            guard case .ops(_, _, let ops) = event else { return [] }
            return ops.compactMap { if case .put(let el, _) = $0 { el["id"]?.stringValue } else { nil } }
        }
        XCTAssertEqual(ids, ["d0", "d1", "d2", "last"])
        let opened = try await bob.getBoard(board.id)
        XCTAssertEqual(opened.data?.document["elements"]?.arrayValue?.compactMap { $0["id"]?.stringValue }, ids)
    }

    func testGuestsOnALinkDrawAlong() async throws {
        let (owner, _) = try await register("kim")
        let board = try await owner.createBoard("Class")
        let edit = try await owner.sharing.createLink(board.id, .editor)
        let look = try await owner.sharing.createLink(board.id, .viewer)
        let (guest, _) = client(link: edit.token)
        let (viewer, _) = client(link: look.token)
        let o = try await join(owner, board.id, "o")
        let g = try await join(guest, board.id, "g")
        let v = try await join(viewer, board.id, "v")
        let you = try XCTUnwrap(g.hello?.you)
        XCTAssertEqual([you.name, you.userId, "\(you.canEdit)"], ["Guest", "", "true"])
        XCTAssertEqual(v.hello?.you.canEdit, false)
        let epoch = o.hello!.epoch
        let ops: [LiveOp] = [.put(el: rect("g1"), after: .top)]
        let ack = try await guest.live.sendOps(board.id, LiveBatch(id: "b", peer: "g", epoch: epoch, ops: ops), g.hello!.key)
        await o.wait { $0.events.contains(.ops(seq: ack.seq, from: "g", ops: ops)) }
        await v.wait { $0.events.contains(.ops(seq: ack.seq, from: "g", ops: ops)) }
        await fails("read_only", 403) { try await viewer.live.sendOps(board.id, LiveBatch(id: "b", peer: "v", epoch: epoch, ops: ops), v.hello!.key) }

        // Another guest on the same link cannot take the first one's place.
        let (second, _) = client(link: edit.token)
        let taken = LiveRecorder(second.live, board.id, peer: "g", key: String(repeating: "a", count: 32))
        let refused = await taken.conn.closed
        guard case .failed(let e) = refused else { return XCTFail("\(refused)") }
        XCTAssertEqual(e.code, "peer_taken")

        try await owner.sharing.deleteLink(board.id, edit.id)
        let end = await g.conn.closed
        XCTAssertEqual(end, .ended)
        XCTAssertTrue(g.events.contains(.access(change: .gone)))
        XCTAssertEqual(o.closes, [])
        XCTAssertEqual(v.closes, [])
    }

    /// Everything a person draws has to appear on the other side at once.
    func testLiveLatency() async throws {
        let (alice, _) = try await register("lea")
        let (bob, bobUser) = try await register("max")
        let board = try await shared(alice, with: bobUser)
        let a = try await join(alice, board.id, "a")
        let b = try await join(bob, board.id, "b")
        var waits: [Double] = []
        // (The best of three: something else on this Mac may hold everything up for a moment.)
        for round in 0..<3 where waits.isEmpty || waits[35] >= 150 || waits[20] >= 50 {
            waits = []
            for i in 0..<40 {
                let seen = b.events.count
                let sent = ContinuousClock.now
                _ = try await alice.live.sendOps(
                    board.id, LiveBatch(id: "n\(round)-\(i)", peer: "a", epoch: a.hello!.epoch, ops: [.put(el: rect("p\(round)-\(i)"), after: .top)]), a.hello!.key)
                await b.wait { $0.events.dropFirst(seen).contains { if case .ops = $0 { true } else { false } } }
                let arrived = try XCTUnwrap(b.times.last)
                waits.append((arrived - sent) / .milliseconds(1))
                try await Task.sleep(for: .milliseconds(30))
            }
            waits.sort()
        }
        print("live latency ms: median \(waits[20]), worst \(waits[39])")
        XCTAssertLessThan(waits[20], 50)
        XCTAssertLessThan(waits[35], 150)
    }

    /// Several boards open in windows: their streams must not use up the connections the requests need.
    func testManyStreamsAndRequestsAtOnce() async throws {
        let (api, _) = try await register("nia")
        var open: [LiveRecorder] = []
        for i in 0..<8 {
            let board = try await api.createBoard("Board \(i)")
            _ = try await api.sharing.createLink(board.id, .viewer)
            open.append(try await join(api, board.id, "w\(i)"))
        }
        let start = ContinuousClock.now
        try await withThrowingTaskGroup(of: Int.self) { group in
            for _ in 0..<30 { group.addTask { try await api.listBoards().count } }
            for try await n in group { XCTAssertEqual(n, 8) }
        }
        XCTAssertLessThan(ContinuousClock.now - start, .seconds(3))
        XCTAssertEqual(open.flatMap(\.closes), [])
        open.forEach { $0.conn.close() }
    }

    /// Node closes a connection after five idle seconds: the next request, whatever it is, must not fail on it.
    func testRequestsAfterAPause() async throws {
        let (api, _) = try await register("ole")
        for pause in [4.9, 5.0, 5.1] {
            _ = try await api.listBoards()
            try await Task.sleep(for: .seconds(pause))
            _ = try await api.createBoard("After \(pause)")
        }
        let boards = try await api.listBoards()
        XCTAssertEqual(boards.count, 3, "each made once")
    }

    /// Longer than the idle limit, so only the server's pings keep it. Needs QUICKWB_TEST_SLOW.
    func testAQuietStreamStaysOpen() async throws {
        guard ProcessInfo.processInfo.environment["QUICKWB_TEST_SLOW"] != nil else { throw XCTSkip("QUICKWB_TEST_SLOW is not set") }
        let (api, _) = try await register("pia")
        let board = try await api.createBoard("Quiet")
        _ = try await api.sharing.createLink(board.id, .viewer)
        let r = try await join(api, board.id, "p")
        try await Task.sleep(for: .seconds(LiveEvents.idleMs / 1000 + 6))
        XCTAssertEqual(r.closes, [])
        _ = try await api.renameBoard(board.id, "Still here")
        await r.wait { $0.events.contains(.meta(name: "Still here")) }
        XCTAssertEqual(r.events.last, .meta(name: "Still here"))
        r.conn.close()
    }
}
