import Foundation
import XCTest
@testable import QuickWB

/// paths.ts, crop.ts and connections-model.ts, case for case (Tools/golden/account.gen.mjs).
final class AccountGoldenTests: XCTestCase {
    private let zone = TimeZone(identifier: "America/New_York")!

    private func rows(_ name: String) throws -> [JSONValue] { try XCTUnwrap(Fixtures.json("account")[name]?.arrayValue) }
    private func text(_ v: JSONValue?) -> String { v?.stringValue ?? "" }
    private func num(_ v: JSONValue?) -> Double { v?.doubleValue ?? .nan }

    private func path(_ v: JSONValue?) -> AccountPath? {
        guard let v, !v.isNull else { return nil }
        return AccountPath(section: v["section"]?.stringValue, rest: (v["rest"]?.arrayValue ?? []).map { text($0) })
    }

    func testPaths() throws {
        for row in try rows("paths") {
            let got = AccountPath.pathOfHash(text(row[0]))
            XCTAssertEqual(got, path(row[1]), text(row[0]))
            guard let got else { continue }
            XCTAssertEqual(AccountPath.hashOfPath(got), text(row[2]))
            XCTAssertEqual(AccountPath.hashOfPath(got, "profile"), text(row[3]))
        }
    }

    func testGroups() throws {
        struct One: Equatable { var id: String; var group: SectionGroup; var unlisted: Bool }
        for row in try rows("groups") {
            let list = (row[0]?.arrayValue ?? []).map { One(id: text($0["id"]), group: SectionGroup(rawValue: text($0["group"])) ?? .you, unlisted: $0["unlisted"]?.boolValue ?? false) }
            XCTAssertEqual(AccountPaths.groupSections(list, \.group).map { $0.map(\.id) }, (row[1]?.arrayValue ?? []).map { ($0.arrayValue ?? []).map { text($0) } })
            let got = AccountPaths.resolveSection(list, row[2]?.stringValue, \.id, \.unlisted)
            XCTAssertEqual(got.section?.id, row[3]?.stringValue)
            XCTAssertEqual(got.known, row[4]?.boolValue)
        }
    }

    func testCrop() throws {
        func crop(_ v: JSONValue?) -> Crop { Crop(zoom: num(v?["zoom"]), cx: num(v?["cx"]), cy: num(v?["cy"])) }
        for row in try rows("crops") {
            let w = num(row[0]), h = num(row[1]), c = crop(row[2])
            XCTAssertEqual(Crop.cropSide(w, h, c.zoom), num(row[3]))
            XCTAssertEqual(Crop.clampCrop(w, h, c), crop(row[4]))
            XCTAssertEqual(Crop.centredCrop(w, h), crop(row[5]))
            XCTAssertEqual(Crop.cropRect(w, h, c), Crop.Rect(x: num(row[6]?["x"]), y: num(row[6]?["y"]), side: num(row[6]?["side"])))
            XCTAssertEqual(Crop.panCrop(w, h, c, num(row[7]?[0]), num(row[7]?[1]), num(row[7]?[2])), crop(row[8]))
            XCTAssertEqual(Crop.zoomCrop(w, h, c, num(row[9])), crop(row[10]))
            XCTAssertEqual(Double(Crop.outputSide(w, h, c)), num(row[11]))
        }
        for row in try rows("steps") {
            let want = (row[1]?.arrayValue ?? []).map { Crop.EncodeStep(side: $0["side"]?.intValue ?? 0, quality: num($0["quality"])) }
            XCTAssertEqual(Crop.encodeSteps(row[0]?.intValue ?? 0), want)
        }
        let constants = try rows("constants")
        XCTAssertEqual([Crop.maxZoom, Double(Crop.avatarSide)], [num(constants[0]), num(constants[1])])
        XCTAssertEqual([ConnectionsModel.secretPlaceholder, ConnectionsModel.mcpServerName, ConnectionsModel.tokenEnv], constants[2...].map { text($0) })
    }

    func testSnippets() throws {
        for row in try rows("words") { XCTAssertEqual(ConnectionsModel.shellWord(text(row[0])), text(row[1])) }
        for row in try rows("commands") { XCTAssertEqual(ConnectionsModel.claudeCommand(text(row[0]), row[1]?.stringValue), text(row[2])) }
        for row in try rows("json") { XCTAssertEqual(ConnectionsModel.mcpJson(text(row[0])), text(row[1])) }
    }

