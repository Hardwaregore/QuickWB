import AppKit
import Observation
import SwiftUI
import UniformTypeIdentifiers

/// One card of the home page: made once per board, then only updated.
@MainActor @Observable final class HomeCard: Identifiable {
    enum Preview { case loading, ready, empty, error }

    let id: String
    fileprivate(set) var board: HomeBoard
    fileprivate(set) var preview = Preview.loading
    /// Stays until the next one is whole.
    fileprivate(set) var image: CGImage?
    /// Something is being done with its board.
    fileprivate(set) var busy = false

    /// `updatedAt` of the board when its thumbnail was drawn; nil = not drawn yet.
    @ObservationIgnored fileprivate var drawn: Double?
    /// Views on or close to the screen that show it: one, or for a moment two when it moves to another group.
    @ObservationIgnored fileprivate var views = 0
    fileprivate var near: Bool { views > 0 }
    /// Where its menu opens from the keyboard.
    @ObservationIgnored let anchor = ViewAnchor()

    fileprivate init(_ board: HomeBoard) { id = board.id; self.board = board }

    fileprivate func show(_ picture: ThumbnailCache.Picture) {
        drawn = picture.stamp
        image = picture.image
        preview = picture.image == nil ? .empty : .ready
    }
}

/// The home page without its views (src/home/home.ts): every board the user can open, grouped, sorted and searched, and
/// what can be done with them. Where the boards are (this Mac, the account) is the backend's business; the grouping, the
/// order, the search and which actions a card offers are in BoardList. One per window view; HomeScreen owns it.
@MainActor @Observable final class HomeModel {
    enum Phase: Equatable {
        case loading
        case ready
        /// The first list could not be had.
        case failed(offline: Bool, text: String)
        /// This Mac cannot store boards.
        case noStorage
    }

    /// A group as it is on show: with a search on, only what matches.
    struct Section: Identifiable {
        let group: BoardList.BoardGroup
        let cards: [HomeCard]
        var id: String { group.key }
    }

    enum Key { case left, right, up, down, home, end }

    let window: WindowModel
    /// One line under the app's name, saying where the boards are.
    let place: String

    private(set) var phase = Phase.loading
    private(set) var boards: [HomeBoard] = []
    private(set) var sections: [Section] = []
    /// The user has no boards of their own, and nothing is searched for.
    private(set) var noneMine = false
    /// Boards that are not in the user's own group.
    private(set) var others = 0
    private(set) var notices: [HomeNotice] = []
    /// The boards on show may be out of date: the last refresh failed. Says why.
    private(set) var stale: String?
    /// What VoiceOver was told last.
    private(set) var status = ""
    /// For "2 hours ago".
    private(set) var now: Double
    /// One action at a time.
    private(set) var busy = false
    /// The New board button waits: its board is being made, or where it can go is still being read.
    private(set) var making = false

    var query = "" { didSet { if query != oldValue { terms = BoardList.searchTerms(query); arrange() } } }
    var order: BoardList.SortOrder {
        didSet {
            guard order != oldValue else { return }
            LocalStorage.set(order.rawValue, Self.sortKey)
            sort()
        }
    }
    /// Cards beside each other: the view knows.
    @ObservationIgnored var columns = 1

    /// The card the keyboard is on.
    private(set) var current: String?
    /// The keyboard goes to the cards / the search field: the view follows these counters.
    private(set) var cardFocus = 0
    private(set) var searchFocus = 0

    @ObservationIgnored private(set) var backend: (any HomeBackend)?
    @ObservationIgnored private var cards: [String: HomeCard] = [:]
    @ObservationIgnored private var groups: [BoardList.BoardGroup] = []
    @ObservationIgnored private var terms: [String] = []
    @ObservationIgnored private var places: Task<[HomeDestination], Never>?
    /// Notices that came before the first list: they go up together with it, so that the page changes once.
    @ObservationIgnored private var early: [HomeNotice]?
    @ObservationIgnored private var asked = 0
    @ObservationIgnored private var shown = 0
    @ObservationIgnored private var asking = false
    @ObservationIgnored private var waiting: [(files: [URL], open: Bool)] = []
    @ObservationIgnored private var wanted: [HomeCard] = []
    @ObservationIgnored private var drawing = 0
    @ObservationIgnored private(set) var gone = false
    @ObservationIgnored private var clock: Task<Void, Never>?

