import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../server/protocol';
import { ApiFailure, createApi } from '../src/account/api';
import { leaveHandoff, takeHandoff } from '../src/account/handoff';
import { BoardLoadError, chooseBoard, FIRST_BOARD_NAME, loadBoard } from '../src/account/load';
import { POINTER_KEY, readPointer, writePointer } from '../src/account/pointers';
import { decideStartup } from '../src/account/startup';
import { createCapture, uploadBoard } from '../src/account/transfer';
import { Store } from '../src/core/store';
import { FakeServer } from './accounthelpers';
import { rect, STYLE } from './helpers';

const image = (assetId: string) => ({ id: `el-${assetId}`, type: 'image', assetId, x: 0, y: 0, w: 1, h: 1, rotation: 0, style: STYLE });
const file = (text: string, mime = 'image/png') => ({ name: 'a.png', mime, blob: new Blob([text]) });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session probe', () => {
  const probe = (answer: () => Response | Promise<Response>) =>
    createApi({ fetch: async () => answer(), base: 'http://host/sub/' }).probeSession(1000);

  it('accepts only a QuickWB answer', async () => {
    await expect(probe(() => Response.json({ app: 'quickwb', user: null, signupAllowed: false }))).resolves.toEqual({
      kind: 'server',
      info: { app: 'quickwb', user: null, signupAllowed: false, signup: 'closed', features: { latex: false } },
    });
    for (const answer of [
      () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }),
      () => new Response('not found', { status: 404 }),
      () => Response.json({ user: null }),
      () => Response.json({ app: 'quickwb', user: { id: 1 } }),
    ]) {
      await expect(probe(answer)).resolves.toEqual({ kind: 'none' });
    }
  });

  it('tells an unreachable server from a static host', async () => {
    await expect(probe(() => new Response('bad gateway', { status: 502 }))).resolves.toEqual({ kind: 'unreachable' });
    await expect(
      probe(() => {
        throw new TypeError('offline');
      }),
    ).resolves.toEqual({ kind: 'unreachable' });
  });

  it('asks relative to the page, so a sub-path works', async () => {
    const server = new FakeServer();
    await server.api.listBoards();
    expect(server.log()).toEqual(['GET boards']);
  });
});

describe('startup', () => {
  const server = (user: User | null) =>
    ({ kind: 'server', info: { app: 'quickwb', user, signupAllowed: true, signup: 'open', features: { latex: false } } }) as const;

  it('decides from the probe and the pointer', () => {
    const user: User = { id: 'u', username: 'alice', displayName: '', avatar: 0, role: 'user' };
    expect(decideStartup(server(user), null)).toEqual({ kind: 'user', user, signupAllowed: true });
    expect(decideStartup(server(null), null).kind).toBe('guest');
    expect(decideStartup(server(null), { username: 'alice' })).toMatchObject({ kind: 'expired', username: 'alice' });
    expect(decideStartup({ kind: 'none' }, null).kind).toBe('none');
    expect(decideStartup({ kind: 'unreachable' }, null).kind).toBe('none');
    expect(decideStartup({ kind: 'unreachable' }, { username: 'alice' })).toMatchObject({ kind: 'offline', serverGone: false });
    expect(decideStartup({ kind: 'none' }, { username: 'alice' })).toMatchObject({ kind: 'offline', serverGone: true });
  });

  it('keeps only the user name and board id locally, and survives junk', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
    });
    writePointer({ username: 'alice', boardId: 'b1', apiKey: 'secret' } as never);
    expect(data.get(POINTER_KEY)).toBe('{"username":"alice","boardId":"b1"}');
    expect(readPointer()).toEqual({ username: 'alice', boardId: 'b1' });
    for (const junk of ['{', 'null', '{"username":5}', '"x"']) {
      data.set(POINTER_KEY, junk);
      expect(readPointer()).toBeNull();
    }
  });
});

describe('handing over to the next page', () => {
  const storage = () => {
    const data = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
      removeItem: (k: string) => data.delete(k),
    });
    return data;
  };

  it('is read once, by the same account only, and checked', () => {
    const data = storage();
    const note = {
      username: 'alice',
      view: { boardId: 'b', camera: { x: 1, y: 2, z: 3 } },
      notice: 'hello',
      look: { theme: 'dark' as const, prefs: { stroke: 'ink' } },
    };
    leaveHandoff(note);
    expect(takeHandoff('alice')).toEqual(note);
    expect(takeHandoff('alice')).toBeNull();
    leaveHandoff(note);
    expect(takeHandoff('bob')).toBeNull();
    expect(data.size).toBe(0);
    data.set('quickwb.handoff', JSON.stringify({ username: 'alice', view: { boardId: 'b', camera: { x: 'a' } }, look: { theme: 'neon' } }));
    expect(takeHandoff('alice')).toEqual({ username: 'alice', view: undefined, notice: undefined, look: undefined });
    data.set('quickwb.handoff', '{');
    expect(takeHandoff('alice')).toBeNull();
  });
});

