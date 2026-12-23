import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// Helpers of the tests of Share: a server made of closures, people, and the dialogs of a window without a screen.
final class ShareStub: HTTPTransport, @unchecked Sendable {
    struct Refusal: Error { var status: Int, code: String, message = "" }
    typealias Answer = @Sendable (JSONValue) async -> Result<JSONValue, Refusal>
    private let lock = NSLock()
    private var routes: [String: Answer] = [:]
    private var calls: [(route: String, body: JSONValue, headers: [String: String])] = []

    func on(_ route: String, _ answer: @escaping Answer) { lock.withLock { routes[route] = answer } }
    func on(_ route: String, _ json: JSONValue) { on(route) { _ in .success(json) } }
    func refuse(_ route: String, _ status: Int, _ code: String, _ message: String = "") {
        on(route) { _ in .failure(Refusal(status: status, code: code, message: message)) }
    }
    /// The next answers of a route wait until this is opened.
    final class Gate: @unchecked Sendable {
        private let lock = NSLock()
        private var isOpen = false
        private var waiting: [CheckedContinuation<Void, Never>] = []
        func open() {
            for w in lock.withLock({ isOpen = true; defer { waiting = [] }; return waiting }) { w.resume() }
        }
        func wait() async {
            await withCheckedContinuation { c in
                let go = lock.withLock { if !isOpen { waiting.append(c) }; return isOpen }
                if go { c.resume() }
            }
        }
    }
    var asked: [String] { lock.withLock { calls.map(\.route) } }
    func count(_ route: String) -> Int { asked.filter { $0 == route }.count }
    func body(_ route: String) -> JSONValue? { lock.withLock { calls.last { $0.route == route }?.body } }
    func header(_ route: String, _ name: String) -> String? { lock.withLock { calls.last { $0.route == route }?.headers[name] } }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!, path = (url.path + (url.query().map { "?\($0)" } ?? "")).components(separatedBy: "/api/").last ?? ""
        let route = "\(request.httpMethod ?? "GET") \(path)"
        let body = (try? JSONValue(parsing: request.httpBody ?? Data())) ?? .null
        let answer: Answer? = lock.withLock {
            calls.append((route, body, request.allHTTPHeaderFields ?? [:]))
            return routes[route]
        }
        let (status, json): (Int, JSONValue)
        switch await answer?(body) ?? .failure(Refusal(status: 404, code: "not_found")) {
        case .success(let value): (status, json) = (200, value)
        case .failure(let f):
            if f.status == 0 { throw URLError(.notConnectedToInternet) }
            (status, json) = (f.status, ["error": ["code": .string(f.code), "message": .string(f.message)]])
        }
        return (Data(json.jsonString().utf8), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["content-type": "application/json"])!)
    }

    func stream(for request: URLRequest) async throws -> HTTPStream { throw ApiFailure.network }
}

