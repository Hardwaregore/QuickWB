/** Puts up the home page: the account's boards when signed in, else this browser's. */
import type { Visit } from '../account/account';
import { errorText } from '../account/api';
import { busyDialog } from '../account/dialogs';
import { createGuest } from '../account/guest';
import { clearPointer, firstVisit } from '../account/pointers';
import { profileDialog } from '../account/profiledialog';
import { defaultPrefs } from '../core/elements';
import { sanitizeStyle } from '../core/serialize';
import type { ThemeName } from '../core/types';
import { osTheme } from '../io/persist';
import { confirmDialog, initToasts } from '../ui/dialogs';
import { h } from '../ui/dom';
import { icon } from '../ui/icons';
import { openMenu, type MenuHandle } from '../ui/widgets';
import { accountBackend, localBackend } from './backends';
import { mountHome, type HomeOptions } from './home';
import { isRecord, loadCatalog, openDb } from './localboards';
import { HOME, openRoute, recall, rememberView, setMounted } from './route';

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
    const backend = accountBackend({ api, theme: () => theme, sameUser });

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
    const openProfile = async (): Promise<void> => {
      if (!(await sameUser())) return location.reload();
      profileDialog(root, {
        username: user.username,
        changePassword: (currentPassword, newPassword) => api.changePassword({ currentPassword, newPassword }),
        signOut: () => void signOut(),
        async deleteAccount(password) {
          const sure = await confirmDialog(root, {
            title: 'Delete your account?',
            message: 'All boards, files and settings of this account are removed from the server. This cannot be undone.',
            confirmLabel: 'Delete account',
            danger: true,
          });
          if (!sure || !(await sameUser())) return false;
          const busy = busyDialog(root, 'Deleting your account…');
          try {
            await api.deleteAccount(password);
          } finally {
            busy.close();
          }
          clearPointer();
          location.reload();
          return true;
        },
        failed: (err) => backend.failed(err),
      });
    };

    let menu: MenuHandle | null = null;
    const account = h(
      'button',
      { type: 'button', class: 'btn qwb-home-account', 'aria-haspopup': 'menu', 'aria-label': `Account: ${user.username}` },
      icon('user', 18),
      h('span', { text: user.username }),
    );
    account.addEventListener('click', () => {
      if (menu) return menu.close(false);
      const r = account.getBoundingClientRect();
      menu = openMenu({
        root,
        label: 'Account',
        entries: [
          { label: `Account (${user.username})…`, icon: 'user', onSelect: () => void openProfile() },
          { label: 'Sign out', icon: 'signout', onSelect: () => void signOut() },
        ],
        x: r.left,
        y: r.bottom + 8,
        ignoreOutside: [account],
        returnFocus: account,
        focusFirst: true,
        onClose: () => {
          menu = null;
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
