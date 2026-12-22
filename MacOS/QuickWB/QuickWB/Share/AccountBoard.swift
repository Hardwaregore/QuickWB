import Foundation
import Observation
import os
import SwiftUI

private let log = Logger(subsystem: "QuickWB", category: "share")

/// Opens a board of the account (openAccountBoard of src/account/account.ts): loads it and the account's settings from
/// the server, with a card saying so. A failure stays on the card (Retry, another board, sign out) until a board was
/// loaded; until then nothing is put on screen that could be saved over an unread board.
@MainActor @Observable final class AccountBoard {
    struct Failure: Equatable {
        var message: String
        /// The session is over: the window has to start again.
        var expired: Bool
        /// Boards that can be opened instead; nil until they are known.
        var others: [BoardMeta]?
        /// What went wrong with one of the ways out.
        var note = ""
    }
    enum Phase: Equatable {
        case loading(String)
        case failed(Failure)
    }
    private(set) var phase = Phase.loading("Opening your board…")

    @ObservationIgnored private let window: WindowModel
    @ObservationIgnored private let api: any AccountBoardApi
    @ObservationIgnored private let loader: any AccountSettingsApi
    @ObservationIgnored private let user: User
    /// The board to open; nil: the newest one.
    @ObservationIgnored private var wanted: String?
    /// What was chosen on the card.
    @ObservationIgnored private var choices: AsyncStream<String?>.Continuation?

    private static let probeMs = 8000.0

    /// `boardId`: the board the route names; without one, the one opened last.
    init(_ window: WindowModel, _ api: any AccountBoardApi & AccountSettingsApi, _ user: User, _ boardId: String?) {
        self.window = window
        self.api = api
        loader = api
        self.user = user
        let pointer = Pointers.readPointer()
        wanted = boardId ?? (pointer?.username == user.username ? pointer?.boardId : nil)
    }

    /// nil when the task was cancelled (the window went elsewhere).
    func open() async -> AccountSession? {
        // Signed in already: the first-visit question is never needed here.
        _ = Pointers.firstVisit()
        Pointers.writePointer(AccountPointer(username: user.username, boardId: wanted))
        while !Task.isCancelled {
            phase = .loading("Opening your board…")
            do {
                let meta = try await BoardLoader.chooseBoard(api, wanted)
                wanted = meta.id
                async let settings = readSettings()
                let board = try await BoardLoader.loadBoard(api, meta.id) { [weak self] done, total in
                    self?.phase = .loading("Opening your board… file \(done) of \(total)")
                }
                let stored = await settings
                if Task.isCancelled { return nil }
                return session(board, stored)
            } catch {
                if Task.isCancelled { return nil }
                log.warning("Could not open the board: \(error)")
                guard let next = await ask(error) else { return nil }
                wanted = next
            }
        }
        return nil
    }

    private struct Stored: Sendable {
        var loaded: Bool
        var settings: AccountSettings?
    }

    private func readSettings() async -> Stored {
        do { return Stored(loaded: true, settings: try await loader.getSettings()) } catch { return Stored(loaded: false) }
    }

    private func session(_ board: LoadedBoard, _ stored: Stored) -> AccountSession {
        let store = Store()
        for asset in board.assets { store.assets.put(asset) }
        store.loadDocument(board.doc)
        // What the view before this one had to say (a board opened anew, or signing in).
        let note = window.takeHandoff(user.username)
        let look = board.fresh ? note?.look : nil
        store.setPrefs(StylePatch(look.map { Serialize.sanitizeStyle($0.prefs, board.prefs) } ?? board.prefs))
        store.setTheme(board.theme ?? look?.theme ?? Theme.ofSystem)
        if let view = note?.view, view.boardId == board.meta.id { store.setCamera(view.camera) }
        Pointers.writePointer(AccountPointer(username: user.username, boardId: board.meta.id))

        let api = api, loader = loader, user = user
        let verifyUser: @MainActor () async throws -> Bool = {
            guard case .server(let info) = await api.probeSession(Self.probeMs) else { throw ApiFailure(0, "network", "Cannot reach the server.") }
            return info.user?.id == user.id
        }
        final class Later { weak var session: AccountSession? }
        let later = Later()
        // Settings that could not be read are read again before the first write, so that none of them is lost.
        let reread: @MainActor () async throws -> AccountSettings? = { try await loader.getSettings() }
        let writer = SettingsWriter(
            defaultModel: SolveTypes.defaultSolveModel, put: { try await loader.putSettings($0) }, verifyUser: verifyUser,
            onError: { later.session?.onSettingsError($0) }, stored: stored.loaded ? nil : reread)
        let session = AccountSession(
            api: api, user: user, board: board, store: store, settings: writer, settingsLoaded: stored.loaded, notice: note?.notice, verifyUser: verifyUser)
        later.session = session
        let attachment = SolveSettingsStore.useAccountSettings(stored.settings) { (change: AccountSettings) in writer.write(change) }
        session.detach = { attachment.detach() }
        return session
    }

