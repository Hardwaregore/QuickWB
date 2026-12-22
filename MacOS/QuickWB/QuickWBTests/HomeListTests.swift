import XCTest
@testable import QuickWB

/// The home page's logic against the web app's own answers (Tools/golden/home.gen.mjs).
final class HomeListTests: XCTestCase {
    private static let en = Locale(identifier: "en_US")
    private static let berlin = TimeZone(identifier: "Europe/Berlin")!

    private func access(_ v: JSONValue?) -> BoardAccessInfo? {
        guard let v, let role = v["role"]?.stringValue.flatMap(BoardRole.init), let via = v["via"]?.stringValue.flatMap(BoardAccessInfo.Via.init) else { return nil }
        return BoardAccessInfo(role: role, manage: v["manage"]?.boolValue ?? false, via: via)
    }
    private func board(_ v: JSONValue) -> HomeBoard {
        HomeBoard(
            id: v["id"]!.stringValue!, name: v["name"]!.stringValue!, updatedAt: v["updatedAt"]!.doubleValue!, access: access(v["access"]),
            owner: v["owner"].map { HomePerson(id: $0["id"]!.stringValue!, username: $0["username"]!.stringValue!, displayName: $0["displayName"]!.stringValue!) },
            org: v["org"].map { OrgRef(id: $0["id"]!.stringValue!, name: $0["name"]!.stringValue!) }, shared: v["shared"]?.boolValue ?? false)
    }

    func testGroupsAndOrder() throws {
        let lists = try Fixtures.json("home")["lists"]!.arrayValue!
        XCTAssertEqual(lists.count, 40)
        for (i, list) in lists.enumerated() {
            let boards = list["boards"]!.arrayValue!.map(board)
            for order in BoardList.SortOrder.allCases {
                let groups = BoardList.groupBoards(boards, order, locale: Self.en).map {
                    JSONValue.array([.string($0.key), .string($0.kind.rawValue), .string($0.title), JSONValue($0.boards.map(\.id))])
                }
                XCTAssertEqual(.array(groups), list[order.rawValue]!, "list \(i) by \(order)")
            }
        }
    }

    func testSearch() throws {
        let f = try Fixtures.json("home")
        let names = f["names"]!.arrayValue!.compactMap(\.stringValue)
        for row in f["searches"]!.arrayValue! {
            let q = row.at(0)!.stringValue!, terms = BoardList.searchTerms(q)
            XCTAssertEqual(JSONValue(terms), row.at(1)!, "terms of \(q)")
            XCTAssertEqual(JSONValue(names.filter { BoardList.matchesSearch($0, terms) }), row.at(2)!, "found by \(q)")
        }
    }

    func testTimes() throws {
        for row in try Fixtures.json("home")["times"]!.arrayValue! {
            let then = row.at(0)!.doubleValue ?? .nan, now = row.at(1)!.doubleValue!
            XCTAssertEqual(BoardList.relativeTime(then, now, locale: Self.en, timeZone: Self.berlin), row.at(2)!.stringValue!, "\(then) at \(now)")
        }
        XCTAssertEqual(BoardList.exactTime(0), "")
        XCTAssertEqual(BoardList.exactTime(.nan), "")
        XCTAssertEqual(BoardList.exactTime(1e300), "")
        XCTAssertEqual(
            BoardList.exactTime(1_780_000_000_000, locale: Self.en, timeZone: Self.berlin).replacingOccurrences(of: "\u{202F}", with: " "),
            "May 28, 2026 at 10:26 PM")
        // Goes on as the clock does.
        let now = 1_780_000_000_000.0
        XCTAssertEqual(BoardList.relativeTime(now - 59 * 60_000 - 40_000, now), "59 minutes ago")
        XCTAssertEqual(BoardList.relativeTime(now - 59 * 60_000 - 40_000, now + 30_000), "1 hour ago")
    }

