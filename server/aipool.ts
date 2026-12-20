/**
 * Pooled API keys and the AI proxy: /api/orgs/:id/keys*, /api/ai/pool and
 * /api/ai/v1/messages (contract: protocol-ai.ts, "POOLED KEYS" and "THE PROXY").
 *
 * Keys. Any active member may share a key; it and its label are sealed with
 * the organization key, aad ['org-key' | 'org-key-label', orgId, keyId], and
 * only the last four characters (`hint`) stay readable. Every route is a
 * session (an access token gets 403), every key is looked up under its
 * organization (`WHERE org_id = ? AND id = ?`, else 404), and an organization
 * the caller is not an active member of is 404. A key's default limits are
 * always numbers; a member's own grant may have null (no limit) windows.
 * Elsewhere: orgs.ts deletes a member's keys when they leave, admin.ts
 * disables them on a ban, the foreign keys remove them with the account.
 * A key whose owner is not an active user and active member pays for nothing.
 *
 * Spending is summed from ai_usage over rolling 24 h / 7 d / 30 d windows in
 * SQL (index ai_usage(key_id, user_id, at)). Costs are micros (millionths of a
 * dollar): a price in dollars per million tokens is exactly micros per token.
 *
 * The proxy, in order: session; org and tool headers; active member with the
 * tool on (aiAllowed); the named board, if any, must open for the caller with
 * the tool not off there (aiOff); at most AI_MAX_PARALLEL requests per user;
 * the body through the byte budgets (at most AI_MAX_BODY_BYTES); a strict
 * parse that keeps only allowed fields, blocks and sources, and is sent on as
 * the server's own JSON.stringify (so what was checked is what upstream sees);
 * admission: in ONE transaction the first enabled key (owner active, grant on)
 * whose three windows have room for the worst case gets a reservation row
 * (pending = 1); then the upstream request with that key; the reply is relayed
 * byte for byte with backpressure while its usage is followed; and a `finally`
 * books the real cost in place of the reservation:
 *   - a reply that ended as it should (message_stop, or a whole JSON message)
 *     with usage: that usage, priced by the model the reply names
 *     (usage.iterations when server-side fallback ran: every attempt at its
 *     own model), never below the requested model's price, at the tier its
 *     prompt falls in (ModelPrice.longPrompt), cache reads and writes included;
 *   - a successful reply without usage, or one that ended without its final
 *     usage (broken off, given up): the reservation, or the usage seen if that
 *     is more. The deltas relayed are no measure: thinking is billed in full
 *     and an omitted one sends nothing while it runs;
 *   - an upstream error without usage, a request that could not be sent or
 *     nothing sent upstream: nothing; given up unanswered: the reservation.
 * A browser that leaves never stops the upstream request: the reply is read
 * to the end unseen so that its real usage is booked, given up only when it
 * goes quiet for UPSTREAM_LIMITS.idleMs, has run unseen for
 * UPSTREAM_LIMITS.unseenMs, or is one too many of the user's read unseen
 * (UPSTREAM_LIMITS.unseenPerUser). Its parallel slot is free once the browser
 * has left; its reservation stays (and counts at admission) until it is booked.
 *
 * The worst case is: input tokens bounded by the UTF-8 size of the body sent,
 * except that an image counts as width x height / 750 tokens (plus a little)
 * from its header, the price the dearest way input can be billed (the
 * long-prompt tier where there is one), plus max_tokens of output, once per
 * attempt that server-side fallback may make. Content the body does not bound
 * is refused: base64 (PDF) documents, which are billed per page as images and
 * text, and images whose size cannot be read from their header or whose
 * bytes are not the type they are labelled.
 *
 * Reservation rows of a request still running in this process are known in
 * memory (ProxyState.reservations, held from admission until the request is
 * booked) and never swept, however long the request runs. Any other pending
 * row older than STALE_RESERVATION_MS was left by a server that stopped
 * mid-request: its reply may have been billed in full, so it is swept by
 * booking it at its reservation (the worst case), never at 0.
 *
 * Request and reply bodies and keys are never logged. No live streams are
 * involved: no revalidate calls.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { aiAllowed, aiOff, openBoard, orgKey, orgRole, userNotFound, type OrgMembership } from './access.ts';
import type { Ctx, Methods, RouteRequest, UserPrincipal } from './context.ts';
import { randomId, seal, unseal } from './crypto.ts';
import { header, HttpError, invalid, isObject, notFound, readBody, readJson, sendEmpty, sendJson } from './http.ts';
import { imageSize, imageType, publicUserById } from './profile.ts';
import { AI_TOOLS, ID_PATTERN, NAME_CONTROL, type AiTool, type PublicUser } from './protocol.ts';
import {
  AI_BETAS,
  AI_BOARD_HEADER,
  AI_MAX_BODY_BYTES,
  AI_MAX_PARALLEL,
  AI_MAX_TOKENS,
  AI_MODELS,
  AI_ORG_HEADER,
  AI_REQUEST_FIELDS,
  AI_TOOL_HEADER,
  API_KEY_MAX,
  KEY_LABEL_MAX,
  MAX_KEYS_PER_ORG,
  type KeyGrant,
  type KeyGrantState,
  type ModelPrice,
  type PooledKey,
  type PoolStatus,
  type Spend,
  type SpendLimits,
} from './protocol-ai.ts';
import { BusyError } from './ratelimit.ts';
import { requireSession, stillValid } from './sessions.ts';

const KEY_BODY_BYTES = 8 * 1024;
/** The largest limit a window may have: a million dollars. */
const LIMIT_CENTS_MAX = 100_000_000;
const MICROS_PER_CENT = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
/** A pending row this old that no running request holds was left by a stopped server. */
export const STALE_RESERVATION_MS = 5 * 60 * 1000;
/** Stale reservations are looked for at most this often. */
const SWEEP_EVERY_MS = 60 * 1000;
/**
 * The upstream request is given up when nothing arrives for `idleMs`; a reply
 * the browser left is read unseen for at most `unseenMs` more, and at most
 * `unseenPerUser` of one user's at a time (beyond, it is given up at once).
 * One given up is booked at its reservation at least. Tests change them.
 */
export const UPSTREAM_LIMITS = { idleMs: 10 * 60 * 1000, unseenMs: 30 * 60 * 1000, unseenPerUser: 2 * AI_MAX_PARALLEL };
/** A JSON reply longer than this is relayed but not parsed (the reservation is booked). */
const JSON_REPLY_PARSE_MAX = 32 * 1024 * 1024;
/** An SSE line longer than this is relayed but not parsed (usage events are small). */
const SSE_LINE_MAX = 1024 * 1024;
/** Tokens counted on top of width x height / 750 for each image. */
const IMAGE_TOKEN_OVERHEAD = 100;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const UPSTREAM_TIMEOUT_MESSAGE = 'The AI service did not answer in time.';
const CONTROL = NAME_CONTROL;

// ---- per-server state

interface ProxyState {
  /** Proxy requests running with their browser still there, by user. */
  readonly running: Map<string, number>;
  /** Replies being read unseen (the browser left), by user. */
  readonly unseen: Map<string, number>;
  /** ai_usage ids of the reservations of requests still running. */
  readonly reservations: Set<number>;
  lastSweep: number;
}

const states = new WeakMap<Ctx, ProxyState>();

/** One more (+1) or one fewer (-1) in a per-user count. */
function bump(counts: Map<string, number>, userId: string, by: 1 | -1): void {
  const n = (counts.get(userId) ?? 0) + by;
  if (n > 0) counts.set(userId, n);
  else counts.delete(userId);
}

function stateOf(ctx: Ctx): ProxyState {
  let state = states.get(ctx);
  if (!state) {
    state = { running: new Map(), unseen: new Map(), reservations: new Set(), lastSweep: Number.NEGATIVE_INFINITY };
    states.set(ctx, state);
  }
  return state;
}

