import AppKit
import SwiftUI
import XCTest
@testable import QuickWB

/// A home page's boards, made up by a test. Everything asked of it is kept in `calls`.
@MainActor final class HomeFakeBackend: HomeBackend {
    struct Refusal: Error { var text = "The fake refuses." }

    var hooks = BoardList.CardHooks(share: true, duplicate: true, leave: true)
    var scope = "home-test-\(UUID().uuidString)"
    var boards: [HomeBoard] = []
    var places: [HomeDestination] = []
    var said: [HomeNotice] = []
    var sources: [String: Thumbnail.Source] = [:]
    var calls: [String] = []
    /// The next call of this name throws.
    var failing: [String: Error] = [:]
    var isOffline = false
    /// `failed` deals with every failure (the session ended).
    var ended = false
    var stillOpen = false
    /// Holds a call of this name until it is let go.
    var held: [String: CheckedContinuation<Void, Never>] = [:]
    var hold: Set<String> = []
    private var made = 0

    private func call(_ name: String, _ what: String = "") async throws {
        calls.append(what.isEmpty ? name : "\(name) \(what)")
        if hold.contains(name) { await withCheckedContinuation { held[name] = $0 } }
        if let error = failing.removeValue(forKey: name) { throw error }
    }
    func release(_ name: String) {
        hold.remove(name)
        held.removeValue(forKey: name)?.resume()
    }

    func list() async throws -> [HomeBoard] { try await call("list"); return boards }
    func thumbnail(_ id: String) async throws -> Thumbnail.Source {
        try await call("thumbnail", id)
        return sources[id] ?? Thumbnail.Source(elements: [], theme: .light)
    }
    private func add(_ name: String) -> String {
        made += 1
        boards.append(HomeBoard(id: "new\(made)", name: name, updatedAt: 9e12 + Double(made)))
        return "new\(made)"
    }
    func create(_ name: String, _ place: String?) async throws -> String { try await call("create", "\(name) @\(place ?? "me")"); return add(name) }
    func rename(_ id: String, _ name: String) async throws {
        try await call("rename", "\(id) \(name)")
        if let i = boards.firstIndex(where: { $0.id == id }) { boards[i].name = name }
    }
    func remove(_ id: String) async throws -> HomeRemoval {
        try await call("remove", id)
        if stillOpen { return .open }
        boards.removeAll { $0.id == id }
        return .deleted
    }
    func importBoard(_ name: String, _ doc: DocumentData, _ assets: [Asset]) async throws -> String {
        try await call("import", "\(name) \(doc.elements.count)")
        return add(name)
    }
    func duplicate(_ id: String, _ name: String) async throws -> String { try await call("duplicate", "\(id) \(name)"); return add(name) }
    func share(_ id: String) async throws { try await call("share", id) }
    func leave(_ id: String) async throws {
        try await call("leave", id)
        boards.removeAll { $0.id == id }
    }
    func destinations() async throws -> [HomeDestination] { try await call("destinations"); return places }
    func notices() async throws -> [HomeNotice] { try await call("notices"); return said }
    func failed(_ error: Error) -> Bool { ended }
    func offline(_ error: Error) -> Bool { isOffline }
    func errorText(_ error: Error) -> String { (error as? Refusal)?.text ?? "Something else: \(error)" }
}

/// A home page without a screen.
@MainActor final class HomeBench {
    let window = WindowModel(route: .home)
    let backend = HomeFakeBackend()
    let cache = ThumbnailCache()
    var clock = 1_780_000_000_000.0
    var menus: [[MenuEntry]] = []
    lazy var model: HomeModel = {
        let model = HomeModel(window: window, place: "Saved on this Mac.", cache: cache) { [weak self] in self?.clock ?? 0 }
        model.popUp = { [weak self] in self?.menus.append($0) }
        return model
    }()

    init(_ names: String...) {
        backend.boards = names.enumerated().map { HomeBoard(id: $1.lowercased(), name: $1, updatedAt: 1_779_000_000_000 - Double($0) * 1000) }
    }

