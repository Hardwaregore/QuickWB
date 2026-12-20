/**
 * Opening a share link (#s/<token>), before the board is on screen: a card
 * says what is going on, and why when the link cannot be opened.
 *
 *  - Signed in: POST /api/share/join (the link's token in LINK_HEADER) makes the
 *    visitor a member with the link's role (an owner or member keeps a higher
 *    one), then the board opens as an ordinary account board at #board/<id>.
 *    The history entry is replaced, so the token does not stay in the address
 *    bar or in the back button's list.
 *  - Signed out: a guest client (createApi({ linkToken })) reads what the link
 *    opens (GET /api/share) and loads the board; guestboard.ts runs it live.
 *    The address keeps the token so that a reload works; nothing else does.
 *
 * Problems (sharelink.ts shareProblem) stay on the card with a way back to the
 * home page, and "Try again" where that can help.
 */
import './guestboard.css';
import type { SignupMode } from '../../server/protocol';
import type { ShareInfo } from '../../server/protocol-sharing';
import type { Visit } from '../account/account';
import { createApi, type Api } from '../account/api';
import { loadBoard, type LoadedBoard } from '../account/load';
import { HOME, openRoute, recall, showRoute } from '../home/route';
import { osTheme } from '../io/persist';
import { h } from '../ui/dom';
import { joinFallsBack, NO_TOKEN, shareProblem, shareStart } from './sharelink';

/** A guest's board, loaded and ready to be put on screen (guestboard.ts). */
export interface GuestVisit {
  /** Sends LINK_HEADER with every request. */
  readonly api: Api;
  readonly info: ShareInfo;
  readonly board: LoadedBoard;
  /** For the sign-in dialog. */
  readonly signupAllowed: boolean;
  readonly signup: SignupMode | undefined;
  /** The account this browser was signed in to before (a session that ended), to fill in. */
  readonly username: string | undefined;
}

export type ShareOpened =
  /** Joined (or already had it): open #board/<boardId> as an account board. The address says so already. */
  | { readonly kind: 'member'; readonly boardId: string }
  | { readonly kind: 'guest'; readonly guest: GuestVisit };

/** Resolves once the board can be shown; a problem stays on screen until it is solved or left. */
export async function openShareLink(root: HTMLElement, visit: Visit, token: string): Promise<ShareOpened> {
  // The card in this person's theme (the board's own comes with it).
  document.documentElement.dataset.theme = recall().theme ?? osTheme();
  const text = h('p', { class: 'qwb-boot-text', role: 'status' });
  const card = h('div', { class: 'qwb-boot-card card qwb-share-card' });
  const overlay = h('div', { class: 'qwb-boot' }, card);
  root.append(overlay);

  const { startup } = visit;
  let how = shareStart(startup);
  for (;;) {
    text.textContent = 'Opening the shared board…';
    card.replaceChildren(text);
    card.classList.remove('qwb-boot-error');
    card.removeAttribute('data-problem');
    card.removeAttribute('role');
    card.removeAttribute('aria-labelledby');
    try {
      if (!token) throw NO_TOKEN;
      if (how === 'join') {
        try {
          const meta = await visit.api.sharing.join(token);
          overlay.remove();
          // The token leaves the address bar: from here on it is an ordinary board of the account.
          showRoute({ view: 'board', id: meta.id }, 'replace');
          return { kind: 'member', boardId: meta.id };
        } catch (err) {
          if (!joinFallsBack(err)) throw err;
          // The session ended meanwhile: a guest is what this visitor is now.
          how = 'guest';
        }
      }
      const api = createApi({ fetch: (url, init) => fetch(url, init), base: document.baseURI, linkToken: token });
      const info = await api.sharing.linkInfo(token);
      const board = await loadBoard(api, info.boardId, (done, total) => {
        text.textContent = `Opening the shared board… file ${done} of ${total}`;
      });
      overlay.remove();
      return {
        kind: 'guest',
        guest: {
          api,
          info,
          board,
          signupAllowed: startup.kind === 'guest' || startup.kind === 'expired' || startup.kind === 'user' ? startup.signupAllowed : false,
          signup: visit.signup,
          username: startup.kind === 'expired' || startup.kind === 'offline' ? startup.username : undefined,
        },
      };
    } catch (err) {
      // Never the token: the request's error says enough.
      console.warn('Could not open the share link', err instanceof Error ? err.message : err);
      await problemCard(card, err);
    }
  }
}

/** The problem on the card; resolves when "Try again" is chosen (the other way out leaves the page). */
function problemCard(card: HTMLElement, err: unknown): Promise<void> {
  return new Promise((resolve) => {
    const problem = shareProblem(err);
    const home = h('button', {
      type: 'button',
      class: `btn${problem.retry ? '' : ' primary'} qwb-share-home`,
      text: 'Go to the home page',
      onclick: () => openRoute(HOME),
    });
    const retry = problem.retry
      ? h('button', { type: 'button', class: 'btn primary qwb-share-retry', text: 'Try again', onclick: () => resolve() })
      : null;
    card.classList.add('qwb-boot-error');
    card.dataset.problem = problem.kind;
    const titleId = 'qwb-share-problem-title';
    card.setAttribute('role', 'alert');
    card.setAttribute('aria-labelledby', titleId);
    card.replaceChildren(
      h('h2', { class: 'dialog-title', id: titleId, text: problem.title }),
      h('p', { class: 'dialog-message qwb-share-problem', text: problem.message }),
      h('div', { class: 'dialog-actions' }, home, retry),
    );
    (retry ?? home).focus({ preventScroll: true });
  });
}