/**
 * Books the reservations left behind by a server that stopped mid-request at
 * what they reserved: what upstream billed for them is unknown, and may be
 * all of it. A reservation of a request running in this process is skipped.
 */
export function sweepReservations(ctx: Ctx, force = false): void {
  const state = stateOf(ctx);
  const now = ctx.now();
  if (!force && now - state.lastSweep < SWEEP_EVERY_MS) return;
  state.lastSweep = now;
  const stale = ctx.db.prepare('SELECT id FROM ai_usage WHERE pending = 1 AND at < ?').all(now - STALE_RESERVATION_MS) as { id: number }[];
  for (const { id } of stale) {
    if (!state.reservations.has(Number(id))) ctx.db.prepare('UPDATE ai_usage SET pending = 0 WHERE id = ? AND pending = 1').run(id);
  }
}

// ---- routes

/** The methods of a path this module answers, or null (api.ts then asks the next module). */
export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [first, second, third, keyId, fifth, userId, ...rest] = r.segments;
  if (rest.length > 0) return null;
  if (first === 'ai') {
    if (second === 'pool' && third === undefined) return { GET: () => getPool(ctx, r) };
    if (second === 'v1' && third === 'messages' && keyId === undefined) return { POST: () => proxy(ctx, r) };
    return null;
  }
  if (first !== 'orgs' || second === undefined || !ID_PATTERN.test(second) || third !== 'keys') return null;
  const orgId = second;
  if (keyId === undefined) return { GET: () => listKeys(ctx, r, orgId), POST: () => addKey(ctx, r, orgId) };
  if (!ID_PATTERN.test(keyId)) return null;
  if (fifth === undefined) return { PATCH: () => updateKey(ctx, r, orgId, keyId), DELETE: () => deleteKey(ctx, r, orgId, keyId) };
  if (fifth !== 'grants') return null;
  if (userId === undefined) return { GET: () => listGrants(ctx, r, orgId, keyId) };
  if (!ID_PATTERN.test(userId)) return null;
  return { PUT: () => setGrant(ctx, r, orgId, keyId, userId) };
}

// ---- rows and parsing

interface KeyRow {
  readonly id: string;
  readonly org_id: string;
  readonly owner_id: string;
  readonly hint: string;
  readonly enabled: number;
  readonly limits: string;
  readonly created_at: number;
  readonly label: Uint8Array;
  readonly api_key: Uint8Array;
}

const KEY_COLUMNS = 'id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key';

function keyRows(ctx: Ctx, orgId: string): KeyRow[] {
  return ctx.db.prepare(`SELECT ${KEY_COLUMNS} FROM org_keys WHERE org_id = ? ORDER BY created_at, rowid`).all(orgId) as unknown as KeyRow[];
}

/** The key, looked up under its organization; 404 when it belongs elsewhere or does not exist. */
function keyRow(ctx: Ctx, orgId: string, keyId: string): KeyRow {
  const row = ctx.db.prepare(`SELECT ${KEY_COLUMNS} FROM org_keys WHERE org_id = ? AND id = ?`).get(orgId, keyId) as KeyRow | undefined;
  if (!row) throw notFound();
  return row;
}

/** The caller's active membership; 404 for anyone else. */
function activeMember(ctx: Ctx, auth: UserPrincipal, orgId: string): OrgMembership {
  const membership = orgRole(ctx, auth.userId, orgId);
  if (!membership || membership.status !== 'active') throw notFound();
  return membership;
}

const forbidden = (message: string): HttpError => new HttpError(403, 'forbidden', message);
const isOrgAdmin = (m: OrgMembership): boolean => m.role === 'owner' || m.role === 'admin';

const ZERO_LIMITS: SpendLimits = { dailyCents: 0, weeklyCents: 0, monthlyCents: 0 };

/** One window's limit: a whole number of cents, or null where `nullable`; undefined = not valid. */
function centsOf(value: unknown, nullable: boolean): number | null | undefined {
  if (value === null) return nullable ? null : undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > LIMIT_CENTS_MAX) return undefined;
  return value;
}

/** SpendLimits from a request: all three windows; null windows only where `nullable`. Null = not valid. */
export function parseLimits(value: unknown, nullable: boolean): SpendLimits | null {
  if (!isObject(value)) return null;
  const daily = centsOf(value['dailyCents'], nullable);
  const weekly = centsOf(value['weeklyCents'], nullable);
  const monthly = centsOf(value['monthlyCents'], nullable);
  if (daily === undefined || weekly === undefined || monthly === undefined) return null;
  return { dailyCents: daily, weeklyCents: weekly, monthlyCents: monthly };
}

/** Limits as stored. A key's defaults that cannot be read spend nothing (fail closed). */
function storedLimits(text: string, nullable: boolean): SpendLimits | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return parseLimits(value, nullable);
}

const keyDefaults = (key: Pick<KeyRow, 'limits'>): SpendLimits => storedLimits(key.limits, false) ?? ZERO_LIMITS;

function parseLabel(value: unknown): string {
  if (typeof value !== 'string') throw invalid('The key needs a name.');
  const label = value.trim();
  if (label === '') throw invalid('The key needs a name.');
  if ([...label].length > KEY_LABEL_MAX) throw invalid(`A key’s name can be at most ${KEY_LABEL_MAX} characters.`);
  if (CONTROL.test(label)) throw invalid('The key’s name has characters that cannot be used.');
  return label;
}

function parseApiKey(value: unknown): string {
  if (typeof value !== 'string') throw invalid('The API key is missing.');
  const key = value.trim();
  // It goes into a request header: printable ASCII, no spaces.
  if (key.length < 8 || key.length > API_KEY_MAX || !/^[\x21-\x7e]+$/.test(key)) throw invalid('That does not look like an API key.');
  return key;
}

const labelAad = (orgId: string, keyId: string): string[] => ['org-key-label', orgId, keyId];
const apiKeyAad = (orgId: string, keyId: string): string[] => ['org-key', orgId, keyId];

function requireOrgKey(ctx: Ctx, auth: UserPrincipal, orgId: string): Buffer {
  const ok = orgKey(ctx, auth, orgId);
  if (!ok) throw notFound();
  return ok;
}

// ---- spending

/** Micros spent on a key in each rolling window: by one user, or by everyone (userId null). */
function spendOf(ctx: Ctx, keyId: string, userId: string | null): Spend {
  const now = ctx.now();
  const sums =
    'SELECT COALESCE(SUM(CASE WHEN at > ? THEN micros ELSE 0 END), 0) AS day, ' +
    'COALESCE(SUM(CASE WHEN at > ? THEN micros ELSE 0 END), 0) AS week, COALESCE(SUM(micros), 0) AS month FROM ai_usage ';
  const row = (
    userId === null
      ? ctx.db.prepare(`${sums}WHERE key_id = ? AND at > ?`).get(now - DAY_MS, now - WEEK_MS, keyId, now - MONTH_MS)
      : ctx.db.prepare(`${sums}WHERE key_id = ? AND user_id = ? AND at > ?`).get(now - DAY_MS, now - WEEK_MS, keyId, userId, now - MONTH_MS)
  ) as { day: number; week: number; month: number };
  return { day: Number(row.day), week: Number(row.week), month: Number(row.month) };
}

/** Every window has room for `micros` more. */
function hasRoom(limits: SpendLimits, spent: Spend, micros: number): boolean {
  const fits = (limit: number | null, used: number): boolean => limit === null || used + micros <= limit * MICROS_PER_CENT;
  return fits(limits.dailyCents, spent.day) && fits(limits.weeklyCents, spent.week) && fits(limits.monthlyCents, spent.month);
}

/** A window with a limit of nothing: the key grants nothing at all. */
const grantsNothing = (l: SpendLimits): boolean => l.dailyCents === 0 || l.weeklyCents === 0 || l.monthlyCents === 0;

