/**
 * LiveSync (src/collab/livesync.ts) against the fake room of accounthelpers.ts:
 * one scenario per finding of the collaboration review, plus the status
 * surface the sync indicator and page-leave logic rely on.
 */
import { describe, expect, it } from 'vitest';
import type { LiveBatch, LiveOp } from '../server/protocol-live';
import { LIVE_FLUSH_TIMEOUT_MS, LIVE_STRAGGLER_MS } from '../src/collab/livesync';
import { sanitizeElements } from '../src/core/serialize';
import type { PathElement, ShapeElement, TextElement, WBElement } from '../src/core/types';
import { FakeServer, openLive, settle, VirtualClock, type LiveTestClient } from './accounthelpers';
import { ids, rect, STYLE } from './helpers';

function text(id: string, value: string, x = 0): TextElement {
  return { id, type: 'text', x, y: 0, w: value.length * 10, h: 20, rotation: 0, style: STYLE, text: value };
}

/** A shared board holding these elements, and a clock. */
function room(...els: WBElement[]) {
  const server = new FakeServer();
  server.addBoard({ id: 'b1', shared: true, data: { document: { elements: els }, prefs: {}, theme: 'light' } });
  return { server, clock: new VirtualClock() };
}

let peers = 0;
async function join(server: FakeServer, clock: VirtualClock, extra: Parameters<typeof openLive>[1] extends infer O ? Partial<O> : never = {}) {
  const c = await openLive('b1', { api: server.api, clock, peer: `peer${++peers}`, ...extra });
  await settle();
  return c;
}

/** Runs timers and the network until nothing moves any more. */
async function quiet(clock: VirtualClock, limit = 200): Promise<void> {
  for (let i = 0; i < limit; i++) {
    await settle();
    if (!(await clock.fireNext())) return;
  }
  throw new Error('never quiet');
}

function els(server: FakeServer): WBElement[] {
  return sanitizeElements(server.roomElements('b1'));
}

/** The ops LiveSync posted, per peer. */
function posted(server: FakeServer, peer?: string): LiveOp[] {
  return server.batches.filter((b) => peer === undefined || b.batch.peer === peer).flatMap((b) => b.batch.ops);
}

function batchesOf(server: FakeServer, c: LiveTestClient): LiveBatch[] {
  return server.batches.map((b) => b.batch).filter((b) => b.peer === c.sync.peer);
}

/** How many batches were posted, repeated ones too. */
function posts(server: FakeServer): number {
  return server.log().filter((l) => l === 'POST boards/b1/live/ops').length;
}

function move(c: LiveTestClient, id: string, x: number, commit = true): void {
  const el = c.store.elements.find((e) => e.id === id)!;
  c.store.updateElements([{ ...el, x } as WBElement]);
  if (commit) c.store.commit();
}

function restyle(c: LiveTestClient, id: string, stroke: string): void {
  const el = c.store.elements.find((e) => e.id === id)!;
  c.store.updateElements([{ ...el, style: { ...el.style, stroke } } as WBElement]);
  c.store.commit();
}

function expectSame(server: FakeServer, ...clients: LiveTestClient[]): void {
  const want = els(server);
  for (const c of clients) expect(c.store.elements, c.sync.peer).toEqual(want);
}

describe('LiveSync basics', () => {
  it('sends a local change once, applies other people’s, and echoes nothing', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    expect(alice.sync.live).toBe(true);
    alice.store.addElements([rect('n', 50)]);
    alice.store.commit();
    expect(alice.sync.status).toBe('saving');
    await quiet(clock);
    expect(posted(server, alice.sync.peer)).toEqual([{ t: 'put', el: rect('n', 50), after: 'a' }]);
    expect(ids(bob.store.elements)).toEqual(['a', 'n']);
    expect(posted(server, bob.sync.peer)).toEqual([]);
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
    // Bob's undo history has nothing of Alice's.
    expect(bob.store.canUndo).toBe(false);
    expectSame(server, alice, bob);
  });

  it('sends only the fields that changed, with their group', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    move(alice, 'a', 7);
    await quiet(clock);
    restyle(alice, 'a', '#ff0000');
    await quiet(clock);
    expect(posted(server)).toEqual([
      { t: 'set', id: 'a', props: { x: 7, y: 0, w: 10, h: 10, rotation: 0 } },
      { t: 'set', id: 'a', props: { style: { stroke: '#ff0000' } } },
    ]);
  });
});

describe('strokes of varying width (PathElement.widths)', () => {
  const pts = [0, 0, 10, 0, 20, 5];
  const pen: PathElement = { id: 'p', type: 'path', x: 0, y: 0, w: 20, h: 5, rotation: 0, style: STYLE, points: pts, highlighter: false, widths: [0.5, 1, 2] };
  const { widths: _widths, ...even } = pen;
  /** A client from before the field existed: its sanitiser drops it. */
  const old = {
    sanitise: (raw: unknown): WBElement | null => {
      const el = sanitizeElements([raw])[0] ?? null;
      if (el?.type !== 'path') return el;
      const { widths: _unknown, ...rest } = el;
      return rest;
    },
  };

  it('go with the geometry, and are unset when they went away', async () => {
    const { server, clock } = room(pen);
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    move(alice, 'p', 7);
    await quiet(clock);
    restyle(alice, 'p', '#ff0000');
    await quiet(clock);
    const { widths: _gone, ...rest } = el(alice, 'p') as PathElement;
    alice.store.updateElements([{ ...rest, points: [0, 0, 20, 5] }]);
    alice.store.commit();
    await quiet(clock);
    const box = { x: 7, y: 0, w: 20, h: 5, rotation: 0 };
    expect(posted(server)).toEqual([
      { t: 'set', id: 'p', props: { ...box, points: pts, widths: [0.5, 1, 2] } },
      { t: 'set', id: 'p', props: { style: { stroke: '#ff0000' } } },
      { t: 'set', id: 'p', props: { ...box, points: [0, 0, 20, 5] }, unset: ['widths'] },
    ]);
    expectSame(server, alice, bob);
    alice.store.undo();
    await quiet(clock);
    expect(el(bob, 'p')).toMatchObject({ points: pts, widths: [0.5, 1, 2] });
    expectSame(server, alice, bob);
  });

  it('survive what a client that does not know them does to the stroke', async () => {
    const { server, clock } = room(pen);
    const alice = await join(server, clock);
    const bob = await join(server, clock, old);
    expect(el(bob, 'p')).toEqual(even);
    // Bob moves and scales it: the points alone go out, and the widths still fit them.
    bob.store.updateElements([{ ...(el(bob, 'p') as PathElement), x: 100, w: 40, h: 10, points: pts.map((v) => v * 2) }]);
    bob.store.commit();
    await quiet(clock);
    expect(posted(server)).toEqual([{ t: 'set', id: 'p', props: { x: 100, y: 0, w: 40, h: 10, rotation: 0, points: pts.map((v) => v * 2) } }]);
    expect(el(alice, 'p')).toEqual({ ...pen, x: 100, w: 40, h: 10, points: pts.map((v) => v * 2) });
    expectSame(server, alice);
    // Alice moves it: Bob follows, and never sends anything about widths.
    move(alice, 'p', 5);
    await quiet(clock);
    expect(el(bob, 'p')).toEqual({ ...even, x: 5, w: 40, h: 10, points: pts.map((v) => v * 2) });
    expect(posted(server, bob.sync.peer).length).toBe(1);
    expect(alice.sync.status).toBe('saved');
    expect(bob.sync.status).toBe('saved');
  });

  it('are dropped by everyone when somebody replaced the points by another number of them', async () => {
    const { server, clock } = room(pen);
    const alice = await join(server, clock);
    const bob = await join(server, clock, old);
    move(alice, 'p', 5);
    await quiet(clock);
    bob.store.updateElements([{ ...(el(bob, 'p') as PathElement), points: [0, 0, 20, 5] }]);
    bob.store.commit();
    await quiet(clock);
    expect(server.roomElements('b1')[0]).toMatchObject({ points: [0, 0, 20, 5], widths: [0.5, 1, 2] });
    expect(el(alice, 'p')).toEqual({ ...even, x: 5, points: [0, 0, 20, 5] });
    // Alice's undo takes back her move only, and nothing with stale widths comes up.
    const sent = posted(server, alice.sync.peer).length;
    alice.store.undo();
    await quiet(clock);
    const now = el(alice, 'p') as PathElement;
    expect(now.points.length).toBe(4);
    expect('widths' in now).toBe(false);
    expect(posted(server, alice.sync.peer).length).toBeLessThanOrEqual(sent + 1);
    expectSame(server, alice);
  });
});

