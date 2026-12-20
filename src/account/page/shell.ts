/**
 * The frame of the account page: who is signed in, the navigation, and the
 * section the address names (#account/<section>). Sections come from
 * sections/index.ts and are built from page/kit.ts.
 *
 * Moving between sections never loads a page: the old section is cleaned up,
 * the new one mounted, the address updated (a history entry per move, so the
 * browser's back and forward walk through them) and focus put on the new
 * section's title. Back leaves the page for where it was opened from, however
 * many sections were visited: every history entry of the page is marked with
 * how far it is from the first (page/paths.ts). Before a section or the page
 * is left with unsaved changes (ctx.dirty), the user is asked.
 */
import './page.css';
import type { User } from '../../../server/protocol';
import type { ToastKind } from '../../app';
import { ACCOUNT, parseHash, setMounted } from '../../home/route';
import { avatar, displayNameOf } from '../../ui/avatar';
import { h } from '../../ui/dom';
import { icon } from '../../ui/icons';
import type { ProfileHost } from '../accountforms';
import type { Api } from '../api';
import type { AccountSection, SectionContext, SessionFacts } from '../sections/index';
import { button, card, confirm, errorState, fill, sectionHeader, setKitRoot, uid, type ConfirmOptions } from './kit';
import { createNav } from './nav';
import { arrivedDepth, depthOf, hashOfPath, markAt, pathOfHash, resolveSection, ROOT_PATH, samePath, type AccountPath } from './paths';

export interface ShellOptions {
  /** The #ui layer: the page is put first in it; menus and dialogs go into it. */
  readonly root: HTMLElement;
  readonly sections: readonly AccountSection[];
  readonly api: Api;
  readonly user: User;
  readonly session: SessionFacts;
  readonly host: ProfileHost;
  toast(message: string, kind?: ToastKind): void;
  /** Leave for where the page was opened from: `steps` history entries back. */
  back(steps: number): void;
  /** Resolves once the server has the latest Solve settings (or has given up). */
  settled(): Promise<boolean>;
}

export interface Shell {
  /** For the router: true when the page may be left (asks when something is unsaved). */
  canLeave(): Promise<boolean>;
}

interface Target {
  readonly section: AccountSection;
  readonly path: AccountPath;
}

/** Below this width the navigation is the strip under the header (page.css uses the same number). */
const PHONE = '(max-width: 759.98px)';

