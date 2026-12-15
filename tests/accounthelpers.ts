/** A fake QuickWB server behind a fake fetch, following server/protocol.ts closely enough for the client tests. */
import { createApi, type Api } from '../src/account/api';

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export interface FakeBoard {
  id: string;
  name: string;
  version: number;
  updatedAt: number;
  data: unknown;
  assets: Map<string, { name: string; mime: string; blob: Blob }>;
}

/** What to do instead of the normal answer: an HTTP status, or no answer at all. */
export type Fault = { status: number; code?: string } | 'network' | 'lost-answer';

export class FakeServer {
  readonly calls: Call[] = [];
  readonly boards = new Map<string, FakeBoard>();
  settings: { apiKey: string; model: string } | null = null;
  user: { id: string; username: string } | null = { id: 'u1', username: 'alice' };
  /** Queued faults per "METHOD path-prefix"; each is used once. */
  private readonly faults: { match: string; fault: Fault }[] = [];
  /** Requests matching this wait until release() is called. */
  private held: { match: string; wait: Promise<void>; release: () => void } | null = null;
  private seq = 0;
  private inFlight = 0;
  maxInFlight = 0;

  readonly api: Api = createApi({ fetch: (url, init) => this.fetch(url, init), base: 'http://host/sub/index.html' });

  addBoard(board: Partial<FakeBoard> & { id: string }): FakeBoard {
    const full: FakeBoard = { name: board.id, version: 0, updatedAt: 1, data: null, assets: new Map(), ...board };
    this.boards.set(full.id, full);
    return full;
  }

  fail(match: string, ...faults: Fault[]): void {
    for (const fault of faults) this.faults.push({ match, fault });
  }

  hold(match: string): () => void {
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.held = { match, wait, release };
    return release;
  }

  /** "METHOD path" of every request, in order. */
  log(): string[] {
    return this.calls.map((c) => `${c.method} ${c.path}`);
  }

  private async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? 'GET';
    const path = new URL(url).pathname.replace('/sub/api/', '');
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body;
    this.calls.push({ method, path, headers, body });
    const key = `${method} ${path}`;
    this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
    try {
      if (this.held && key.startsWith(this.held.match)) {
        const { wait } = this.held;
        this.held = null;
        await wait;
      }
      const i = this.faults.findIndex((f) => key.startsWith(f.match));
      const fault = i >= 0 ? this.faults.splice(i, 1)[0].fault : null;
      if (fault === 'network') throw new TypeError('fetch failed');
      if (fault === 'lost-answer') {
        this.route(method, path, headers, body);
        throw new TypeError('fetch failed');
      }
      if (fault) return this.error(fault.status, fault.code ?? 'error');
      return this.route(method, path, headers, body);
    } finally {
      this.inFlight--;
    }
  }

  private error(status: number, code: string, version?: number): Response {
    return Response.json({ error: { code, message: code, version } }, { status });
  }

  private meta(b: FakeBoard): object {
    return { id: b.id, name: b.name, version: b.version, updatedAt: b.updatedAt };
  }

  private route(method: string, path: string, headers: Record<string, string>, body: unknown): Response {
    const none = new Response(null, { status: 204 });
    if (path === 'session') return Response.json({ app: 'quickwb', user: this.user, signupAllowed: true });
    if (!this.user) return this.error(401, 'unauthenticated');
    if (path === 'settings') {
      if (method === 'GET') return Response.json({ settings: this.settings });
      this.settings = body as FakeServer['settings'];
      return none;
    }
    const [root, id, sub, assetId] = path.split('/').map(decodeURIComponent);
    if (root !== 'boards') return this.error(404, 'not_found');
    if (id === undefined) {
      if (method === 'GET') return Response.json({ boards: [...this.boards.values()].map((b) => this.meta(b)) });
      const board = this.addBoard({ id: `new${++this.seq}`, name: (body as { name: string }).name });
      return Response.json(this.meta(board), { status: 201 });
    }
    const board = this.boards.get(id);
    if (!board) return this.error(404, 'not_found');
    if (sub === 'assets') {
      if (method === 'PUT') {
        board.assets.set(assetId, {
          name: decodeURIComponent(headers['x-asset-name']),
          mime: headers['x-asset-mime'],
          blob: body as Blob,
        });
        return none;
      }
      const asset = board.assets.get(assetId);
      return asset ? new Response(asset.blob) : this.error(404, 'not_found');
    }
    if (method === 'DELETE') {
      this.boards.delete(id);
      return none;
    }
    if (method === 'PATCH') {
      board.name = (body as { name: string }).name;
      return Response.json(this.meta(board));
    }
    if (method === 'GET') {
      const assets = [...board.assets].map(([aid, a]) => ({ id: aid, name: a.name, mime: a.mime, size: a.blob.size }));
      return Response.json({ meta: this.meta(board), data: board.data, assets });
    }
    const save = body as { version: number; data: unknown; assetIds: string[] };
    if (save.version !== board.version) return this.error(409, 'conflict', board.version);
    board.version++;
    board.updatedAt++;
    board.data = save.data;
    for (const aid of [...board.assets.keys()]) if (!save.assetIds.includes(aid)) board.assets.delete(aid);
    return Response.json({
      version: board.version,
      updatedAt: board.updatedAt,
      missingAssets: save.assetIds.filter((aid) => !board.assets.has(aid)),
    });
  }
}
