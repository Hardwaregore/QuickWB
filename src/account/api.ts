/**
 * Typed client for the QuickWB server (wire contract: server/protocol.ts).
 * DOM-free apart from fetch, which is passed in (unit-tested with a fake).
 *
 * Paths are resolved against `base` (document.baseURI), so the app also works
 * below a sub-path. Every mutating request carries CSRF_HEADER. Every failure
 * is an ApiFailure: `status` 0 with code 'network' when no answer arrived
 * (offline, refused, timed out), 'bad_response' when a success answer is not
 * what the contract says. Answers are validated, never trusted.
 */
import {
  ASSET_MIME_HEADER,
  ASSET_NAME_HEADER,
  CSRF_HEADER,
  type AccountSettings,
  type AssetMeta,
  type BoardMeta,
  type BoardRecord,
  type BoardSaved,
  type Credentials,
  type PasswordChange,
  type SessionInfo,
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

/** Worth sending again later: no answer, a server error, a timeout or a rate limit. */
export function isTransient(err: unknown): boolean {
  if (!(err instanceof ApiFailure)) return false;
  return err.status === 0 || err.status >= 500 || err.status === 408 || err.status === 429 || err.code === 'bad_response';
}

/** A sentence for the user. */
export function errorText(err: unknown): string {
  if (!(err instanceof ApiFailure)) return 'Something went wrong.';
  switch (err.code) {
    case 'network':
      return 'Cannot reach the server.';
    case 'bad_credentials':
      return 'Wrong username or password.';
    case 'rate_limited':
      return 'Too many attempts. Wait a moment and try again.';
    case 'username_taken':
      return 'That username is already taken.';
    case 'signup_disabled':
      return 'Creating accounts is turned off on this server.';
    case 'unauthenticated':
      return 'Your session has ended. Sign in again.';
    default:
      return err.message || 'The server could not do that.';
  }
}

export type SessionProbe =
  | { readonly kind: 'server'; readonly info: SessionInfo }
  /** Something answered, but it is not a QuickWB server (static hosting). */
  | { readonly kind: 'none' }
  /** No answer, or a server / proxy error. */
  | { readonly kind: 'unreachable' };

const TIMEOUT_MS = 20_000;
const SAVE_TIMEOUT_MS = 90_000;
const ASSET_TIMEOUT_MS = 10 * 60_000;
const MAX_ASSET_NAME = 200;
const MIME_RE = /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** A mime type that is safe to use as a header value and as a Blob type. */
export function safeMime(value: unknown): string {
  return typeof value === 'string' && MIME_RE.test(value) ? value : 'application/octet-stream';
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function badResponse(status: number): ApiFailure {
  return new ApiFailure(status, 'bad_response', 'The server sent an answer this app does not understand.');
}

function toUser(v: unknown): User | null {
  return isRec(v) && typeof v.id === 'string' && typeof v.username === 'string' ? { id: v.id, username: v.username } : null;
}

function toMeta(v: unknown): BoardMeta | null {
  if (!isRec(v)) return null;
  const { id, name, updatedAt, version } = v;
  if (typeof id !== 'string' || id === '' || typeof version !== 'number' || !Number.isFinite(version)) return null;
  return {
    id,
    name: typeof name === 'string' ? name : 'Board',
    updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0,
    version,
  };
}

function toAssetMeta(v: unknown): AssetMeta | null {
  if (!isRec(v) || typeof v.id !== 'string') return null;
  return {
    id: v.id,
    name: typeof v.name === 'string' && v.name !== '' && v.name.length <= 1000 ? v.name : 'file',
    mime: safeMime(v.mime),
    size: typeof v.size === 'number' && Number.isFinite(v.size) ? v.size : 0,
  };
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface Api {
  probeSession(timeoutMs: number): Promise<SessionProbe>;
  register(credentials: Credentials): Promise<User>;
  login(credentials: Credentials): Promise<User>;
  logout(): Promise<void>;
  changePassword(change: PasswordChange): Promise<void>;
  deleteAccount(password: string): Promise<void>;
  getSettings(): Promise<AccountSettings | null>;
  putSettings(settings: AccountSettings): Promise<void>;
  listBoards(): Promise<BoardMeta[]>;
  createBoard(name: string): Promise<BoardMeta>;
  getBoard(id: string): Promise<BoardRecord>;
  /** `body` is the serialized BoardSave (the caller already needs the string). */
  saveBoard(id: string, body: string): Promise<BoardSaved>;
  renameBoard(id: string, name: string): Promise<BoardMeta>;
  deleteBoard(id: string): Promise<void>;
  putAsset(boardId: string, assetId: string, asset: { blob: Blob; name: string; mime: string }): Promise<void>;
  getAsset(boardId: string, assetId: string): Promise<Blob>;
}

export function createApi(options: { fetch: FetchLike; base: string }): Api {
  const { fetch, base } = options;
  const url = (path: string): string => new URL(`api/${path}`, base).href;
  const seg = encodeURIComponent;

  /** One request; `read` consumes the body inside the time limit. */
  async function send<T>(method: string, path: string, init: RequestInit, timeoutMs: number, read: (res: Response) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
    if (method !== 'GET') headers[CSRF_HEADER] = '1';
    try {
      const res = await fetch(url(path), { ...init, method, headers, cache: 'no-store', signal: controller.signal });
      if (!res.ok) {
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
      return await read(res);
    } catch (err) {
      if (err instanceof ApiFailure) throw err;
      throw new ApiFailure(0, 'network', 'Cannot reach the server.');
    } finally {
      clearTimeout(timer);
    }
  }

  const json = (method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<Answer> =>
    send(
      method,
      path,
      body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) },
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

  const expect = <T>(answer: Answer, value: T | null): T => {
    if (value === null) throw badResponse(answer.status);
    return value;
  };

  const signIn = async (path: 'login' | 'register', credentials: Credentials): Promise<User> => {
    const a = await json('POST', path, { username: credentials.username, password: credentials.password });
    return expect(a, isRec(a.body) ? toUser(a.body.user) : null);
  };

  return {
    async probeSession(timeoutMs) {
      try {
        return await send('GET', 'session', {}, timeoutMs, async (res): Promise<SessionProbe> => {
          let body: unknown;
          try {
            body = await res.json();
          } catch {
            return { kind: 'none' };
          }
          if (!isRec(body) || body.app !== 'quickwb') return { kind: 'none' };
          const user = body.user === null ? null : toUser(body.user);
          if (body.user !== null && user === null) return { kind: 'none' };
          return { kind: 'server', info: { app: 'quickwb', user, signupAllowed: body.signupAllowed === true } };
        });
      } catch (err) {
        const status = err instanceof ApiFailure ? err.status : 0;
        return { kind: status === 0 || status >= 500 ? 'unreachable' : 'none' };
      }
    },
    register: (c) => signIn('register', c),
    login: (c) => signIn('login', c),
    async logout() {
      await json('POST', 'logout');
    },
    async changePassword(change) {
      await json('POST', 'password', change);
    },
    async deleteAccount(password) {
      await json('DELETE', 'account', { password });
    },
    async getSettings() {
      const a = await json('GET', 'settings');
      if (!isRec(a.body)) throw badResponse(a.status);
      const s = a.body.settings;
      if (s === null) return null;
      if (!isRec(s) || typeof s.apiKey !== 'string' || typeof s.model !== 'string') throw badResponse(a.status);
      // The options are optional; solve/settings.ts sanitises whatever is here.
      return { ...s, apiKey: s.apiKey, model: s.model };
    },
    async putSettings(settings) {
      await json('PUT', 'settings', { ...settings });
    },
    async listBoards() {
      const a = await json('GET', 'boards');
      const list = isRec(a.body) && Array.isArray(a.body.boards) ? a.body.boards : null;
      return expect(a, list).flatMap((v) => toMeta(v) ?? []);
    },
    async createBoard(name) {
      const a = await json('POST', 'boards', { name });
      return expect(a, toMeta(a.body));
    },
    async getBoard(id) {
      const a = await json('GET', `boards/${seg(id)}`, undefined, SAVE_TIMEOUT_MS);
      const body = isRec(a.body) ? a.body : null;
      const meta = body ? toMeta(body.meta) : null;
      if (!body || !meta || body.data === undefined || !Array.isArray(body.assets)) throw badResponse(a.status);
      return {
        meta,
        data: body.data as BoardRecord['data'],
        assets: body.assets.flatMap((v) => toAssetMeta(v) ?? []),
      };
    },
    async saveBoard(id, body) {
      const a = await json('PUT', `boards/${seg(id)}`, body, SAVE_TIMEOUT_MS);
      const b = isRec(a.body) ? a.body : null;
      if (!b || typeof b.version !== 'number' || !Array.isArray(b.missingAssets)) throw badResponse(a.status);
      return {
        version: b.version,
        updatedAt: typeof b.updatedAt === 'number' ? b.updatedAt : 0,
        missingAssets: b.missingAssets.filter((v): v is string => typeof v === 'string'),
      };
    },
    async renameBoard(id, name) {
      const a = await json('PATCH', `boards/${seg(id)}`, { name });
      return expect(a, toMeta(a.body));
    },
    async deleteBoard(id) {
      await json('DELETE', `boards/${seg(id)}`);
    },
    async putAsset(boardId, assetId, asset) {
      const name = asset.name.slice(0, MAX_ASSET_NAME).replace(LONE_SURROGATE, '�');
      await send(
        'PUT',
        `boards/${seg(boardId)}/assets/${seg(assetId)}`,
        {
          headers: {
            'content-type': 'application/octet-stream',
            [ASSET_NAME_HEADER]: encodeURIComponent(name),
            [ASSET_MIME_HEADER]: safeMime(asset.mime),
          },
          body: asset.blob,
        },
        ASSET_TIMEOUT_MS,
        async () => undefined,
      );
    },
    getAsset: (boardId, assetId) =>
      send('GET', `boards/${seg(boardId)}/assets/${seg(assetId)}`, {}, ASSET_TIMEOUT_MS, (res) => res.blob()),
  };
}
