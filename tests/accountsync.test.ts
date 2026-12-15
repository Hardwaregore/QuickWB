import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadBoard } from '../src/account/load';
import { BoardSync, RETRY_MAX_MS, SAVE_DELAY_MS, type SyncOptions, type SyncStatus } from '../src/account/sync';
import { createCapture } from '../src/account/transfer';
import { Store } from '../src/core/store';
import type { WBElement } from '../src/core/types';
import { MAX_ASSET_BYTES } from '../server/protocol';
import { FakeServer } from './accounthelpers';
import { rect, STYLE } from './helpers';

const image = (id: string, assetId: string): WBElement => ({ id, type: 'image', assetId, x: 0, y: 0, w: 10, h: 10, rotation: 0, style: STYLE });
const asset = (id: string, text = 'bytes') => ({ id, blob: new Blob([text]), mime: 'image/png', name: `${id}.png` });

function setup(options: Partial<SyncOptions> & { held?: string[] } = {}) {
  const server = new FakeServer();
  const board = server.addBoard({ id: 'b1' });
  const store = new Store();
  const statuses: SyncStatus[] = [];
  let sameUser = true;
  const sync = new BoardSync({
    api: server.api,
    boardId: 'b1',
    version: 0,
    known: [],
    capture: createCapture(store, options.held),
    verifyUser: async () => sameUser,
    onStatus: (s) => statuses.push(s),
    ...options,
  });
  store.subscribe((changed) => {
    if (['elements', 'camera', 'prefs', 'theme', 'assets'].some((k) => changed.has(k as never))) sync.markDirty();
  });
  const add = (...els: WBElement[]) => {
    store.addElements(els);
    store.commit();
  };
  const savedIds = () => (board.data as { document: { elements: WBElement[] } } | null)?.document.elements.map((e) => e.id);
  const puts = () => server.log().filter((l) => l === 'PUT boards/b1');
  return { server, board, store, sync, statuses, add, savedIds, puts, otherUser: () => (sameUser = false) };
}

/** Another device draws something: the stored board really differs afterwards. */
function drawElsewhere(board: { version: number; data: unknown }): void {
  const data = board.data as { document: { elements: WBElement[] } };
  board.version++;
  board.data = { ...data, document: { ...data.document, elements: [...data.document.elements, rect('theirs')] } };
}

/** Let the debounce (or a retry delay) pass and the requests settle. */
const pass = (ms = SAVE_DELAY_MS) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('saving', () => {
  it('debounces changes into one save and reports saving, then saved', async () => {
    const t = setup();
    t.add(rect('a'));
    t.add(rect('b'));
    expect(t.sync.unsaved).toBe(true);
    expect(t.server.calls).toEqual([]);
    await pass();
    expect(t.puts()).toHaveLength(1);
    expect(t.savedIds()).toEqual(['a', 'b']);
    expect(t.statuses).toEqual(['saving', 'saved']);
    expect(t.sync.unsaved).toBe(false);
    expect(t.server.calls[0].headers['x-quickwb']).toBe('1');
  });

  it('keeps one request in flight and saves what changed meanwhile afterwards, on the new version', async () => {
    const t = setup();
    const release = t.server.hold('PUT boards/b1');
    t.add(rect('a'));
    await pass();
    t.add(rect('b'));
    await pass(10 * SAVE_DELAY_MS);
    expect(t.puts()).toHaveLength(1);
    release();
    await pass();
    await pass();
    expect(t.puts()).toHaveLength(2);
    expect(t.server.maxInFlight).toBe(1);
    expect(t.savedIds()).toEqual(['a', 'b']);
    expect(t.board.version).toBe(2);
    expect(t.sync.status).toBe('saved');
  });

  it('does not send a board that did not change', async () => {
    const t = setup({ clean: true });
    t.sync.markDirty();
    await pass();
    expect(t.server.calls).toEqual([]);
    expect(t.sync.status).toBe('saved');
  });

  it('flush saves at once and says whether everything is saved', async () => {
    const t = setup();
    t.add(rect('a'));
    await expect(t.sync.flush()).resolves.toBe(true);
    expect(t.savedIds()).toEqual(['a']);
    t.server.fail('PUT boards/b1', 'network');
    t.add(rect('b'));
    await expect(t.sync.flush()).resolves.toBe(false);
  });

  it('sends nothing while paused (a board being deleted) and continues after resume', async () => {
    const t = setup();
    t.add(rect('a'));
    await t.sync.pause();
    await pass(RETRY_MAX_MS);
    await expect(t.sync.flush()).resolves.toBe(false);
    expect(t.server.calls).toEqual([]);
    t.sync.resume();
    await pass();
    expect(t.savedIds()).toEqual(['a']);
  });
});