enum ShareFixture {
    static func user(_ name: String, _ shown: String = "") -> PublicUser { PublicUser(id: "u-\(name)", username: name, displayName: shown, avatar: 0) }
    static func me(_ name: String, _ shown: String = "") -> User { User(id: "u-\(name)", username: name, displayName: shown, avatar: 0, role: .user) }
    static func json(_ u: PublicUser) -> JSONValue {
        ["id": .string(u.id), "username": .string(u.username), "displayName": .string(u.displayName), "avatar": 0]
    }
    static func member(_ u: PublicUser, _ role: String = "editor", link: String? = nil) -> JSONValue {
        ["user": json(u), "role": .string(role), "addedAt": 1, "viaLink": JSONValue(link)]
    }
    /// `opened` nil: a server that does not say.
    static func link(_ id: String, _ role: String, _ at: Double = 0, opened: Double? = nil) -> JSONValue {
        ["id": .string(id), "role": .string(role), "token": .string("token-of-\(id)"), "createdAt": .number(at), "openedAt": opened.map(JSONValue.number) ?? .null]
    }
    static func sharing(_ owner: PublicUser, you: String = "owner", members: [JSONValue] = [], links: [JSONValue] = [], overrides: [JSONValue] = [], outside: Bool = true) -> JSONValue {
        [
            "you": .string(you), "owner": json(owner), "members": .array(members), "links": .array(links), "overrides": .array(overrides),
            "outsideSharing": .bool(outside),
        ]
    }
    static func meta(_ id: String, _ name: String, _ owner: PublicUser, role: String = "owner", manage: Bool = true, via: String = "owner", org: (String, String)? = nil, shared: Bool = false) -> JSONValue {
        [
            "id": .string(id), "name": .string(name), "updatedAt": 1, "version": 1, "access": ["role": .string(role), "manage": .bool(manage), "via": .string(via)],
            "owner": json(owner), "org": org.map { ["id": .string($0.0), "name": .string($0.1)] } ?? .null, "shared": .bool(shared), "withOthers": .bool(shared),
        ]
    }
    static func org(_ id: String, _ name: String, role: String = "owner", status: String = "active") -> JSONValue {
        ["id": .string(id), "name": .string(name), "role": .string(role), "status": .string(status), "members": 3, "invitedBy": .null]
    }
    static func policy(_ access: String = "edit", outside: Bool = true, members: Bool = true) -> JSONValue {
        ["defaultAccess": .string(access), "membersCreateBoards": .bool(members), "outsideSharing": .bool(outside), "ai": [:]]
    }
    static func orgMember(_ u: PublicUser, _ role: String = "member", access: String = "default", status: String = "active") -> JSONValue {
        ["user": json(u), "role": .string(role), "status": .string(status), "access": .string(access), "ai": [:], "joinedAt": 1]
    }
    static func orgDetail(_ org: JSONValue, _ policy: JSONValue, _ members: [JSONValue]) -> JSONValue {
        ["org": org, "policy": policy, "members": .array(members), "aiAllowed": [], "ownerBanned": false]
    }
}

/// Waits (up to 5 s) for something to become true.
@MainActor func shareUntil(_ what: @autoclosure () -> String, seconds: Double = 5, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        if done() { return }
        try await Task.sleep(for: .milliseconds(3))
    }
    XCTFail("never happened: \(what())", file: file, line: line)
    throw CancellationError()
}

extension WindowModel {
    /// The dialog in front, as the view it is.
    func shareFront<V>(_ type: V.Type = V.self) -> V? {
        func find(_ value: Any, _ depth: Int) -> V? {
            if let hit = value as? V { return hit }
            guard depth > 0 else { return nil }
            for child in Mirror(reflecting: value).children { if let hit = find(child.value, depth - 1) { return hit } }
            return nil
        }
        return modals.last.flatMap { find($0.view, 6) }
    }

    /// Waits for the next yes / no question, answers it and gives it back.
    @discardableResult func shareAnswer(_ yes: Bool, file: StaticString = #filePath, line: UInt = #line) async throws -> Kit.ConfirmDialog {
        try await shareUntil("a question", file: file, line: line) { shareFront(Kit.ConfirmDialog.self) != nil }
        let dialog = try XCTUnwrap(shareFront(Kit.ConfirmDialog.self), file: file, line: line)
        dialog.finish(yes)
        return dialog
    }

    /// Waits for a question with named answers and presses the one with this label.
    @discardableResult func shareChoose<T>(_ type: T.Type, _ label: String, file: StaticString = #filePath, line: UInt = #line) async throws -> Kit.ChoiceDialog<T> {
        try await shareUntil("a choice with \(label)", file: file, line: line) { shareFront(Kit.ChoiceDialog<T>.self) != nil }
        let dialog = try XCTUnwrap(shareFront(Kit.ChoiceDialog<T>.self), file: file, line: line)
        let choice = try XCTUnwrap(dialog.choices.first { $0.label == label }, "\(dialog.choices.map(\.label))", file: file, line: line)
        dialog.finish(choice.value)
        return dialog
    }

    var shareToasts: [String] { toasts.map(\.message) }
}
