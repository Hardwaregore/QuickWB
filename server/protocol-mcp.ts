/**
 * Wire contract of access tokens and the MCP endpoint (see protocol.ts for the
 * conventions).
 *
 * ACCESS TOKENS let a program act as the user without their password. The
 * secret is shown once, when it is made. The server keeps its SHA-256 and the
 * user's data key wrapped under a key derived from the secret, like a session.
 * Changing the password, being banned and "sign out everywhere" end them all.
 *
 *   GET    /api/tokens                       -> { tokens: AccessToken[] }      (session only)
 *   POST   /api/tokens  { name, scope: TokenScope } -> 201 AccessTokenCreated  (session only)
 *   DELETE /api/tokens/:id                   -> 204                            (session only)
 *
 * A request authenticates with `Authorization: Bearer <secret>` instead of
 * the cookie (cookies on such a request are ignored). It needs no CSRF_HEADER.
 * A token may use exactly these routes; everything else, including sharing,
 * links, organizations, the AI proxy, the profile, deleting a board and the
 * token routes themselves, answers 403 'token_not_allowed':
 *
 *   GET, POST        /api/boards
 *   GET, PUT, PATCH  /api/boards/:id
 *   GET, PUT         /api/boards/:id/assets/:assetId
 *   GET, POST        /api/boards/:id/live, .../live/ops, .../live/presence
 *   POST             /api/latex
 *   POST             /api/mcp
 *
 * A 'read' token may only GET, plus POST /api/mcp, where the tools that change
 * anything answer a tool error. A 'full' token uses the same routes as a
 * 'write' one; what it adds is inside /api/mcp: the tools of MCP_FULL_TOOLS,
 * which delete a board for good and decide who can open it. Those two things
 * stay closed to every other token, and to every token outside /api/mcp.
 *
 * MCP. POST /api/mcp speaks the Model Context Protocol over Streamable HTTP
 * (JSON-RPC 2.0, one JSON reply per request, no server-initiated stream:
 * GET /api/mcp is 405). It needs a Bearer token: an access token made as above,
 * or one a program got by sending the user through OAuth (protocol-oauth.ts;
 * such a token opens this endpoint only). Without a valid one the reply is 401
 * with `WWW-Authenticate: Bearer realm="QuickWB", resource_metadata="..."`,
 * which is where an OAuth client starts. Tool names are in MCP_TOOLS.
 * Coordinates are board (world) units, y down. Reads and changes go through
 * the board's live room (protocol-live.ts), so people watching see them appear
 * and a tool never works from stale data: add_elements becomes 'put',
 * update_elements becomes 'set' with only the fields the call named,
 * delete_elements becomes 'del', reorder_elements 'move'. Each changing call
 * can be taken back with undo (kept in memory, per token and board).
 *
 * Text is measured, graphs are checked and boards are drawn (render_board) by
 * the server's drawing process, which runs the app's own layout and renderer
 * (server/render/).
 */

export const TOKEN_PREFIX = 'qwb_';
export const TOKEN_NAME_MAX = 60;
export const MAX_TOKENS_PER_USER = 20;

export type TokenScope = 'read' | 'write' | 'full';

export interface AccessToken {
  readonly id: string;
  readonly name: string;
  readonly scope: TokenScope;
  /** ms since the epoch; lastUsed is 0 for "never". */
  readonly createdAt: number;
  readonly lastUsed: number;
}

export interface AccessTokenCreated {
  readonly token: AccessToken;
  /** TOKEN_PREFIX + base64url. Not stored: it cannot be shown again. */
  readonly secret: string;
}

export const MCP_TOOLS: readonly string[] = [
  'list_boards',
  'create_board',
  'rename_board',
  'delete_board',
  'share_board',
  'get_board',
  'render_board',
  'export_svg',
  'view_asset',
  'add_elements',
  'update_elements',
  'move_elements',
  'duplicate_elements',
  'reorder_elements',
  'delete_elements',
  'undo',
  'add_image',
  'render_latex',
];

/**
 * The tools a 'read' token may use: they change nothing. Every other tool of
 * MCP_TOOLS needs a 'write' token, render_latex too (it stores the figure and
 * places it on the board). The server enforces exactly this list (mcp-tools.ts)
 * and the account page describes tokens from it.
 */
export const MCP_READ_TOOLS: readonly string[] = ['list_boards', 'get_board', 'render_board', 'export_svg', 'view_asset'];

/**
 * The tools only a 'full' token may use: deleting a whole board, and seeing
 * and changing who it is shared with (share links included). Everything else
 * outside MCP_READ_TOOLS needs 'write' or 'full'.
 */
export const MCP_FULL_TOOLS: readonly string[] = ['delete_board', 'share_board'];

/**
 * MCP revisions POST /api/mcp speaks: the current one first (stateless,
 * per-request _meta), then the handshake-based ones it still answers
 * (initialize). See server/mcp.ts.
 */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** What to put in place of the secret in examples. */
export const MCP_TOKEN_PLACEHOLDER = '<your token>';

/**
 * A short how-to for connecting a coding agent, for the Connections screen.
 * `url` is this server's endpoint, absolute (for example
 * https://board.example.com/api/mcp).
 */
export function mcpHowTo(url: string): string {
  return [
    'Connect a coding agent to your boards',
    '',
    `1. Make an access token above. Choose "read" if the agent should only look, "write" to let it draw, "full" to also let it delete and share boards. Copy the token: it is shown once.`,
    `2. Point the agent at ${url} (Model Context Protocol over HTTP) and have it send the header`,
    `   Authorization: Bearer ${MCP_TOKEN_PLACEHOLDER}`,
    '3. With Claude Code, one command does both:',
    `   claude mcp add --transport http quickwb ${url} --header "Authorization: Bearer ${MCP_TOKEN_PLACEHOLDER}"`,
    '',
    'The agent can then list, read and create boards, look at a board as a picture, add, change, move, copy and delete shapes, notes, text, arrows, graphs and pictures, and undo its own changes.',
    'What it changes appears live for everyone who has the board open. Delete the token to cut it off at once.',
  ].join('\n');
}
