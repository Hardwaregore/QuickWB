import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyNames } from '../src/account/guest';
import { firstVisit, readCopied, writeCopied } from '../src/account/pointers';
import { createImage, createShape, defaultPrefs } from '../src/core/elements';
import { worldRectToScreen } from '../src/core/camera';
import { thumbnailCamera } from '../src/home/fit';
import { importName } from '../src/home/home';
import {
  freeName,
  orphanedAssets,
  pickBoard,
  readCatalog,
  recordAssetIds,
  recordKey,
  lockName,
  withFreshAssetIds,
} from '../src/home/localboards';
import { hashFor, localTarget, parseHash, parseMemory, startRoute } from '../src/home/route';

const style = defaultPrefs();
const image = (assetId: string) => createImage(assetId, { x: 0, y: 0, w: 10, h: 10 }, style);
const record = (elements: unknown[], savedAt = 1) => ({ document: { elements }, savedAt });

describe('routes', () => {
  it('reads and writes the hash', () => {
    expect(parseHash('#home')).toEqual({ view: 'home' });
    expect(parseHash('#account')).toEqual({ view: 'account' });
    expect(hashFor({ view: 'account' })).toBe('#account');
    expect(parseHash('#board')).toEqual({ view: 'board', id: null });
    expect(parseHash('#board/ab_1-2')).toEqual({ view: 'board', id: 'ab_1-2' });
    for (const bad of ['', '#', '#board/', '#board/a b', '#board/../x', '#other']) expect(parseHash(bad)).toBeNull();
    expect(hashFor({ view: 'board', id: 'first' })).toBe('#board/first');
    expect(hashFor({ view: 'board', id: '<script>' })).toBe('#board');
  });

  it('opens the local board that was clicked, also after the session ended', () => {
    const clicked = { view: 'board', id: 'first' } as const;
    const home = { view: 'home' } as const;
    expect(localTarget(clicked, home, false)).toEqual({ boardId: 'first', remembered: null });
    expect(localTarget(clicked, home, true)).toEqual({ boardId: null, remembered: 'first' });
    expect(localTarget(null, clicked, true)).toEqual({ boardId: null, remembered: 'first' });
  });

  it('starts from the address, else the tab, else the tab closed last, else home', () => {
    const board = JSON.stringify({ view: 'board', id: 'abc' });
    const home = JSON.stringify({ view: 'home' });
    expect(startRoute('#home', board, board)).toEqual({ view: 'home' });
    expect(startRoute('', home, board)).toEqual({ view: 'home' });
    expect(startRoute('', null, board)).toEqual({ view: 'board', id: 'abc' });
    expect(startRoute('', null, null)).toEqual({ view: 'home' });
    expect(startRoute('', 'not json', '{"view":"elsewhere"}')).toEqual({ view: 'home' });
  });

  it('does not trust what was stored', () => {
    expect(parseMemory('{"view":"board","id":"a/b","theme":"pink"}')).toEqual({ route: { view: 'board', id: null }, theme: null });
    expect(parseMemory('null')).toEqual({ route: null, theme: null });
    expect(parseMemory('{"view":"home","theme":"dark"}').theme).toBe('dark');
  });
});

describe('boards of this browser', () => {
  it('keeps the old key and lock for the first board', () => {
    expect([recordKey('first'), lockName('first')]).toEqual(['board', 'quickwb-board']);
    expect([recordKey('x'), lockName('x')]).toEqual(['board:x', 'quickwb-board:x']);
  });

  const catalog = readCatalog([
    ['board', record([], 5)],
    ['board:b', record([], 9)],
    ['meta:b', { name: '  Physics  ' }],
    ['board:c', record([], 7)],
    ['meta:c', { deleted: true }],
    ['unrelated', 1],
  ]);

  it('lists boards newest first, without the deleted ones', () => {
    expect(catalog.boards.map((b) => [b.id, b.name, b.customName])).toEqual([
      ['b', 'Physics', 'Physics'],
      ['first', 'My board', null],
    ]);
    expect([...catalog.deleted]).toEqual(['c']);
  });

  it('picks the board to open', () => {
    expect(pickBoard(catalog, 'first', null)).toBe('first');
    expect(pickBoard(catalog, 'c', 'first')).toBeNull(); // deleted
    expect(pickBoard(catalog, 'nope', null)).toBeNull();
    expect(pickBoard(catalog, null, 'first')).toBe('first');
    expect(pickBoard(catalog, null, 'c')).toBe('b'); // the newest
    const none = readCatalog([]);
    expect(pickBoard(none, null, null)).toBe('first');
    expect(pickBoard(none, 'first', null)).toBe('first');
    expect(pickBoard(readCatalog([['meta:first', { deleted: true }]]), null, null)).toBeNull();
  });

  it('finds a free name', () => {
    expect(freeName([])).toBe('Untitled board');
    expect(freeName(['Untitled board', 'Untitled board 2'])).toBe('Untitled board 3');
    expect(copyNames([null, 'Physics', null])).toEqual(['From this browser', 'Physics', 'From this browser 2']);
  });

  it('names an imported board after its file', () => {
    expect(importName('Lecture 4.qwb')).toBe('Lecture 4');
    expect(importName('.qwb')).toBe('Imported board');
    expect(importName(`${'x'.repeat(300)}.qwb`)).toHaveLength(120);
  });
});