describe('assets', () => {
  it('uploads what the server lacks before saving the board, once', async () => {
    const t = setup();
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'));
    await pass();
    expect(t.server.log()).toEqual(['PUT boards/b1/assets/x', 'PUT boards/b1']);
    expect(t.board.assets.get('x')?.name).toBe('x.png');
    t.add(rect('r'));
    await pass();
    expect(t.server.log().filter((l) => l.includes('assets'))).toHaveLength(1);
  });

  it('uploads an asset again when an undone deletion brings it back', async () => {
    const t = setup();
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'));
    await pass();
    t.store.removeElements(['i']);
    t.store.commit();
    await pass();
    expect(t.board.assets.size).toBe(0);
    t.store.undo();
    await pass();
    expect([...t.board.assets.keys()]).toEqual(['x']);
    expect(t.sync.status).toBe('saved');
  });

  it('uploads what the save reports missing', async () => {
    const t = setup({ known: ['x'] });
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'));
    await pass();
    expect(t.server.log()).toEqual(['PUT boards/b1', 'PUT boards/b1/assets/x']);
    expect(t.board.assets.has('x')).toBe(true);
    expect(t.sync.status).toBe('saved');
  });

  it('keeps an asset that failed to download listed, even after its element is deleted', async () => {
    const t = setup({ known: ['lost'], held: ['lost'] });
    t.board.assets.set('lost', { name: 'n', mime: 'image/png', blob: new Blob(['kept']) });
    t.add(image('i', 'lost'));
    await pass();
    t.store.removeElements(['i']);
    t.store.commit();
    await pass();
    expect(t.board.assets.has('lost')).toBe(true);
    expect((t.server.calls.at(-1)!.body as { assetIds: string[] }).assetIds).toEqual(['lost']);
  });

  it('renames asset ids the server would refuse, in what is sent only', async () => {
    const t = setup();
    t.store.assets.put(asset('../odd id'));
    t.add(image('i', '../odd id'));
    await pass();
    const [id] = [...t.board.assets.keys()];
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect((t.board.data as { document: { elements: { assetId: string }[] } }).document.elements[0].assetId).toBe(id);
    expect((t.store.elements[0] as { assetId: string }).assetId).toBe('../odd id');
  });

  it('saves the board but not "saved" when a file is too large', async () => {
    const t = setup();
    const big = { ...asset('big'), blob: { size: MAX_ASSET_BYTES + 1 } as Blob };
    t.store.assets.put(big);
    t.add(image('i', 'big'), rect('r'));
    await pass();
    expect(t.savedIds()).toEqual(['i', 'r']);
    expect(t.sync.status).toBe('toolarge');
    expect(t.sync.unsaved).toBe(true);
    await expect(t.sync.flush()).resolves.toBe(false);
    // Removing the file makes it saved again.
    t.store.removeElements(['i']);
    t.store.commit();
    await pass();
    expect(t.sync.status).toBe('saved');
  });

  it('reports a full quota and tries again on flush', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1/assets/x', { status: 413, code: 'quota' });
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'));
    await pass();
    expect(t.sync.status).toBe('toolarge');
    expect(t.sync.message).toContain('full');
    await expect(t.sync.flush()).resolves.toBe(true);
    expect(t.board.assets.has('x')).toBe(true);
  });
});

