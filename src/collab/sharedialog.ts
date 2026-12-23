/**
 * The Share dialog of a board.
 *
 * Someone who may manage the board (its owner; an organization's admins) sees
 * who has access and changes it: People (invite by username, roles, remove),
 * Links (anyone with the link can view or edit), and Organization (moving the
 * board into or out of one, and per-member exceptions). Everyone else sees
 * who owns the board, what they can do with it and how they got access, and
 * can leave it when they were added to it directly. A link guest (no
 * account) never gets this dialog. On an open board the foot also has the
 * board's Export button (onExport): Export is reached through Share.
 *
 * Every change shows in place at once (a refused role or exception is taken
 * back), says what happened in the status line at the foot, and calls
 * onChanged. The first change that makes a private board shared says, once,
 * that the board now saves live for everyone on it.
 *
 * The parts are in share-people.ts, share-links.ts and share-org.ts; the
 * decisions without the DOM in share-logic.ts (unit-tested); styles in share.css.
 */
import './share.css';
import type { BoardAccessInfo, BoardMeta, User } from '../../server/protocol';
import type { BoardSharing } from '../../server/protocol-sharing';
import type { Api as AccountApi } from '../account/api';
import { openModal, type ModalHandle } from '../ui/dialogs';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';
import { button, errorState, inlineStatus, person, setBusy, skeleton } from '../account/page/kit';
import { canLeave, LIVE_NOTICE, nameOf, shareErrorText, viaText, youCanText } from './share-logic';
import { createModel, type ShareModel, type ShareState } from './share-model';
import { linksSection } from './share-links';
import { orgSection } from './share-org';
import { peopleSection } from './share-people';
import { ask, quiet } from './share-ui';

export interface ShareDialogOptions {
  readonly api: AccountApi; // src/account/api.ts
  readonly boardId: string;
  readonly boardName: string;
  readonly me: User; // server/protocol.ts
  /** After anything that changed who can open the board. */
  onChanged?(): void;
  /** The user gave up their own access (Leave); the dialog has closed. */
  onLeft?(): void;
  /**
   * Present on an open board: the dialog gets an "Export PNG / PDF…" button, which
   * closes it and calls this (the board's export mode). The Share button is where
   * Export lives; the board list's dialog (no board on screen) has none.
   */
  onExport?(): void;
}

let open: Promise<void> | null = null;

/** Opens the dialog; resolves when it is closed. Asked again while it is open, it gives the same promise. */
export function openShareDialog(options: ShareDialogOptions): Promise<void> {
  if (open) return open;
  open = new Promise<void>((resolve) => {
    let modal: ModalHandle | null = null;
    let left = false;
    const close = (): void => {
      if (!modal) return;
      modal.close();
      modal = null;
      open = null;
      resolve();
      if (left) options.onLeft?.();
    };

    const titleText = `Share “${options.boardName.trim() || 'Untitled board'}”`;
    const closeBtn = iconButton({ icon: 'close', label: 'Close', tipPos: 'left', className: 'dialog-close sharedlg-close', onClick: close });
    const notice = h('p', { class: 'sharedlg-live', role: 'status', 'aria-live': 'polite', hidden: true });
    const body = h('div', { class: 'sharedlg-body', 'aria-busy': 'true' }, loadingView());
    const status = inlineStatus('sharedlg-status');
    const done = button({ label: 'Done', onClick: close });
    done.classList.add('sharedlg-done');
    // Export sits in the foot, so it is there whatever the body shows (loading, an error, a member's view).
    const exportBtn = options.onExport
      ? button({
          label: 'Export PNG / PDF…',
          icon: 'export',
          onClick: () => {
            close();
            options.onExport?.();
          },
        })
      : null;
    exportBtn?.classList.add('sharedlg-export');
    const foot = h('div', { class: 'sharedlg-foot' }, exportBtn, status.el, done);

    modal = openModal(document.getElementById('ui') ?? document.body, {
      title: titleText,
      className: 'sharedlg-dialog',
      onCancel: close,
      build: (titleId) => [
        h('div', { class: 'dialog-head sharedlg-head' }, h('h2', { class: 'dialog-title sharedlg-title', id: titleId, text: titleText }), closeBtn),
        notice,
        body,
        foot,
      ],
    });
    const host = modal.backdrop;
    host.classList.add('sharedlg-backdrop');
    modal.dialog.focus({ preventScroll: true });

    const nowLive = (): void => {
      notice.textContent = LIVE_NOTICE;
      notice.hidden = false;
    };

    const show = (state: ShareState): void => {
      const model = createModel({
        api: options.api,
        boardId: options.boardId,
        boardName: options.boardName,
        me: options.me,
        host,
        initial: state,
        say: (text, tone = 'info') => status.say(text, tone, tone === 'problem'),
        nowLive,
        onChanged: options.onChanged,
      });
      if (state.access.manage) {
        body.replaceChildren(peopleSection(model), linksSection(model), orgSection(model), quiet('Removing someone or deleting a link stops their access at once, also for anyone who has the board open.', 'sharedlg-foot-note'));
        // A finger would get the keyboard over the list; a mouse user can type the name at once.
        const first = body.querySelector<HTMLInputElement>('.sharedlg-invite-input');
        if (first && !first.closest('[hidden]') && window.matchMedia('(pointer: fine)').matches) first.focus({ preventScroll: true });
      } else {
        body.replaceChildren(...memberView(model, () => {
          left = true;
          close();
        }));
      }
      body.setAttribute('aria-busy', 'false');
      foot.dataset.view = state.access.manage ? 'manage' : 'member';
    };

    const load = (): void => {
      body.setAttribute('aria-busy', 'true');
      body.replaceChildren(loadingView());
      void loadState(options).then(
        (state) => {
          if (modal) show(state);
        },
        (err: unknown) => {
          if (!modal) return;
          body.setAttribute('aria-busy', 'false');
          body.replaceChildren(errorState({ title: 'Could not load who has access.', text: shareErrorText(err, 'load'), onRetry: load }));
        },
      );
    };
    load();
  });
  return open;
}