/** The element with this id in a client's store. */
function el(c: LiveTestClient, id: string): WBElement | undefined {
  return c.store.elements.find((e) => e.id === id);
}

/** The open stream of a client. */
function streamOf(server: FakeServer, c: LiveTestClient) {
  return server.open('b1').find((s) => s.peer === c.sync.peer)!;
}

describe('edit vs delete (delete wins)', () => {
  it('an edit that reaches the room after the delete is ignored, and nobody brings the element back', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    // Bob does not hear about the delete before his own edit goes out.
    streamOf(server, bob).held = true;
    alice.store.removeElements(['a']);
    alice.store.commit();
    await clock.advance(100);
    move(bob, 'a', 50);
    await clock.advance(100);
    expect(posted(server, bob.sync.peer)).toEqual([{ t: 'set', id: 'a', props: { x: 50, y: 0, w: 10, h: 10, rotation: 0 } }]);
    streamOf(server, bob).held = false;
    streamOf(server, bob).deliver();
    await quiet(clock);
    expect(ids(els(server))).toEqual(['b']);
    expectSame(server, alice, bob);
    // Bob's later changes never re-create it, not even his undo of the move.
    bob.store.undo();
    await quiet(clock);
    expect(ids(bob.store.elements)).toEqual(['b']);
    expect(posted(server, bob.sync.peer).some((op) => op.t === 'put')).toBe(false);
    expect(bob.sync.status).toBe('saved');
  });

  it('a delete that reaches the room after the edit wins too', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    streamOf(server, alice).held = true;
    move(bob, 'a', 50);
    await clock.advance(100);
    alice.store.removeElements(['a']);
    alice.store.commit();
    await clock.advance(100);
    streamOf(server, alice).held = false;
    streamOf(server, alice).deliver();
    await quiet(clock);
    expect(ids(els(server))).toEqual(['b']);
    expectSame(server, alice, bob);
  });

  it('removes the element someone is dragging at once, says so, and the gesture brings nothing back', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    bob.store.setSelection(['a']);
    move(bob, 'a', 30, false);
    expect(bob.store.hasUncommitted).toBe(true);
    alice.store.removeElements(['a']);
    alice.store.commit();
    await quiet(clock);
    expect(ids(bob.store.elements)).toEqual(['b']);
    expect(bob.events).toContainEqual({ type: 'notice', message: 'Someone else deleted something you were working on.' });
    // The next pointer move of the drag writes a stale copy; it must not count.
    bob.store.updateElements([rect('a', 40)]);
    bob.store.commit();
    bob.store.setSelection([]);
    await quiet(clock);
    expect(ids(els(server))).toEqual(['b']);
    expectSame(server, alice, bob);
    expect(posted(server, bob.sync.peer).filter((op) => op.t === 'put')).toEqual([]);
  });

  it('closes the text editor of a deleted element', async () => {
    const { server, clock } = room(text('t', 'hi'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    bob.store.setEditing('t');
    bob.store.updateElements([text('t', 'hi there')]);
    alice.store.removeElements(['t']);
    alice.store.commit();
    await quiet(clock);
    expect(bob.store.editingId).toBeNull();
    expect(bob.store.elements).toEqual([]);
    expectSame(server, alice, bob);
  });

  it('an undo of a delete puts the element back where it was', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20), rect('c', 40));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    alice.store.removeElements(['b']);
    alice.store.commit();
    await quiet(clock);
    expect(ids(bob.store.elements)).toEqual(['a', 'c']);
    alice.store.undo();
    await quiet(clock);
    expect(posted(server, alice.sync.peer)).toEqual([
      { t: 'del', id: 'b' },
      { t: 'put', el: rect('b', 20), after: 'a' },
    ]);
    expect(ids(els(server))).toEqual(['a', 'b', 'c']);
    expectSame(server, alice, bob);
  });
});

describe('order', () => {
  it('two people adding above the same element end up in the room’s order', async () => {
    const { server, clock } = room(rect('a'), rect('z', 90));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    streamOf(server, alice).held = true;
    streamOf(server, bob).held = true;
    // Both put a new element directly above 'a'.
    alice.store.setElements([rect('a'), rect('p1', 5), rect('z', 90)]);
    alice.store.commit();
    bob.store.setElements([rect('a'), rect('p2', 6), rect('z', 90)]);
    bob.store.commit();
    await clock.advance(100);
    for (const s of server.open('b1')) {
      s.held = false;
      s.deliver();
    }
    await quiet(clock);
    expect(ids(els(server))).toEqual(['a', 'p2', 'p1', 'z']);
    expectSame(server, alice, bob);
    // Nobody sent a reorder for it.
    expect(posted(server).filter((op) => op.t === 'move')).toEqual([]);
  });

  it('sends a reorder as the fewest moves, and two reorders of different elements both survive', async () => {
    const { server, clock } = room(rect('a'), rect('b', 10), rect('c', 20), rect('d', 30));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    streamOf(server, bob).held = true;
    // Alice brings 'a' to the front, Bob sends 'd' to the back, at the same time.
    alice.store.setElements([rect('b', 10), rect('c', 20), rect('d', 30), rect('a')]);
    alice.store.commit();
    bob.store.setElements([rect('d', 30), rect('a'), rect('b', 10), rect('c', 20)]);
    bob.store.commit();
    await clock.advance(100);
    streamOf(server, bob).held = false;
    streamOf(server, bob).deliver();
    await quiet(clock);
    expect(posted(server, alice.sync.peer)).toEqual([{ t: 'move', id: 'a', after: 'd' }]);
    expect(posted(server, bob.sync.peer)).toEqual([{ t: 'move', id: 'd', after: null }]);
    expect(ids(els(server))).toEqual(['d', 'b', 'c', 'a']);
    expectSame(server, alice, bob);
  });

  it('an undo after other people reordered keeps their order', async () => {
    const { server, clock } = room(rect('a'), rect('b', 10));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    alice.store.addElements([rect('n', 50)]);
    alice.store.commit();
    await quiet(clock);
    // Bob swaps a and b; Alice then undoes her add.
    bob.store.setElements([rect('b', 10), rect('a'), rect('n', 50)]);
    bob.store.commit();
    await quiet(clock);
    alice.store.undo();
    await quiet(clock);
    expect(ids(els(server))).toEqual(['b', 'a']);
    expect(posted(server, alice.sync.peer)).toEqual([
      { t: 'put', el: rect('n', 50), after: 'b' },
      { t: 'del', id: 'n' },
    ]);
    expectSame(server, alice, bob);
  });
});