describe('failures', () => {
  it('retries no answer and server errors with a growing delay', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1', 'network', { status: 503 });
    t.add(rect('a'));
    await pass();
    expect(t.sync.status).toBe('retrying');
    // Further changes do not bring the retry forward.
    t.add(rect('b'));
    await pass(999);
    expect(t.puts()).toHaveLength(1);
    await pass(1);
    expect(t.puts()).toHaveLength(2);
    await pass(1999);
    expect(t.puts()).toHaveLength(2);
    await pass(1);
    expect(t.puts()).toHaveLength(3);
    expect(t.savedIds()).toEqual(['a', 'b']);
    expect(t.sync.status).toBe('saved');
  });

  it('stops on 401 and resumes after signing in again', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1', { status: 401, code: 'unauthenticated' });
    t.add(rect('a'));
    await pass();
    expect(t.sync.status).toBe('signedout');
    t.add(rect('b'));
    await pass(RETRY_MAX_MS * 2);
    await expect(t.sync.flush()).resolves.toBe(false);
    expect(t.puts()).toHaveLength(1);
    t.sync.resume();
    await pass();
    expect(t.savedIds()).toEqual(['a', 'b']);
    expect(t.sync.status).toBe('saved');
  });

  it('never saves over a board that moved on (409)', async () => {
    const t = setup();
    t.board.version = 5;
    t.board.data = { document: { elements: [rect('theirs')] } };
    t.add(rect('mine'));
    await pass();
    expect(t.sync.status).toBe('conflict');
    t.add(rect('more'));
    await pass(RETRY_MAX_MS);
    await expect(t.sync.flush()).resolves.toBe(false);
    t.sync.resume();
    await pass();
    expect(t.puts()).toHaveLength(1);
    expect(t.savedIds()).toEqual(['theirs']);
    expect(t.sync.unsaved).toBe(true);
  });

  it('recognises its own save whose answer got lost', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1', 'lost-answer');
    t.add(rect('a'));
    await pass();
    t.add(rect('b'));
    await pass(1000);
    await pass();
    expect(t.sync.status).toBe('saved');
    expect(t.savedIds()).toEqual(['a', 'b']);
    expect(t.board.version).toBe(2);
  });

  it('after a lost request, somebody else’s save is still a conflict', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1', 'network');
    t.add(rect('a'));
    await pass();
    t.board.version = 1;
    t.board.data = { document: { elements: [] } };
    await pass(1000);
    expect(t.sync.status).toBe('conflict');
  });

  it('a missing board is "gone" for the same user', async () => {
    const t = setup();
    t.server.boards.clear();
    t.add(rect('a'));
    await pass();
    expect(t.sync.status).toBe('gone');
  });

  it('a missing board means "signed out" when somebody else is signed in', async () => {
    const t = setup();
    t.otherUser();
    t.server.boards.clear();
    t.add(rect('a'));
    await pass();
    expect(t.sync.status).toBe('signedout');
  });

  it('does not loop on a request the server refuses', async () => {
    const t = setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    t.server.fail('PUT boards/b1', { status: 400, code: 'invalid' });
    t.add(rect('a'));
    await pass(RETRY_MAX_MS);
    expect(t.sync.status).toBe('failed');
    expect(t.puts()).toHaveLength(1);
    t.add(rect('b'));
    await pass();
    expect(t.sync.status).toBe('saved');
  });
});

describe('after an answer got lost', () => {
  it('sends an undone change again instead of calling it saved', async () => {
    const t = setup();
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'), rect('r'));
    await pass();
    // "Clear board": the server takes it (and deletes the file), the answer never arrives.
    t.server.fail('PUT boards/b1', 'lost-answer');
    t.store.removeElements(['i', 'r']);
    t.store.commit();
    await pass();
    expect(t.savedIds()).toEqual([]);
    expect(t.board.assets.size).toBe(0);
    t.store.undo();
    await pass(1000);
    await pass();
    expect(t.savedIds()).toEqual(['i', 'r']);
    expect([...t.board.assets.keys()]).toEqual(['x']);
    expect(t.sync.status).toBe('saved');
  });

  it('still knows its own save after many more attempts without an answer', async () => {
    const t = setup();
    t.server.fail('PUT boards/b1', 'lost-answer', 'network', 'network', 'network', 'network', 'network');
    for (let i = 0; i < 6; i++) {
      t.add(rect(`r${i}`));
      await pass(RETRY_MAX_MS);
    }
    await pass(RETRY_MAX_MS);
    expect(t.sync.status).toBe('saved');
    expect(t.savedIds()).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
  });
});