interface GrantInfo extends KeyGrantState {
  readonly custom: boolean;
}

function grantOf(ctx: Ctx, key: KeyRow, userId: string): GrantInfo {
  const row = ctx.db.prepare('SELECT enabled, limits FROM org_key_grants WHERE key_id = ? AND user_id = ?').get(key.id, userId) as
    | { enabled: number; limits: string | null }
    | undefined;
  const own = row?.limits == null ? null : storedLimits(row.limits, true);
  return { enabled: row ? row.enabled === 1 : true, limits: own ?? keyDefaults(key), spent: spendOf(ctx, key.id, userId), custom: own !== null };
}

/** The key's owner is an active user and an active member of its organization. */
function ownerActive(ctx: Ctx, key: Pick<KeyRow, 'org_id' | 'owner_id'>): boolean {
  return (
    ctx.db
      .prepare(
        `SELECT 1 FROM users u JOIN org_members m ON m.user_id = u.id AND m.org_id = ?
         WHERE u.id = ? AND u.status = 'active' AND m.status = 'active'`,
      )
      .get(key.org_id, key.owner_id) !== undefined
  );
}

function poolStatus(ctx: Ctx, userId: string, orgId: string): PoolStatus {
  const tools = aiAllowed(ctx, userId, orgId);
  let keys = 0;
  let available = false;
  const limits: { dailyCents: number | null; weeklyCents: number | null; monthlyCents: number | null } = {
    dailyCents: 0,
    weeklyCents: 0,
    monthlyCents: 0,
  };
  const spent = { day: 0, week: 0, month: 0 };
  const add = (sum: number | null, more: number | null): number | null => (sum === null || more === null ? null : sum + more);
  for (const key of keyRows(ctx, orgId)) {
    if (key.enabled !== 1 || !ownerActive(ctx, key)) continue;
    const grant = grantOf(ctx, key, userId);
    if (!grant.enabled || grantsNothing(grant.limits)) continue;
    keys++;
    limits.dailyCents = add(limits.dailyCents, grant.limits.dailyCents);
    limits.weeklyCents = add(limits.weeklyCents, grant.limits.weeklyCents);
    limits.monthlyCents = add(limits.monthlyCents, grant.limits.monthlyCents);
    spent.day += grant.spent.day;
    spent.week += grant.spent.week;
    spent.month += grant.spent.month;
    if (hasRoom(grant.limits, grant.spent, 1)) available = true;
  }
  return { orgId, keys, limits, spent, available: available && tools.length > 0, tools };
}

function ownerOf(ctx: Ctx, userId: string): PublicUser {
  return publicUserById(ctx, userId) ?? { id: userId, username: '', displayName: '', avatar: 0 };
}

function toPooledKey(ctx: Ctx, ok: Buffer, key: KeyRow, auth: UserPrincipal): PooledKey {
  const mine = key.owner_id === auth.userId;
  const { custom: _custom, ...you } = grantOf(ctx, key, auth.userId);
  return {
    id: key.id,
    label: unseal(ok, key.label, labelAad(key.org_id, key.id)).toString('utf8'),
    owner: ownerOf(ctx, key.owner_id),
    mine,
    enabled: key.enabled === 1,
    hint: key.hint,
    limits: keyDefaults(key),
    you,
    total: mine ? spendOf(ctx, key.id, null) : null,
    createdAt: key.created_at,
  };
}

// ---- key routes

function getPool(ctx: Ctx, r: RouteRequest): void {
  const auth = requireSession(ctx, r);
  const orgId = r.query.get('org') ?? '';
  if (!ID_PATTERN.test(orgId)) throw invalid('Say which organization.');
  activeMember(ctx, auth, orgId);
  sweepReservations(ctx);
  sendJson(r.res, 200, poolStatus(ctx, auth.userId, orgId));
}

/**
 * The keys the caller owns or is granted (an organization admin sees every
 * key, so that they can remove one), and the caller's pool.
 */
function listKeys(ctx: Ctx, r: RouteRequest, orgId: string): void {
  const auth = requireSession(ctx, r);
  const membership = activeMember(ctx, auth, orgId);
  sweepReservations(ctx);
  const ok = requireOrgKey(ctx, auth, orgId);
  const keys: PooledKey[] = [];
  for (const key of keyRows(ctx, orgId)) {
    const pooled = toPooledKey(ctx, ok, key, auth);
    if (pooled.mine || pooled.you.enabled || isOrgAdmin(membership)) keys.push(pooled);
  }
  sendJson(r.res, 200, { keys, pool: poolStatus(ctx, auth.userId, orgId) });
}

