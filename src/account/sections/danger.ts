/**
 * The danger zone: deleting the account. Kept apart from everything else, at
 * the end of the navigation, and drawn in the danger colour. The password is
 * asked for here, and the host asks once more before it deletes.
 */
import { accountForms } from '../accountforms';
import { card, sectionHeader } from '../page/kit';
import type { AccountSection } from './index';

export const danger: AccountSection = {
  id: 'danger',
  label: 'Danger zone',
  icon: 'warning',
  group: 'danger',
  visible: () => true,
  mount(container, ctx) {
    const forms = accountForms(ctx.host);
    const clear = (): void => forms.clear();
    window.addEventListener('pagehide', clear);
    container.append(
      sectionHeader({ title: 'Danger zone', description: 'What is done here cannot be undone.' }),
      card(
        {
          title: 'Delete account',
          description: 'Removes your account with all its boards, files and settings from the server. Boards you own are deleted for the people you shared them with, too.',
          tone: 'danger',
        },
        forms.remove,
      ),
    );
    return () => {
      window.removeEventListener('pagehide', clear);
      forms.clear();
    };
  },
};
