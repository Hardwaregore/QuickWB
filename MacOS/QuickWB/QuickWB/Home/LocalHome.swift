import Foundation

/// The boards kept on this Mac, for the home page of somebody who is not signed in (localBackend of
/// src/home/backends.ts). As they were saved last.
@MainActor final class LocalHome: HomeBackend {
    private let db: LocalDatabase
    private let theme: () -> ThemeName

    init(_ db: LocalDatabase, theme: @escaping () -> ThemeName) {
        self.db = db
        self.theme = theme
    }

    /// Clears away the files left over from boards that were changed since.
    static func open(_ db: LocalDatabase, theme: @escaping () -> ThemeName) async -> LocalHome {
        try? await LocalBoards.withCleanupLock(db) { await LocalBoards.removeOrphans(db) }
        return LocalHome(db, theme: theme)
    }

    /// Where this Mac's boards are; nil when there is no usable storage.
    static func database() async -> LocalDatabase? { try? await LocalBoards.openDb() }

    let hooks = BoardList.CardHooks(duplicate: true)
    let scope = "local"

    func list() async throws -> [HomeBoard] {
        try await LocalBoards.loadCatalog(db).boards.map { HomeBoard(id: $0.id, name: $0.name, updatedAt: $0.updatedAt) }
    }

    func thumbnail(_ id: String) async throws -> Thumbnail.Source {
        let theme = theme()
        return try await db.run { db in
            let board = LocalBoards.snapshot(db, id)
            if board.unreadable { throw BoardFileError.notABoard }
            return Thumbnail.Source(
                elements: Serialize.sanitizeDocument(board.saved?["document"]).elements,
                theme: board.saved?["theme"]?.stringValue.flatMap(ThemeName.init) ?? theme, assets: board.assets)
        }
    }

    func create(_ name: String, _ place: String?) async throws -> String {
        try await LocalBoards.createLocalBoard(db, LocalBoards.NewLocalBoard(name: name, record: record(DocumentData(elements: []))))
    }

    func rename(_ id: String, _ name: String) async throws { try await LocalBoards.renameLocalBoard(db, id, name) }

    func remove(_ id: String) async throws -> HomeRemoval { try await LocalBoards.deleteLocalBoard(db, id) == .open ? .open : .deleted }

    func importBoard(_ name: String, _ doc: DocumentData, _ assets: [Asset]) async throws -> String {
        try await LocalBoards.createLocalBoard(db, LocalBoards.NewLocalBoard(name: name, record: record(doc), assets: assets))
    }

    /// The copy's files get ids of their own.
    func duplicate(_ id: String, _ name: String) async throws -> String {
        let board = try await LocalBoards.readSnapshot(db, id)
        if board.unreadable { throw BoardFileError.notABoard }
        return try await LocalBoards.createLocalBoard(
            db, LocalBoards.NewLocalBoard(name: name, record: board.saved ?? record(DocumentData(elements: [])), assets: board.assets))
    }

    func errorText(_ error: Error) -> String {
        (error as? BoardFileError) == .notABoard ? "This board’s file is damaged and cannot be read." : "This Mac could not do that (is its storage full?)."
    }

    private func record(_ doc: DocumentData) -> JSONValue { LocalBoards.record(doc, Elements.defaultPrefs(), theme()) }
}
