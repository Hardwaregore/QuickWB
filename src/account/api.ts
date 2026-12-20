/**
 * Typed client for the QuickWB server (wire contract: server/protocol.ts and
 * the protocol-*.ts files next to it). DOM-free apart from fetch, which is
 * passed in (unit-tested with a fake).
 *
 * Paths are resolved against `base` (document.baseURI), so the app also works
 * below a sub-path. Every mutating request carries CSRF_HEADER; a client made
 * with a share-link token (guest mode) sends LINK_HEADER on every request.
 * Every failure is an ApiFailure: `status` 0 with code 'network' when no
 * answer arrived (offline, refused, timed out), 'bad_response' when a success
 * answer is not what the contract says. Answers are validated, never trusted.
 *
 * The core routes are here; the feature routes are in api-admin.ts,
 * api-sharing.ts (sharing and organizations), api-ai.ts (pooled keys and
 * LaTeX), api-tokens.ts, api-oauth.ts (apps connected by signing in) and
 * api-live.ts, merged into the one object below.
 */
import {
  AI_TOOLS,
  ASSET_MIME_HEADER,
  ASSET_NAME_HEADER,
  type AccountSettings,
  type AiTool,
  type AssetMeta,
  type BoardMeta,
  type BoardRecord,
  type BoardSaved,
  type BoardView,
  type Credentials,
  type LiveInfo,
  type PasswordChange,
  type Profile,
  type PublicUser,
  type RegisterPending,
  type SessionInfo,
  type SignupMode,
  type User,
} from '../../server/protocol';
import { MAX_KEYS_PER_ORG } from '../../server/protocol-ai';
import { MAX_BOARD_LINKS, MAX_BOARD_MEMBERS, MAX_ORG_MEMBERS, MAX_ORGS_PER_USER } from '../../server/protocol-sharing';
import { adminClient, type AdminClient } from './api-admin';
import { keysClient, latexClient, type KeysClient } from './api-ai';
import { liveClient, type LiveClient } from './api-live';
import { connectedAppsClient, type ConnectedAppsClient } from './api-oauth';
import { orgsClient, sharingClient, type OrgsClient, type SharingClient } from './api-sharing';
import { tokensClient, type TokensClient } from './api-tokens';
import {
  ApiFailure,
  ASSET_TIMEOUT_MS,
  badResponse,
  createWire,
  expect,
  isRec,
  list,
  num,
  oneOf,
  record,
  SAVE_TIMEOUT_MS,
  seg,
  strings,
  toMeta,
  toPublicUser,
  toUser,
  type FetchLike,
} from './api-wire';

export { ApiFailure, type FetchLike } from './api-wire';
export type { AdminClient } from './api-admin';
export type { KeysClient } from './api-ai';
export type { LiveClient, LiveCloseReason, LiveConnection, LiveConnectOptions } from './api-live';
export type { ConnectedAppsClient } from './api-oauth';
export type { OrgsClient, SharingClient } from './api-sharing';
export type { TokensClient } from './api-tokens';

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
    case 'bad_response':
      return 'The server sent an answer this app does not understand.';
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
    case 'pending_approval':
      return 'Your account is waiting for an admin to approve it.';
    case 'banned':
      return 'This account has been suspended.';
    case 'forbidden':
      return 'You do not have permission to do that.';
    case 'read_only':
      return 'You can only view this board.';
    case 'not_ready':
      return 'That person has to sign in once before you can add them.';
    case 'user_not_found':
      return 'There is no account with that username.';
    case 'already_member':
      return 'That person is already a member.';
    case 'last_admin':
      return 'The server needs at least one active admin. Make someone else an admin first.';
    case 'self':
      return 'You cannot do that to your own account.';
    case 'wrong_state':
      return 'That account is not in a state where this applies.';
    case 'owner':
      return 'The owner cannot leave. Hand the organization over first.';
    case 'token_not_allowed':
      return 'An access token cannot do that.';
    case 'latex_unavailable':
      return 'This server cannot compile LaTeX figures.';
    case 'latex_error':
      return err.message ? `The figure did not compile: ${err.message}` : 'The figure did not compile.';
    case 'latex_timeout':
      return 'The figure took too long to compile.';
    case 'stale_epoch':
    case 'unknown_peer':
      return 'The live connection was reset. Reconnecting.';
    case 'shared':
      return 'This board is shared now and saves live. Open it again to keep editing.';
    case 'peer_taken':
      return 'The live connection was taken over. Reconnecting.';
    case 'limit':
      // Sharing (protocol-sharing.ts): a board's people or share links.
      return `A board can have at most ${MAX_BOARD_MEMBERS} people and ${MAX_BOARD_LINKS} share links. Remove one first.`;
    case 'too_many':
      // Organizations (protocol-sharing.ts) and their shared keys (protocol-ai.ts).
      return (
        `That would go over a limit: an organization can have at most ${MAX_ORG_MEMBERS} members and invitations and ` +
        `${MAX_KEYS_PER_ORG} shared keys, and a person can be in at most ${MAX_ORGS_PER_USER} organizations. Remove one first.`
      );
    default:
      // The server's own sentence (not_found, conflict, quota, too_large, invalid ... say what happened).
      return err.message || 'The server could not do that.';
  }
}