async function addKey(ctx: Ctx, r: RouteRequest, orgId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  activeMember(ctx, auth, orgId);
  const body = await readJson(r.req, KEY_BODY_BYTES);
  stillValid(ctx, auth);
  const label = parseLabel(body['label']);
  const apiKey = parseApiKey(body['apiKey']);
  const limits = parseLimits(body['limits'], false);
  if (!limits) throw invalid('Give every limit as a number of cents.');
  activeMember(ctx, auth, orgId);
  const ok = requireOrgKey(ctx, auth, orgId);
  const id = randomId();
  ctx.db.transaction(() => {
    activeMember(ctx, auth, orgId);
    const { n } = ctx.db.prepare('SELECT COUNT(*) AS n FROM org_keys WHERE org_id = ?').get(orgId) as { n: number };
    if (n >= MAX_KEYS_PER_ORG) throw new HttpError(409, 'too_many', `An organization can share at most ${MAX_KEYS_PER_ORG} keys.`);
    ctx.db
      .prepare(
        `INSERT INTO org_keys (id, org_id, owner_id, hint, enabled, limits, created_at, label, api_key)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(
        id,
        orgId,
        auth.userId,
        apiKey.slice(-4),
        JSON.stringify(limits),
        ctx.now(),
        seal(ok, Buffer.from(label, 'utf8'), labelAad(orgId, id)),
        seal(ok, Buffer.from(apiKey, 'utf8'), apiKeyAad(orgId, id)),
      );
  });
  sendJson(r.res, 201, toPooledKey(ctx, ok, keyRow(ctx, orgId, id), auth));
}

async function updateKey(ctx: Ctx, r: RouteRequest, orgId: string, keyId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  activeMember(ctx, auth, orgId);
  if (keyRow(ctx, orgId, keyId).owner_id !== auth.userId) throw forbidden('Only the person who shared this key can change it.');
  const body = await readJson(r.req, KEY_BODY_BYTES);
  stillValid(ctx, auth);
  const label = body['label'] === undefined ? undefined : parseLabel(body['label']);
  const apiKey = body['apiKey'] === undefined ? undefined : parseApiKey(body['apiKey']);
  let limits: SpendLimits | undefined;
  if (body['limits'] !== undefined) {
    limits = parseLimits(body['limits'], false) ?? undefined;
    if (!limits) throw invalid('Give every limit as a number of cents.');
  }
  const enabled = body['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') throw invalid();
  const ok = requireOrgKey(ctx, auth, orgId);
  ctx.db.transaction(() => {
    activeMember(ctx, auth, orgId);
    if (keyRow(ctx, orgId, keyId).owner_id !== auth.userId) throw forbidden('Only the person who shared this key can change it.');
    if (label !== undefined) {
      ctx.db.prepare('UPDATE org_keys SET label = ? WHERE org_id = ? AND id = ?').run(seal(ok, Buffer.from(label, 'utf8'), labelAad(orgId, keyId)), orgId, keyId);
    }
    if (apiKey !== undefined) {
      ctx.db
        .prepare('UPDATE org_keys SET api_key = ?, hint = ? WHERE org_id = ? AND id = ?')
        .run(seal(ok, Buffer.from(apiKey, 'utf8'), apiKeyAad(orgId, keyId)), apiKey.slice(-4), orgId, keyId);
    }
    if (limits !== undefined) ctx.db.prepare('UPDATE org_keys SET limits = ? WHERE org_id = ? AND id = ?').run(JSON.stringify(limits), orgId, keyId);
    if (enabled !== undefined) ctx.db.prepare('UPDATE org_keys SET enabled = ? WHERE org_id = ? AND id = ?').run(enabled ? 1 : 0, orgId, keyId);
  });
  sendJson(r.res, 200, toPooledKey(ctx, ok, keyRow(ctx, orgId, keyId), auth));
}

function deleteKey(ctx: Ctx, r: RouteRequest, orgId: string, keyId: string): void {
  const auth = requireSession(ctx, r);
  const membership = activeMember(ctx, auth, orgId);
  const key = keyRow(ctx, orgId, keyId);
  if (key.owner_id !== auth.userId && !isOrgAdmin(membership)) {
    throw forbidden('Only the person who shared this key, or an admin of the organization, can remove it.');
  }
  ctx.db.prepare('DELETE FROM org_keys WHERE org_id = ? AND id = ?').run(orgId, keyId);
  sendEmpty(r.res);
}

function requireOwnKey(ctx: Ctx, auth: UserPrincipal, orgId: string, keyId: string): KeyRow {
  activeMember(ctx, auth, orgId);
  const key = keyRow(ctx, orgId, keyId);
  if (key.owner_id !== auth.userId) throw forbidden('Only the person who shared this key can see or change who may use it.');
  return key;
}

function toGrant(ctx: Ctx, key: KeyRow, userId: string): KeyGrant {
  const grant = grantOf(ctx, key, userId);
  return { user: ownerOf(ctx, userId), enabled: grant.enabled, limits: grant.limits, spent: grant.spent, custom: grant.custom };
}

function listGrants(ctx: Ctx, r: RouteRequest, orgId: string, keyId: string): void {
  const auth = requireSession(ctx, r);
  const key = requireOwnKey(ctx, auth, orgId, keyId);
  const members = ctx.db
    .prepare(
      `SELECT m.user_id FROM org_members m JOIN users u ON u.id = m.user_id
       WHERE m.org_id = ? AND m.status = 'active' AND u.status = 'active' ORDER BY m.joined_at, m.user_id`,
    )
    .all(orgId) as { user_id: string }[];
  sendJson(r.res, 200, { grants: members.map((m) => toGrant(ctx, key, m.user_id)) });
}

/** Only an active user who is an active member of the key's organization can be given a grant. */
function requireGrantee(ctx: Ctx, orgId: string, userId: string): void {
  const found = ctx.db
    .prepare(
      `SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id
       WHERE m.org_id = ? AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'`,
    )
    .get(orgId, userId);
  if (!found) throw userNotFound();
}

async function setGrant(ctx: Ctx, r: RouteRequest, orgId: string, keyId: string, userId: string): Promise<void> {
  const auth = requireSession(ctx, r);
  requireOwnKey(ctx, auth, orgId, keyId);
  requireGrantee(ctx, orgId, userId);
  const body = await readJson(r.req, KEY_BODY_BYTES);
  stillValid(ctx, auth);
  const enabled = body['enabled'];
  if (typeof enabled !== 'boolean' || !Object.hasOwn(body, 'limits')) throw invalid();
  let limits: SpendLimits | null = null;
  if (body['limits'] !== null) {
    limits = parseLimits(body['limits'], true);
    if (!limits) throw invalid('Give each limit as a number of cents, or null for no limit.');
  }
  ctx.db.transaction(() => {
    requireOwnKey(ctx, auth, orgId, keyId);
    requireGrantee(ctx, orgId, userId);
    if (enabled && limits === null) {
      // The same as having no grant of one's own.
      ctx.db.prepare('DELETE FROM org_key_grants WHERE key_id = ? AND user_id = ?').run(keyId, userId);
    } else {
      ctx.db
        .prepare(
          `INSERT INTO org_key_grants (key_id, user_id, enabled, limits) VALUES (?, ?, ?, ?)
           ON CONFLICT (key_id, user_id) DO UPDATE SET enabled = excluded.enabled, limits = excluded.limits`,
        )
        .run(keyId, userId, enabled ? 1 : 0, limits === null ? null : JSON.stringify(limits));
    }
  });
  sendJson(r.res, 200, toGrant(ctx, keyRow(ctx, orgId, keyId), userId));
}

// ---- the proxy: refusals

type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'billing_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'timeout_error'
  | 'api_error';

/** A refusal of the proxy's own, answered in the Anthropic error shape. */
class ProxyError extends Error {
  readonly status: number;
  readonly type: ErrorType;

  constructor(status: number, type: ErrorType, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

const badRequest = (message: string): ProxyError => new ProxyError(400, 'invalid_request_error', message);
const notAllowed = (message: string): ProxyError => new ProxyError(403, 'permission_error', message);
const NOT_A_MEMBER = 'You cannot use this organization’s shared keys.';

function toProxyError(err: unknown): ProxyError | null {
  if (err instanceof ProxyError) return err;
  if (err instanceof BusyError) return new ProxyError(429, 'rate_limit_error', 'The server is busy. Try again in a moment.');
  if (!(err instanceof HttpError)) return null;
  switch (err.status) {
    case 400:
    case 413:
      return badRequest(err.status === 413 ? 'The request is too large.' : err.message);
    case 401:
      return new ProxyError(401, 'authentication_error', err.message);
    case 403:
      return notAllowed(err.message);
    case 404:
      return new ProxyError(404, 'not_found_error', err.message);
    case 408:
      return new ProxyError(408, 'timeout_error', err.message);
    case 429:
      return new ProxyError(429, 'rate_limit_error', err.message);
    default:
      return new ProxyError(500, 'api_error', 'Something went wrong on the server.');
  }
}

/** Lets an unread body flow away (and drops a connection that keeps sending far too much). */
function discard(req: IncomingMessage): void {
  if (req.complete || req.destroyed) return;
  let seen = 0;
  req.on('data', (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > AI_MAX_BODY_BYTES + 1024 * 1024) req.destroy();
  });
  req.resume();
}

function sendProxyError(r: RouteRequest, error: ProxyError): void {
  discard(r.req);
  if (r.res.headersSent || r.res.destroyed) {
    r.res.destroy();
    return;
  }
  sendJson(r.res, error.status, { type: 'error', error: { type: error.type, message: error.message } });
}

// ---- the proxy: the request

function isTool(value: string): value is AiTool {
  return (AI_TOOLS as readonly string[]).includes(value);
}

/** Member, tool on, and the named board (if any) opens with the tool on there. */
function checkCaller(ctx: Ctx, auth: UserPrincipal, orgId: string, tool: AiTool, boardId: string | null): void {
  const membership = orgRole(ctx, auth.userId, orgId);
  if (!membership || membership.status !== 'active') throw notAllowed(NOT_A_MEMBER);
  if (!aiAllowed(ctx, auth.userId, orgId).includes(tool)) throw notAllowed('Your organization has turned this AI tool off.');
  if (boardId === null) return;
  let off: AiTool[] | null = null;
  try {
    const access = openBoard(ctx, auth, boardId);
    off = access ? aiOff(ctx, access) : null;
  } catch {
    off = null;
  }
  if (off === null) throw notAllowed(NOT_A_MEMBER);
  if (off.includes(tool)) throw notAllowed('This AI tool is turned off on this board.');
}

/** What the checks found out about the request, for the worst case. */
export interface CheckedRequest {
  /** What is sent upstream: `value`, and its serialization exactly as sent (and as the worst case counts it). */
  readonly value: Record<string, unknown>;
  readonly body: string;
  readonly model: string;
  readonly maxTokens: number;
  /** The attempts server-side fallback may add: a model (null = chosen by the API) and its max_tokens. */
  readonly fallbacks: readonly { readonly model: string | null; readonly maxTokens: number }[];
  /** Base64 characters of the images (whose size is always known), and the tokens they stand for instead. */
  readonly imageChars: number;
  readonly imageTokens: number;
  /** Some cache_control asks for the one-hour cache (written at twice the input price). */
  readonly longCache: boolean;
}

const BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'fallback']);
const RESULT_BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'document']);
const TOOL_FIELDS: ReadonlySet<string> = new Set(['type', 'name', 'description', 'input_schema', 'cache_control', 'strict']);
const OUTPUT_CONFIG_FIELDS: ReadonlySet<string> = new Set(['effort', 'format', 'task_budget']);
const FALLBACK_FIELDS: ReadonlySet<string> = new Set(['model', 'max_tokens', 'thinking', 'output_config', 'speed']);
const TOOL_CHOICES: ReadonlySet<unknown> = new Set(['auto', 'any', 'tool', 'none']);
const MAX_FALLBACKS = 3;