describe('unused files', () => {
  const stored = [
    { id: 'a', storedAt: 0 },
    { id: 'b', storedAt: 0 },
    { id: 'c', storedAt: 900 },
  ];

  it('keeps what ANY board uses', () => {
    const catalog = readCatalog([
      ['board', record([image('a')])],
      ['board:x', record([image('b')])],
    ]);
    expect(orphanedAssets(catalog, stored, { now: 1000 })).toEqual(['c']);
    expect(orphanedAssets(catalog, stored, { now: 1000, minAge: 500 })).toEqual([]);
  });

  it('removes what only a deleted board used', () => {
    const catalog = readCatalog([
      ['board', record([])],
      ['board:x', record([image('b')])],
      ['meta:x', { deleted: true }],
    ]);
    expect(orphanedAssets(catalog, stored, { now: 1000, minAge: 500 })).toEqual(['a', 'b']);
  });

  it('counts an element this version cannot read', () => {
    expect([...(recordAssetIds(record([{ type: 'hologram', assetId: 'a' }])) ?? [])]).toEqual(['a']);
  });

  it('removes nothing while a board cannot be read', () => {
    const catalog = readCatalog([
      ['board', record([])],
      ['board:x', { document: 'broken' }],
    ]);
    expect(orphanedAssets(catalog, stored, { now: 1000 })).toEqual([]);
  });

  it('gives an imported file a new id rather than replacing another board’s', () => {
    const asset = (id: string) => ({ id, blob: new Blob(['1']), mime: 'image/png', name: 'i' });
    const out = withFreshAssetIds(record([image('a'), image('z')]), [asset('a'), asset('z')], new Set(['a']), () => 'new');
    expect(out.assets.map((x) => x.id)).toEqual(['new', 'z']);
    const doc = out.record.document as { elements: { assetId: string }[] };
    expect(doc.elements.map((e) => e.assetId)).toEqual(['new', 'z']);
  });
});

describe('thumbnails', () => {
  const size = { w: 320, h: 200 };
  const onCard = (scale: number) => {
    const el = createShape('rect', { x: 3 * scale, y: 4 * scale, w: 200 * scale, h: 100 * scale }, { ...style, strokeWidth: scale });
    const camera = thumbnailCamera([el], size)!;
    return worldRectToScreen(camera, el);
  };

  it('frames the content at any depth of zoom', () => {
    for (const scale of [1e-9, 1, 1e9]) {
      const r = onCard(scale);
      expect(r.x).toBeGreaterThan(0);
      expect(r.x + r.w).toBeLessThan(size.w);
      expect(r.w).toBeGreaterThan(size.w * 0.7);
    }
  });

  it('keeps a dot small and shows nothing for an empty board', () => {
    const dot = createShape('ellipse', { x: 0, y: 0, w: 1, h: 1 }, { ...style, strokeWidth: 2 });
    expect(worldRectToScreen(thumbnailCamera([dot], size)!, dot).w).toBeLessThan(20);
    expect(thumbnailCamera([], size)).toBeNull();
  });
});

describe('what this browser remembers about accounts', () => {
  afterEach(() => vi.unstubAllGlobals());
  const fakeStorage = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  };

  it('offers signing in once, and not at all when that cannot be remembered', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect([firstVisit(), firstVisit()]).toEqual([true, false]);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); } });
    expect(firstVisit()).toBe(false);
  });

  it('remembers every board that was copied, reading the old single entry', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);
    storage.setItem('quickwb.copied', JSON.stringify({ print: 'p1', boardId: 'b1' }));
    writeCopied({ print: 'p2', boardId: 'b2' });
    writeCopied({ print: 'p1', boardId: 'b3' });
    expect(readCopied()).toEqual([
      { print: 'p2', boardId: 'b2' },
      { print: 'p1', boardId: 'b3' },
    ]);
  });
});