describe('lost answers, reconnects and resync', () => {
  it('retries a batch whose answer was lost with the same id, and the room applies it once', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    // Alice's answer is lost and she does not see her ack either (slow stream).
    streamOf(server, alice).held = true;
    server.fail('POST boards/b1/live/ops', 'lost-answer');
    restyle(alice, 'a', '#ff0000');
    await clock.advance(100);
    expect(alice.sync.status).toBe('retrying');
    // Bob's later change must stay the last one.
    restyle(bob, 'a', '#0000ff');
    await clock.advance(100);
    await clock.advance(5000);
    const sent = server.calls.filter((c) => c.method === 'POST' && c.path === 'boards/b1/live/ops' && (c.body as LiveBatch).peer === alice.sync.peer);
    expect(sent.length).toBe(2);
    expect((sent[0].body as LiveBatch).id).toBe((sent[1].body as LiveBatch).id);
    streamOf(server, alice).held = false;
    streamOf(server, alice).deliver();
    await quiet(clock);
    expect(server.batches.filter((b) => b.batch.peer === alice.sync.peer)).toHaveLength(1);
    expect(els(server)[0].style.stroke).toBe('#0000ff');
    expectSame(server, alice, bob);
    expect(alice.sync.status).toBe('saved');
  });

  it('sends nothing new while a repeated post is on its way: the room would do the late one again, over newer values', async () => {
    const { server, clock } = room(rect('a'));
    server.liveNewestAnswerOnly = true;
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    // The room does the batch, but Alice hears neither the answer nor (yet) the ack: she posts it again.
    streamOf(server, alice).held = true;
    server.fail('POST boards/b1/live/ops', 'lost-answer');
    restyle(alice, 'a', '#ff0000');
    await clock.advance(100);
    const arrive = server.hold('POST boards/b1/live/ops');
    await clock.advance(2000);
    expect(posts(server)).toBe(2);
    // The second post is slow. Meanwhile the stream tells that the first one worked, and Alice goes on.
    restyle(alice, 'a', '#00ff00');
    streamOf(server, alice).held = false;
    streamOf(server, alice).deliver();
    await clock.advance(1000);
    const meanwhile = posts(server);
    arrive();
    await quiet(clock);
    expect(els(server)[0].style.stroke).toBe('#00ff00');
    expect(meanwhile).toBe(2);
    expect(batchesOf(server, alice)).toHaveLength(2);
    expectSame(server, alice, bob);
    expect(alice.sync.status).toBe('saved');
  });

  it('holds the next batch back for LIVE_STRAGGLER_MS at most, and flush() lasts longer than that', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    // The ack comes on the stream, the answer to the post does not.
    const answer = server.holdAnswer('POST boards/b1/live/ops');
    move(alice, 'a', 5);
    expect(await clock.fireNext()).toBe(true);
    expect(els(server)[0].x).toBe(5);
    move(alice, 'a', 6);
    const flushed = alice.sync.flush();
    await clock.advance(LIVE_STRAGGLER_MS - 1);
    expect(posts(server)).toBe(1);
    await clock.advance(1);
    expect(els(server)[0].x).toBe(6);
    expect(LIVE_STRAGGLER_MS).toBeLessThan(LIVE_FLUSH_TIMEOUT_MS);
    await expect(flushed).resolves.toBe(true);
    expect(alice.sync.status).toBe('saved');
    // The answer that comes in the end changes nothing, and the next batch waits for nothing.
    answer();
    await quiet(clock);
    move(alice, 'a', 7);
    await clock.advance(100);
    expect(els(server)[0].x).toBe(7);
    expect(posts(server)).toBe(3);
    expectSame(server, alice);
  });

  it('leaves no timer behind when it is disposed while a batch is held back', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const answer = server.holdAnswer('POST boards/b1/live/ops');
    move(alice, 'a', 5);
    await clock.fireNext();
    // Only the limit of the hold-back is running.
    expect(clock.pending).toBe(1);
    expect(clock.nextAt).toBe(clock.now + LIVE_STRAGGLER_MS);
    move(alice, 'a', 6);
    alice.sync.dispose();
    expect(clock.pending).toBe(0);
    // Nor does the answer start one.
    answer();
    await settle();
    expect(clock.pending).toBe(0);
    expect(posts(server)).toBe(1);
  });

  it('merges three ways after being away too long: local work kept, remote adds, edits and deletes kept', async () => {
    const { server, clock } = room(rect('x'), rect('z', 20), rect('w', 40));
    server.liveLogLimit = 1;
    const alice = await join(server, clock);
    streamOf(server, alice).error();
    await settle();
    expect(alice.sync.status).toBe('retrying');
    // Offline: Alice moves x. Meanwhile someone adds y, recolours z and deletes w.
    move(alice, 'x', 77);
    server.remoteOps('b1', [{ t: 'put', el: rect('y', 60) as unknown as Record<string, unknown> }]);
    server.remoteOps('b1', [{ t: 'set', id: 'z', props: { style: { stroke: '#00aa00' } } }]);
    server.remoteOps('b1', [{ t: 'del', id: 'w' }]);
    await quiet(clock);
    expect(alice.sync.live).toBe(true);
    expect(posted(server, alice.sync.peer)).toEqual([{ t: 'set', id: 'x', props: { x: 77, y: 0, w: 10, h: 10, rotation: 0 } }]);
    expect(ids(els(server))).toEqual(['x', 'z', 'y']);
    expect(els(server)[1].style.stroke).toBe('#00aa00');
    expectSame(server, alice);
    // The undo history still holds only Alice's own step.
    alice.store.undo();
    await quiet(clock);
    expect(ids(els(server))).toEqual(['x', 'z', 'y']);
    expect(els(server)[0].x).toBe(0);
    expect(els(server)[1].style.stroke).toBe('#00aa00');
    expectSame(server, alice);
  });

  it('a room that restarts in a new epoch: nothing lost is sent again, what was lost is', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20));
    server.liveAutoSave = false;
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    move(alice, 'a', 5);
    await quiet(clock);
    server.saveRoom('b1');
    await quiet(clock);
    expect(alice.sync.status).toBe('saved');
    // Saved: survives. Then an edit of Bob's and one of Alice's that the room never stores.
    restyle(bob, 'b', '#888888');
    await quiet(clock);
    move(alice, 'b', 33);
    await quiet(clock);
    expect(alice.sync.unsaved).toBe(true);
    expect(alice.sync.status).toBe('saving');
    const before = posted(server, alice.sync.peer).length;
    server.restartRoom('b1', 'lose');
    await quiet(clock);
    // Alice re-sends only her own lost change; Bob his.
    expect(posted(server, alice.sync.peer).slice(before)).toEqual([{ t: 'set', id: 'b', props: { x: 33, y: 0, w: 10, h: 10, rotation: 0 } }]);
    server.saveRoom('b1');
    await quiet(clock);
    expect(els(server).map((e) => [e.id, e.x, e.style.stroke])).toEqual([
      ['a', 5, 'ink'],
      ['b', 33, '#888888'],
    ]);
    expectSame(server, alice, bob);
    expect(alice.sync.status).toBe('saved');
    expect(bob.sync.status).toBe('saved');
  });

  it('a restart that keeps the epoch needs no reload', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    move(alice, 'a', 5);
    await quiet(clock);
    const gets = () => server.calls.filter((c) => c.method === 'GET' && c.path === 'boards/b1').length;
    const loaded = gets();
    server.restartRoom('b1', 'continue');
    await quiet(clock);
    expect(alice.sync.live).toBe(true);
    expect(gets()).toBe(loaded);
    expect(alice.sync.position.epoch).toBe('e-b1');
  });
});