    func testActions() throws {
        for row in try Fixtures.json("home")["actions"]!.arrayValue! {
            let h = row.at(3)!
            let hooks = BoardList.CardHooks(share: h["share"]!.boolValue!, duplicate: h["duplicate"]!.boolValue!, leave: h["leave"]!.boolValue!)
            let info: JSONValue? = row.at(0)!.isNull ? nil : ["role": row.at(0)!, "manage": row.at(1)!, "via": row.at(2)!]
            let b = HomeBoard(id: "x", name: "x", access: access(info))
            XCTAssertEqual(JSONValue(BoardList.cardActions(b, hooks).map(\.rawValue)), row.at(4)!, "\(row)")
            XCTAssertEqual(BoardList.isMine(b), row.at(5)!.boolValue!)
            XCTAssertEqual(BoardList.mayManage(b), row.at(6)!.boolValue!)
            XCTAssertEqual(BoardList.viewOnly(b), row.at(7)!.boolValue!)
        }
    }

    func testNames() throws {
        for row in try Fixtures.json("home")["copies"]!.arrayValue! {
            let made = BoardList.copyName(row.at(0)!.stringValue!, row.at(1)!.arrayValue!.compactMap(\.stringValue))
            // Where the limit cuts an emoji in half, half of it stays on the web; a Swift string cannot hold that.
            if row.at(2)!.stringValue!.unicodeScalars.contains("\u{FFFD}") { XCTAssertLessThanOrEqual(made.utf16.count, Contract.boardNameMax) } else {
                XCTAssertEqual(made, row.at(2)!.stringValue!)
            }
        }
        XCTAssertEqual(BoardList.importName("Lecture 4.qwb"), "Lecture 4")
        XCTAssertEqual(BoardList.importName("Lecture 4.QWB"), "Lecture 4")
        XCTAssertEqual(BoardList.importName(".qwb"), "Imported board")
        XCTAssertEqual(BoardList.importName("notes.json"), "notes.json")
        XCTAssertEqual(BoardList.importName(String(repeating: "x", count: 300) + ".qwb").count, 120)
        XCTAssertEqual(GuestAuth.copyNames([nil, "Physics", nil]), ["From this Mac", "Physics", "From this Mac 2"])
        XCTAssertEqual(GuestAuth.copyNames([nil, "From this Mac"]), ["From this Mac 2", "From this Mac"])
        XCTAssertEqual(BoardList.toSortOrder("name"), .name)
        for other in [nil, "recent", "size"] { XCTAssertEqual(BoardList.toSortOrder(other), .recent) }
    }

    func testThumbnailCamera() throws {
        for (i, row) in try Fixtures.json("home")["cameras"]!.arrayValue!.enumerated() {
            let elements = Serialize.sanitizeDocument(["elements": row["elements"]!]).elements
            XCTAssertEqual(elements.count, row["elements"]!.arrayValue!.count)
            let size = Viewport(w: row["size"]!["w"]!.doubleValue!, h: row["size"]!["h"]!.doubleValue!)
            let camera = Thumbnail.thumbnailCamera(elements, size)
            if row["camera"]!.isNull { XCTAssertNil(camera, "\(i)"); continue }
            let got = try XCTUnwrap(camera, "\(i)")
            for (a, k) in [(got.x, "x"), (got.y, "y"), (got.z, "z")] { XCTAssertTrue(TestSupport.close(a, row["camera"]![k]!.doubleValue!), "\(i) \(k)") }
            XCTAssertEqual(JSONValue(Thumbnail.thumbnailAssetIds(elements).sorted()), row["images"]!, "\(i)")
        }
    }

    func testInvitations() throws {
        for row in try Fixtures.json("home")["invitations"]!.arrayValue! {
            let by = row.at(0)!.isNull ? nil : PublicUser(id: "u", username: row.at(0)!["username"]!.stringValue!, displayName: row.at(0)!["displayName"]!.stringValue!, avatar: 0)
            XCTAssertEqual(OrgNotices.invitationText("Maths club", by, try XCTUnwrap(OrgRole(rawValue: row.at(1)!.stringValue!))), row.at(2)!.stringValue!)
        }
    }

