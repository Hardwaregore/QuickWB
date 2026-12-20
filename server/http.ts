/**
 * Request and response helpers for the API: JSON replies with ApiError bodies,
 * bodies read under a size limit, cookies, the cross-site request check and
 * the address a request came from. Nothing here logs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CSRF_HEADER, MAX_ASSET_BYTES, MAX_BOARD_BYTES, type ApiError } from './protocol.ts';

/** Thrown by a route; the client sees exactly the status, code and message. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly version: number | undefined;
  readonly retryAfterS: number | undefined;

  constructor(status: number, code: string, message: string, extra: { version?: number; retryAfterS?: number } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.version = extra.version;
    this.retryAfterS = extra.retryAfterS;
  }
}

export const invalid = (message = 'The request is not valid.'): HttpError => new HttpError(400, 'invalid', message);
export const notFound = (): HttpError => new HttpError(404, 'not_found', 'Not found.');

/** A rejected body is read and thrown away up to here, so the browser gets the reply rather than a reset. */
const DRAIN_BYTES = Math.max(MAX_ASSET_BYTES, MAX_BOARD_BYTES) + 8 * 1024 * 1024;

const COMMON_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } as const;

export function sendRawJson(res: ServerResponse, status: number, json: string): void {
  const body = Buffer.from(json, 'utf8');
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

export function sendJson(res: ServerResponse, status: number, value: unknown): void {
  sendRawJson(res, status, JSON.stringify(value));
}

export function sendEmpty(res: ServerResponse): void {
  res.writeHead(204, COMMON_HEADERS);
  res.end();
}

export function sendBytes(res: ServerResponse, bytes: Uint8Array): void {
  res.writeHead(200, {
    ...COMMON_HEADERS,
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment',
    'Content-Length': bytes.length,
  });
  res.end(bytes);
}

export function sendError(req: IncomingMessage, res: ServerResponse, error: HttpError): void {
  discardBody(req);
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const body: ApiError = {
    error: { code: error.code, message: error.message, ...(error.version === undefined ? {} : { version: error.version }) },
  };
  if (error.retryAfterS !== undefined) res.setHeader('Retry-After', String(error.retryAfterS));
  // The rest of a stalled body is not waited for.
  if (error.status === 408) res.setHeader('Connection', 'close');
  sendJson(res, error.status, body);
}

/** Lets an unread body flow away, and drops the connection if it is absurdly long. */
function discardBody(req: IncomingMessage): void {
  if (req.complete || req.destroyed) return;
  let seen = 0;
  req.on('data', (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > DRAIN_BYTES) req.destroy();
  });
  req.resume();
}

/** How slowly a body may arrive (it holds memory, and a share of the upload budget, meanwhile). */
export interface BodyPace {
  /** Given up when nothing arrives for this long. */
  readonly idleMs: number;
  /** Also given up when, `graceMs` apart, it averages less than this since the reading began. */
  readonly minBytesPerS: number;
  readonly graceMs: number;
}

/** 16 KiB/s is far below what the app's own request timeouts need for a large file. */
export const BODY_PACE: BodyPace = { idleMs: 60_000, minBytesPerS: 16 * 1024, graceMs: 60_000 };

/**
 * The whole body, at most `limit` bytes: a larger Content-Length is refused
 * before anything is read, and a longer stream as soon as it passes the limit.
 */
