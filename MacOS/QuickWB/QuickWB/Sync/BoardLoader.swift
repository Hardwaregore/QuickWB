import Foundation

/// What loading and copying a board needs of the server client (Api fits).
protocol BoardApi: SyncApi {
    func listBoards() async throws -> [BoardMeta]
    func createBoard(_ name: String, _ orgId: String?) async throws -> BoardMeta
    func deleteBoard(_ id: String) async throws
    func getAsset(_ boardId: String, _ assetId: String) async throws -> Data
}

extension Api: BoardApi {}

struct BoardLoadError: Error, Equatable, LocalizedError {
    var message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct LoadedBoard: Sendable {
    /// What a record holds for the store.
    struct Read: Sendable {
        var doc = DocumentData(elements: [], camera: nil)
        var prefs = Elements.defaultPrefs()
        /// nil: the board has no saved theme.
        var theme: ThemeName?
        /// Elements the sanitiser had to drop.
        var dropped = 0
        /// Never saved yet.
        var fresh = true
    }

    var meta: BoardMeta
    var doc: DocumentData
    var prefs: Style
    var theme: ThemeName?
    var assets: [Asset]
    /// Asset ids the server has.
    var known: [String]
    /// Referenced assets this app could not get.
    var held: [String]
    /// Those of `held` the server does not have either (their upload never worked).
    var missing: [String]
    var dropped: Int
    var fresh: Bool
    /// AI tools the board's organization turned off for this user here ([] for a personal board).
    var aiOff: [AiTool]
    /// The record as the server sent it (a live board's engine starts from it).
    var record: BoardRecord
}

/// Opens a board of the signed-in user (src/account/load.ts). Everything from the server goes through the sanitisers of
/// Serialize.
///
/// A board that cannot be read (request failed, data that is not a board) throws: the caller must then not save over
/// it. An asset that cannot be downloaded does not fail the load; its id is reported in `held`, which keeps it listed
/// (and so stored) on every save; one the server never received is also in `missing`.
///
/// A shared board (the record has `live`) is opened live: its camera, preferences and theme are this person's own
/// (BoardRecord.view), falling back to the stored board's.
enum BoardLoader {
    static let firstBoardName = "My board"
    private static let downloadsAtOnce = 4

    /// The last-opened board, else the user's own newest one (not somebody else's that happened to change last), else
    /// the newest they can open, else a new "My board".
    static func chooseBoard(_ api: any BoardApi, _ lastId: String?) async throws -> BoardMeta {
        let boards = try await api.listBoards()
        if let last = boards.first(where: { $0.id == lastId }) { return last }
        // (Of equally new ones the first.)
        func newest(_ list: [BoardMeta]) -> BoardMeta? { list.reduce(nil) { best, b in best.map { b.updatedAt > $0.updatedAt ? b : $0 } ?? b } }
        if let own = newest(boards.filter { $0.access.role == .owner }) ?? newest(boards) { return own }
        return try await api.createBoard(firstBoardName, nil)
    }

    private static func themeOf(_ v: JSONValue?) -> ThemeName? { v?.stringValue.flatMap(ThemeName.init) }

    /// A live board's own view for this person (BoardRecord.view) over the stored board's.
    static func withOwnView(_ record: BoardRecord, _ read: LoadedBoard.Read) -> LoadedBoard.Read {
        guard record.live != nil, let view = record.view else { return read }
        var own = read
        if let camera = Serialize.sanitizeCamera(view.camera) { own.doc.camera = camera }
        own.prefs = Serialize.sanitizeStyle(view.prefs, read.prefs)
        own.theme = themeOf(view.theme) ?? read.theme
        return own
    }

    /// The document, preferences and theme of a record; throws BoardLoadError for anything that is not a board.
    static func readBoardData(_ record: BoardRecord) throws -> LoadedBoard.Read {
        guard let data = record.data else { return LoadedBoard.Read() }
        guard let stored = data.document["elements"]?.arrayValue?.count else {
            throw BoardLoadError("The saved board is damaged and cannot be read.")
        }
        let doc = Serialize.sanitizeDocument(data.document)
        if stored > 0, doc.elements.isEmpty { throw BoardLoadError("Nothing on the saved board can be read.") }
        return LoadedBoard.Read(
            doc: doc, prefs: Serialize.sanitizeStyle(data.prefs, Elements.defaultPrefs()), theme: themeOf(data.theme),
            dropped: stored - doc.elements.count, fresh: false)
    }

    /// Download one asset, trying again once after a passing failure. nil when it cannot be had.
    static func downloadAsset(_ api: any BoardApi, _ boardId: String, _ meta: AssetMeta) async throws -> Asset? {
        for _ in 0..<2 {
            do {
                return Asset(id: meta.id, data: try await api.getAsset(boardId, meta.id), mime: meta.mime, name: meta.name)
            } catch {
                // An ended session is not a missing file: the whole load has to be redone.
                if error is CancellationError || (error as? ApiFailure)?.status == 401 { throw error }
                if !Api.isTransient(error) { break }
            }
        }
        return nil
    }

    @concurrent static func loadBoard(
        _ api: any BoardApi, _ id: String, _ progress: (@MainActor @Sendable (_ done: Int, _ total: Int) -> Void)? = nil
    ) async throws -> LoadedBoard {
        let record = try await api.getBoard(id)
        let read = withOwnView(record, try readBoardData(record))
        let files = Dictionary(record.assets.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        let needed = OrderedIds(read.doc.elements.compactMap(\.assetId)).list
        var got = [Asset?](repeating: nil, count: needed.count)
        try await withThrowingTaskGroup(of: (Int, Asset?).self) { group in
            func start(_ i: Int) {
                let meta = files[needed[i]]
                group.addTask { (i, try await meta.asyncMap { try await downloadAsset(api, id, $0) } ?? nil) }
            }
            for i in needed.indices.prefix(downloadsAtOnce) { start(i) }
            var done = 0
            while let (i, asset) = try await group.next() {
                got[i] = asset
                done += 1
                if done + downloadsAtOnce <= needed.count { start(done + downloadsAtOnce - 1) }
                await progress?(done, needed.count)
            }
        }
        let held = needed.indices.filter { got[$0] == nil }.map { needed[$0] }
        return LoadedBoard(
            meta: record.meta, doc: read.doc, prefs: read.prefs, theme: read.theme, assets: got.compactMap { $0 },
            known: record.assets.map(\.id), held: held, missing: held.filter { files[$0] == nil }, dropped: read.dropped, fresh: read.fresh,
            aiOff: record.aiOff, record: record)
    }
}

private extension Optional {
    func asyncMap<T>(_ body: (Wrapped) async throws -> T) async rethrows -> T? {
        if let value = self { return try await body(value) }
        return nil
    }
}

extension StylePatch {
    /// Every field of a loaded board's preferences, for Store.setPrefs.
    init(_ s: Style) {
        self.init(
            stroke: s.stroke, fill: s.fill, strokeWidth: s.strokeWidth, dash: s.dash, opacity: s.opacity, fontSize: s.fontSize,
            fontFamily: s.fontFamily, textAlign: s.textAlign, arrowStart: s.arrowStart, arrowEnd: s.arrowEnd, cornerRadius: s.cornerRadius)
    }
}
