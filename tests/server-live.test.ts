/**
 * Live rooms over real HTTP (server/live.ts, contract: protocol-live.ts):
 * event streams read by a small SSE client, posts through the harness'
 * clients, the hub tuned to short timings for each test.
 */
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { boardKey, openBoard } from '../server/access.ts';
import { assetStored, createHub, OPEN_MARK, type LiveTuning } from '../server/live.ts';
import { applyOps, docElements, emptyDoc, type LiveDoc } from '../server/liveops.ts';
import { LINK_HEADER } from '../server/protocol.ts';
import { LIVE_KEY_HEADER, type LiveOp } from '../server/protocol-live.ts';
import { sanitizeDocument } from '../src/core/serialize';
import { rect } from './helpers';
import {
  addMember,
  addOrgMember,
  Client,
  code,
  createOrg,
  linkClient,
  moveToOrg,
  onCleanup,
  signedIn,
  start,
  tokenClient,
  type Harness,
  type Reply,
} from './serverhelpers';

// ---- a small text/event-stream client

class Sse {
  readonly events: any[] = [];
  pings = 0;
  status = 0;
  body: any = null;
  ended = false;
  res: IncomingMessage | null = null;
  req: ClientRequest | null = null;
  private cursor = 0;
  private wake: (() => void)[] = [];
  private finished!: () => void;
  readonly closed = new Promise<void>((resolve) => (this.finished = resolve));

  push(block: string): void {
    let type = '';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) this.pings++;
      else if (line.startsWith('event: ')) type = line.slice(7);
      else if (line.startsWith('data: ')) data.push(line.slice(6));
    }
    if (data.length === 0) return;
    const event = JSON.parse(data.join('\n'));
    expect(event.type).toBe(type);
    this.events.push(event);
    this.notify();
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.finished();
    this.notify();
  }

  private notify(): void {
    for (const wake of this.wake.splice(0)) wake();
  }

  /** The next event (of `type`, skipping others) after the last one taken. */
  async next(type?: string, ms = 3000): Promise<any> {
    const until = Date.now() + ms;
    for (;;) {
      for (let i = this.cursor; i < this.events.length; i++) {
        if (type === undefined || this.events[i].type === type) {
          this.cursor = i + 1;
          return this.events[i];
        }
      }
      if (this.ended) throw new Error(`The stream ended while waiting for ${type ?? 'an event'}.`);
      const left = until - Date.now();
      if (left <= 0) throw new Error(`No ${type ?? 'event'} within ${ms} ms; got ${JSON.stringify(this.events.map((e) => e.type))}.`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Events of a type seen so far. */
  all(type: string): any[] {
    return this.events.filter((e) => e.type === type);
  }

  async ends(ms = 3000): Promise<void> {
    await Promise.race([this.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('The stream did not end.')), ms))]);
  }

  close(): void {
    this.req?.destroy();
    this.finish();
  }
}

function credentials(client: Client): Record<string, string> {
  return {
    ...(client.cookie ? { cookie: client.cookie } : {}),
    ...(client.options.bearer ? { authorization: `Bearer ${client.options.bearer}` } : {}),
    ...(client.options.link ? { [LINK_HEADER]: client.options.link } : {}),
  };
}

/** Peer keys (hello.key) per '<board> <peer>', from the streams' hellos: sent with posts and reconnects. */
const keys = new Map<string, string>();
/** LIVE_KEY_HEADER for the key last seen for the peer (none when there is none, or for `null`). */
function keyHeader(boardId: string, peer: string, key?: string | null): Record<string, string> {
  const k = key === undefined ? keys.get(`${boardId} ${peer}`) : key;
  return k ? { [LIVE_KEY_HEADER]: k } : {};
}

/**
 * `key`: the peer key to present; by default the one this file last saw for
 * the peer (so reconnecting the same peer takes it back), null for none.
 */
function connect(client: Client, boardId: string, peer: string, at?: { epoch: string; seq: number }, key?: string | null): Promise<Sse> {
  const query = new URLSearchParams({ peer, ...(at ? { epoch: at.epoch, seq: String(at.seq) } : {}) });
  const sse = new Sse();
  onCleanup(async () => sse.close());
  return new Promise((resolve, reject) => {
    const req = request(
      `${client.server.base}/api/boards/${boardId}/live?${query}`,
      { headers: { accept: 'text/event-stream', ...credentials(client), ...keyHeader(boardId, peer, key) } },
      (res) => {
        sse.status = res.statusCode ?? 0;
        sse.res = res;
        res.setEncoding('utf8');
        if (sse.status !== 200) {
          let text = '';
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => {
            sse.body = text ? JSON.parse(text) : null;
            sse.finish();
            resolve(sse);
          });
          return;
        }
        expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
        let buffer = '';
        res.on('data', (chunk: string) => {
          buffer += chunk;
          for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            sse.push(block);
            const first = sse.events[0];
            if (sse.events.length === 1 && first.type === 'hello') keys.set(`${boardId} ${peer}`, first.key);
          }
        });
        res.on('end', () => sse.finish());
        res.on('close', () => sse.finish());
        res.on('error', () => sse.finish());
        resolve(sse);
      },
    );
    sse.req = req;
    req.on('error', (err) => {
      if (sse.status === 0) reject(err);
      sse.finish();
    });
    req.end();
  });
}

/** A stream that must open: its hello. */
async function joined(
  client: Client,
  boardId: string,
  peer: string,
  at?: { epoch: string; seq: number },
  key?: string | null,
): Promise<{ sse: Sse; hello: any }> {
  const sse = await connect(client, boardId, peer, at, key);
  expect(sse.status, JSON.stringify(sse.body)).toBe(200);
  const hello = await sse.next();
  expect(hello.type).toBe('hello');
  return { sse, hello };
}

// ---- helpers

const FAST: Partial<LiveTuning> = { saveDelayMs: 60, saveMaxDelayMs: 300, saveRetryMs: 100, idleMs: 60_000, pingMs: 60_000 };

/** The running server's hub, replaced by one with short timings (again after every restart). */
function tune(server: Harness, tuning: Partial<LiveTuning> = {}): void {
  server.ctx.live.close();
  server.ctx.live = createHub(server.ctx, { ...FAST, ...tuning });
}

/** POST .../live/ops with the peer's key (or `key`: null for none). */
function sendOps(client: Client, boardId: string, body: Record<string, unknown>, key?: string | null): Promise<Reply> {
  return client.send('POST', `/api/boards/${boardId}/live/ops`, body, keyHeader(boardId, String(body['peer']), key));
}

function sendPresence(client: Client, boardId: string, body: Record<string, unknown>, key?: string | null): Promise<Reply> {
  return client.send('POST', `/api/boards/${boardId}/live/presence`, body, keyHeader(boardId, String(body['peer']), key));
}

let batchCount = 0;
function post(client: Client, boardId: string, peer: string, epoch: string, ops: LiveOp[], extra: Record<string, unknown> = {}): Promise<Reply> {
  return sendOps(client, boardId, { id: `b${++batchCount}`, peer, epoch, ops, ...extra });
}

const el = (id: string, x = 0): Record<string, unknown> => ({ ...rect(id, x) });
const put = (id: string, x = 0, after?: string | null): LiveOp =>
  after === undefined ? { t: 'put', el: el(id, x) } : { t: 'put', el: el(id, x), after };

function presence(client: Client, boardId: string, peer: string, cursor: [number, number] | null, selection: string[] = []): Promise<Reply> {
  return sendPresence(client, boardId, { peer, cursor, selection });
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('The condition never came true.');
    await wait(10);
  }
}

/** alice owns a board; bob edits it, carol views it. */
async function shared(server: Harness): Promise<{ alice: Client; bob: Client; carol: Client; id: string }> {
  const alice = await signedIn(server, 'alice');
  const bob = await signedIn(server, 'bob');
  const carol = await signedIn(server, 'carol');
  const id = await alice.board('Live');
  addMember(alice, id, bob, 'editor');
  addMember(alice, id, carol, 'viewer');
  return { alice, bob, carol, id };
}

function roomElements(server: Harness, id: string): any[] {
  const state = server.ctx.live.state(id);
  return ((state?.data as any)?.document?.elements ?? []) as any[];
}

/** What a client's shadow holds after the sequenced events of its stream (its own batches applied at their ack). */
function shadowOf(sse: Sse, own: Map<string, LiveOp[]>): LiveDoc {
  const doc = emptyDoc();
  for (const e of sse.events) {
    if (e.type === 'ops') applyOps(doc, e.ops);
    if (e.type === 'ack') applyOps(doc, own.get(e.batch) ?? []);
  }
  return doc;
}

