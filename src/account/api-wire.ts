/**
 * The plumbing every part of the server client shares (src/account/api*.ts):
 * the request function, the failure type and the small validators that turn
 * an answer into a contract shape. DOM-free apart from fetch, which is passed in.
 *
 * Kept apart from api.ts so that the feature clients (api-admin.ts,
 * api-sharing.ts, ...) can use it without importing api.ts, which imports them.
 *
 * Validation style, the same everywhere: the fields that identify a thing
 * (ids, roles, the board's version) must be right or the whole value is
 * refused; cosmetic fields (names, sizes, times) fall back to a harmless
 * default; unknown fields are dropped.
 */
import {
  CSRF_HEADER,
  LINK_HEADER,
  NAME_CONTROL,
  type BoardAccessInfo,
  type BoardMeta,
  type BoardRole,
  type OrgRef,
  type PublicUser,
  type User,
} from '../../server/protocol';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  /** 409 'conflict': the version stored on the server. */
  readonly version: number | undefined;

  constructor(status: number, code: string, message: string, version?: number) {
    super(message);
    this.name = 'ApiFailure';
    this.status = status;
    this.code = code;
    this.version = version;
  }
}

export const TIMEOUT_MS = 20_000;
export const SAVE_TIMEOUT_MS = 90_000;
export const ASSET_TIMEOUT_MS = 10 * 60_000;

export function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function badResponse(status: number): ApiFailure {
  return new ApiFailure(status, 'bad_response', 'The server sent an answer this app does not understand.');
}

export function networkFailure(): ApiFailure {
  return new ApiFailure(0, 'network', 'Cannot reach the server.');
}

/** A finite number, else `fallback`. */
export function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/** A non-empty string (ids, tokens), else null. */
export function id(v: unknown): string | null {
  return typeof v === 'string' && v !== '' && v.length <= 200 ? v : null;
}

export function oneOf<T extends string>(v: unknown, values: readonly T[]): T | null {
  return typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : null;
}

/** The valid items of an array (invalid ones dropped), or null when it is not an array. */
export function list<T>(v: unknown, item: (v: unknown) => T | null): T[] | null {
  return Array.isArray(v) ? v.flatMap((x) => item(x) ?? []) : null;
}

/** The strings of an array that pass `ok` (an absent or broken list counts as empty). */
export function strings(v: unknown, ok: (s: string) => boolean = () => true): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && ok(s)) : [];
}

export function toPublicUser(v: unknown): PublicUser | null {
  if (!isRec(v)) return null;
  const userId = id(v.id);
  if (userId === null || typeof v.username !== 'string' || v.username === '') return null;
  const avatar = num(v.avatar);
  return {
    id: userId,
    username: v.username,
    displayName: str(v.displayName).slice(0, 200),
    avatar: Number.isInteger(avatar) && avatar > 0 ? avatar : 0,
  };
}

export function toUser(v: unknown): User | null {
  const base = toPublicUser(v);
  if (!base || !isRec(v)) return null;
  // Anything but a clear 'admin' is a plain user: the safe reading.
  return { ...base, role: v.role === 'admin' ? 'admin' : 'user' };
}

const BOARD_ROLES: readonly BoardRole[] = ['owner', 'editor', 'viewer'];
const VIAS: readonly BoardAccessInfo['via'][] = ['owner', 'member', 'org', 'link'];

export function toBoardRole(v: unknown): BoardRole | null {
  return oneOf(v, BOARD_ROLES);
}

function toAccessInfo(v: unknown): BoardAccessInfo | null {
  if (!isRec(v)) return null;
  const role = toBoardRole(v.role);
  const via = oneOf(v.via, VIAS);
  if (role === null || via === null) return null;
  // Only an explicit true grants managing: the safe reading of a broken answer.
  return { role, manage: v.manage === true, via };
}

export function toOrgRef(v: unknown): OrgRef | null {
  if (!isRec(v)) return null;
  const orgId = id(v.id);
  return orgId === null ? null : { id: orgId, name: str(v.name, 'Organization') };
}

/**
 * A name as it may be shown: without the characters a name may no longer hold
 * (protocol.ts NAME_CONTROL; a board named before they were refused may still
 * have them). Text-direction controls go; controls and line breaks become spaces.
 */
