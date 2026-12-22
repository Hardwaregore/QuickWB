import Foundation

/// A note from a view to the one that replaces it in the same window (src/account/handoff.ts): where the view
/// was, what to say, or the look to give a board that was never saved. Kept in the window's memory
/// (WindowModel.leaveHandoff / takeHandoff) and read once.
struct Handoff: Equatable, Sendable {
    struct View: Equatable, Sendable {
        var boardId: String
        var camera: Camera
    }
    struct Look: Equatable, Sendable {
        var theme: ThemeName
        /// Needs sanitising (Serialize.sanitizeStyle) like anything stored.
        var prefs: JSONValue
    }

    /// Only this account may use the note.
    var username: String
    /// The view of a board, to keep across the reload.
    var view: View?
    var notice: String?
    /// Theme and tool settings of this Mac's board, at signing in.
    var look: Look?

    init(username: String, view: View? = nil, notice: String? = nil, look: Look? = nil) {
        self.username = username
        self.view = view
        self.notice = notice
        self.look = look
    }
}
