import Foundation
import Observation

/// A board of this Mac that could be copied into an account.
@MainActor struct CopySource {
    /// nil: never named. Asked when the copy is made: the board on screen may have got another name by then.
    var name: String? { naming() }
    private let naming: () -> String?
    var elements: () -> [WBElement]
    var load: () async throws -> Capture

    init(name: @autoclosure @escaping () -> String?, elements: @escaping () -> [WBElement], load: @escaping () async throws -> Capture) {
        naming = name
        self.elements = elements
        self.load = load
    }
    /// The board on screen.
    init(name: @autoclosure @escaping () -> String?, store: Store) {
        self.init(name: name(), elements: { Array(store.elements) }, load: { BoardTransfer.createCapture(store)() })
    }
}

/// The screen that signing in is done from.
@MainActor struct GuestHost {
    /// The board on screen; nil on the home page.
    var current: CopySource?
    /// Its id (it is left out of the other boards).
    var currentId: String?
    /// Save what is on screen.
    var flush: () async -> Void = {}
    /// Theme and tool settings a new account takes over.
    var look: () async -> Handoff.Look
}

/// Signed out, with a server (src/account/guest.ts): boards are kept on this Mac, with a way to sign in, offered once by
/// itself on the first visit. After signing in, offers to copy this Mac's boards (except those whose very content is
/// already there) and to move its API key into the account, then opens the view again, signed in.
@MainActor @Observable final class GuestAuth {
    nonisolated static let copiedBoardName = "From this Mac"

    /// Says why this is not the account, when somebody was signed in before.
    struct Notice {
        var text: String
        var actionLabel: String
        var run: @MainActor () -> Void
        var dismiss: @MainActor () -> Void
    }
    private(set) var notice: Notice?

    @ObservationIgnored private let window: WindowModel
    @ObservationIgnored private let api: Api
    @ObservationIgnored private let startup: Startup
    @ObservationIgnored private let host: GuestHost
    @ObservationIgnored private let db: () async -> LocalDatabase?
    @ObservationIgnored private var signingIn = false

    /// nil for a visit that is signed in or has no server: there is nobody to sign in.
    init?(_ window: WindowModel, _ api: Api, _ startup: Startup, _ host: GuestHost, db: @escaping () async -> LocalDatabase? = { await LocalHome.database() }) {
        switch startup {
        case .none, .user: return nil
        case .guest, .expired, .offline: break
        }
        self.window = window
        self.api = api
        self.startup = startup
        self.host = host
        self.db = db
        notice = makeNotice()
    }

    private var username: String? {
        switch startup {
        case .expired(let name, _), .offline(let name, _): name
        case .none, .guest, .user: nil
        }
    }
    /// Unknown while the server does not answer: it says so itself then.
    private var signupAllowed: Bool { if case .offline = startup { true } else { startup.signupAllowed } }

    private func makeNotice() -> Notice? {
        let onBoard = host.current != nil
        let what = onBoard ? "This is this Mac’s own board" : "These are this Mac’s own boards"
        switch startup {
        case .expired:
            return Notice(text: "Your session expired. \(what), not your account.", actionLabel: "Sign in") { [weak self] in
                Task { await self?.signIn() }
            } dismiss: { [weak self] in
                Pointers.clearPointer()
                self?.notice = nil
            }
        case .offline(_, let serverGone):
            return Notice(text: "The server cannot be reached. \(what), not your account.", actionLabel: "Retry") { [weak window] in
                // The account does not have this Mac's board: its own last one. This one may hold what could not be stored.
                Task { if let window, await window.mayLeave(.board(id: nil)) { window.reload(onBoard ? .board(id: nil) : nil) } }
            } dismiss: { [weak self] in
                // With no server here any more there is nothing left to remind of.
                if serverGone { Pointers.clearPointer() }
                self?.notice = nil
            }
        case .none, .guest, .user: return nil
        }
    }

    /// The board's main menu.
    var accountMenu: [MenuEntry] { [.item("Sign in…", icon: .user) { [weak self] in Task { await self?.signIn() } }] }

