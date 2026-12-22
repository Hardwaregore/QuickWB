import XCTest
@testable import QuickWB

/// Where the home page's boards are: this Mac's folder, and the account (requests over a made-up server).
@MainActor final class HomeBackendTests: XCTestCase {
    override func setUp() async throws { ShellTestSupport.prepare() }
    override func tearDown() async throws { ShellTestSupport.cleanUp() }

    func testLocal() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: "quickwb-home-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let db = try await LocalBoards.openDb(folder)
        let home = await LocalHome.open(db) { .dark }
        XCTAssertEqual(home.hooks, BoardList.CardHooks(duplicate: true))
        var boards = try await home.list()
        XCTAssertEqual(boards, [])
        let blank = try await home.create("Blank", nil)
        let image = Elements.createImage("pic", Rect(x: 0, y: 0, w: 10, h: 10), Elements.defaultPrefs())
        let asset = Asset(id: "pic", data: Data("bytes".utf8), mime: "image/png", name: "i.png")
        let physics = try await home.importBoard("Physics", DocumentData(elements: [image, HomeBench.rect()]), [asset])
        boards = try await home.list()
        XCTAssertEqual(Set(boards.map(\.name)), ["Blank", "Physics"])
        XCTAssertTrue(boards.allSatisfy { $0.updatedAt > 0 && $0.access == nil && !$0.shared })
        let empty = try await home.thumbnail(blank)
        XCTAssertTrue(empty.elements.isEmpty)
        XCTAssertEqual(empty.theme, .dark)
        let source = try await home.thumbnail(physics)
        XCTAssertEqual(source.elements.count, 2)
        XCTAssertEqual(source.assets.map(\.data), [asset.data])

        let copy = try await home.duplicate(physics, "Physics copy")
        let copied = try await home.thumbnail(copy)
        XCTAssertEqual(copied.assets.map(\.data), [asset.data])
        XCTAssertNotEqual(copied.assets.first?.id, source.assets.first?.id, "files of its own")
        try await home.rename(copy, "Chemistry")
        boards = try await home.list()
        XCTAssertEqual(boards.first { $0.id == copy }?.name, "Chemistry")

