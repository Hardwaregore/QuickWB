// Web clients and app clients editing the same boards on a real server, over a network that loses, delays and breaks
// things; afterwards everybody has to show the same board.
//
//   Tools/interop/run.sh [--seeds 200] [--first 1] [--slots 8] [--ms 2500] [--safe 4] [--crash 0.4] [--verbose]
//
// Each seed is one board with four windows of three people: a web window of the owner, an app window and a web window
// of one editor, and an app window of another editor; every third seed also has two guests on one share link, an app
// window and a web window. Web windows are the web app's own Store + createApi + LiveSync
// (TypeScript, run by node); app windows are the app's Store + Api + LiveSync (Tools/liveclient). Every window talks
// to the server (server/main.ts, its production timings) through a proxy of its own that loses requests and answers,
// holds the event stream back, breaks it and goes offline. All get random edits: every element type, moves, resizes,
// restyles, texts, strokes with widths, groups, locks, order, deletes, undo / redo, gestures that are committed or
// rolled back, sizes measured here only, files. People are made viewers and editors again, and the server is restarted
// and killed.
//
// Then the network is well again, everybody is an editor, and once every window says "saved" at the room's position,
// all of them must hold the elements of a fresh read of the board (through the web's sanitiser), in the same order,
// with every file. Every fourth seed has no deletes, undos, rollbacks and role changes: there, nothing anyone added
// may be missing, and a field that only one window ever set must have the last value it got. (Not when the server
// crashed: a change of somebody else's element that the server never saved is dropped by a window that is back before
// the window that puts the element back. The web clients do the same.)
import '../golden/transformimports.mjs';
import '../golden/serverimports.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { rng } from '../golden/lib.mjs';
import { TYPES, tools } from '../golden/elementgen.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const { createApi, isTransient } = await import('../../../../src/account/api.ts');
const { loadBoard } = await import('../../../../src/account/load.ts');
const { LiveSync } = await import('../../../../src/collab/livesync.ts');
const { accessMode, canEditRole, dataOf, mergeStart } = await import('../../../../src/collab/livestatus.ts');
const { referencedAssetIds, sanitizeElements } = await import('../../../../src/core/serialize.ts');
const { Store } = await import('../../../../src/core/store.ts');