    // MARK: the failure card

    /// The board to try next (a nil inside: the newest); nil when the window went elsewhere.
    private func ask(_ error: any Error) async -> String?? {
        let status = (error as? ApiFailure)?.status
        let expired = status == 401
        let message = (error as? BoardLoadError)?.message ?? Api.errorText(error)
        phase = .failed(Failure(message: "\(message) Nothing was changed.", expired: expired))
        let (choices, continuation) = AsyncStream.makeStream(of: String?.self)
        self.choices = continuation
        defer { self.choices = nil }
        // One unreadable board must not lock the user out of the others.
        var asking: Task<Void, Never>?
        if !expired, let wanted {
            asking = Task { [weak self, api] in
                guard let boards = try? await api.listBoards(), !Task.isCancelled else { return }
                self?.change { $0.others = boards.filter { $0.id != wanted } }
            }
        }
        defer { asking?.cancel() }
        for await choice in choices { return .some(choice) }
        return nil
    }

    private func change(_ body: (inout Failure) -> Void) {
        guard case .failed(var failure) = phase else { return }
        body(&failure)
        phase = .failed(failure)
    }

    /// Tries again; once the session is over, the window starts again and says so.
    func retry() {
        if case .failed(let failure) = phase, failure.expired { return window.reload() }
        choices?.yield(wanted)
    }

    func openInstead(_ id: String) { choices?.yield(id) }

    func startNewBoard() async {
        do { choices?.yield(try await api.createBoard("New board", nil).id) } catch { change { $0.note = Api.errorText(error) } }
    }

    func signOut() async {
        do { try await api.logout() } catch { return change { $0.note = Api.errorText(error) } }
        SolveSettingsStore.forgetAccount()
        ThumbnailCache.shared.clear()
        Pointers.clearPointer()
        window.reload()
    }

    func allBoards() async { await window.go(.home) }
}

/// The account's settings (Api fits).
protocol AccountSettingsApi: Sendable {
    func getSettings() async throws -> AccountSettings?
    func putSettings(_ settings: AccountSettings) async throws
}

extension Api: AccountSettingsApi {}

/// What a window shows while a board is fetched, and why when it cannot be opened (.qwb-boot of account.css).
struct OpeningCard<Problem: View>: View {
    /// What is going on; nil shows the problem.
    let loading: String?
    @ViewBuilder let problem: Problem

    var body: some View {
        VStack(spacing: 0) {
            WindowDragArea().frame(height: WindowMetrics.titleBar)
            Group {
                if let loading {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(loading).monospacedDigit()
                    }
                    .padding(.horizontal, 24).padding(.vertical, 18)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.updatesFrequently)
                    // Most boards are there at once: no flash of a card for them.
                    .modifier(AppearsLate())
                } else {
                    problem.padding(20).frame(width: 420, alignment: .leading)
                }
            }
            .panelCard()
            .frame(maxHeight: .infinity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct AppearsLate: ViewModifier {
    @State private var late = false
    func body(content: Content) -> some View {
        content.opacity(late ? 1 : 0).task {
            try? await Task.sleep(for: .milliseconds(300))
            late = true
        }
    }
}

struct AccountBoardCard: View {
    let model: AccountBoard

    private var loading: String? { if case .loading(let text) = model.phase { text } else { nil } }

    var body: some View {
        OpeningCard(loading: loading) {
            if case .failed(let failure) = model.phase { FailureCard(model: model, failure: failure) }
        }
    }
}

private struct FailureCard: View {
    let model: AccountBoard
    let failure: AccountBoard.Failure

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Could not open your board").font(.system(size: 15, weight: .semibold)).accessibilityAddTraits(.isHeader)
            Text(failure.message).foregroundStyle(Theme.ink2).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
            Kit.ErrorLine(failure.note).padding(.top, failure.note.isEmpty ? 0 : 10)
            VStack(alignment: .leading, spacing: 6) {
                if let others = failure.others {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(others) { board in
                                Kit.LinkButton("Open “\(board.name)” instead") { model.openInstead(board.id) }.lineLimit(1)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: others.isEmpty ? 0 : 180)
                    .fixedSize(horizontal: false, vertical: true)
                    Kit.LinkButton("Start a new board instead") { Task { await model.startNewBoard() } }
                }
                Kit.LinkButton("All boards") { Task { await model.allBoards() } }
            }
            .padding(.top, 14)
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Kit.Button("Sign out") { await model.signOut() }
                Kit.Button(failure.expired ? "Reload" : "Retry", kind: .primary) { model.retry() }.keyboardShortcut(.defaultAction)
            }
            .padding(.top, 20)
        }
        .font(.kitBody)
        .foregroundStyle(Theme.ink)
    }
}