    /// Shows the sign-in dialog if this is the first visit on this Mac.
    func prompt() {
        // Somebody who was signed in before knows where to sign in.
        guard Pointers.firstVisit(), case .guest = startup else { return }
        Task { await signIn(first: true) }
    }

    func signIn(first: Bool = false) async {
        guard !signingIn else { return }
        signingIn = true
        defer { signingIn = false }
        let view = window.viewID
        let user = first
            ? await AuthDialogs.authDialog(
                window, api, signupAllowed: signupAllowed, username: username,
                intro: "Sign in to keep your boards on this server and open them on your other devices.", cancelLabel: "Continue without signing in")
            : await AuthDialogs.authDialog(window, api, signupAllowed: signupAllowed, username: username)
        guard let user, window.viewID == view else { return }
        await host.flush()
        let pointer = Pointers.readPointer()
        var boardId = pointer?.username == user.username ? pointer?.boardId : nil
        // Signed in from here on: even quitting in the middle lands in the account.
        Pointers.writePointer(AccountPointer(username: user.username, boardId: boardId))
        let copy = await copyBoards(user)
        if let copy { boardId = copy }
        let copied = copy.flatMap { _ in host.current?.elements() }
        await moveKey()
        // The window went elsewhere, or was closed.
        guard window.viewID == view else { return }
        // What this Mac could not store (another window has the board) is only here, unless it was just copied as it is now.
        let isCopied = copied.flatMap { host.current?.elements().elementsEqual($0, by: ===) } ?? false
        if !isCopied { guard await window.mayLeave(.board(id: nil)), window.viewID == view else { return } }
        Pointers.writePointer(AccountPointer(username: user.username, boardId: boardId))
        // A board that is new in the account takes on this one's look.
        window.leaveHandoff(Handoff(username: user.username, look: await host.look()))
        // The route names a board of this Mac: the account chooses its own.
        window.reload(host.current == nil ? nil : .board(id: nil))
    }

    // MARK: copying the boards

    /// Names for the copies: their own, unnamed ones "From this Mac", "From this Mac 2", ...
    nonisolated static func copyNames(_ names: [String?]) -> [String] {
        var taken = names.compactMap { $0 }
        return names.map { name in
            if let name { return name }
            let free = LocalBoards.freeName(taken, copiedBoardName)
            taken.append(free)
            return free
        }
    }

    /// The boards kept on this Mac, except `skip`. Empty when there is no storage.
    private func storedBoards(_ skip: String?) async -> [CopySource] {
        guard let db = await db(), let boards = try? await LocalBoards.loadCatalog(db).boards else { return [] }
        var sources: [CopySource] = []
        for board in boards where board.id != skip {
            guard let read = try? await db.run({ _ -> (doc: DocumentData, prefs: Style, theme: ThemeName) in
                let record = board.record
                return (
                    Serialize.sanitizeDocument(record?["document"]), Serialize.sanitizeStyle(record?["prefs"], Elements.defaultPrefs()),
                    record?["theme"] == .string("dark") ? .dark : .light
                )
            }) else { continue }
            sources.append(CopySource(name: board.customName, elements: { read.doc.elements }) {
                let assets = try await LocalBoards.readSnapshot(db, board.id).assets
                return BoardSource(doc: read.doc, prefs: read.prefs, theme: read.theme, assets: assets).capture()
            })
        }
        return sources
    }

    /// Recognises a board in an account by its content. Sanitised, so that the same content reads the same later.
    @concurrent private static func print(_ user: User, _ elements: [WBElement]) async -> String {
        let clean = Serialize.sanitizeDocument(["elements": .array(elements.map(\.json))]).elements
        return Pointers.hashText("\(user.id)\n\(JSONValue.array(clean.map(\.json)).jsonString())")
    }