    /// Opens a menu under the New board button.
    @ObservationIgnored let newAnchor = ViewAnchor()
    @ObservationIgnored lazy var popUp: ([MenuEntry]) -> Void = { [newAnchor] entries in
        if let view = newAnchor.view { KitMenu.popUp(entries, under: view) }
    }
    @ObservationIgnored lazy var pickFiles: () async -> [URL] = { [weak window] in await HomeModel.pickBoardFiles(window?.nsWindow) }
    @ObservationIgnored private let cache: ThumbnailCache
    @ObservationIgnored private let clockNow: () -> Double

    private static let sortKey = "quickwb.home.sort"
    static let skeletons = 8
    static let tick: Duration = .seconds(30)
    /// The first list waits this long for the notices, so that they do not push the boards down a moment after these appear.
    static let noticeHold: Duration = .milliseconds(300)
    /// Thumbnails being made at the same time: each holds a board's decoded images meanwhile.
    private static let drawingAtOnce = 3
    private static let heldPictures = 100

    init(window: WindowModel, place: String, cache: ThumbnailCache? = nil, now: @escaping () -> Double = { Format.nowMs }) {
        self.window = window
        self.place = place
        self.cache = cache ?? .shared
        clockNow = now
        self.now = now()
        order = BoardList.toSortOrder(LocalStorage.string(Self.sortKey))
        HomeModel.open.setObject(self, forKey: window)
    }

    private static let open = NSMapTable<WindowModel, HomeModel>.weakToWeakObjects()
    /// The home page a window shows, for the menu bar.
    static func on(_ window: WindowModel?) -> HomeModel? { window.flatMap(open.object(forKey:)).flatMap { $0.gone ? nil : $0 } }

