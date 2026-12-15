/** Puts up the account page (#account). Only for a signed-in user: anyone else is sent to the home page. */
import { createSettingsWriter } from './settingswriter';
import { ApiFailure, errorText } from './api';
import { busyDialog } from './dialogs';
import { clearPointer } from './pointers';
import { mountAccountPage } from './accountpage';
import type { Visit } from './account';
import { ACCOUNT, HOME, openRoute, recall, rememberView, setMounted } from '../home/route';
import { useAccountSettings } from '../solve/settings';
import { osTheme } from '../io/persist';
import { confirmDialog, initToasts } from '../ui/dialogs';
import type { ThemeName } from '../core/types';

export async function startAccount(root: HTMLElement, visit: Visit): Promise<void> {
  const { api, startup } = visit;
  const theme: ThemeName = recall().theme ?? osTheme();
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.view = 'home';
  const toast = initToasts(root);
  if (startup.kind !== 'user') {
    // Not signed in: there is no account to show.
    openRoute(HOME);
    return;
  }
  const { user } = startup;
  setMounted(ACCOUNT);
  rememberView(HOME, theme);
  window.addEventListener('pagehide', () => rememberView(HOME, theme));

  const sameUser = async (): Promise<boolean> => {
    const probe = await api.probeSession(8000);
    // Unreachable: the request that follows says so.
    return probe.kind !== 'server' || probe.info.user?.id === user.id;
  };
  const ended = (err: unknown): boolean => {
    if (!(err instanceof ApiFailure) || err.status !== 401) return false;
    toast('Your session has ended. Sign in again.', 'error');
    window.setTimeout(() => location.reload(), 1500);
    return true;
  };

  // The Solve settings of the account, saved the way the board does.
  const stored = await api.getSettings().then(
    (settings) => ({ loaded: true, settings }),
    () => ({ loaded: false, settings: null }),
  );
  if (!stored.loaded) toast('Could not load your Solve settings.', 'error');
  let failed = false;
  const writer = createSettingsWriter({
    put: (s) => api.putSettings(s),
    stored: stored.loaded ? undefined : () => api.getSettings(),
    verifyUser: async () => {
      const probe = await api.probeSession(8000);
      if (probe.kind !== 'server') throw new ApiFailure(0, 'network', 'Cannot reach the server.');
      return probe.info.user?.id === user.id;
    },
    onError: (err) => {
      failed = true;
      if (!ended(err)) toast(`Could not save your Solve settings. ${errorText(err)}`, 'error');
    },
  });
  useAccountSettings(stored.settings, (s) => {
    failed = false;
    writer.write(s);
  });
  // Leaving with a value the server does not have yet: retry once more.
  window.addEventListener('pagehide', () => {
    if (writer.pending) writer.retry();
  });

  const signOut = async (): Promise<void> => {
    try {
      await writer.idle();
      await api.logout();
    } catch (err) {
      toast(`Could not sign out. ${errorText(err)}`, 'error');
      return;
    }
    clearPointer();
    openRoute(HOME);
  };

  mountAccountPage(root, {
    back: () => {
      // The page it was opened from; the home page for a tab that began here.
      if (history.length > 1) history.back();
      else openRoute(HOME);
    },
    settled: async () => {
      await writer.idle();
      return !writer.pending && !failed;
    },
    host: {
      username: user.username,
      changePassword: async (currentPassword, newPassword) => {
        if (!(await sameUser())) throw new ApiFailure(401, 'unauthenticated', 'Signed in as someone else.');
        await writer.idle();
        await api.changePassword({ currentPassword, newPassword });
      },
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
        openRoute(HOME);
        return true;
      },
      failed: ended,
    },
  });
  document.documentElement.dataset.ready = 'true';
}