export type SessionProbe =
  | { readonly kind: 'server'; readonly info: SessionInfo }
  /** Something answered, but it is not a QuickWB server (static hosting). */
  | { readonly kind: 'none' }
  /** No answer, or a server / proxy error. */
  | { readonly kind: 'unreachable' };

/** What registering gives: the signed-in user, or a note that an admin has to approve the account first. */
export type RegisterResult = User | RegisterPending;

export function isPending(result: RegisterResult): result is RegisterPending {
  return (result as Partial<RegisterPending>).pending === true;
}

const MAX_ASSET_NAME = 200;
const MIME_RE = /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const SIGNUP_MODES: readonly SignupMode[] = ['open', 'approval', 'closed'];

/** A mime type that is safe to use as a header value and as a Blob type. */
export function safeMime(value: unknown): string {
  return typeof value === 'string' && MIME_RE.test(value) ? value : 'application/octet-stream';
}

function toAssetMeta(v: unknown): AssetMeta | null {
  if (!isRec(v) || typeof v.id !== 'string') return null;
  return {
    id: v.id,
    name: typeof v.name === 'string' && v.name !== '' && v.name.length <= 1000 ? v.name : 'file',
    mime: safeMime(v.mime),
    size: num(v.size),
  };
}

/** A QuickWB SessionInfo, or null for anything else (a static host's page, a malformed user). */
function toSessionInfo(v: unknown): SessionInfo | null {
  if (!isRec(v) || v.app !== 'quickwb') return null;
  const user = v.user === null ? null : toUser(v.user);
  if (user === null && v.user !== null) return null;
  const signupAllowed = v.signupAllowed === true;
  return {
    app: 'quickwb',
    user,
    signupAllowed,
    signup: oneOf(v.signup, SIGNUP_MODES) ?? (signupAllowed ? 'open' : 'closed'),
    features: { latex: isRec(v.features) && v.features.latex === true },
  };
}

function toLive(v: unknown): LiveInfo | null {
  if (!isRec(v) || typeof v.epoch !== 'string' || v.epoch === '') return null;
  const seq = v.seq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? { epoch: v.epoch, seq } : null;
}

/** The values are sanitised by the caller, like BoardData. */
function toView(v: unknown): BoardView | null {
  return isRec(v) ? { camera: v.camera, prefs: v.prefs, theme: v.theme } : null;
}

function toProfile(v: unknown): Profile | null {
  if (!isRec(v)) return null;
  const user = toUser(v.user);
  if (!user) return null;
  return {
    user,
    createdAt: num(v.createdAt),
    storageBytes: num(v.storageBytes),
    quotaBytes: num(v.quotaBytes),
    boards: num(v.boards),
  };
}

export interface ProfileClient {
  get(): Promise<Profile>;
  update(change: { readonly displayName: string }): Promise<User>;
  /** One of AVATAR_TYPES, at most AVATAR_MAX_BYTES (the server checks both). */
  setAvatar(image: Blob): Promise<User>;
  removeAvatar(): Promise<User>;
}

