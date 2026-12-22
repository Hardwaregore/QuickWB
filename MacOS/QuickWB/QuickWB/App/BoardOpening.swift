import Foundation
import Observation

/// How a board gets on screen (start() of src/main.ts): which board the route means for this visit, loading it, and
/// the card that is shown meanwhile. One per window view; BoardScreen owns it.
///
///  - Signed in, the board comes from the server and never touches this Mac's own boards.
///  - A share link is joined when signed in (it is an ordinary board of the account then), else opened as a guest.
///  - Signed out, with a session that ended, or without the server: a board of this Mac.
@MainActor @Observable final class BoardOpening {
    enum Phase {
        case waiting
        /// Being loaded from the account, or why it cannot be.
        case account(AccountBoard)
        /// The same for a share link.
        case share(ShareOpen)
        case open(OpenBoard)
    }
    private(set) var phase = Phase.waiting

    @ObservationIgnored private let window: WindowModel
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var gone = false

    init(_ window: WindowModel) { self.window = window }

    func start() {
        guard work == nil, !gone, let visit = window.visit else { return }
        // The window tells: a view that is gone may hear of it late.
        window.onEnd = { [weak self] in self?.dispose() }
        work = Task { [weak self] in await self?.open(visit) }
    }

    private func open(_ visit: Visit) async {
        // Read before anything else remembers a view.
        let named = window.isRecalled ? nil : window.route
        let remembered = window.isRecalled ? window.route : Route.recall().route
        var boardId: String?
        switch window.route {
        case .board(let id): boardId = id
        case .share(let token):
            let link = ShareOpen(window, visit, token)
            phase = .share(link)
            switch await link.open() {
            case .member(let id)?: boardId = id
            case .guest(let guest)?: return show(visit, .guest(guest))
            // The window went elsewhere.
            case nil: return
            }
        case .home, .account: return
        }
        if let user = visit.startup.user {
            let account = AccountBoard(window, visit.api, user, boardId)
            phase = .account(account)
            guard let session = await account.open() else { return }
            if gone { return session.detach() }
            return show(visit, .account(session))
        }
        // With a server that lost or refused the session, the route may still name a board of the account.
        let target = Route.localTarget(named, remembered, visit.startup.lost)
        let store = Store()
        let persistence = await LocalPersistence.initPersistence(store, boardId: target.boardId, remembered: target.remembered)
        if gone { return persistence.dispose() }
        // No such board (any more): show those there are.
        if persistence.missing {
            window.onEnd = nil
            return window.showRoute(.home)
        }
        show(visit, .local(store, persistence))
    }

    private func show(_ visit: Visit, _ source: OpenBoard.Source) {
        guard !gone else { return }
        phase = .open(OpenBoard(window, visit, source))
    }

    func dispose() {
        guard !gone else { return }
        gone = true
        work?.cancel()
        if case .open(let board) = phase { board.dispose() }
        phase = .waiting
    }
}
