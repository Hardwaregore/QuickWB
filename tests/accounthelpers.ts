/**
 * A fake QuickWB server behind a fake fetch, following server/protocol*.ts
 * closely enough for the client tests: accounts and sessions (one signed-in
 * user at a time), boards with members, links, organizations and per-person
 * views, profiles, organizations, pooled keys, access tokens, admin routes,
 * LaTeX, and live rooms whose event streams a test can drive.
 *
 * Everything is in memory and simplified (no encryption, no rate limits, no
 * byte budgets). Tests reach in through the public fields and helpers.
 */
import {
  AI_TOOLS,
  LINK_HEADER,
  type AccountSettings,
  type AiTool,
  type BoardAccessInfo,
  type BoardRole,
  type BoardView,
  type PublicUser,
  type User,
  type UserRole,
} from '../server/protocol';
import type { AuditEntry, ServerSettings, UserStatus } from '../server/protocol-admin';
import type { KeyGrantState, PoolStatus, Spend, SpendLimits } from '../server/protocol-ai';
import { applyOps, docElements, docFrom, parseOps, type LiveDoc } from '../server/liveops';
import { LIVE_KEY_HEADER, type LiveAck, type LiveBatch, type LiveEvent, type LiveOp, type LivePeer, type LivePresence } from '../server/protocol-live';
import type { AccessToken, TokenScope } from '../server/protocol-mcp';
import {
  DEFAULT_ORG_POLICY,
  type MemberAccess,
  type OrgMember,
  type OrgPolicy,
  type OrgRole,
  type OrgSummary,
  type ShareRole,
} from '../server/protocol-sharing';
import { createApi, type Api } from '../src/account/api';
import type { SyncStatus } from '../src/account/sync';
import { LiveSync, type LiveSyncEvent, type LiveSyncOptions, type LiveTimers } from '../src/collab/livesync';
import { sanitizeElements } from '../src/core/serialize';
import { Store } from '../src/core/store';

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export interface FakeUser {
  id: string;
  username: string;
  displayName: string;
  avatar: number;
  role: UserRole;
  status: UserStatus;
  banReason: string;
  quotaBytes: number | null;
  createdAt: number;
  lastSeen: number;
  password: string;
  /** No key pair yet: inviting them answers 409 'not_ready'. */
  notReady: boolean;
}

export interface FakeLink {
  role: ShareRole;
  token: string;
  createdAt: number;
}

export interface FakeBoard {
  id: string;
  name: string;
  version: number;
  updatedAt: number;
  data: unknown;
  assets: Map<string, { name: string; mime: string; blob: Blob }>;
  ownerId: string;
  orgId: string | null;
  /** userId -> role */
  members: Map<string, { role: ShareRole; addedAt: number; viaLink?: string | null }>;
  /** linkId -> link */
  links: Map<string, FakeLink>;
  /** Organization boards: per-member exceptions (userId -> access). */
  access: Map<string, MemberAccess>;
  /** userId -> that person's own view. */
  views: Map<string, BoardView>;
  aiOff: AiTool[];
  /** Counts as shared even without members, links or an organization. */
  shared: boolean;
  /** Where the live room stands (the stored position while no room is open). */
  epoch: string;
  seq: number;
  /** Accepted batches the room can replay (at most FakeServer.liveLogLimit). */
  log: FakeLogEntry[];
  /** The open room's elements (liveops.ts), or null while no room is open. */
  room: LiveDoc | null;
  /** The last sequence number saved into `data` (in `epoch`). */
  savedSeq: number;
  /** Answers already given, by `${peer} ${batchId}` (a retried batch gets the first one). */
  acks: Map<string, LiveAck>;
}

export interface FakeLogEntry {
  readonly seq: number;
  readonly from: string;
  readonly ops: readonly LiveOp[];
  /** Set for a posted batch: its sender gets 'ack' in a replay. */
  readonly batch?: string;
  readonly ignored: readonly string[];
}

export interface FakeOrgMember {
  role: OrgRole;
  status: 'invited' | 'active';
  access: MemberAccess;
  ai: Partial<Record<AiTool, boolean>>;
  invitedBy: string | null;
  joinedAt: number;
}

export interface FakeKey {
  id: string;
  ownerId: string;
  label: string;
  apiKey: string;
  enabled: boolean;
  limits: SpendLimits;
  /** userId -> own grant (limits null = the key's defaults) */
  grants: Map<string, { enabled: boolean; limits: SpendLimits | null }>;
  /** userId -> micros spent */
  spent: Map<string, Spend>;
  createdAt: number;
}

export interface FakeOrg {
  id: string;
  name: string;
  policy: OrgPolicy;
  members: Map<string, FakeOrgMember>;
  keys: Map<string, FakeKey>;
  createdAt: number;
}

export interface FakeToken extends AccessToken {
  readonly secret: string;
}

/** What to do instead of the normal answer: an HTTP status, or no answer at all. */
export type Fault = { status: number; code?: string } | 'network' | 'lost-answer';

type Who = { kind: 'user'; user: FakeUser } | { kind: 'link'; boardId: string; linkId: string; role: ShareRole };

const NO_LIMITS: SpendLimits = { dailyCents: null, weeklyCents: null, monthlyCents: null };
const NOTHING_SPENT: Spend = { day: 0, week: 0, month: 0 };
const ROLE_RANK: Record<BoardRole, number> = { viewer: 0, editor: 1, owner: 2 };
export const FAKE_PDF = '%PDF-1.4\n% fake figure\n';

const END = Symbol('end');

function elementsOf(data: unknown): Record<string, unknown>[] {
  const doc = (data as { document?: { elements?: unknown } } | null)?.document;
  return Array.isArray(doc?.elements) ? (doc.elements as Record<string, unknown>[]) : [];
}

/**
 * One open GET .../live stream. `send` writes an event as the server would;
 * `raw` writes any text (to test the parser); `end` / `error` stop it.
 */
export class FakeLiveStream {
  readonly boardId: string;
  readonly peer: string;
  readonly epoch: string;
  readonly seq: number;
  readonly who: Who;
  /** Its peer key (hello.key), as the real server keeps it. */
  readonly key: string;
  closed = false;
  /** While true, what the server writes waits in `pending` until deliver() (a slow network). */
  held = false;
  readonly pending: (string | typeof END)[] = [];
  private readonly encoder = new TextEncoder();
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  readonly body: ReadableStream<Uint8Array>;
  private readonly onClose: () => void;