const storedRow = (server: Harness, id: string) => server.ctx.db.board(id)!;

// ---- tests

describe('live rooms: order, acks and conflicts', () => {
  it('lets two editors and a viewer exchange operations in order, with acks to the sender', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, carol, id } = await shared(server);
    server.ctx.db.setDisplayName(alice.userId(), 'Alice A.');

    const a = await joined(alice, id, 'pa');
    expect(a.hello).toMatchObject({ resync: true, seq: 0, saved: 0, peers: [] });
    expect(a.hello.you).toMatchObject({ peer: 'pa', userId: alice.userId(), name: 'Alice A.', avatar: 0, canEdit: true });
    expect(a.hello.you.color).toMatch(/^#[0-9a-f]{6}$/i);
    const epoch = a.hello.epoch as string;
    expect(epoch).toBe(storedRow(server, id).live_epoch);

    const b = await joined(bob, id, 'pb');
    expect(b.hello.peers.map((p: any) => p.peer)).toEqual(['pa']);
    expect(b.hello.you).toMatchObject({ name: 'bob', canEdit: true });
    expect(b.hello.you.color).not.toBe(a.hello.you.color);
    const c = await joined(carol, id, 'pc');
    expect(c.hello.you).toMatchObject({ name: 'carol', canEdit: false });
    expect((await a.sse.next('join')).peer.peer).toBe('pb');
    expect((await a.sse.next('join')).peer).toMatchObject({ peer: 'pc', canEdit: false });
    expect(server.ctx.live.connections(id)).toBe(3);
    expect(server.ctx.live.connections()).toBe(3);

    const first = await post(alice, id, 'pa', epoch, [put('r1', 1)]);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ seq: 1, missingAssets: [], ignored: [] });
    const second = await post(bob, id, 'pb', epoch, [{ t: 'set', id: 'r1', props: { x: 5 } }]);
    expect(second.body.seq).toBe(2);

    expect(await a.sse.next('ack')).toEqual({ type: 'ack', seq: 1, batch: expect.any(String), ignored: [] });
    expect(await a.sse.next('ops')).toEqual({ type: 'ops', seq: 2, from: 'pb', ops: [{ t: 'set', id: 'r1', props: { x: 5 } }] });
    expect(await b.sse.next('ops')).toMatchObject({ seq: 1, from: 'pa', ops: [{ t: 'put', el: { id: 'r1', x: 1 } }] });
    expect(await b.sse.next('ack')).toMatchObject({ seq: 2 });
    expect((await c.sse.next('ops')).seq).toBe(1);
    expect((await c.sse.next('ops')).seq).toBe(2);
    // The viewer never gets an ack: it cannot post.
    expect(code(await post(carol, id, 'pc', epoch, [put('r2')]))).toEqual([403, 'read_only']);
    expect(roomElements(server, id)).toEqual([{ ...rect('r1', 5) }]);

    // Leaving is announced.
    b.sse.close();
    expect(await a.sse.next('leave')).toEqual({ type: 'leave', peer: 'pb' });
    await until(() => server.ctx.live.connections(id) === 2);
  });

  it('lets a delete win: later sets and moves of the element are ignored and reported', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const epoch = a.hello.epoch;
    await post(alice, id, 'pa', epoch, [put('r1'), put('r2')]);
    await post(bob, id, 'pb', epoch, [{ t: 'del', id: 'r1' }]);
    const late = await post(alice, id, 'pa', epoch, [
      { t: 'set', id: 'r1', props: { x: 9 } },
      { t: 'move', id: 'r1', after: null },
      { t: 'set', id: 'r2', props: { x: 3 } },
    ]);
    expect(late.body).toEqual({ seq: 3, missingAssets: [], ignored: ['r1', 'r1'] });
    await a.sse.next('ack');
    await a.sse.next('ops');
    expect(await a.sse.next('ack')).toMatchObject({ seq: 3, ignored: ['r1', 'r1'] });
    // The others get the batch as it was; they reach the same result from it.
    expect((await b.sse.next('ops')).seq).toBe(1);
    expect((await b.sse.next('ack')).seq).toBe(2);
    expect((await b.sse.next('ops')).ops).toHaveLength(3);
    expect(roomElements(server, id)).toEqual([rect('r2', 3)]);
  });

  it('gives concurrent inserts one order that every client reaches from its stream', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const epoch = a.hello.epoch;
    const own = new Map<string, LiveOp[]>();
    const send = async (client: Client, peer: string, ops: LiveOp[]): Promise<void> => {
      const batchId = `c${++batchCount}`;
      own.set(batchId, ops);
      const reply = await sendOps(client, id, { id: batchId, peer, epoch, ops });
      expect(reply.status).toBe(200);
    };
    await send(alice, 'pa', [put('base')]);
    // Both insert above 'base' at once, then both move things around.
    await Promise.all([
      send(alice, 'pa', [put('p1', 0, 'base'), put('p3', 0, null)]),
      send(bob, 'pb', [put('p2', 0, 'base'), { t: 'move', id: 'base' }]),
    ]);
    await Promise.all([send(alice, 'pa', [{ t: 'move', id: 'p2', after: null }]), send(bob, 'pb', [{ t: 'move', id: 'p1', after: 'p3' }])]);
    await until(() => a.sse.events.filter((e) => e.type === 'ops' || e.type === 'ack').length === 5);
    await until(() => b.sse.events.filter((e) => e.type === 'ops' || e.type === 'ack').length === 5);
    const seqs = a.sse.events.filter((e) => e.type === 'ops' || e.type === 'ack').map((e) => e.seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    const server_ = roomElements(server, id).map((e) => e.id);
    expect(docElements(shadowOf(a.sse, own)).map((e) => e['id'])).toEqual(server_);
    expect(docElements(shadowOf(b.sse, own)).map((e) => e['id'])).toEqual(server_);
    expect(new Set(server_)).toEqual(new Set(['base', 'p1', 'p2', 'p3']));
  });

  it('answers a retried batch id with the first answer and applies it once', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const batch = { id: 'same-batch', peer: 'pa', epoch: a.hello.epoch, ops: [put('r1')], assetIds: ['nofile'] };
    const once = await sendOps(alice, id, batch);
    const again = await sendOps(alice, id, { ...batch, ops: [put('r9')] });
    expect(once.body).toEqual({ seq: 1, missingAssets: ['nofile'], ignored: [] });
    expect(again.body).toEqual(once.body);
    await post(bob, id, 'pb', a.hello.epoch, [put('r2')]);
    expect((await a.sse.next('ack')).seq).toBe(1);
    expect((await a.sse.next('ops')).seq).toBe(2);
    expect(a.sse.all('ack')).toHaveLength(1);
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['r1', 'r2']);
    // Another peer may use the same batch id: it is its own batch.
    expect((await sendOps(bob, id, { ...batch, peer: 'pb' })).body.seq).toBe(3);
  });

  it('refuses posts from a viewer, for a peer the caller does not hold, and of another epoch', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, carol, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await joined(carol, id, 'pc');
    const epoch = a.hello.epoch;
    expect(code(await post(carol, id, 'pc', epoch, [put('r1')]))).toEqual([403, 'read_only']);
    expect(code(await post(alice, id, 'nobody', epoch, [put('r1')]))).toEqual([409, 'unknown_peer']);
    // bob may edit, but 'pa' is alice's stream.
    expect(code(await post(bob, id, 'pa', epoch, [put('r1')]))).toEqual([409, 'unknown_peer']);
    expect(code(await post(alice, id, 'pa', 'another-epoch', [put('r1')]))).toEqual([409, 'stale_epoch']);
    expect(code(await post(alice, id, 'pa', epoch, [{ t: 'nope' } as never]))).toEqual([400, 'invalid']);
    expect(code(await sendOps(alice, id, { peer: 'pa', epoch, ops: [] }))).toEqual([400, 'invalid']);
    // Unknown board, and a stranger: 404 like any board they cannot open.
    const dave = await signedIn(server, 'dave');
    expect(code(await post(dave, id, 'pa', epoch, [put('r1')]))).toEqual([404, 'not_found']);
    expect((await connect(dave, id, 'pd')).status).toBe(404);
    expect((await connect(new Client(server), id, 'px')).status).toBe(401);
    expect(code(await post(alice, 'nosuchboard', 'pa', epoch, []))).toEqual([404, 'not_found']);
    // A read token streams as a viewer and cannot post at all.
    const reader = tokenClient(alice, 'read');
    const r = await joined(reader.client, id, 'pr');
    expect(r.hello.you).toMatchObject({ name: 'alice', canEdit: false });
    expect(code(await post(reader.client, id, 'pr', epoch, [put('r1')]))).toEqual([403, 'token_not_allowed']);
    // A write token posts for its own stream.
    const writer = tokenClient(alice, 'write');
    await joined(writer.client, id, 'pw');
    expect((await post(writer.client, id, 'pw', epoch, [put('r1')])).status).toBe(200);
    // ... but not for alice's session stream (another principal).
    expect(code(await post(writer.client, id, 'pa', epoch, [put('r2')]))).toEqual([409, 'unknown_peer']);
    // Bad peer ids, and the server's own prefix, are refused.
    expect((await connect(alice, id, 'bad peer')).status).toBe(400);
    expect((await connect(alice, id, 'mcp-x')).status).toBe(400);
  });

  it('binds a peer id to its principal: another gets 409 peer_taken, the same one replaces its stream', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const taken = await connect(bob, id, 'pa');
    expect([taken.status, taken.body.error.code]).toEqual([409, 'peer_taken']);
    const again = await joined(alice, id, 'pa', { epoch: a.hello.epoch, seq: 0 });
    expect(again.hello.resync).toBe(false);
    expect(await a.sse.next('bye')).toEqual({ type: 'bye' });
    await a.sse.ends();
    // The others see the peer again (same id, no 'leave').
    expect((await b.sse.next('join')).peer).toMatchObject({ peer: 'pa', color: a.hello.you.color });
    expect(b.sse.all('leave')).toEqual([]);
    expect(server.ctx.live.connections(id)).toBe(2);
    expect((await post(alice, id, 'pa', a.hello.epoch, [put('r1')])).status).toBe(200);
    expect((await again.sse.next('ack')).seq).toBe(1);
  });

  it('a second guest on the same link cannot replace, or post presence or ops as, another guest’s peer', async () => {
    const server = await start();
    tune(server);
    const alice = await signedIn(server, 'alice');
    const id = await alice.board('Live');
    const link = linkClient(alice, id, 'editor');
    // Two people with the same link: one principal to the server, two browsers.
    const victim = link.client;
    const thief = new Client(server, { link: link.token });
    const owner = await joined(alice, id, 'po');
    const v = await joined(victim, id, 'victim');
    const t = await joined(thief, id, 'thief');
    const epoch = v.hello.epoch as string;
    const key = v.hello.key as string;
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(t.hello.key).not.toBe(key);
    // The key goes to its own stream only: not in anyone's peers or join.
    expect(JSON.stringify([t.hello, owner.sse.events])).not.toContain(key);
    expect(t.hello.peers.map((p: any) => p.peer)).toContain('victim');

    // (1) Connecting with the victim's peer id, with no key or the thief's own: 409, and the victim keeps its stream.
    for (const wrong of [null, t.hello.key as string]) {
      const taken = await connect(thief, id, 'victim', { epoch, seq: 0 }, wrong);
      expect([taken.status, taken.body?.error?.code]).toEqual([409, 'peer_taken']);
    }
    // (2) Presence and (3) ops as the victim, without its key: refused, nothing relayed, nothing applied.
    expect(code(await sendPresence(thief, id, { peer: 'victim', cursor: [1, 2], selection: [] }, null))).toEqual([409, 'peer_taken']);
    expect(code(await sendPresence(thief, id, { peer: 'victim', cursor: [1, 2], selection: [] }, t.hello.key))).toEqual([409, 'peer_taken']);
    expect(code(await sendOps(thief, id, { id: 'evil', peer: 'victim', epoch, ops: [put('spray')] }, null))).toEqual([409, 'peer_taken']);
    expect(code(await sendOps(thief, id, { id: 'evil', peer: 'victim', epoch, ops: [put('spray')] }, t.hello.key))).toEqual([409, 'peer_taken']);
    await wait(150);
    expect(roomElements(server, id)).toEqual([]);
    expect(v.sse.all('bye')).toEqual([]);
    expect(v.sse.all('ack')).toEqual([]);
    expect(owner.sse.all('presence')).toEqual([]);
    expect(v.sse.ended).toBe(false);
    expect(server.ctx.live.connections(id)).toBe(3);

    // The thief's own peer works as usual; so does the victim's with its key.
    expect((await post(thief, id, 'thief', epoch, [put('mine')])).status).toBe(200);
    expect((await post(victim, id, 'victim', epoch, [put('theirs')])).status).toBe(200);
    expect((await presence(victim, id, 'victim', [3, 4])).status).toBe(204);
    expect((await owner.sse.next('presence')).peer).toBe('victim');
    expect((await v.sse.next('ack')).batch).toMatch(/^b\d+$/);

    // The victim reconnects with its key: it replaces its own stream and keeps the key.
    const back = await joined(victim, id, 'victim', { epoch, seq: 2 }, key);
    expect(back.hello.key).toBe(key);
    expect(await v.sse.next('bye')).toEqual({ type: 'bye' });
    // After its stream dropped (the server no longer holds it), it still takes its peer and key back.
    back.sse.close();
    await until(() => server.ctx.live.connections(id) === 2);
    // Meanwhile nobody else steps into it: not the other guest, with no key or its own.
    for (const wrong of [null, t.hello.key as string]) {
      const taken = await connect(thief, id, 'victim', { epoch, seq: 0 }, wrong);
      expect([taken.status, taken.body?.error?.code]).toEqual([409, 'peer_taken']);
    }
    expect(server.ctx.live.connections(id)).toBe(2);
    const later = await joined(victim, id, 'victim', { epoch, seq: 2 }, key);
    expect(later.hello.key).toBe(key);
    expect((await post(victim, id, 'victim', epoch, [put('again')])).status).toBe(200);
  });

  it('asks for the peer key of every principal, and gives a peer id nobody holds a new one', async () => {
    const server = await start();
    tune(server);
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    // The same signed-in person without the key (another tab that made up the same id) cannot take it.
    const tab = await connect(alice, id, 'pa', { epoch, seq: 0 }, null);
    expect([tab.status, tab.body.error.code]).toEqual([409, 'peer_taken']);
    expect(code(await sendOps(alice, id, { id: 'x1', peer: 'pa', epoch, ops: [put('r1')] }, null))).toEqual([409, 'peer_taken']);
    expect(code(await sendOps(alice, id, { id: 'x1', peer: 'pa', epoch, ops: [put('r1')] }, 'f'.repeat(32)))).toEqual([409, 'peer_taken']);
    expect((await sendOps(alice, id, { id: 'x1', peer: 'pa', epoch, ops: [put('r1')] })).status).toBe(200);
    // A free peer id with no key, or something that is no key, gets a fresh one.
    const fresh = await joined(alice, id, 'pz', undefined, null);
    const odd = await joined(alice, id, 'py', undefined, 'NOT A KEY');
    expect(new Set([a.hello.key, fresh.hello.key, odd.hello.key]).size).toBe(3);
    expect(odd.hello.key).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('live rooms: reconnecting and epochs', () => {
  it('replays what a client missed, its own batches as acks', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const epoch = a.hello.epoch;
    const mine = await sendOps(alice, id, { id: 'mine1', peer: 'pa', epoch, ops: [put('r1')] });
    expect(mine.body.seq).toBe(1);
    a.sse.close();
    await b.sse.next('leave');
    await post(bob, id, 'pb', epoch, [put('r2')]);
    const back = await joined(alice, id, 'pa', { epoch, seq: 0 });
    expect(back.hello).toMatchObject({ epoch, seq: 2, resync: false });
    expect(await back.sse.next()).toEqual({ type: 'ack', seq: 1, batch: 'mine1', ignored: [] });
    expect(await back.sse.next()).toMatchObject({ type: 'ops', seq: 2, from: 'pb' });
    // From where it stands now: nothing to replay.
    back.sse.close();
    const current = await joined(alice, id, 'pa', { epoch, seq: 2 });
    expect(current.hello.resync).toBe(false);
    await wait(50);
    // The room may say "saved" in that time (its own timer); no op or ack is replayed.
    expect(current.sse.events.filter((e: { type: string }) => e.type !== 'saved')).toHaveLength(1);
  });

  it('asks for a resync outside the replay window or in another epoch', async () => {
    const server = await start();
    tune(server, { logMaxEntries: 2 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    for (let i = 0; i < 4; i++) await post(alice, id, 'pa', epoch, [put(`r${i}`)]);
    expect((await joined(alice, id, 'p1', { epoch, seq: 0 })).hello.resync).toBe(true);
    expect((await joined(alice, id, 'p2', { epoch, seq: 1 })).hello.resync).toBe(true);
    const inside = await joined(alice, id, 'p3', { epoch, seq: 2 });
    expect(inside.hello.resync).toBe(false);
    expect((await inside.sse.next('ops')).seq).toBe(3);
    expect((await inside.sse.next('ops')).seq).toBe(4);
    expect((await joined(alice, id, 'p4', { epoch: 'something-else', seq: 4 })).hello.resync).toBe(true);
    expect((await joined(alice, id, 'p5')).hello.resync).toBe(true);
  });

  it('continues the epoch and sequence numbers when a room closes and opens again, and over a restart', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    await post(alice, id, 'pa', epoch, [put('r1')]);
    await post(alice, id, 'pa', epoch, [put('r2')]);
    // While open, the stored epoch is marked: it cannot vouch for what only the room holds.
    expect(storedRow(server, id).live_epoch).toBe(epoch + OPEN_MARK);
    a.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);
    expect(server.ctx.live.isOpen(id)).toBe(false);
    expect(storedRow(server, id)).toMatchObject({ live_epoch: epoch, live_seq: 2 });

    const reopened = await joined(bob, id, 'pb', { epoch, seq: 2 });
    expect(reopened.hello).toMatchObject({ epoch, seq: 2, saved: 2, resync: false });
    await post(bob, id, 'pb', epoch, [put('r3')]);
    expect((await reopened.sse.next('ack')).seq).toBe(3);

    // A restart saves the room, says 'bye' and ends the stream; nothing is lost.
    server.restart();
    expect(await reopened.sse.next('saved')).toEqual({ type: 'saved', seq: 3 });
    await reopened.sse.next('bye');
    await reopened.sse.ends();
    tune(server);
    expect(storedRow(server, id)).toMatchObject({ live_epoch: epoch, live_seq: 3 });
    const after = await joined(bob, id, 'pb', { epoch, seq: 3 });
    expect(after.hello).toMatchObject({ epoch, seq: 3, resync: false });
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['r1', 'r2', 'r3']);
  });

  it('starts a new epoch when the stored state may be behind what was relayed', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    await post(alice, id, 'pa', epoch, [put('r1')]);
    await post(alice, id, 'pa', epoch, [put('r2')]);
    a.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);

    // As a server that stopped without its final save leaves it: the mark, and an older seq.
    server.ctx.db.prepare('UPDATE boards SET live_epoch = ?, live_seq = 1 WHERE id = ?').run(epoch + OPEN_MARK, id);
    const lost = await joined(alice, id, 'pa', { epoch, seq: 2 });
    expect(lost.hello.resync).toBe(true);
    expect(lost.hello.epoch).not.toBe(epoch);
    expect(lost.hello.epoch).not.toContain('~');
    const second = lost.hello.epoch;
    // Everyone else is in the new epoch too: an old point means a resync.
    expect((await joined(bob, id, 'pb', { epoch, seq: 1 })).hello).toMatchObject({ epoch: second, resync: true });
    lost.sse.close();
    await until(() => server.ctx.live.connections(id) === 1);

    // A client that has seen more than the room holds: operations were lost; a new epoch, the others reconnect.
    const watcher = await joined(bob, id, 'pw', { epoch: second, seq: 1 });
    expect(watcher.hello.resync).toBe(false);
    const ahead = await joined(alice, id, 'pa', { epoch: second, seq: 7 });
    expect(ahead.hello.resync).toBe(true);
    expect(ahead.hello.epoch).not.toBe(second);
    await watcher.sse.next('bye');
    await watcher.sse.ends();
    expect(code(await post(bob, id, 'pw', second, [put('x')]))).toEqual([409, 'unknown_peer']);
  });
});