export function mountShell(o: ShellOptions): Shell {
  setKitRoot(o.root);
  let user = o.user;
  /** Of the mounted section: dropped when it is left. */
  const userListeners = new Set<(user: User) => void>();
  /** What is unsaved, by key, with the question to ask before it is dropped (null: the usual one). */
  const unsaved = new Map<string, ConfirmOptions | null>();
  let current: (Target & { cleanup: (() => void) | null }) | null = null;
  let leaving = false;
  /** Section moves between the history entry the page was opened at and the one the browser is on. */
  let depth = depthOf(history.state);

  // ---------------------------------------------------------------- unsaved changes

  let asking: Promise<boolean> | null = null;
  const confirmDiscard = (): Promise<boolean> => {
    if (unsaved.size === 0) return Promise.resolve(true);
    const own = [...unsaved.values()].find((ask) => ask !== null);
    asking ??= confirm(
      own ?? {
        title: 'Discard your changes?',
        message: 'What you changed here has not been saved.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        danger: true,
      },
    ).then((ok) => {
      asking = null;
      if (ok) unsaved.clear();
      return ok;
    });
    return asking;
  };
  const canLeave = async (): Promise<boolean> => {
    if (leaving) return true;
    if (!(await confirmDiscard())) return false;
    leaving = true;
    // Should the page not go after all (nothing to go back to), it works again.
    window.setTimeout(() => (leaving = false), 3000);
    return true;
  };
  window.addEventListener('beforeunload', (e) => {
    if (unsaved.size === 0 || leaving) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // ---------------------------------------------------------------- context

  const setUser = (next: User): void => {
    user = next;
    paintMe();
    showSections();
    for (const listener of [...userListeners]) listener(next);
  };
  const makeCtx = (rest: readonly string[]): SectionContext => ({
    api: o.api,
    session: o.session,
    get user() {
      return user;
    },
    setUser,
    onUser: (listener) => void userListeners.add(listener),
    host: o.host,
    toast: o.toast,
    confirm,
    failed: (error) => o.host.failed(error),
    settled: o.settled,
    dirty: (key, on, ask) => void (on ? unsaved.set(key, ask ?? null) : unsaved.delete(key)),
    confirmDiscard,
    path: rest,
    setPath(path, how = 'push') {
      if (!current) return;
      current = { ...current, path: { section: current.section.id, rest: [...path] } };
      writeAddress(current.path, how);
    },
    open: (sectionId, path = []) => void go({ section: sectionId, rest: [...path] }),
  });
  /** For questions outside a mounted section (which sections are visible). */
  const probe = makeCtx([]);
  const visible = (): AccountSection[] => o.sections.filter((s) => s.visible(probe));
  /** In the navigation; the first of them is the page's plain address. */
  const listed = (): AccountSection[] => visible().filter((s) => !s.unlisted);
  const firstId = (): string | null => listed()[0]?.id ?? null;

  // ---------------------------------------------------------------- frame

  const me = h('div', { class: 'acct-me' });
  function paintMe(): void {
    const named = user.displayName.trim() !== '';
    fill(
      me,
      avatar(user, { size: 40, url: o.api.avatarUrl(user), decorative: true }),
      h(
        'div',
        { class: 'acct-me-text' },
        // Read out as a sentence; the handle under the name is for the eye.
        h('span', { class: 'qwb-sr', text: `Signed in as ${user.username}` }),
        h('span', { class: 'acct-me-name', 'aria-hidden': named ? null : 'true', text: displayNameOf(user) }),
        h('span', { class: 'acct-me-user', 'aria-hidden': 'true', text: named ? `@${user.username}` : 'Signed in' }),
      ),
    );
  }

  const signOut = (): void => {
    void confirmDiscard().then((ok) => {
      if (ok) o.host.signOut();
    });
  };
  const leave = (): void => {
    void canLeave().then((ok) => {
      if (ok) o.back(depth + 1);
    });
  };

  const nav = createNav({
    hrefOf: (id) => hashOfPath({ section: id, rest: [] }, firstId()),
    onGo: (id) => void go({ section: id, rest: [] }),
  });
  function showSections(): void {
    nav.setItems(listed());
    if (current) nav.setCurrent(current.section.id);
  }

  const outlet = h('section', { class: 'acct-section' });
  const main = h('main', { class: 'acct-main' }, outlet);
  const focusTitle = (): void => {
    (outlet.querySelector<HTMLElement>('[data-acct-title]') ?? outlet).focus({ preventScroll: true });
  };
  outlet.tabIndex = -1;

  // Phones: beside the name. Wide screens: under the navigation.
  const signOutTop = button({ label: 'Sign out', kind: 'quiet', small: true, onClick: signOut });
  signOutTop.classList.add('qwb-sign-out', 'acct-signout-top');
  const signOutSide = button({ label: 'Sign out', kind: 'quiet', icon: 'signout', onClick: signOut });
  signOutSide.classList.add('qwb-sign-out', 'acct-signout-side');

  const top = h(
    'header',
    { class: 'acct-top' },
    h('button', { type: 'button', class: 'qwb-back acct-back', onclick: leave }, icon('chevron-left', 18), h('span', { text: 'Back' })),
    h('h1', { class: 'acct-page-title', id: 'qwb-account-title', text: 'Account' }),
    h('div', { class: 'acct-me-row' }, me, signOutTop),
  );
  const skip = h('button', { type: 'button', class: 'acct-skip', text: 'Skip to the settings', onclick: focusTitle });
  const side = h('div', { class: 'acct-side' }, top, nav.el, h('div', { class: 'acct-side-foot' }, signOutSide));
  const page = h('div', { class: 'qwb-account-page' }, skip, h('div', { class: 'acct-shell' }, side, main));

  // Escape leaves, as on the old page; never out of a field, a menu or a dialog (those are outside the page element).
  page.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
    leave();
  });

  // ---------------------------------------------------------------- sections

  const resolve = (path: AccountPath): Target | null => {
    const { section, known } = resolveSection(visible(), path.section);
    return section ? { section, path: { section: section.id, rest: known ? path.rest : [] } } : null;
  };
  const isCurrent = (target: Target): boolean => current !== null && current.section === target.section && samePath(current.path, target.path);

  /** Tell the router where the page is, so a refused leave comes back to this address. */
  const register = (): void => {
    const route = parseHash(location.hash);
    setMounted(route?.view === 'account' ? route : ACCOUNT, () => canLeave());
  };
  /** Put a place of the page into the address: as a new history entry, or over the one the browser is on. Either way the entry gets its mark. */
  function writeAddress(path: AccountPath, how: 'push' | 'replace'): void {
    const hash = hashOfPath(path, firstId());
    if (how === 'push' && location.hash !== hash) {
      depth += 1;
      history.pushState(markAt(depth), '', hash);
    } else {
      history.replaceState(markAt(depth), '', hash);
    }
    register();
  }

  function unmount(): void {
    const cleanup = current?.cleanup;
    current = null;
    userListeners.clear();
    unsaved.clear();
    try {
      cleanup?.();
    } catch (err) {
      console.error('A section of the account page did not clean up', err);
    }
  }

  function show(target: Target, focus: boolean): void {
    unmount();
    const body = h('div', { class: 'acct-section-body' });
    outlet.replaceChildren(body);
    outlet.dataset.section = target.section.id;
    let cleanup: (() => void) | null = null;
    try {
      cleanup = target.section.mount(body, makeCtx(target.path.rest)) ?? null;
    } catch (err) {
      console.error(`The ${target.section.id} section could not be shown`, err);
      fill(
        body,
        sectionHeader({ title: target.section.label }),
        card({}, errorState({ title: 'This section could not be shown.', text: 'Reload the page to try again.' })),
      );
    }
    current = { ...target, cleanup };
    const title = body.querySelector<HTMLElement>('[data-acct-title]');
    if (title) {
      if (!title.id) title.id = uid('title');
      outlet.setAttribute('aria-labelledby', title.id);
      outlet.removeAttribute('aria-label');
    } else {
      outlet.removeAttribute('aria-labelledby');
      outlet.setAttribute('aria-label', target.section.label);
    }
    nav.setCurrent(target.section.id);
    document.title = `${target.section.label} · Account · QuickWB`;
    // The new section starts at its top; a phone keeps the navigation strip where it is.
    const strip = window.matchMedia(PHONE).matches ? nav.el.offsetHeight : 0;
    const start = main.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop - strip;
    page.scrollTop = Math.min(page.scrollTop, Math.max(0, start));
    if (focus) focusTitle();
  }

  /** The user chose another place on the page. */
  async function go(path: AccountPath): Promise<void> {
    const target = resolve(path);
    if (!target) return;
    if (isCurrent(target)) return focusTitle();
    if (!(await confirmDiscard())) return;
    writeAddress(target.path, 'push');
    show(target, true);
  }

  /** The address changed under the page: back, forward, a link, or typed. */
  let handling = false;
  const onAddress = (): void => {
    if (leaving) return;
    // Another view: the router (home/route.ts) deals with it.
    if (!pathOfHash(location.hash)) return;
    // Keep count of where the browser is. An entry it made by itself gets its mark here (this runs for popstate and again for hashchange: the second time the mark is there).
    depth = arrivedDepth(history.state, depth);
    history.replaceState(markAt(depth), '', location.hash);
    // While the question below is open the address may move again: its answer goes by where the browser is then.
    if (handling) return;
    const asked = resolve(pathOfHash(location.hash) ?? ROOT_PATH);
    if (!asked) return;
    // The open section under another spelling (#account/profile for #account): only the address is put right.
    if (isCurrent(asked)) return writeAddress(asked.path, 'replace');
    handling = true;
    void confirmDiscard().then((ok) => {
      handling = false;
      const path = pathOfHash(location.hash);
      if (!path || leaving) return;
      const target = ok ? resolve(path) : null;
      if (target) {
        writeAddress(target.path, 'replace');
        if (!isCurrent(target)) show(target, true);
      } else if (current) {
        // Stay: the address goes back to the section that is still open.
        writeAddress(current.path, 'push');
      }
    });
  };
  window.addEventListener('popstate', onAddress);
  window.addEventListener('hashchange', onAddress);

  // ---------------------------------------------------------------- start

  paintMe();
  o.root.prepend(page);
  showSections();
  const first = resolve(pathOfHash(location.hash) ?? ROOT_PATH);
  if (first) {
    writeAddress(first.path, 'replace');
    show(first, false);
  }
  return { canLeave };
}
