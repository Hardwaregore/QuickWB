/**
 * Convergence of LiveSync (src/collab/livesync.ts): several simulated tabs,
 * each a real Store + LiveSync, edit one board in the fake room of
 * accounthelpers.ts while a seeded scheduler interleaves everything that can
 * happen on a network: requests and answers delayed and reordered between
 * clients, answers and requests lost, stream events held, connections
 * reset, the server restarted (continuing its epoch, with a new one, or
 * losing what it had not saved), and the room saving at random moments.
 *
 * After quiescence every tab's store and the room hold the same elements in
 * the same order, nothing is left unsaved, and no tab ever sent an operation
 * for a change it did not make (checked on every posted batch).
 */
import { describe, expect, it } from 'vitest';
import type { LiveBatch, LiveOp } from '../server/protocol-live';
import { createApi, type FetchLike } from '../src/account/api';
import { isDeepStrictEqual } from 'node:util';
import { changedFields, diffLists, GEOMETRY } from '../src/collab/livediff';
import { sanitizeElements } from '../src/core/serialize';
import type { PathElement, ShapeElement, TextElement, WBElement } from '../src/core/types';
import { FakeServer, openLive, settle, VirtualClock, type LiveTestClient } from './accounthelpers';
import { STYLE } from './helpers';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface NetItem {
  readonly client: number;
  stage: 'request' | 'answer';
  readonly url: string;
  readonly init: RequestInit;
  res?: Response;
  resolve(res: Response): void;
  reject(err: unknown): void;
}

/** What one tab did itself: the only things it may ever send. */
interface Touched {
  readonly created: Set<string>;
  readonly deleted: Set<string>;
  readonly fields: Map<string, Set<string>>;
  reordered: boolean;
}

type Gesture = { kind: 'drag'; id: string; steps: number } | { kind: 'text'; id: string; steps: number } | null;

interface Tab {
  readonly n: number;
  c: LiveTestClient;
  readonly touched: Touched;
  gesture: Gesture;
  made: number;
}

const COLORS = ['#ff0000', '#00aa00', '#0000ff', '#888888', 'ink'];
const WORDS = ['x', 'hello', 'f(x)', 'note', 'ab', 'quite a long line'];

/** What a local edit changed, by the group rule of protocol-live.ts (the sender sends those). */
function changed(t: Touched, before: WBElement, after: WBElement): void {
  const f = changedFields(before, after);
  if (f === 'type') t.created.add(after.id);
  else if (f) {
    field(t, after.id, f);
    // Typing changes w / h with the text; a later edit can take the text back
    // and leave only the size changed, which goes out with all of the geometry.
    // Points of another number take widths away, somebody else's too.
    if (f.has('points')) field(t, after.id, ['widths']);
    if (f.has('text') && (before.w !== after.w || before.h !== after.h)) field(t, after.id, GEOMETRY.filter((k) => k in after));
  }
}

function field(t: Touched, id: string, fields: Iterable<string>): void {
  const f = t.fields.get(id) ?? new Set<string>();
  for (const k of fields) f.add(k);
  t.fields.set(id, f);
}

class Sim {
  readonly server = new FakeServer();
  readonly clock = new VirtualClock();
  readonly items: NetItem[] = [];
  readonly tabs: Tab[] = [];
  readonly problems: string[] = [];
  readonly stats = { batches: 0, resyncs: 0, restarts: 0, lost: 0 };
  auto = true;
  /** Chance that a delivered request or its answer is lost. */
  loss = 0.04;

