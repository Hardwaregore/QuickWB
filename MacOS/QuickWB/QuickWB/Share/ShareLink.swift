import Foundation

/// Share links (`#s/<token>`), the decisions apart from the views (src/collab/sharelink.ts):
///  - who opens a link how: somebody signed in joins the board with it (POST /api/share/join) and then has it as an
///    account board; anybody else opens it as a guest, live, with the link's role;
///  - what a link that cannot be opened says, and whether trying again helps;
///  - what a guest is told about creating an account here;
///  - the guest's status: as for members, with what a guest is told when the board is gone (the server answers a dead
///    link 404, never 401).
///
/// The token itself is never stored or logged: it is in the window's route and in Contract.linkHeader.
enum ShareLink {
    /// How a share link is opened for this visit.
    enum Start: Sendable { case join, guest }

    /// Signed in: join the board. Anything else (signed out, a session that ended, no answer yet): as a guest.
    static func shareStart(_ startup: Startup) -> Start { startup.user == nil ? .guest : .join }

    /// Joining failed with this: carry on as a guest instead? Only when the session ended between the window's first
    /// question and the join (401): the visitor is then signed out, and a guest is what they are.
    static func joinFallsBack(_ error: Error) -> Bool { (error as? ApiFailure)?.status == 401 }

    static let deadLinkMessage = "This link no longer works. Ask the person who shared it for a new one."
    static let outsideSharingMessage =
        "The organization this board belongs to does not allow sharing it with people outside the organization. Ask the person who shared it to add you to the organization."
    static let boardFullMessage =
        "This board already has as many people as it can have (\(Contract.maxBoardMembers)). Ask the person who shared it to make room."

    /// A link that cannot be opened (yet): what to say and whether "Try again" can help.
    struct Problem: Equatable, Sendable {
        enum Kind: String, Sendable { case dead, outside, limit, busy, unreachable, other }
        let kind: Kind
        let title: String
        let message: String
        let retry: Bool
    }

    /// The address held no token at all (cut off, mistyped).
    struct NoToken: Error {}

    static func shareProblem(_ error: Error?) -> Problem {
        let failure = error as? ApiFailure
        if error is NoToken || failure?.status == 404 {
            return Problem(kind: .dead, title: "This link does not open a board", message: deadLinkMessage, retry: false)
        }
        if let e = failure {
            if e.status == 403 {
                return Problem(kind: .outside, title: "Sharing outside the organization is off", message: outsideSharingMessage, retry: false)
            }
            if e.status == 429 {
                let message = e.code == "rate_limited" ? Api.errorText(e) : "The server is busy. Wait a moment and try again."
                return Problem(kind: .busy, title: "Too many attempts", message: message, retry: true)
            }
            if e.status == 409, e.code == "limit" {
                // Joining can only meet the limit on a board's people, and the one joining cannot make room.
                return Problem(kind: .limit, title: "You cannot join this board", message: boardFullMessage, retry: false)
            }
            return Problem(
                kind: Api.isTransient(e) ? .unreachable : .other, title: "Could not open the shared board", message: Api.errorText(e), retry: true)
        }
        // A board that is not one (BoardLoadError) says what is wrong with it.
        let said = (error as? BoardLoadError)?.message ?? ""
        return Problem(kind: .other, title: "Could not open the shared board", message: said.isEmpty ? "Something went wrong." : said, retry: true)
    }

    /// Said at the top of the guest's sign-in dialog: what signing in does, and whether a new account can be made here
    /// or needs an admin's approval first.
    static func guestSignInNote(_ signupAllowed: Bool, _ signup: SignupMode?) -> String {
        let lead = "Sign in to keep this board in your account. You join it with this link and can open it from your other devices."
        if !signupAllowed || signup == .closed { return "\(lead) New accounts cannot be created on this server: sign in with an account you have." }
        if signup == .approval { return "\(lead) New accounts need an admin’s approval before they can be used." }
        return lead
    }

    /// What the "Guest" label says about the visitor (its tooltip and accessible name).
    static func guestLabel(_ role: ShareRole) -> String {
        role == .editor
            ? "You are a guest on this board through a share link, and can edit it."
            : "You are a guest on this board through a share link, and can only view it."
    }

    /// The guest's status: as for members (LiveStatus.shown), with a guest's words for `.gone`.
    static func guestStatusView(_ s: LiveState) -> StatusView {
        // Whatever ended it (the link or the board deleted, sharing turned off), the link no longer works.
        if s.status == .gone { return StatusView(status: "gone", tone: .problem, text: "No access", message: deadLinkMessage) }
        return StatusView(LiveStatus.shown(s))
    }
}

extension StatusView {
    /// The status of a live board beside its name.
    init(_ shown: LiveStatus.Shown) {
        let tone: Tone
        switch shown.tone {
        case .ok: tone = .ok
        case .busy: tone = .busy
        case .problem: tone = .problem
        }
        self.init(status: shown.status, tone: tone, text: shown.text, message: shown.message)
    }
}
