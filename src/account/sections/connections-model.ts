/**
 * The DOM-free part of the Connections section (connections.ts): the MCP
 * server's address and the setup snippets that carry it, checking a new
 * token's name, how a token's scope and last use are said, what an agent can
 * do (from MCP_TOOLS) in plain words, the token list's state, and how an app
 * that connected by signing in (OAuth) is named and described.
 *
 * Contract: server/protocol-mcp.ts, server/protocol-oauth.ts. Tested in
 * tests/connectionsui.test.ts.
 */
import { MAX_TOKENS_PER_USER, MCP_FULL_TOOLS, MCP_READ_TOOLS, MCP_TOKEN_PLACEHOLDER, MCP_TOOLS, TOKEN_NAME_MAX, type AccessToken, type TokenScope } from '../../../server/protocol-mcp';
import type { OAuthGrant } from '../../../server/protocol-oauth';
import { calendarDays, formatDay } from '../page/format';

/** What the snippets say where the secret goes when it is not known (after it was shown once): the server's own how-to uses the same. */
export const SECRET_PLACEHOLDER = MCP_TOKEN_PLACEHOLDER;

/** The name an agent knows this server by: `claude mcp add ... quickwb`. */
export const MCP_SERVER_NAME = 'quickwb';

/** This server's MCP endpoint, absolute: `base` is document.baseURI (the app may live below a path). */
export function mcpUrl(base: string): string {
  return new URL('api/mcp', base).href;
}

/** A word for a POSIX shell: bare when it is plainly safe, otherwise in single quotes. */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The secret, or the placeholder when it is not known. */
function secretOr(secret: string | null): string {
  return secret === null || secret === '' ? SECRET_PLACEHOLDER : secret;
}

/** The Claude Code command line that adds this server, with the secret (or the placeholder) filled in. */
export function claudeCommand(url: string, secret: string | null): string {
  // The secret is TOKEN_PREFIX + base64url and the placeholder plain words in angle brackets: both safe inside double quotes. Anything else is quoted as a whole word.
  const value = `Authorization: Bearer ${secretOr(secret)}`;
  const header = /^[A-Za-z0-9_:. <>-]+$/.test(value) ? `"${value}"` : shellWord(value);
  return `claude mcp add --transport http ${MCP_SERVER_NAME} ${shellWord(url)} --header ${header}`;
}

/** The environment variable the settings-file block reads the token from. */
export const TOKEN_ENV = 'QUICKWB_TOKEN';

/**
 * The "mcpServers" block of a settings file (.mcp.json and the like). It never
 * holds the secret, not even on the card that shows it: a project's .mcp.json
 * is meant to be committed, so the header reads ${QUICKWB_TOKEN} from the
 * environment (Claude Code fills such references in).
 */
export function mcpJson(url: string): string {
  const block = {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'http',
        url,
        headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
      },
    },
  };
  return JSON.stringify(block, null, 2);
}

/** What a scope is called on the page. */
export function scopeLabel(scope: TokenScope): string {
  return scope === 'full' ? 'Full access' : scope === 'write' ? 'Read and write' : 'Read only';
}