  constructor(readonly random: () => number) {
    this.server.addBoard({ id: 'b1', shared: true, data: { document: { elements: [] }, prefs: {}, theme: 'light' } });
    this.server.holdStreams = true;
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.random() * list.length)];
  }

  fetchFor(n: number): FetchLike {
    return (url, init = {}) => {
      if (init.method === 'POST' && url.includes('/live/ops')) this.check(n, JSON.parse(init.body as string) as LiveBatch);
      if (url.endsWith('/api/boards/b1') && (init.method ?? 'GET') === 'GET' && this.tabs.length > n) this.stats.resyncs++;
      return new Promise<Response>((resolve, reject) => {
        const signal = init.signal;
        if (signal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        const item: NetItem = { client: n, stage: 'request', url, init, resolve, reject };
        signal?.addEventListener(
          'abort',
          () => {
            const i = this.items.indexOf(item);
            if (i >= 0) this.items.splice(i, 1);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
        if (this.auto) void this.deliver(item, false);
        else this.items.push(item);
      });
    };
  }

  async deliver(item: NetItem, lossy: boolean): Promise<void> {
    const i = this.items.indexOf(item);
    if (i >= 0) this.items.splice(i, 1);
    if (item.stage === 'request') {
      if (lossy && this.random() < this.loss) {
        this.stats.lost++;
        item.reject(new TypeError('fetch failed'));
        return;
      }
      if (item.init.signal?.aborted) return;
      const res = await this.server.request(item.url, item.init);
      item.res = res;
      item.stage = 'answer';
      if (this.auto) item.resolve(res);
      else this.items.push(item);
      return;
    }
    if (lossy && this.random() < this.loss) {
      this.stats.lost++;
      void item.res!.body?.cancel().catch(() => undefined);
      item.reject(new TypeError('fetch failed'));
      return;
    }
    item.resolve(item.res!);
  }

  async addTab(): Promise<Tab> {
    const n = this.tabs.length;
    const api = createApi({ fetch: this.fetchFor(n), base: 'http://host/sub/index.html' });
    let ids = 0;
    const c = await openLive('b1', {
      api,
      clock: this.clock,
      peer: `tab${n}`,
      newId: () => `t${n}x${++ids}`,
      random: this.random,
      delay: () => 20 + Math.floor(this.random() * 60),
    });
    const tab: Tab = { n, c, touched: { created: new Set(), deleted: new Set(), fields: new Map(), reordered: false }, gesture: null, made: 0 };
    this.tabs.push(tab);
    return tab;
  }

  /** Every posted batch: an op for something this tab did not change is a bug. */
  check(n: number, batch: LiveBatch): void {
    this.stats.batches++;
    const t = this.tabs[n]?.touched;
    if (!t) return;
    for (const op of batch.ops) {
      const bad = this.badOp(t, op);
      if (bad) this.problems.push(`tab${n} sent ${JSON.stringify(op).slice(0, 200)}: ${bad}`);
    }
  }

  badOp(t: Touched, op: LiveOp): string | null {
    switch (op.t) {
      case 'put':
      case 'del': {
        const id = op.t === 'put' ? (op.el['id'] as string) : op.id;
        return t.created.has(id) || t.deleted.has(id) ? null : 'never created or deleted it';
      }
      case 'move':
        return t.reordered ? null : 'never reordered anything';
      case 'set': {
        const mine = t.fields.get(op.id);
        if (!mine) return 'never changed it';
        for (const k of Object.keys(op.props)) {
          if (k === 'style') {
            for (const sk of Object.keys(op.props.style as object)) if (!mine.has(`style.${sk}`)) return `never changed style.${sk}`;
          } else if (!mine.has(k)) return `never changed ${k}`;
        }
        for (const k of op.unset ?? []) if (!mine.has(k)) return `never removed ${k}`;
        return null;
      }
    }
  }

  widths(n: number): number[] {
    return Array.from({ length: n }, () => Math.round(this.random() * 300 + 20) / 100);
  }

  // ---- local edits

  edit(tab: Tab): void {
    const s = tab.c.store;
    const t = tab.touched;
    if (tab.gesture) return this.continueGesture(tab);
    const els = s.elements;
    const r = this.random();
    const some = (): WBElement | undefined => (els.length > 0 ? this.pick(els) : undefined);
    if (r < 0.2 || els.length === 0) {
      const id = `c${tab.n}-${++tab.made}`;
      const x = Math.round(this.random() * 500);
      const kind = this.random();
      let el: WBElement;
      if (kind < 0.4) el = { id, type: 'rect', x, y: 10, w: 40, h: 30, rotation: 0, style: STYLE, text: '' } satisfies ShapeElement;
      else if (kind < 0.7) el = { id, type: 'text', x, y: 50, w: 20, h: 20, rotation: 0, style: STYLE, text: 'ab' } satisfies TextElement;
      else
        el = {
          ...({ id, type: 'path', x, y: 90, w: 10, h: 10, rotation: 0, style: STYLE, points: [0, 0, 5, 5, 10, 10], highlighter: false } satisfies PathElement),
          ...(this.random() < 0.5 ? { widths: this.widths(3) } : {}),
        };
      s.addElements([el]);
      s.commit();
      t.created.add(id);
      return;
    }
    const el = some()!;
    if (r < 0.35) {
      const next = { ...el, x: el.x + Math.round(this.random() * 40 - 20), y: el.y + 1 } as WBElement;
      s.updateElements([next]);
      s.commit();
      changed(t, el, next);
    } else if (r < 0.47) {
      const stroke = this.pick(COLORS) as ShapeElement['style']['stroke'];
      const keys = this.random() < 0.5 ? ['stroke'] : ['stroke', 'strokeWidth'];
      const style = { ...el.style, stroke, ...(keys.length > 1 ? { strokeWidth: 1 + Math.floor(this.random() * 6) } : {}) };
      const next = { ...el, style } as WBElement;
      s.updateElements([next]);
      s.commit();
      changed(t, el, next);
    } else if (r < 0.57) {
      if (el.type === 'path') {
        // Other widths, none, or a stroke of another number of points (with or without widths).
        const { widths: _old, ...rest } = el;
        const n = this.random() < 0.5 ? el.points.length / 2 : 2 + Math.floor(this.random() * 3);
        const points = n * 2 === el.points.length ? el.points : Array.from({ length: n * 2 }, (_, i) => i);
        const next: PathElement = { ...rest, points, ...(this.random() < 0.7 ? { widths: this.widths(n) } : {}) };
        s.updateElements([next]);
        s.commit();
        changed(t, el, next);
        return;
      }
      if (el.type !== 'text' && el.type !== 'rect') return;
      const value = this.pick(WORDS);
      const next = { ...el, text: value, w: value.length * 10 + 5 } as WBElement;
      s.updateElements([next]);
      s.commit();
      changed(t, el, next);
    } else if (r < 0.65) {
      const from = els.indexOf(el);
      const to = Math.floor(this.random() * els.length);
      if (from === to) return;
      const next = els.slice();
      next.splice(from, 1);
      next.splice(to, 0, el);
      s.setElements(next);
      s.commit();
      t.reordered = true;
    } else if (r < 0.73) {
      s.removeElements([el.id]);
      s.commit();
      t.deleted.add(el.id);
    } else if (r < 0.81) {
      s.undo();
    } else if (r < 0.86) {
      s.redo();
    } else if (r < 0.94) {
      tab.gesture = { kind: 'drag', id: el.id, steps: 1 + Math.floor(this.random() * 4) };
      s.setSelection([el.id]);
    } else if (el.type === 'text' || el.type === 'rect') {
      tab.gesture = { kind: 'text', id: el.id, steps: 1 + Math.floor(this.random() * 4) };
      s.setEditing(el.id);
    }
  }

  continueGesture(tab: Tab): void {
    const g = tab.gesture!;
    const s = tab.c.store;
    const el = s.elements.find((e) => e.id === g.id);
    if (!el || g.steps <= 0) return this.endGesture(tab, this.random() < 0.8);
    g.steps--;
    if (g.kind === 'drag') {
      const next = { ...el, x: el.x + 3, y: el.y + 2 } as WBElement;
      s.updateElements([next]);
      changed(tab.touched, el, next);
    } else {
      const value = `${(el as TextElement).text}k`;
      const next = { ...el, text: value, w: value.length * 10 } as WBElement;
      s.updateElements([next]);
      changed(tab.touched, el, next);
    }
  }

  endGesture(tab: Tab, commit: boolean): void {
    const s = tab.c.store;
    if (commit) s.commit();
    else s.rollback();
    if (tab.gesture?.kind === 'text') s.setEditing(null);
    s.setSelection([]);
    tab.gesture = null;
  }

  // ---- the scheduler

  async step(): Promise<void> {
    const r = this.random();
    const streams = this.server.open('b1').filter((st) => st.pending.length > 0);
    if (r < 0.22) this.edit(this.pick(this.tabs));
    else if (r < 0.62 && this.items.length > 0) await this.deliver(this.pick(this.items), true);
    else if (r < 0.9 && streams.length > 0) this.pick(streams).deliver(1 + Math.floor(this.random() * 3));
    else if (r < 0.96) {
      const at = this.clock.nextAt;
      if (at !== null) await this.clock.fireNext();
    } else if (r < 0.975) {
      const open = this.server.open('b1');
      if (open.length > 0) this.pick(open).error();
    } else if (r < 0.985 && !this.server.liveAutoSave) this.server.saveRoom('b1');
    else if (r < 0.99) {
      this.stats.restarts++;
      this.server.restartRoom('b1', this.pick(['continue', 'new-epoch', 'lose'] as const));
    }
    await settle(1);
  }

  /** Ends every gesture and lets everything settle, without losses. */
  async quiesce(): Promise<boolean> {
    for (const tab of this.tabs) if (tab.gesture) this.endGesture(tab, true);
    for (let round = 0; round < 3000; round++) {
      let moved = false;
      while (this.items.length > 0) {
        moved = true;
        await this.deliver(this.items[0], false);
      }
      for (const st of this.server.open('b1')) if (st.deliver() > 0) moved = true;
      await settle(2);
      if (moved || this.items.length > 0) continue;
      // The room saves what it has not stored yet (only then: saving again would never let the timers run).
      const board = this.server.boards.get('b1')!;
      if (!this.server.liveAutoSave && board.room && board.seq > board.savedSeq) {
        this.server.saveRoom('b1');
        if (this.server.open('b1').some((st) => st.pending.length > 0)) continue;
      }
      if (this.clock.nextAt === null) return true;
      await this.clock.fireNext();
    }
    return false;
  }

  async run(steps: number): Promise<void> {
    this.auto = false;
    for (let i = 0; i < steps; i++) await this.step();
  }

  /** What differs between the room and the tabs (empty when they agree). */
  differences(): string[] {
    const room = sanitizeElements(this.server.roomElements('b1'));
    const out: string[] = [];
    for (const tab of this.tabs) {
      const mine = tab.c.store.elements;
      if (!isDeepStrictEqual(mine, room)) {
        const a = mine.map((e) => e.id).join(',');
        const b = room.map((e) => e.id).join(',');
        if (a !== b) out.push(`tab${tab.n} order ${a} vs room ${b}`);
        else {
          const i = mine.findIndex((e, k) => !isDeepStrictEqual(e, room[k]));
          out.push(`tab${tab.n} element ${JSON.stringify(mine[i])} vs room ${JSON.stringify(room[i])}`);
        }
      }
      if (tab.c.sync.unsaved) out.push(`tab${tab.n} still unsaved (${tab.c.sync.status})`);
      if (tab.c.sync.status !== 'saved') out.push(`tab${tab.n} status ${tab.c.sync.status}: ${tab.c.sync.message}`);
    }
    return out;
  }

  /** Where everything stands (for a failure message). */
  describe(): string {
    const tabs = this.tabs.map((t) => {
      const x = t.c.sync as unknown as { base: WBElement[]; inflight: unknown };
      const d = diffLists(x.base, t.c.store.elements);
      const diff = `dels ${[...d.dels]} news ${[...d.news]} fields ${JSON.stringify([...d.fields].map(([k, v]) => [k, [...v]]))} moved ${[...d.moved]} replace ${[...d.replace]}`;
      return `tab${t.n} ${t.c.sync.status} live=${t.c.sync.live} ${JSON.stringify(t.c.sync.position)} ${t.c.sync.message} inflight=${JSON.stringify(x.inflight)} diff: ${diff} store ${t.c.store.elements.map((e) => e.id)} base ${x.base.map((e) => e.id)}`;
    });
    const room = this.server.boards.get('b1')!;
    return `${tabs.join('; ')}; room ${room.epoch}/${room.seq} saved ${room.savedSeq}; streams ${this.server.open('b1').length}; items ${this.items.length}; timers ${this.clock.pending}`;
  }

  dispose(): void {
    for (const tab of this.tabs) tab.c.sync.dispose();
  }
}

async function simulate(seed: number, steps = 160): Promise<{ sim: Sim; quiet: boolean }> {
  const random = rng(seed);
  const sim = new Sim(random);
  sim.server.liveAutoSave = random() < 0.6;
  sim.server.liveLogLimit = random() < 0.3 ? 3 : 1000;
  const tabs = 2 + Math.floor(random() * 2);
  for (let i = 0; i < tabs; i++) await sim.addTab();
  await settle();
  // Let the streams come up before the chaos starts.
  for (const st of sim.server.open('b1')) st.deliver();
  await settle();
  await sim.run(steps);
  const quiet = await sim.quiesce();
  return { sim, quiet };
}

const SEEDS = Number(process.env.LIVESYNC_SEEDS ?? 300);
/** Longer runs (and a first seed) for soaking by hand: LIVESYNC_STEPS=600 LIVESYNC_FIRST=5000. */
const STEPS = Number(process.env.LIVESYNC_STEPS ?? 160);
const FIRST = Number(process.env.LIVESYNC_FIRST ?? 1);

describe('LiveSync convergence', () => {
  it(`converges for ${SEEDS} seeds`, { timeout: 120_000 }, async () => {
    const failed: string[] = [];
    const totals = { batches: 0, resyncs: 0, restarts: 0, lost: 0 };
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      const { sim, quiet } = await simulate(seed, STEPS);
      const diff = quiet ? sim.differences() : [`never went quiet: ${sim.describe()}`];
      const problems = [...sim.problems, ...diff];
      if (problems.length > 0) failed.push(`seed ${seed}: ${problems.slice(0, 3).join(' | ')}`);
      for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += sim.stats[k];
      sim.dispose();
    }
    expect(failed).toEqual([]);
    // The runs exercised what they are meant to.
    expect(totals.batches).toBeGreaterThan(SEEDS * 5);
    expect(totals.restarts).toBeGreaterThan(SEEDS / 3);
    expect(totals.lost).toBeGreaterThan(SEEDS / 2);
  });
});
