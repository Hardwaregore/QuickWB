import Foundation
import Observation
import os
import SwiftUI

private let log = Logger(subsystem: "QuickWB", category: "share")

/// A guest's board, loaded and ready to be put on screen (GuestBoard).
@MainActor final class GuestVisit {
    /// Sends Contract.linkHeader with every request.
    let api: any LiveBoardApi
    let info: ShareInfo
    let board: LoadedBoard
    /// Holds the board, in this person's own theme.
    let store: Store
    /// The window's own client (no link token): signing in and creating an account.
    let account: Api
    let signupAllowed: Bool
    let signup: SignupMode?
    /// The account this Mac was signed in to before (a session that ended), to fill in.
    let username: String?
    /// The link's token, for the window's route.
    let token: String

    init(
        api: any LiveBoardApi, info: ShareInfo, board: LoadedBoard, store: Store, account: Api, signupAllowed: Bool = false, signup: SignupMode? = nil,
        username: String? = nil, token: String
    ) {
        self.api = api
        self.info = info
        self.board = board
        self.store = store
        self.account = account
        self.signupAllowed = signupAllowed
        self.signup = signup
        self.username = username
        self.token = token
    }
}

/// Opening a share link (#s/<token>), before the board is on screen (src/collab/shareopen.ts): a card says what is going
/// on, and why when the link cannot be opened.
///
///  - Signed in: joining makes the visitor a member with the link's role (an owner or member keeps a higher one), then the
///    board opens as an ordinary board of the account. The route is replaced, so the token does not stay in the window.
///  - Signed out: a guest client reads what the link opens and loads the board; GuestBoard runs it live. The route keeps
///    the token so that the window can be built anew; nothing else does.
///
/// Problems (ShareLink.shareProblem) stay on the card with a way back to the home page, and "Try again" where that can
/// help.
@MainActor @Observable final class ShareOpen {
    enum Opened {
        /// Joined (or already had it): open the board of the account. The route says so already.
        case member(boardId: String)
        case guest(GuestVisit)
    }
    enum Phase: Equatable {
        case loading(String)
        case failed(ShareLink.Problem)
    }
    private(set) var phase = Phase.loading(ShareOpen.opening)

    private static let opening = "Opening the shared board…"

    @ObservationIgnored private let window: WindowModel
    @ObservationIgnored private let visit: Visit
    @ObservationIgnored private let token: String
    @ObservationIgnored private var again: AsyncStream<Void>.Continuation?

    init(_ window: WindowModel, _ visit: Visit, _ token: String) {
        self.window = window
        self.visit = visit
        self.token = token
    }

    /// Returns once the board can be shown; a problem stays on screen until it is solved. nil when the task was cancelled
    /// (the window went elsewhere).
    func open() async -> Opened? {
        // The card in this person's theme (the board's own comes with it).
        window.theme = Route.recall().theme ?? Theme.ofSystem
        var how = ShareLink.shareStart(visit.startup)
        while !Task.isCancelled {
            phase = .loading(Self.opening)
            do {
                if token.isEmpty { throw ShareLink.NoToken() }
                if how == .join {
                    do {
                        let meta = try await visit.api.sharing.join(token)
                        if Task.isCancelled { return nil }
                        // From here on it is an ordinary board of the account.
                        window.showRoute(.board(id: meta.id))
                        return .member(boardId: meta.id)
                    } catch {
                        if !ShareLink.joinFallsBack(error) { throw error }
                        // The session ended meanwhile: a guest is what this visitor is now.
                        how = .guest
                    }
                }
                let guest = try await openGuest()
                return Task.isCancelled ? nil : .guest(guest)
            } catch {
                if Task.isCancelled { return nil }
                // Never the token: the request's error says enough.
                log.warning("Could not open the share link: \(Api.errorText(error))")
                phase = .failed(ShareLink.shareProblem(error))
                let (retries, continuation) = AsyncStream.makeStream(of: Void.self)
                again = continuation
                var retried = false
                for await _ in retries {
                    retried = true
                    break
                }
                again = nil
                if !retried { return nil }
            }
        }
        return nil
    }

    private func openGuest() async throws -> GuestVisit {
        // The same connections as the window's own client, with the link as the credential.
        let api = Api(base: visit.api.base, transport: visit.api.wire.transport, linkToken: token)
        let info = try await api.sharing.linkInfo(token)
        let board = try await BoardLoader.loadBoard(api, info.boardId) { [weak self] done, total in
            self?.phase = .loading("\(Self.opening) file \(done) of \(total)")
        }
        let store = Store()
        for asset in board.assets { store.assets.put(asset) }
        store.loadDocument(board.doc)
        store.setPrefs(StylePatch(board.prefs))
        // This person's theme: the one this Mac showed last, else the system's; never the owner's.
        store.setTheme(Route.recall().theme ?? Theme.ofSystem)
        let startup = visit.startup
        var username: String?
        switch startup {
        case .expired(let name, _), .offline(let name, _): username = name
        case .none, .guest, .user: break
        }
        return GuestVisit(
            api: api, info: info, board: board, store: store, account: visit.api, signupAllowed: startup.signupAllowed, signup: visit.signup, username: username,
            token: token)
    }

    func retry() { again?.yield() }

    func goHome() async {
        // The link stays out of the way back.
        window.reload(.home)
    }
}

struct ShareOpenCard: View {
    let model: ShareOpen

    private var loading: String? { if case .loading(let text) = model.phase { text } else { nil } }

    var body: some View {
        OpeningCard(loading: loading) {
            if case .failed(let problem) = model.phase {
                VStack(alignment: .leading, spacing: 0) {
                    Text(problem.title).font(.system(size: 15, weight: .semibold)).accessibilityAddTraits(.isHeader)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(problem.message).foregroundStyle(Theme.ink2).lineSpacing(2).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
                    HStack(spacing: 8) {
                        Spacer(minLength: 0)
                        Kit.Button("Go to the home page", kind: problem.retry ? .normal : .primary) { await model.goHome() }
                            .keyboardShortcut(problem.retry ? .cancelAction : .defaultAction)
                        if problem.retry { Kit.Button("Try again", kind: .primary) { model.retry() }.keyboardShortcut(.defaultAction) }
                    }
                    .padding(.top, 20)
                }
                .font(.kitBody)
                .foregroundStyle(Theme.ink)
                .onAppear { AccessibilityNotification.Announcement("\(problem.title). \(problem.message)").post() }
            }
        }
    }
}