    func testWording() throws {
        for row in try rows("scopes") {
            let scope = try XCTUnwrap(TokenScope(rawValue: text(row[0])))
            XCTAssertEqual(ConnectionsModel.scopeLabel(scope), text(row[1]))
            XCTAssertEqual(ConnectionsModel.scopeHint(scope), text(row[2]))
        }
        for row in try rows("times") {
            let locale = Locale(identifier: text(row[2]))
            XCTAssertEqual(ConnectionsModel.lastUsedText(num(row[0]), num(row[1]), locale: locale, timeZone: zone), text(row[3]))
            XCTAssertEqual(ConnectionsModel.createdText(num(row[0]), locale: locale, timeZone: zone), text(row[4]))
        }
        XCTAssertEqual(ConnectionsModel.lastUsedText(.nan, 1), "Never used")
        for row in try rows("rooms") {
            let got = ConnectionsModel.tokenRoom(row[0]?.intValue ?? 0)
            XCTAssertEqual(got, .init(full: row[1]?["full"]?.boolValue ?? false, left: row[1]?["left"]?.intValue ?? -1, text: text(row[1]?["text"])))
        }
    }

    private func token(_ i: Int, _ name: String) -> AccessToken { AccessToken(id: "t\(i)", name: name, scope: .write, createdAt: 1000, lastUsed: 0) }

    func testNames() throws {
        for row in try rows("checks") {
            let have = (row[1]?.arrayValue ?? []).enumerated().map { token($0.offset, text($0.element)) }
            let want: ConnectionsModel.NameCheck = row[2]?["ok"]?.boolValue == true ? .ok(name: text(row[2]?["name"])) : .refused(reason: text(row[2]?["reason"]))
            XCTAssertEqual(ConnectionsModel.checkTokenName(text(row[0]), have), want, text(row[0]).debugDescription)
        }
        for row in try rows("suggestions") {
            XCTAssertEqual(ConnectionsModel.suggestName((row[0]?.arrayValue ?? []).enumerated().map { token($0.offset, text($0.element)) }), text(row[1]))
        }
    }

    func testLists() throws {
        func ids(_ v: JSONValue?) -> [String] { (v?.arrayValue ?? []).map { text($0) } }
        for row in try rows("lists") {
            let tokens = (row[0]?.arrayValue ?? []).map { AccessToken(id: text($0["id"]), name: text($0["name"]), scope: .write, createdAt: num($0["createdAt"]), lastUsed: 0) }
            XCTAssertEqual(ConnectionsModel.sortTokens(tokens).map(\.id), ids(row[1]))
            let grants = tokens.map { OAuthGrant(id: $0.id, clientName: $0.name, sentTo: "", scope: .read, createdAt: $0.createdAt, lastUsed: 0) }
            XCTAssertEqual(ConnectionsModel.sortApps(grants).map(\.id), ids(row[2]))
        }
        for row in try rows("apps") {
            let g = row[0]
            let grant = OAuthGrant(
                id: text(g?["id"]), clientName: text(g?["clientName"]), sentTo: text(g?["sentTo"]), scope: .write, createdAt: num(g?["createdAt"]), lastUsed: num(g?["lastUsed"]))
            XCTAssertEqual(ConnectionsModel.appName(grant), text(row[1]))
            XCTAssertEqual(ConnectionsModel.appFacts(grant, Date.utc(2026, 12, 19, 17, 5), locale: Locale(identifier: "en-GB"), timeZone: zone), text(row[2]))
        }
    }

    func testTools() throws {
        func tools(_ v: JSONValue?) -> [ConnectionsModel.ToolText] {
            (v?.arrayValue ?? []).map { .init(name: text($0["name"]), text: text($0["text"]), changes: $0["changes"]?.boolValue ?? false, full: $0["full"]?.boolValue ?? false) }
        }
        let all = try Fixtures.json("account")
        XCTAssertEqual(ConnectionsModel.toolTexts(), tools(all["tools"]))
        XCTAssertEqual(ConnectionsModel.toolTexts((all["oddTools"]?[0]?.arrayValue ?? []).map { text($0) }), tools(all["oddTools"]?[1]))
    }
}

private extension Date {
    static func utc(_ y: Int, _ m: Int, _ d: Int, _ h: Int, _ min: Int) -> Double {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!.timeIntervalSince1970 * 1000
    }
}

private extension JSONValue {
    subscript(index: Int) -> JSONValue? {
        guard let list = arrayValue, list.indices.contains(index) else { return nil }
        return list[index]
    }
}