const { values: args } = parseArgs({
  options: {
    seeds: { type: 'string', default: '24' },
    first: { type: 'string', default: '1' },
    slots: { type: 'string', default: '8' },
    ms: { type: 'string', default: '2500' },
    /** Every n-th seed is a safe one. */
    safe: { type: 'string', default: '4' },
    /** The share of server outages that are crashes. */
    crash: { type: 'string', default: '0.4' },
    client: { type: 'string' },
    verbose: { type: 'boolean', default: false },
  },
});
const SEEDS = Number(args.seeds);
const FIRST = Number(args.first);
const SLOTS = Math.min(Number(args.slots), SEEDS);
/** Milliseconds of chaos per seed. */
const CHAOS_MS = Number(args.ms);
/** Client timers (debounce, retries, backoff) run this much faster. */
const SPEED = 8;
const PASSWORD = 'correct horse battery';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the server

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const server = {
  port: await freePort(),
  dataDir: mkdtempSync(path.join(tmpdir(), 'quickwb-mac-interop-')),
  child: null,
  log: '',
  up: false,
  async start() {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'server/main.ts'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, QUICKWB_AI_UPSTREAM: 'http://127.0.0.1:9',
        QUICKWB_DATA_DIR: this.dataDir, QUICKWB_MAX_ACCOUNTS: '10000', PORT: String(this.port), HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    await new Promise((resolve, reject) => {
      const read = (b) => {
        this.log = (this.log + b).slice(-20_000);
        if (String(b).includes('listening on')) resolve();
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('exit', (code) => reject(new Error(`the server exited with ${code}:\n${this.log}`)));
    });
    this.up = true;
  },
  /** 'SIGTERM': rooms are saved first. 'SIGKILL': a crash. */
  async stop(signal = 'SIGTERM') {
    this.up = false;
    const { child } = this;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill(signal);
    await gone;
  },
};

// ------------------------------------------------------------------ the network of one window

class Proxy {
  constructor(random, address) {
    this.random = random;
    this.address = address;
    this.streams = new Set();
    /** Requests not answered yet. */
    this.open = new Set();
    this.heal();
    this.stats = { requests: 0, lost: 0, broken: 0 };
    this.http = http.createServer((req, res) => void this.pass(req, res).catch(() => res.destroy()));
  }

  posts = [];
  files = [];
  connects = [];
  /** Batch id -> the sequence number it got; and the elements of batches the server carried out twice. */
  done = new Map();
  twice = new Set();
  /** Batches that did not wait for a post still out (LIVE_STRAGGLER_MS, LiveSync.stragglerMs: 3 s), and so were undone by it. */
  hasty = 0;

  heal() {
    this.loss = 0;
    this.slow = 0;
    this.offline = false;
  }

  async listen() {
    await new Promise((r) => this.http.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${this.http.address().port}/`;
  }

  lose(res) {
    this.stats.lost++;
    if (this.random() < 0.3 && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<h1>bad gateway</h1>');
    } else res.destroy();
  }

  delay() {
    return this.slow > 0 ? wait(this.random() < 0.1 ? this.slow * 6 * this.random() : this.slow * this.random()) : null;
  }

  async pass(req, res) {
    this.stats.requests++;
    const at = { what: `${req.method} ${req.url}`, since: performance.now(), step: 'reading' };
    this.open.add(at);
    res.on('close', () => this.open.delete(at));
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const post = req.url.endsWith('/live/ops') && req.method === 'POST' ? { t: performance.now(), ...JSON.parse(Buffer.concat(chunks)) } : null;
    if (post) this.posts.push(post);
    await this.delay();
    if (this.offline || this.random() < this.loss) return this.lose(res);
    if (post) post.sent = performance.now();
    const connect = args.verbose && /\/live\?/.test(req.url) ? { t: performance.now(), what: `${req.url.split('?')[1].slice(0, 60)} key ${req.headers['x-quickwb-live-key']?.slice(0, 5)}` } : null;
    if (connect) this.connects.push(connect);
    const file = args.verbose && /\/assets\//.test(req.url) ? { t: performance.now(), what: `${req.method} ${req.url.split('/').at(-1)}` } : null;
    if (file) this.files.push(file);
    const live = req.method === 'GET' && /\/live\?/.test(req.url);
    const up = http.request({
      host: '127.0.0.1', port: server.port, method: req.method, path: req.url, agent: false,
      headers: { ...req.headers, connection: 'close', 'x-forwarded-for': this.address },
    });
    up.on('error', () => this.lose(res));
    up.end(Buffer.concat(chunks));
    at.step = 'at the server';
    const answer = await new Promise((resolve) => up.on('response', resolve));
    if (live && answer.statusCode === 200) return this.stream(up, answer, res);
    at.step = 'answered';
    const body = [];
    for await (const c of answer) body.push(c);
    if (file) file.answer = answer.statusCode;
    if (connect) connect.answer = answer.statusCode;
    if (post) {
      const text = Buffer.concat(body).toString();
      post.answer = `${answer.statusCode} ${text.slice(0, 200)}`;
      if (answer.statusCode === 200) {
        const { seq } = JSON.parse(text);
        const before = this.done.get(post.id) ?? seq;
        this.done.set(post.id, before);
        if (before !== seq) {
          for (const op of post.ops) this.twice.add(op.id ?? op.el?.id);
          if (this.posts.some((p) => p.peer === post.peer && p.id !== post.id && p.t > post.t && p.t < post.t + 2900)) this.hasty++;
        }
      }
    }
    await this.delay();
    // The server did it, the client never hears.
    if (this.offline || this.random() < this.loss) {
      if (post) post.lost = true;
      return this.lose(res);
    }
    res.writeHead(answer.statusCode, answer.rawHeaders);
    res.end(Buffer.concat(body));
  }

  /** Passes the event stream on in order, cut anywhere and late. */
  stream(up, answer, res) {
    const s = { queue: [], busy: false, over: false, up, res };
    this.streams.add(s);
    res.writeHead(200, answer.rawHeaders);
    res.flushHeaders();
    const pump = async () => {
      if (s.busy) return;
      s.busy = true;
      while (s.queue.length > 0 && !s.over) {
        await this.delay();
        if (s.over) break;
        const c = s.queue.shift();
        if (c === null) {
          s.over = true;
          this.streams.delete(s);
          res.end();
        } else if (this.slow > 0 && c.length > 1 && this.random() < 0.3) {
          const at = 1 + Math.floor(this.random() * (c.length - 1));
          res.write(c.subarray(0, at));
          s.queue.unshift(c.subarray(at));
        } else res.write(c);
      }
      s.busy = false;
    };
    answer.on('data', (c) => (s.queue.push(c), void pump()));
    answer.on('end', () => (s.queue.push(null), void pump()));
    answer.on('error', () => this.cut(s));
    res.on('close', () => this.cut(s));
  }

  cut(s, linger = false) {
    if (s.over) return;
    s.over = true;
    this.streams.delete(s);
    s.res.destroy();
    // Sometimes the server only notices later.
    if (linger) setTimeout(() => s.up.destroy(), 200 + this.random() * 1500);
    else s.up.destroy();
  }

  break() {
    for (const s of [...this.streams]) {
      this.stats.broken++;
      this.cut(s, this.random() < 0.5);
    }
  }

  pending() {
    return [...this.open].filter((r) => !/\/live\?/.test(r.what)).map((r) => `${r.what} ${r.step} ${Math.round(performance.now() - r.since)} ms`);
  }

  close() {
    this.break();
    this.http.closeAllConnections();
    this.http.close();
  }
}

// ------------------------------------------------------------------ windows

/** A fetch with cookies, for one session of a web window. */
function cookieFetch() {
  const jar = new Map();
  return async (url, init = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(url, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(';');
      jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
    }
    return r;
  };
}

/** The same commands as Tools/liveclient/main.swift, carried out by the web app's code. */
class WebWindow {
  constructor(name) {
    this.name = name;
    this.notes = [];
  }

  async send(c) {
    const s = this.store;
    const done = () => {
      if (c.commit !== false) s.commit();
    };
    switch (c.do) {
      case 'login':
        this.api = createApi({ fetch: cookieFetch(), base: c.url });
        await this.api.login({ username: c.username, password: c.password });
        break;
      case 'guest':
        this.api = createApi({ fetch, base: c.url, linkToken: c.link });
        this.guest = true;
        break;
      case 'open': {
        this.close();
        this.speed = c.speed;
        const loaded = await loadBoard(this.api, c.board);
        this.store = new Store();
        for (const a of loaded.assets) this.store.assets.put(a);
        this.store.loadDocument(loaded.doc);
        this.record = loaded.record;
        this.store.setAccess(accessMode('live', loaded.meta.access.role));
        this.start(loaded.record, c.peer);
        this.fetchHeld(loaded.held);
        break;
      }
      case 'close':
        this.close();
        break;
      case 'add': {
        const els = sanitizeElements(c.els);
        if (c.at !== undefined && c.at < s.elements.length) {
          const next = s.elements.slice();
          next.splice(Math.max(0, c.at), 0, ...els.filter((e) => !s.getElement(e.id)));
          s.setElements(next);
        } else s.addElements(els);
        done();
        break;
      }
      case 'update': {
        const next = [];
        for (const e of c.edits) {
          const el = s.getElement(e.id);
          if (!el) continue;
          const o = { ...el, ...e.set, style: { ...el.style, ...e.style } };
          for (const f of e.unset ?? []) {
            if (f.startsWith('style.')) delete o.style[f.slice(6)];
            else delete o[f];
          }
          next.push(...sanitizeElements([o]));
        }
        s.updateElements(next);
        done();
        break;
      }
      case 'remove':
        s.removeElements(c.ids);
        done();
        break;
      case 'order': {
        const ids = new Set(c.ids);
        const next = s.elements.filter((e) => !ids.has(e.id));
        next.splice(Math.min(next.length, c.to), 0, ...s.elements.filter((e) => ids.has(e.id)));
        s.setElements(next);
        done();
        break;
      }
      case 'undo': s.undo(); break;
      case 'redo': s.redo(); break;
      case 'commit': s.commit(); break;
      case 'rollback': s.rollback(); break;
      case 'select': s.setSelection(c.ids); break;
      case 'edit': s.setEditing(c.id ?? null); break;
      case 'refit': {
        const ids = new Set(c.ids);
        s.refit((el) => (ids.has(el.id) ? { ...el, w: el.w + c.grow } : el));
        break;
      }
      case 'asset':
        s.assets.put({ id: c.id, blob: new Blob([Buffer.from(c.data, 'base64')], { type: c.mime }), mime: c.mime, name: c.name });
        break;
      case 'camera': s.setCamera({ x: c.x, y: c.y, z: 1 }); break;
      case 'presence': this.sync?.setPresence([c.x, c.y], c.ids); break;
      case 'reconnect': this.sync?.['restartStream'](); break;
      case 'pause': await this.sync?.pause(); break;
      case 'resume': this.sync?.resume(); break;
      case 'flush': return { ok: await this.sync?.flush() };
      case 'state': return this.state();
      default: throw new Error(`unknown command ${c.do}`);
    }
    return { ok: true };
  }

  close() {
    this.sync?.dispose();
    this.sync = null;
  }

  /** Files that could not be had when the board opened: again a moment later, as liveboard.ts does (here until they come). */
  fetchHeld(held) {
    const { sync, store } = this;
    setTimeout(async () => {
      for (const id of held) {
        while (this.sync === sync && referencedAssetIds(store.elements).has(id) && !store.assets.has(id)) {
          const ok = await sync.opts.assets.download(id).catch(() => null);
          if (ok) sync.serverHas(id);
          if (ok !== null) break;
          await wait(100);
        }
      }
    }, 3000 / this.speed);
  }

  start(from, peer) {
    const { api, store } = this;
    const id = from.meta.id;
    const t0 = performance.now();
    const sync = new LiveSync({
      api,
      store,
      boardId: id,
      initial: from,
      canEdit: canEditRole(from.meta.access.role),
      ...(peer ? { peer } : {}),
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms / this.speed), clearTimeout: (h) => clearTimeout(h) },
      now: () => performance.now() - t0,
      ...(this.guest ? {} : { saveView: (view) => api.saveView(id, view) }),
      assets: {
        get: (a) => store.assets.get(a),
        download: async (a) => {
          try {
            store.assets.put({ id: a, blob: await api.getAsset(id, a), mime: 'image/png', name: 'image' });
            return true;
          } catch (err) {
            if (isTransient(err)) throw err;
            return false;
          }
        },
      },
    });
    this.sync = sync;
    sync.subscribe((e) => {
      if (this.sync !== sync) return;
      if (e.type === 'access' && e.change === 'role') void this.refresh();
      else if (e.type === 'access') this.notes.push('gone');
      else if (e.type === 'notice') this.notes.push(e.message);
    });
  }

  async refresh() {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    do {
      this.again = false;
      const { sync } = this;
      if (!sync) break;
      let fresh;
      try {
        fresh = await this.api.getBoard(this.record.meta.id);
      } catch {
        await wait(100);
        this.again = true;
        continue;
      }
      if (this.sync !== sync) break;
      this.record = fresh;
      const canEdit = canEditRole(fresh.meta.access.role);
      if (canEdit === sync.canEdit) continue;
      sync.dispose();
      this.store.setAccess(accessMode('live', fresh.meta.access.role));
      this.start(mergeStart(fresh, dataOf(this.store.elements)));
    } while (this.again);
    this.reading = false;
  }

  state() {
    const { store: s, sync } = this;
    return {
      elements: JSON.parse(JSON.stringify(s.elements)),
      canUndo: s.canUndo, canRedo: s.canRedo, selection: [...s.selection], hasUncommitted: s.hasUncommitted, notes: this.notes,
      assets: Object.fromEntries([...referencedAssetIds(s.elements)].map((id) => [id, s.assets.get(id)?.blob.size ?? -1])),
      ...(sync
        ? {
            status: sync.status, message: sync.message, unsaved: sync.unsaved, live: sync.live, mayEdit: sync.mayEdit,
            epoch: sync.position.epoch, seq: sync.position.seq, peers: [...sync.peers.keys()], reading: this.reading === true,
            inner: `${sync.uploading ? 'uploading ' : ''}${sync.paused ? 'paused ' : ''}${sync.connected ? '' : 'away '}${sync.resyncing ? 'resyncing ' : ''}${sync.inflight ? `batch posting=${sync.inflight.posting} answered=${sync.inflight.answered} ` : ''}failures=${sync.postFailures}/${sync.streamFailures}`,
          }
        : {}),
    };
  }
}

/** One process with every app window. */
class AppProcess {
  constructor(file) {
    this.waiting = new Map();
    this.n = 0;
    this.child = spawn(file, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.on('exit', (code, signal) => {
      this.dead = `the app client ended (${code ?? signal})`;
      for (const w of this.waiting.values()) w.reject(new Error(this.dead));
    });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      const { n, error, ...answer } = JSON.parse(line);
      const w = this.waiting.get(n);
      this.waiting.delete(n);
      if (error !== undefined) w?.reject(new Error(error));
      else w?.resolve(answer);
    });
  }

  send(c) {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const n = ++this.n;
    return new Promise((resolve, reject) => {
      this.waiting.set(n, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...c, n })}\n`);
    });
  }
}