/** Who has access, and the caller's own access to the board (from the board list: the sharing answer does not say whether they manage it). */
async function loadState(o: ShareDialogOptions): Promise<ShareState> {
  const [sharing, boards] = await Promise.all([o.api.sharing.get(o.boardId), o.api.boards()]);
  const meta: BoardMeta | undefined = boards.find((b) => b.id === o.boardId);
  const access: BoardAccessInfo = meta?.access ?? fallbackAccess(sharing, o.me);
  return {
    sharing,
    access,
    owner: sharing.owner,
    org: meta?.org ?? null,
    shared: meta?.shared ?? (sharing.members.length > 0 || sharing.links.length > 0),
    orgs: { kind: 'idle' },
    orgDetail: { kind: 'idle' },
  };
}

/** Without the board in the list (it should be there): only the owner is sure to manage it. */
function fallbackAccess(sharing: BoardSharing, me: User): BoardAccessInfo {
  const owner = sharing.owner.id === me.id;
  return { role: sharing.you, manage: owner, via: owner ? 'owner' : 'member' };
}

function loadingView(): HTMLElement {
  return h('div', { class: 'sharedlg-loading' }, h('span', { class: 'sharedlg-sr', text: 'Loading who has access…' }), skeleton({ rows: 3 }));
}

/** What someone who cannot manage the board sees: the owner, their own access, and Leave. */
function memberView(model: ShareModel, onLeft: () => void): Node[] {
  const s = model.state;
  const owner = s.owner;
  const facts = h(
    'dl',
    { class: 'sharedlg-facts' },
    h('div', { class: 'sharedlg-fact' }, h('dt', { text: 'Owner' }), h('dd', null, person(owner, { url: model.api.avatarUrl(owner) }))),
    h('div', { class: 'sharedlg-fact' }, h('dt', { text: 'You' }), h('dd', null, h('span', { class: 'sharedlg-you-can', text: youCanText(s.access.role) }), h('span', { class: 'sharedlg-via', text: viaText(s.access.via, s.org) }))),
  );
  const out: Node[] = [facts];
  if (canLeave(s.access.via)) {
    const leave = button({ label: 'Leave board', kind: 'quiet-danger' });
    leave.classList.add('sharedlg-leave');
    const problem = h('p', { class: 'sharedlg-problem', role: 'alert', hidden: true });
    leave.addEventListener('click', () => {
      void (async () => {
        const ok = await ask(model.host, {
          title: 'Leave this board?',
          message: `It leaves your list, and you can no longer open it. ${nameOf(owner)} can invite you again.`,
          confirmLabel: 'Leave board',
          danger: true,
        });
        if (!ok) return;
        problem.hidden = true;
        setBusy(leave, true, 'Leaving…');
        try {
          await model.api.sharing.remove(model.boardId, model.me.id);
          onLeft();
        } catch (err) {
          setBusy(leave, false);
          problem.textContent = shareErrorText(err, 'leave');
          problem.hidden = false;
        }
      })();
    });
    out.push(h('div', { class: 'sharedlg-leave-block' }, quiet(`Only ${nameOf(owner)} and the people who manage it can change who has access.`), h('div', { class: 'sharedlg-leave-actions' }, leave), problem));
  } else {
    out.push(quiet(`Only ${nameOf(owner)} and the people who manage it can change who has access.`));
  }
  return out;
}
