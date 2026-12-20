/**
 * Security: the password, and where the account is signed in. The server has
 * no list of sessions, so "where" is this browser; "sign out everywhere" is
 * offered only when the host can do it (ProfileHost.signOutEverywhere).
 */
import { icon } from '../../ui/icons';
import { accountForms } from '../accountforms';
import { errorText } from '../api';
import { button, card, list, note, row, sectionHeader, whileBusy } from '../page/kit';
import type { AccountSection } from './index';

export const security: AccountSection = {
  id: 'security',
  label: 'Security',
  icon: 'lock',
  group: 'you',
  visible: () => true,
  mount(container, ctx) {
    const forms = accountForms(ctx.host);
    const clear = (): void => forms.clear();
    window.addEventListener('pagehide', clear);

    const signOut = button({
      label: 'Sign out',
      onClick: () => {
        void ctx.confirmDiscard().then((ok) => {
          if (ok) ctx.host.signOut();
        });
      },
    });
    const everywhere = ctx.host.signOutEverywhere;
    const everywhereButton = button({ label: 'Sign out everywhere', kind: 'quiet-danger' });
    everywhereButton.addEventListener('click', () => {
      void ctx
        .confirm({
          title: 'Sign out everywhere?',
          message: 'Every device and every access token of your account is signed out, this browser included.',
          confirmLabel: 'Sign out everywhere',
          danger: true,
        })
        .then((ok) => (ok && everywhere ? whileBusy(everywhereButton, () => everywhere()) : undefined))
        .catch((err: unknown) => {
          if (!ctx.failed(err)) ctx.toast(`Could not sign out everywhere. ${errorText(err)}`, 'error');
        });
    });

    container.append(
      sectionHeader({ title: 'Security', description: 'Your password, and where your account is signed in.' }),
      card({ title: 'Password', description: 'Your boards are encrypted with it. Changing it signs out your other devices and ends your access tokens.' }, forms.change),
      card(
        { title: 'Signed in', flush: true },
        list(
          { label: 'Where you are signed in' },
          row({
            leading: icon('user', 20),
            title: 'This browser',
            // Not "Signed in as <name>": the page's header says that once, and tests look for it there.
            subtitle: 'You are signed in here.',
            trailing: signOut,
          }),
          everywhere
            ? row({
                leading: icon('signout', 20),
                title: 'Every device',
                subtitle: 'Ends every session of your account, wherever it is open.',
                trailing: everywhereButton,
              })
            : null,
        ),
      ),
    );
    if (!everywhere) container.append(note('To sign out a device you no longer have, change your password: every other device is signed out.'));
    return () => {
      window.removeEventListener('pagehide', clear);
      forms.clear();
    };
  },
};