export function readBody(req: IncomingMessage, limit: number, pace: BodyPace = BODY_PACE): Promise<Buffer> {
  const tooLarge = (): HttpError => new HttpError(413, 'too_large', 'The request is too large.');
  if (Number(req.headers['content-length']) > limit) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (): void => {
      clearTimeout(idle);
      clearTimeout(slow);
    };
    const fail = (error: unknown): void => {
      stop();
      chunks.length = 0;
      req.off('data', onData);
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      idle.refresh();
      if (size <= limit) chunks.push(chunk);
      else fail(tooLarge());
    };
    const idle = setTimeout(() => fail(new HttpError(408, 'timeout', 'The request stopped arriving.')), pace.idleMs);
    const started = performance.now();
    let slow: NodeJS.Timeout;
    // What has arrived buys time: look again when it is used up.
    const checkPace = (): void => {
      const left = started + pace.graceMs + (size * 1000) / pace.minBytesPerS - performance.now();
      if (left > 0) slow = setTimeout(checkPace, left);
      else fail(new HttpError(408, 'timeout', 'The request is arriving too slowly.'));
    };
    slow = setTimeout(checkPace, pace.graceMs);
    req.on('data', onData);
    req.on('end', () => {
      stop();
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('close', () => {
      if (!req.complete) fail(invalid('The request was cut off.'));
    });
  });
}

/** The body as a JSON object. */
export async function readJson(req: IncomingMessage, limit: number, pace?: BodyPace): Promise<Record<string, unknown>> {
  const body = await readBody(req, limit, pace);
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    // The parser's message quotes the input, which may hold a password: drop it.
    throw invalid('The request is not valid JSON.');
  }
  if (!isObject(value)) throw invalid();
  return value;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function cookieValues(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}

/** True when the request reached this server, or the proxy in front of it, over TLS. */
export function isSecure(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted === true) return true;
  return header(req, 'x-forwarded-proto')?.split(',')[0]?.trim() === 'https';
}

/**
 * Where the caller reached this server ("https://board.example.com"), or ''
 * when the request names no usable host. The host is the caller's own claim:
 * what is built from it only ever goes back to that caller.
 */
export function requestOrigin(req: IncomingMessage): string {
  const host = (header(req, 'x-forwarded-host')?.split(',')[0]?.trim() || header(req, 'host') || header(req, ':authority') || '').toLowerCase();
  if (!/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/.test(host)) return '';
  return `${isSecure(req) ? 'https' : 'http'}://${host}`;
}

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

/**
 * The client's address, for rate limits. X-Forwarded-For is believed only from
 * a proxy on this machine (its last entry is the one that proxy added), so a
 * remote client cannot pick its own address.
 */
export function clientAddress(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '';
  if (!LOOPBACK.test(remote)) return remote;
  const forwarded = header(req, 'x-forwarded-for')?.split(',').at(-1)?.trim();
  return forwarded ? forwarded.slice(0, 64) : remote;
}

/**
 * The part of a client address that rate limits count by: an IPv4 address as it
 * is, an IPv6 one cut to its /64 (one machine can use any address in it).
 */
export function rateLimitKey(address: string): string {
  const plain = address.split('%')[0]!.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped) return mapped[1]!;
  if (!plain.includes(':')) return plain;
  const [head = '', tail] = plain.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0');
  const groups = [...left, ...zeros, ...right].slice(0, 4);
  return `${groups.map((group) => (Number.parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

/**
 * Every request that changes something needs CSRF_HEADER (another site cannot
 * add it without a preflight, which is never granted), and an Origin, when the
 * browser sends one, that names this host.
 */
export function checkSameSite(req: IncomingMessage): void {
  const forbidden = new HttpError(403, 'forbidden', 'Cross-site request refused.');
  if (header(req, CSRF_HEADER) !== '1') throw forbidden;
  const origin = header(req, 'origin');
  if (origin === undefined) return;
  let from: URL;
  try {
    from = new URL(origin);
  } catch {
    throw forbidden; // "null" (sandboxed frames, file pages) and anything unreadable
  }
  // HTTP/2 (vite preview over TLS) names the host in :authority.
  const hosts = [header(req, 'host'), header(req, ':authority'), header(req, 'x-forwarded-host')?.split(',')[0]?.trim()];
  const same = hosts.some((host) => {
    if (!host) return false;
    try {
      // Parsed with the Origin's scheme, so case and default ports compare equal.
      return new URL(`${from.protocol}//${host}`).host === from.host;
    } catch {
      return false;
    }
  });
  if (!same) throw forbidden;
}