class AppWindow {
  constructor(name, app) {
    this.name = name;
    this.app = app;
  }

  send(c) {
    return this.app.send({ ...c, c: this.name });
  }
}

// ------------------------------------------------------------------ random edits

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

class Editor {
  constructor(window, n, seed, safe) {
    this.w = window;
    this.n = n;
    this.t = tools(rng(seed * 31 + n));
    /** No deletes, undos and rollbacks. */
    this.safe = safe;
    this.made = 0;
    this.added = [];
    this.gesture = null;
    this.log = [];
    this.edits = 0;
  }

  send(c) {
    this.log.push({ ...c, ...(c.do === 'asset' ? { data: '' } : {}), t: performance.now() });
    return this.w.send(c);
  }

  async asset() {
    const id = `f${this.n}x${++this.made}`;
    await this.send({ do: 'asset', id, mime: 'image/png', name: `${id}.png`, data: Buffer.concat([PNG, Buffer.alloc(this.t.int(3000), this.made)]).toString('base64') });
    return id;
  }

  async element() {
    const { t } = this;
    const el = t.element(`w${this.n}x${++this.made}`, t.pick(TYPES));
    if (el.assetId) el.assetId = await this.asset();
    if (this.safe) delete el.locked;
    return el;
  }

  /** What to change of an element: fields as the app's own gestures set them. */
  async change(el) {
    const { t } = this;
    const r = t.rand();
    if (r < 0.25) return { set: { x: t.num(), y: t.num() } };
    if (r < 0.38) {
      const set = { w: t.size(), h: t.size() };
      if (el.points && !el.curves) set.points = el.points.map((v) => v * 2);
      return { set };
    }
    if (r < 0.45 && el.type !== 'line') return { set: { rotation: t.num(6) } };
    if (r < 0.62) {
      const { stroke, fill, opacity, strokeWidth, dash } = t.style(el.type);
      return { style: t.pick([{ stroke }, { fill, opacity }, { strokeWidth, dash }, { stroke, strokeWidth }]) };
    }
    if (r < 0.66 && ['rect', 'diamond', 'note'].includes(el.type)) return t.chance(0.5) ? { style: { cornerRadius: t.pick([0, 0.1, 0.5]) } } : { unset: ['style.cornerRadius'] };
    if (r < 0.72) return el.locked && !this.safe ? { unset: ['locked'] } : { set: { locked: true } };
    if (r < 0.8) return t.chance(0.6) ? { set: { group: t.pick(['g1', 'g2', 'g3']) } } : { unset: ['group'] };
    if (el.text !== undefined) return { set: { text: t.text() + t.int(100), w: t.size(), h: t.size() } };
    if (el.type === 'path') {
      const next = t.content('path');
      return { set: next, ...(next.widths ? {} : { unset: ['widths'] }) };
    }
    if (el.type === 'line') return { set: t.content('line') };
    if (el.type === 'graph') return { set: t.pick([{ title: t.text() }, { yaw: t.num(3), pitch: t.num(1) }, { curves: t.content('graph').curves }]) };
    if (el.type === 'image') return { set: { assetId: await this.asset() } };
    return { set: { name: `n${t.int(100)}.pdf` } };
  }