    func loaded(file: StaticString = #filePath, line: UInt = #line) async throws -> HomeModel {
        model.start(backend)
        try await HomeBench.wait("the list", file: file, line: line) { self.model.phase == .ready }
        return model
    }
    /// Nothing is being done any more.
    func settled(file: StaticString = #filePath, line: UInt = #line) async throws {
        try await HomeBench.wait("rest", file: file, line: line) { !self.model.busy }
    }
    var toasts: [String] { window.toasts.map(\.message) }
    var ids: [String] { model.sections.flatMap(\.cards).map(\.id) }

    static func wait(_ what: String, seconds: Double = 5, file: StaticString = #filePath, line: UInt = #line, _ done: () -> Bool) async throws {
        for _ in 0..<Int(seconds * 200) {
            if done() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("never happened: \(what)", file: file, line: line)
        throw CancellationError()
    }

    /// The dialog in front, as the view it is.
    static func dialog<V>(_ window: WindowModel, file: StaticString = #filePath, line: UInt = #line) async throws -> V {
        try await wait("a dialog", file: file, line: line) { find(window) as V? != nil }
        return try XCTUnwrap(find(window), file: file, line: line)
    }
    private static func find<V>(_ window: WindowModel) -> V? {
        func look(_ value: Any, _ depth: Int) -> V? {
            if let hit = value as? V { return hit }
            guard depth > 0 else { return nil }
            var mirror: Mirror? = Mirror(reflecting: value)
            while let m = mirror {
                for child in m.children { if let hit = look(child.value, depth - 1) { return hit } }
                mirror = m.superclassMirror
            }
            return nil
        }
        return window.modals.last.flatMap { look($0.view, 4) }
    }
    /// Answers the question that comes up next; the question comes back.
    @discardableResult static func answer(_ window: WindowModel, _ yes: Bool, file: StaticString = #filePath, line: UInt = #line) async throws -> Kit.ConfirmDialog {
        let dialog: Kit.ConfirmDialog = try await dialog(window, file: file, line: line)
        dialog.finish(yes)
        return dialog
    }
    /// The same for a question with named answers.
    @discardableResult static func choose(_ window: WindowModel, _ label: String, file: StaticString = #filePath, line: UInt = #line) async throws -> Kit.ChoiceDialog<Bool> {
        let dialog: Kit.ChoiceDialog<Bool> = try await dialog(window, file: file, line: line)
        dialog.finish(try XCTUnwrap(dialog.choices.first { $0.label == label }, "no \(label) in \(dialog.choices.map(\.label))", file: file, line: line).value)
        return dialog
    }
    /// Types into the prompt that is open and presses its button.
    static func submit(_ window: WindowModel, _ text: String, file: StaticString = #filePath, line: UInt = #line) async throws -> String {
        let form: Kit.FormDialog<Kit.PromptField> = try await dialog(window, file: file, line: line)
        form.content.typed.text = text
        let problem = try await form.submit()
        if problem.isEmpty { form.finish(true) }
        return problem
    }

    /// A file named `name` with this board in it.
    static func file(_ name: String, _ elements: [WBElement] = [], raw: String? = nil) throws -> URL {
        let folder = TestSupport.scratch.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appending(path: name)
        if let raw { try Data(raw.utf8).write(to: url) } else { try Serialize.writeBoard(DocumentData(elements: elements), [], to: url) }
        return url
    }

    nonisolated static func rect(_ id: String = Elements.newId(), _ x: Double = 0, _ y: Double = 0, _ w: Double = 200, _ h: Double = 120) -> WBElement {
        WBElement(ElementData(id: id, x: x, y: y, w: w, h: h, style: Elements.defaultPrefs(), content: .shape(.rect, text: "")))
    }
}

extension [MenuEntry] {
    var homeLabels: [String] {
        map {
            switch $0 {
            case .separator: "-"
            case .heading(let t): "# \(t)"
            case .note(let t): "~ \(t)"
            case .item(let i): i.label
            }
        }
    }
    @MainActor func homeChoose(_ label: String, file: StaticString = #filePath, line: UInt = #line) throws {
        for case .item(let item) in self where item.label == label { return item.onSelect() }
        XCTFail("no \(label) in \(homeLabels)", file: file, line: line)
    }
}
