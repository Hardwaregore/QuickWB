import Foundation

/// server/protocol-mcp.ts
extension Contract {
    static let tokenPrefix = "qwb_"
    static let tokenNameMax = 60
    static let maxTokensPerUser = 20

    static let mcpTools = [
        "list_boards", "create_board", "rename_board", "delete_board", "share_board", "get_board", "render_board", "export_svg",
        "view_asset", "add_elements", "update_elements", "move_elements", "duplicate_elements", "reorder_elements",
        "delete_elements", "undo", "add_image", "render_latex",
    ]
    /// The tools a 'read' token may use.
    static let mcpReadTools = ["list_boards", "get_board", "render_board", "export_svg", "view_asset"]
    /// The tools only a 'full' token may use.
    static let mcpFullTools = ["delete_board", "share_board"]
    /// What to put in place of the secret in examples.
    static let mcpTokenPlaceholder = "<your token>"

    /// A short how-to for connecting a coding agent. `url` is this server's absolute endpoint (Api.mcpUrl).
    static func mcpHowTo(_ url: String) -> String {
        """
        Connect a coding agent to your boards

        1. Make an access token above. Choose "read" if the agent should only look, "write" to let it draw, "full" to also let it delete and share boards. Copy the token: it is shown once.
        2. Point the agent at \(url) (Model Context Protocol over HTTP) and have it send the header
           Authorization: Bearer \(mcpTokenPlaceholder)
        3. With Claude Code, one command does both:
           claude mcp add --transport http quickwb \(url) --header "Authorization: Bearer \(mcpTokenPlaceholder)"

        The agent can then list, read and create boards, look at a board as a picture, add, change, move, copy and delete shapes, notes, text, arrows, graphs and pictures, and undo its own changes.
        What it changes appears live for everyone who has the board open. Delete the token to cut it off at once.
        """
    }
}

enum TokenScope: String, Sendable, CaseIterable { case read, write, full }

struct AccessToken: Equatable, Sendable, Identifiable {
    var id: String
    var name: String
    var scope: TokenScope
    var createdAt: Double
    /// 0 for "never".
    var lastUsed: Double
}

struct AccessTokenCreated: Equatable, Sendable {
    var token: AccessToken
    /// Shown once: it cannot be fetched again.
    var secret: String
}
