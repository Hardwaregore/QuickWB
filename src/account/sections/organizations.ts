/**
 * Organizations: groups of people who share boards and Claude API keys.
 *
 * The section has three kinds of page, all kept in the address:
 *   #account/organizations                       the list, with invitations on top (org-list.ts)
 *   #account/organizations/<id>[/<tab>]          one organization with its tabs (org-page.ts)
 *   #account/organizations/<id>/members/<userId> one member of it (org-members.ts)
 * Who may do what follows server/orgs.ts (org-logic.ts memberRights / orgRights):
 * a control the caller may not use is left out, not shown disabled.
 */
import type { AccountSection } from './index';
import { mountOrgList } from './org-list';
import { pathOf, placeOf } from './org-logic';
import { mountOrgPage } from './org-page';

export const organizations: AccountSection = {
  id: 'organizations',
  label: 'Organizations',
  icon: 'building',
  group: 'sharing',
  visible: () => true,
  mount(container, ctx) {
    const place = placeOf(ctx.path);
    // A mistyped tab or a longer spelling: the address shows what is open (once the shell has finished mounting).
    const canonical = pathOf(place);
    if (canonical.join('/') !== ctx.path.join('/')) queueMicrotask(() => ctx.setPath(canonical, 'replace'));
    return place.kind === 'list' ? mountOrgList(container, ctx) : mountOrgPage(container, ctx, place);
  },
};