  async step() {
    const { t } = this;
    if (this.gesture) return this.move();
    const s = await this.w.send({ do: 'state' });
    if (s.mayEdit === false) return;
    this.edits++;
    const els = s.elements;
    const r = t.rand();
    if (r < 0.24 || els.length < 2) {
      const add = [await this.element()];
      while (t.chance(0.3) && add.length < 5) add.push(await this.element());
      await this.send({ do: 'add', els: add, ...(t.chance(0.3) ? { at: t.int(els.length + 1) } : {}) });
      this.added.push(...add.map((e) => e.id));
      return;
    }
    // Often the same few elements for everyone, so that people meet.
    const some = () => (t.chance(0.5) ? els[Math.min(els.length - 1, t.int(3))] : t.pick(els));
    if (r < 0.55) {
      const edits = [];
      for (const el of new Set(Array.from({ length: t.chance(0.2) ? 4 : 1 }, some))) edits.push({ id: el.id, ...(await this.change(el)) });
      await this.send({ do: 'update', edits });
    } else if (r < 0.64) {
      const at = t.int(els.length);
      await this.send({ do: 'order', ids: els.slice(at, at + 1 + t.int(3)).map((e) => e.id), to: t.pick([0, els.length, t.int(els.length)]) });
    } else if (r < 0.78) {
      this.gesture = { ids: [...new Set([some().id, some().id])], steps: 1 + t.int(4), text: t.chance(0.3) };
      if (this.gesture.text) await this.send({ do: 'edit', id: this.gesture.ids[0] });
      else await this.send({ do: 'select', ids: this.gesture.ids });
    } else if (r < 0.8) await this.send({ do: 'refit', ids: [some().id], grow: 1 });
    else if (r < 0.82) await this.send({ do: 'camera', x: t.num(), y: t.num() });
    else if (r < 0.84) await this.send({ do: 'presence', x: t.num(), y: t.num(), ids: [some().id] });
    else if (this.safe) return;
    else if (r < 0.9) await this.send({ do: 'remove', ids: [...new Set(Array.from({ length: 1 + t.int(2) }, () => some().id))] });
    else if (r < 0.97) await this.send({ do: 'undo' });
    else await this.send({ do: 'redo' });
  }

