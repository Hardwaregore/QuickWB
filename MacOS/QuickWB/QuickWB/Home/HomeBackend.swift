import Foundation

/// Where a new board can be made: the user's own boards (id nil) or an organization.
struct HomeDestination: Equatable, Sendable, Identifiable {
    var id: String?
    var name: String
}

/// Something to tell the user above the list, with what they can do about it (an invitation: Accept, Decline).
struct HomeNotice: Identifiable {
    struct Question: Equatable { var title, message, confirmLabel: String }
    struct Action: Identifiable {
        var label: String
        /// After it settles (or fails) the notices and the boards are read again.
        var run: @MainActor () async throws -> Void
        /// Asked before `run`.
        var confirm: Question?
        /// How a failure of `run` is said; default the backend's errorText.
        var errorText: ((Error) -> String)?
        var id: String { label }
    }
    var id: String
    var text: String
    var actions: [Action]
}

/// Where the boards of the home page are (src/home/home.ts HomeBackend): this Mac, the account. A call that found out
/// that the page is no longer the right one throws CancellationError: a reload is on its way.
@MainActor protocol HomeBackend: AnyObject {
    /// Which of the optional actions there are.
    var hooks: BoardList.CardHooks { get }
    /// Whose boards these are, for ThumbnailCache.
    var scope: String { get }
    /// In any order: the page sorts.
    func list() async throws -> [HomeBoard]
    func thumbnail(_ id: String) async throws -> Thumbnail.Source
    /// The new board's id. `place` is an id from destinations(); nil = the user's own boards.
    func create(_ name: String, _ place: String?) async throws -> String
    func rename(_ id: String, _ name: String) async throws
    func remove(_ id: String) async throws -> HomeRemoval
    @discardableResult func importBoard(_ name: String, _ doc: DocumentData, _ assets: [Asset]) async throws -> String
    /// Called with every failure; true when it was dealt with (the page is reloading).
    func failed(_ error: Error) -> Bool
    func errorText(_ error: Error) -> String
    /// The boards could not be reached (no network, the server is down).
    func offline(_ error: Error) -> Bool

    /// Open the sharing settings of a board the user may manage; returns when they are closed.
    func share(_ id: String) async throws
    /// Give up the user's own access to a board somebody shared with them.
    func leave(_ id: String) async throws
    /// Copy a board into the user's own boards: the copy's id.
    func duplicate(_ id: String, _ name: String) async throws -> String
    /// Where a new board can go. With two or more, "New board" asks; otherwise it is one click.
    func destinations() async throws -> [HomeDestination]
    /// Shown as banners above the list.
    func notices() async throws -> [HomeNotice]
}

enum HomeRemoval: Sendable {
    case deleted
    /// A window has the board open, nothing was deleted.
    case open
}

extension HomeBackend {
    var hooks: BoardList.CardHooks { BoardList.CardHooks() }
    func failed(_ error: Error) -> Bool { false }
    func offline(_ error: Error) -> Bool { false }
    func share(_ id: String) async throws {}
    func leave(_ id: String) async throws {}
    func duplicate(_ id: String, _ name: String) async throws -> String { throw CancellationError() }
    func destinations() async throws -> [HomeDestination] { [] }
    func notices() async throws -> [HomeNotice] { [] }
}
