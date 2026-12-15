/**
 * Login sessions. The cookie holds a random token; the database holds only its
 * SHA-256 and the user's data key wrapped under a key derived from it, so
 * sessions survive a restart and the database alone opens none of them. A
 * session lasts SESSION_TTL_MS after its last use (renewed at most daily).
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { seal, sessionKey, sha256, TOKEN_BYTES, unseal } from './crypto.ts';
import type { Database } from './db.ts';
import { cookieValues, HttpError, isSecure } from './http.ts';
import { SESSION_COOKIE } from './protocol.ts';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

/** A signed-in request. */
export interface Auth {
  readonly userId: string;
  readonly username: string;
  /** The user's data key: lives only as long as the request. */
  readonly dek: Buffer;
  readonly tokenHash: Buffer;
}

export class Sessions {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(db: Database, now: () => number, ttlMs: number) {
    this.db = db;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  /** The session the request's cookie names, or null. Renews one that is in use. */
  find(req: IncomingMessage, res: ServerResponse): Auth | null {
    for (const value of cookieValues(req, SESSION_COOKIE)) {
      const token = Buffer.from(value, 'base64url');
      if (token.length !== TOKEN_BYTES) continue;
      const tokenHash = sha256(token);
      const row = this.db.session(tokenHash);
      if (!row) continue;
      const now = this.now();
      if (row.expires_at <= now) {
        this.db.deleteSession(tokenHash);
        continue;
      }
      let dek: Buffer;
      try {
        dek = unseal(sessionKey(token), row.wrapped_dek, ['session', row.user_id]);
      } catch {
        this.db.deleteSession(tokenHash);
        continue;
      }
      if (row.expires_at - now < this.ttlMs - Math.min(RENEW_AFTER_MS, this.ttlMs / 10)) {
        this.db.extendSession(tokenHash, now + this.ttlMs);
        this.setCookie(req, res, value, this.ttlMs);
      }
      return { userId: row.user_id, username: row.username, dek, tokenHash };
    }
    return null;
  }

  require(req: IncomingMessage, res: ServerResponse): Auth {
    const auth = this.find(req, res);
    if (!auth) throw unauthenticated();
    return auth;
  }

  /** Call after waiting for a body: the session may have been ended meanwhile. */
  stillValid(auth: Auth): void {
    if (!this.db.session(auth.tokenHash)) throw unauthenticated();
  }

  /** Stores a session and sets its cookie. */
  start(req: IncomingMessage, res: ServerResponse, userId: string, dek: Buffer): void {
    const token = randomBytes(TOKEN_BYTES);
    this.db.insertSession(sha256(token), userId, seal(sessionKey(token), dek, ['session', userId]), this.now() + this.ttlMs);
    this.setCookie(req, res, token.toString('base64url'), this.ttlMs);
  }

  /** Forgets the session(s) the request carries. */
  end(req: IncomingMessage): void {
    for (const value of cookieValues(req, SESSION_COOKIE)) {
      this.db.deleteSession(sha256(Buffer.from(value, 'base64url')));
    }
  }

  clearCookie(req: IncomingMessage, res: ServerResponse): void {
    this.setCookie(req, res, '', 0);
  }

  private setCookie(req: IncomingMessage, res: ServerResponse, value: string, maxAgeMs: number): void {
    const secure = isSecure(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`,
    );
  }
}

function unauthenticated(): HttpError {
  return new HttpError(401, 'unauthenticated', 'You are not signed in.');
}