    /// nil: this Mac has no storage for boards.
    func start(_ backend: (any HomeBackend)?) {
        guard !gone, self.backend == nil else { return }
        guard let backend else {
            phase = .noStorage
            return say("This Mac cannot store boards.")
        }
        self.backend = backend
        clock = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: HomeModel.tick)
                if let self { self.now = self.clockNow() }
            }
        }
        load()
        takeWaiting()
    }

    /// The view was thrown away.
    func dispose() {
        gone = true
        clock?.cancel()
        wanted = []
        waiting = []
        if HomeModel.open.object(forKey: window) === self { HomeModel.open.removeObject(forKey: window) }
    }

    /// The search, the sort and the buttons work.
    var enabled: Bool { phase != .noStorage }

    // MARK: saying things

    private func say(_ text: String) {
        guard status != text else { return }
        status = text
        AccessibilityNotification.Announcement(text).post()
    }

    /// Nothing is said about a failure that a reload answers.
    private func dealtWith(_ error: Error) -> Bool { gone || error is CancellationError || backend?.failed(error) == true }

    private func fail(_ error: Error) {
        guard let backend, !dealtWith(error) else { return }
        window.toast(backend.errorText(error), .error)
    }

    /// One action at a time: another one asked for meanwhile is dropped.
    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy, !gone, backend != nil else { return }
        busy = true
        Task.immediate {
            do { try await work() } catch { fail(error) }
            busy = false
            takeWaiting()
        }
    }

    // MARK: the list

    /// `beside`: what should be on the page before the boards are (the notices of a first load), given a moment to get there.
    private func refresh(beside: Task<Void, Never>? = nil) async throws {
        guard let backend else { return }
        asked += 1
        let mine = asked
        let next = try await backend.list()
        if let beside { await Self.wait(for: beside, atMost: Self.noticeHold) }
        // An answer that a later one overtook says nothing new.
        guard !gone, mine > shown else { return }
        shown = mine
        now = clockNow()
        if phase == .ready, next == boards { return }
        boards = next
        phase = .ready
        if let early { notices = early }
        early = nil
        let listed = Set(next.map(\.id))
        for (id, card) in cards where !listed.contains(id) {
            wanted.removeAll { $0 === card }
            cards[id] = nil
        }
        for board in next {
            if let card = cards[board.id] {
                if card.board != board { card.board = board }
            } else {
                cards[board.id] = HomeCard(board)
            }
        }
        sort()
        for card in cards.values where card.near { want(card) }
    }

    private static func wait(for task: Task<Void, Never>, atMost time: Duration) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            var open = true
            let finish = { @MainActor in
                if open { done.resume() }
                open = false
            }
            Task { await task.value; finish() }
            Task { try? await Task.sleep(for: time); finish() }
        }
    }

    /// What comes beside the boards: notices, and where a new board can go. Neither may keep the list from showing.
    private func extras() async {
        guard let backend else { return }
        places = Task { (try? await backend.destinations()) ?? [] }
        do {
            let found = try await backend.notices()
            if gone { return }
            if phase == .ready { notices = found } else { early = found }
        } catch {
            _ = dealtWith(error)
        }
    }

    /// The first load, and "Try again" after it failed.
    func load() {
        guard backend != nil else { return }
        phase = .loading
        say("Loading your boards…")
        let beside = Task { await extras() }
        Task {
            do {
                try await refresh(beside: beside)
                stale = nil
            } catch {
                guard !dealtWith(error), let backend else { return }
                let offline = backend.offline(error)
                phase = .failed(offline: offline, text: backend.errorText(error))
                say(offline ? "You are offline. Your boards could not be loaded." : "Could not load your boards.")
            }
        }
    }

    /// Read everything again, keeping what is on show when that fails.
    func reload() {
        guard let backend, !gone else { return }
        guard phase == .ready else {
            if phase != .loading { load() }
            return
        }
        Task {
            do {
                try await refresh()
                stale = nil
            } catch {
                if dealtWith(error) { return }
                stale = (backend.offline(error) ? "You are offline." : "The list could not be refreshed.")
                    + " These are your boards as they were when last loaded."
            }
        }
        Task { await extras() }
    }

    /// Back at this window, or back online: a board may have changed elsewhere.
    func cameBack() {
        now = clockNow()
        if !busy, !window.hasModal { reload() }
    }

    private func sort() {
        groups = BoardList.groupBoards(boards, order)
        arrange()
    }

    /// Leaves out what the search does not match; says how much is left.
    private func arrange() {
        guard phase == .ready else { return }
        var total = 0
        sections = groups.compactMap { group in
            let hits = group.boards.filter { BoardList.matchesSearch($0.name, terms) }.compactMap { cards[$0.id] }
            total += hits.count
            // The user's own group stays while nothing is searched for: that is where a first board is offered.
            return hits.isEmpty && (group.kind != .mine || !terms.isEmpty) ? nil : Section(group: group, cards: hits)
        }
        others = groups.reduce(0) { $1.kind == .mine ? $0 : $0 + $1.boards.count }
        noneMine = terms.isEmpty && groups.first?.boards.isEmpty == true
        if let current, !sections.contains(where: { $0.cards.contains { $0.id == current } }) { self.current = nil }
        if terms.isEmpty { say(boards.count == 1 ? "1 board" : "\(boards.count) boards") }
        else { say(total == 1 ? "1 board matches" : "\(total) boards match") }
    }

    var searching: Bool { !terms.isEmpty }

    // MARK: thumbnails

    /// A card came near the visible part of the page, or went away from it.
    func near(_ card: HomeCard, _ near: Bool) {
        card.views += near ? 1 : -1
        if card.near {
            if card.drawn == nil, let backend, let picture = cache.picture(backend.scope, card.id) { card.show(picture) }
            want(card)
        } else {
            wanted.removeAll { $0 === card }
            // With very many boards the cache alone decides how many pictures stay.
            if cards.count > Self.heldPictures, card.image != nil {
                card.image = nil
                card.drawn = nil
                card.preview = .loading
            }
        }
    }

    private func want(_ card: HomeCard) {
        guard card.drawn != card.board.updatedAt, !wanted.contains(where: { $0 === card }) else { return }
        wanted.append(card)
        pump()
    }

    private func pump() {
        while drawing < Self.drawingAtOnce, !wanted.isEmpty, !gone, let backend {
            let card = wanted.removeFirst()
            drawing += 1
            Task {
                await draw(card, backend)
                drawing -= 1
                pump()
            }
        }
    }

    private func draw(_ card: HomeCard, _ backend: any HomeBackend) async {
        let stamp = card.board.updatedAt
        do {
            let source = try await backend.thumbnail(card.id)
            if gone { return }
            let ratio = Double(window.nsWindow?.backingScaleFactor ?? 2)
            let image = await Thumbnail.drawThumbnail(source, pixelRatio: ratio)
            if !source.elements.isEmpty, image == nil { throw CocoaError(.featureUnsupported) }
            let picture = ThumbnailCache.Picture(image: source.elements.isEmpty ? nil : image, stamp: stamp)
            cache.keep(picture, backend.scope, card.id)
            card.show(picture)
        } catch {
            if gone || error is CancellationError { return }
            card.drawn = stamp
            // A picture that is there stays, out of date as it may be.
            if card.image == nil { card.preview = .error }
            _ = backend.failed(error)
        }
        // It changed again meanwhile.
        if card.near, card.board.updatedAt != stamp { want(card) }
    }

    // MARK: the keyboard

    private var rows: [[HomeCard]] {
        let n = max(1, columns)
        return sections.flatMap { s in stride(from: 0, to: s.cards.count, by: n).map { Array(s.cards[$0..<min(s.cards.count, $0 + n)]) } }
    }

    var currentCard: HomeCard? { current.flatMap { cards[$0] } }

    /// Arrow keys: the next and previous card, and the nearest one in the row below or above. The first card when the
    /// keyboard is on none yet.
    func step(_ key: Key) {
        let rows = rows
        let all = rows.flatMap { $0 }
        guard let first = all.first else { return }
        guard let at = all.firstIndex(where: { $0.id == current }) else {
            current = key == .end ? all.last?.id : first.id
            return
        }
        switch key {
        case .left: if at > 0 { current = all[at - 1].id }
        case .right: if at + 1 < all.count { current = all[at + 1].id }
        case .home: current = first.id
        case .end: current = all.last?.id
        case .up, .down:
            guard let row = rows.firstIndex(where: { $0.contains { $0.id == current } }), let column = rows[row].firstIndex(where: { $0.id == current }) else { return }
            let next = key == .down ? row + 1 : row - 1
            if rows.indices.contains(next) { current = rows[next][min(column, rows[next].count - 1)].id }
        }
    }

    /// The keyboard moves to the cards: to this one if it is on show, else the one it was on, or the first.
    func focusCards(_ id: String? = nil, first: Bool = false) {
        let all = sections.flatMap(\.cards)
        if first { current = nil }
        if let id {
            guard all.contains(where: { $0.id == id }) else { return }
            current = id
        }
        if !all.contains(where: { $0.id == current }) { current = all.first?.id }
        cardFocus += 1
    }
    /// The keyboard is with the cards, on none: the next arrow key starts at the first.
    func leaveCards() {
        current = nil
        cardFocus += 1
    }
    /// "/": to the search field, all of it selected.
    func focusSearch() { if enabled { searchFocus += 1 } }
    func clearSearch() {
        query = ""
        focusSearch()
    }

    // MARK: cards

    func actions(_ board: HomeBoard) -> [BoardList.CardAction] { BoardList.cardActions(board, backend?.hooks ?? BoardList.CardHooks()) }

    func act(_ action: BoardList.CardAction, _ board: HomeBoard) {
        guard actions(board).contains(action) else { return }
        switch action {
        case .open: open(board.id)
        case .rename: rename(board)
        case .share: share(board)
        case .duplicate: duplicate(board)
        case .leave: leave(board)
        case .delete: remove(board)
        }
    }

    func menu(_ card: HomeCard) -> [MenuEntry] {
        let board = card.board
        var entries: [MenuEntry] = []
        for action in actions(board) {
            if action == .leave || action == .delete { entries.append(.separator) }
            entries.append(.item(action.label, icon: action.icon, keys: action.keys, danger: action == .delete) { [weak self] in self?.act(action, board) })
            if action == .open { entries.append(.item("Open in New Window") { [weak self] in self?.open(board.id, newWindow: true) }) }
        }
        return entries
    }

    /// A board that another window shows is not opened twice: that window comes to the front.
    func open(_ id: String, newWindow: Bool = false) {
        let route = Route.board(id: id)
        let app = AppModel.shared
        if newWindow || app.windows.contains(where: { $0 !== window && $0.nsWindow != nil && Route.hashFor($0.route) == Route.hashFor(route) }) {
            app.showRoute(route)
        } else {
            Task { await window.go(route) }
        }
    }

    /// A card shows that something is being done with its board.
    private func working<T>(_ board: HomeBoard, _ what: String, _ work: () async throws -> T) async rethrows -> T {
        let card = cards[board.id]
        card?.busy = true
        defer { card?.busy = false }
        say(what)
        return try await work()
    }

    // MARK: actions

    /// Asks where, when there is a choice.
    func newBoard() {
        guard let backend, !asking, !busy, !gone else { return }
        asking = true
        making = true
        Task.immediate {
            let found = await places?.value ?? []
            asking = false
            making = false
            if gone { return }
            if found.count < 2 { return create(found.first?.id, backend) }
            popUp([.heading("New board in")] + found.map { place in
                .item(place.name, icon: place.id == nil ? .user : .building) { [weak self] in self?.create(place.id, backend) }
            })
        }
    }

    private func create(_ place: String?, _ backend: any HomeBackend) {
        run { [self] in
            making = true
            defer { making = false }
            open(try await backend.create(LocalBoards.freeName(boards.map(\.name)), place))
        }
    }

    func rename(_ board: HomeBoard) {
        guard let backend, !busy, !window.hasModal else { return }
        Task {
            _ = await window.prompt(
                title: "Rename board", label: "Board name", value: board.name, maxLength: Contract.boardNameMax, confirmLabel: "Rename"
            ) { [self] name in
                if name.isEmpty || name == board.name { return "" }
                do {
                    try await backend.rename(board.id, name)
                    try await refresh()
                } catch {
                    if dealtWith(error) { return "" }
                    let text = backend.errorText(error)
                    return text.isEmpty ? "Could not rename the board." : text
                }
                return ""
            }
            focusAgain(board.id)
        }
    }

    /// Back to where it was asked for, wherever the card is now; not when the mouse did it.
    private func focusAgain(_ id: String) { if current != nil { focusCards(id) } }

    private func share(_ board: HomeBoard) {
        run { [self] in
            try await backend?.share(board.id)
            try await refresh()
        }
    }

    private func duplicate(_ board: HomeBoard) {
        run { [self] in
            guard let backend else { return }
            let name = BoardList.copyName(board.name, boards.map(\.name))
            let id = try await working(board, "Duplicating \(board.name)") { try await backend.duplicate(board.id, name) }
            try await refresh()
            window.toast("Duplicated as “\(name)”")
            focusCards(id)
        }
    }

    /// The keyboard goes to the card that takes the place of one that went away.
    private func afterGone(_ board: HomeBoard) async throws {
        let all = sections.flatMap(\.cards).map(\.id)
        let at = all.firstIndex(of: board.id)
        let neighbour = at.flatMap { $0 + 1 < all.count ? all[$0 + 1] : $0 > 0 ? all[$0 - 1] : nil }
        let byKeyboard = current == board.id
        if let backend { cache.forget(backend.scope, board.id) }
        try await refresh()
        if byKeyboard { if let neighbour { focusCards(neighbour) } else { leaveCards() } }
    }

    private func leave(_ board: HomeBoard) {
        run { [self] in
            let owner = board.owner.map(AvatarView.displayNameOf) ?? "Its owner"
            let sure = await window.confirm(
                title: "Leave this board?",
                message: "“\(board.name)” goes from your boards and you can no longer open it. \(owner) can invite you again.",
                confirmLabel: "Leave board", danger: true)
            guard sure, let backend else { return }
            try await working(board, "Leaving \(board.name)") { try await backend.leave(board.id) }
            try await afterGone(board)
        }
    }

    private func remove(_ board: HomeBoard) {
        run { [self] in
            let whose = BoardList.isMine(board) ? "" : board.owner.map { "\(AvatarView.displayNameOf($0))’s board " } ?? ""
            let everyone = board.shared ? " for everyone who can open it" : ""
            let sure = await window.confirm(
                title: "Delete this board?",
                message: "\(whose)“\(board.name)” and its files are removed for good\(everyone). This cannot be undone.",
                confirmLabel: "Delete board", danger: true)
            guard sure, let backend else { return }
            if try await working(board, "Deleting \(board.name)", { try await backend.remove(board.id) }) == .open {
                return window.toast("“\(board.name)” is open in another window. Close it there first.", .error)
            }
            try await afterGone(board)
        }
    }

    func answer(_ action: HomeNotice.Action) {
        run { [self] in
            if let q = action.confirm {
                guard await window.confirm(title: q.title, message: q.message, confirmLabel: q.confirmLabel, danger: true) else { return }
            }
            do {
                try await action.run()
            } catch {
                guard !dealtWith(error), let backend else { return }
                window.toast(action.errorText?(error) ?? backend.errorText(error), .error)
            }
            // Also after a failure: what failed is usually a notice that no longer applies.
            async let beside: Void = extras()
            try await refresh()
            await beside
        }
    }

    // MARK: importing

    static let boardFile = "." + Constants.fileExtension

    /// Adds .qwb files as new boards. `open`: a single one (opened from Finder) is shown afterwards. Waits for an action
    /// that is going on.
    func importFiles(_ files: [URL], open: Bool = false) {
        guard !files.isEmpty, !gone else { return }
        waiting.append((files, open))
        takeWaiting()
    }

    private func takeWaiting() {
        guard !busy, !gone, backend != nil, !waiting.isEmpty else { return }
        let next = waiting.removeFirst()
        run { [self] in
            var added: [String] = []
            for file in next.files { if let id = await importFile(file) { added.append(id) } }
            // Also after a failure: part of a board may have arrived.
            try await refresh()
            if next.open, added.count == 1, waiting.isEmpty { return self.open(added[0]) }
            if !added.isEmpty { window.toast(added.count == 1 ? "Board imported" : "\(added.count) boards imported") }
        }
    }

    /// The new board's id; nil when the file did not become one.
    private func importFile(_ file: URL) async -> String? {
        guard let backend else { return nil }
        let read: (doc: DocumentData, assets: [Asset])
        do {
            read = try await Self.read(file)
        } catch {
            window.toast((error as? BoardFileError)?.message ?? "Could not open that file.", .error)
            return nil
        }
        do {
            return try await backend.importBoard(BoardList.importName(file.lastPathComponent), read.doc, read.assets)
        } catch {
            fail(error)
            return nil
        }
    }

    @concurrent private static func read(_ file: URL) async throws -> (doc: DocumentData, assets: [Asset]) {
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        return try Serialize.readBoard(file)
    }

    func pickImport() async {
        guard backend != nil, !busy else { return }
        importFiles(await pickFiles())
    }

    /// Files dropped on the page. False: a dialog is open.
    func drop(_ files: [URL]) -> Bool {
        guard backend != nil, !window.hasModal, !files.isEmpty else { return false }
        let boards = files.filter { $0.lastPathComponent.lowercased().hasSuffix(Self.boardFile) }
        if boards.isEmpty {
            window.toast("Only \(Self.boardFile) board files can be added here. Open a board to add other files to it.", .error)
        } else {
            importFiles(boards)
        }
        return !boards.isEmpty
    }
}

extension BoardList.CardAction {
    var label: String {
        switch self {
        case .open: "Open"
        case .rename: "Rename…"
        case .share: "Share…"
        case .duplicate: "Duplicate"
        case .leave: "Leave…"
        case .delete: "Delete…"
        }
    }
    var icon: Icon {
        switch self {
        case .open: .open
        case .rename: .pencil
        case .share: .people
        case .duplicate: .duplicate
        case .leave: .signout
        case .delete: .trash
        }
    }
    /// The key that does it on a card.
    var keys: String? {
        switch self {
        case .open: "Enter"
        case .rename: "F2"
        case .delete: "Backspace"
        case .share, .duplicate, .leave: nil
        }
    }
}

extension HomeModel {
    /// The files chosen in the system's own dialog.
    fileprivate static func pickBoardFiles(_ window: NSWindow?) async -> [URL] {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(Constants.boardUTI), UTType(filenameExtension: Constants.fileExtension), .json].compactMap { $0 }
        panel.allowsMultipleSelection = true
        panel.message = "Choose \(boardFile) files to add as new boards."
        panel.prompt = "Import"
        let answer = if let window { await panel.beginSheetModal(for: window) } else { await panel.begin() }
        return answer == .OK ? panel.urls : []
    }
}