describe('busy elements', () => {
  it('a remote restyle of the element being dragged waits, then merges with the drag', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    alice.store.setSelection(['a']);
    move(alice, 'a', 10, false);
    restyle(bob, 'a', '#ff0000');
    await quiet(clock);
    // Mid-drag Alice still holds her own copy.
    expect(el(alice, 'a')!.x).toBe(10);
    move(alice, 'a', 20, false);
    alice.store.commit();
    alice.store.setSelection([]);
    await quiet(clock);
    expect(el(alice, 'a')).toMatchObject({ x: 20, style: { stroke: '#ff0000' } });
    expect(posted(server, alice.sync.peer).every((op) => op.t === 'set' && !('style' in op.props))).toBe(true);
    expectSame(server, alice, bob);
  });

  it('typing and a restyle of the same text both survive', async () => {
    const { server, clock } = room(text('t', 'hi'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    alice.store.setEditing('t');
    alice.store.updateElements([text('t', 'hi there')]);
    restyle(bob, 't', '#0000ff');
    await quiet(clock);
    alice.store.updateElements([{ ...el(alice, 't')!, text: 'hi there!', w: 90 } as WBElement]);
    alice.store.commit();
    alice.store.setEditing(null);
    await quiet(clock);
    expect(el(alice, 't')).toMatchObject({ text: 'hi there!', w: 90, style: { stroke: '#0000ff' } });
    for (const op of posted(server, alice.sync.peer)) {
      expect(op.t).toBe('set');
      if (op.t === 'set') expect(Object.keys(op.props).sort()).toEqual(['h', 'text', 'w']);
    }
    expectSame(server, alice, bob);
  });

  it('never sends sizes that only a refit changed', async () => {
    const { server, clock } = room(text('t', 'hi'));
    const alice = await join(server, clock);
    alice.store.refit((e) => (e.id === 't' ? ({ ...e, w: 33, h: 21 } as WBElement) : e));
    await quiet(clock);
    expect(posted(server)).toEqual([]);
    expect(alice.sync.unsaved).toBe(false);
    // A later real edit sends its own fields only.
    restyle(alice, 't', '#ff0000');
    await quiet(clock);
    expect(posted(server)).toEqual([{ t: 'set', id: 't', props: { style: { stroke: '#ff0000' } } }]);
  });
});

describe('roles and access', () => {
  /** A board of Alice's (u1) that Bob (u2) is a member of; the test acts as Bob. */
  function bobsRoom(role: 'viewer' | 'editor', ...els: WBElement[]) {
    const r = room(...els);
    r.server.addUser({ id: 'u2', username: 'bob' });
    r.server.boards.get('b1')!.members.set('u2', { role, addedAt: 1 });
    r.server.signInAs('u2');
    return r;
  }

  it('a viewer never diffs or sends, stays saved, and still sees everyone else’s edits', async () => {
    const { server, clock } = bobsRoom('viewer', rect('a'));
    const bob = await join(server, clock);
    expect(bob.sync.canEdit).toBe(false);
    // Whatever happens to the store locally (a refit, a stray edit) goes nowhere.
    bob.store.refit((e) => ({ ...e, w: 11 }) as WBElement);
    bob.store.updateElements([rect('a', 99)]);
    bob.store.commit();
    server.remoteOps('b1', [{ t: 'put', el: rect('n', 5) as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(posted(server)).toEqual([]);
    expect(bob.sync.status).toBe('saved');
    expect(bob.sync.unsaved).toBe(false);
    expect(ids(bob.store.elements)).toEqual(['a', 'n']);
  });

  it('an editor made a viewer stops sending and says the latest changes are not saved', async () => {
    const { server, clock } = bobsRoom('editor', rect('a'));
    const bob = await join(server, clock);
    server.boards.get('b1')!.members.set('u2', { role: 'viewer', addedAt: 1 });
    move(bob, 'a', 40);
    await quiet(clock);
    expect(bob.sync.mayEdit).toBe(false);
    expect(bob.events).toContainEqual({ type: 'access', change: 'role' });
    expect(bob.sync.status).toBe('failed');
    expect(bob.sync.message).toBe('You can only view this board now. Your latest changes are not saved.');
    expect(server.batches).toEqual([]);
    // The room tells the stream as well; the next hello confirms the role.
    server.drop('b1', { userId: 'u2' }, 'role');
    await quiet(clock);
    expect(bob.sync.you?.canEdit).toBe(false);
    expect(server.batches).toEqual([]);
  });

  it('tells a viewer who was made an editor while the stream was down, once', async () => {
    const { server, clock } = bobsRoom('viewer', rect('a'));
    const bob = await join(server, clock);
    const told = () => bob.events.filter((e) => e.type === 'access');
    const reconnect = async () => {
      for (const s of server.open('b1')) s.error();
      await quiet(clock);
      expect(bob.sync.live).toBe(true);
    };
    // A reconnect that changes nothing tells nothing.
    await reconnect();
    expect(told()).toEqual([]);
    // The room's 'access' event finds no stream: only the next hello says so.
    server.boards.get('b1')!.members.set('u2', { role: 'editor', addedAt: 1 });
    await reconnect();
    expect(bob.sync.you?.canEdit).toBe(true);
    expect(told()).toEqual([{ type: 'access', change: 'role' }]);
    // This engine stays a viewer's: the board starts another one.
    expect(bob.sync.mayEdit).toBe(false);
  });

  it('a role change while a batch is held back is noticed at once, and the batch goes out when they may edit again', async () => {
    const { server, clock } = bobsRoom('editor', rect('a'));
    const bob = await join(server, clock);
    const answer = server.holdAnswer('POST boards/b1/live/ops');
    move(bob, 'a', 5);
    await clock.fireNext();
    move(bob, 'a', 6);
    server.boards.get('b1')!.members.set('u2', { role: 'viewer', addedAt: 1 });
    server.drop('b1', { userId: 'u2' }, 'role');
    await clock.advance(1000);
    expect(bob.sync.mayEdit).toBe(false);
    expect(bob.sync.unsaved).toBe(true);
    expect(bob.sync.status).toBe('failed');
    answer();
    await quiet(clock);
    expect(posts(server)).toBe(1);
    server.boards.get('b1')!.members.set('u2', { role: 'editor', addedAt: 1 });
    server.drop('b1', { userId: 'u2' }, 'role');
    await quiet(clock);
    expect(els(server)[0].x).toBe(6);
    expect(bob.sync.status).toBe('saved');
    expectSame(server, bob);
  });

  it('access gone ends the stream for good with status gone', async () => {
    const { server, clock } = bobsRoom('editor', rect('a'));
    const bob = await join(server, clock);
    server.boards.get('b1')!.members.delete('u2');
    server.drop('b1', { userId: 'u2' }, 'gone');
    await quiet(clock);
    expect(bob.sync.status).toBe('gone');
    expect(bob.events).toContainEqual({ type: 'access', change: 'gone' });
    expect(server.open('b1')).toEqual([]);
  });

  it('a 401 while sending signs out, and resume() starts again', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    server.fail('POST boards/b1/live/ops', { status: 401, code: 'unauthenticated' });
    move(alice, 'a', 5);
    await quiet(clock);
    expect(alice.sync.status).toBe('signedout');
    expect(alice.sync.unsaved).toBe(true);
    alice.sync.resume();
    await quiet(clock);
    expect(alice.sync.status).toBe('saved');
    expectSame(server, alice);
  });
});

describe('quota and size', () => {
  it('on 413 sends deletions alone, holds growth until the next change, and recovers when there is room', async () => {
    const { server, clock } = room(rect('a'), rect('b', 20));
    const alice = await join(server, clock);
    server.liveMaxChars = JSON.stringify(server.roomElements('b1')).length + 10;
    // One window: delete 'a' and add something big.
    alice.store.removeElements(['a']);
    alice.store.addElements([rect('big', 0, 0, 10, 10, 'x'.repeat(400))]);
    alice.store.commit();
    await quiet(clock);
    expect(alice.sync.status).toBe('toolarge');
    expect(posted(server, alice.sync.peer)).toEqual([{ t: 'del', id: 'a' }]);
    // Nothing more is tried on its own.
    const calls = server.calls.length;
    await clock.advance(60_000);
    expect(server.calls.length).toBe(calls);
    // More room, and a local change: the growth goes out and the problem is over.
    server.liveMaxChars = null;
    restyle(alice, 'b', '#ff0000');
    await quiet(clock);
    expect(ids(els(server))).toEqual(['b', 'big']);
    expect(alice.sync.status).toBe('saved');
    expectSame(server, alice);
  });
});

describe('saved, flush and the status surface', () => {
  it('reports saved only once a saved event covers the last own batch', async () => {
    const { server, clock } = room(rect('a'));
    server.liveAutoSave = false;
    const alice = await join(server, clock);
    move(alice, 'a', 5);
    await quiet(clock);
    expect(alice.sync.status).toBe('saving');
    expect(alice.sync.unsaved).toBe(true);
    expect(alice.sync.onlyViewChanged).toBe(false);
    // The room stores it and says so: only now is it saved.
    server.saveRoom('b1');
    await quiet(clock);
    expect(alice.sync.status).toBe('saved');
    expect(alice.statuses).toEqual(['saving', 'saved']);
  });

  it('flush() sends at once and resolves when the room has stored it', async () => {
    const { server, clock } = room(rect('a'));
    server.liveAutoSave = false;
    const alice = await join(server, clock);
    move(alice, 'a', 5);
    let done: boolean | null = null;
    void alice.sync.flush().then((ok) => (done = ok));
    await settle(5);
    expect(posted(server, alice.sync.peer)).toHaveLength(1);
    expect(done).toBeNull();
    server.saveRoom('b1');
    await settle(5);
    expect(done).toBe(true);
  });

  it('is saved while only the answer to a stored batch is missing; a change held back meanwhile is unsaved and flush() waits for it', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const answer = server.holdAnswer('POST boards/b1/live/ops');
    move(alice, 'a', 5);
    await clock.fireNext();
    // Nothing is at stake, and leaving the board need not wait.
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
    await expect(alice.sync.flush()).resolves.toBe(true);
    move(alice, 'a', 6);
    let done: boolean | null = null;
    void alice.sync.flush().then((ok) => (done = ok));
    await clock.advance(LIVE_STRAGGLER_MS - 500);
    expect(els(server)[0].x).toBe(5);
    expect(alice.sync.status).toBe('saving');
    expect(alice.sync.unsaved).toBe(true);
    expect(alice.sync.onlyViewChanged).toBe(false);
    expect(done).toBeNull();
    // It goes out with the answer, not when the limit is over.
    answer();
    await settle();
    await clock.advance(0);
    expect(done).toBe(true);
    expect(els(server)[0].x).toBe(6);
    expect(alice.sync.unsaved).toBe(false);
    expect(alice.statuses).toEqual(['saving', 'saved', 'saving', 'saved']);
  });

  it('flush() gives up after its timeout while the room is unreachable', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock, { flushTimeout: 1000 });
    for (let i = 0; i < 20; i++) server.fail('POST boards/b1/live/ops', 'network');
    move(alice, 'a', 5);
    const result = alice.sync.flush();
    await clock.advance(5000);
    await expect(result).resolves.toBe(false);
    expect(alice.sync.status).toBe('retrying');
  });

  it('pause() stops sending until resume()', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    await alice.sync.pause();
    move(alice, 'a', 5);
    await quiet(clock);
    expect(server.batches).toEqual([]);
    alice.sync.resume();
    await quiet(clock);
    expectSame(server, alice);
  });

  it('pause() waits for the newest post, also when the one before is answered late', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const first = server.holdAnswer('POST boards/b1/live/ops');
    move(alice, 'a', 5);
    await clock.fireNext();
    move(alice, 'a', 6);
    const second = server.hold('POST boards/b1/live/ops');
    await clock.advance(LIVE_STRAGGLER_MS + 100);
    expect(posts(server)).toBe(2);
    first();
    await settle();
    let paused = false;
    void alice.sync.pause().then(() => (paused = true));
    await settle();
    expect(paused).toBe(false);
    second();
    await settle();
    expect(paused).toBe(true);
    expect(els(server)[0].x).toBe(6);
  });

  it('keeps the camera per person through saveView, debounced', async () => {
    const { server, clock } = room(rect('a'));
    const views: unknown[] = [];
    const alice = await join(server, clock, { saveView: async (v) => void views.push(v) });
    alice.store.setCamera({ x: 1, y: 2, z: 1 });
    alice.store.setCamera({ x: 3, y: 4, z: 2 });
    await quiet(clock);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ camera: { x: 3, y: 4, z: 2 } });
    expect(server.batches).toEqual([]);
  });
});

