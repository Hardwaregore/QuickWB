import Foundation
import SwiftUI
import XCTest
@testable import QuickWB

/// For the tests of the Organizations and Admin sections: an account page without a screen for one signed-in user, whose
/// sections are empty. `visit` gives the context a section would get, and `at` says where it went from there.
@MainActor final class OrgsBench {
    let api: Api
    let user: User
    let window = WindowModel(route: .account)
    let shell: AccountShell

    init(_ api: Api, _ user: User) {
        self.api = api
        self.user = user
        shell = AccountShell(
            window: window, api: api, user: user, session: SessionFacts(signupAllowed: true, signup: .open, features: ServerFeatures(latex: false)),
            host: ProfileHost(
                username: user.username, changePassword: { _, _ in }, signOut: {}, signOutEverywhere: nil, deleteAccount: { _ in false },
                failed: { ($0 as? ApiFailure)?.status == 401 }),
            sections: ["profile", "organizations", "admin"].map { id in AccountSection(id: id, label: id, icon: .user) { _ in EmptyView() } })
        shell.start()
    }

    var at: [String] { (shell.current?.path.section.map { [$0] } ?? []) + (shell.current?.path.rest ?? []) }
    var unsaved: [String] { shell.unsaved.map(\.key) }
    var toasts: [String] { window.toasts.map(\.message) }

    /// A new visit to a section's page.
    func visit(_ section: String, _ path: [String] = []) async -> SectionContext {
        await shell.go(AccountPath(section: "profile"))
        await shell.go(AccountPath(section: section, rest: path))
        return shell.current!.ctx
    }

    /// The organization's page, loaded.
    func page(_ path: [String], file: StaticString = #filePath, line: UInt = #line) async throws -> OrgPage {
        let ctx = await visit("organizations", path)
        let page = try XCTUnwrap(OrgPage(ctx, OrgLogic.placeOf(path)), file: file, line: line)
        try await until("the page loaded", file: file, line: line) { if case .loading = page.state { false } else { true } }
        return page
    }

    /// Waits for the question that is asked next and gives its answer. The question comes back, to be looked at.
    @discardableResult func answer(_ yes: Bool, file: StaticString = #filePath, line: UInt = #line) async throws -> Kit.ConfirmDialog {
        try await until("a question", file: file, line: line) { !self.window.modals.isEmpty }
        let dialog: Kit.ConfirmDialog = try dialog(file: file, line: line)
        dialog.finish(yes)
        return dialog
    }

    /// The dialog in front, as the view it is.
    func dialog<V>(file: StaticString = #filePath, line: UInt = #line) throws -> V {
        let front = try XCTUnwrap(window.modals.last, "no dialog", file: file, line: line)
        func find(_ value: Any, _ depth: Int) -> V? {
            if let hit = value as? V { return hit }
            guard depth > 0 else { return nil }
            var mirror: Mirror? = Mirror(reflecting: value)
            while let m = mirror {
                for child in m.children { if let hit = find(child.value, depth - 1) { return hit } }
                mirror = m.superclassMirror
            }
            return nil
        }
        return try XCTUnwrap(find(front.view, 4), "another kind of dialog", file: file, line: line)
    }
}

@MainActor func until(_ what: String, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
    for _ in 0..<1000 {
        if done() { return }
        try await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("never happened: \(what)", file: file, line: line)
    throw CancellationError()
}

/// A server made of closures: "GET orgs/o1" to an answer. What was asked is kept, with its body.
final class OrgsStub: HTTPTransport, @unchecked Sendable {
    struct Failure { let status: Int, code: String }
    typealias Answer = @Sendable (JSONValue) async -> Result<JSONValue, StubFailure>
    struct StubFailure: Error { let status: Int, code: String }

    private let lock = NSLock()
    private var routes: [String: Answer] = [:]
    private var calls: [(String, JSONValue)] = []

    func on(_ route: String, _ answer: @escaping Answer) { lock.withLock { routes[route] = answer } }
    func on(_ route: String, _ json: JSONValue) { on(route) { _ in .success(json) } }
    func refuse(_ route: String, _ status: Int, _ code: String) { on(route) { _ in .failure(StubFailure(status: status, code: code)) } }
    var asked: [String] { lock.withLock { calls.map(\.0) } }
    func body(_ route: String) -> JSONValue? { lock.withLock { calls.last { $0.0 == route }?.1 } }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!, path = url.path.components(separatedBy: "/api/").last ?? ""
        let route = "\(request.httpMethod ?? "GET") \(path)"
        let body = (try? JSONValue(parsing: request.httpBody ?? Data())) ?? .null
        let answer: Answer? = lock.withLock {
            calls.append((route, body))
            return routes[route]
        }
        let (status, json): (Int, JSONValue) =
            switch await answer?(body) ?? .failure(StubFailure(status: 404, code: "not_found")) {
            case .success(let json): (200, json)
            case .failure(let f): (f.status, ["error": ["code": .string(f.code), "message": .string("The stub says \(f.code).")]])
            }
        return (
            Data(json.jsonString().utf8),
            HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["content-type": "application/json"])!)
    }

    func stream(for request: URLRequest) async throws -> HTTPStream { throw ApiFailure(0, "network", "no streams here") }
}
