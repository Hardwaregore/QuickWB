/**
 * What kind of visit this is, decided from the session probe and the local
 * "signed in as" pointer. Pure (unit-tested).
 */
import type { User } from '../../server/protocol';
import type { SessionProbe } from './api';
import type { AccountPointer } from './pointers';

export type Startup =
  /** No QuickWB server: no account UI at all. */
  | { readonly kind: 'none' }
  /** A server, nobody signed in. */
  | { readonly kind: 'guest'; readonly signupAllowed: boolean }
  /** Signed in: boards live on the server. */
  | { readonly kind: 'user'; readonly user: User; readonly signupAllowed: boolean }
  /** Was signed in, the session is gone. Runs as guest, and says so. */
  | { readonly kind: 'expired'; readonly username: string; readonly signupAllowed: boolean }
  /** Was signed in, the server does not answer. Runs as guest, and says so. */
  | { readonly kind: 'offline'; readonly username: string; readonly serverGone: boolean };

export function decideStartup(probe: SessionProbe, pointer: AccountPointer | null): Startup {
  if (probe.kind === 'server') {
    const { user, signupAllowed } = probe.info;
    if (user) return { kind: 'user', user, signupAllowed };
    return pointer ? { kind: 'expired', username: pointer.username, signupAllowed } : { kind: 'guest', signupAllowed };
  }
  if (!pointer) return { kind: 'none' };
  return { kind: 'offline', username: pointer.username, serverGone: probe.kind === 'none' };
}
