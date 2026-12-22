import Foundation

/// server/protocol-oauth.ts, what the account page uses (the flow itself runs between a program, the server
/// and the browser).
extension Contract {
    static let maxGrantsPerUser = 20
}

/// A program the user connected through OAuth.
struct OAuthGrant: Equatable, Sendable, Identifiable {
    var id: String
    /// What the program called itself when it registered: its own claim, checked by nobody.
    var clientName: String
    /// The host its authorization codes go to ('claude.ai'), or 'this computer' for a local program.
    var sentTo: String
    var scope: TokenScope
    var createdAt: Double
    /// 0 for "never".
    var lastUsed: Double
}
