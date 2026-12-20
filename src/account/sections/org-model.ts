/**
 * One open organization as the Organizations section's pages share it: the
 * OrgDetail last answered by the server, who the caller is in it, a queue
 * that sends changes one after another, and listeners that redraw what
 * depends on the detail. The page (org-page.ts) makes one per mount and
 * throws it away with the page.
 */
import type { OrgDetail, OrgMember, OrgRole } from '../../../server/protocol-sharing';
import type { SectionContext } from './index';
import { pathOf, serial, type OrgTab } from './org-logic';

/** Names of organizations seen in this tab, so a page can show the right title before its detail arrives. */
export const orgNames = new Map<string, string>();

export interface OrgModel {
  readonly ctx: SectionContext;
  readonly orgId: string;
  /** The signed-in user's id. */
  readonly meId: string;
  readonly detail: OrgDetail;
  /** The caller's role (from the summary: always there, unlike their row in `members`). */
  readonly role: OrgRole;
  /** The caller's own member row, when the list has it. */
  readonly me: OrgMember | null;
  /** Take the server's newer answer and tell every listener. */
  set(next: OrgDetail): void;
  /** Called after every set(). Dropped with the page. */
  on(listener: (detail: OrgDetail, previous: OrgDetail) => void): void;
  /** Ask the server again (after a change whose answer is not a whole detail). */
  reload(): Promise<void>;
  /** Changes go through this, one at a time. */
  write<T>(work: () => Promise<T>): Promise<T>;
  /** Show a tab of this organization. */
  showTab(tab: OrgTab): void;
  /** Open a member's own page. */
  openMember(userId: string): void;
  /** Back to the members tab (from a member's page). */
  openMembers(): void;
  /** Leave the organization's pages for the list of organizations. */
  openList(): void;
}

export interface OrgModelHooks {
  /** The page switches tabs in place (and keeps the tab in the address). */
  showTab(tab: OrgTab): void;
}

export function createOrgModel(ctx: SectionContext, initial: OrgDetail, hooks: OrgModelHooks): { model: OrgModel; dispose(): void } {
  let detail = initial;
  let alive = true;
  const listeners = new Set<(d: OrgDetail, prev: OrgDetail) => void>();
  const queue = serial();
  const orgId = initial.org.id;
  const meId = ctx.user.id;
  orgNames.set(orgId, initial.org.name);
  const model: OrgModel = {
    ctx,
    orgId,
    meId,
    get detail() {
      return detail;
    },
    get role() {
      return detail.org.role;
    },
    get me() {
      return detail.members.find((m) => m.user.id === meId) ?? null;
    },
    set(next) {
      if (!alive) return;
      const previous = detail;
      detail = next;
      orgNames.set(orgId, next.org.name);
      for (const listener of [...listeners]) listener(next, previous);
    },
    on: (listener) => void listeners.add(listener),
    async reload() {
      const next = await ctx.api.orgs.get(orgId);
      model.set(next);
    },
    write: (work) => queue(work),
    showTab: (tab) => hooks.showTab(tab),
    openMember: (userId) => ctx.open('organizations', pathOf({ kind: 'member', orgId, userId })),
    openMembers: () => ctx.open('organizations', pathOf({ kind: 'org', orgId, tab: 'members' })),
    openList: () => ctx.open('organizations'),
  };
  return {
    model,
    dispose() {
      alive = false;
      listeners.clear();
    },
  };
}