    /// Offers to copy this Mac's boards; returns the copy of the board on screen.
    private func copyBoards(_ user: User) async -> String? {
        let stored = await storedBoards(host.currentId)
        // Empty boards are left out: the first of `all` may be another one.
        let onScreen = host.current?.elements().isEmpty == false
        let all = ([host.current].compactMap { $0 } + stored).filter { !$0.elements().isEmpty }
        guard !all.isEmpty else { return nil }
        var prints: [String] = []
        for source in all { prints.append(await Self.print(user, source.elements())) }
        let before = Pointers.readCopied()
        // Copied already, and the copy is still there: nothing to ask.
        let there = before.isEmpty ? [] : Set(((try? await api.listBoards()) ?? []).map(\.id))
        let names = Self.copyNames(all.map(\.name))
        let pending = all.indices.filter { i in !before.contains { $0.print == prints[i] && there.contains($0.boardId) } }
        guard !pending.isEmpty else { return nil }
        let one = pending.count == 1
        let answer = await window.choice(
            title: one ? "Copy this board to your account?" : "Copy \(pending.count) boards to your account?",
            message: one
                ? "This Mac has a board of its own. Copy it, with its files, into your account as a new board? The copy here stays."
                : "This Mac has boards of its own. Copy them, with their files, into your account as new boards? The copies here stay.",
            choices: [Choice(false, "Not now"), Choice(true, "Copy to account", .primary)])
        guard answer == true else { return nil }
        var opened: String?
        var skipped = 0
        for (n, i) in pending.enumerated() {
            let title = one ? "Copying your board…" : "Copying your boards… (\(n + 1) of \(pending.count))"
            guard let copy = await copyOne(all[i], names[i], prints[i], title) else { continue }
            skipped += copy.skipped
            if onScreen, i == 0 { opened = copy.meta.id }
        }
        if skipped > 0 {
            _ = await window.choice(
                title: "Not everything was copied", message: "\(skipped) file(s) could not be copied. They are still on this Mac.",
                choices: [Choice(true, "OK", .primary)])
        }
        return opened
    }

    /// nil when the user gave up on it.
    private func copyOne(_ source: CopySource, _ name: String, _ print: String, _ title: String) async -> BoardTransfer.Uploaded? {
        while true {
            let busy = window.busy(title)
            do {
                defer { busy.close() }
                let copy = try await BoardTransfer.uploadBoard(api, name, try await source.load())
                if copy.skipped == 0 { Pointers.writeCopied(Copied(print: print, boardId: copy.meta.id)) }
                return copy
            } catch {
                let retry = await window.choice(
                    title: "Could not copy the board", message: "\(Api.errorText(error)) The board is still on this Mac.",
                    choices: [Choice(false, "Skip"), Choice(true, "Try again", .primary)])
                if retry != true { return nil }
            }
        }
    }

    // MARK: moving the key

    private func moveKey() async {
        // Another window may hold an account's settings: those are not this Mac's.
        guard SolveSettingsStore.solveSettingsLocation() == .mac else { return }
        let local = SolveSettingsStore.loadSolveSettings()
        if local.apiKey.isEmpty { return }
        var agreed = false
        while true {
            do {
                let kept = try await api.getSettings()
                if kept?.apiKey.isEmpty == false { return }
                if !agreed {
                    let answer = await window.choice(
                        title: "Move your API key to your account?", message: "It is stored encrypted on the server and removed from this Mac.",
                        choices: [Choice(false, "Keep it here"), Choice(true, "Move to account", .primary)])
                    if answer != true { return }
                    agreed = true
                }
                // The account's own choices (model, instructions, ...) stay; only the key moves in.
                var next = kept ?? local.account
                next.apiKey = local.apiKey
                try await api.putSettings(next)
                SolveSettingsStore.forgetBrowserSolveSettings()
                return
            } catch {
                let retry = await window.choice(
                    title: "Could not move your API key", message: "\(Api.errorText(error)) The key is still kept on this Mac, not in your account.",
                    choices: [Choice(false, "Leave it here"), Choice(true, "Try again", .primary)])
                if retry != true { return }
            }
        }
    }
}
