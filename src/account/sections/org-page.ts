/**
 * One organization, shown in place of the list (#account/organizations/<id>
 * and /<tab>): its name and the caller's role in the header, then tabs for
 * Members, Access, AI tools, Shared API keys and Settings. The open tab is
 * kept in the address; a member's own page (/members/<userId>) is drawn here
 * too, with the same detail.
 *
 * The detail is loaded once per mount and kept in an OrgModel; every change
 * answers with what the server now has, and the parts that show it redraw.
 * When the caller's own role changes (they handed the organization over),
 * the whole page is drawn again, so controls they may no longer use go away.
 */
import type { OrgDetail } from '../../../server/protocol-sharing';
import { h } from '../../ui/dom';
import { count } from '../page/format';
import { badge, button, card, emptyState, errorState, fill, sectionHeader, skeleton, tabs } from '../page/kit';
import type { SectionContext } from './index';
import { mountOrgKeys } from './org-keys';
import { aiTab, accessTab } from './org-policy';
import { findMember, nameOf, ORG_TAB_LABEL, ORG_TABS, orgErrorText, orgGone, pathOf, ROLE_LABEL, roleTone, type OrgPlace, type OrgTab } from './org-logic';
import { memberPage, membersTab } from './org-members';
import { createOrgModel, orgNames, type OrgModel } from './org-model';
import { settingsTab } from './org-settings';
import './org.css';

type Detailed = Exclude<OrgPlace, { kind: 'list' }>;

export function mountOrgPage(container: HTMLElement, ctx: SectionContext, place: Detailed): () => void {
  const known = orgNames.get(place.orgId);
  const toList = (): void => ctx.open('organizations');
  const toMembers = (): void => ctx.open('organizations', pathOf({ kind: 'org', orgId: place.orgId, tab: 'members' }));
  const lead = h('span', { class: 'acct-org-lead', text: '\u00a0' });
  const header =
    place.kind === 'member'
      ? sectionHeader({ title: 'Member', description: lead, back: { label: known ?? 'Members', onClick: toMembers } })
      : sectionHeader({ title: known ?? 'Organization', description: lead, back: { label: 'Organizations', onClick: toList } });
  const title = header.querySelector<HTMLElement>('[data-acct-title]')!;
  const backLabel = header.querySelector<HTMLElement>('.acct-up span');
  const body = h('div', { class: 'acct-org-page', 'aria-busy': 'true' }, card({ flush: true }, skeleton({ rows: 4 })));
  container.append(header, body);

  let dispose: (() => void)[] = [];
  const disposeAll = (): void => {
    const list = dispose;
    dispose = [];
    for (const d of list) {
      try {
        d();
      } catch (err) {
        console.error('A part of the organization page did not clean up', err);
      }
    }
  };
  let left = false;

  const gone = (): void => {
    lead.textContent = '\u00a0';
    fill(
      body,
      card(
        {},
        emptyState({
          icon: 'building',
          title: 'This organization is not available',
          text: 'It may have been deleted, or you are no longer a member of it.',
          action: button({ label: 'Back to organizations', onClick: toList }),
        }),
      ),
    );
  };

  const load = (): void => {
    body.setAttribute('aria-busy', 'true');
    ctx.api.orgs.get(place.orgId).then(
      (detail) => {
        if (left) return;
        body.setAttribute('aria-busy', 'false');
        show(detail);
      },
      (err: unknown) => {
        if (left || ctx.failed(err)) return;
        body.setAttribute('aria-busy', 'false');
        if (orgGone(err)) return gone();
        fill(body, card({}, errorState({ title: 'Could not load this organization.', text: orgErrorText(err, 'load'), onRetry: load })));
      },
    );
  };

  /** Draw the page for this detail; again from scratch when the caller's role changes. */
  function show(detail: OrgDetail, tab?: OrgTab): void {
    disposeAll();
    let current: ReturnType<typeof tabs> | null = null;
    const made = createOrgModel(ctx, detail, {
      showTab: (next) => {
        if (!current) return;
        current.select(next);
        ctx.setPath(pathOf({ kind: 'org', orgId: place.orgId, tab: next }));
        current.el.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
      },
    });
    const model = made.model;
    dispose.push(made.dispose);
    const paintHead = (d: OrgDetail): void => {
      if (place.kind === 'member') {
        if (backLabel) backLabel.textContent = d.org.name;
        return;
      }
      title.textContent = d.org.name;
      fill(lead, badge(ROLE_LABEL[d.org.role], roleTone(d.org.role)), h('span', { text: count(d.org.members, 'member', 'members') }));
    };
    paintHead(detail);
    model.on((next, previous) => {
      paintHead(next);
      // Handed over, or made admin by someone else meanwhile: what this person may do has changed.
      if (next.org.role !== previous.org.role) queueMicrotask(() => show(next, current?.selected as OrgTab | undefined));
    });

    if (place.kind === 'member') {
      const member = findMember(detail, place.userId);
      if (!member) {
        lead.textContent = '\u00a0';
        title.textContent = 'Member';
        fill(
          body,
          card(
            {},
            emptyState({
              icon: 'people',
              title: 'This person is not in the organization',
              text: 'They may have left, been removed, or answered their invitation meanwhile.',
              action: button({ label: 'Back to members', onClick: toMembers }),
            }),
          ),
        );
        return;
      }
      title.textContent = nameOf(member.user);
      fill(lead, h('span', { text: `@${member.user.username}` }));
      fill(body, ...memberPage(model, place.userId, { title, lead }));
      return;
    }

    const selected = tab ?? place.tab;
    const panels: Record<OrgTab, () => Node | readonly Node[]> = {
      members: () => membersTab(model),
      access: () => accessTab(model),
      ai: () => aiTab(model),
      keys: () => keysPanel(model),
      settings: () => settingsTab(model),
    };
    current = tabs({
      label: 'Organization',
      tabs: ORG_TABS.map((id) => ({ id, label: ORG_TAB_LABEL[id], render: panels[id] })),
      selected,
      onSelect: (id) => ctx.setPath(pathOf({ kind: 'org', orgId: place.orgId, tab: id as OrgTab })),
    });
    current.el.classList.add('acct-org-tabs');
    fill(body, current.el);
    // Now that the strip has a width: bring the open tab into view (a phone shows only some of them).
    current.select(selected);
    if (selected !== place.tab) ctx.setPath(pathOf({ kind: 'org', orgId: place.orgId, tab: selected }), 'replace');
  }

  /** The shared keys belong to another module; it cleans up with the page. */
  function keysPanel(model: OrgModel): Node {
    const slot = h('div', { class: 'acct-org-keys' });
    try {
      const stop = mountOrgKeys(slot, model.ctx, model.detail);
      dispose.push(stop);
    } catch (err) {
      console.error('The shared keys could not be shown', err);
      fill(slot, card({}, errorState({ title: 'The shared API keys could not be shown.', text: 'Reload the page to try again.' })));
    }
    return slot;
  }

  load();
  return () => {
    left = true;
    disposeAll();
  };
}