describe('people', () => {
  it('lists peers, relays presence, and sends its own only on change', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    expect([...alice.sync.peers.keys()]).toEqual([bob.sync.peer]);
    expect(alice.sync.you).toMatchObject({ peer: alice.sync.peer, name: 'alice' });
    bob.sync.setPresence([10, 20], ['a']);
    bob.sync.setPresence([10, 20], ['a']);
    await quiet(clock);
    expect(server.presence).toHaveLength(1);
    expect(alice.sync.peers.get(bob.sync.peer)).toMatchObject({ cursor: [10, 20], selection: ['a'] });
    expect(alice.events).toContainEqual({ type: 'presence', peer: bob.sync.peer });
    bob.sync.dispose();
    await quiet(clock);
    expect(alice.sync.peers.size).toBe(0);
  });

  it('passes on renames', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    await server.api.renameBoard('b1', 'Plans');
    await quiet(clock);
    expect(alice.events).toContainEqual({ type: 'meta', name: 'Plans' });
  });
});

describe('files', () => {
  function image(id: string, assetId: string): WBElement {
    return { id, type: 'image', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: STYLE, assetId } as WBElement;
  }

  it('uploads a file before the batch that references it', async () => {
    const { server, clock } = room();
    const file = { id: 'f1', blob: new Blob(['png']), mime: 'image/png', name: 'a.png' };
    const alice = await join(server, clock, { assets: { get: (id) => (id === 'f1' ? file : undefined) } });
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await quiet(clock);
    const log = server.log().filter((l) => l.startsWith('PUT') || l.startsWith('POST'));
    expect(log).toEqual(['PUT boards/b1/assets/f1', 'POST boards/b1/live/ops']);
    expect(batchesOf(server, alice)[0].assetIds).toEqual(['f1']);
  });

  it('downloads other people’s files, and again when the room reports one that was missing', async () => {
    const { server, clock } = room();
    const have = new Map<string, boolean>();
    const asked: string[] = [];
    const bob = await join(server, clock, {
      assets: {
        get: (id) => (have.get(id) ? { id, blob: new Blob(['x']), mime: 'image/png', name: 'x' } : undefined),
        download: async (id) => {
          asked.push(id);
          const ok = server.boards.get('b1')!.assets.has(id);
          have.set(id, ok);
          return ok;
        },
      },
    });
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f2') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(asked).toEqual(['f2']);
    // The uploader's file arrives later.
    await server.api.putAsset('b1', 'f2', { blob: new Blob(['png']), name: 'b.png', mime: 'image/png' });
    await quiet(clock);
    expect(asked).toEqual(['f2', 'f2']);
    expect(have.get('f2')).toBe(true);
    expect(ids(bob.store.elements)).toEqual(['i']);
  });

  it('never sends back a file it downloaded, nor counts it as unsaved', async () => {
    // The uploader stores the file before the batch that names it: the room sends no 'asset' event then.
    const { server, clock } = room();
    const have = new Map<string, boolean>();
    const bob = await join(server, clock, {
      assets: {
        get: (id) => (have.get(id) ? { id, blob: new Blob(['x']), mime: 'image/png', name: 'image' } : undefined),
        download: async (id) => {
          const ok = server.boards.get('b1')!.assets.has(id);
          have.set(id, ok);
          return ok;
        },
      },
    });
    await server.api.putAsset('b1', 'f2', { blob: new Blob(['png']), name: 'b.png', mime: 'image/png' });
    const puts = (): number => server.log().filter((l) => l.startsWith('PUT')).length;
    const before = puts();
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f2') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(have.get('f2')).toBe(true);
    expect(puts()).toBe(before);
    expect(bob.sync.unsaved).toBe(false);
    expect(bob.sync.status).toBe('saved');
  });

  it('asks again for a file whose download failed in passing, with backoff, without any asset event', async () => {
    const { server, clock } = room();
    await server.api.putAsset('b1', 'f2', { blob: new Blob(['png']), name: 'b.png', mime: 'image/png' });
    const asked: number[] = [];
    let have = false;
    const bob = await join(server, clock, {
      assets: {
        get: (id) => (have && id === 'f2' ? { id, blob: new Blob(['x']), mime: 'image/png', name: 'x' } : undefined),
        download: async () => {
          asked.push(clock.now);
          if (asked.length <= 2) throw new Error('503');
          have = true;
          return true;
        },
      },
    });
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f2') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(asked).toHaveLength(3);
    expect(have).toBe(true);
    // Later each time.
    expect(asked[2] - asked[1]).toBeGreaterThan(asked[1] - asked[0]);
    expect(ids(bob.store.elements)).toEqual(['i']);
  });

  it('asks again after a reconnect for a file the server did not have', async () => {
    const { server, clock } = room();
    const asked: string[] = [];
    const bob = await join(server, clock, {
      assets: {
        get: () => undefined,
        download: async (id) => {
          asked.push(id);
          return false;
        },
      },
    });
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f3') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(asked).toEqual(['f3']);
    // The stream drops and comes back: worth asking again.
    for (const st of server.open('b1')) st.end();
    await quiet(clock);
    expect(asked).toEqual(['f3', 'f3']);
    expect(bob.sync.live).toBe(true);
  });

  const PNG = { id: 'f1', blob: new Blob(['png']), mime: 'image/png', name: 'a.png' };
  const holding = { get: (id: string) => (id === 'f1' ? PNG : undefined) };

  it('tries a file the quota refused again on flush, and is saved only once the room has it', async () => {
    const { server, clock } = room();
    server.fail('PUT boards/b1/assets/f1', { status: 413, code: 'quota' });
    const alice = await join(server, clock, { assets: holding });
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await quiet(clock);
    expect(alice.sync.status).toBe('toolarge');
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(false);
    // Not saved while the file is only here (the page warns before it is left).
    expect(alice.sync.unsaved).toBe(true);
    // The owner made room; the pill flushes.
    const done = alice.sync.flush();
    await quiet(clock);
    await expect(done).resolves.toBe(true);
    expect(server.log().filter((l) => l === 'PUT boards/b1/assets/f1')).toHaveLength(2);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
  });

  it('flush does not report saved while a file the board references is still refused', async () => {
    const { server, clock } = room();
    for (let i = 0; i < 5; i++) server.fail('PUT boards/b1/assets/f1', { status: 413, code: 'quota' });
    const alice = await join(server, clock, { assets: holding });
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await quiet(clock);
    const done = alice.sync.flush();
    await quiet(clock);
    await expect(done).resolves.toBe(false);
    expect(alice.sync.status).toBe('toolarge');
    expect(alice.sync.unsaved).toBe(true);
  });

  it('a held file is not tried again on every change while the quota is full, but when the files change', async () => {
    const { server, clock } = room(rect('a'));
    for (let i = 0; i < 5; i++) server.fail('PUT boards/b1/assets/f1', { status: 413, code: 'quota' });
    const alice = await join(server, clock, { assets: holding });
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await quiet(clock);
    const puts = (): number => server.log().filter((l) => l === 'PUT boards/b1/assets/f1').length;
    expect(puts()).toBe(1);
    move(alice, 'a', 30);
    await quiet(clock);
    expect(puts()).toBe(1);
    // Another file on the board: worth another try.
    alice.store.addElements([image('k', 'f2')]);
    alice.store.commit();
    await quiet(clock);
    expect(puts()).toBe(2);
  });

  it('uploads a file that was refused while they were a viewer for a moment, once they may edit again', async () => {
    const { server, clock } = room(rect('a'));
    server.addUser({ id: 'u2', username: 'bob' });
    const members = server.boards.get('b1')!.members;
    members.set('u2', { role: 'editor', addedAt: 1 });
    server.signInAs('u2');
    const bob = await join(server, clock, { assets: holding });
    members.set('u2', { role: 'viewer', addedAt: 1 });
    bob.store.addElements([image('i', 'f1')]);
    bob.store.commit();
    await quiet(clock);
    expect(bob.sync.mayEdit).toBe(false);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(false);
    members.set('u2', { role: 'editor', addedAt: 1 });
    server.drop('b1', { userId: 'u2' }, 'role');
    await quiet(clock);
    expect(bob.sync.mayEdit).toBe(true);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(ids(els(server))).toEqual(['a', 'i']);
    expect(bob.sync.unsaved).toBe(false);
    expect(bob.sync.status).toBe('saved');
  });

  it('a file the quota refused stays refused when they were a viewer for a moment: the status never outlives the reason', async () => {
    const { server, clock } = room(rect('a'));
    server.addUser({ id: 'u2', username: 'bob' });
    const members = server.boards.get('b1')!.members;
    members.set('u2', { role: 'editor', addedAt: 1 });
    server.signInAs('u2');
    server.fail('PUT boards/b1/assets/f1', { status: 413, code: 'quota' });
    const bob = await join(server, clock, { assets: holding });
    bob.store.addElements([image('i', 'f1')]);
    bob.store.commit();
    await quiet(clock);
    expect(bob.sync.status).toBe('toolarge');
    for (const role of ['viewer', 'editor'] as const) {
      members.set('u2', { role, addedAt: 1 });
      server.drop('b1', { userId: 'u2' }, 'role');
      await quiet(clock);
    }
    expect(bob.sync.mayEdit).toBe(true);
    // "Too large" for as long as the room lacks the file, and no longer.
    expect(bob.sync.unsaved).toBe(true);
    expect(bob.sync.status).toBe('toolarge');
    const done = bob.sync.flush();
    await quiet(clock);
    await expect(done).resolves.toBe(true);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(bob.sync.status).toBe('saved');
  });

  it('a new engine fetches the files the one it replaced was still missing', async () => {
    const { server, clock } = room();
    const have = new Set<string>();
    const asked: string[] = [];
    const assets = {
      get: (id: string) => (have.has(id) ? { ...PNG, id } : undefined),
      download: async (id: string) => {
        asked.push(id);
        if (server.boards.get('b1')!.assets.has(id)) have.add(id);
        return have.has(id);
      },
    };
    const before = await join(server, clock, { assets });
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f2') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(asked).toEqual(['f2']);
    // A role change: another engine takes over, and the file is stored before it hears anything.
    before.sync.dispose();
    await server.api.putAsset('b1', 'f2', { blob: PNG.blob, name: 'b.png', mime: 'image/png' });
    const after = await join(server, clock, { assets });
    await quiet(clock);
    expect(asked).toEqual(['f2', 'f2']);
    expect(have.has('f2')).toBe(true);
    expect(after.sync.unsaved).toBe(false);
    expect(server.log().filter((l) => l.startsWith('PUT'))).toHaveLength(1);
  });

  it('asks once per connection for a file the server does not have', async () => {
    const { server, clock } = room(image('i', 'f2'), image('k', 'f2'));
    const asked: string[] = [];
    await join(server, clock, { assets: { get: () => undefined, download: async (id) => (asked.push(id), false) } });
    await quiet(clock);
    await clock.advance(600_000);
    expect(asked).toEqual(['f2']);
    for (const st of server.open('b1')) st.end();
    await quiet(clock);
    expect(asked).toEqual(['f2', 'f2']);
  });

  it('asks again for a file the room reported while its download was being refused, once', async () => {
    const { server, clock } = room();
    const refuse: (() => void)[] = [];
    await join(server, clock, {
      assets: { get: () => undefined, download: () => new Promise<boolean>((resolve) => refuse.push(() => resolve(false))) },
    });
    server.remoteOps('b1', [{ t: 'put', el: image('i', 'f2') as unknown as Record<string, unknown> }]);
    await quiet(clock);
    expect(refuse).toHaveLength(1);
    // The room has it now, but the refusal is still on its way.
    server.broadcast('b1', { type: 'asset', id: 'f2' });
    await quiet(clock);
    expect(refuse).toHaveLength(1);
    refuse[0]();
    await quiet(clock);
    expect(refuse).toHaveLength(2);
    // Refused again with nothing new from the room: that is that.
    refuse[1]();
    await quiet(clock);
    expect(refuse).toHaveLength(2);
  });

  it.each([
    ['the answer comes first', true],
    ['the ack comes first', false],
  ])('sends a file the room reports missing again until it has it (%s)', async (_, slowStream) => {
    const { server, clock } = room();
    const alice = await join(server, clock, { assets: holding });
    streamOf(server, alice).held = slowStream;
    // The server loses the file between the upload and the batch, and the next uploads fail.
    const arrive = server.hold('POST boards/b1/live/ops');
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await clock.advance(100);
    const { assets } = server.boards.get('b1')!;
    expect(assets.delete('f1')).toBe(true);
    server.fail('PUT boards/b1/assets/f1', 'network', 'network');
    arrive();
    await settle();
    streamOf(server, alice).held = false;
    streamOf(server, alice).deliver();
    await settle();
    expect(alice.sync.unsaved).toBe(true);
    await quiet(clock);
    expect(assets.has('f1')).toBe(true);
    expect(alice.sync.unsaved).toBe(false);
    expect(alice.sync.status).toBe('saved');
  });

  it.each([
    ['the answer comes first', true],
    ['the ack comes first', false],
  ])('sends a file the room reports missing only once (%s)', async (_, slowStream) => {
    const { server, clock } = room();
    const alice = await join(server, clock, { assets: holding });
    streamOf(server, alice).held = slowStream;
    const arrive = server.hold('POST boards/b1/live/ops');
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await clock.advance(100);
    const { assets } = server.boards.get('b1')!;
    assets.delete('f1');
    // A large file: the upload takes a while.
    const uploaded = server.hold('PUT boards/b1/assets/f1');
    arrive();
    await settle();
    streamOf(server, alice).held = false;
    streamOf(server, alice).deliver();
    await clock.advance(5000);
    uploaded();
    await quiet(clock);
    expect(assets.has('f1')).toBe(true);
    expect(server.log().filter((l) => l === 'PUT boards/b1/assets/f1')).toHaveLength(2);
    expect(alice.sync.unsaved).toBe(false);
    expect(alice.sync.status).toBe('saved');
  });

  it('uploads a file of an element the room already has but never got the file of', async () => {
    // A board saved whole while the quota refused its file, now shared: the element is there, its file is not.
    const { server, clock } = room(image('i', 'f1'));
    const alice = await join(server, clock, { assets: holding });
    expect(alice.sync.unsaved).toBe(true);
    await quiet(clock);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
  });

  it.each([
    ['a new file', false],
    ['a file the room reported missing', true],
  ])('sends %s refused with a 401 once they have signed in again', async (_, missing) => {
    const { server, clock } = room();
    const alice = await join(server, clock, { assets: holding });
    const refuse = (): void => server.fail('PUT boards/b1/assets/f1', { status: 401, code: 'unauthenticated' });
    const arrive = missing ? server.hold('POST boards/b1/live/ops') : null;
    if (!missing) refuse();
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await clock.advance(100);
    if (arrive) {
      server.boards.get('b1')!.assets.delete('f1');
      refuse();
      arrive();
    }
    await quiet(clock);
    expect(alice.sync.status).toBe('signedout');
    alice.sync.resume();
    await quiet(clock);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
    expectSame(server, alice);
  });

  it('sends a file whose upload keeps failing less and less often, and at once with the next change', async () => {
    const { server, clock } = room();
    const alice = await join(server, clock, { assets: holding });
    const uploads = (): number => server.log().filter((l) => l === 'PUT boards/b1/assets/f1').length;
    for (let i = 0; i < 40; i++) server.fail('PUT boards/b1/assets/f1', { status: 503, code: 'unavailable' });
    alice.store.addElements([image('i', 'f1')]);
    alice.store.commit();
    await clock.advance(300_000);
    expect(uploads()).toBeGreaterThan(8);
    expect(uploads()).toBeLessThan(25);
    const before = uploads();
    alice.store.addElements([rect('a')]);
    alice.store.commit();
    await clock.advance(200);
    expect(uploads()).toBe(before + 1);
    await clock.advance(40 * 40_000);
    expect(server.boards.get('b1')!.assets.has('f1')).toBe(true);
    expect(alice.sync.status).toBe('saved');
  });

  it('is saved in the end when a batch is posted again while the files its answer named are being sent', async () => {
    const { server, clock } = room();
    server.liveNewestAnswerOnly = true;
    const both = { get: (id: string) => ({ ...PNG, id }) };
    const alice = await join(server, clock, { assets: both });
    const arrive = server.hold('POST boards/b1/live/ops');
    alice.store.addElements([image('i', 'f1'), image('k', 'f2')]);
    alice.store.commit();
    await clock.advance(100);
    const first = streamOf(server, alice);
    first.held = true;
    const { assets } = server.boards.get('b1')!;
    assets.clear();
    const second = server.hold('PUT boards/b1/assets/f2');
    arrive();
    await settle();
    expect(assets.has('f1')).toBe(true);
    // The stream breaks before the ack: the batch goes out again, and its answer names both files once more.
    server.holdStreams = true;
    first.error();
    await settle();
    await clock.advance(1200);
    const stream = streamOf(server, alice);
    stream.deliver(1);
    await settle();
    second();
    await settle();
    stream.held = false;
    stream.deliver();
    await quiet(clock);
    expect([...assets.keys()].sort()).toEqual(['f1', 'f2']);
    expect(alice.sync.status).toBe('saved');
    expect(alice.sync.unsaved).toBe(false);
  });
});