export interface Api {
  probeSession(timeoutMs: number): Promise<SessionProbe>;
  /** GET /api/session; a failure (or not a QuickWB server) throws, unlike probeSession. */
  session(): Promise<SessionInfo>;
  /** 201 gives the user (and a session); 202 gives { pending: true } (no session yet). */
  register(credentials: Credentials): Promise<RegisterResult>;
  login(credentials: Credentials): Promise<User>;
  logout(): Promise<void>;
  changePassword(change: PasswordChange): Promise<void>;
  deleteAccount(password: string): Promise<void>;
  getSettings(): Promise<AccountSettings | null>;
  putSettings(settings: AccountSettings): Promise<void>;
  /** The same as getSettings / putSettings. */
  settings(): Promise<AccountSettings | null>;
  saveSettings(settings: AccountSettings): Promise<void>;
  /** Every board the user can open: their own, shared with them, their organizations'. */
  listBoards(): Promise<BoardMeta[]>;
  /** The same as listBoards. */
  boards(): Promise<BoardMeta[]>;
  /** With orgId the board is made in that organization. */
  createBoard(name: string, orgId?: string): Promise<BoardMeta>;
  getBoard(id: string): Promise<BoardRecord>;
  /** The same as getBoard. */
  board(id: string): Promise<BoardRecord>;
  /** `body` is the serialized BoardSave (the caller already needs the string). */
  saveBoard(id: string, body: string): Promise<BoardSaved>;
  renameBoard(id: string, name: string): Promise<BoardMeta>;
  deleteBoard(id: string): Promise<void>;
  /** The caller's own camera / prefs / theme of a shared board. */
  saveView(boardId: string, view: BoardView): Promise<void>;
  putAsset(boardId: string, assetId: string, asset: { blob: Blob; name: string; mime: string }): Promise<void>;
  getAsset(boardId: string, assetId: string): Promise<Blob>;
  readonly profile: ProfileClient;
  /** Where a user's picture is, or null when they have none. Needs no session (usable in <img>). */
  avatarUrl(user: PublicUser): string | null;
  /** 404 'user_not_found' for an unknown username. */
  lookupUser(username: string): Promise<PublicUser>;
  readonly admin: AdminClient;
  readonly sharing: SharingClient;
  readonly orgs: OrgsClient;
  readonly keys: KeysClient;
  readonly tokens: TokensClient;
  /** Apps connected by signing in (OAuth), as opposed to with a token. */
  readonly connectedApps: ConnectedAppsClient;
  /** Compiles a TikZ / pgfplots figure (or a whole document): the PDF. */
  latex(source: string): Promise<Blob>;
  readonly live: LiveClient;
  /** The share-link token this client sends in place of a session, or null. */
  readonly linkToken: string | null;
}