describe('a full quota', () => {
  it('uploads a replacement once the same save has made room for it', async () => {
    const t = setup();
    t.store.assets.put(asset('old'));
    t.add(image('i', 'old'));
    await pass();
    t.server.fail('PUT boards/b1/assets/new', { status: 413, code: 'quota' });
    t.store.assets.put(asset('new'));
    t.store.removeElements(['i']);
    t.add(image('j', 'new'));
    await pass();
    expect([...t.board.assets.keys()]).toEqual(['new']);
    expect(t.sync.status).toBe('saved');
  });
});

describe('a board that moved on elsewhere', () => {
  /** A tab that loaded the board and saved it once. */
  async function stale() {
    const t = setup();
    t.add(rect('a'));
    await pass();
    drawElsewhere(t.board);
    return t;
  }
  const scroll = (t: ReturnType<typeof setup>, x: number) => t.store.setCamera({ x, y: 0, z: 1 });

  it('has nothing to lose when only the view changed here', async () => {
    const t = await stale();
    scroll(t, 50);
    await pass();
    expect(t.sync.status).toBe('conflict');
    expect(t.sync.onlyViewChanged).toBe(true);
    t.add(rect('b'));
    expect(t.sync.onlyViewChanged).toBe(false);
  });

  it('has something to lose after an edit, a theme change or a lost save of an edit', async () => {
    const edited = await stale();
    edited.add(rect('b'));
    await pass();
    expect(edited.sync.onlyViewChanged).toBe(false);

    const themed = await stale();
    themed.store.setTheme('dark');
    await pass();
    expect(themed.sync.onlyViewChanged).toBe(false);

    const lost = setup();
    lost.server.fail('PUT boards/b1', 'network');
    lost.add(rect('a'));
    await pass();
    lost.board.version = 1;
    await pass(1000);
    expect(lost.sync.status).toBe('conflict');
    expect(lost.sync.onlyViewChanged).toBe(false);
  });

  it('a view change whose answer got lost is still nothing to lose', async () => {
    const t = setup();
    t.add(rect('a'));
    await pass();
    t.server.fail('PUT boards/b1', 'network');
    scroll(t, 10);
    await pass();
    drawElsewhere(t.board);
    await pass(1000);
    expect(t.sync.status).toBe('conflict');
    expect(t.sync.onlyViewChanged).toBe(true);
  });

  it('knows nothing was agreed for a board that was never saved', async () => {
    const t = setup();
    t.board.version = 3;
    scroll(t, 10);
    await pass();
    expect(t.sync.onlyViewChanged).toBe(false);
  });
});

