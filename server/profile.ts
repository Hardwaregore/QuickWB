/**
 * Profiles: the display name and picture other people see (stored in the
 * clear, like the username), the signed-in user's own profile with their
 * storage, looking people up by username to share with them, and serving
 * profile pictures.
 *
 * A picture is accepted only as PNG, JPEG or WebP whose first bytes say so,
 * with its width and height read from the image header (PNG IHDR, JPEG SOFn,
 * WebP VP8 / VP8L / VP8X) and at most AVATAR_MAX_SIDE each, so a small file
 * cannot unpack into a huge bitmap in everyone's browser. It is always served
 * with the type it was checked as, `nosniff` and a sandboxing CSP, so it can
 * never run as a page. Its URL carries its version,
 * which changes with every upload (also after a removal), so it may be cached
 * for good.
 */
import type { Ctx, RouteRequest, Methods, UserPrincipal } from './context.ts';
import type { UserRow } from './db.ts';
import { clientAddress, header, HttpError, invalid, notFound, rateLimitKey, readBody, readJson, sendJson } from './http.ts';
import {
  AVATAR_MAX_BYTES,
  AVATAR_MAX_SIDE,
  AVATAR_TYPES,
  DISPLAY_NAME_MAX,
  ID_PATTERN,
  NAME_CONTROL,
  USERNAME_PATTERN,
  type Profile,
  type PublicUser,
  type User,
} from './protocol.ts';
import { requireSession, stillValid } from './sessions.ts';
import { quotaOf } from './settings.ts';

const PROFILE_BYTES = 4 * 1024;
/** Lookups per signed-in user and per address, per minute: enough to type names, too few to list everyone. */
const LOOKUPS_PER_USER = 30;
const LOOKUPS_PER_ADDRESS = 120;
const LOOKUP_WINDOW_MS = 60_000;
const CONTROL = NAME_CONTROL;

type Visible = Pick<UserRow, 'id' | 'username' | 'display_name' | 'avatar_version' | 'avatar_type'>;

export function publicUser(row: Visible): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatar: row.avatar_type === null ? 0 : row.avatar_version,
  };
}

export function userOf(row: Visible & Pick<UserRow, 'role'>): User {
  return { ...publicUser(row), role: row.role === 'admin' ? 'admin' : 'user' };
}

export function publicUserById(ctx: Pick<Ctx, 'db'>, userId: string): PublicUser | null {
  const row = ctx.db
    .prepare('SELECT id, username, display_name, avatar_version, avatar_type FROM users WHERE id = ?')
    .get(userId) as Visible | undefined;
  return row ? publicUser(row) : null;
}

/** The signed-in user as the API shows them. */
export function currentUser(ctx: Pick<Ctx, 'db'>, auth: UserPrincipal): User {
  const row = ctx.db.userById(auth.userId);
  if (!row) throw new HttpError(401, 'unauthenticated', 'You are not signed in.');
  return userOf(row);
}

function profile(ctx: Ctx, auth: UserPrincipal): Profile {
  const row = ctx.db.userById(auth.userId);
  if (!row) throw new HttpError(401, 'unauthenticated', 'You are not signed in.');
  return {
    user: userOf(row),
    createdAt: row.created_at,
    storageBytes: ctx.db.usage(auth.userId),
    quotaBytes: quotaOf(ctx, row.quota_bytes),
    boards: ctx.db.boardCount(auth.userId),
  };
}

