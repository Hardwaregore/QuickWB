/** Puts up the home page: the account's boards when signed in, else this browser's. */
import type { Visit } from '../account/account';
import { errorText } from '../account/api';
import { busyDialog } from '../account/dialogs';
import { createGuest } from '../account/guest';
import { clearPointer, firstVisit } from '../account/pointers';
import { defaultPrefs } from '../core/elements';
import { sanitizeStyle } from '../core/serialize';
import type { ThemeName } from '../core/types';
import { osTheme } from '../io/persist';
import { avatar, displayNameOf } from '../ui/avatar';
import { confirmDialog, initToasts } from '../ui/dialogs';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { openMenu, type MenuHandle } from '../ui/widgets';
import { accountBackend, localBackend } from './backends';
import { HOME_MENU_CLASS, mountHome, type HomeOptions } from './home';
import { isRecord, loadCatalog, openDb } from './localboards';
import { ACCOUNT, HOME, openRoute, recall, rememberView, setMounted } from './route';

export async function startHome(root: HTMLElement, visit: Visit): Promise<void> {
  // The theme of the board seen last.
  const theme: ThemeName = recall().theme ?? osTheme();
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.view = 'home';
  setMounted(HOME);
  rememberView(HOME, theme);
  window.addEventListener('pagehide', () => rememberView(HOME, theme));

  const toast = initToasts(root);
  const base: Pick<HomeOptions, 'toast' | 'confirm' | 'open'> = {
    toast,
    confirm: (opts) => confirmDialog(root, opts),
    open: (id) => openRoute({ view: 'board', id }),
  };
  const { api, startup } = visit;

  if (startup.kind === 'user') {
    const { user } = startup;
    firstVisit(); // signed in: never offer it here
    const sameUser = async (): Promise<boolean> => {
      const probe = await api.probeSession(8000);
      // Unreachable: the request that follows says so.
      return probe.kind !== 'server' || probe.info.user?.id === user.id;
    };
    const backend = accountBackend({ api, user, theme: () => theme, sameUser, me: user });

    const signOut = async (): Promise<void> => {
      try {
        await api.logout();
      } catch (err) {
        toast(`Could not sign out. ${errorText(err)}`, 'error');
        return;
      }
      clearPointer();
      location.reload();
    };
    const openAccountPage = async (): Promise<void> => {
      if (!(await sameUser())) return location.reload();
      openRoute(ACCOUNT);
    };

    // The way to the account page: the user's picture and the name other people see.
    let menu: MenuHandle | null = null;
    const name = displayNameOf(user);
    // The button already says who it is.
    const face = avatar(user, { size: 28, url: api.avatarUrl(user), decorative: true });
    const account = h(
      'button',
      { type: 'button', class: 'qwb-home-account', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `Account: ${name}` },
      face,
      h('span', { class: 'qwb-home-account-name', text: name }),
      icon('chevron-down', 16),
    );
    account.addEventListener('click', () => {
      if (menu) return menu.close(false);
      const r = account.getBoundingClientRect();
      account.setAttribute('aria-expanded', 'true');
      menu = openMenu({
        root,
        className: HOME_MENU_CLASS,
        label: 'Account',
        entries: [
          { text: `Signed in as ${user.username}`, kind: 'note' },
          { label: 'Account…', icon: 'user', onSelect: () => void openAccountPage() },
          { label: 'Sign out', icon: 'signout', onSelect: () => void signOut() },
        ],
        // Under the button, its right edge on the button's.
        x: r.right - 236,
        y: r.bottom + 6,
        ignoreOutside: [account],
        returnFocus: account,
        focusFirst: true,
        onClose: () => {
          menu = null;
          account.setAttribute('aria-expanded', 'false');
        },
      });
    });
    mountHome(root, { ...base, backend, where: `Saved in your account (${user.username}).`, buttons: [account] });
  } else {
    const backend = await localBackend(() => theme);
    const where = 'Saved in this browser.';
    if (startup.kind === 'none') {
      mountHome(root, { ...base, backend, where });
    } else {
      const guest = createGuest(root, api, startup, {
        current: null,
        currentId: null,
        flush: async () => {},
        // The settings of the board changed last.
        async look() {
          try {
            const newest = (await loadCatalog(await openDb())).boards[0]?.record;
            return { theme, prefs: sanitizeStyle(isRecord(newest) ? newest.prefs : undefined, defaultPrefs()) };
          } catch {
            return { theme, prefs: defaultPrefs() };
          }
        },
      });
      const signIn = h(
        'button',
        { type: 'button', class: 'btn qwb-home-signin', onclick: () => void guest.signIn() },
        icon('user', 18),
        h('span', { text: 'Sign in' }),
      );
      mountHome(root, { ...base, backend, where, buttons: [signIn] });
      guest.mountNotice();
      guest.prompt();
    }
  }
  document.documentElement.dataset.ready = 'true';
}
