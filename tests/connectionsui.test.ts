/**
 * The DOM-free part of the account page's Connections section
 * (src/account/sections/connections-model.ts): setup snippets, token names,
 * wording of scope and last use, the token limit, the list's state, the
 * plain-words list of what an agent can do, and how a connected app is said.
 */
import { describe, expect, it } from 'vitest';
import { MAX_TOKENS_PER_USER, MCP_READ_TOOLS, MCP_TOOLS, TOKEN_NAME_MAX, type AccessToken } from '../server/protocol-mcp';
import type { OAuthGrant } from '../server/protocol-oauth';
import {
  SECRET_PLACEHOLDER,
  appFacts,
  appName,
  checkTokenName,
  claudeCommand,
  createdText,
  lastUsedText,
  mcpJson,
  TOKEN_ENV,
  mcpUrl,
  scopeHint,
  scopeLabel,
  shellWord,
  sortApps,
  sortTokens,
  suggestName,
  tokenList,
  tokenRoom,
  toolTexts,
} from '../src/account/sections/connections-model';

const tok = (id: string, name: string, createdAt = 1_000, scope: 'read' | 'write' = 'write', lastUsed = 0): AccessToken => ({ id, name, scope, createdAt, lastUsed });

describe('connected apps', () => {
  const app = (over: Partial<OAuthGrant> = {}): OAuthGrant => ({ id: 'g1', clientName: 'Claude', sentTo: 'claude.ai', scope: 'write', createdAt: Date.UTC(2026, 2, 12, 12), lastUsed: 0, ...over });

  it('names an app by what it calls itself, and says so when it gave no name', () => {
    expect(appName(app())).toBe('Claude');
    expect(appName(app({ clientName: '   ' }))).toBe('Unnamed app');
  });

  it('says where it signs in from, when it was connected and when it was last used', () => {
    const now = Date.UTC(2026, 2, 12, 12) + 5 * 60_000;
    expect(appFacts(app(), now, 'en-GB')).toBe('Signs in through claude.ai · Connected 12 March 2026 · Never used');
    expect(appFacts(app({ lastUsed: now - 60_000 }), now, 'en-GB')).toBe('Signs in through claude.ai · Connected 12 March 2026 · Used 1 minute ago');
    expect(appFacts(app({ sentTo: 'this computer' }), now, 'en-GB')).toMatch(/^An app on a computer you used · Connected/);
    expect(appFacts(app({ sentTo: '', createdAt: 0 }), now)).toBe('Never used');
  });

  it('lists the newest first', () => {
    const sorted = sortApps([app({ id: 'a', createdAt: 1 }), app({ id: 'c', createdAt: 3 }), app({ id: 'b', createdAt: 3 })]);
    expect(sorted.map((g) => g.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('mcpUrl', () => {
  it('is absolute and follows the base path', () => {
    expect(mcpUrl('https://quickwb.example/')).toBe('https://quickwb.example/api/mcp');
    expect(mcpUrl('https://example.org/wb/#account/connections')).toBe('https://example.org/wb/api/mcp');
    expect(mcpUrl('http://192.168.1.5:5173/index.html')).toBe('http://192.168.1.5:5173/api/mcp');
  });
});

describe('snippets', () => {
  const url = 'https://quickwb.example/api/mcp';
  const secret = 'qwb_AbC-12_xyz';

  it('fills the Claude Code command with the secret', () => {
    expect(claudeCommand(url, secret)).toBe(`claude mcp add --transport http quickwb ${url} --header "Authorization: Bearer ${secret}"`);
  });

  it('uses the placeholder without a secret', () => {
    expect(claudeCommand(url, null)).toBe(`claude mcp add --transport http quickwb ${url} --header "Authorization: Bearer ${SECRET_PLACEHOLDER}"`);
    expect(claudeCommand(url, '')).toContain(SECRET_PLACEHOLDER);
  });

  it('quotes a URL the shell would read otherwise', () => {
    const odd = "https://x.example/a b/it's/api/mcp";
    const cmd = claudeCommand(odd, secret);
    expect(cmd).toContain(`'https://x.example/a b/it'\\''s/api/mcp'`);
  });

  it('builds an mcpServers block that parses back and never holds the secret', () => {
    // A project's .mcp.json is meant to be committed: the token comes from the environment.
    const parsed = JSON.parse(mcpJson(url)) as unknown;
    expect(parsed).toEqual({ mcpServers: { quickwb: { type: 'http', url, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } } } });
    expect(TOKEN_ENV).toBe('QUICKWB_TOKEN');
    expect(mcpJson(url)).toContain('"Authorization": "Bearer ${QUICKWB_TOKEN}"');
    expect(mcpJson(url)).not.toContain(secret);
    // Indented over several lines, ready for a file.
    expect(mcpJson(url).split('\n').length).toBeGreaterThan(5);
  });

  it('shellWord leaves safe words alone and quotes the rest', () => {
    expect(shellWord('https://a.example:8080/api/mcp')).toBe('https://a.example:8080/api/mcp');
    expect(shellWord('a;b')).toBe("'a;b'");
    expect(shellWord('$(x)')).toBe("'$(x)'");
    expect(shellWord("it's")).toBe("'it'\\''s'");
  });
});

describe('wording', () => {
  it('names the scopes', () => {
    expect(scopeLabel('write')).toBe('Read and write');
    expect(scopeLabel('read')).toBe('Read only');
    expect(scopeHint('read')).toMatch(/cannot change anything/);
    expect(scopeHint('write')).toMatch(/cannot delete whole boards/);
    expect(scopeLabel('full')).toBe('Full access');
    expect(scopeHint('full')).toMatch(/delete whole boards.*share/);
  });

  it('says when a token was last used', () => {
    // Noon in the machine's own zone: the days are calendar days there.
    const now = new Date(2026, 11, 19, 12).getTime();
    expect(lastUsedText(0, now)).toBe('Never used');
    expect(lastUsedText(Number.NaN, now)).toBe('Never used');
    expect(lastUsedText(now - 10_000, now)).toBe('Used just now');
    // A clock a little ahead of the server's is still "just now".
    expect(lastUsedText(now + 5_000, now)).toBe('Used just now');
    expect(lastUsedText(now - 60_000, now)).toBe('Used 1 minute ago');
    expect(lastUsedText(now - 45 * 60_000, now)).toBe('Used 45 minutes ago');
    expect(lastUsedText(now - 60 * 60_000, now)).toBe('Used 1 hour ago');
    expect(lastUsedText(now - 5 * 3_600_000, now)).toBe('Used 5 hours ago');
    expect(lastUsedText(now - 30 * 3_600_000, now)).toBe('Used yesterday');
    expect(lastUsedText(now - 4 * 86_400_000, now)).toBe('Used 4 days ago');
    // Late last night, early this morning: yesterday, as the dates elsewhere say (not "8 hours ago").
    expect(lastUsedText(new Date(2026, 11, 18, 23).getTime(), new Date(2026, 11, 19, 7).getTime())).toBe('Used yesterday');
    expect(lastUsedText(new Date(2026, 11, 16, 23).getTime(), new Date(2026, 11, 18, 8).getTime())).toBe('Used 2 days ago');
    expect(lastUsedText(Date.UTC(2026, 2, 12, 12), now, 'en-GB')).toBe('Used 12 March 2026');
  });

  it('says when a token was made', () => {
    expect(createdText(Date.UTC(2026, 2, 12, 12), 'en-GB')).toBe('Made 12 March 2026');
    expect(createdText(0)).toBe('');
  });
});

describe('checkTokenName', () => {
  const existing = [tok('t1', 'Claude Code'), tok('t2', 'Laptop')];

  it('trims and joins spaces', () => {
    expect(checkTokenName('  My   desktop ', existing)).toEqual({ ok: true, name: 'My desktop' });
  });

  it('refuses an empty name', () => {
    const got = checkTokenName('   ', existing);
    expect(got.ok).toBe(false);
  });

  it('refuses a name that is too long, and takes one at the limit', () => {
    expect(checkTokenName('x'.repeat(TOKEN_NAME_MAX), []).ok).toBe(true);
    const got = checkTokenName('x'.repeat(TOKEN_NAME_MAX + 1), []);
    expect(got).toEqual({ ok: false, reason: `Use at most ${TOKEN_NAME_MAX} characters.` });
  });

  it('refuses the name of another token, case ignored', () => {
    expect(checkTokenName('claude code', existing).ok).toBe(false);
    expect(checkTokenName('Claude Code 2', existing).ok).toBe(true);
  });
});

describe('suggestName', () => {
  it('suggests the next free name', () => {
    expect(suggestName([])).toBe('Claude Code');
    expect(suggestName([tok('a', 'claude code')])).toBe('Claude Code 2');
    expect(suggestName([tok('a', 'Claude Code'), tok('b', 'Claude Code 2')])).toBe('Claude Code 3');
  });
});

describe('tokenRoom', () => {
  it('says nothing while there is plenty of room', () => {
    expect(tokenRoom(0)).toEqual({ full: false, left: MAX_TOKENS_PER_USER, text: '' });
    expect(tokenRoom(1).text).toBe('');
  });

  it('warns near the limit and stops at it', () => {
    expect(tokenRoom(MAX_TOKENS_PER_USER - 3).text).toMatch(/3 more tokens/);
    expect(tokenRoom(MAX_TOKENS_PER_USER - 1).text).toMatch(/1 more token\./);
    const full = tokenRoom(MAX_TOKENS_PER_USER);
    expect(full.full).toBe(true);
    expect(full.text).toMatch(/Revoke one/);
    expect(tokenRoom(MAX_TOKENS_PER_USER + 5)).toMatchObject({ full: true, left: 0 });
  });
});

describe('token list', () => {
  it('sorts newest first, then by name', () => {
    const sorted = sortTokens([tok('a', 'B', 1), tok('b', 'A', 2), tok('c', 'A', 1)]);
    expect(sorted.map((t) => t.id)).toEqual(['b', 'c', 'a']);
  });

  it('handles 0, 1 and 200 tokens', () => {
    let state = tokenList({ tokens: [] }, { type: 'loaded', tokens: [] });
    expect(state.tokens).toEqual([]);
    state = tokenList(state, { type: 'added', token: tok('t1', 'One', 5) });
    expect(state.tokens.map((t) => t.id)).toEqual(['t1']);
    state = tokenList(state, { type: 'removed', id: 't1' });
    expect(state.tokens).toEqual([]);
    const many = Array.from({ length: 200 }, (_, i) => tok(`t${i}`, `Token ${i}`, i));
    state = tokenList(state, { type: 'loaded', tokens: many });
    expect(state.tokens).toHaveLength(200);
    expect(state.tokens[0]!.id).toBe('t199');
    state = tokenList(state, { type: 'removed', id: 't100' });
    expect(state.tokens).toHaveLength(199);
    expect(state.tokens.some((t) => t.id === 't100')).toBe(false);
  });

  it('adds a new token once, at the top', () => {
    const start = tokenList({ tokens: [] }, { type: 'loaded', tokens: [tok('a', 'Old', 1)] });
    const once = tokenList(start, { type: 'added', token: tok('b', 'New', 9) });
    const twice = tokenList(once, { type: 'added', token: tok('b', 'New', 9) });
    expect(twice.tokens.map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('removing an unknown id changes nothing', () => {
    const start = tokenList({ tokens: [] }, { type: 'loaded', tokens: [tok('a', 'Old')] });
    expect(tokenList(start, { type: 'removed', id: 'zzz' }).tokens).toEqual(start.tokens);
  });
});

describe('toolTexts', () => {
  it('has plain words for every tool of the contract, reads first', () => {
    const texts = toolTexts();
    expect(texts.map((t) => t.name).sort()).toEqual([...MCP_TOOLS].sort());
    for (const t of texts) {
      expect(t.text).not.toMatch(/_/);
      expect(t.text[0]).toBe(t.text[0]!.toUpperCase());
    }
    const firstChange = texts.findIndex((t) => t.changes);
    expect(texts.slice(firstChange).every((t) => t.changes)).toBe(true);
    expect(texts.find((t) => t.name === 'get_board')?.changes).toBe(false);
    expect(texts.find((t) => t.name === 'delete_elements')?.changes).toBe(true);
    // render_latex places a figure: the server wants a read and write token for it.
    expect(texts.find((t) => t.name === 'render_latex')?.changes).toBe(true);
    // Exactly the tools the server lets a read-only token use are listed under "With any token".
    expect(texts.filter((t) => !t.changes).map((t) => t.name)).toEqual([...MCP_READ_TOOLS].sort((a, b) => MCP_TOOLS.indexOf(a) - MCP_TOOLS.indexOf(b)));
    // Deleting and sharing boards come last, apart: only a full-access token does them.
    expect(texts.filter((t) => t.full).map((t) => t.name)).toEqual(['delete_board', 'share_board']);
    expect(texts.slice(-2).every((t) => t.full && t.changes)).toBe(true);
    // Every tool has its own words.
    for (const t of texts) expect(t.text.toLowerCase()).not.toBe(t.name.replace(/_/g, ' '));
  });

  it('lists an unknown tool by its name, as one that changes something', () => {
    expect(toolTexts(['list_boards', 'move_board'])).toEqual([
      { name: 'list_boards', text: 'See the list of your boards and organizations', changes: false, full: false },
      { name: 'move_board', text: 'Move board', changes: true, full: false },
    ]);
  });
});