/** The type the bytes really are, when it is one of AVATAR_TYPES. */
export function imageType(bytes: Uint8Array): string | null {
  const starts = (...values: number[]): boolean => values.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  const ascii = (from: number, to: number): string => Buffer.from(bytes.subarray(from, to)).toString('latin1');
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/** JPEG start-of-frame markers (SOF0-3, 5-7, 9-11, 13-15): the ones that carry the frame size. */
const JPEG_SOF: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(b: Buffer): ImageSize | null {
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    // Markers without a length: TEM, RST0-7 (SOI again would be odd but harmless).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / start of scan before any frame header
    const length = b.readUInt16BE(at + 2);
    if (length < 2) return null;
    if (JPEG_SOF.has(marker)) {
      if (length < 7 || at + 9 > b.length) return null;
      return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

function webpSize(b: Buffer): ImageSize | null {
  if (b.length < 30) return null;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), then the start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Width and height from the header of an image of `type` (one of AVATAR_TYPES), or null when it cannot be read. */
export function imageSize(bytes: Uint8Array, type: string): ImageSize | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size: ImageSize | null = null;
  if (type === 'image/png') {
    // Signature, then the IHDR chunk first: length, 'IHDR', width, height (big-endian).
    if (b.length >= 24 && b.toString('latin1', 12, 16) === 'IHDR') size = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } else if (type === 'image/jpeg') {
    size = jpegSize(b);
  } else if (type === 'image/webp') {
    size = webpSize(b);
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}

async function updateProfile(ctx: Ctx, auth: UserPrincipal, r: RouteRequest): Promise<void> {
  const { displayName } = await readJson(r.req, PROFILE_BYTES);
  if (typeof displayName !== 'string') throw invalid();
  const name = displayName.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (name.length > DISPLAY_NAME_MAX || CONTROL.test(name)) {
    throw invalid(`A display name is at most ${DISPLAY_NAME_MAX} characters.`);
  }
  stillValid(ctx, auth);
  ctx.db.setDisplayName(auth.userId, name);
  sendJson(r.res, 200, currentUser(ctx, auth));
}

async function putAvatar(ctx: Ctx, auth: UserPrincipal, r: RouteRequest): Promise<void> {
  const declared = (header(r.req, 'content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!AVATAR_TYPES.includes(declared)) throw invalid('A profile picture is a PNG, JPEG or WebP image.');
  const bytes = await readBody(r.req, AVATAR_MAX_BYTES, ctx.bodyPace);
  if (imageType(bytes) !== declared) throw invalid('The file is not the image it says it is.');
  const size = imageSize(bytes, declared);
  if (!size) throw invalid('The picture cannot be read.');
  if (size.width > AVATAR_MAX_SIDE || size.height > AVATAR_MAX_SIDE) {
    throw invalid(`A profile picture is at most ${AVATAR_MAX_SIDE} by ${AVATAR_MAX_SIDE} pixels.`);
  }
  stillValid(ctx, auth);
  ctx.db.setAvatar(auth.userId, declared, bytes);
  sendJson(r.res, 200, currentUser(ctx, auth));
}

function lookup(ctx: Ctx, auth: UserPrincipal, r: RouteRequest): void {
  const wait =
    ctx.limiter.take(`lookup ${rateLimitKey(clientAddress(r.req))}`, LOOKUPS_PER_ADDRESS, LOOKUP_WINDOW_MS) ||
    ctx.limiter.take(`lookup user ${auth.userId}`, LOOKUPS_PER_USER, LOOKUP_WINDOW_MS);
  if (wait > 0) {
    throw new HttpError(429, 'rate_limited', 'Too many lookups. Try again in a moment.', { retryAfterS: Math.ceil(wait / 1000) });
  }
  const name = (r.query.get('name') ?? '').trim().toLowerCase();
  const missing = new HttpError(404, 'user_not_found', 'There is nobody with that username.');
  if (!USERNAME_PATTERN.test(name)) throw missing;
  const row = ctx.db.userByName(name);
  if (!row || row.status !== 'active') throw missing;
  sendJson(r.res, 200, publicUser(row));
}

function sendAvatar(ctx: Ctx, r: RouteRequest, userId: string): void {
  const avatar = ctx.db.avatar(userId);
  // Only the types it was checked as on the way in.
  if (!avatar || !AVATAR_TYPES.includes(avatar.type)) throw notFound();
  const current = r.query.get('v') === String(avatar.version);
  r.res.writeHead(200, {
    'Content-Type': avatar.type,
    'Content-Length': avatar.bytes.length,
    'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': 'inline',
  });
  r.res.end(r.req.method === 'HEAD' ? undefined : avatar.bytes);
}

export function routes(ctx: Ctx, r: RouteRequest): Methods | null {
  const [first, second, third, ...rest] = r.segments;
  if (first === 'profile' && rest.length === 0) {
    if (second === undefined) {
      return {
        GET: () => sendJson(r.res, 200, profile(ctx, requireSession(ctx, r))),
        PATCH: () => updateProfile(ctx, requireSession(ctx, r), r),
      };
    }
    if (second === 'avatar' && third === undefined) {
      return {
        PUT: () => putAvatar(ctx, requireSession(ctx, r), r),
        DELETE: () => {
          const auth = requireSession(ctx, r);
          ctx.db.clearAvatar(auth.userId);
          sendJson(r.res, 200, currentUser(ctx, auth));
        },
      };
    }
    return null;
  }
  if (first === 'users' && rest.length === 0) {
    if (second === 'lookup' && third === undefined) return { GET: () => lookup(ctx, requireSession(ctx, r), r) };
    if (second !== undefined && ID_PATTERN.test(second) && third === 'avatar') return { GET: () => sendAvatar(ctx, r, second) };
  }
  return null;
}