    private final class Orgs: OrgInvitations, @unchecked Sendable {
        var orgs: [OrgSummary] = []
        var failure: ApiFailure?
        var calls: [String] = []
        func list() async throws -> [OrgSummary] { if let failure { throw failure }; return orgs }
        func accept(_ id: String) async throws -> OrgSummary { calls.append("accept \(id)"); if let failure { throw failure }; return orgs[0] }
        func decline(_ id: String) async throws { calls.append("decline \(id)"); if let failure { throw failure } }
    }
    private func summary(_ id: String, _ name: String, _ status: OrgStatus, _ role: OrgRole = .member, _ by: PublicUser? = nil) -> OrgSummary {
        OrgSummary(id: id, name: name, role: role, status: status, members: 1, invitedBy: by)
    }

    @MainActor func testInvitationNotices() async throws {
        let orgs = Orgs()
        let none = try await OrgNotices.orgInvitationNotices(orgs)
        XCTAssertTrue(none.isEmpty)
        orgs.orgs = [
            summary("o1", "Maths club", .invited, .member, PublicUser(id: "a", username: "ada", displayName: "Ada Lovelace", avatar: 0)),
            summary("o2", "Team", .active), summary("o3", "Lab", .invited, .admin),
        ]
        let notices = try await OrgNotices.orgInvitationNotices(orgs)
        XCTAssertEqual(notices.map(\.id), ["org-invite-o1", "org-invite-o3"])
        XCTAssertEqual(notices.map(\.text), ["Ada Lovelace invited you to Maths club.", "You are invited to Lab as an admin."])
        XCTAssertEqual(notices[0].actions.map(\.label), ["Accept", "Decline"])
        try await notices[0].actions[0].run()
        try await notices[1].actions[1].run()
        XCTAssertEqual(orgs.calls, ["accept o1", "decline o3"])
        XCTAssertNil(notices[0].actions[0].confirm)
        XCTAssertEqual(notices[0].actions[1].confirm?.title, "Decline the invitation to Maths club?")
        XCTAssertEqual(notices[0].actions[1].confirm?.confirmLabel, "Decline invitation")

        let gone = ApiFailure(404, "not_found", "Not found.")
        orgs.failure = gone
        for action in notices[0].actions { XCTAssertEqual(action.errorText?(gone), "This invitation is no longer there. It may have been taken back.") }
        do { _ = try await OrgNotices.orgInvitationNotices(orgs); XCTFail("passed over") } catch {}
    }

    func testDrawThumbnail() async throws {
        let empty = await Thumbnail.drawThumbnail(.init(elements: [], theme: .light), pixelRatio: 2)
        XCTAssertNil(empty)
        for theme in [ThemeName.light, .dark] {
            let drawn = await Thumbnail.drawThumbnail(.init(elements: [HomeBench.rect()], theme: theme), pixelRatio: 2)
            let image = try XCTUnwrap(drawn)
            XCTAssertEqual([image.width, image.height], [640, 400])
            let corner = try XCTUnwrap(NSBitmapImageRep(cgImage: image).colorAt(x: 2, y: 2)?.usingColorSpace(.sRGB))
            XCTAssertEqual(corner.redComponent > 0.5, theme == .light)
        }
        let three = await Thumbnail.drawThumbnail(.init(elements: [HomeBench.rect()], theme: .light), pixelRatio: 3)
        XCTAssertEqual(three?.width, 640, "never more than twice the size")
    }
}

private extension JSONValue {
    func at(_ i: Int) -> JSONValue? { arrayValue.flatMap { $0.indices.contains(i) ? $0[i] : nil } }
}