/** A field name as it may be quoted back. */
const shown = (name: string): string => name.replace(/[^\w.-]/g, '').slice(0, 40);

class RequestChecker {
  imageChars = 0;
  imageTokens = 0;
  longCache = false;

  cacheControl(value: unknown): void {
    if (value === undefined) return;
    if (!isObject(value)) throw badRequest('cache_control must be an object.');
    if (value['ttl'] === '1h') this.longCache = true;
  }

  blocks(content: unknown, where: string, allowed: ReadonlySet<string>, depth: number): void {
    if (typeof content === 'string') return;
    if (!Array.isArray(content)) throw badRequest(`${where} must be a string or a list of content blocks.`);
    for (const block of content) {
      if (!isObject(block) || typeof block['type'] !== 'string') throw badRequest(`${where} has a content block without a type.`);
      const type = block['type'];
      if (!allowed.has(type)) throw badRequest(`Content blocks of type "${shown(type)}" are not allowed here.`);
      this.cacheControl(block['cache_control']);
      if (type === 'image') this.image(block['source']);
      else if (type === 'document') this.document(block['source']);
      else if (type === 'tool_result') {
        if (depth > 0) throw badRequest('A tool result cannot hold another tool result.');
        if (block['content'] !== undefined) this.blocks(block['content'], 'A tool result', RESULT_BLOCK_TYPES, depth + 1);
      }
    }
  }

  /**
   * An image counts by its pixels, so its size must be read from its header
   * (PNG, JPEG, WebP): one whose size cannot be read could cost anything and
   * is refused (the app sends PNG captures only).
   */
  image(source: unknown): void {
    if (!isObject(source) || source['type'] !== 'base64') throw badRequest('Images must be sent as base64 data (no files, no URLs).');
    const data = source['data'];
    const mime = source['media_type'];
    if (typeof data !== 'string' || typeof mime !== 'string') throw badRequest('An image is missing its data or media type.');
    const bytes = Buffer.from(data, 'base64');
    // The size is read from the header of the type named, so the bytes must be that type: a
    // JPEG labelled image/png could carry a PNG-looking 1 x 1 header and a far larger frame.
    const size = imageType(bytes) === mime ? imageSize(bytes, mime) : null;
    if (!size || !(size.width > 0) || !(size.height > 0)) throw badRequest('Images must be PNG, JPEG or WebP pictures whose size can be read.');
    // Images are only ever scaled down: width x height / 750 tokens at most.
    this.imageChars += data.length;
    this.imageTokens += Math.ceil((size.width * size.height) / 750) + IMAGE_TOKEN_OVERHEAD;
  }

  /**
   * Text documents only: their text is in the body, which bounds its tokens. A
   * PDF is billed per page as an image plus its text, far more tokens than its
   * bytes, so base64 documents are refused (the app never sends one).
   */
  document(source: unknown): void {
    if (!isObject(source) || source['type'] !== 'text' || typeof source['data'] !== 'string') {
      throw badRequest('Documents must be sent as plain text (no PDFs, no files, no URLs).');
    }
  }

  tools(value: unknown): void {
    if (!Array.isArray(value)) throw badRequest('tools must be a list.');
    for (const tool of value) {
      if (!isObject(tool)) throw badRequest('Every tool must be an object.');
      const type = tool['type'];
      if (type !== undefined && type !== 'custom') throw badRequest('Only your own tools can be used here (no server tools).');
      for (const field of Object.keys(tool)) {
        if (!TOOL_FIELDS.has(field)) throw badRequest(`Tool field "${shown(field)}" is not allowed here.`);
      }
      if (typeof tool['name'] !== 'string' || !isObject(tool['input_schema'])) throw badRequest('Every tool needs a name and an input_schema.');
      this.cacheControl(tool['cache_control']);
    }
  }
}

function maxTokensOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw badRequest('max_tokens must be a positive whole number.');
  if (value > AI_MAX_TOKENS) throw badRequest(`max_tokens can be at most ${AI_MAX_TOKENS} here.`);
  return value;
}

function outputConfig(value: unknown, where: string): void {
  if (!isObject(value)) throw badRequest(`${where} must be an object.`);
  for (const field of Object.keys(value)) {
    if (!OUTPUT_CONFIG_FIELDS.has(field)) throw badRequest(`${where} field "${shown(field)}" is not allowed here.`);
  }
}

/**
 * Parses and checks a Messages request: only AI_REQUEST_FIELDS, a model from
 * AI_MODELS, max_tokens within AI_MAX_TOKENS, plain client tools, base64
 * images of a known size, text documents. Throws a 400 ProxyError; the caller
 * sends `body` (`value` re-serialized).
 */
export function checkRequest(bytes: Uint8Array): CheckedRequest {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
  } catch {
    // The parser's message quotes the input: never passed on.
    throw badRequest('The request body is not valid JSON.');
  }
  if (!isObject(value)) throw badRequest('The request body must be a JSON object.');
  for (const field of Object.keys(value)) {
    if (!AI_REQUEST_FIELDS.includes(field)) throw badRequest(`The field "${shown(field)}" is not allowed here.`);
  }
  const model = value['model'];
  if (typeof model !== 'string' || !Object.hasOwn(AI_MODELS, model)) throw badRequest('That model cannot be used with shared keys.');
  const maxTokens = maxTokensOf(value['max_tokens']);
  const messages = value['messages'];
  if (!Array.isArray(messages) || messages.length === 0) throw badRequest('messages must be a list with at least one message.');
  const checker = new RequestChecker();
  for (const message of messages) {
    if (!isObject(message) || (message['role'] !== 'user' && message['role'] !== 'assistant')) {
      throw badRequest('Every message needs the role "user" or "assistant".');
    }
    checker.blocks(message['content'], 'A message', BLOCK_TYPES, 0);
  }
  if (value['system'] !== undefined) checker.blocks(value['system'], 'system', new Set(['text']), 1);
  if (value['stream'] !== undefined && typeof value['stream'] !== 'boolean') throw badRequest('stream must be true or false.');
  const stops = value['stop_sequences'];
  if (stops !== undefined && (!Array.isArray(stops) || !stops.every((s) => typeof s === 'string'))) {
    throw badRequest('stop_sequences must be a list of strings.');
  }
  if (value['thinking'] !== undefined && !isObject(value['thinking'])) throw badRequest('thinking must be an object.');
  if (value['tools'] !== undefined) checker.tools(value['tools']);
  const choice = value['tool_choice'];
  if (choice !== undefined && (!isObject(choice) || !TOOL_CHOICES.has(choice['type']))) throw badRequest('tool_choice is not valid.');
  if (value['output_config'] !== undefined) outputConfig(value['output_config'], 'output_config');
  const metadata = value['metadata'];
  if (metadata !== undefined && (!isObject(metadata) || Object.keys(metadata).some((k) => k !== 'user_id'))) {
    throw badRequest('metadata may only hold user_id.');
  }
  const fallbacks: { model: string | null; maxTokens: number }[] = [];
  const asked = value['fallbacks'];
  if (asked === 'default') fallbacks.push({ model: null, maxTokens });
  else if (asked !== undefined) {
    if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_FALLBACKS) {
      throw badRequest(`fallbacks must be "default" or a list of at most ${MAX_FALLBACKS} models.`);
    }
    for (const entry of asked) {
      if (!isObject(entry)) throw badRequest('Every fallback must be an object.');
      for (const field of Object.keys(entry)) {
        if (!FALLBACK_FIELDS.has(field)) throw badRequest(`Fallback field "${shown(field)}" is not allowed here.`);
      }
      const name = entry['model'];
      if (typeof name !== 'string' || !Object.hasOwn(AI_MODELS, name)) throw badRequest('That fallback model cannot be used with shared keys.');
      if (entry['speed'] !== undefined && entry['speed'] !== null) throw badRequest('A fallback cannot change the speed here.');
      if (entry['thinking'] !== undefined && !isObject(entry['thinking'])) throw badRequest('thinking must be an object.');
      if (entry['output_config'] !== undefined) outputConfig(entry['output_config'], 'A fallback’s output_config');
      fallbacks.push({ model: name, maxTokens: entry['max_tokens'] === undefined ? maxTokens : maxTokensOf(entry['max_tokens']) });
    }
  }
  return {
    value,
    body: JSON.stringify(value),
    model,
    maxTokens,
    fallbacks,
    imageChars: checker.imageChars,
    imageTokens: checker.imageTokens,
    longCache: checker.longCache,
  };
}

