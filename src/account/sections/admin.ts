/**
 * Admin: this server's people and rules. Only an admin gets the section.
 *
 * From the top: the people waiting for approval (only while anyone waits),
 * an overview of the server in figures, then three tabs kept in the address
 * (#account/admin/people|server|activity):
 *
 *   People    everyone, searchable and sortable (storage first: who uses the
 *             most), with what each person's state allows (admin-people.ts).
 *   Settings  who may sign up, how many accounts, storage per person (admin-settings.ts).
 *   Activity  the audit log in sentences (admin-activity.ts).
 *
 * The parts share one AdminStore (admin-store.ts): an action changes the
 * person's row and the overview's figures as soon as the server answers,
 * without loading the page again. The logic is DOM-free in admin-model.ts.
 */
import './admin.css';
import type { AdminOverview } from '../../../server/protocol-admin';
import { h } from '../../ui/dom';
import { errorText } from '../api';
import { formatBytes } from '../page/format';
import { button, card, fill, inlineStatus, loader, sectionHeader, skeleton, stats, tabs, whileBusy, type Stat } from '../page/kit';
import { biggestUser } from './admin-model';
import { activityCard } from './admin-activity';
import { biggestText, peopleCard, queueCard } from './admin-people';
import { settingsCard } from './admin-settings';
import { createAdminStore, type AdminStore } from './admin-store';
import type { AccountSection, SectionContext } from './index';

function figures(overview: AdminOverview, store: AdminStore): Stat[] {
  const s = overview.stats;
  const users = store.state.users;
  return [
    { label: 'Accounts', value: String(s.users), detail: `of ${overview.settings.maxUsers} allowed` },
    { label: 'Waiting', value: String(s.pending), tone: s.pending > 0 ? 'accent' : undefined, detail: 'for approval' },
    { label: 'Banned', value: String(s.banned) },
    { label: 'Organizations', value: String(s.orgs) },
    { label: 'Storage used', value: formatBytes(s.storageBytes), detail: users ? biggestText(biggestUser(users)) : 'by everyone' },
    { label: 'Boards', value: String(s.boards) },
    { label: 'Database on disk', value: formatBytes(s.databaseBytes), detail: 'with its log' },
    { label: 'On live boards', value: String(s.liveConnections), detail: 'connections right now' },
  ];
}

function overviewCard(ctx: SectionContext, store: AdminStore): { el: HTMLElement; destroy(): void } {
  const slot = h('div', { class: 'qwb-admin-overview' });
  const paint = (): void => {
    const overview = store.state.overview;
    if (overview) fill(slot, stats(figures(overview, store), { label: 'This server in figures' }));
  };
  const body = loader({
    load: () => store.overview(),
    failed: ctx.failed,
    problem: 'Could not load the overview of this server.',
    skeleton: () => skeleton({ lines: 2 }),
    render: () => {
      paint();
      return slot;
    },
  });
  const said = inlineStatus();
  const refresh = button({ label: 'Refresh', small: true, kind: 'quiet' });
  refresh.addEventListener('click', () => {
    said.say('');
    void whileBusy(refresh, () => store.reload()).then(
      () => said.say('Up to date', 'ok'),
      (err: unknown) => {
        if (!ctx.failed(err)) said.say(`Could not refresh. ${errorText(err)}`, 'problem');
      },
    );
  });
  const off = store.subscribe((event) => {
    if (event.kind === 'overview' || event.kind === 'users') paint();
  });
  return { el: card({ title: 'Overview', actions: [said.el, refresh] }, body.el), destroy: off };
}

export const admin: AccountSection = {
  id: 'admin',
  label: 'Admin',
  icon: 'shield',
  group: 'server',
  visible: (ctx) => ctx.user.role === 'admin',
  mount(container, ctx) {
    const store = createAdminStore({ api: ctx.api.admin, failed: ctx.failed, describe: errorText });
    const cleanups: (() => void)[] = [];
    const queue = queueCard(ctx, store);
    const overview = overviewCard(ctx, store);
    cleanups.push(queue.destroy, overview.destroy);
    // The queue needs the people whichever tab is open.
    void store.users().catch(() => undefined);

    let activity: ReturnType<typeof activityCard> | null = null;
    const views = tabs({
      label: 'Admin',
      selected: ctx.path[0],
      onSelect: (id) => {
        ctx.setPath([id]);
        if (id === 'activity' && activity && store.auditStale) void activity.reload();
      },
      tabs: [
        {
          id: 'people',
          label: 'People',
          render: () => {
            const made = peopleCard(ctx, store);
            cleanups.push(made.destroy);
            return made.el;
          },
        },
        {
          id: 'server',
          label: 'Settings',
          render: () => {
            const made = settingsCard(ctx, store);
            cleanups.push(made.destroy);
            return made.el;
          },
        },
        {
          id: 'activity',
          label: 'Activity',
          render: () => {
            activity = activityCard(ctx, store);
            return activity.el;
          },
        },
      ],
    });
    container.append(
      sectionHeader({ title: 'Admin', description: 'The people on this server and its rules. Only admins see this.' }),
      queue.el,
      overview.el,
      views.el,
    );
    return () => {
      for (const c of cleanups) c();
      store.dispose();
    };
  },
};