  async move() {
    const { t, gesture: g } = this;
    if (g.steps-- > 0) {
      if (g.text) await this.send({ do: 'update', commit: false, edits: [{ id: g.ids[0], set: { x: t.num(), y: t.num() } }] });
      else await this.send({ do: 'update', commit: false, edits: g.ids.map((id) => ({ id, set: { x: t.num(), y: t.num() } })) });
    } else await this.end();
  }

  async end() {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    await this.send({ do: this.safe || this.t.chance(0.8) ? 'commit' : 'rollback' });
    if (g.text) await this.send({ do: 'edit', id: null });
    else await this.send({ do: 'select', ids: [] });
  }
}

/** The last value each field got, for the fields only one window ever set (the group rule: a box goes as a whole). */
function onlyWriters(editors) {
  const BOX = ['x', 'y', 'w', 'h', 'rotation', 'points', 'widths'];
  const writes = new Map();
  for (const e of editors) {
    for (const c of e.log) {
      if (c.do !== 'update') continue;
      for (const edit of c.edits) {
        const fields = { ...edit.set, ...Object.fromEntries(Object.entries(edit.style ?? {}).map(([k, v]) => [`style.${k}`, v])) };
        for (const f of edit.unset ?? []) fields[f] = undefined;
        // Text may take its size along; what else is in the group is not told apart.
        for (const [f, v] of Object.entries(fields)) {
          const key = `${edit.id} ${BOX.includes(f) ? 'box' : f}`;
          const w = writes.get(key) ?? { by: new Set(), id: edit.id, values: {} };
          w.by.add(e.n);
          w.values[f] = v;
          writes.set(key, w);
        }
      }
    }
  }
  return [...writes.values()].filter((w) => w.by.size === 1);
}

// ------------------------------------------------------------------ one seed

function firstDifference(a, b, at = '$') {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = firstDifference(a[k], b[k], `${at}.${k}`);
      if (d) return d;
    }
  }
  return `${at}: ${JSON.stringify(a)?.slice(0, 200)} instead of ${JSON.stringify(b)?.slice(0, 200)}`;
}

class Slot {
  constructor(n, app) {
    this.n = n;
    this.app = app;
    this.random = rng(n + 99);
    /** The four windows of members and the two of guests; `windows` are those of the seed. */
    this.all = [];
    this.windows = [];
  }