/** The allowed values of an anthropic-beta header (comma-separated, possibly repeated). */
export function allowedBetas(value: string | string[] | undefined): string[] {
  const all = (Array.isArray(value) ? value : value === undefined ? [] : [value]).flatMap((v) => v.split(','));
  return [...new Set(all.map((v) => v.trim()).filter((v) => AI_BETAS.includes(v)))];
}

// ---- prices

const PRICE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

/** A model's flat prices for a prompt of `promptTokens` (its long-prompt tier above the threshold). */
function tierOf(price: ModelPrice, promptTokens: number): ModelPrice {
  const long = price.longPrompt;
  const p = long && promptTokens > long.threshold ? long.price : price;
  return { input: p.input, output: p.output, cacheRead: p.cacheRead, cacheWrite: p.cacheWrite };
}

/** The dearest price of every kind, at every tier: for a model the table does not know. */
const DEAREST: ModelPrice = (() => {
  const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const model of Object.values(AI_MODELS)) {
    const price = tierOf(model, Number.POSITIVE_INFINITY);
    for (const field of PRICE_FIELDS) out[field] = Math.max(out[field], model[field], price[field]);
  }
  return out;
})();

/**
 * The flat price of `model` for a prompt of `promptTokens` (unknown = the
 * dearest tier), never below the requested model's at the same prompt (an
 * unknown model costs the most).
 */
export function priceOf(model: string | null, requested: string, promptTokens = Number.POSITIVE_INFINITY): ModelPrice {
  const named = tierOf(model !== null && Object.hasOwn(AI_MODELS, model) ? AI_MODELS[model]! : DEAREST, promptTokens);
  const floor = tierOf(Object.hasOwn(AI_MODELS, requested) ? AI_MODELS[requested]! : DEAREST, promptTokens);
  return {
    input: Math.max(named.input, floor.input),
    output: Math.max(named.output, floor.output),
    cacheRead: Math.max(named.cacheRead, floor.cacheRead),
    cacheWrite: Math.max(named.cacheWrite, floor.cacheWrite),
  };
}

/**
 * Micros the request can cost at most: every attempt, all input at its
 * dearest, all of max_tokens. Input tokens are at most the UTF-8 bytes of the
 * body sent, but each image counts by its pixels instead of its base64.
 */
export function worstCase(request: CheckedRequest): number {
  const inputTokens = Math.max(0, Buffer.byteLength(request.body, 'utf8') - request.imageChars) + request.imageTokens;
  const attempts = [{ model: request.model as string | null, maxTokens: request.maxTokens }, ...request.fallbacks];
  let micros = 0;
  for (const attempt of attempts) {
    // The long-prompt tier, whatever the size: the token count is only bounded from above.
    const price = priceOf(attempt.model, request.model);
    const input = request.longCache ? 2 * price.input : Math.max(price.input, price.cacheWrite);
    micros += inputTokens * input + attempt.maxTokens * price.output;
  }
  return Math.ceil(micros);
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** Tokens of one attempt's prompt: input, cache reads and cache writes (for the price tier). */
function promptTokens(usage: Record<string, unknown>): number {
  const split = usage['cache_creation'];
  const written = isObject(split)
    ? Math.max(count(usage['cache_creation_input_tokens']), count(split['ephemeral_5m_input_tokens']) + count(split['ephemeral_1h_input_tokens']))
    : count(usage['cache_creation_input_tokens']);
  return count(usage['input_tokens']) + count(usage['cache_read_input_tokens']) + written;
}

/** Micros of one usage object (one attempt) for `model`, at the tier its prompt falls in. */
function usageMicros(usage: Record<string, unknown>, model: string | null, requested: string): number {
  const price = priceOf(model, requested, promptTokens(usage));
  let micros =
    count(usage['input_tokens']) * price.input +
    count(usage['output_tokens']) * price.output +
    count(usage['cache_read_input_tokens']) * price.cacheRead;
  const flat = count(usage['cache_creation_input_tokens']) * price.cacheWrite;
  const split = usage['cache_creation'];
  if (isObject(split)) {
    // One-hour cache writes cost twice the input price; five-minute ones the cache write price.
    const detailed = count(split['ephemeral_5m_input_tokens']) * price.cacheWrite + count(split['ephemeral_1h_input_tokens']) * 2 * price.input;
    micros += Math.max(flat, detailed);
  } else micros += flat;
  return micros;
}

/** Micros a reply's usage costs: each attempt of usage.iterations at its own model, else the reply's model. */
export function usageCost(usage: Record<string, unknown>, replyModel: string | null, requested: string): number {
  const iterations = usage['iterations'];
  if (Array.isArray(iterations) && iterations.some(isObject)) {
    let micros = 0;
    for (const attempt of iterations) {
      if (!isObject(attempt)) continue;
      const model = typeof attempt['model'] === 'string' ? attempt['model'] : replyModel;
      micros += usageMicros(attempt, model, requested);
    }
    return micros;
  }
  return usageMicros(usage, replyModel, requested);
}

// ---- the proxy: following the reply

/** What the reply has said about its cost so far. */
class UsageTracker {
  model: string | null = null;
  usage: Record<string, unknown> | null = null;
  /** The reply ended as it should (message_stop, or a whole message), so its last usage is final. */
  complete = false;
  serverTools = false;

  private noteUsage(usage: unknown): void {
    if (!isObject(usage)) return;
    this.usage = { ...this.usage, ...usage };
    const tools = usage['server_tool_use'];
    if (isObject(tools) && Object.values(tools).some((n) => count(n) > 0)) this.serverTools = true;
  }

  /** One server-sent event's data. */
  event(event: unknown): void {
    if (!isObject(event)) return;
    switch (event['type']) {
      case 'message_start': {
        const message = event['message'];
        if (!isObject(message)) return;
        if (typeof message['model'] === 'string') this.model = message['model'];
        this.noteUsage(message['usage']);
        return;
      }
      case 'message_delta':
        this.noteUsage(event['usage']);
        return;
      case 'message_stop':
        this.complete = true;
        return;
      case 'content_block_start': {
        // Server-side fallback mid-output: the model that continues.
        const block = event['content_block'];
        if (isObject(block) && block['type'] === 'fallback' && isObject(block['to']) && typeof block['to']['model'] === 'string') {
          this.model = block['to']['model'];
        }
        return;
      }
    }
  }

  /** A whole JSON reply. */
  json(body: unknown): void {
    if (!isObject(body)) return;
    if (typeof body['model'] === 'string') this.model = body['model'];
    this.noteUsage(body['usage']);
    if (body['type'] === 'message') this.complete = true;
  }

  /**
   * Micros the reply's last usage says, or null when it named none. Final
   * only when `complete`: the deltas relayed say nothing about the thinking
   * billed, so a reply cut short is booked at its reservation at least.
   */
  cost(requested: string): number | null {
    if (!this.usage) return null;
    return usageCost(this.usage, this.model ?? requested, requested);
  }
}

/** Splits an event stream into lines and hands each `data:` line's JSON to the tracker. */
class SseReader {
  private text = '';
  private skipping = false;
  private readonly decoder = new TextDecoder();
  private readonly tracker: UsageTracker;

  constructor(tracker: UsageTracker) {
    this.tracker = tracker;
  }

  push(bytes: Uint8Array): void {
    this.text += this.decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = this.text.indexOf('\n')) >= 0) {
      const line = this.text.slice(0, newline);
      this.text = this.text.slice(newline + 1);
      if (this.skipping) {
        this.skipping = false;
        continue;
      }
      if (!line.startsWith('data:')) continue;
      try {
        this.tracker.event(JSON.parse(line.slice(5)));
      } catch {
        // Not JSON: nothing to learn from it.
      }
    }
    if (this.text.length > SSE_LINE_MAX) {
      this.text = '';
      this.skipping = true;
    }
  }

  end(): void {
    this.push(new Uint8Array(0));
  }
}