/** One sentence on what a scope allows: the hint under the choice. */
export function scopeHint(scope: TokenScope): string {
  if (scope === 'full') {
    return 'Everything read and write allows, and the agent can also delete whole boards for good and share them: invite people and make share links. Only for an agent you trust with that.';
  }
  return scope === 'write'
    ? 'The agent can read your boards, make new ones and change what is on them. It cannot delete whole boards or share them.'
    : 'The agent can look at your boards but cannot change anything.';
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * When a token was last used, as a fact in its row: "Never used",
 * "Used just now", "Used 5 minutes ago", "Used 3 hours ago",
 * "Used yesterday", "Used 4 days ago", then "Used 12 March 2026".
 */
export function lastUsedText(lastUsed: number, now: number, locale?: string): string {
  if (!Number.isFinite(lastUsed) || lastUsed <= 0) return 'Never used';
  const ago = Math.max(0, now - lastUsed);
  if (ago < MINUTE) return 'Used just now';
  if (ago < HOUR) {
    const m = Math.floor(ago / MINUTE);
    return `Used ${m} ${m === 1 ? 'minute' : 'minutes'} ago`;
  }
  // Hours within the same day, then calendar days (page/format.ts calendarDays).
  const days = Math.max(0, calendarDays(lastUsed, now));
  if (days === 0) {
    const hrs = Math.floor(ago / HOUR);
    return `Used ${hrs} ${hrs === 1 ? 'hour' : 'hours'} ago`;
  }
  if (days === 1) return 'Used yesterday';
  if (days < 30) return `Used ${days} days ago`;
  return `Used ${formatDay(lastUsed, locale)}`;
}

/** "Made 12 March 2026" ('' without a date). */
export function createdText(createdAt: number, locale?: string): string {
  const day = formatDay(createdAt, locale);
  return day === '' ? '' : `Made ${day}`;
}

/** What a connected app is called in its row: its own name for itself, which nobody checked. */
export function appName(grant: OAuthGrant): string {
  return grant.clientName.trim() || 'Unnamed app';
}

/**
 * The facts under a connected app's name: where it signs in from (the part
 * the server does know), when it was connected and when it last did anything.
 */
export function appFacts(grant: OAuthGrant, now: number, locale?: string): string {
  const day = formatDay(grant.createdAt, locale);
  const where = grant.sentTo === 'this computer' ? 'An app on a computer you used' : grant.sentTo === '' ? '' : `Signs in through ${grant.sentTo}`;
  return [where, day === '' ? '' : `Connected ${day}`, lastUsedText(grant.lastUsed, now, locale)].filter(Boolean).join(' · ');
}

/** Connected apps in the order the page lists them: newest first. */
export function sortApps(grants: readonly OAuthGrant[]): OAuthGrant[] {
  return [...grants].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export type NameCheck = { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string };

/**
 * A new token's name: trimmed, inner runs of spaces made one, 1 to
 * TOKEN_NAME_MAX characters, and not the name of another of the user's tokens
 * (case ignored), so the list tells them apart.
 */
export function checkTokenName(raw: string, existing: readonly AccessToken[]): NameCheck {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name === '') return { ok: false, reason: 'Give the token a name, such as the program or computer it is for.' };
  if (name.length > TOKEN_NAME_MAX) return { ok: false, reason: `Use at most ${TOKEN_NAME_MAX} characters.` };
  const lower = name.toLocaleLowerCase();
  if (existing.some((t) => t.name.trim().toLocaleLowerCase() === lower)) {
    return { ok: false, reason: 'You already have a token with this name. Choose another so you can tell them apart.' };
  }
  return { ok: true, name };
}

/** A name to suggest for a new token: "Claude Code", then "Claude Code 2" and so on while taken. */
export function suggestName(existing: readonly AccessToken[], base = 'Claude Code'): string {
  const taken = new Set(existing.map((t) => t.name.trim().toLocaleLowerCase()));
  if (!taken.has(base.toLocaleLowerCase())) return base;
  for (let n = 2; ; n++) {
    const next = `${base} ${n}`;
    if (!taken.has(next.toLocaleLowerCase())) return next;
  }
}

export interface TokenRoom {
  /** True when no more tokens may be made. */
  readonly full: boolean;
  readonly left: number;
  /** A line to show near the limit ('' when there is plenty of room). */
  readonly text: string;
}

/** How close the user is to MAX_TOKENS_PER_USER. */
export function tokenRoom(count: number, max = MAX_TOKENS_PER_USER): TokenRoom {
  const left = Math.max(0, max - count);
  if (left === 0) {
    return { full: true, left, text: `You have ${max} tokens, the most an account can have. Revoke one you no longer use to make another.` };
  }
  if (left <= 3) return { full: false, left, text: `You can make ${left} more ${left === 1 ? 'token' : 'tokens'}. An account can have ${max}.` };
  return { full: false, left, text: '' };
}

/** Newest first; tokens made at the same moment by name. */
export function sortTokens(tokens: readonly AccessToken[]): AccessToken[] {
  return [...tokens].sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The token list as the section holds it. */
export interface TokenListState {
  readonly tokens: readonly AccessToken[];
}

export type TokenListAction =
  | { readonly type: 'loaded'; readonly tokens: readonly AccessToken[] }
  | { readonly type: 'added'; readonly token: AccessToken }
  | { readonly type: 'removed'; readonly id: string };

/** The list after a load, a new token or a revoke (the server's answer, never a guess). */
export function tokenList(state: TokenListState, action: TokenListAction): TokenListState {
  switch (action.type) {
    case 'loaded':
      return { tokens: sortTokens(action.tokens) };
    case 'added':
      return { tokens: sortTokens([action.token, ...state.tokens.filter((t) => t.id !== action.token.id)]) };
    case 'removed':
      return { tokens: state.tokens.filter((t) => t.id !== action.id) };
  }
}

export interface ToolText {
  readonly name: string;
  /** What the agent can do with it, in plain words. */
  readonly text: string;
  /** True for the tools a read-only token cannot use (not in MCP_READ_TOOLS): they change something. */
  readonly changes: boolean;
  /** True for the tools only a full-access token can use (MCP_FULL_TOOLS): deleting a board, sharing it. */
  readonly full: boolean;
}

const TOOL_TEXT: Readonly<Record<string, string>> = {
  list_boards: 'See the list of your boards and organizations',
  get_board: 'Read what is on a board',
  render_board: 'Look at a board as a picture',
  export_svg: 'Save a board as an SVG drawing',
  view_asset: 'Open the pictures, PDFs and text files on a board',
  create_board: 'Make new boards, also in your organizations',
  rename_board: 'Rename boards',
  add_elements: 'Draw shapes, arrows, text, notes and graphs',
  update_elements: 'Resize, rotate, restyle or rewrite what is on a board',
  move_elements: 'Move things, alone or as a group',
  duplicate_elements: 'Copy things on a board',
  reorder_elements: 'Change what is in front',
  delete_elements: 'Remove things from a board',
  undo: 'Take back its own changes',
  add_image: 'Put pictures and PDFs on a board',
  render_latex: 'Place figures written in LaTeX (TikZ, pgfplots) on a board',
  delete_board: 'Delete whole boards, for good',
  share_board: 'Share boards: invite people, make and remove share links',
};
/** "export_svg" -> "Export svg": for a tool this page has no words for yet. */
function plainName(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim();
  return words === '' ? name : words[0]!.toUpperCase() + words.slice(1);
}

/**
 * What an agent can do, one line per tool of MCP_TOOLS: what reads first,
 * then what changes, then what only a full-access token can do, each in the
 * server's order. A tool without words here
 * is still listed by its name; one the server does not list as reading only
 * counts as one that changes something.
 */
export function toolTexts(tools: readonly string[] = MCP_TOOLS): ToolText[] {
  const all = tools.map((name) => {
    // Whether a read-only token may use it is the server's list (protocol-mcp.ts), not this page's.
    return { name, text: TOOL_TEXT[name] ?? plainName(name), changes: !MCP_READ_TOOLS.includes(name), full: MCP_FULL_TOOLS.includes(name) };
  });
  return [...all.filter((t) => !t.changes), ...all.filter((t) => t.changes && !t.full), ...all.filter((t) => t.full)];
}