        // Open in a window: stays.
        let lock = try XCTUnwrap(db.locks.tryLock(LocalBoards.lockName(copy)))
        var removed = try await home.remove(copy)
        XCTAssertEqual(removed, .open)
        lock.release()
        removed = try await home.remove(copy)
        XCTAssertEqual(removed, .deleted)
        boards = try await home.list()
        XCTAssertEqual(boards.count, 2)
        XCTAssertEqual(home.errorText(CocoaError(.fileWriteOutOfSpace)), "This Mac could not do that (is its storage full?).")
        XCTAssertEqual(home.errorText(BoardFileError.notABoard), "This board’s file is damaged and cannot be read.")
    }

    /// The page uses the same folder as the board screen.
    func testSharesTheFolder() async throws {
        let page = await LocalHome.database(), board = try await LocalBoards.openDb()
        XCTAssertTrue(page === board)
    }

    // MARK: the account

    private let ada = User(id: "u-me", username: "alice", displayName: "Alice", avatar: 0, role: .user)
    private func meta(_ id: String, name: String? = nil, role: String = "owner", manage: Bool = true, via: String = "owner", owner: String = "u-me", avatar: Int = 0, org: JSONValue = nil, shared: Bool = false, others: Bool? = nil) -> JSONValue {
        ["id": .string(id), "name": .string(name ?? id), "updatedAt": 5, "version": 1, "access": ["role": .string(role), "manage": .bool(manage), "via": .string(via)],
         "owner": ["id": .string(owner), "username": "dana", "displayName": "Dana Kim", "avatar": JSONValue(avatar)], "org": org, "shared": .bool(shared),
         "withOthers": .bool(others ?? shared)]
    }

    private func account(same: Bool = true, _ answer: @escaping @Sendable (String, URLRequest) -> FakeTransport.Answer) -> (home: AccountHome, log: () -> [String], reloads: () -> Int) {
        let transport = FakeTransport { r in answer("\(r.httpMethod ?? "GET") \(r.url!.path.components(separatedBy: "/api/").last ?? "")", r) }
        let api = Api(base: NetTest.base, transport: transport)
        final class Count { var n = 0 }
        let count = Count()
        let home = AccountHome(api: api, user: ada, theme: { .dark }, sameUser: { same }, reload: { count.n += 1 })
        return (home, { transport.requests.map { "\($0.httpMethod ?? "GET") \($0.url!.path.components(separatedBy: "/api/").last ?? "")" } }, { count.n })
    }

    func testAccountList() async throws {
        let boards: JSONValue = ["boards": [
            meta("a"), meta("agent", shared: true, others: false), meta("b", role: "editor", manage: false, via: "member", owner: "u-dana", avatar: 3, shared: true),
            meta("c", org: ["id": "o", "name": "Acme"], shared: true),
        ]]
        let (home, _, _) = account { _, _ in .json(boards) }
        let list = try await home.list()
        XCTAssertEqual(list.map(\.shared), [false, false, true, true], "live for an agent only is not shared")
        XCTAssertNil(list[0].owner)
        XCTAssertEqual(list[2].owner?.displayName, "Dana Kim")
        XCTAssertNotNil(list[2].owner?.avatarUrl)
        XCTAssertEqual(list[3].org, OrgRef(id: "o", name: "Acme"))
        XCTAssertFalse(home.hooks.share, "no dialog, no Share")
    }

    func testAccountCreate() async throws {
        let shared = meta("new", shared: true), own = meta("new")
        let (home, log, _) = account { route, r in
            switch route {
            case "POST boards": .json(r.json?["orgId"]?.stringValue == nil ? own : shared, 201)
            case "PUT boards/new": .json(["version": 2, "updatedAt": 6, "missingAssets": []])
            default: .empty(404)
            }
        }
        _ = try await home.create("Plan", nil)
        XCTAssertEqual(log(), ["POST boards", "PUT boards/new"])
        _ = try await home.create("Plan", "o1")
        XCTAssertEqual(log().count, 3, "a shared one is not saved whole")
    }

    func testAccountGone() async throws {
        let (home, log, reloads) = account { _, _ in .json(["error": ["code": "not_found", "message": "Not found."]], 404) }
        try await home.leave("b")
        XCTAssertEqual(log(), ["DELETE boards/b/members/u-me"])
        let removed = try await home.remove("b")
        XCTAssertEqual(removed, .deleted)
        XCTAssertEqual(reloads(), 0)
        XCTAssertFalse(home.failed(ApiFailure(404, "not_found", "")))
        XCTAssertTrue(home.offline(ApiFailure.network))
        XCTAssertFalse(home.offline(ApiFailure(500, "error", "")))
        XCTAssertTrue(home.failed(ApiFailure(401, "unauthorized", "")))
        XCTAssertEqual(reloads(), 1)
    }

    /// Another user signed in, in another window: nothing is done in their name.
    func testAnotherUser() async throws {
        let (home, log, reloads) = account(same: false) { _, _ in .empty() }
        do { _ = try await home.remove("a"); XCTFail("deleted") } catch is CancellationError {}
        do { _ = try await home.list(); XCTFail("listed") } catch is CancellationError {}
        do { _ = try await home.create("x", nil); XCTFail("created") } catch is CancellationError {}
        XCTAssertEqual(log(), [])
        XCTAssertEqual(reloads(), 3)
    }

    func testDestinations() async throws {
        func org(_ id: String, _ role: String, _ status: String = "active") -> JSONValue {
            ["id": .string(id), "name": .string(id.uppercased()), "role": .string(role), "status": .string(status), "members": 2, "invitedBy": nil]
        }
        let list: JSONValue = ["orgs": [org("o1", "admin"), org("o2", "member"), org("o3", "member"), org("o4", "owner", "invited")]]
        let (home, _, _) = account { route, _ in
            switch route {
            case "GET orgs": .json(list)
            case "GET orgs/o2": .json(["org": ["id": "o2", "name": "O2", "role": "member", "status": "active", "members": 2, "policy": ["membersCreateBoards": true]]])
            case "GET orgs/o3": .json(["org": ["id": "o3", "name": "O3", "role": "member", "status": "active", "members": 2, "policy": ["membersCreateBoards": false]]])
            default: .empty(404)
            }
        }
        let places = try await home.destinations()
        XCTAssertEqual(places.first, HomeDestination(id: nil, name: "My boards"))
        XCTAssertEqual(places.dropFirst().first, HomeDestination(id: "o1", name: "O1"))
        XCTAssertFalse(places.contains { $0.id == "o4" })
        let notices = try await home.notices()
        XCTAssertEqual(notices.map(\.id), ["org-invite-o4"])

        let (none, _, _) = account { _, _ in .empty(500) }
        let alone = try await none.destinations()
        XCTAssertEqual(alone, [HomeDestination(id: nil, name: "My boards")])
        let nothing = try await none.notices()
        XCTAssertTrue(nothing.isEmpty)
    }
}