/** Keeps a JSON reply (up to a size) to read its usage at the end. */
class JsonReader {
  private readonly parts: Buffer[] = [];
  private size = 0;
  private readonly tracker: UsageTracker;

  constructor(tracker: UsageTracker) {
    this.tracker = tracker;
  }

  push(bytes: Uint8Array): void {
    this.size += bytes.length;
    if (this.size <= JSON_REPLY_PARSE_MAX) this.parts.push(Buffer.from(bytes));
    else this.parts.length = 0;
  }

  end(): void {
    if (this.size > JSON_REPLY_PARSE_MAX) return;
    try {
      this.tracker.json(JSON.parse(Buffer.concat(this.parts).toString('utf8')));
    } catch {
      // Unreadable: no usage seen.
    }
  }
}

/** Resolves when the response can take more, or is gone. */
function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

const SAFE_HEADER = /^[\x20-\x7e]{1,200}$/;
const PASSED_HEADERS = ['request-id', 'retry-after', 'x-should-retry'] as const;

/** The reply's headers as the browser gets them: a known content type and a few harmless ones. */
function replyHeaders(response: Response, sse: boolean): Record<string, string> {
  const type = response.headers.get('content-type') ?? '';
  const out: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': sse ? 'text/event-stream; charset=utf-8' : type.startsWith('application/json') ? 'application/json' : 'text/plain; charset=utf-8',
  };
  if (sse) out['X-Accel-Buffering'] = 'no';
  for (const name of PASSED_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null && SAFE_HEADER.test(value)) out[name] = value;
  }
  return out;
}

// ---- the proxy: admission and booking

interface Reservation {
  readonly id: number;
  readonly keyId: string;
  readonly micros: number;
}

/**
 * Chooses the first key with room for `worst` and reserves it, in one
 * transaction with the checks, so parallel requests cannot overspend.
 */
function admit(ctx: Ctx, userId: string, orgId: string, tool: AiTool, model: string, worst: number): Reservation {
  // Before, not inside: a refusal rolls the transaction back, and a sweep with it.
  sweepReservations(ctx);
  return ctx.db.transaction((): Reservation => {
    if (!aiAllowed(ctx, userId, orgId).includes(tool)) throw notAllowed(NOT_A_MEMBER);
    const candidates = ctx.db
      .prepare(
        `SELECT k.id, k.limits, g.enabled AS grant_enabled, g.limits AS grant_limits
         FROM org_keys k
         JOIN users u ON u.id = k.owner_id AND u.status = 'active'
         JOIN org_members m ON m.org_id = k.org_id AND m.user_id = k.owner_id AND m.status = 'active'
         LEFT JOIN org_key_grants g ON g.key_id = k.id AND g.user_id = ?
         WHERE k.org_id = ? AND k.enabled = 1
         ORDER BY k.created_at, k.rowid`,
      )
      .all(userId, orgId) as { id: string; limits: string; grant_enabled: number | null; grant_limits: string | null }[];
    for (const row of candidates) {
      if (row.grant_enabled === 0) continue;
      const limits = (row.grant_limits === null ? null : storedLimits(row.grant_limits, true)) ?? keyDefaults(row);
      if (!hasRoom(limits, spendOf(ctx, row.id, userId), worst)) continue;
      const inserted = ctx.db
        .prepare('INSERT INTO ai_usage (key_id, user_id, at, micros, model, tool, pending) VALUES (?, ?, ?, ?, ?, ?, 1)')
        .run(row.id, userId, ctx.now(), worst, model, tool);
      return { id: Number(inserted.lastInsertRowid), keyId: row.id, micros: worst };
    }
    throw new ProxyError(402, 'billing_error', 'The organization’s shared keys have no budget left for this request.');
  });
}

/** Replaces the reservation with what the request cost (0 = nothing: the row goes). */
function book(ctx: Ctx, reservation: Reservation, userId: string, tool: AiTool, model: string, micros: number): void {
  const amount = Math.max(0, Math.ceil(micros));
  try {
    ctx.db.transaction(() => {
      if (amount === 0) {
        ctx.db.prepare('DELETE FROM ai_usage WHERE id = ?').run(reservation.id);
        return;
      }
      const updated = ctx.db.prepare('UPDATE ai_usage SET micros = ?, model = ?, pending = 0 WHERE id = ?').run(amount, model, reservation.id);
      if (Number(updated.changes) > 0) return;
      // The reservation was swept meanwhile; the key may be gone too.
      ctx.db
        .prepare(
          `INSERT INTO ai_usage (key_id, user_id, at, micros, model, tool, pending)
           SELECT ?, ?, ?, ?, ?, ?, 0 WHERE EXISTS (SELECT 1 FROM org_keys WHERE id = ?)`,
        )
        .run(reservation.keyId, userId, ctx.now(), amount, model, tool, reservation.keyId);
    });
  } catch (err) {
    ctx.log(`[quickwb] ai proxy: booking a request failed: ${err instanceof Error ? err.name : 'error'}`);
  }
}

/** The body, at most AI_MAX_BODY_BYTES, held through the byte budgets; `release` gives the room back. */
async function readRequest(ctx: Ctx, r: RouteRequest, auth: UserPrincipal): Promise<{ bytes: Buffer; release: () => void }> {
  const declared = Number(header(r.req, 'content-length') ?? Number.NaN);
  const size = Number.isFinite(declared) && declared >= 0 ? declared : AI_MAX_BODY_BYTES;
  if (size > AI_MAX_BODY_BYTES) throw badRequest('The request is too large.');
  const budget = size < ctx.smallBodyBytes ? ctx.smallUploads : ctx.uploads;
  const gone = new AbortController();
  const onClose = (): void => gone.abort();
  r.res.once('close', onClose);
  if (r.res.destroyed) gone.abort();
  let release: () => void;
  try {
    release = await budget.acquire(auth.userId, size, gone.signal);
  } finally {
    r.res.off('close', onClose);
  }
  try {
    return { bytes: await readBody(r.req, AI_MAX_BODY_BYTES, ctx.bodyPace), release };
  } catch (err) {
    release();
    throw err;
  }
}