  constructor(init: { boardId: string; peer: string; epoch: string; seq: number; who: Who; key: string; onClose: () => void }) {
    this.boardId = init.boardId;
    this.peer = init.peer;
    this.epoch = init.epoch;
    this.seq = init.seq;
    this.who = init.who;
    this.key = init.key;
    this.onClose = init.onClose;
    this.body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => this.finish(),
    });
  }

  get userId(): string | null {
    return this.who.kind === 'user' ? this.who.user.id : null;
  }

  get linkId(): string | null {
    return this.who.kind === 'link' ? this.who.linkId : null;
  }

  raw(text: string): void {
    if (this.closed) return;
    if (this.held) this.pending.push(text);
    else this.controller?.enqueue(this.encoder.encode(text));
  }

  /** Passes on up to `n` held writes (an end of the stream counts as one); returns how many. */
  deliver(n = Infinity): number {
    let k = 0;
    while (k < n && this.pending.length > 0 && !this.closed) {
      const next = this.pending.shift()!;
      k++;
      if (next === END) this.close();
      else this.controller?.enqueue(this.encoder.encode(next));
    }
    return k;
  }

  send(event: LiveEvent): void {
    this.raw(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  comment(text = 'ping'): void {
    this.raw(`: ${text}\n\n`);
  }

  /** Ends the stream after what is still held. */
  end(): void {
    if (this.closed) return;
    if (this.held) this.pending.push(END);
    else this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.controller?.close();
    this.finish();
  }

  error(reason: unknown = new TypeError('connection reset')): void {
    if (this.closed) return;
    this.controller?.error(reason);
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }
}

export class FakeServer {
  readonly calls: Call[] = [];
  readonly users = new Map<string, FakeUser>();
  readonly boards = new Map<string, FakeBoard>();
  readonly orgs = new Map<string, FakeOrg>();
  readonly tokens = new Map<string, FakeToken>();
  readonly streams: FakeLiveStream[] = [];
  /** Accepted live batches and presence posts, in order. */
  readonly batches: { boardId: string; batch: LiveBatch }[] = [];
  readonly presence: { boardId: string; presence: LivePresence }[] = [];
  readonly audit: AuditEntry[] = [];
  readonly latexSources: string[] = [];
  /** Users whose sessions an admin ended. */
  readonly signedOut: string[] = [];
  settings: AccountSettings | null = null;
  serverSettings: ServerSettings = { signup: 'open', maxUsers: 100, defaultQuotaBytes: 1024 ** 3 };
  features = { latex: true };
  /** Send 'hello' (and the replay) as soon as a live stream opens. */
  liveHello = true;
  /** Peer keys handed out so far (they are made from this count, so tests see the same ones every run). */
  private keyCount = 0;
  /** Save a room (and send 'saved') right after every batch; when false, tests call saveRoom(). */
  liveAutoSave = true;
  /** Batches a room keeps for replay. */
  liveLogLimit = 1000;
  /** Keep the answer to each peer's newest batch only, as the real room does (a late repeat of an older one is done again); when false, of all. */
  liveNewestAnswerOnly = false;
  /** Largest board (JSON characters of its elements) a batch may grow it to; null = no limit. */
  liveMaxChars: number | null = null;
  /** New live streams start held (see FakeLiveStream.held). */
  holdStreams = false;
  /** Queued faults per "METHOD path-prefix"; each is used once. */
  private readonly faults: { match: string; fault: Fault }[] = [];
  /** Requests matching this wait until release() is called. */
  private held: { match: string; wait: Promise<void>; release: () => void } | null = null;
  /** The same for a request that is carried out at once: only its answer waits. */
  private heldAnswer: { match: string; wait: Promise<void> } | null = null;
  private seq = 0;
  private time = 1_000_000;
  private inFlight = 0;
  private currentId: string | null = 'u1';
  maxInFlight = 0;

  readonly api: Api;

  constructor(options: { linkToken?: string } = {}) {
    this.addUser({ id: 'u1', username: 'alice', role: 'admin' });
    this.api = this.client(options);
  }

  /** Another client of this server (for example a link guest's: `client({ linkToken })`). */
  client(options: { linkToken?: string } = {}): Api {
    return createApi({ fetch: (url, init) => this.fetch(url, init), base: 'http://host/sub/index.html', ...options });
  }

  /** The fake fetch itself, for a test that wraps it (to delay or drop requests and answers). */
  request(url: string, init?: RequestInit): Promise<Response> {
    return this.fetch(url, init);
  }

  /** The signed-in user, as GET /api/session reports it; set null to sign out, or a user to sign in as them. */
  get user(): User | null {
    const u = this.currentId === null ? undefined : this.users.get(this.currentId);
    return u ? this.self(u) : null;
  }

  set user(value: (Partial<FakeUser> & { id: string; username: string }) | null) {
    if (value === null) {
      this.currentId = null;
      return;
    }
    const existing = this.users.get(value.id);
    if (existing) Object.assign(existing, value);
    else this.addUser(value);
    this.currentId = value.id;
  }

  addUser(init: Partial<FakeUser> & { username: string }): FakeUser {
    const user: FakeUser = {
      id: init.id ?? `user-${++this.seq}`,
      displayName: '',
      avatar: 0,
      role: 'user',
      status: 'active',
      banReason: '',
      quotaBytes: null,
      createdAt: this.now(),
      lastSeen: 0,
      password: 'password',
      notReady: false,
      ...init,
    };
    this.users.set(user.id, user);
    return user;
  }

  signInAs(userId: string): void {
    if (!this.users.has(userId)) throw new Error(`no user ${userId}`);
    this.currentId = userId;
  }

  addBoard(board: Partial<FakeBoard> & { id: string }): FakeBoard {
    const full: FakeBoard = {
      name: board.id,
      version: 0,
      updatedAt: 1,
      data: null,
      assets: new Map(),
      ownerId: this.currentId ?? 'u1',
      orgId: null,
      members: new Map(),
      links: new Map(),
      access: new Map(),
      views: new Map(),
      aiOff: [],
      shared: false,
      epoch: `e-${board.id}`,
      seq: 0,
      log: [],
      room: null,
      savedSeq: board.seq ?? 0,
      acks: new Map(),
      ...board,
    };
    this.boards.set(full.id, full);
    return full;
  }

  /** Adds a share link and returns its token. */
  addLink(boardId: string, role: ShareRole, token = `tok${++this.seq}`): string {
    this.board(boardId).links.set(`l${++this.seq}`, { role, token, createdAt: this.now() });
    return token;
  }

  addOrg(init: Partial<FakeOrg> & { id: string; ownerId?: string }): FakeOrg {
    const ownerId = init.ownerId ?? this.currentId ?? 'u1';
    const org: FakeOrg = {
      name: init.id,
      policy: DEFAULT_ORG_POLICY,
      members: new Map([[ownerId, this.orgMember('owner', 'active', null)]]),
      keys: new Map(),
      createdAt: this.now(),
      ...init,
    };
    this.orgs.set(org.id, org);
    return org;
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

  /** The next request matching this is carried out, but its answer comes only once the returned function is called. */
  holdAnswer(match: string): () => void {
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.heldAnswer = { match, wait };
    return release;
  }

  /** "METHOD path" of every request, in order. */
  log(): string[] {
    return this.calls.map((c) => `${c.method} ${c.path}`);
  }

  /** Open live streams, of one board or all. */
  open(boardId?: string): FakeLiveStream[] {
    return this.streams.filter((s) => !s.closed && (boardId === undefined || s.boardId === boardId));
  }

  /**
   * The connection of `peer` breaks on the client's side only: its client sees
   * the stream fail while the server still holds a stream of that peer (as a
   * real server does until it notices), with the same principal and key.
   */
  strand(boardId: string, peer: string): void {
    const s = this.open(boardId).find((x) => x.peer === peer);
    if (!s) throw new Error(`no open stream of ${peer}`);
    this.streams.push(new FakeLiveStream({ boardId, peer, epoch: s.epoch, seq: s.seq, who: s.who, key: s.key, onClose: () => undefined }));
    s.error();
  }

  /** Sends an event to every open stream of a board, except `exceptPeer`'s. */
  broadcast(boardId: string, event: LiveEvent, exceptPeer?: string): void {
    for (const s of this.open(boardId)) if (s.peer !== exceptPeer) s.send(event);
  }

  /** A batch made on the server (as MCP does): applied, logged and relayed to everyone. Returns its seq. */
  remoteOps(boardId: string, ops: readonly LiveOp[], from = 'other-peer'): number {
    const board = this.board(boardId);
    const { seq, ignored } = this.accept(board, ops, from);
    this.broadcast(boardId, { type: 'ops', seq, from, ops }, from);
    void ignored;
    this.afterBatch(board);
    return seq;
  }

  /** The open room's elements (or the stored ones), bottom to top. */
  roomElements(boardId: string): unknown[] {
    const board = this.board(boardId);
    return board.room ? docElements(board.room) : elementsOf(board.data);
  }

  /** Saves the room into the stored board and sends 'saved'. */
  saveRoom(boardId: string): void {
    const board = this.board(boardId);
    if (!board.room) return;
    const data = (board.data ?? { document: { elements: [] }, prefs: null, theme: null }) as { document?: Record<string, unknown> };
    board.data = { ...data, document: { ...(data.document ?? {}), elements: docElements(board.room) } };
    board.savedSeq = board.seq;
    board.version++;
    board.updatedAt = this.now();
    this.broadcast(boardId, { type: 'saved', seq: board.seq });
  }

  /**
   * Starts the room anew, as after a server restart; open streams get 'bye'.
   *   'continue'   saved first: the next room continues the epoch and sequence numbers (no replay log)
   *   'new-epoch'  saved first, but the room cannot vouch for continuity: a new epoch (numbering from 0)
   *   'lose'       crashed: what was not saved is gone, and a new epoch starts
   */
  restartRoom(boardId: string, how: 'continue' | 'new-epoch' | 'lose' = 'new-epoch'): void {
    const board = this.board(boardId);
    if (how !== 'lose') this.saveRoom(boardId);
    for (const s of this.open(boardId)) {
      s.send({ type: 'bye' });
      s.end();
    }
    board.room = null;
    board.log = [];
    board.acks.clear();
    if (how === 'continue') return;
    board.epoch = `e-${boardId}-${++this.seq}`;
    board.seq = 0;
    board.savedSeq = 0;
  }

  private board(boardId: string): FakeBoard {
    const board = this.boards.get(boardId);
    if (!board) throw new Error(`no board ${boardId}`);
    return board;
  }

  private now(): number {
    return ++this.time;
  }

  private orgMember(role: OrgRole, status: 'invited' | 'active', invitedBy: string | null): FakeOrgMember {
    return { role, status, access: 'default', ai: {}, invitedBy, joinedAt: this.now() };
  }

  private publicUser(u: FakeUser | undefined): PublicUser {
    if (!u) return { id: 'gone', username: 'deleted', displayName: '', avatar: 0 };
    return { id: u.id, username: u.username, displayName: u.displayName, avatar: u.avatar };
  }

  private self(u: FakeUser): User {
    return { ...this.publicUser(u), role: u.role };
  }

  private byName(username: string): FakeUser | undefined {
    const wanted = username.toLowerCase();
    return [...this.users.values()].find((u) => u.username.toLowerCase() === wanted);
  }

  private async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const method = init.method ?? 'GET';
    const parsed = new URL(url);
    const path = parsed.pathname.replace('/sub/api/', '');
    const query = Object.fromEntries(parsed.searchParams);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : init.body;
    this.calls.push({ method, path, query, headers, body });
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
        this.route(method, path, query, headers, body, init.signal ?? null);
        throw new TypeError('fetch failed');
      }
      if (fault) return this.error(fault.status, fault.code ?? 'error');
      const answer = this.route(method, path, query, headers, body, init.signal ?? null);
      if (this.heldAnswer && key.startsWith(this.heldAnswer.match)) {
        const { wait } = this.heldAnswer;
        this.heldAnswer = null;
        await wait;
      }
      return answer;
    } finally {
      this.inFlight--;
    }
  }

  private error(status: number, code: string, version?: number): Response {
    return Response.json({ error: { code, message: code, version } }, { status });
  }

  private none(): Response {
    return new Response(null, { status: 204 });
  }

  private record(action: string, target: string, detail = ''): void {
    this.audit.unshift({ at: this.now(), actor: this.user?.username ?? '', action, target, detail });
  }

  // ---- boards and access ----

  private boardAccess(b: FakeBoard, who: Who): BoardAccessInfo | null {
    if (who.kind === 'link') return who.boardId === b.id ? { role: who.role, manage: false, via: 'link' } : null;
    const userId = who.user.id;
    if (b.ownerId === userId) return { role: 'owner', manage: true, via: 'owner' };
    const candidates: BoardAccessInfo[] = [];
    const member = b.members.get(userId);
    if (member) candidates.push({ role: member.role, manage: false, via: 'member' });
    const org = b.orgId ? this.orgs.get(b.orgId) : undefined;
    const om = org?.members.get(userId);
    if (org && om?.status === 'active') {
      if (om.role !== 'member') return { role: 'editor', manage: true, via: 'org' };
      let access: MemberAccess = b.access.get(userId) ?? om.access;
      if (access === 'default') access = org.policy.defaultAccess;
      if (access !== 'none') candidates.push({ role: access === 'edit' ? 'editor' : 'viewer', manage: false, via: 'org' });
    }
    return candidates.sort((x, y) => ROLE_RANK[y.role] - ROLE_RANK[x.role])[0] ?? null;
  }

  private isShared(b: FakeBoard): boolean {
    return b.shared || b.members.size > 0 || b.links.size > 0 || b.orgId !== null;
  }

  private meta(b: FakeBoard, who: Who): object {
    const org = b.orgId ? this.orgs.get(b.orgId) : undefined;
    return {
      id: b.id,
      name: b.name,
      version: b.version,
      updatedAt: b.updatedAt,
      access: this.boardAccess(b, who) ?? { role: 'viewer', manage: false, via: 'member' },
      owner: this.publicUser(this.users.get(b.ownerId)),
      org: org ? { id: org.id, name: org.name } : null,
      shared: this.isShared(b),
      withOthers: b.members.size > 0 || b.links.size > 0 || b.orgId !== null,
    };
  }

  private linkWho(headers: Record<string, string>): Who | null {
    const token = headers[LINK_HEADER];
    if (!token) return null;
    for (const b of this.boards.values()) {
      for (const [linkId, link] of b.links) if (link.token === token) return { kind: 'link', boardId: b.id, linkId, role: link.role };
    }
    return null;
  }

  private storage(userId: string): number {
    let bytes = 0;
    for (const b of this.boards.values()) {
      if (b.ownerId !== userId) continue;
      bytes += b.data === null ? 0 : JSON.stringify(b.data).length;
      for (const a of b.assets.values()) bytes += a.blob.size;
    }
    return bytes;
  }

  private route(
    method: string,
    path: string,
    query: Record<string, string>,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal | null,
  ): Response {
    const parts = path.split('/').map(decodeURIComponent);
    const [root] = parts;
    if (path === 'session') {
      const s = this.serverSettings.signup;
      return Response.json({ app: 'quickwb', user: this.user, signupAllowed: s !== 'closed', signup: s, features: { ...this.features } });
    }
    if (path === 'register' || path === 'login') return this.signIn(path, body as { username: string; password: string });
    if (path === 'logout') {
      this.currentId = null;
      return this.none();
    }
    if (root === 'users' && parts[2] === 'avatar') {
      const u = this.users.get(parts[1]);
      return u && u.avatar > 0 ? new Response(new Blob(['png'], { type: 'image/png' })) : this.error(404, 'not_found');
    }
    const me = this.currentId === null ? undefined : this.users.get(this.currentId);
    const link = this.linkWho(headers);
    if (path === 'share') {
      if (!link || link.kind !== 'link') return this.error(404, 'not_found');
      const b = this.board(link.boardId);
      return Response.json({ boardId: b.id, boardName: b.name, role: link.role, owner: this.publicUser(this.users.get(b.ownerId)) });
    }
    if (root === 'boards' && parts[1] !== undefined && !me) {
      // Link guests: the link's board, its files and its live room only.
      const b = this.boards.get(parts[1]);
      if (!link || !b || this.boardAccess(b, link) === null) return this.error(link ? 404 : 401, link ? 'not_found' : 'unauthenticated');
      const sub = parts[2];
      if (sub === undefined && method === 'GET') return this.boardRoute(method, parts, body, b, link, query, signal);
      if (sub === 'assets' || sub === 'live') return this.boardRoute(method, parts, body, b, link, query, signal, headers);
      return this.error(401, 'unauthenticated');
    }
    if (!me) return this.error(401, 'unauthenticated');
    const who: Who = { kind: 'user', user: me };
    switch (root) {
      case 'password':
        return this.none();
      case 'account':
        this.users.delete(me.id);
        this.currentId = null;
        return this.none();
      case 'settings':
        if (method === 'GET') return Response.json({ settings: this.settings });
        this.settings = body as AccountSettings;
        return this.none();
      case 'profile':
        return this.profileRoute(method, parts, me, body);
      case 'users': {
        if (parts[1] !== 'lookup') return this.error(404, 'not_found');
        const u = this.byName(query.name ?? '');
        return u && u.status === 'active' ? Response.json(this.publicUser(u)) : this.error(404, 'user_not_found');
      }
      case 'share':
        return this.join(me, link);
      case 'boards':
        return this.boardsRoute(method, parts, body, who, query, signal, headers);
      case 'orgs':
        return this.orgsRoute(method, parts, body, me);
      case 'ai':
        if (parts[1] === 'pool') {
          const org = this.orgs.get(query.org ?? '');
          if (!org || org.members.get(me.id)?.status !== 'active') return this.error(404, 'not_found');
          return Response.json(this.pool(org, me.id));
        }
        return this.error(404, 'not_found');
      case 'tokens':
        return this.tokensRoute(method, parts, body, me);
      case 'latex':
        return this.latex(body as { source: string });
      case 'admin':
        if (me.role !== 'admin') return this.error(403, 'forbidden');
        return this.adminRoute(method, parts, body, me);
      default:
        return this.error(404, 'not_found');
    }
  }

  private signIn(path: 'register' | 'login', c: { username: string; password: string }): Response {
    if (path === 'register') {
      if (this.serverSettings.signup === 'closed') return this.error(403, 'signup_disabled');
      if (this.byName(c.username)) return this.error(409, 'username_taken');
      const pending = this.serverSettings.signup === 'approval';
      const u = this.addUser({ username: c.username, password: c.password, status: pending ? 'pending' : 'active' });
      if (pending) return Response.json({ pending: true }, { status: 202 });
      this.currentId = u.id;
      return Response.json({ user: this.self(u) }, { status: 201 });
    }
    const u = this.byName(c.username);
    if (!u || u.password !== c.password) return this.error(401, 'bad_credentials');
    if (u.status === 'pending') return this.error(403, 'pending_approval');
    if (u.status === 'banned') return this.error(403, 'banned');
    this.currentId = u.id;
    return Response.json({ user: this.self(u) });
  }

  private profileRoute(method: string, parts: string[], me: FakeUser, body: unknown): Response {
    if (parts[1] === 'avatar') {
      if (method === 'PUT') me.avatar++;
      else me.avatar = 0;
      return Response.json(this.self(me));
    }
    if (method === 'PATCH') {
      me.displayName = String((body as { displayName: unknown }).displayName ?? '').trim();
      return Response.json(this.self(me));
    }
    const owned = [...this.boards.values()].filter((b) => b.ownerId === me.id).length;
    return Response.json({
      user: this.self(me),
      createdAt: me.createdAt,
      storageBytes: this.storage(me.id),
      quotaBytes: me.quotaBytes ?? this.serverSettings.defaultQuotaBytes,
      boards: owned,
    });
  }

  private join(me: FakeUser, link: Who | null): Response {
    if (!link || link.kind !== 'link') return this.error(404, 'not_found');
    const b = this.board(link.boardId);
    const had = this.boardAccess(b, { kind: 'user', user: me });
    if (!had || ROLE_RANK[had.role] < ROLE_RANK[link.role]) b.members.set(me.id, { role: link.role, addedAt: this.now(), viaLink: link.linkId });
    return Response.json(this.meta(b, { kind: 'user', user: me }));
  }

  private boardsRoute(
    method: string,
    parts: string[],
    body: unknown,
    who: Who & { kind: 'user' },
    query: Record<string, string>,
    signal: AbortSignal | null,
    headers: Record<string, string>,
  ): Response {
    const id = parts[1];
    if (id === undefined) {
      if (method === 'GET') {
        const boards = [...this.boards.values()].filter((b) => this.boardAccess(b, who) !== null);
        return Response.json({ boards: boards.map((b) => this.meta(b, who)) });
      }
      const { name, orgId } = body as { name: string; orgId?: string };
      if (orgId !== undefined) {
        const org = this.orgs.get(orgId);
        const om = org?.members.get(who.user.id);
        if (!org || om?.status !== 'active') return this.error(404, 'not_found');
        if (om.role === 'member' && !org.policy.membersCreateBoards) return this.error(403, 'forbidden');
      }
      const board = this.addBoard({ id: `new${++this.seq}`, name, ownerId: who.user.id, orgId: orgId ?? null });
      return Response.json(this.meta(board, who), { status: 201 });
    }
    const board = this.boards.get(id);
    // A session that cannot open the board falls back to a link it carries.
    const link = this.linkWho(headers);
    const viaLink = board && this.boardAccess(board, who) === null && link && this.boardAccess(board, link) ? link : null;
    if (!board || (this.boardAccess(board, who) === null && !viaLink)) return this.error(404, 'not_found');
    return this.boardRoute(method, parts, body, board, viaLink ?? who, query, signal, headers);
  }

  private boardRoute(
    method: string,
    parts: string[],
    body: unknown,
    board: FakeBoard,
    who: Who,
    query: Record<string, string>,
    signal: AbortSignal | null,
    headers: Record<string, string> = {},
  ): Response {
    const access = this.boardAccess(board, who)!;
    const canEdit = access.role !== 'viewer';
    const [, , sub, subId] = parts;
    switch (sub) {
      case 'assets': {
        if (method === 'PUT') {
          if (!canEdit) return this.error(403, 'read_only');
          board.assets.set(subId, {
            name: decodeURIComponent(headers['x-asset-name']),
            mime: headers['x-asset-mime'],
            blob: body as Blob,
          });
          if (board.room && docElements(board.room).some((e) => e['assetId'] === subId)) this.broadcast(board.id, { type: 'asset', id: subId });
          return this.none();
        }
        const asset = board.assets.get(subId);
        return asset ? new Response(asset.blob) : this.error(404, 'not_found');
      }
      case 'live':
        return this.liveRoute(method, subId, body, board, who, access, query, signal, headers);
      case 'view':
        if (who.kind !== 'user') return this.error(401, 'unauthenticated');
        board.views.set(who.user.id, body as BoardView);
        return this.none();
      case 'sharing':
      case 'members':
      case 'links':
      case 'org':
      case 'access':
        return this.sharingRoute(method, sub, subId, body, board, who as Who & { kind: 'user' }, access, query);
      case undefined:
        break;
      default:
        return this.error(404, 'not_found');
    }
    if (method === 'DELETE') {
      if (!access.manage) return this.error(403, 'forbidden');
      this.drop(board.id, 'all', 'gone');
      this.boards.delete(board.id);
      return this.none();
    }
    if (method === 'PATCH') {
      if (!access.manage) return this.error(403, 'forbidden');
      board.name = (body as { name: string }).name;
      this.broadcast(board.id, { type: 'meta', name: board.name });
      return Response.json(this.meta(board, who));
    }
    if (method === 'GET') {
      const assets = [...board.assets].map(([aid, a]) => ({ id: aid, name: a.name, mime: a.mime, size: a.blob.size }));
      const shared = this.isShared(board);
      let data = board.data;
      if (board.room) {
        const d = (board.data ?? { document: { elements: [] }, prefs: null, theme: null }) as { document?: Record<string, unknown> };
        data = { ...d, document: { ...(d.document ?? {}), elements: docElements(board.room) } };
      }
      return Response.json({
        meta: this.meta(board, who),
        data: structuredClone(data),
        assets,
        live: shared ? { epoch: board.epoch, seq: board.seq } : null,
        view: who.kind === 'user' ? (board.views.get(who.user.id) ?? null) : null,
        aiOff: board.aiOff,
      });
    }
    if (!canEdit) return this.error(403, 'read_only');
    const save = body as { version: number; data: unknown; assetIds: string[] };
    if (this.isShared(board) || board.room || this.open(board.id).length > 0) return this.error(409, 'shared');
    if (save.version !== board.version) return this.error(409, 'conflict', board.version);
    board.version++;
    board.updatedAt++;
    board.data = save.data;
    // Stored outside a room: a new epoch.
    board.epoch = `e-${board.id}-${++this.seq}`;
    board.seq = board.savedSeq = 0;
    board.log = [];
    for (const aid of [...board.assets.keys()]) if (!save.assetIds.includes(aid)) board.assets.delete(aid);
    return Response.json({
      version: board.version,
      updatedAt: board.updatedAt,
      missingAssets: save.assetIds.filter((aid) => !board.assets.has(aid)),
    });
  }

  // ---- sharing ----

  private sharingRoute(
    method: string,
    sub: string,
    subId: string | undefined,
    body: unknown,
    board: FakeBoard,
    who: Who & { kind: 'user' },
    access: BoardAccessInfo,
    query: Record<string, string> = {},
  ): Response {
    const owner = this.publicUser(this.users.get(board.ownerId));
    const org = board.orgId ? this.orgs.get(board.orgId) : undefined;
    const outsideSharing = org ? org.policy.outsideSharing : true;
    const member = (userId: string) => {
      const m = board.members.get(userId)!;
      return { user: this.publicUser(this.users.get(userId)), role: m.role, addedAt: m.addedAt, viaLink: m.viaLink ?? null };
    };
    if (sub === 'sharing') {
      if (!access.manage) return Response.json({ you: access.role, owner, members: [], links: [], overrides: [], outsideSharing });
      return Response.json({
        you: access.role,
        owner,
        members: [...board.members.keys()].map(member),
        links: [...board.links].map(([id, l]) => ({ id, role: l.role, token: l.token, createdAt: l.createdAt })),
        overrides: [...board.access].map(([userId, a]) => ({ user: this.publicUser(this.users.get(userId)), access: a })),
        outsideSharing,
      });
    }
    const self = sub === 'members' && method === 'DELETE' && subId === who.user.id;
    if (sub === 'org') {
      if (board.ownerId !== who.user.id) return this.error(403, 'forbidden');
      const orgId = (body as { orgId: string | null }).orgId;
      if (orgId !== null) {
        const target = this.orgs.get(orgId);
        const mine = target?.members.get(who.user.id);
        if (!target || mine?.status !== 'active') return this.error(404, 'not_found');
        // As server/orgs.ts mayAddBoards.
        if (mine.role === 'member' && !target.policy.membersCreateBoards) return this.error(403, 'forbidden');
      }
      board.orgId = orgId;
      return Response.json(this.meta(board, who));
    }
    if (!access.manage && !self) return this.error(403, 'forbidden');
    if (sub === 'members') {
      if (method === 'POST') {
        const { username, role } = body as { username: string; role: ShareRole };
        if (!outsideSharing) return this.error(403, 'forbidden');
        const u = this.byName(username);
        if (!u || u.status !== 'active') return this.error(404, 'user_not_found');
        if (u.id === board.ownerId || board.members.has(u.id)) return this.error(409, 'already_member');
        if (u.notReady) return this.error(409, 'not_ready');
        board.members.set(u.id, { role, addedAt: this.now() });
        return Response.json(member(u.id));
      }
      if (!subId || !board.members.has(subId)) return this.error(404, 'not_found');
      if (method === 'PATCH') {
        board.members.get(subId)!.role = (body as { role: ShareRole }).role;
        this.drop(board.id, { userId: subId }, 'role');
        return Response.json(member(subId));
      }
      board.members.delete(subId);
      this.drop(board.id, { userId: subId }, 'gone');
      return this.none();
    }
    if (sub === 'links') {
      if (method === 'POST') {
        if (!outsideSharing) return this.error(403, 'forbidden');
        const role = (body as { role: ShareRole }).role;
        const linkId = `l${++this.seq}`;
        const link = { role, token: `tok${++this.seq}`, createdAt: this.now() };
        board.links.set(linkId, link);
        return Response.json({ id: linkId, ...link }, { status: 201 });
      }
      if (!subId || !board.links.delete(subId)) return this.error(404, 'not_found');
      this.drop(board.id, { linkId: subId }, 'gone');
      if (query.members !== 'keep') {
        for (const [userId, m] of [...board.members]) {
          if (m.viaLink !== subId) continue;
          board.members.delete(userId);
          this.drop(board.id, { userId }, 'gone');
        }
      }
      return this.none();
    }
    // access
    if (!board.orgId || !subId) return this.error(404, 'not_found');
    const a = (body as { access: MemberAccess }).access;
    if (a === 'default') board.access.delete(subId);
    else board.access.set(subId, a);
    return this.none();
  }

  /** Ends the streams whose access changed, as the server's LiveHub.drop does. */
  drop(boardId: string, who: { userId?: string; linkId?: string } | 'all', change: 'role' | 'gone'): void {
    for (const s of this.open(boardId)) {
      if (who !== 'all' && !(who.userId !== undefined && s.userId === who.userId) && !(who.linkId !== undefined && s.linkId === who.linkId)) continue;
      s.send({ type: 'access', change });
      s.end();
    }
  }

  // ---- live ----

  private peerOf(s: FakeLiveStream): LivePeer {
    const u = s.userId ? this.users.get(s.userId) : undefined;
    const access = this.boardAccess(this.board(s.boardId), s.who);
    return {
      peer: s.peer,
      userId: u?.id ?? '',
      name: u ? u.displayName || u.username : 'Guest',
      avatar: u?.avatar ?? 0,
      color: '#3366cc',
      canEdit: access !== null && access.role !== 'viewer',
    };
  }

  private sameWho(a: Who, b: Who): boolean {
    if (a.kind === 'user') return b.kind === 'user' && a.user.id === b.user.id;
    return b.kind === 'link' && a.linkId === b.linkId;
  }

  private openRoom(board: FakeBoard): LiveDoc {
    board.room ??= docFrom(elementsOf(board.data));
    return board.room;
  }

  private liveRoute(
    method: string,
    action: string | undefined,
    body: unknown,
    board: FakeBoard,
    who: Who,
    access: BoardAccessInfo,
    query: Record<string, string>,
    signal: AbortSignal | null,
    headers: Record<string, string>,
  ): Response {
    // The peer key the request carries (protocol-live.ts PEER KEYS), as the real server reads it.
    const given = /^[0-9a-f]{32}$/.test(headers[LIVE_KEY_HEADER] ?? '') ? headers[LIVE_KEY_HEADER] : null;
    /** Posts: the stream of `peer` must be the caller's (else unknown_peer) and carry the request's key (else peer_taken). */
    const holder = (peer: string): Response | null => {
      const mine = this.open(board.id).filter((s) => s.peer === peer && this.sameWho(s.who, who));
      if (mine.length === 0) return this.error(409, 'unknown_peer');
      return mine.some((s) => s.key === given) ? null : this.error(409, 'peer_taken');
    };
    if (action === undefined && method === 'GET') {
      const peer = query.peer ?? '';
      const taken = this.open(board.id).filter((s) => s.peer === peer);
      // Guests on one link are one principal: only the key tells them apart.
      if (taken.some((s) => !this.sameWho(s.who, who) || s.key !== given)) return this.error(409, 'peer_taken');
      const key = taken[0]?.key ?? given ?? (++this.keyCount).toString(16).padStart(32, '0');
      for (const old of taken) {
        old.send({ type: 'bye' });
        old.end();
      }
      const stream = new FakeLiveStream({
        boardId: board.id,
        peer,
        epoch: query.epoch ?? '',
        seq: Number(query.seq ?? 0),
        who,
        key,
        onClose: () => {
          if (!this.open(board.id).some((s) => s.peer === stream.peer)) this.broadcast(board.id, { type: 'leave', peer: stream.peer }, stream.peer);
        },
      });
      stream.held = this.holdStreams;
      signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')), { once: true });
      const others = this.open(board.id).filter((s) => s.peer !== peer);
      this.streams.push(stream);
      this.openRoom(board);
      if (this.liveHello) {
        const first = board.log[0]?.seq ?? board.seq + 1;
        const replay = stream.epoch === board.epoch && stream.seq <= board.seq && (stream.seq >= first - 1 || stream.seq === board.seq);
        stream.send({
          type: 'hello',
          epoch: board.epoch,
          seq: board.seq,
          resync: !replay,
          saved: board.savedSeq,
          key: stream.key,
          you: this.peerOf(stream),
          peers: others.map((s) => this.peerOf(s)),
        });
        if (replay) {
          for (const b of board.log) {
            if (b.seq <= stream.seq) continue;
            if (b.batch !== undefined && b.from === stream.peer) stream.send({ type: 'ack', seq: b.seq, batch: b.batch, ignored: b.ignored });
            else stream.send({ type: 'ops', seq: b.seq, from: b.from, ops: b.ops });
          }
        }
      }
      this.broadcast(board.id, { type: 'join', peer: this.peerOf(stream) }, stream.peer);
      return new Response(stream.body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    }
    if (method !== 'POST') return this.error(404, 'not_found');
    if (action === 'presence') {
      const p = body as LivePresence;
      const refused = holder(p.peer);
      if (refused) return refused;
      this.presence.push({ boardId: board.id, presence: p });
      this.broadcast(board.id, { type: 'presence', peer: p.peer, cursor: p.cursor, selection: p.selection }, p.peer);
      return this.none();
    }
    if (action !== 'ops') return this.error(404, 'not_found');
    const batch = body as LiveBatch;
    if (access.role === 'viewer') return this.error(403, 'read_only');
    if (batch.epoch !== board.epoch) return this.error(409, 'stale_epoch');
    const refused = holder(batch.peer);
    if (refused) return refused;
    const key = `${batch.peer} ${batch.id}`;
    const earlier = board.acks.get(key);
    if (earlier) return Response.json(earlier);
    const ops = parseOps(batch.ops, 2000);
    if (!ops) return this.error(400, 'invalid');
    const room = this.openRoom(board);
    if (this.liveMaxChars !== null) {
      const before = JSON.stringify(docElements(room)).length;
      const trial: LiveDoc = { els: new Map(room.els), order: room.order.slice() };
      applyOps(trial, ops);
      const after = JSON.stringify(docElements(trial)).length;
      if (after > before && after > this.liveMaxChars) return this.error(413, 'too_large');
    }
    this.batches.push({ boardId: board.id, batch });
    const { seq, ignored } = this.accept(board, ops, batch.peer, batch.id);
    for (const s of this.open(board.id)) {
      if (s.peer === batch.peer) s.send({ type: 'ack', seq, batch: batch.id, ignored });
      else s.send({ type: 'ops', seq, from: batch.peer, ops });
    }
    const ack: LiveAck = { seq, missingAssets: (batch.assetIds ?? []).filter((a) => !board.assets.has(a)), ignored };
    if (this.liveNewestAnswerOnly) for (const k of [...board.acks.keys()]) if (k.startsWith(`${batch.peer} `)) board.acks.delete(k);
    board.acks.set(key, ack);
    this.afterBatch(board);
    return Response.json(ack);
  }

  /** Applies a batch to the room (liveops.ts, as the real room does) and logs it. */
  private accept(board: FakeBoard, ops: readonly LiveOp[], from: string, batch?: string): { seq: number; ignored: string[] } {
    const room = this.openRoom(board);
    const ignored = applyOps(room, ops);
    board.seq++;
    board.updatedAt = this.now();
    board.log.push({ seq: board.seq, from, ops, ignored, ...(batch !== undefined ? { batch } : {}) });
    if (board.log.length > this.liveLogLimit) board.log.splice(0, board.log.length - this.liveLogLimit);
    return { seq: board.seq, ignored };
  }

  private afterBatch(board: FakeBoard): void {
    if (this.liveAutoSave) this.saveRoom(board.id);
  }

  // ---- organizations and pooled keys ----

  private summary(org: FakeOrg, userId: string): OrgSummary {
    const m = org.members.get(userId)!;
    return {
      id: org.id,
      name: org.name,
      role: m.role,
      status: m.status,
      members: [...org.members.values()].filter((x) => x.status === 'active').length,
      invitedBy: m.status === 'invited' && m.invitedBy ? this.publicUser(this.users.get(m.invitedBy)) : null,
    };
  }

  private orgMemberView(org: FakeOrg, userId: string): OrgMember {
    const m = org.members.get(userId)!;
    return { user: this.publicUser(this.users.get(userId)), role: m.role, status: m.status, access: m.access, ai: m.ai, joinedAt: m.joinedAt };
  }

  private aiAllowed(org: FakeOrg, userId: string): AiTool[] {
    const m = org.members.get(userId);
    return AI_TOOLS.filter((t) => m?.ai[t] ?? org.policy.ai[t] ?? true);
  }

  private ownerBanned(org: FakeOrg): boolean {
    const owner = [...org.members].find(([, m]) => m.role === 'owner');
    return owner !== undefined && this.users.get(owner[0])?.status === 'banned';
  }

  private detail(org: FakeOrg, userId: string): object {
    const admin = org.members.get(userId)!.role !== 'member';
    const ids = [...org.members].filter(([, m]) => admin || m.status === 'active').map(([id]) => id);
    return {
      org: this.summary(org, userId),
      policy: org.policy,
      // As server/orgs.ts: a plain member sees only their own switches.
      members: ids.map((id) => {
        const view = this.orgMemberView(org, id);
        return admin || id === userId ? view : { ...view, access: 'default', ai: {} };
      }),
      aiAllowed: this.aiAllowed(org, userId),
      ownerBanned: admin && this.ownerBanned(org),
    };
  }

  private orgsRoute(method: string, parts: string[], body: unknown, me: FakeUser): Response {
    const [, orgId, sub, subId, subSub, grantUser] = parts;
    if (orgId === undefined) {
      if (method === 'GET') {
        const mine = [...this.orgs.values()].filter((o) => o.members.has(me.id));
        return Response.json({ orgs: mine.map((o) => this.summary(o, me.id)) });
      }
      const org = this.addOrg({ id: `org${++this.seq}`, name: (body as { name: string }).name, ownerId: me.id });
      return Response.json(this.summary(org, me.id), { status: 201 });
    }
    const org = this.orgs.get(orgId);
    const mine = org?.members.get(me.id);
    if (!org || !mine) return this.error(404, 'not_found');
    if (sub === 'accept' || sub === 'decline') {
      if (mine.status !== 'invited') return this.error(404, 'not_found');
      if (sub === 'decline') {
        org.members.delete(me.id);
        return this.none();
      }
      mine.status = 'active';
      mine.joinedAt = this.now();
      return Response.json(this.summary(org, me.id));
    }
    if (mine.status !== 'active') return this.error(404, 'not_found');
    const admin = mine.role !== 'member';
    if (sub === undefined) {
      if (method === 'GET') return Response.json(this.detail(org, me.id));
      if (method === 'PATCH') {
        if (!admin) return this.error(403, 'forbidden');
        const change = body as { name?: string; policy?: OrgPolicy };
        if (change.name !== undefined) org.name = change.name;
        if (change.policy !== undefined) org.policy = change.policy;
        return Response.json(this.detail(org, me.id));
      }
      if (mine.role !== 'owner') return this.error(403, 'forbidden');
      for (const b of this.boards.values()) if (b.orgId === org.id) b.orgId = null;
      this.orgs.delete(org.id);
      return this.none();
    }
    if (sub === 'members') {
      if (method === 'POST') {
        if (!admin) return this.error(403, 'forbidden');
        const { username, role } = body as { username: string; role: 'admin' | 'member' };
        const u = this.byName(username);
        if (!u || u.status !== 'active') return this.error(404, 'user_not_found');
        if (org.members.has(u.id)) return this.error(409, 'already_member');
        if (u.notReady) return this.error(409, 'not_ready');
        org.members.set(u.id, this.orgMember(role, 'invited', me.id));
        return Response.json(this.orgMemberView(org, u.id));
      }
      const target = subId === undefined ? undefined : org.members.get(subId);
      if (!subId || !target) return this.error(404, 'not_found');
      if (method === 'PATCH') {
        if (!admin) return this.error(403, 'forbidden');
        const change = body as { role?: OrgRole; access?: MemberAccess; ai?: Partial<Record<AiTool, boolean>> };
        if (change.role !== undefined && change.role !== target.role) {
          const takeOver = change.role === 'owner' && mine.role === 'admin' && subId === me.id && this.ownerBanned(org);
          if (mine.role !== 'owner' && !takeOver) return this.error(403, 'forbidden');
          if (change.role === 'owner') for (const m of org.members.values()) if (m.role === 'owner') m.role = 'admin';
          target.role = change.role;
          // As server/orgs.ts: made a plain member, the switches they had go unless this request sets them.
          if (change.role === 'member') {
            if (change.access === undefined) target.access = 'default';
            if (change.ai === undefined) target.ai = {};
          }
        }
        if (change.access !== undefined) target.access = change.access;
        if (change.ai !== undefined) target.ai = { ...change.ai };
        return Response.json(this.orgMemberView(org, subId));
      }
      if (!admin && subId !== me.id) return this.error(403, 'forbidden');
      if (target.role === 'owner') return this.error(409, 'owner');
      org.members.delete(subId);
      for (const b of this.boards.values()) if (b.orgId === org.id && b.ownerId === subId) b.orgId = null;
      return this.none();
    }
    if (sub === 'keys') return this.keysRoute(method, org, me, admin, subId, subSub, grantUser, body);
    return this.error(404, 'not_found');
  }

  private grantState(key: FakeKey, userId: string): KeyGrantState {
    const g = key.grants.get(userId);
    return { enabled: g?.enabled ?? true, limits: g?.limits ?? key.limits, spent: key.spent.get(userId) ?? NOTHING_SPENT };
  }

  private pooledKey(key: FakeKey, userId: string): object {
    const mine = key.ownerId === userId;
    const total = [...key.spent.values()].reduce((s, x) => ({ day: s.day + x.day, week: s.week + x.week, month: s.month + x.month }), NOTHING_SPENT);
    return {
      id: key.id,
      label: key.label,
      owner: this.publicUser(this.users.get(key.ownerId)),
      mine,
      enabled: key.enabled,
      hint: key.apiKey.slice(-4),
      limits: key.limits,
      you: this.grantState(key, userId),
      total: mine ? total : null,
      createdAt: key.createdAt,
    };
  }

  private pool(org: FakeOrg, userId: string): PoolStatus {
    const granting = [...org.keys.values()].filter((k) => k.enabled && this.grantState(k, userId).enabled);
    const sum = (pick: (l: SpendLimits) => number | null): number | null =>
      granting.reduce<number | null>((s, k) => {
        const v = pick(this.grantState(k, userId).limits);
        return s === null || v === null ? null : s + v;
      }, 0);
    const spent = granting.reduce((s, k) => {
      const x = this.grantState(k, userId).spent;
      return { day: s.day + x.day, week: s.week + x.week, month: s.month + x.month };
    }, NOTHING_SPENT);
    return {
      orgId: org.id,
      keys: granting.length,
      limits: granting.length === 0 ? { dailyCents: 0, weeklyCents: 0, monthlyCents: 0 } : {
        dailyCents: sum((l) => l.dailyCents),
        weeklyCents: sum((l) => l.weeklyCents),
        monthlyCents: sum((l) => l.monthlyCents),
      },
      spent,
      available: granting.length > 0,
      tools: this.aiAllowed(org, userId),
    };
  }

  private keysRoute(
    method: string,
    org: FakeOrg,
    me: FakeUser,
    admin: boolean,
    keyId: string | undefined,
    sub: string | undefined,
    userId: string | undefined,
    body: unknown,
  ): Response {
    if (keyId === undefined) {
      if (method === 'GET') return Response.json({ keys: [...org.keys.values()].map((k) => this.pooledKey(k, me.id)), pool: this.pool(org, me.id) });
      const { label, apiKey, limits } = body as { label: string; apiKey: string; limits: SpendLimits };
      const key: FakeKey = {
        id: `k${++this.seq}`,
        ownerId: me.id,
        label,
        apiKey,
        enabled: true,
        limits: limits ?? NO_LIMITS,
        grants: new Map(),
        spent: new Map(),
        createdAt: this.now(),
      };
      org.keys.set(key.id, key);
      return Response.json(this.pooledKey(key, me.id), { status: 201 });
    }
    const key = org.keys.get(keyId);
    if (!key) return this.error(404, 'not_found');
    const owner = key.ownerId === me.id;
    if (sub === 'grants') {
      if (!owner) return this.error(403, 'forbidden');
      const grant = (id: string) => ({ ...this.grantState(key, id), user: this.publicUser(this.users.get(id)), custom: !!key.grants.get(id)?.limits });
      if (userId === undefined) {
        const active = [...org.members].filter(([, m]) => m.status === 'active').map(([id]) => id);
        return Response.json({ grants: active.map(grant) });
      }
      if (org.members.get(userId)?.status !== 'active') return this.error(404, 'not_found');
      key.grants.set(userId, body as { enabled: boolean; limits: SpendLimits | null });
      return Response.json(grant(userId));
    }
    if (method === 'DELETE') {
      if (!owner && !admin) return this.error(403, 'forbidden');
      org.keys.delete(key.id);
      return this.none();
    }
    if (!owner) return this.error(403, 'forbidden');
    const patch = body as { label?: string; apiKey?: string; limits?: SpendLimits; enabled?: boolean };
    if (patch.label !== undefined) key.label = patch.label;
    if (patch.apiKey !== undefined) key.apiKey = patch.apiKey;
    if (patch.limits !== undefined) key.limits = patch.limits;
    if (patch.enabled !== undefined) key.enabled = patch.enabled;
    return Response.json(this.pooledKey(key, me.id));
  }

  // ---- tokens, LaTeX, admin ----

  private tokensRoute(method: string, parts: string[], body: unknown, me: FakeUser): Response {
    const id = parts[1];
    if (id !== undefined) {
      return this.tokens.delete(id) ? this.none() : this.error(404, 'not_found');
    }
    if (method === 'GET') {
      return Response.json({ tokens: [...this.tokens.values()].map(({ secret: _s, ...t }) => t) });
    }
    const { name, scope } = body as { name: string; scope: TokenScope };
    const token = { id: `t${++this.seq}`, name, scope, createdAt: this.now(), lastUsed: 0 };
    const secret = `qwb_secret${this.seq}`;
    this.tokens.set(token.id, { ...token, secret });
    void me;
    return Response.json({ token, secret }, { status: 201 });
  }

  private latex(body: { source: string }): Response {
    if (!this.features.latex) return this.error(503, 'latex_unavailable');
    this.latexSources.push(body.source);
    if (body.source.includes('\\fail')) {
      return Response.json({ error: { code: 'latex_error', message: 'Undefined control sequence.' } }, { status: 422 });
    }
    return new Response(new Blob([FAKE_PDF], { type: 'application/pdf' }), { headers: { 'content-type': 'application/pdf' } });
  }

  private adminUser(u: FakeUser): object {
    return {
      ...this.publicUser(u),
      role: u.role,
      status: u.status,
      createdAt: u.createdAt,
      lastSeen: u.lastSeen,
      storageBytes: this.storage(u.id),
      quotaBytes: u.quotaBytes,
      boards: [...this.boards.values()].filter((b) => b.ownerId === u.id).length,
      banReason: u.banReason,
    };
  }

  private adminRoute(method: string, parts: string[], body: unknown, me: FakeUser): Response {
    const [, what, userId, action] = parts;
    if (what === 'overview') {
      const all = [...this.users.values()];
      return Response.json({
        settings: this.serverSettings,
        stats: {
          users: all.length,
          pending: all.filter((u) => u.status === 'pending').length,
          banned: all.filter((u) => u.status === 'banned').length,
          boards: this.boards.size,
          orgs: this.orgs.size,
          storageBytes: all.reduce((s, u) => s + this.storage(u.id), 0),
          databaseBytes: 4096,
          liveConnections: this.open().length,
        },
      });
    }
    if (what === 'settings') {
      this.serverSettings = { ...this.serverSettings, ...(body as Partial<ServerSettings>) };
      this.record('settings.update', '', JSON.stringify(body));
      return Response.json(this.serverSettings);
    }
    if (what === 'audit') return Response.json({ entries: this.audit });
    if (what !== 'users') return this.error(404, 'not_found');
    if (userId === undefined) {
      const rank = (u: FakeUser) => (u.status === 'pending' ? 0 : 1);
      const users = [...this.users.values()].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt);
      return Response.json({ users: users.map((u) => this.adminUser(u)) });
    }
    const u = this.users.get(userId);
    if (!u) return this.error(404, 'not_found');
    const self = u.id === me.id;
    const otherAdmins = [...this.users.values()].filter((x) => x.id !== u.id && x.role === 'admin' && x.status === 'active').length;
    const answer = (event: string, detail = ''): Response => {
      this.record(event, u.username, detail);
      return Response.json(this.adminUser(u));
    };
    if (method === 'DELETE') {
      if (self) return this.error(409, 'self');
      if (u.role === 'admin' && otherAdmins === 0) return this.error(409, 'last_admin');
      this.users.delete(u.id);
      for (const b of [...this.boards.values()]) if (b.ownerId === u.id) this.boards.delete(b.id);
      this.record('user.delete', u.username);
      return this.none();
    }
    switch (action) {
      case 'approve':
        if (u.status !== 'pending') return this.error(409, 'wrong_state');
        u.status = 'active';
        return answer('user.approve');
      case 'deny':
        if (self) return this.error(409, 'self');
        if (u.status !== 'pending') return this.error(409, 'wrong_state');
        this.users.delete(u.id);
        this.record('user.deny', u.username);
        return this.none();
      case 'ban':
        if (self) return this.error(409, 'self');
        if (u.role === 'admin' && otherAdmins === 0) return this.error(409, 'last_admin');
        u.status = 'banned';
        u.banReason = String((body as { reason?: unknown }).reason ?? '');
        this.signedOut.push(u.id);
        return answer('user.ban', u.banReason);
      case 'unban':
        if (u.status !== 'banned') return this.error(409, 'wrong_state');
        u.status = 'active';
        u.banReason = '';
        return answer('user.unban');
      case 'role': {
        const role = (body as { role: UserRole }).role;
        if (role !== 'admin' && u.role === 'admin') {
          if (self) return this.error(409, 'self');
          if (otherAdmins === 0) return this.error(409, 'last_admin');
        }
        u.role = role;
        return answer('user.role', role);
      }
      case 'quota':
        u.quotaBytes = (body as { quotaBytes: number | null }).quotaBytes;
        return answer('user.quota', String(u.quotaBytes));
      case 'signout':
        this.signedOut.push(u.id);
        this.record('user.signout', u.username);
        return this.none();
      default:
        return this.error(404, 'not_found');
    }
  }
}


