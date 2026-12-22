import Foundation

/// What kind of visit this is, decided from the session probe and the local "signed in as" pointer
/// (src/account/startup.ts).
enum Startup: Equatable, Sendable {
    /// No QuickWB server answers and nobody was signed in: no account UI at all.
    case none
    /// A server, nobody signed in.
    case guest(signupAllowed: Bool)
    /// Signed in: boards live on the server.
    case user(User, signupAllowed: Bool)
    /// Was signed in, the session is gone. Runs as guest, and says so.
    case expired(username: String, signupAllowed: Bool)
    /// Was signed in, the server does not answer. Runs as guest, and says so.
    case offline(username: String, serverGone: Bool)

    /// The signed-in user, else nil.
    var user: User? { if case .user(let user, _) = self { return user } else { return nil } }
    var signupAllowed: Bool {
        switch self {
        case .guest(let allowed), .user(_, let allowed), .expired(_, let allowed): return allowed
        case .none, .offline: return false
        }
    }
    /// The session ended or the server does not answer (`lost` of Route.localTarget).
    var lost: Bool {
        switch self {
        case .expired, .offline: return true
        case .none, .guest, .user: return false
        }
    }

    static func decideStartup(_ probe: Api.SessionProbe, _ pointer: AccountPointer?) -> Startup {
        if case .server(let info) = probe {
            if let user = info.user { return .user(user, signupAllowed: info.signupAllowed) }
            return pointer.map { .expired(username: $0.username, signupAllowed: info.signupAllowed) } ?? .guest(signupAllowed: info.signupAllowed)
        }
        guard let pointer else { return .none }
        if case .notServer = probe { return .offline(username: pointer.username, serverGone: true) }
        return .offline(username: pointer.username, serverGone: false)
    }
}

/// What a window found when it opened its view (src/account/account.ts).
struct Visit: Sendable {
    let api: Api
    let startup: Startup
    /// How new accounts are made here; nil when the server did not say.
    let signup: SignupMode?
    /// What the server offers; everything off when it did not say.
    let features: ServerFeatures
    /// The server did not answer at all (as opposed to answering with something that is not QuickWB).
    let unreachable: Bool

    init(api: Api, startup: Startup, signup: SignupMode? = nil, features: ServerFeatures = ServerFeatures(latex: false), unreachable: Bool = false) {
        self.api = api
        self.startup = startup
        self.signup = signup
        self.features = features
        self.unreachable = unreachable
    }
}