describe('peer keys (protocol-live.ts PEER KEYS)', () => {
  const KEY_HEADER = 'x-quickwb-live-key';
  const liveGets = (server: FakeServer) => server.calls.filter((c) => c.method === 'GET' && c.path === 'boards/b1/live');

  it('takes its own peer back after its stream dropped while the server still holds it', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const peer = alice.sync.peer;
    const key = server.open('b1')[0].key;
    // The first connect has no key to show.
    expect(liveGets(server)[0].headers[KEY_HEADER]).toBeUndefined();
    server.strand('b1', peer);
    await quiet(clock);
    // Same peer id (no 409 peer_taken), with the key from hello sent in a header, never in the address.
    expect(alice.sync.peer).toBe(peer);
    expect(liveGets(server)).toHaveLength(2);
    expect(liveGets(server)[1].headers[KEY_HEADER]).toBe(key);
    expect(JSON.stringify(server.calls.map((c) => [c.path, c.query, c.body]))).not.toContain(key);
    move(alice, 'a', 7);
    await quiet(clock);
    expect(server.calls.filter((c) => c.path === 'boards/b1/live/ops').every((c) => c.headers[KEY_HEADER] === key)).toBe(true);
    expect(alice.sync.status).toBe('saved');
    expect(batchesOf(server, alice)).toHaveLength(1);
    expectSame(server, alice);
  });

  it('a post refused 409 peer_taken takes a new peer id and gets its change through', async () => {
    const { server, clock } = room(rect('a'));
    const alice = await join(server, clock);
    const bob = await join(server, clock);
    const first = alice.sync.peer;
    server.fail('POST boards/b1/live/ops', { status: 409, code: 'peer_taken' });
    move(alice, 'a', 9);
    await quiet(clock);
    expect(alice.sync.peer).not.toBe(first);
    expect(alice.sync.status).toBe('saved');
    expect(posted(server, alice.sync.peer)).toEqual([{ t: 'set', id: 'a', props: expect.objectContaining({ x: 9 }) }]);
    // Its new stream's key, not the old one.
    const now = server.open('b1').find((s) => s.peer === alice.sync.peer)!;
    expect(server.calls.filter((c) => c.path === 'boards/b1/live/ops').at(-1)!.headers[KEY_HEADER]).toBe(now.key);
    expectSame(server, alice, bob);
  });
});
