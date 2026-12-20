/**
 * Share links (#s/<token>, home/route.ts), the decisions apart from the page
 * (DOM-free, unit-tested; shareopen.ts and guestboard.ts wire them up):
 *  - who opens a link how: somebody signed in joins the board with it
 *    (POST /api/share/join) and then has it as an account board; anybody else
 *    opens it as a guest, live, with the link's role;
 *  - what a link that cannot be opened says, and whether trying again helps;
 *  - what a guest is told about creating an account here;
 *  - the guest's status pill: as for members, with what a guest is told when
 *    the board is gone (the server answers a dead link 404, never 401).
 *
 * The token itself is never stored, logged or put in a URL: it is in the
 * address (the fragment, which no request carries) and in LINK_HEADER.
 */
import type { SignupMode } from '../../server/protocol';
import { MAX_BOARD_MEMBERS, type ShareRole } from '../../server/protocol-sharing';
import { ApiFailure, errorText, isTransient } from '../account/api';
import type { StatusView } from '../account/chrome';
import type { Startup } from '../account/startup';
import { liveStatusView, type LiveState } from './livestatus';

/** How a share link is opened for this visit. */
export type ShareStart = 'join' | 'guest';

/** Signed in: join the board. Anything else (signed out, a session that ended, no answer yet): as a guest. */
export function shareStart(startup: Pick<Startup, 'kind'>): ShareStart {
  return startup.kind === 'user' ? 'join' : 'guest';
}

/**
 * Joining failed with this: carry on as a guest instead? Only when the session
 * ended between the page's first question and the join (401): the visitor is
 * then signed out, and a guest is what they are.
 */
export function joinFallsBack(err: unknown): boolean {
  return err instanceof ApiFailure && err.status === 401;
}

export const DEAD_LINK_MESSAGE = 'This link no longer works. Ask the person who shared it for a new one.';
export const OUTSIDE_SHARING_MESSAGE =
  'The organization this board belongs to does not allow sharing it with people outside the organization. Ask the person who shared it to add you to the organization.';

export const BOARD_FULL_MESSAGE = `This board already has as many people as it can have (${MAX_BOARD_MEMBERS}). Ask the person who shared it to make room.`;

/** A link that cannot be opened (yet): what to say and whether "Try again" can help. */
export interface ShareProblem {
  readonly kind: 'dead' | 'outside' | 'limit' | 'busy' | 'unreachable' | 'other';
  readonly title: string;
  readonly message: string;
  readonly retry: boolean;
}

/** The address held no token at all (cut off, mistyped). */
export const NO_TOKEN = 'no-token';

export function shareProblem(err: unknown): ShareProblem {
  if (err === NO_TOKEN || (err instanceof ApiFailure && err.status === 404)) {
    return { kind: 'dead', title: 'This link does not open a board', message: DEAD_LINK_MESSAGE, retry: false };
  }
  if (err instanceof ApiFailure) {
    if (err.status === 403) {
      return { kind: 'outside', title: 'Sharing outside the organization is off', message: OUTSIDE_SHARING_MESSAGE, retry: false };
    }
    if (err.status === 429) {
      return {
        kind: 'busy',
        title: 'Too many attempts',
        message: err.code === 'rate_limited' ? errorText(err) : 'The server is busy. Wait a moment and try again.',
        retry: true,
      };
    }
    if (err.status === 409 && err.code === 'limit') {
      // Joining can only meet the limit on a board's people, and the one joining cannot make room.
      return { kind: 'limit', title: 'You cannot join this board', message: BOARD_FULL_MESSAGE, retry: false };
    }
    if (isTransient(err)) {
      return { kind: 'unreachable', title: 'Could not open the shared board', message: errorText(err), retry: true };
    }
    return { kind: 'other', title: 'Could not open the shared board', message: errorText(err), retry: true };
  }
  // A board that is not one (load.ts BoardLoadError) says what is wrong with it.
  const message = err instanceof Error && err.name !== 'ApiFailure' && err.message ? err.message : 'Something went wrong.';
  return { kind: 'other', title: 'Could not open the shared board', message, retry: true };
}

/**
 * Said at the top of the guest's sign-in dialog: what signing in does, and
 * whether a new account can be made here or needs an admin's approval first.
 */
export function guestSignInNote(signupAllowed: boolean, signup: SignupMode | undefined): string {
  const lead = 'Sign in to keep this board in your account. You join it with this link and can open it from your other devices.';
  if (!signupAllowed || signup === 'closed') return `${lead} New accounts cannot be created on this server: sign in with an account you have.`;
  if (signup === 'approval') return `${lead} New accounts need an admin’s approval before they can be used.`;
  return lead;
}

/** What the "Guest" label says about the visitor (its tooltip and accessible name). */
export function guestLabel(role: ShareRole): string {
  return role === 'editor'
    ? 'You are a guest on this board through a share link, and can edit it.'
    : 'You are a guest on this board through a share link, and can only view it.';
}

/** The guest's status pill: as for members (livestatus.ts liveStatusView), with a guest's words for 'gone'. */
export function guestStatusView(s: LiveState): StatusView {
  if (s.status === 'gone') {
    // Whatever ended it (the link or the board deleted, sharing turned off), the link no longer works.
    return { status: 'gone', tone: 'problem', text: 'No access', message: DEAD_LINK_MESSAGE };
  }
  return liveStatusView(s);
}