export function createApi(options: { fetch: FetchLike; base: string; linkToken?: string }): Api {
  const wire = createWire(options);
  const { json, send } = wire;

  const credentialsBody = (c: Credentials) => ({ username: c.username, password: c.password });

  const getSettings = async (): Promise<AccountSettings | null> => {
    const a = await json('GET', 'settings');
    const s = record(a).settings;
    if (s === null) return null;
    if (!isRec(s) || typeof s.apiKey !== 'string' || typeof s.model !== 'string') throw badResponse(a.status);
    // The options are optional; solve/settings.ts sanitises whatever is here.
    return { ...s, apiKey: s.apiKey, model: s.model };
  };
  const putSettings = async (settings: AccountSettings): Promise<void> => {
    await json('PUT', 'settings', { ...settings });
  };

  const listBoards = async (): Promise<BoardMeta[]> => {
    const a = await json('GET', 'boards');
    return expect(a, list(isRec(a.body) ? a.body.boards : null, toMeta));
  };

  const getBoard = async (id: string): Promise<BoardRecord> => {
    const a = await json('GET', `boards/${seg(id)}`, undefined, SAVE_TIMEOUT_MS);
    const body = isRec(a.body) ? a.body : null;
    const meta = body ? toMeta(body.meta) : null;
    if (!body || !meta || body.data === undefined || !Array.isArray(body.assets)) throw badResponse(a.status);
    return {
      meta,
      data: body.data as BoardRecord['data'],
      assets: body.assets.flatMap((v) => toAssetMeta(v) ?? []),
      live: toLive(body.live),
      view: toView(body.view),
      aiOff: Array.isArray(body.aiOff) ? AI_TOOLS.filter((t: AiTool) => (body.aiOff as unknown[]).includes(t)) : [],
    };
  };

  const avatarUpload = async (image: Blob): Promise<User> => {
    const init = { headers: { 'content-type': safeMime(image.type) }, body: image };
    const a = await send('PUT', 'profile/avatar', init, ASSET_TIMEOUT_MS, async (res) => {
      try {
        return { status: res.status, body: (await res.json()) as unknown };
      } catch {
        throw badResponse(res.status);
      }
    });
    return expect(a, toUser(a.body));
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
          const info = toSessionInfo(body);
          return info ? { kind: 'server', info } : { kind: 'none' };
        });
      } catch (err) {
        const status = err instanceof ApiFailure ? err.status : 0;
        return { kind: status === 0 || status >= 500 ? 'unreachable' : 'none' };
      }
    },
    async session() {
      const a = await json('GET', 'session');
      return expect(a, toSessionInfo(a.body));
    },
    async register(c) {
      const a = await json('POST', 'register', credentialsBody(c));
      const body = record(a);
      if (a.status === 202) {
        if (body.pending !== true) throw badResponse(a.status);
        return { pending: true };
      }
      return expect(a, toUser(body.user));
    },
    async login(c) {
      const a = await json('POST', 'login', credentialsBody(c));
      return expect(a, toUser(record(a).user));
    },
    async logout() {
      await json('POST', 'logout');
    },
    async changePassword(change) {
      await json('POST', 'password', change);
    },
    async deleteAccount(password) {
      await json('DELETE', 'account', { password });
    },
    getSettings,
    putSettings,
    settings: getSettings,
    saveSettings: putSettings,
    listBoards,
    boards: listBoards,
    async createBoard(name, orgId) {
      const a = await json('POST', 'boards', orgId === undefined ? { name } : { name, orgId });
      return expect(a, toMeta(a.body));
    },
    getBoard,
    board: getBoard,
    async saveBoard(id, body) {
      const a = await json('PUT', `boards/${seg(id)}`, body, SAVE_TIMEOUT_MS);
      const b = isRec(a.body) ? a.body : null;
      if (!b || typeof b.version !== 'number' || !Array.isArray(b.missingAssets)) throw badResponse(a.status);
      return {
        version: b.version,
        updatedAt: num(b.updatedAt),
        missingAssets: strings(b.missingAssets),
      };
    },
    async renameBoard(id, name) {
      const a = await json('PATCH', `boards/${seg(id)}`, { name });
      return expect(a, toMeta(a.body));
    },
    async deleteBoard(id) {
      await json('DELETE', `boards/${seg(id)}`);
    },
    async saveView(boardId, view) {
      await json('PUT', `boards/${seg(boardId)}/view`, { camera: view.camera, prefs: view.prefs, theme: view.theme });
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
    profile: {
      async get() {
        const a = await json('GET', 'profile');
        return expect(a, toProfile(a.body));
      },
      async update(change) {
        const a = await json('PATCH', 'profile', { displayName: change.displayName });
        return expect(a, toUser(a.body));
      },
      setAvatar: avatarUpload,
      async removeAvatar() {
        const a = await json('DELETE', 'profile/avatar');
        return expect(a, toUser(a.body));
      },
    },
    avatarUrl(user) {
      return user.avatar > 0 ? wire.url(`users/${seg(user.id)}/avatar?v=${user.avatar}`) : null;
    },
    async lookupUser(username) {
      const a = await json('GET', `users/lookup?name=${seg(username)}`);
      return expect(a, toPublicUser(a.body));
    },
    admin: adminClient(wire),
    sharing: sharingClient(wire),
    orgs: orgsClient(wire),
    keys: keysClient(wire),
    tokens: tokensClient(wire),
    connectedApps: connectedAppsClient(wire),
    latex: latexClient(wire),
    live: liveClient(wire),
    linkToken: options.linkToken || null,
  };
}
