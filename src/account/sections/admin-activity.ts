/**
 * Admin, the Activity tab: the audit log in sentences (who did what to whom,
 * and when), newest first. Loaded when the tab opens, and again when it opens
 * after a change made on this page.
 */
import type { AuditEntry } from '../../../server/protocol-admin';
import { AUDIT_PAGE } from '../../../server/protocol-admin';
import { displayNameOf } from '../../ui/avatar';
import { icon, type IconName } from '../../ui/icons';
import { errorText } from '../api';
import { button, card, emptyState, inlineStatus, list, loader, row, skeleton, whileBusy } from '../page/kit';
import { auditLine, formatWhen, type AuditKind } from './admin-model';
import type { AdminStore } from './admin-store';
import type { SectionContext } from './index';

const KIND_ICONS: Readonly<Record<AuditKind, IconName>> = {
  approve: 'check',
  deny: 'close',
  ban: 'lock',
  unban: 'unlock',
  role: 'shield',
  quota: 'boards',
  signout: 'signout',
  delete: 'trash',
  settings: 'settings',
  signup: 'user',
  admin: 'shield',
  other: 'file',
};

export function activityCard(ctx: SectionContext, store: AdminStore): { el: HTMLElement; reload(): Promise<void> } {
  const nameOf = (username: string): string => {
    const user = store.state.users?.find((u) => u.username === username);
    return user ? displayNameOf(user) : username;
  };
  const render = (entries: readonly AuditEntry[]): Node => {
    store.auditSeen();
    if (entries.length === 0) {
      return emptyState({
        icon: 'file',
        title: 'Nothing has happened yet',
        text: 'Approvals, bans, changed limits and settings show here, with who did them and when.',
      });
    }
    const now = Date.now();
    return list(
      { label: 'Activity' },
      ...entries.map((entry) => {
        const line = auditLine(entry, nameOf);
        const li = row({ leading: icon(KIND_ICONS[line.kind], 18), title: line.text, subtitle: formatWhen(entry.at, now), wrap: true });
        li.dataset.action = entry.action;
        return li;
      }),
    );
  };
  const body = loader({
    load: () => ctx.api.admin.audit(),
    failed: ctx.failed,
    problem: 'Could not load what happened on this server.',
    skeleton: () => skeleton({ rows: 4 }),
    render,
  });
  const said = inlineStatus();
  const refresh = button({ label: 'Refresh', small: true, kind: 'quiet' });
  refresh.addEventListener('click', () => {
    said.say('');
    void whileBusy(refresh, () => body.reload()).catch((err: unknown) => {
      if (!ctx.failed(err)) said.say(errorText(err), 'problem');
    });
  });
  const el = card(
    {
      title: 'Activity',
      description: `What admins did on this server, newest first: the last ${AUDIT_PAGE} changes.`,
      actions: [said.el, refresh],
      flush: true,
      className: 'acct-admin-activity',
    },
    body.el,
  );
  return { el, reload: () => body.reload() };
}