function upstreamUrl(ctx: Ctx, r: RouteRequest): string {
  return `${ctx.aiUpstream.replace(/\/+$/, '')}/v1/messages${r.query.get('beta') === 'true' ? '?beta=true' : ''}`;
}

/** POST /api/ai/v1/messages */
async function proxy(ctx: Ctx, r: RouteRequest): Promise<void> {
  const state = stateOf(ctx);
  let slot: string | null = null;
  /** Gives the parallel slot back: when the request ends, or when its browser leaves (forward). */
  const freeSlot = (): void => {
    if (slot !== null) bump(state.running, slot, -1);
    slot = null;
  };
  try {
    const auth = requireSession(ctx, r);
    const orgId = (header(r.req, AI_ORG_HEADER) ?? '').trim();
    const tool = (header(r.req, AI_TOOL_HEADER) ?? '').trim();
    const board = header(r.req, AI_BOARD_HEADER)?.trim() ?? '';
    if (!ID_PATTERN.test(orgId)) throw badRequest(`The ${AI_ORG_HEADER} header must name an organization.`);
    if (!isTool(tool)) throw badRequest(`The ${AI_TOOL_HEADER} header must name an AI tool.`);
    if (board !== '' && !ID_PATTERN.test(board)) throw notAllowed(NOT_A_MEMBER);
    const boardId = board === '' ? null : board;
    checkCaller(ctx, auth, orgId, tool, boardId);

    const running = state.running.get(auth.userId) ?? 0;
    if (running >= AI_MAX_PARALLEL) throw new ProxyError(429, 'rate_limit_error', 'Too many AI requests at once. Wait for one to finish.');
    bump(state.running, auth.userId, 1);
    slot = auth.userId;

    const { bytes, release } = await readRequest(ctx, r, auth);
    try {
      stillValid(ctx, auth);
      const request = checkRequest(bytes);
      const reservation = admit(ctx, auth.userId, orgId, tool, request.model, worstCase(request));
      state.reservations.add(reservation.id);
      try {
        await forward(ctx, r, auth, orgId, tool, request, reservation, release, freeSlot);
      } finally {
        state.reservations.delete(reservation.id);
      }
    } finally {
      release();
    }
  } catch (err) {
    const error = toProxyError(err);
    if (!error) ctx.log(`[quickwb] ai proxy failed: ${err instanceof Error ? `${err.name}: ${err.message}` : 'error'}`);
    sendProxyError(r, error ?? new ProxyError(500, 'api_error', 'Something went wrong on the server.'));
  } finally {
    freeSlot();
  }
}

/** Sends the request upstream with the chosen key, relays the reply and books what it cost. */
async function forward(
  ctx: Ctx,
  r: RouteRequest,
  auth: UserPrincipal,
  orgId: string,
  tool: AiTool,
  request: CheckedRequest,
  reservation: Reservation,
  releaseBody: () => void,
  freeSlot: () => void,
): Promise<void> {
  const unseenCounts = stateOf(ctx).unseen;
  const tracker = new UsageTracker();
  /** 'none' = nothing went upstream; 'sent' = asked, no reply; then the reply's status. */
  let outcome: 'none' | 'sent' | 'error' | 'ok' = 'none';
  let clientGone = false;
  let sse = false;
  const upstream = new AbortController();
  let idle: NodeJS.Timeout | undefined;
  const stillThere = (): void => {
    clearTimeout(idle);
    idle = setTimeout(() => upstream.abort(), UPSTREAM_LIMITS.idleMs);
  };
  let unseen: NodeJS.Timeout | undefined;
  let countedUnseen = false;
  const onClose = (): void => {
    if (r.res.writableFinished || clientGone) return;
    clientGone = true;
    // Upstream is not stopped for the browser: what it generated is billed in full (thinking
    // too, which sends nothing while it runs), so the reply is read to the end unseen and its
    // final usage booked. Its reservation stays until then (admission counts it), but its slot
    // is free: a cancelled request does not hold up the next one. Bounded by the idle guard,
    // by unseenMs and by unseenPerUser; one given up is booked at its reservation at least.
    freeSlot();
    if ((unseenCounts.get(auth.userId) ?? 0) >= UPSTREAM_LIMITS.unseenPerUser) {
      upstream.abort();
      return;
    }
    bump(unseenCounts, auth.userId, 1);
    countedUnseen = true;
    unseen = setTimeout(() => upstream.abort(), UPSTREAM_LIMITS.unseenMs);
  };
  r.res.on('close', onClose);
  try {
    let apiKey: string;
    try {
      const key = keyRow(ctx, orgId, reservation.keyId);
      apiKey = unseal(requireOrgKey(ctx, auth, orgId), key.api_key, apiKeyAad(orgId, key.id)).toString('utf8');
    } catch {
      throw new ProxyError(500, 'api_error', 'The shared key could not be opened.');
    }
    const version = header(r.req, 'anthropic-version')?.trim() ?? '';
    const betas = allowedBetas(r.req.headers['anthropic-beta']);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : DEFAULT_ANTHROPIC_VERSION,
      ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
    };
    const body = request.body;
    if (r.res.destroyed) clientGone = true;
    if (clientGone) return;
    outcome = 'sent';
    stillThere();
    let response: Response;
    try {
      response = await ctx.fetch(upstreamUrl(ctx, r), { method: 'POST', headers, body, signal: upstream.signal });
    } catch {
      if (clientGone) return;
      // Given up by the idle guard: upstream had the request and may have worked on it (a JSON
      // reply's headers come only at its end), so the reservation is booked ('sent').
      if (!upstream.signal.aborted) outcome = 'none';
      ctx.log('[quickwb] ai proxy: the upstream request failed.');
      throw new ProxyError(upstream.signal.aborted ? 504 : 502, 'api_error', upstream.signal.aborted ? UPSTREAM_TIMEOUT_MESSAGE : 'The AI service could not be reached.');
    } finally {
      releaseBody();
    }
    outcome = response.ok ? 'ok' : 'error';
    if (!response.ok) ctx.log(`[quickwb] ai proxy: upstream answered ${response.status}.`);
    sse = (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
    const reader = sse ? new SseReader(tracker) : new JsonReader(tracker);
    if (!clientGone) {
      r.res.writeHead(response.status, replyHeaders(response, sse));
      // The SDK sees the status at once, not with the first event.
      r.res.flushHeaders();
    }
    const stream = response.body?.getReader();
    try {
      while (stream) {
        stillThere();
        const { done, value } = await stream.read();
        if (done) break;
        reader.push(value);
        if (clientGone) continue;
        if (!r.res.write(value)) await drained(r.res);
      }
      reader.end();
      if (!clientGone) r.res.end();
    } catch {
      // Upstream broke off or was given up: booked at the reservation at least (below).
      reader.end();
      if (!r.res.writableEnded) r.res.destroy();
    } finally {
      stream?.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(idle);
    clearTimeout(unseen);
    if (countedUnseen) bump(unseenCounts, auth.userId, -1);
    r.res.off('close', onClose);
    const model = tracker.model ?? request.model;
    const seen = tracker.cost(request.model);
    let micros = 0;
    if (outcome === 'ok') {
      // A reply that ended without its final usage (broken off, given up) may have been billed
      // up to the worst case: never less than the reservation.
      micros = tracker.complete ? (seen ?? reservation.micros) : Math.max(seen ?? 0, reservation.micros);
      // Server tools are refused up front; if one ran anyway, its cost is unknown.
      if (tracker.serverTools) micros = Math.max(micros, reservation.micros);
    } else if (outcome === 'error') micros = seen ?? 0;
    else if (outcome === 'sent') micros = reservation.micros; // asked, then given up with no answer: unknown
    book(ctx, reservation, auth.userId, tool, model, micros);
  }
}