describe('a board another device only panned or zoomed', () => {
  /** What that device does: load the board as the app does, move the view, save. */
  async function panElsewhere(t: ReturnType<typeof setup>): Promise<void> {
    const loaded = await loadBoard(t.server.api, 'b1');
    const store = new Store();
    for (const a of loaded.assets) store.assets.put(a);
    store.loadDocument(loaded.doc);
    store.setPrefs(loaded.prefs);
    store.setTheme(loaded.theme ?? 'light');
    const other = new BoardSync({
      api: t.server.api,
      boardId: 'b1',
      version: loaded.meta.version,
      known: loaded.known,
      capture: createCapture(store, loaded.held),
      verifyUser: async () => true,
      clean: true,
    });
    store.setCamera({ x: 500, y: 20, z: 2 });
    other.markDirty();
    await expect(other.flush()).resolves.toBe(true);
  }

  it('takes what is drawn here without asking, and again the next time', async () => {
    const t = setup();
    t.store.assets.put(asset('x'));
    // `locked: false` does not survive loading: the other device saves the board without it.
    t.add(image('i', 'x'), { ...rect('a'), locked: false });
    await pass();
    for (const id of ['b', 'c']) {
      const before = t.board.version;
      await panElsewhere(t);
      expect(t.board.version).toBe(before + 1);
      t.add(rect(id));
      await pass();
      expect(t.sync.status).toBe('saved');
    }
    expect(t.savedIds()).toEqual(['i', 'a', 'b', 'c']);
    expect([...t.board.assets.keys()]).toEqual(['x']);
    expect(t.statuses).not.toContain('conflict');
  });

  it('takes a view change made here too', async () => {
    const t = setup();
    t.add(rect('a'));
    await pass();
    await panElsewhere(t);
    t.store.setCamera({ x: 7, y: 0, z: 1 });
    await pass();
    expect(t.sync.status).toBe('saved');
    expect((t.board.data as { document: { camera: object } }).document.camera).toEqual({ x: 7, y: 0, z: 1 });
  });

  it('works for a board that was loaded and not yet saved by this tab', async () => {
    const held = setup();
    held.add(rect('a'));
    await pass();
    const t = { ...held, store: new Store() };
    const loaded = await loadBoard(t.server.api, 'b1');
    t.store.loadDocument(loaded.doc);
    const sync = new BoardSync({
      api: t.server.api,
      boardId: 'b1',
      version: loaded.meta.version,
      known: loaded.known,
      capture: createCapture(t.store),
      verifyUser: async () => true,
      clean: true,
    });
    await panElsewhere(t);
    t.store.addElements([rect('b')]);
    sync.markDirty();
    await expect(sync.flush()).resolves.toBe(true);
    expect(t.savedIds()).toEqual(['a', 'b']);
  });

  it('uploads again a new file that the other save deleted on its way', async () => {
    const t = setup();
    t.store.assets.put(asset('x'));
    t.add(image('i', 'x'));
    await pass();
    const release = t.server.hold('PUT boards/b1');
    t.store.assets.put(asset('y'));
    t.add(image('j', 'y'));
    await pass(); // uploaded, the save is on the wire
    await panElsewhere(t);
    expect([...t.board.assets.keys()]).toEqual(['x']);
    release();
    await pass();
    expect(t.sync.status).toBe('saved');
    expect(t.savedIds()).toEqual(['i', 'j']);
    expect([...t.board.assets.keys()].sort()).toEqual(['x', 'y']);
  });

  it('recognises a lost save of ours under the other view, and one that never arrived', async () => {
    for (const fault of ['lost-answer', 'network'] as const) {
      const t = setup();
      t.add(rect('a'));
      await pass();
      t.server.fail('PUT boards/b1', fault);
      t.add(rect('b'));
      await pass();
      await panElsewhere(t);
      t.add(rect('c'));
      await pass(1000);
      await pass();
      expect(t.sync.status, fault).toBe('saved');
      expect(t.savedIds(), fault).toEqual(['a', 'b', 'c']);
    }
  });

  it('still asks when anything but the view differs', async () => {
    type Data = { document: { elements: object[] }; prefs: object; theme: string };
    const changes: Record<string, (d: Data) => Data> = {
      theme: (d) => ({ ...d, theme: 'dark' }),
      prefs: (d) => ({ ...d, prefs: { ...d.prefs, strokeWidth: 9 } }),
      element: (d) => ({ ...d, document: { ...d.document, elements: [{ ...d.document.elements[0], x: 99 }] } }),
      // Written by a newer version: saving over it would lose it.
      'unknown field': (d) => ({ ...d, document: { ...d.document, elements: [{ ...d.document.elements[0], link: 'u' }] } }),
    };
    for (const [what, change] of Object.entries(changes)) {
      const t = setup();
      t.add(rect('a'));
      await pass();
      t.board.version++;
      const theirs = change(t.board.data as Data);
      t.board.data = theirs;
      t.add(rect('b'));
      await pass();
      expect(t.sync.status, what).toBe('conflict');
      expect(t.board.data, what).toBe(theirs);
    }
  });

  it('asks when an unanswered change may have arrived and been undone elsewhere', async () => {
    const t = setup();
    t.add(rect('a'));
    await pass();
    const agreed = t.board.data;
    t.server.fail('PUT boards/b1', 'lost-answer');
    t.add(rect('secret'));
    await pass();
    // Another device sees it, removes it again and saves.
    t.board.version++;
    t.board.data = agreed;
    t.add(rect('b'));
    await pass(1000);
    await pass();
    expect(t.sync.status).toBe('conflict');
    expect(t.savedIds()).toEqual(['a']);
  });

  it('does not try again when the stored version has not moved', async () => {
    const t = setup();
    t.add(rect('a'));
    await pass();
    t.server.fail('PUT boards/b1', { status: 409, code: 'conflict' });
    t.add(rect('b'));
    await pass();
    expect(t.sync.status).toBe('conflict');
    expect(t.puts()).toHaveLength(2);
  });
});
