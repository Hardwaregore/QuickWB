/**
 * Shared boards in the app: the store's view-only gate (src/core/store.ts),
 * the decisions of collab/livestatus.ts (which engine, the status pill, what a
 * fresh record changes), the whole-board saver's 409 'shared' (account/sync.ts)
 * and the switch to the live engine that keeps what was changed meanwhile
 * (livestatus.ts mergeStart with collab/livesync.ts), and the per-person view of
 * account/load.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BoardRecord } from '../server/protocol';
import { ApiFailure } from '../src/account/api';
import { chooseBoard, loadBoard, withOwnView } from '../src/account/load';
import { BoardSync } from '../src/account/sync';
import { createCapture } from '../src/account/transfer';
import { LiveSync } from '../src/collab/livesync';
import {
  accessMode,
  canEditRole,
  dataOf,
  engineFor,
  isSharedConflict,
  liveStatusView,
  MERGE_EPOCH,
  mergeStart,
  recordChange,
  roleChangeText,
  sniffMime,
  throttle,
  VIEW_ONLY_TEXT,
} from '../src/collab/livestatus';
import { sanitizeElements } from '../src/core/serialize';
import { Store, VIEW_TOOLS } from '../src/core/store';
import type { ShapeElement, WBElement } from '../src/core/types';
import { FakeServer, openLive, settle, VirtualClock } from './accounthelpers';
import { ids, rect } from './helpers';

// ------------------------------------------------------------------ the view-only gate

function viewer(...els: WBElement[]) {
  const store = new Store();
  store.loadDocument({ elements: els });
  const refused = vi.fn();
  store.onRefused = refused;
  return { store, refused };
}

describe('Store view only', () => {
  it('starts editable and says which mode it is in', () => {
    const store = new Store();
    expect(store.access).toBe('edit');
    expect(store.readOnly).toBe(false);
    store.setAccess('live');
    expect(store.readOnly).toBe(false);
    store.setAccess('view');
    expect(store.readOnly).toBe(true);
  });

  it('refuses every element edit, undo and redo, and says so each time', () => {
    const { store, refused } = viewer(rect('a'));
    store.addElements([rect('b')]);
    store.commit();
    store.setAccess('view');
    const before = store.elements;
    store.addElements([rect('c')]);
    store.updateElements([{ ...rect('a'), x: 50 }]);
    store.removeElements(['a']);
    store.setElements([]);
    store.undo();
    store.redo();
    expect(store.elements).toBe(before);
    expect(ids(store.elements)).toEqual(['a', 'b']);
    expect(refused).toHaveBeenCalledTimes(6);
    // Editable again: the history is still there.
    store.setAccess('live');
    store.undo();
    expect(ids(store.elements)).toEqual(['a']);
  });

  it('keeps select and hand, refuses the other tools and text editing', () => {
    const { store, refused } = viewer({ ...rect('t'), type: 'rect', text: 'hi' } as ShapeElement);
    store.setAccess('view');
    for (const tool of ['pen', 'eraser', 'text', 'note', 'solve', 'rect'] as const) store.setTool(tool);
    expect(store.tool).toBe('select');
    store.setTool('hand');
    expect(store.tool).toBe('hand');
    store.setTool('select');
    store.setEditing('t');
    expect(store.editingId).toBeNull();
    expect(refused).toHaveBeenCalledTimes(7);
    expect([...VIEW_TOOLS].sort()).toEqual(['hand', 'select']);
  });

  it('lets selecting, the camera, prefs, theme, remote changes and loading through', () => {
    const { store, refused } = viewer(rect('a'), rect('b', 20));
    store.setAccess('view');
    store.setSelection(['a']);
    expect([...store.selection]).toEqual(['a']);
    store.setCamera({ x: 5, y: 6, z: 2 });
    store.setTheme('dark');
    store.setPrefs({ stroke: '#ff0000' });
    store.applyRemote([{ t: 'put', el: rect('r', 40) }, { t: 'del', id: 'b' }]);
    expect(ids(store.elements)).toEqual(['a', 'r']);
    expect(store.canUndo).toBe(false);
    store.loadDocument({ elements: [rect('z')] });
    expect(ids(store.elements)).toEqual(['z']);
    expect(store.camera).toEqual({ x: 5, y: 6, z: 2 });
    expect(store.theme).toBe('dark');
    expect(refused).not.toHaveBeenCalled();
  });

  it('becoming view only drops an unfinished gesture, closes the editor and leaves a drawing tool', () => {
    const store = new Store();
    store.loadDocument({ elements: [rect('a')] });
    store.setTool('pen');
    store.addElements([rect('stroke', 30)]);
    expect(store.hasUncommitted).toBe(true);
    const kinds: string[][] = [];
    store.subscribe((k) => kinds.push([...k]));
    store.setAccess('view');
    expect(ids(store.elements)).toEqual(['a']);
    expect(store.hasUncommitted).toBe(false);
    expect(store.tool).toBe('select');
    expect(kinds[0]).toEqual(expect.arrayContaining(['access', 'elements', 'tool']));
    // Nothing to tell when nothing changes.
    store.setAccess('view');
    expect(kinds).toHaveLength(1);
  });

  it('closes the text editor when the board becomes view only', () => {
    const store = new Store();
    store.loadDocument({ elements: [{ ...rect('t'), type: 'rect', text: 'x' } as ShapeElement] });
    store.setEditing('t');
    expect(store.editingId).toBe('t');
    store.setAccess('view');
    expect(store.editingId).toBeNull();
  });
});

// ------------------------------------------------------------------ decisions

function record(over: Partial<BoardRecord> & { role?: 'owner' | 'editor' | 'viewer'; name?: string } = {}): BoardRecord {
  const { role = 'owner', name = 'Board', ...rest } = over;
  return {
    meta: {
      id: 'b1',
      name,
      updatedAt: 1,
      version: 1,
      access: { role, manage: role === 'owner', via: role === 'owner' ? 'owner' : 'member' },
      owner: { id: 'u1', username: 'alice', displayName: '', avatar: 0 },
      org: null,
      shared: rest.live !== undefined && rest.live !== null,
      withOthers: rest.live !== undefined && rest.live !== null,
    },
    data: { document: { elements: [] }, prefs: {}, theme: 'light' },
    assets: [],
    live: null,
    view: null,
    aiOff: [],
    ...rest,
  };
}

describe('which engine, which mode', () => {
  it('opens a board with a live position live, any other one whole', () => {
    expect(engineFor(record())).toBe('private');
    expect(engineFor(record({ live: { epoch: 'e', seq: 3 } }))).toBe('live');
  });

  it('gives viewers of a live board the view-only mode', () => {
    expect(canEditRole('viewer')).toBe(false);
    expect(canEditRole('editor')).toBe(true);
    expect(accessMode('private', 'owner')).toBe('edit');
    expect(accessMode('live', 'owner')).toBe('live');
    expect(accessMode('live', 'editor')).toBe('live');
    expect(accessMode('live', 'viewer')).toBe('view');
  });

  it('knows a save refused because the board is shared now', () => {
    expect(isSharedConflict(new ApiFailure(409, 'shared', ''))).toBe(true);
    expect(isSharedConflict(new ApiFailure(409, 'conflict', ''))).toBe(false);
    expect(isSharedConflict(new Error('x'))).toBe(false);
  });
});

describe('the status pill of a live board', () => {
  const base = { message: '', mayEdit: true, unsaved: false };
  it('says Saved only when the room has everything', () => {
    expect(liveStatusView({ ...base, status: 'saved' })).toMatchObject({ tone: 'ok', text: 'Saved' });
    expect(liveStatusView({ ...base, status: 'saving', unsaved: true })).toMatchObject({ tone: 'busy', text: 'Saving…' });
  });

  it('shows View only for a viewer', () => {
    const v = liveStatusView({ ...base, status: 'saved', mayEdit: false });
    expect(v).toMatchObject({ status: 'readonly', tone: 'ok', text: VIEW_ONLY_TEXT });
    expect(v.message).not.toBe('');
  });

  it('tells offline with unsaved work from a reconnect with nothing at stake', () => {
    expect(liveStatusView({ ...base, status: 'retrying', unsaved: true, message: 'Cannot reach the server.' })).toMatchObject({
      tone: 'problem',
      text: 'Offline, retrying',
    });
    expect(liveStatusView({ ...base, status: 'retrying', unsaved: true, message: 'Too many requests.' })).toMatchObject({
      tone: 'problem',
      text: 'Not saved, retrying',
    });
    expect(liveStatusView({ ...base, status: 'retrying', mayEdit: false })).toMatchObject({ tone: 'busy', text: 'Reconnecting…' });
  });

  it('marks the blocking states as problems with something to say', () => {
    for (const status of ['signedout', 'gone', 'toolarge', 'failed'] as const) {
      const v = liveStatusView({ ...base, status, message: status === 'toolarge' ? 'Full.' : '' });
      expect(v.tone, status).toBe('problem');
    }
    expect(liveStatusView({ ...base, status: 'signedout' }).message).toMatch(/sign in/i);
    expect(liveStatusView({ ...base, status: 'gone' }).text).toBe('No access');
    expect(liveStatusView({ ...base, status: 'toolarge', message: 'Full.' })).toMatchObject({ text: 'Too large', message: 'Full.' });
  });
});

describe('a fresh read of the record', () => {
  const before = { engine: 'live' as const, canEdit: true, name: 'Board', aiOff: [] };
  it('reports nothing when nothing changed', () => {
    expect(recordChange(before, record({ live: { epoch: 'e', seq: 1 }, role: 'editor' }))).toEqual({
      role: null,
      name: null,
      aiOff: null,
      becameLive: false,
    });
  });

  it('reports a role change both ways, a rename and new AI tools', () => {
    expect(recordChange(before, record({ role: 'viewer', name: 'New', aiOff: ['solve'] }))).toEqual({
      role: 'view',
      name: 'New',
      aiOff: ['solve'],
      becameLive: false,
    });
    expect(recordChange({ ...before, canEdit: false }, record({ role: 'editor' })).role).toBe('edit');
    expect(roleChangeText('view')).toMatch(/only view/);
    expect(roleChangeText('edit')).toMatch(/edit/);
  });

  it('tells a private board that became shared', () => {
    expect(recordChange({ ...before, engine: 'private' }, record({ live: { epoch: 'e', seq: 0 } })).becameLive).toBe(true);
    expect(recordChange({ ...before, engine: 'private' }, record()).becameLive).toBe(false);
  });
});

describe('helpers', () => {
  it('reads the type of a file from its first bytes', () => {
    const bytes = (...b: number[]) => new Uint8Array(b);
    expect(sniffMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d))).toBe('image/png');
    expect(sniffMime(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffMime(bytes(0x47, 0x49, 0x46, 0x38, 0x39))).toBe('image/gif');
    expect(sniffMime(bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50))).toBe('image/webp');
    expect(sniffMime(new TextEncoder().encode('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffMime(new TextEncoder().encode('<?xml version="1.0"?>\n<svg xmlns="x">'))).toBe('image/svg+xml');
    expect(sniffMime(new TextEncoder().encode('hello'))).toBe('application/octet-stream');
  });

  it('finds an SVG behind comments, and reads a row of them once', () => {
    const type = (text: string): string => sniffMime(new TextEncoder().encode(text));
    expect(type('<?xml version="1.0"?>\n<!-- a -->\r\n<!-- <b> -->\n<svg xmlns="x">')).toBe('image/svg+xml');
    expect(type('<!-- a --> <!-- b --><SVG>')).toBe('image/svg+xml');
    expect(type('<!-- a --> text <svg>')).toBe('application/octet-stream');
    expect(type('<!-- <svg>')).toBe('application/octet-stream');
    // 28 comments and then no <svg: about 2^28 ways to divide them, seconds of work (36 fit in the 256 bytes that are read).
    const from = performance.now();
    expect(type('<!---->'.repeat(28))).toBe('application/octet-stream');
    expect(performance.now() - from).toBeLessThan(500);
  });

  it('throttles a repeated note', () => {
    let now = 0;
    const due = throttle(1000, () => now);
    expect(due()).toBe(true);
    now = 500;
    expect(due()).toBe(false);
    now = 1500;
    expect(due()).toBe(true);
  });

  it('starts a merge from the agreed state with a position no room has', () => {
    const fresh = record({ live: { epoch: 'e1', seq: 9 }, assets: [{ id: 'f', name: 'f.png', mime: 'image/png', size: 1 }] });
    const start = mergeStart(fresh, dataOf([rect('a')]));
    expect(start.live).toEqual({ epoch: MERGE_EPOCH, seq: 0 });
    expect(start.assets).toBe(fresh.assets);
    expect(start.meta).toBe(fresh.meta);
    expect((start.data?.document as { elements: unknown[] }).elements).toEqual([rect('a')]);
    expect(mergeStart(fresh, null).data).toBeNull();
  });
});

// ------------------------------------------------------------------ load.ts

describe('opening a board', () => {
  it('takes the camera, prefs and theme of a live board from the person’s own view', () => {
    const read = { doc: { elements: [rect('a')], camera: { x: 1, y: 1, z: 1 } }, prefs: { ...rect('a').style }, theme: 'light' as const };
    const own = withOwnView(
      { live: { epoch: 'e', seq: 1 }, view: { camera: { x: 9, y: 8, z: 2 }, prefs: { stroke: '#123456' }, theme: 'dark' } },
      read,
    );
    expect(own.doc.camera).toEqual({ x: 9, y: 8, z: 2 });
    expect(own.doc.elements).toBe(read.doc.elements);
    expect(own.theme).toBe('dark');
    expect(own.prefs.stroke).toBe('#123456');
    // No view yet, a broken one, or a private board: the stored board's.
    expect(withOwnView({ live: { epoch: 'e', seq: 1 }, view: null }, read)).toBe(read);
    expect(withOwnView({ live: null, view: { camera: { x: 9, y: 8, z: 2 }, prefs: null, theme: 'dark' } }, read)).toBe(read);
    const broken = withOwnView({ live: { epoch: 'e', seq: 1 }, view: { camera: 'x', prefs: 5, theme: 'pink' } }, read);
    expect(broken.doc.camera).toEqual({ x: 1, y: 1, z: 1 });
    expect(broken.theme).toBe('light');
  });

  it('loads a shared board with its record and the own view', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true, data: { document: { elements: [rect('a')], camera: { x: 0, y: 0, z: 1 } }, prefs: {}, theme: 'light' } });
    await server.api.saveView('b1', { camera: { x: 3, y: 4, z: 1.5 }, prefs: {}, theme: 'dark' });
    const board = await loadBoard(server.api, 'b1');
    expect(engineFor(board.record)).toBe('live');
    expect(board.doc.camera).toEqual({ x: 3, y: 4, z: 1.5 });
    expect(board.theme).toBe('dark');
  });

  it('without a board to go back to, opens the user’s own newest rather than somebody else’s', async () => {
    const server = new FakeServer();
    server.addUser({ id: 'u2', username: 'bob' });
    server.addBoard({ id: 'mine', updatedAt: 10 });
    const theirs = server.addBoard({ id: 'theirs', updatedAt: 20, ownerId: 'u2' });
    theirs.members.set('u1', { role: 'editor', addedAt: 1 });
    await expect(chooseBoard(server.api, undefined)).resolves.toMatchObject({ id: 'mine' });
    await expect(chooseBoard(server.api, 'theirs')).resolves.toMatchObject({ id: 'theirs' });
  });
});

// ------------------------------------------------------------------ becoming shared while open

async function quiet(clock: VirtualClock, limit = 300): Promise<void> {
  for (let i = 0; i < limit; i++) {
    await settle();
    if (!(await clock.fireNext())) return;
  }
  throw new Error('never quiet');
}

describe('a board that becomes shared while it is open', () => {
  it('stops saving whole at the first 409 shared, says so once and keeps the last agreed data', async () => {
    const server = new FakeServer();
    const board = server.addBoard({ id: 'b1' });
    const store = new Store();
    const onShared = vi.fn();
    const sync = new BoardSync({ api: server.api, boardId: 'b1', version: 0, known: [], capture: createCapture(store), verifyUser: async () => true, onShared });
    store.addElements([rect('a')]);
    store.commit();
    sync.markDirty();
    expect(await sync.flush()).toBe(true);
    expect(sync.savedData?.document).toMatchObject({ elements: [rect('a')] });
    board.shared = true;
    store.addElements([rect('b', 20)]);
    store.commit();
    sync.markDirty();
    expect(await sync.flush()).toBe(false);
    await settle();
    expect(onShared).toHaveBeenCalledTimes(1);
    expect(sync.shared).toBe(true);
    // Not lost and not a conflict: it goes another way.
    expect(sync.status).toBe('saving');
    expect(sync.unsaved).toBe(true);
    // Only what the server confirmed: 'b' is the change still to carry over.
    expect(ids((sync.savedData?.document as { elements: WBElement[] }).elements)).toEqual(['a']);
    // No "load the latest" round trip for it.
    expect(server.log().filter((l) => l === 'GET boards/b1')).toEqual([]);
    sync.markDirty();
    expect(await sync.flush()).toBe(false);
    expect(onShared).toHaveBeenCalledTimes(1);
  });

  it('the live engine started from the agreed data keeps the edits made here and everyone else’s', async () => {
    const server = new FakeServer();
    const board = server.addBoard({ id: 'b1' });
    const store = new Store();
    const sync = new BoardSync({ api: server.api, boardId: 'b1', version: 0, known: [], capture: createCapture(store), verifyUser: async () => true });
    store.addElements([rect('a'), rect('b', 20), rect('c', 40)]);
    store.commit();
    sync.markDirty();
    expect(await sync.flush()).toBe(true);
    const agreed = sync.savedData;
    await sync.pause();

    // Shared elsewhere; somebody is already editing it live.
    board.shared = true;
    const clock = new VirtualClock();
    const bob = await openLive('b1', { api: server.api, clock, peer: 'bob' });
    await settle();
    const bobA = bob.store.elements.find((e) => e.id === 'a')!;
    bob.store.updateElements([{ ...bobA, y: 99 } as WBElement]);
    bob.store.addElements([rect('theirs', 60)]);
    bob.store.removeElements(['c']);
    bob.store.commit();
    await quiet(clock);

    // Meanwhile here (before the save was refused): a new element and a restyle.
    store.addElements([rect('mine', 80)]);
    const a = store.elements.find((e) => e.id === 'a')!;
    store.updateElements([{ ...a, style: { ...a.style, stroke: '#ff0000' } } as WBElement]);
    store.commit();

    const fresh = await server.api.getBoard('b1');
    const alice = new LiveSync({
      api: server.api,
      store,
      boardId: 'b1',
      initial: mergeStart(fresh, agreed),
      canEdit: true,
      timers: clock,
      now: () => clock.now,
      peer: 'alice',
    });
    await quiet(clock);
    const room = sanitizeElements(server.roomElements('b1'));
    expect(ids(room).sort()).toEqual(['a', 'b', 'mine', 'theirs']);
    const roomA = room.find((e) => e.id === 'a')!;
    expect(roomA.y).toBe(99);
    expect(roomA.style.stroke).toBe('#ff0000');
    expect(store.elements).toEqual(room);
    expect(bob.store.elements).toEqual(room);
    expect(alice.status).toBe('saved');
    // Undo here takes back only what was done here.
    expect(store.canUndo).toBe(true);
    alice.dispose();
    bob.sync.dispose();
  });

  it('a fresh engine for a new role converges on the room from what is on screen', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true, data: { document: { elements: [rect('a')] }, prefs: {}, theme: 'light' } });
    const clock = new VirtualClock();
    const bob = await openLive('b1', { api: server.api, clock, peer: 'bob' });
    const viewerStore = new Store();
    const first = await server.api.getBoard('b1');
    viewerStore.loadDocument({ elements: sanitizeElements((first.data?.document as { elements: unknown[] }).elements) });
    viewerStore.setAccess('view');
    const asViewer = new LiveSync({ api: server.api, store: viewerStore, boardId: 'b1', initial: first, canEdit: false, timers: clock, now: () => clock.now, peer: 'v' });
    await quiet(clock);
    bob.store.addElements([rect('n', 30)]);
    bob.store.commit();
    await quiet(clock);
    expect(ids(viewerStore.elements)).toEqual(['a', 'n']);
    // Made an editor: a new engine, started from what is on screen.
    asViewer.dispose();
    viewerStore.setAccess('live');
    const asEditor = new LiveSync({
      api: server.api,
      store: viewerStore,
      boardId: 'b1',
      initial: mergeStart(await server.api.getBoard('b1'), dataOf(viewerStore.elements)),
      canEdit: true,
      timers: clock,
      now: () => clock.now,
      peer: 'v',
    });
    await quiet(clock);
    viewerStore.addElements([rect('v1', 50)]);
    viewerStore.commit();
    await quiet(clock);
    expect(ids(bob.store.elements)).toEqual(['a', 'n', 'v1']);
    expect(asEditor.status).toBe('saved');
    // Nothing of what was there was sent again.
    expect(server.batches.filter((b) => b.batch.peer === 'v').flatMap((b) => b.batch.ops)).toEqual([{ t: 'put', el: rect('v1', 50), after: 'n' }]);
    asEditor.dispose();
    bob.sync.dispose();
  });
});

// ------------------------------------------------------------------ livesync.ts: 'access gone' when the session ended

describe('the stream says access gone because the session ended', () => {
  it('is signed out, not gone, and goes on after signing in again', async () => {
    const server = new FakeServer();
    server.addBoard({ id: 'b1', shared: true, data: { document: { elements: [rect('a')] }, prefs: {}, theme: 'light' } });
    const clock = new VirtualClock();
    const verifyUser = async () => (await server.api.session()).user?.id === 'u1';
    const alice = await openLive('b1', { api: server.api, clock, verifyUser });
    await quiet(clock);
    // Signed out in another tab: the server ends the session's streams with 'access gone'.
    await server.api.logout();
    server.drop('b1', { userId: 'u1' }, 'gone');
    alice.store.addElements([rect('b', 20)]);
    alice.store.commit();
    await quiet(clock);
    expect(alice.sync.status).toBe('signedout');
    expect(alice.events).not.toContainEqual({ type: 'access', change: 'gone' });
    expect(alice.sync.unsaved).toBe(true);
    // Signed in again: nothing was lost.
    server.signInAs('u1');
    alice.sync.resume();
    await quiet(clock);
    expect(alice.sync.status).toBe('saved');
    expect(ids(sanitizeElements(server.roomElements('b1')))).toEqual(['a', 'b']);
    alice.sync.dispose();
  });

  it('is gone when the same person is still signed in', async () => {
    const server = new FakeServer();
    server.addUser({ id: 'u2', username: 'bob' });
    const board = server.addBoard({ id: 'b1', ownerId: 'u2', data: { document: { elements: [rect('a')] }, prefs: {}, theme: 'light' } });
    board.members.set('u1', { role: 'editor', addedAt: 1 });
    const clock = new VirtualClock();
    const verifyUser = async () => (await server.api.session()).user?.id === 'u1';
    const alice = await openLive('b1', { api: server.api, clock, verifyUser });
    await quiet(clock);
    board.members.delete('u1');
    server.drop('b1', { userId: 'u1' }, 'gone');
    await quiet(clock);
    expect(alice.sync.status).toBe('gone');
    expect(alice.events).toContainEqual({ type: 'access', change: 'gone' });
    alice.sync.dispose();
  });
});