describe('live rooms: saving', () => {
  it('saves shortly after a change, reports it, and keeps the stored document readable by the client', async () => {
    const server = await start();
    tune(server);
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const id = await alice.board('Kept');
    // Saved whole while private: prefs, theme and the camera must survive the room.
    const original = {
      document: { elements: [rect('old', 1, 2)], camera: { x: 3, y: 4, z: 1.5 } },
      prefs: { stroke: '#ff0000' },
      theme: 'dark',
      extra: { kept: true },
    };
    expect((await alice.save(id, 0, original)).status).toBe(200);
    addMember(alice, id, bob, 'editor');
    const version = storedRow(server, id).version;

    const b = await joined(bob, id, 'pb', { epoch: storedRow(server, id).live_epoch!, seq: 0 });
    expect(b.hello.resync).toBe(false);
    await post(bob, id, 'pb', b.hello.epoch, [put('new', 5), { t: 'set', id: 'old', props: { style: { stroke: '#00ff00' } } }]);
    expect(await b.sse.next('saved')).toEqual({ type: 'saved', seq: 1 });
    const row = storedRow(server, id);
    expect(row.version).toBe(version + 1);
    expect(row.live_seq).toBe(1);

    // GET answers the open room; after it closes, the stored data, which the client's sanitiser reads.
    const fromRoom = await bob.get(`/api/boards/${id}`);
    expect(fromRoom.body.live).toEqual({ epoch: b.hello.epoch, seq: 1 });
    b.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);
    const stored = await bob.get(`/api/boards/${id}`);
    expect(stored.body.live).toEqual({ epoch: b.hello.epoch, seq: 1 });
    expect(stored.body.data).toEqual(fromRoom.body.data);
    const data = stored.body.data;
    expect(Object.keys(data)).toEqual(Object.keys(original));
    expect(data).toMatchObject({ prefs: original.prefs, theme: 'dark', extra: { kept: true } });
    expect(Object.keys(data.document)).toEqual(['elements', 'camera']);
    const doc = sanitizeDocument(data.document);
    expect(doc.camera).toEqual({ x: 3, y: 4, z: 1.5 });
    expect(doc.elements.map((e) => e.id)).toEqual(['old', 'new']);
    expect(doc.elements[0]!.style.stroke).toBe('#00ff00');
    expect(doc.elements[0]!.style.fill).toBe('transparent');
    expect(doc.elements[1]).toEqual(rect('new', 5));
    expect(stored.body.meta.version).toBe(storedRow(server, id).version);
  });

  it('saves at the latest saveMaxDelayMs after the first change, however busy the board is', async () => {
    const server = await start();
    tune(server, { saveDelayMs: 300, saveMaxDelayMs: 450 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const began = Date.now();
    let savedAt = 0;
    for (let i = 0; i < 12 && savedAt === 0; i++) {
      await post(alice, id, 'pa', a.hello.epoch, [put(`r${i}`)]);
      if (a.sse.all('saved').length > 0) savedAt = Date.now();
      await wait(100);
    }
    expect(savedAt).toBeGreaterThan(0);
    expect(savedAt - began).toBeLessThan(1100);
  });

  it('ends the room when the board was written without it', async () => {
    const server = await start();
    tune(server);
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    server.ctx.db.prepare('UPDATE boards SET version = version + 1 WHERE id = ?').run(id);
    await a.sse.next('bye');
    await a.sse.ends();
    expect(server.ctx.live.isOpen(id)).toBe(false);
    expect(a.sse.all('saved')).toEqual([]);
    const next = await joined(alice, id, 'pa', { epoch: a.hello.epoch, seq: 1 });
    expect(next.hello.resync).toBe(true);
    expect(next.hello.epoch).not.toBe(a.hello.epoch);
  });

  it('keeps a room whose save threw, and tries again', async () => {
    const server = await start();
    tune(server, { saveDelayMs: 10_000, saveMaxDelayMs: 10_000 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    a.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    const db = server.ctx.db;
    const saveRoom = db.saveRoom.bind(db);
    let failures = 1;
    db.saveRoom = (...args) => {
      if (failures-- > 0) throw new Error('disk full');
      return saveRoom(...args);
    };
    server.ctx.live.settle(id);
    expect(server.ctx.live.isOpen(id)).toBe(true);
    expect(server.logs.some((line) => line.includes('saving live board') && line.includes('disk full'))).toBe(true);
    await until(() => !server.ctx.live.isOpen(id));
    expect(storedRow(server, id)).toMatchObject({ live_epoch: a.hello.epoch, live_seq: 1 });
  });

  it('closes a room nobody is connected to after a while, saving it', async () => {
    const server = await start();
    tune(server, { idleMs: 100, saveDelayMs: 10_000, saveMaxDelayMs: 10_000 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    await wait(250);
    expect(server.ctx.live.isOpen(id)).toBe(true);
    a.sse.close();
    await until(() => !server.ctx.live.isOpen(id));
    expect(storedRow(server, id)).toMatchObject({ live_epoch: a.hello.epoch, live_seq: 1 });
  });
});

describe('live rooms: size and quota', () => {
  it('refuses a batch that makes the board too large or the owner exceed the quota, never one that shrinks it', async () => {
    const server = await start({ maxBoardBytes: 4000 });
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    const big = (elId: string, chars: number): LiveOp => ({ t: 'put', el: { ...rect(elId), text: 'x'.repeat(chars) } });

    expect(code(await post(bob, id, 'pa', epoch, [put('r0')]))).toEqual([409, 'unknown_peer']);
    expect(code(await post(alice, id, 'pa', epoch, [big('huge', 5000)]))).toEqual([413, 'too_large']);
    expect((await post(alice, id, 'pa', epoch, [big('t1', 1000), big('t2', 1000)])).body.seq).toBe(1);
    expect(code(await post(alice, id, 'pa', epoch, [big('t3', 2500)]))).toEqual([413, 'too_large']);
    // The whole batch is refused: a delete in it does not go through either.
    expect(code(await post(alice, id, 'pa', epoch, [{ t: 'del', id: 't1' }, big('t3', 3500)]))).toEqual([413, 'too_large']);
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['t1', 't2']);

    // The owner's quota, lowered below what the board already takes.
    await post(alice, id, 'pa', epoch, [put('small')]);
    await a.sse.next('saved');
    server.ctx.settings.update({ defaultQuotaBytes: 100 });
    expect(code(await post(alice, id, 'pa', epoch, [put('more')]))).toEqual([413, 'quota']);
    expect(code(await post(alice, id, 'pa', epoch, [{ t: 'set', id: 'small', props: { text: 'longer' } }]))).toEqual([413, 'quota']);
    // Shrinking (or not growing) always passes.
    expect((await post(alice, id, 'pa', epoch, [{ t: 'set', id: 't1', props: { text: 'short' } }])).status).toBe(200);
    expect((await post(alice, id, 'pa', epoch, [{ t: 'del', id: 't2' }, put('t2b')])).status).toBe(200);
    expect((await post(alice, id, 'pa', epoch, [{ t: 'move', id: 'small', after: null }])).status).toBe(200);
    expect((await post(alice, id, 'pa', epoch, [])).status).toBe(200);
    await until(() => a.sse.all('ack').length === 6);
    expect(a.sse.all('ack').map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    // Accepted state is always saved, even over the quota.
    await until(() => storedRow(server, id).live_seq === 6);
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['small', 't1', 't2b']);
  });

  it('limits ops posts per peer', async () => {
    const server = await start();
    tune(server, { opsPerSecond: 2 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    expect((await post(alice, id, 'pa', a.hello.epoch, [put('r1')])).status).toBe(200);
    expect((await post(alice, id, 'pa', a.hello.epoch, [put('r2')])).status).toBe(200);
    const third = await post(alice, id, 'pa', a.hello.epoch, [put('r3')]);
    expect(code(third)).toEqual([429, 'rate_limited']);
    expect(third.headers.get('retry-after')).toBe('1');
  });
});

describe('live rooms: streams', () => {
  it('caps streams per principal, per room and in all', async () => {
    const server = await start();
    tune(server, { maxStreamsPerPrincipal: 2, maxPeers: 3, maxStreams: 4 });
    const { alice, bob, carol, id } = await shared(server);
    const dave = await signedIn(server, 'dave');
    await joined(alice, id, 'a1');
    await joined(alice, id, 'a2');
    const third = await connect(alice, id, 'a3');
    expect([third.status, third.body.error.code]).toEqual([429, 'rate_limited']);
    // Replacing one's own stream does not count twice.
    await joined(alice, id, 'a2', { epoch: 'x', seq: 0 });
    await joined(bob, id, 'b1');
    const full = await connect(carol, id, 'c1');
    expect([full.status, full.body.error.code]).toEqual([429, 'rate_limited']);
    const own = await carol.board('Carol’s');
    addMember(carol, own, dave, 'editor');
    await joined(carol, own, 'c1');
    const over = await connect(dave, own, 'd1');
    expect([over.status, over.body.error.code]).toEqual([429, 'rate_limited']);
    expect(server.ctx.live.connections()).toBe(4);
  });

  it('relays presence lossily: the newest per peer, at most every presenceMs, never to its sender', async () => {
    const server = await start();
    tune(server, { presenceMs: 300 });
    const { alice, bob, carol, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const c = await joined(carol, id, 'pc');
    for (let i = 1; i <= 5; i++) expect((await presence(alice, id, 'pa', [i, i], ['r1'])).status).toBe(204);
    // A viewer has presence too.
    expect((await presence(carol, id, 'pc', null)).status).toBe(204);
    await until(() => b.sse.all('presence').some((p) => p.peer === 'pa' && p.cursor[0] === 5));
    const fromAlice = b.sse.all('presence').filter((p) => p.peer === 'pa');
    expect(fromAlice.length).toBeLessThan(5);
    expect(fromAlice.at(-1)).toEqual({ type: 'presence', peer: 'pa', cursor: [5, 5], selection: ['r1'] });
    await until(() => a.sse.all('presence').some((p) => p.peer === 'pc'));
    expect(a.sse.all('presence').filter((p) => p.peer === 'pa')).toEqual([]);
    expect(c.sse.all('presence').filter((p) => p.peer === 'pc')).toEqual([]);

    expect(code(await presence(alice, id, 'pb', [0, 0]))).toEqual([409, 'unknown_peer']);
    expect(code(await sendPresence(alice, id, { peer: 'pa', cursor: [0], selection: [] }))).toEqual([400, 'invalid']);
    expect(code(await sendPresence(alice, id, { peer: 'pa', cursor: null, selection: 'r1' }))).toEqual([
      400,
      'invalid',
    ]);
  });

  it('limits presence posts per peer', async () => {
    const server = await start();
    tune(server, { presencePerSecond: 3 });
    const { alice, id } = await shared(server);
    await joined(alice, id, 'pa');
    for (let i = 0; i < 3; i++) expect((await presence(alice, id, 'pa', [i, i])).status).toBe(204);
    expect(code(await presence(alice, id, 'pa', [9, 9]))).toEqual([429, 'rate_limited']);
  });

  it('sends pings', async () => {
    const server = await start();
    tune(server, { pingMs: 40 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await until(() => a.sse.pings >= 2);
  });

  it('cuts off a stream that cannot keep up with the operations (its backlog is not kept for a bye)', async () => {
    const server = await start();
    tune(server, { maxBacklogBytes: 256 * 1024, opsPerSecond: 1000 });
    const { alice, bob, id } = await shared(server);
    const slow = await joined(alice, id, 'pa');
    slow.sse.res!.pause();
    const b = await joined(bob, id, 'pb');
    const chunk = 'y'.repeat(512 * 1024);
    for (let i = 0; i < 80 && server.ctx.live.connections(id) === 2; i++) {
      expect((await post(bob, id, 'pb', b.hello.epoch, [{ t: 'put', el: { ...rect(`big${i}`), text: chunk } }])).status).toBe(200);
    }
    expect(server.ctx.live.connections(id)).toBe(1);
    expect((await b.sse.next('leave')).peer).toBe('pa');
    slow.sse.res!.resume();
    await slow.sse.ends(10_000);
    expect(slow.sse.all('bye')).toEqual([]);
  });

  it('tells the streams when the board is renamed', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const b = await joined(bob, id, 'pb');
    expect((await alice.send('PATCH', `/api/boards/${id}`, { name: 'New name' })).status).toBe(200);
    expect(await b.sse.next('meta')).toEqual({ type: 'meta', name: 'New name' });
  });

  it('lets link guests stream and edit as their link allows', async () => {
    const server = await start();
    tune(server);
    const { alice, id } = await shared(server);
    const editor = linkClient(alice, id, 'editor');
    const viewer = linkClient(alice, id, 'viewer');
    const a = await joined(alice, id, 'pa');
    const g = await joined(editor.client, id, 'pg');
    expect(g.hello.you).toEqual({ peer: 'pg', userId: '', name: 'Guest', avatar: 0, color: expect.any(String), canEdit: true });
    const v = await joined(viewer.client, id, 'pv');
    expect(v.hello.you).toMatchObject({ name: 'Guest', canEdit: false });
    expect((await post(editor.client, id, 'pg', g.hello.epoch, [put('r1')])).body.seq).toBe(1);
    expect((await a.sse.next('ops')).from).toBe('pg');
    expect(code(await post(viewer.client, id, 'pv', g.hello.epoch, [put('r2')]))).toEqual([403, 'read_only']);
    // Another link cannot use this guest's peer.
    expect(code(await post(viewer.client, id, 'pg', g.hello.epoch, [put('r2')]))).toEqual([403, 'read_only']);
    expect((await connect(viewer.client, id, 'pg')).status).toBe(409);
    // A deleted link loses its stream.
    server.ctx.db.prepare('DELETE FROM board_links WHERE id = ?').run(editor.linkId);
    server.ctx.live.revalidate({ boardId: id });
    expect(await g.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
    await g.sse.ends();
    expect(v.sse.ended).toBe(false);
  });

  it('reports missing files and sends asset when one arrives', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    expect((await alice.upload(id, 'have', new Uint8Array([1]))).status).toBe(204);
    const image = { id: 'img', type: 'image', x: 0, y: 0, w: 10, h: 10, rotation: 0, style: rect('x').style, assetId: 'pic' };
    const ack = await post(alice, id, 'pa', a.hello.epoch, [{ t: 'put', el: image }], { assetIds: ['pic', 'have', 'pic'] });
    expect(ack.body.missingAssets).toEqual(['pic']);
    expect((await alice.upload(id, 'pic', new Uint8Array([1, 2, 3]))).status).toBe(204);
    assetStored(server.ctx, id, 'pic'); // boards.ts putAsset makes this call once wired; one more is harmless
    expect(await b.sse.next('asset')).toEqual({ type: 'asset', id: 'pic' });
    // A file nothing references and nobody waits for: no event (counted once the second 'pic' event is in).
    await wait(50);
    const before = b.sse.all('asset').length;
    assetStored(server.ctx, id, 'unrelated');
    await wait(50);
    expect(b.sse.all('asset').length).toBe(before);
  });

  it('deletes only old files that nothing references, when the room closes with nobody connected', async () => {
    const server = await start();
    tune(server);
    const { alice, id } = await shared(server);
    for (const assetId of ['pic', 'oldjunk', 'newjunk']) expect((await alice.upload(id, assetId, new Uint8Array([7]))).status).toBe(204);
    server.ctx.db.prepare("UPDATE assets SET created_at = 0 WHERE board_id = ? AND id IN ('pic', 'oldjunk')").run(id);
    const a = await joined(alice, id, 'pa');
    const image = { ...rect('img'), type: 'image', assetId: 'pic' };
    await post(alice, id, 'pa', a.hello.epoch, [{ t: 'put', el: image }]);
    await a.sse.next('saved');
    expect(server.ctx.db.assets(id).map((x) => x.id).sort()).toEqual(['newjunk', 'oldjunk', 'pic']);
    a.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);
    expect(server.ctx.db.assets(id).map((x) => x.id).sort()).toEqual(['newjunk', 'pic']);
  });
});

describe('live rooms: access changes and the server side', () => {
  it('ends the streams of a removed member, a changed role, a banned user and a deleted token', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, carol, id } = await shared(server);
    const dave = await signedIn(server, 'dave');
    addMember(alice, id, dave, 'editor');
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const c = await joined(carol, id, 'pc');
    const d = await joined(dave, id, 'pd');
    const token = tokenClient(alice, 'write');
    const t = await joined(token.client, id, 'pt');

    server.ctx.db.prepare('DELETE FROM board_members WHERE board_id = ? AND user_id = ?').run(id, bob.userId());
    server.ctx.live.revalidate({ boardId: id });
    expect(await b.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
    await b.sse.ends();
    expect(code(await post(bob, id, 'pb', a.hello.epoch, [put('r1')]))).toEqual([404, 'not_found']);
    expect((await a.sse.next('leave')).peer).toBe('pb');

    server.ctx.db.prepare("UPDATE board_members SET role = 'editor' WHERE board_id = ? AND user_id = ?").run(id, carol.userId());
    server.ctx.live.revalidate({ boardId: id });
    expect(await c.sse.next('access')).toEqual({ type: 'access', change: 'role' });
    await c.sse.ends();
    expect((await joined(carol, id, 'pc')).hello.you.canEdit).toBe(true);

    const daveId = dave.userId();
    server.ctx.db.setStatus(daveId, 'banned', 'spam');
    server.ctx.live.revalidate({ userId: daveId });
    expect(await d.sse.next('access')).toEqual({ type: 'access', change: 'gone' });

    server.ctx.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(token.id);
    server.ctx.live.revalidate({ tokenHash: Buffer.alloc(32) });
    expect(t.sse.ended).toBe(false);
    server.ctx.live.revalidate('all');
    expect(await t.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
    // The owner's own stream was never touched.
    await wait(50);
    expect(a.sse.ended).toBe(false);
    expect(a.sse.all('access')).toEqual([]);
  });

  it('ends the streams of an organization board when its member leaves the organization', async () => {
    const server = await start();
    tune(server);
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const org = createOrg(alice);
    addOrgMember(alice, org, bob, 'member');
    const id = await alice.board('Org board');
    moveToOrg(alice, id, org);
    const b = await joined(bob, id, 'pb');
    expect(b.hello.you.canEdit).toBe(true);
    server.ctx.db.prepare('DELETE FROM org_members WHERE org_id = ? AND user_id = ?').run(org.id, bob.userId());
    server.ctx.live.revalidate({ orgId: org.id });
    expect(await b.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
  });

  it('closes the room of a deleted board without saving it', async () => {
    const server = await start();
    tune(server, { saveDelayMs: 10_000, saveMaxDelayMs: 10_000 });
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    expect((await alice.send('DELETE', `/api/boards/${id}`)).status).toBe(204);
    expect(await a.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
    expect(await b.sse.next('access')).toEqual({ type: 'access', change: 'gone' });
    await a.sse.ends();
    expect(server.ctx.live.isOpen(id)).toBe(false);
    await wait(50);
    expect(server.logs.filter((line) => line.includes('live'))).toEqual([]);
  });

  it('applies server-side batches (MCP) like any other, in the order and the log', async () => {
    const server = await start({ maxBoardBytes: 2000 });
    tune(server);
    const { alice, bob, carol, id } = await shared(server);
    const access = openBoard(server.ctx, alice.principal(), id)!;
    // apply opens the room.
    expect(server.ctx.live.apply(access, [put('m1')], 'mcp-tok1')).toBe(1);
    expect(server.ctx.live.isOpen(id)).toBe(true);
    const epoch = server.ctx.live.state(id)!.epoch;
    const b = await joined(bob, id, 'pb', { epoch, seq: 0 });
    expect(b.hello.resync).toBe(false);
    expect(await b.sse.next('ops')).toMatchObject({ seq: 1, from: 'mcp-tok1', ops: [{ t: 'put', el: { id: 'm1' } }] });
    expect(server.ctx.live.apply(access, [{ t: 'set', id: 'm1', props: { x: 4 } }], 'mcp-tok1')).toBe(2);
    expect(await b.sse.next('ops')).toMatchObject({ seq: 2, from: 'mcp-tok1' });
    expect(server.ctx.live.open(access)).toMatchObject({ epoch, seq: 2 });
    expect(roomElements(server, id)).toEqual([rect('m1', 4)]);
    // The same rules as posts.
    const viewer = openBoard(server.ctx, carol.principal(), id)!;
    expect(() => server.ctx.live.apply(viewer, [put('m2')], 'mcp-x')).toThrow(/look/);
    expect(() => server.ctx.live.apply(access, [{ t: 'put', el: { ...rect('m3'), text: 'z'.repeat(3000) } }], 'mcp-tok1')).toThrow(/too large/);
    expect(() => server.ctx.live.apply(access, [{ t: 'put', el: { type: 'rect' } } as never], 'mcp-tok1')).toThrow();
    await wait(20);
    expect(server.ctx.live.state(id)!.seq).toBe(2);
  });

  it('saves every room and says bye at shutdown', async () => {
    const server = await start();
    tune(server, { saveDelayMs: 10_000, saveMaxDelayMs: 10_000 });
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    server.ctx.live.close();
    expect(await a.sse.next('saved')).toEqual({ type: 'saved', seq: 1 });
    await a.sse.next('bye');
    await b.sse.next('bye');
    await Promise.all([a.sse.ends(), b.sse.ends()]);
    expect(storedRow(server, id)).toMatchObject({ live_epoch: a.hello.epoch, live_seq: 1 });
    expect(server.ctx.live.isOpen(id)).toBe(false);
    expect(server.ctx.live.connections()).toBe(0);
  });

  it('opens a room for a legacy board only after its owner gives it a board key', async () => {
    const server = await start();
    tune(server);
    const alice = await signedIn(server, 'alice');
    const id = await alice.board('Old');
    const auth = alice.principal();
    // Made legacy by hand, as a v1 board: sealed with the owner's DEK, no board key.
    const old = boardKey({ id, user_id: auth.userId }, auth.dek, true);
    server.ctx.db
      .prepare('UPDATE boards SET wrapped_key = NULL, name = ?, data = ? WHERE id = ?')
      .run(old.seal('name', Buffer.from('Old')), old.seal('data', Buffer.from(JSON.stringify({ document: { elements: [rect('e1')] }, prefs: null, theme: null }))), id);
    tokenClient(alice, 'write'); // a write token makes the owner's boards live
    const a = await joined(alice, id, 'pa');
    expect(storedRow(server, id).wrapped_key).not.toBeNull();
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['e1']);
    expect((await post(alice, id, 'pa', a.hello.epoch, [put('e2')])).status).toBe(200);
  });
});

// ---- fixes from the review of the live rooms

/** What a hub call throws, as [status, code]; null when it does not throw. */
function refusal(work: () => unknown): [number, string] | null {
  try {
    work();
    return null;
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return [e.status ?? 0, e.code ?? ''];
  }
}

describe('live rooms: quota over several rooms', () => {
  it('counts the unsaved growth of the owner’s other rooms against the quota, for batches and for files', async () => {
    const server = await start({ quotaBytes: 20_000 });
    tune(server, { saveDelayMs: 10_000, saveMaxDelayMs: 10_000 });
    const alice = await signedIn(server, 'alice');
    const ids = [await alice.board('A'), await alice.board('B'), await alice.board('C'), await alice.board('D')];
    const access = (id: string) => openBoard(server.ctx, alice.principal(), id)!;
    const text = (elId: string): LiveOp[] => [{ t: 'put', el: { ...rect(elId), text: 'x'.repeat(9000) } }];
    expect(server.ctx.live.apply(access(ids[0]!), text('t0'), 'mcp-t')).toBe(1);
    expect(server.ctx.live.apply(access(ids[1]!), text('t1'), 'mcp-t')).toBe(1);
    // Nothing is saved yet: the stored usage is 0, but the rooms hold about 18 KB.
    expect(server.ctx.db.usage(alice.userId())).toBe(0);
    expect(refusal(() => server.ctx.live.apply(access(ids[2]!), text('t2'), 'mcp-t'))).toEqual([413, 'quota']);
    expect(code(await alice.upload(ids[3]!, 'file1', new Uint8Array(3000)))).toEqual([413, 'quota']);
    // The whole-board PUT of a board with no room counts them too.
    const big = { document: { elements: [{ ...rect('d1'), text: 'x'.repeat(3000) }] }, prefs: null, theme: null };
    expect(code(await alice.save(ids[3]!, 0, big))).toEqual([413, 'quota']);
    for (const id of ids) server.ctx.live.settle(id);
    expect(server.ctx.db.usage(alice.userId())).toBeLessThanOrEqual(20_000);
    // Once saved, it counts once, from what is stored: a small change still fits.
    expect(server.ctx.live.apply(access(ids[2]!), [put('small')], 'mcp-t')).toBe(1);
    expect((await alice.upload(ids[3]!, 'file1', new Uint8Array(100))).status).toBe(204);
    expect((await alice.save(ids[3]!, 0, { ...big, document: { elements: [rect('d1')] } })).status).toBe(200);
  });
});

describe('live rooms: retries over a closed room', () => {
  it('answers a batch retried after its room closed and opened again, or after a restart, with its first answer, and does not apply it again', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const b = await joined(bob, id, 'pb');
    const epoch = a.hello.epoch;
    const batch = { id: 'lost-answer', peer: 'pa', epoch, ops: [put('X')], assetIds: ['nofile'] };
    const first = await sendOps(alice, id, batch);
    expect(first.body).toEqual({ seq: 1, missingAssets: ['nofile'], ignored: [] });
    // Alice never saw the answer (her network dropped); bob deletes X, and everyone leaves.
    a.sse.close();
    expect((await post(bob, id, 'pb', epoch, [{ t: 'del', id: 'X' }])).body.seq).toBe(2);
    b.sse.close();
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);
    expect(server.ctx.live.isOpen(id)).toBe(false);

    // She comes back in the same epoch and posts the unanswered batch again.
    const back = await joined(alice, id, 'pa', { epoch, seq: 0 });
    expect(back.hello).toMatchObject({ epoch, seq: 2 });
    const retry = await sendOps(alice, id, batch);
    expect(retry.body).toEqual(first.body);
    expect(roomElements(server, id)).toEqual([]);
    expect(server.ctx.live.state(id)!.seq).toBe(2);
    await wait(30);
    expect(back.sse.all('ack')).toEqual([]);

    // The same over a restart (the answer is stored with the board).
    back.sse.close();
    server.restart();
    tune(server);
    await joined(alice, id, 'pa', { epoch, seq: 2 });
    expect((await sendOps(alice, id, batch)).body).toEqual(first.body);
    expect(server.ctx.live.state(id)!.seq).toBe(2);
    // A new batch of the peer is applied as usual, and replaces the answer kept for it.
    expect((await post(alice, id, 'pa', epoch, [put('Y')])).body.seq).toBe(3);
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['Y']);
  });

  it('answers a retried batch with its first answer when the replay log no longer covers it', async () => {
    const server = await start();
    tune(server, { logMaxEntries: 2 });
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await joined(bob, id, 'pb');
    const epoch = a.hello.epoch;
    const batch = { id: 'old-one', peer: 'pa', epoch, ops: [put('X')] };
    const first = await sendOps(alice, id, batch);
    expect(first.body.seq).toBe(1);
    await post(bob, id, 'pb', epoch, [{ t: 'del', id: 'X' }]);
    for (let i = 0; i < 3; i++) await post(bob, id, 'pb', epoch, [put(`r${i}`)]);
    expect((await sendOps(alice, id, batch)).body).toEqual(first.body);
    expect(server.ctx.live.state(id)!.seq).toBe(5);
    expect(roomElements(server, id).map((e) => e.id)).toEqual(['r0', 'r1', 'r2']);
  });

  it('keeps the answers of the newest maxAckPeers peers only, in the room and in what it stores', async () => {
    const server = await start();
    tune(server, { maxAckPeers: 2 });
    const { alice, id } = await shared(server);
    const peers = ['p1', 'p2', 'p3'];
    const sent: Record<string, { id: string; peer: string; epoch: string; ops: LiveOp[] }> = {};
    let epoch = '';
    for (const [i, peer] of peers.entries()) {
      const s = await joined(alice, id, peer);
      epoch = s.hello.epoch;
      sent[peer] = { id: `only-${peer}`, peer, epoch, ops: [put(`e${i}`)] };
      expect((await sendOps(alice, id, sent[peer])).body.seq).toBe(i + 1);
      s.sse.close();
    }
    await until(() => server.ctx.live.connections(id) === 0);
    server.ctx.live.settle(id);
    const stored = JSON.parse(server.ctx.db.liveAcks(id)!);
    expect(stored.epoch).toBe(epoch);
    expect(stored.peers.map((p: any[]) => p[0])).toEqual(['p2', 'p3']);
    await joined(alice, id, 'p3', { epoch, seq: 3 });
    expect((await sendOps(alice, id, sent['p3'])).body.seq).toBe(3);
    expect(server.ctx.live.state(id)!.seq).toBe(3);
  });
});

describe('live rooms: replays and slow streams', () => {
  it('asks a client to resync rather than replay more than maxReplayBytes', async () => {
    const server = await start();
    tune(server, { maxReplayBytes: 2000 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    for (let i = 0; i < 3; i++) {
      await post(alice, id, 'pa', epoch, [{ t: 'put', el: { ...rect(`t${i}`), text: 'z'.repeat(900) } }]);
    }
    expect((await joined(alice, id, 'p1', { epoch, seq: 0 })).hello).toMatchObject({ epoch, seq: 3, resync: true });
    const near = await joined(alice, id, 'p2', { epoch, seq: 2 });
    expect(near.hello.resync).toBe(false);
    expect((await near.sse.next('ops')).seq).toBe(3);
  });

  it('cuts off at once a replaced stream whose client is not reading, instead of keeping its backlog', async () => {
    const server = await start({ maxBoardBytes: 64 * 1024 * 1024 });
    tune(server, { maxReplayBytes: 64 * 1024 * 1024, opsPerSecond: 1000 });
    const { alice, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    const big = 'y'.repeat(1024 * 1024);
    const rounds = 14;
    // Batches that do not grow the board fill the replay log.
    for (let i = 0; i < rounds; i++) {
      const ops: LiveOp[] = [{ t: 'put', el: { ...rect('T'), text: big } }, { t: 'del', id: 'T' }];
      expect((await post(alice, id, 'pa', epoch, ops)).status).toBe(200);
    }
    a.sse.close();
    const slow = await connect(alice, id, 'pz', { epoch, seq: 0 });
    slow.res!.pause();
    await wait(100);
    // The same peer connects again: the old stream, far behind, is not kept for END_GRACE_MS.
    await connect(alice, id, 'pz', { epoch, seq: rounds });
    await wait(100);
    slow.res!.resume();
    await slow.ends(5000);
    expect(slow.all('ops').length).toBeLessThan(rounds);
    expect(slow.all('bye')).toEqual([]);
  });
});

describe('live rooms: claims of being ahead', () => {
  it('lets a viewer claiming a seq ahead of the room resync only itself; the other streams keep their epoch', async () => {
    const server = await start();
    tune(server);
    const { alice, carol, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    await post(alice, id, 'pa', epoch, [put('r1')]);
    const c = await joined(carol, id, 'pc', { epoch, seq: 999_999 });
    expect(c.hello).toMatchObject({ epoch, seq: 1, resync: true });
    const guest = linkClient(alice, id, 'viewer').client;
    const g = await joined(guest, id, 'pg', { epoch, seq: 5 });
    expect(g.hello).toMatchObject({ epoch, seq: 1, resync: true });
    await wait(30);
    expect(a.sse.all('bye')).toEqual([]);
    expect((await post(alice, id, 'pa', epoch, [put('r2')])).body.seq).toBe(2);
  });

  it('starts a new epoch for an editor ahead of the room at most once a minute', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    const epoch = a.hello.epoch;
    await post(alice, id, 'pa', epoch, [put('r1')]);
    const b = await joined(bob, id, 'pb', { epoch, seq: 50 });
    expect(b.hello.resync).toBe(true);
    const second = b.hello.epoch;
    expect(second).not.toBe(epoch);
    await a.sse.next('bye');
    // Nobody can be ahead of a new epoch: another claim only resyncs its own stream.
    const again = await joined(bob, id, 'pb2', { epoch: second, seq: 50 });
    expect(again.hello).toMatchObject({ epoch: second, resync: true });
    await wait(30);
    expect(b.sse.all('bye')).toEqual([]);
  });
});

describe('live rooms: the room budget', () => {
  it('lets one owner’s rooms take at most a quarter of the room budget; another owner’s board still opens', async () => {
    const server = await start();
    tune(server, { roomBytes: 2000 });
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const data = (elId: string) => ({ document: { elements: [{ ...rect(elId), text: 'x'.repeat(150) }] }, prefs: null, theme: null });
    const boards: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await alice.board(`A${i}`);
      expect((await alice.save(id, 0, data(`e${i}`))).status).toBe(200);
      boards.push(id);
    }
    const size = storedRow(server, boards[0]!).data_size;
    expect(size).toBeGreaterThan(300);
    expect(size).toBeLessThan(500);
    const statuses: number[] = [];
    for (const [i, id] of boards.entries()) statuses.push((await connect(alice, id, `p${i}`)).status);
    // 2000 / 4 = 500: the first room always opens, a second does not fit beside it.
    expect(statuses).toEqual([200, 429, 429, 429, 429]);
    const access = openBoard(server.ctx, alice.principal(), boards[1]!)!;
    expect(refusal(() => server.ctx.live.apply(access, [put('m')], 'mcp-t'))).toEqual([429, 'rate_limited']);
    const theirs = await bob.board('B');
    expect((await bob.save(theirs, 0, data('b'))).status).toBe(200);
    expect((await connect(bob, theirs, 'pb')).status).toBe(200);
  });
});

describe('live rooms: what the review of the fixes found', () => {
  it('holds the growth of one owner’s rooms to their share too: empty rooms opened first do not fill the budget', async () => {
    const server = await start();
    tune(server, { roomBytes: 2000 });
    const alice = await signedIn(server, 'alice');
    const bob = await signedIn(server, 'bob');
    const boards: string[] = [];
    for (let i = 0; i < 4; i++) boards.push(await alice.board(`A${i}`));
    // Empty boards: every room opens (each adds nothing to the budget).
    const hellos: any[] = [];
    for (const [i, id] of boards.entries()) hellos.push((await joined(alice, id, `p${i}`)).hello);
    const grow = (i: number, elId: string) =>
      post(alice, boards[i]!, `p${i}`, hellos[i].epoch, [{ t: 'put', el: { ...rect(elId), text: 'x'.repeat(150) } }]);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await grow(i, `e${i}`)).status);
    const one = Buffer.byteLength(JSON.stringify(server.ctx.live.state(boards[0]!)!.data));
    expect(one).toBeGreaterThan(300);
    expect(one).toBeLessThan(500);
    // 2000 / 4 = 500 for alice's rooms together: the first fits, then no more.
    expect(statuses[0]).toBe(200);
    expect(statuses.slice(1)).toEqual([413, 413, 413]);
    expect(code(await grow(1, 'more'))).toEqual([413, 'too_large']);
    let owned = 0;
    for (const id of boards) {
      const data = server.ctx.live.state(id)!.data;
      if (data !== null) owned += Buffer.byteLength(JSON.stringify(data));
    }
    expect(owned).toBeLessThanOrEqual(500);
    // A batch that does not grow a board is still accepted.
    expect((await post(alice, boards[0]!, 'p0', hellos[0].epoch, [{ t: 'del', id: 'e0' }])).status).toBe(200);
    // And another owner's board still opens.
    const theirs = await bob.board('B');
    const data = { document: { elements: [{ ...rect('b'), text: 'x'.repeat(150) }] }, prefs: null, theme: null };
    expect((await bob.save(theirs, 0, data)).status).toBe(200);
    expect((await connect(bob, theirs, 'pb')).status).toBe(200);
    // An owner's only room grows up to maxBoardBytes, past the share.
    const solo = await signedIn(server, 'solo');
    const big = await solo.board('Big');
    const s = await joined(solo, big, 'ps');
    expect((await post(solo, big, 'ps', s.hello.epoch, [{ t: 'put', el: { ...rect('t'), text: 'x'.repeat(900) } }])).status).toBe(200);
  });

  it('starts a new epoch at most once a minute even when a flood of keys pushed the room’s counter out of ctx.limiter', async () => {
    const server = await start();
    tune(server);
    const { alice, bob, id } = await shared(server);
    const a = await joined(alice, id, 'pa');
    await post(alice, id, 'pa', a.hello.epoch, [put('r1')]);
    const b = await joined(bob, id, 'pb', { epoch: a.hello.epoch, seq: 50 });
    const second = b.hello.epoch;
    expect(second).not.toBe(a.hello.epoch);
    // ctx.limiter keeps 10 000 counters; the oldest go first.
    for (let i = 0; i < 10_050; i++) server.ctx.limiter.take(`flood ${i}`, 1, 60_000);
    const again = await joined(bob, id, 'pb2', { epoch: second, seq: 50 });
    expect(again.hello).toMatchObject({ epoch: second, resync: true });
    await wait(30);
    expect(b.sse.all('bye')).toEqual([]);
  });

  it('cuts off streams that are behind once all streams together hold more than maxBacklogTotalBytes', async () => {
    const server = await start({ maxBoardBytes: 64 * 1024 * 1024 });
    const total = 4 * 1024 * 1024;
    tune(server, { maxBacklogBytes: 64 * 1024 * 1024, maxBacklogTotalBytes: total, opsPerSecond: 1000 });
    const { alice, bob, id } = await shared(server);
    const slow1 = await joined(alice, id, 'pa');
    const slow2 = await joined(alice, id, 'pa2');
    slow1.sse.res!.pause();
    slow2.sse.res!.pause();
    const b = await joined(bob, id, 'pb');
    const chunk = 'y'.repeat(1024 * 1024);
    // Batches that do not grow the board; each slow stream alone stays far below maxBacklogBytes.
    for (let i = 0; i < 40 && server.ctx.live.connections(id) === 3; i++) {
      const ops: LiveOp[] = [{ t: 'put', el: { ...rect('T'), text: chunk } }, { t: 'del', id: 'T' }];
      expect((await post(bob, id, 'pb', b.hello.epoch, ops)).status).toBe(200);
    }
    expect(server.ctx.live.connections(id)).toBe(1);
    slow1.sse.res!.resume();
    slow2.sse.res!.resume();
    await slow1.sse.ends(10_000);
    await slow2.sse.ends(10_000);
    // The stream that reads keeps going.
    expect((await post(bob, id, 'pb', b.hello.epoch, [put('after')])).status).toBe(200);
    expect(b.sse.ended).toBe(false);
  });
});
