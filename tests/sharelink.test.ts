import { afterEach, describe, expect, it, vi } from 'vitest';
import { LINK_URL_PREFIX } from '../server/protocol-sharing';
import { ApiFailure } from '../src/account/api';
import { BoardLoadError } from '../src/account/load';
import type { Startup } from '../src/account/startup';
import {
  BOARD_FULL_MESSAGE,
  DEAD_LINK_MESSAGE,
  guestLabel,
  guestSignInNote,
  guestStatusView,
  joinFallsBack,
  NO_TOKEN,
  OUTSIDE_SHARING_MESSAGE,
  shareProblem,
  shareStart,
} from '../src/collab/sharelink';
import { hashFor, parseHash, parseMemory, rememberView, shareToken, startRoute, VIEW_KEY } from '../src/home/route';

/** A token as the server makes them: 32 random bytes, base64url. */
const TOKEN = 'Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5';
const T43 = TOKEN.slice(0, 43);

describe('share link routes', () => {
  it('reads #s/<token> as a share link', () => {
    expect(LINK_URL_PREFIX).toBe('#s/');
    expect(parseHash(`#s/${T43}`)).toEqual({ view: 'share', token: T43 });
    expect(hashFor({ view: 'share', token: T43 })).toBe(`#s/${T43}`);
    // A reload of the address opens the link again.
    expect(startRoute(`#s/${T43}`, JSON.stringify({ view: 'board', id: 'x' }), null)).toEqual({ view: 'share', token: T43 });
  });

  it('drops what messengers glue to a link', () => {
    for (const tail of ['.', ',', ')', '%29', '"', '>', ' ', '%20and more', '/']) {
      expect(parseHash(`#s/${T43}${tail}`)).toEqual({ view: 'share', token: T43 });
    }
    expect(shareToken(`  ${T43}  `)).toBe(T43);
  });

  it('opens anything else after #s/ as a dead link (no request is made for it)', () => {
    for (const bad of ['', 'abc', '!!!', '%E0%A4%A', 'a'.repeat(201), `.${T43}`]) {
      expect(parseHash(`#s/${bad}`)).toEqual({ view: 'share', token: '' });
    }
    // Not share links at all.
    expect(parseHash(`#s${T43}`)).toBeNull();
    expect(parseHash(`#S/${T43}`)).toBeNull();
  });

  it('never remembers a share link (the token stays in the address and in memory)', () => {
    const stored = new Map<string, string>();
    const storage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) };
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('localStorage', storage);
    rememberView({ view: 'share', token: T43 }, 'dark');
    expect(stored.size).toBe(0);
    rememberView({ view: 'board', id: 'b1' }, 'dark');
    expect(stored.get(VIEW_KEY)).not.toContain(T43);
    // A stored share route (from an older build, or tampering) reads as nothing.
    expect(parseMemory(JSON.stringify({ view: 'share', token: T43 })).route).toBeNull();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
});

describe('who opens a link how', () => {
  const user = { id: 'u1', username: 'ana', displayName: '', avatar: 0, role: 'user' as const, createdAt: 0 };
  it('joins when signed in, else opens as a guest', () => {
    const kinds: Startup[] = [
      { kind: 'none' },
      { kind: 'guest', signupAllowed: true },
      { kind: 'expired', username: 'ana', signupAllowed: false },
      { kind: 'offline', username: 'ana', serverGone: false },
    ];
    for (const s of kinds) expect(shareStart(s)).toBe('guest');
    const signedIn: Startup = { kind: 'user', user: user as never, signupAllowed: true };
    expect(shareStart(signedIn)).toBe('join');
  });

  it('falls back to a guest only when the session ended before the join', () => {
    expect(joinFallsBack(new ApiFailure(401, 'unauthenticated', ''))).toBe(true);
    for (const status of [0, 403, 404, 409, 429, 500]) expect(joinFallsBack(new ApiFailure(status, 'x', ''))).toBe(false);
    expect(joinFallsBack(new Error('x'))).toBe(false);
  });
});

describe('a link that cannot be opened', () => {
  it('says a dead link no longer works, with no retry', () => {
    for (const err of [NO_TOKEN, new ApiFailure(404, 'not_found', 'Not found.')]) {
      const p = shareProblem(err);
      expect(p.kind).toBe('dead');
      expect(p.message).toBe(DEAD_LINK_MESSAGE);
      expect(p.message).toBe('This link no longer works. Ask the person who shared it for a new one.');
      expect(p.retry).toBe(false);
    }
  });

  it('explains sharing outside the organization being off', () => {
    const p = shareProblem(new ApiFailure(403, 'forbidden', 'This organization does not allow sharing its boards with people outside it.'));
    expect(p).toMatchObject({ kind: 'outside', message: OUTSIDE_SHARING_MESSAGE, retry: false });
  });

  it('offers to try again after rate limits and network trouble, not after a member limit', () => {
    expect(shareProblem(new ApiFailure(429, 'rate_limited', ''))).toMatchObject({ kind: 'busy', retry: true });
    expect(shareProblem(new ApiFailure(429, 'busy', '')).message).toBe('The server is busy. Wait a moment and try again.');
    expect(shareProblem(new ApiFailure(0, 'network', ''))).toMatchObject({ kind: 'unreachable', message: 'Cannot reach the server.', retry: true });
    expect(shareProblem(new ApiFailure(503, 'error', 'Down.'))).toMatchObject({ kind: 'unreachable', retry: true });
    const limit = shareProblem(new ApiFailure(409, 'limit', 'A board can have at most 100 members.'));
    expect(limit).toMatchObject({ kind: 'limit', message: BOARD_FULL_MESSAGE, retry: false });
    expect(BOARD_FULL_MESSAGE).toMatch(/as many people as it can have \(100\)\. Ask the person who shared it/);
  });

  it('passes on what is wrong with a board that cannot be read', () => {
    expect(shareProblem(new BoardLoadError('The saved board is damaged and cannot be read.'))).toMatchObject({
      message: 'The saved board is damaged and cannot be read.',
      retry: true,
    });
    expect(shareProblem(undefined).message).toBe('Something went wrong.');
  });
});

describe('a guest', () => {
  it('is told whether an account can be made here', () => {
    expect(guestSignInNote(true, 'open')).not.toMatch(/approval|cannot be created/);
    expect(guestSignInNote(true, undefined)).not.toMatch(/approval|cannot be created/);
    expect(guestSignInNote(true, 'approval')).toMatch(/admin’s approval/);
    expect(guestSignInNote(false, 'open')).toMatch(/cannot be created/);
    expect(guestSignInNote(true, 'closed')).toMatch(/cannot be created/);
  });

  it('is labelled with what the link lets them do', () => {
    expect(guestLabel('editor')).toMatch(/can edit/);
    expect(guestLabel('viewer')).toMatch(/only view/);
  });

  it('shows a guest whose board is gone that the link no longer works; everything else as for members', () => {
    expect(guestStatusView({ status: 'gone', message: 'This board no longer exists on the server.', mayEdit: true, unsaved: false })).toEqual({
      status: 'gone',
      tone: 'problem',
      text: 'No access',
      message: DEAD_LINK_MESSAGE,
    });
    expect(guestStatusView({ status: 'saved', message: '', mayEdit: true, unsaved: false }).text).toBe('Saved');
    expect(guestStatusView({ status: 'saved', message: '', mayEdit: false, unsaved: false })).toMatchObject({ status: 'readonly', text: 'View only' });
  });
});