export function plainName(name: string): string {
  if (!NAME_CONTROL.test(name)) return name;
  return name.replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

export function toMeta(v: unknown): BoardMeta | null {
  if (!isRec(v)) return null;
  const { name, updatedAt, version } = v;
  const boardId = id(v.id);
  const access = toAccessInfo(v.access);
  const owner = toPublicUser(v.owner);
  const org = v.org === null || v.org === undefined ? null : toOrgRef(v.org);
  if (boardId === null || typeof version !== 'number' || !Number.isFinite(version) || !access || !owner) return null;
  if (org === null && v.org !== null && v.org !== undefined) return null;
  if (typeof v.shared !== 'boolean') return null;
  return {
    id: boardId,
    name: typeof name === 'string' ? plainName(name) : 'Board',
    updatedAt: num(updatedAt),
    version,
    access,
    owner,
    org,
    shared: v.shared,
    // An older server has no word for it: there, live meant other people.
    withOthers: typeof v.withOthers === 'boolean' ? v.withOthers : v.shared,
  };
}

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export function expect<T>(answer: Answer, value: T | null): T {
  if (value === null) throw badResponse(answer.status);
  return value;
}

/** The body as a record, or a bad_response failure. */
export function record(answer: Answer): Record<string, unknown> {
  if (!isRec(answer.body)) throw badResponse(answer.status);
  return answer.body;
}

/** The transport the client parts share. */
export interface Wire {
  /** Absolute URL of `api/<path>` relative to the page. */
  url(path: string): string;
  /**
   * Starts a request and checks its status: a non-2xx answer becomes an
   * ApiFailure from its ApiError body. The caller reads the body. Headers:
   * CSRF on everything but GET, LINK_HEADER when the client has a link token
   * (`extra` may override it).
   */
  open(method: string, path: string, init: RequestInit, signal: AbortSignal): Promise<Response>;
  /** One request; `read` consumes the body inside the time limit. Every failure is an ApiFailure. */
  send<T>(method: string, path: string, init: RequestInit, timeoutMs: number, read: (res: Response) => Promise<T>): Promise<T>;
  /** A JSON request (a string body is sent as it is) with a JSON or 204 answer. */
  json(method: string, path: string, body?: unknown, timeoutMs?: number, headers?: Record<string, string>): Promise<Answer>;
}

/** `path` segment: always encoded, so an id can never change the route. */
export const seg = encodeURIComponent;

export function createWire(options: { fetch: FetchLike; base: string; linkToken?: string }): Wire {
  const { fetch, base, linkToken } = options;
  const url = (path: string): string => new URL(`api/${path}`, base).href;

  async function open(method: string, path: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
    if (linkToken) headers[LINK_HEADER] = linkToken;
    Object.assign(headers, init.headers as Record<string, string> | undefined);
    if (method !== 'GET') headers[CSRF_HEADER] = '1';
    let res: Response;
    try {
      res = await fetch(url(path), { ...init, method, headers, cache: 'no-store', signal });
    } catch {
      throw networkFailure();
    }
    if (res.ok) return res;
    let code = res.status === 401 ? 'unauthenticated' : res.status === 404 ? 'not_found' : 'error';
    let message = '';
    let version: number | undefined;
    try {
      const body: unknown = await res.json();
      if (isRec(body) && isRec(body.error)) {
        const e = body.error;
        if (typeof e.code === 'string') code = e.code;
        if (typeof e.message === 'string') message = e.message.slice(0, 300);
        if (typeof e.version === 'number') version = e.version;
      }
    } catch {
      // Not JSON (a proxy's error page): the status says enough.
    }
    throw new ApiFailure(res.status, code, message || `The server answered ${res.status}.`, version);
  }

  async function send<T>(method: string, path: string, init: RequestInit, timeoutMs: number, read: (res: Response) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await read(await open(method, path, init, controller.signal));
    } catch (err) {
      if (err instanceof ApiFailure) throw err;
      throw networkFailure();
    } finally {
      clearTimeout(timer);
    }
  }

  const json = (method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS, headers?: Record<string, string>): Promise<Answer> =>
    send(
      method,
      path,
      body === undefined
        ? { headers: { ...headers } }
        : {
            headers: { 'content-type': 'application/json', ...headers },
            body: typeof body === 'string' ? body : JSON.stringify(body),
          },
      timeoutMs,
      async (res) => {
        if (res.status === 204) return { status: res.status, body: null };
        try {
          return { status: res.status, body: (await res.json()) as unknown };
        } catch {
          throw badResponse(res.status);
        }
      },
    );

  return { url, open, send, json };
}
