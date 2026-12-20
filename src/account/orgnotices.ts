/**
 * Invitations to organizations as notices for the home page's notice slot:
 * one per pending invitation, each with Accept and Decline (which asks
 * first). DOM-free; the home page draws the notices and calls `run` when a
 * button is pressed, and asks for the list again afterwards, also after a
 * failure: an answered (or taken back) invitation is gone.
 * The account page's Organizations section shows the same invitations.
 */
import type { OrgSummary } from '../../server/protocol-sharing';
import type { OrgsClient } from './api';
import { nameOf, orgErrorText } from './sections/org-logic';

export interface OrgNotice {
  /** Stable per invitation: `org-invite-<orgId>`. */
  readonly id: string;
  /** "Ada Lovelace invited you to Maths club." */
  readonly text: string;
  readonly actions: readonly {
    readonly label: string;
    run(): Promise<void>;
    /** Asked first (Decline: it cannot be undone without a new invitation), as on the account page. */
    readonly confirm?: { readonly title: string; readonly message: string; readonly confirmLabel: string };
    /** How a failure of `run` is said (an invitation taken back meanwhile). */
    errorText(err: unknown): string;
  }[];
}

/** The sentence of one invitation. */
export function invitationText(org: Pick<OrgSummary, 'name' | 'invitedBy' | 'role'>): string {
  const as = org.role === 'admin' ? ' as an admin' : '';
  return org.invitedBy ? `${nameOf(org.invitedBy)} invited you to ${org.name}${as}.` : `You are invited to ${org.name}${as}.`;
}

/** One notice per invitation waiting for the signed-in user, oldest list order kept. Failures of list() are passed on. */
export async function orgInvitationNotices(api: { readonly orgs: Pick<OrgsClient, 'list' | 'accept' | 'decline'> }): Promise<OrgNotice[]> {
  const orgs = await api.orgs.list();
  return orgs
    .filter((org) => org.status === 'invited')
    .map((org) => ({
      id: `org-invite-${org.id}`,
      text: invitationText(org),
      actions: [
        {
          label: 'Accept',
          async run() {
            await api.orgs.accept(org.id);
          },
          errorText: (err: unknown) => orgErrorText(err, 'answer'),
        },
        {
          label: 'Decline',
          async run() {
            await api.orgs.decline(org.id);
          },
          // The same question as the account page's Organizations section (org-list.ts).
          confirm: {
            title: `Decline the invitation to ${org.name}?`,
            message: 'To join later, someone in the organization has to invite you again.',
            confirmLabel: 'Decline invitation',
          },
          errorText: (err: unknown) => orgErrorText(err, 'answer'),
        },
      ],
    }));
}