  async setUp() {
    const names = ['ana', 'ben', 'cleo'].map((u) => `${u}${this.n}`);
    this.people = [];
    for (const [i, username] of names.entries()) {
      const api = createApi({
        fetch: (url, init = {}) => this.direct(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': `10.8.${this.n}.${i + 1}` } }, i),
        base: `http://127.0.0.1:${server.port}/`,
      });
      const user = await api.register({ username, password: PASSWORD });
      this.people.push({ username, api, user });
    }
    for (const [i, [kind, who]] of [['web', 0], ['app', 1], ['web', 1], ['app', 2], ['app', null], ['web', null]].entries()) {
      const name = `${kind}${this.n}.${i}`;
      const proxy = new Proxy(this.random, `10.7.${this.n}.${i + 1}`);
      await proxy.listen();
      const window = kind === 'web' ? new WebWindow(name) : new AppWindow(name, this.app);
      if (who !== null) await window.send({ do: 'login', url: proxy.url, username: names[who], password: PASSWORD });
      this.all.push({ name, window, proxy, who });
    }
  }

  jars = [];
  /** The people's own requests, past every proxy (and waiting for a server that is restarting). */
  async direct(url, init, i) {
    this.jars[i] ??= cookieFetch();
    for (let k = 0; ; k++) {
      try {
        return await this.jars[i](url, init);
      } catch (err) {
        if (k > 300 || init.signal?.aborted) throw err;
        await wait(50);
      }
    }
  }

  /** What was done and posted about the elements the problems name. */
  trace(editors, problems) {
    const ids = [...new Set(problems.flatMap((p) => p.match(/\b[wf]\dx\d+\b/g) ?? []))];
    const short = (o) => JSON.stringify(o).slice(0, 300);
    const lines = [];
    for (const id of ids.slice(0, 2)) {
      const events = [];
      for (const { name, proxy } of id[0] === 'f' ? this.windows : []) for (const f of proxy.files) if (f.what.endsWith(` ${id}`)) events.push([f.t, `${name} ${f.what} -> ${f.answer}`]);
      for (const e of editors) {
        const name = this.windows[e.n].name;
        for (const c of e.log) {
          for (const x of [...(c.edits ?? []), ...(c.els ?? [])]) if (x.id === id || JSON.stringify(x).includes(`"${id}"`)) events.push([c.t, `${name} ${c.do}${c.commit === false ? ' (open)' : ''} ${short(x)}`]);
        }
        for (const p of this.windows[e.n].proxy.posts) {
          for (const op of p.ops) if ((op.id ?? op.el?.id) === id || JSON.stringify(op).includes(`"${id}"`)) events.push([p.t, `${name} POST ${p.id.slice(0, 6)} ${p.epoch.slice(0, 6)} ${short(op)} -> ${p.sent ? Math.round(p.sent) : 'never sent'} ${p.answer}`]);
        }
      }
      lines.push(`  ${id}`, ...events.sort((a, b) => a[0] - b[0]).map(([t, what]) => `    ${Math.round(t)} ${what}`));
    }
    for (const { name, proxy } of this.windows) {
      if (proxy.twice.size === 0) continue;
      lines.push(`  ${name}, all of its posts and streams`);
      for (const p of proxy.posts) lines.push(`    ${Math.round(p.t)} ${p.id.slice(0, 6)} of ${p.peer.slice(0, 6)}, ${p.ops.length} ops -> ${p.sent ? Math.round(p.sent) : 'never sent'} ${p.answer} ${p.lost ? 'lost' : ''}`);
      for (const p of proxy.connects) lines.push(`    ${Math.round(p.t)} stream ${p.what} -> ${p.answer}`);
    }
    return [...lines, `  outages: ${outages.join(', ')}`].join('\n');
  }

  async run(seed) {
    const guests = seed % 3 === 1;
    this.windows = guests ? this.all : this.all.slice(0, 4);
    for (const { proxy } of this.windows) {
      proxy.posts = [];
      proxy.files = [];
      proxy.connects = [];
      proxy.done.clear();
      proxy.twice.clear();
      proxy.hasty = 0;
    }
    const random = (this.random = rng(seed * 7919));
    const int = (n) => Math.floor(random() * n);
    const [ana] = this.people;
    const { crashes } = totals;
    const safe = seed % Number(args.safe) === 0;
    const board = await ana.api.createBoard(`Seed ${seed}`);
    const roles = [null, 'editor', 'editor'];
    for (const i of [1, 2]) await ana.api.sharing.invite(board.id, this.people[i].username, 'editor');
    for (const w of this.windows) w.proxy.random = random;
    if (guests) {
      const link = await ana.api.sharing.createLink(board.id, 'editor');
      for (const w of this.windows) if (w.who === null) await w.window.send({ do: 'guest', url: w.proxy.url, link: link.token });
    }
    // Not everybody is there from the start.
    const late = random() < 0.4 ? int(4) : -1;
    const editors = this.windows.map((w, i) => new Editor(w.window, i, seed, safe));
    const open = async (w) => {
      // Opening may fail on this network or during an outage, as it may for a person: once more.
      for (let k = 0; ; k++) {
        try {
          return await w.window.send({ do: 'open', board: board.id, speed: SPEED });
        } catch (err) {
          if (k > 30) throw err;
          await wait(100);
        }
      }
    };
    await Promise.all(this.windows.map((w, i) => (i === late ? null : open(w))));
    const calm = random() < 0.15;
    for (const w of this.windows) {
      w.proxy.loss = calm ? 0 : random() * 0.12;
      w.proxy.slow = calm ? 5 : random() < 0.3 ? 200 : 40;
    }

    const end = performance.now() + CHAOS_MS;
    const working = () => performance.now() < end;
    let errors = [];
    const work = this.windows.map(async (w, i) => {
      if (i === late) {
        await wait(CHAOS_MS * 0.5 * random());
        await open(w);
      }
      while (working()) {
        await editors[i].step();
        await wait(random() < 0.2 ? 200 * random() : 40 * random());
      }
      await editors[i].end();
    });
    const chaos = (async () => {
      while (working()) {
        await wait(150 + 300 * random());
        const r = random();
        const w = this.windows[int(this.windows.length)];
        if (r < 0.3) w.proxy.break();
        else if (r < 0.45) {
          w.proxy.offline = true;
          w.proxy.break();
          setTimeout(() => (w.proxy.offline = false), 100 + 900 * random());
        } else if (r < 0.52) await w.window.send({ do: 'reconnect' }).catch(() => {});
        else if (r < 0.57) {
          await w.window.send({ do: 'pause' });
          setTimeout(() => w.window.send({ do: 'resume' }).catch((e) => errors.push(e)), 300 * random());
        } else if (r < 0.72 && !safe) {
          const i = 1 + int(2);
          roles[i] = roles[i] === 'editor' ? 'viewer' : 'editor';
          await ana.api.sharing.setRole(board.id, this.people[i].user.id, roles[i]);
        }
      }
    })();
    await Promise.all([...work, chaos]);
    await wait(400);
    for (const w of this.windows) w.proxy.heal();
    for (const i of [1, 2]) if (roles[i] !== 'editor') await ana.api.sharing.setRole(board.id, this.people[i].user.id, 'editor');
    const problems = errors.map(String);

    // Until everybody is saved at the room's position.
    const healed = performance.now();
    const until = healed + 45_000;
    let states;
    let fresh;
    for (let still = 0; still < 2; ) {
      await wait(150);
      states = await Promise.all(this.windows.map((w) => w.window.send({ do: 'state' })));
      fresh = await ana.api.getBoard(board.id);
      const there = (s) => s.live && s.status === 'saved' && !s.unsaved && s.mayEdit && !s.reading && s.epoch === fresh.live.epoch && s.seq === fresh.live.seq && !Object.values(s.assets).includes(-1);
      // Three things livesync.ts misses and LiveSync.swift does not: that a viewer was made an editor while their stream
      // was down, the files an engine was still after when a role change replaced it, and a file whose upload was refused
      // because its owner was a viewer for a moment. Reloading helps there.
      if (performance.now() - healed > 8000 && server.up) {
        for (const [i, s] of states.entries()) {
          const { window } = this.windows[i];
          if (!(window instanceof WebWindow) || !s.live || s.reading) continue;
          const lacks = Object.keys(s.assets).filter((k) => s.assets[k] < 0);
          if (!s.mayEdit) (totals.viewers++, await window.refresh());
          else if (s.unsaved && window.sync.rejectedAssets.size > 0) {
            totals.refused++;
            window.sync.rejectedAssets.clear();
            window.sync.run();
          } else if (lacks.length > 0 && window.helped !== window.sync) {
            totals.files2++;
            window.helped = window.sync;
            for (const id of lacks) window.sync.download(id);
          }
        }
      }
      still = states.every(there) ? still + 1 : 0;
      if (performance.now() > until) {
        problems.push(
          `never quiet: room ${fresh.live.epoch}/${fresh.live.seq}; ${states.map((s, i) => `${this.windows[i].name} ${s.status} ${s.message} live=${s.live} unsaved=${s.unsaved} mayEdit=${s.mayEdit} reading=${s.reading} ${s.epoch}/${s.seq} ${s.inner ?? ''} [${this.windows[i].proxy.pending()}] missing files: ${Object.keys(s.assets).filter((k) => s.assets[k] < 0)}`).join('; ')}`,
        );
        break;
      }
    }
    const raw = fresh.data?.document?.elements ?? [];
    const want = JSON.parse(JSON.stringify(sanitizeElements(raw)));
    if (want.length !== raw.length) problems.push(`the web refuses ${raw.length - want.length} elements of the board`);
    for (const [i, s] of states.entries()) {
      const a = s.elements.map((e) => e.id).join(' ');
      const b = want.map((e) => e.id).join(' ');
      if (a !== b) problems.push(`${this.windows[i].name} holds [${a}], the server [${b}]`);
      else {
        // A size measured in one window only (a font it has) stays there until the element is edited: by design.
        const own = s.elements.map((e, k) => (refitted([editors[i]], e.id) ? { ...e, w: want[k].w } : e));
        const d = firstDifference(own, want);
        if (d) problems.push(`${this.windows[i].name} ${d}`);
      }
      if (s.hasUncommitted) problems.push(`${this.windows[i].name} has an open gesture`);
    }
    // The same files everywhere.
    for (const [i, s] of states.entries()) if (!isDeepStrictEqual(s.assets, states[0].assets) && a11(states)) problems.push(`${this.windows[i].name} files ${JSON.stringify(s.assets)}`);
    // While a repeated post of a batch is still on its way, both clients hold the next one back, for 3 s: the server knows
    // a window's newest batch only, and would carry the late one out again, over newer values. Later than that it does
    // (about once in a thousand boards here); sooner is a fault of the client.
    const twice = new Set();
    for (const { name, window, proxy } of this.windows) {
      if (proxy.twice.size === 0) continue;
      if (window instanceof AppWindow && proxy.hasty > 0) problems.push(`${name} had a batch carried out twice (${[...proxy.twice]})`);
      totals.twice++;
      for (const id of proxy.twice) twice.add(id);
    }
    if (safe) {
      const byId = new Map(want.map((e) => [e.id, e]));
      for (const e of editors) for (const id of e.added) if (!byId.has(id)) problems.push(`${id}, added by ${this.windows[e.n].name}, is lost`);
      for (const w of totals.crashes === crashes ? onlyWriters(editors) : []) {
        const el = byId.get(w.id);
        if (!el || twice.has(w.id)) continue;
        for (const [f, v] of Object.entries(w.values)) {
          const got = f.startsWith('style.') ? el.style[f.slice(6)] : el[f];
          // (Elements measured here only, and what the sanitisers bring into range, may differ.)
          const probe = sanitizeElements([f.startsWith('style.') ? { ...el, style: { ...el.style, [f.slice(6)]: v } } : { ...el, [f]: v }])[0];
          const expected = probe && (f.startsWith('style.') ? probe.style[f.slice(6)] : probe[f]);
          if (!isDeepStrictEqual(got, expected === undefined ? undefined : JSON.parse(JSON.stringify(expected))) && !(f === 'w' && refitted(editors, w.id))) {
            problems.push(`${w.id}.${f} is ${JSON.stringify(got)?.slice(0, 80)}, but ${[...w.by].map((n) => this.windows[n].name)} alone set it to ${JSON.stringify(v)?.slice(0, 80)}`);
          }
        }
      }
    }
    const stats = { elements: want.length, edits: editors.reduce((n, e) => n + e.edits, 0), files: Object.keys(states[0].assets).length };
    await Promise.all(this.windows.map((w) => w.window.send({ do: 'close' })));
    await ana.api.deleteBoard(board.id);
    return { problems, stats, trace: () => this.trace(editors, problems) };
  }
}

/** When the server went away and came back. */
const outages = [];
const a11 = (states) => states.every((s) => !Object.values(s.assets).includes(-1));
const refitted = (editors, id) => editors.some((e) => e.log.some((c) => c.do === 'refit' && c.ids.includes(id)));

// ------------------------------------------------------------------ all of them

const app = new AppProcess(args.client);
let running = true;
const finish = async (code) => {
  running = false;
  app.child.kill();
  await server.stop('SIGKILL');
  rmSync(server.dataDir, { recursive: true, force: true });
  process.exit(code);
};
process.on('SIGINT', () => void finish(1));
process.on('SIGTERM', () => void finish(1));
process.on('unhandledRejection', (err) => console.error('unhandled:', err));

await server.start();
const slots = Array.from({ length: SLOTS }, (_, i) => new Slot(i + 1, app));
await Promise.all(slots.map((s) => s.setUp()));

const totals = { edits: 0, elements: 0, files: 0, restarts: 0, crashes: 0, viewers: 0, files2: 0, refused: 0, twice: 0 };
const outage = (async () => {
  const random = rng(FIRST);
  while (running) {
    await wait(2500 + 5000 * random());
    if (!running) return;
    const crash = random() < Number(args.crash);
    totals[crash ? 'crashes' : 'restarts']++;
    outages.push(`${Math.round(performance.now())} ${crash ? 'crash' : 'stop'}`);
    await server.stop(crash ? 'SIGKILL' : 'SIGTERM');
    await wait(300 * random());
    if (running) await server.start();
    outages.push(`${Math.round(performance.now())} up`);
  }
})();
outage.catch((err) => (console.error(err), void finish(1)));

let next = FIRST;
const failed = [];
const t0 = performance.now();
await Promise.all(
  slots.map(async (slot) => {
    while (next < FIRST + SEEDS) {
      const seed = next++;
      let result;
      try {
        result = await slot.run(seed);
      } catch (err) {
        result = { problems: [err.stack ?? String(err)], stats: { edits: 0, elements: 0, files: 0 } };
      }
      for (const k of ['edits', 'elements', 'files']) totals[k] += result.stats[k];
      if (result.problems.length > 0) {
        failed.push(seed);
        console.log(`seed ${seed}: ${result.problems.slice(0, 4).join('\n    ')}`);
        if (args.verbose && result.trace) console.log(result.trace());
      }
    }
  }),
);
const proxies = slots.flatMap((s) => s.windows.map((w) => w.proxy.stats));
const sum = (k) => proxies.reduce((n, p) => n + p[k], 0);
console.log(
  `${SEEDS - failed.length} of ${SEEDS} seeds converged in ${Math.round((performance.now() - t0) / 1000)} s ` +
    `(${totals.edits} edits, ${totals.elements} elements and ${totals.files} files at the end; ${sum('requests')} requests, ${sum('lost')} lost, ` +
    `${sum('broken')} streams broken; ${totals.restarts} restarts, ${totals.crashes} crashes; web windows helped: ${totals.viewers} viewers, ${totals.files2} with files missing, ${totals.refused} with a file not uploaded; ${totals.twice} times a window's batch was carried out twice)${failed.length ? `; failed: ${failed.join(' ')}` : ''}`,
);
await finish(failed.length > 0 ? 1 : 0);