describe('choosing a board', () => {
  it('takes the last opened, else the newest, else creates one', async () => {
    const server = new FakeServer();
    await expect(chooseBoard(server.api, 'gone')).resolves.toMatchObject({ name: FIRST_BOARD_NAME });
    server.boards.clear();
    server.addBoard({ id: 'old', updatedAt: 1 });
    server.addBoard({ id: 'new', updatedAt: 9 });
    await expect(chooseBoard(server.api, 'old')).resolves.toMatchObject({ id: 'old' });
    await expect(chooseBoard(server.api, 'gone')).resolves.toMatchObject({ id: 'new' });
  });

  it('does not create a board when the list cannot be read', async () => {
    const server = new FakeServer();
    server.fail('GET boards', { status: 500 });
    await expect(chooseBoard(server.api, undefined)).rejects.toBeInstanceOf(ApiFailure);
    expect(server.log()).toEqual(['GET boards']);
  });
});

describe('loading a board', () => {
  it('sanitises the document, preferences and theme and downloads the assets', async () => {
    const server = new FakeServer();
    server.addBoard({
      id: 'b',
      data: {
        document: { elements: [image('a'), rect('r'), { type: 'bogus' }], camera: { x: 1, y: 2, z: 3 } },
        prefs: { stroke: 'url(x)', strokeWidth: 7 },
        theme: 'neon',
      },
      assets: new Map([
        ['a', file('png')],
        ['unused', file('zzz')],
      ]),
    });
    const loaded = await loadBoard(server.api, 'b');
    expect(loaded.doc.elements.map((e) => e.id)).toEqual(['el-a', 'r']);
    expect(loaded.dropped).toBe(1);
    expect(loaded.prefs.stroke).toBe('ink');
    expect(loaded.prefs.strokeWidth).toBe(7);
    expect(loaded.theme).toBeNull();
    expect(loaded.assets.map((a) => [a.id, a.blob.type])).toEqual([['a', 'image/png']]);
    expect(await loaded.assets[0].blob.text()).toBe('png');
    expect(loaded.known).toEqual(['a', 'unused']);
    expect(loaded.held).toEqual([]);
    expect(server.log()).not.toContain('GET boards/b/assets/unused');
  });

  it('holds an asset that cannot be downloaded instead of failing', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b', data: { document: { elements: [image('a'), image('nowhere')] } }, assets: new Map([['a', file('x')]]) });
    server.fail('GET boards/b/assets/a', 'network', { status: 500 });
    const loaded = await loadBoard(server.api, 'b');
    expect(loaded.assets).toEqual([]);
    expect([...loaded.held].sort()).toEqual(['a', 'nowhere']);
    // Only the second is not on the server at all.
    expect(loaded.missing).toEqual(['nowhere']);
  });

  it('fails the load when the session ends during the downloads', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b', data: { document: { elements: [image('a')] } }, assets: new Map([['a', file('x')]]) });
    server.fail('GET boards/b/assets/a', { status: 401 });
    await expect(loadBoard(server.api, 'b')).rejects.toMatchObject({ status: 401 });
  });

  it('starts a never-saved board empty', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b' });
    await expect(loadBoard(server.api, 'b')).resolves.toMatchObject({ fresh: true, doc: { elements: [] }, theme: null });
  });

  it('refuses data that is not a board, so that nothing gets saved over it', async () => {
    const server = new FakeServer();
    for (const data of [5, 'x', [], {}, { document: {} }, { document: { elements: 'all' } }, { document: { elements: [{ type: 'bogus' }] } }]) {
      server.addBoard({ id: 'b', data });
      await expect(loadBoard(server.api, 'b'), JSON.stringify(data)).rejects.toBeInstanceOf(BoardLoadError);
    }
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('copying a board into the account', () => {
  const store = () => {
    const s = new Store();
    s.assets.put({ id: 'a', ...file('png') });
    s.addElements([image('a') as never]);
    return s;
  };

  it('creates a board with the content and its files', async () => {
    const server = new FakeServer();
    const { meta, skipped } = await uploadBoard(server.api, '  ', createCapture(store())());
    expect(skipped).toBe(0);
    const board = server.boards.get(meta.id)!;
    expect(board.name).toBe('Board');
    expect(board.version).toBe(1);
    expect([...board.assets.keys()]).toEqual(['a']);
  });

  it('removes the half-made board when the copy fails', async () => {
    const server = new FakeServer();
    server.fail('PUT boards/new1/assets/a', { status: 413, code: 'quota' });
    await expect(uploadBoard(server.api, 'Copy', createCapture(store())())).rejects.toMatchObject({ code: 'quota' });
    expect(server.boards.size).toBe(0);
  });
});