// ---- live clients (src/collab/livesync.ts) against the fake room ----

/** Timers on a clock that only moves when a test says so. */
export class VirtualClock implements LiveTimers {
  now = 0;
  private next = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.next;
    this.timers.set(id, { at: this.now + Math.max(0, ms || 0), fn });
    return id;
  };

  readonly clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  get pending(): number {
    return this.timers.size;
  }

  /** When the earliest timer fires, or null. */
  get nextAt(): number | null {
    let at: number | null = null;
    for (const t of this.timers.values()) if (at === null || t.at < at) at = t.at;
    return at;
  }

  /** Runs the earliest timer (moving the clock to it); false when there is none. */
  async fireNext(): Promise<boolean> {
    let best: [number, { at: number; fn: () => void }] | null = null;
    for (const entry of this.timers) if (!best || entry[1].at < best[1].at || (entry[1].at === best[1].at && entry[0] < best[0])) best = entry;
    if (!best) return false;
    this.timers.delete(best[0]);
    this.now = Math.max(this.now, best[1].at);
    best[1].fn();
    await settle();
    return true;
  }

  /** Moves the clock forward, running every timer that falls due on the way. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const at = this.nextAt;
      if (at === null || at > end) break;
      await this.fireNext();
    }
    this.now = end;
    await settle();
  }
}

/** Lets every pending promise and stream read run. */
export async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export interface LiveTestClient {
  readonly api: Api;
  readonly store: Store;
  readonly sync: LiveSync;
  readonly events: LiveSyncEvent[];
  readonly statuses: SyncStatus[];
}

/** Loads a board as the app would and starts a LiveSync on it. */
export async function openLive(
  boardId: string,
  options: { api: Api; clock: VirtualClock } & Partial<Omit<LiveSyncOptions, 'api' | 'store' | 'boardId' | 'initial'>>,
): Promise<LiveTestClient> {
  const { api, clock, ...rest } = options;
  const record = await api.getBoard(boardId);
  const store = new Store();
  const own = rest.sanitise;
  store.loadDocument({ elements: own ? elementsOf(record.data).map(own).filter((el) => el !== null) : sanitizeElements(elementsOf(record.data)) });
  const events: LiveSyncEvent[] = [];
  const statuses: SyncStatus[] = [];
  const sync = new LiveSync({
    api,
    store,
    boardId,
    initial: record,
    canEdit: record.meta.access.role !== 'viewer',
    timers: clock,
    now: () => clock.now,
    onStatus: (s) => statuses.push(s),
    ...rest,
  });
  sync.subscribe((e) => events.push(e));
  return { api, store, sync, events, statuses };
}
