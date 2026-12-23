/**
 * The Share dialog's decisions (src/collab/share-logic.ts): words, refusals in
 * plain sentences, order, the username field's states, the dialog's copy of
 * BoardSharing after each change, and the organization rules. Plus the link
 * address the dialog copies (api.sharing.linkUrl).
 */
import { describe, expect, it } from 'vitest';
import type { PublicUser } from '../server/protocol';
import { DEFAULT_ORG_POLICY, type BoardLink, type BoardMember, type BoardSharing, type OrgDetail, type OrgMember } from '../server/protocol-sharing';
import { ApiFailure, createApi } from '../src/account/api';
import {
  accessLabel,
  becameShared,
  canInvite,
  canLeave,
  cleanUsername,
  exceptionRows,
  filterRows,
  INVITE_EMPTY,
  inviteAnswered,
  inviteNote,
  inviteRecheck,
  inviteTyped,
  isShared,
  isStale,
  joinedThrough,
  linkDetail,
  linksNote,
  linkTitle,
  mayEditExceptions,
  moveLabel,
  moveSentence,
  moveTargets,
  nameOf,
  needsLookup,
  overrideOf,
  pausedMembers,
  people,
  roleLabel,
  shareErrorText,
  sortLinks,
  sortMembers,
  viaText,
  withLink,
  withMember,
  withOverride,
  withoutLink,
  withoutMember,
  withRole,
  youCanText,
  type InviteContext,
} from '../src/collab/share-logic';

const user = (id: string, username: string, displayName = ''): PublicUser => ({ id, username, displayName, avatar: 0 });
const ada = user('u-ada', 'ada', 'Ada Lovelace');
const bob = user('u-bob', 'bob');
const cy = user('u-cy', 'cyr', 'Cyrus');
const dee = user('u-dee', 'dee', 'deirdre');
const member = (u: PublicUser, role: 'editor' | 'viewer' = 'editor', viaLink: string | null = null): BoardMember => ({ user: u, role, addedAt: 1, viaLink });
const link = (id: string, role: 'editor' | 'viewer', createdAt = 1): BoardLink => ({ id, role, token: `tok${id}`, createdAt, openedAt: null });
const sharing = (patch: Partial<BoardSharing> = {}): BoardSharing => ({
  you: 'owner',
  owner: ada,
  members: [],
  links: [],
  overrides: [],
  outsideSharing: true,
  ...patch,
});
const fail = (status: number, code: string, message = ''): ApiFailure => new ApiFailure(status, code, message);

describe('words', () => {
  it('names roles, links and counts plainly', () => {
    expect(roleLabel('editor')).toBe('Can edit');
    expect(roleLabel('viewer')).toBe('Can view');
    expect(roleLabel('owner')).toBe('Owner');
    expect(linkTitle('editor')).toBe('Anyone with the link can edit');
    expect(linkTitle('viewer')).toBe('Anyone with the link can view');
    expect(people(1)).toBe('1 person');
    expect(people(3)).toBe('3 people');
    expect(nameOf(ada)).toBe('Ada Lovelace');
    expect(nameOf(user('x', 'plain', '   '))).toBe('plain');
  });

  it('says of a link only what is known', () => {
    const DAY = 86_400_000;
    const now = new Date(2026, 11, 22, 12).getTime();
    const made = now - 5 * DAY;
    expect(linkDetail({ createdAt: now, openedAt: 0 }, 0, now)).toBe('Not opened yet · Made today');
    expect(linkDetail({ createdAt: made, openedAt: now }, 0, now)).toBe('Last opened today · Made 5 days ago');
    expect(linkDetail({ createdAt: made, openedAt: now - DAY }, 1, now)).toBe('1 person joined through it · Last opened yesterday · Made 5 days ago');
    // Made before opening was recorded: not a word about it, least of all that nobody opened it.
    expect(linkDetail({ createdAt: made, openedAt: null }, 0, now)).toBe('Made 5 days ago');
    expect(linkDetail({ createdAt: made, openedAt: null }, 2, now)).toBe('2 people joined through it · Made 5 days ago');
    expect(linkDetail({ createdAt: 0, openedAt: null }, 0, now)).toBe('');
  });

  it('says whose storage guest files use', () => {
    expect(linksNote(ada, ada.id)).toContain('count against your storage');
    expect(linksNote(ada, bob.id)).toContain('count against Ada Lovelace’s storage');
    expect(linksNote(ada, bob.id)).toContain('without an account');
  });

  it('labels organization access, with what the default comes to', () => {
    expect(accessLabel('default', 'edit')).toBe('Default (can edit)');
    expect(accessLabel('default', 'none')).toBe('Default (no access)');
    expect(accessLabel('none', 'edit')).toBe('No access');
    expect(accessLabel('view', 'edit')).toBe('Can view');
    expect(accessLabel('edit', 'none')).toBe('Can edit');
  });

  it('tells a non-manager what they can do and how they got in', () => {
    expect(youCanText('editor')).toBe('You can edit this board.');
    expect(youCanText('viewer')).toMatch(/view this board/);
    expect(viaText('org', { id: 'o', name: 'Physics lab' })).toMatch(/through Physics lab/);
    expect(viaText('member', null)).toMatch(/added/);
    expect(canLeave('member')).toBe(true);
    expect(canLeave('org')).toBe(false);
    expect(canLeave('owner')).toBe(false);
    expect(canLeave('link')).toBe(false);
  });
});

describe('error text', () => {
  it('maps the sharing refusals to plain sentences', () => {
    expect(shareErrorText(fail(409, 'not_ready'), 'invite')).toBe('They need to sign in once before they can be invited.');
    expect(shareErrorText(fail(409, 'already_member'), 'invite')).toBe('They already have access to this board.');
    expect(shareErrorText(fail(404, 'user_not_found'), 'invite')).toBe('No one with that username.');
    expect(shareErrorText(fail(403, 'forbidden'), 'invite')).toMatch(/does not allow sharing with people outside it/);
    expect(shareErrorText(fail(403, 'forbidden'), 'link')).toMatch(/does not allow sharing with people outside it/);
    expect(shareErrorText(fail(409, 'limit', 'A board can have at most 100 members.'), 'invite')).toMatch(/at most 100 people/);
    expect(shareErrorText(fail(409, 'limit'), 'link')).toMatch(/at most 20 links/);
    expect(shareErrorText(fail(429, 'rate_limited'), 'invite')).toMatch(/Too many invitations/);
    expect(shareErrorText(fail(429, 'rate_limited'), 'lookup')).toMatch(/Too many names/);
    expect(shareErrorText(fail(0, 'network', 'Cannot reach the server.'), 'role')).toMatch(/Cannot reach the server/);
  });

  it('uses the server sentence for a refused move, and specific words for gone things', () => {
    expect(shareErrorText(fail(403, 'forbidden', 'Only the organization’s admins can add boards to it.'), 'move')).toBe(
      'Only the organization’s admins can add boards to it.',
    );
    expect(shareErrorText(fail(403, 'forbidden'), 'role')).toBe('You do not have permission to do that.');
    expect(shareErrorText(fail(404, 'not_found'), 'load')).toMatch(/not available any more/);
    expect(shareErrorText(fail(404, 'not_found'), 'unlink')).toBe('That link is already gone.');
    expect(shareErrorText(fail(404, 'not_found'), 'remove')).toBe('They no longer have access to this board.');
    expect(shareErrorText(new Error('boom'), 'invite')).toBe('Something went wrong. Try again.');
    expect(isStale(fail(404, 'not_found'))).toBe(true);
    expect(isStale(fail(409, 'already_member'))).toBe(true);
    expect(isStale(fail(429, 'rate_limited'))).toBe(false);
  });
});

describe('order', () => {
  it('sorts members by display name, then username, ignoring case', () => {
    const sorted = sortMembers([member(cy), member(bob), member(dee), member(ada)]);
    expect(sorted.map((m) => m.user.username)).toEqual(['ada', 'bob', 'cyr', 'dee']);
    const twins = sortMembers([member(user('2', 'zed', 'Sam')), member(user('1', 'amy', 'sam'))]);
    expect(twins.map((m) => m.user.username)).toEqual(['amy', 'zed']);
  });

  it('puts edit links first, then the oldest', () => {
    const sorted = sortLinks([link('a', 'viewer', 1), link('b', 'editor', 5), link('c', 'editor', 2), link('d', 'viewer', 0)]);
    expect(sorted.map((l) => l.id)).toEqual(['c', 'b', 'd', 'a']);
  });
});

describe('the dialog’s copy of who has access', () => {
  it('adds, changes and removes members', () => {
    let s = sharing();
    s = withMember(s, member(bob, 'viewer'));
    s = withMember(s, member(cy));
    expect(s.members.map((m) => m.user.id)).toEqual(['u-bob', 'u-cy']);
    s = withMember(s, member(bob, 'editor'));
    expect(s.members.filter((m) => m.user.id === 'u-bob')).toHaveLength(1);
    s = withRole(s, 'u-cy', 'viewer');
    expect(s.members.find((m) => m.user.id === 'u-cy')?.role).toBe('viewer');
    s = withoutMember(s, 'u-bob');
    expect(s.members.map((m) => m.user.id)).toEqual(['u-cy']);
  });

  it('deletes a link with or without the people who joined through it', () => {
    const s = sharing({ links: [link('l1', 'editor'), link('l2', 'viewer')], members: [member(bob, 'editor', 'l1'), member(cy, 'viewer', 'l1'), member(dee)] });
    expect(joinedThrough(s, 'l1')).toBe(2);
    expect(joinedThrough(s, 'l2')).toBe(0);
    const gone = withoutLink(s, 'l1', false);
    expect(gone.links.map((l) => l.id)).toEqual(['l2']);
    expect(gone.members.map((m) => m.user.id)).toEqual(['u-dee']);
    const kept = withoutLink(s, 'l1', true);
    expect(kept.members).toHaveLength(3);
    expect(withLink(sharing(), link('n', 'viewer')).links.map((l) => l.id)).toEqual(['n']);
  });

  it('sets and clears organization exceptions', () => {
    let s = sharing();
    s = withOverride(s, bob, 'view');
    expect(overrideOf(s, 'u-bob')).toBe('view');
    s = withOverride(s, bob, 'none');
    expect(s.overrides).toHaveLength(1);
    s = withOverride(s, bob, 'default');
    expect(s.overrides).toHaveLength(0);
    expect(overrideOf(s, 'u-bob')).toBe('default');
  });

  it('knows when a private board became shared', () => {
    expect(isShared(sharing(), null)).toBe(false);
    expect(isShared(sharing(), { id: 'o', name: 'Org' })).toBe(true);
    expect(becameShared(false, sharing({ members: [member(bob)] }), null)).toBe(true);
    expect(becameShared(false, sharing({ links: [link('l', 'viewer')] }), null)).toBe(true);
    expect(becameShared(true, sharing({ members: [member(bob)] }), null)).toBe(false);
    expect(becameShared(false, sharing(), null)).toBe(false);
  });
});

describe('the username field', () => {
  const ctx: InviteContext = { meId: ada.id, ownerId: ada.id, members: [member(bob, 'viewer')] };

  it('cleans what was typed and says nothing while it is too short', () => {
    expect(cleanUsername('  @cy ')).toBe('cy');
    expect(inviteTyped('')).toBe(INVITE_EMPTY);
    expect(inviteTyped('  ')).toBe(INVITE_EMPTY);
    expect(inviteTyped('c').kind).toBe('typing');
    expect(inviteNote(inviteTyped('c'))).toBeNull();
    expect(inviteTyped('has space').kind).toBe('invalid');
    expect(inviteTyped('x'.repeat(33)).kind).toBe('invalid');
    expect(inviteNote(inviteTyped('a!b'))).toMatchObject({ tone: 'problem' });
    const pending = inviteTyped('@Cyrus');
    expect(pending).toEqual({ kind: 'pending', name: 'Cyrus' });
    expect(needsLookup(pending)).toBe(true);
    expect(inviteNote(pending)).toMatchObject({ tone: 'quiet' });
  });

  it('shows who was found, and who cannot be invited', () => {
    const found = inviteAnswered(inviteTyped('cyr'), 'cyr', { user: cy }, ctx);
    expect(found).toMatchObject({ kind: 'found', user: cy });
    expect(canInvite(found)).toBe(true);
    expect(inviteNote(found)).toMatchObject({ tone: 'person', text: '@cyr' });

    const self = inviteAnswered(inviteTyped('ada'), 'ada', { user: ada }, ctx);
    expect(self.kind).toBe('self');
    expect(canInvite(self)).toBe(false);
    expect(inviteNote(self)).toMatchObject({ text: 'That is you.' });

    const owner = inviteAnswered(inviteTyped('ada'), 'ada', { user: ada }, { ...ctx, meId: 'u-admin' });
    expect(owner.kind).toBe('owner');

    const already = inviteAnswered(inviteTyped('bob'), 'bob', { user: bob }, ctx);
    expect(already).toMatchObject({ kind: 'member', role: 'viewer' });
    expect(canInvite(already)).toBe(false);
    expect(inviteNote(already)).toMatchObject({ text: 'Already can view.' });
  });

  it('says when no one has that name, and keeps a failed lookup invitable', () => {
    const missing = inviteAnswered(inviteTyped('zz9'), 'zz9', { error: fail(404, 'user_not_found') }, ctx);
    expect(missing.kind).toBe('missing');
    expect(canInvite(missing)).toBe(false);
    expect(inviteNote(missing)).toEqual({ tone: 'problem', text: 'No one with that username.' });
    const failed = inviteAnswered(inviteTyped('zz9'), 'zz9', { error: fail(429, 'rate_limited') }, ctx);
    expect(failed.kind).toBe('failed');
    expect(canInvite(failed)).toBe(true);
    expect(inviteNote(failed)).toMatchObject({ tone: 'problem', text: expect.stringMatching(/Too many names/) as unknown as string });
  });

  it('ignores an answer for a name that is no longer typed', () => {
    const now = inviteTyped('cyrus');
    expect(inviteAnswered(now, 'cyr', { user: cy }, ctx)).toBe(now);
    // Case does not matter: usernames are compared without it.
    expect(inviteAnswered(inviteTyped('CYR'), 'cyr', { user: cy }, ctx).kind).toBe('found');
    const found = inviteAnswered(inviteTyped('cyr'), 'cyr', { user: cy }, ctx);
    expect(inviteAnswered(found, 'cyr', { error: fail(404, 'user_not_found') }, ctx)).toBe(found);
  });

  it('moves between found and member when the members change', () => {
    const found = inviteAnswered(inviteTyped('cyr'), 'cyr', { user: cy }, ctx);
    const after = inviteRecheck(found, { ...ctx, members: [...ctx.members, member(cy)] });
    expect(after).toMatchObject({ kind: 'member', role: 'editor' });
    expect(inviteRecheck(after, ctx).kind).toBe('found');
    const pending = inviteTyped('cyr');
    expect(inviteRecheck(pending, ctx)).toBe(pending);
  });
});

describe('organizations', () => {
  const physics = { id: 'o-phys', name: 'Physics lab' };
  const summary = (id: string, name: string, status: 'active' | 'invited' = 'active') => ({ id, name, role: 'member' as const, status, members: 3, invitedBy: null });

  it('offers active organizations other than the current one, by name', () => {
    const orgs = [summary('o3', 'zoo'), summary('o-phys', 'Physics lab'), summary('o2', 'art club'), summary('o4', 'Waiting', 'invited')];
    const open = () => DEFAULT_ORG_POLICY;
    expect(moveTargets(orgs, null, open).map((o) => o.id)).toEqual(['o2', 'o-phys', 'o3']);
    expect(moveTargets(orgs, physics, open).map((o) => o.id)).toEqual(['o2', 'o3']);
  });

  it('leaves out an organization whose plain members may not add boards (and one whose rules are not known yet)', () => {
    const closed = { ...DEFAULT_ORG_POLICY, membersCreateBoards: false };
    const orgs = [summary('o1', 'Closed'), summary('o2', 'Open'), summary('o3', 'Unknown'), { ...summary('o4', 'Run by me'), role: 'admin' as const }];
    const policyOf = (id: string) => (id === 'o1' ? closed : id === 'o2' ? DEFAULT_ORG_POLICY : id === 'o4' ? closed : null);
    expect(moveTargets(orgs, null, policyOf).map((o) => o.id)).toEqual(['o2', 'o4']);
  });

  it('labels the move button and says what changes', () => {
    expect(moveLabel(physics, null)).toBe('Move to Physics lab');
    expect(moveLabel(null, physics)).toBe('Take out of Physics lab');
    expect(moveLabel({ id: 'o2', name: 'Art club' }, physics)).toBe('Move to Art club');
    const into = moveSentence(physics, null, DEFAULT_ORG_POLICY, true);
    expect(into).toMatch(/^Members of Physics lab get the access its settings give them \(unless set otherwise, they can edit it\)\./);
    expect(into).toMatch(/still belongs to you/);
    expect(moveSentence(physics, null, null, false)).not.toMatch(/\(/);
    const closed = moveSentence(physics, null, { ...DEFAULT_ORG_POLICY, outsideSharing: false }, true);
    expect(closed).toMatch(/links and people outside it lose access/);
    expect(moveSentence(physics, null, { ...DEFAULT_ORG_POLICY, outsideSharing: false }, false)).not.toMatch(/lose access/);
    expect(moveSentence(null, physics, null, false)).toMatch(/^Members of Physics lab lose the access/);
  });

  const orgMember = (u: PublicUser, role: OrgMember['role'], patch: Partial<OrgMember> = {}): OrgMember => ({
    user: u,
    role,
    status: 'active',
    access: 'default',
    ai: {},
    joinedAt: 1,
    ...patch,
  });
  const detail = (members: OrgMember[], role: OrgMember['role'] = 'member', policy = DEFAULT_ORG_POLICY): OrgDetail => ({
  ownerBanned: false,
    org: { id: 'o-phys', name: 'Physics lab', role, status: 'active', members: members.length, invitedBy: null },
    policy,
    members,
    aiAllowed: [],
  });

  it('lists the members exceptions can be set for, with what the default comes to', () => {
    const d = detail(
      [
        orgMember(ada, 'member'),
        orgMember(cy, 'admin'),
        orgMember(dee, 'member', { access: 'view' }),
        orgMember(bob, 'member'),
        orgMember(user('u-new', 'newbie'), 'member', { status: 'invited' }),
      ],
      'member',
      { ...DEFAULT_ORG_POLICY, defaultAccess: 'none' },
    );
    const rows = exceptionRows(d, sharing({ overrides: [{ user: bob, access: 'edit' }] }), ada.id);
    expect(rows.map((r) => r.user.username)).toEqual(['bob', 'dee']);
    expect(rows[0]).toMatchObject({ access: 'edit', fallback: 'none' });
    expect(rows[1]).toMatchObject({ access: 'default', fallback: 'view' });
  });

  it('lets the owner and the organization’s admins set exceptions', () => {
    expect(mayEditExceptions(null, ada.id, ada.id)).toBe(false);
    expect(mayEditExceptions(detail([], 'member'), ada.id, ada.id)).toBe(true);
    expect(mayEditExceptions(detail([], 'admin'), cy.id, ada.id)).toBe(true);
    expect(mayEditExceptions(detail([], 'member'), bob.id, ada.id)).toBe(false);
  });

  it('marks members outside the organization while outside sharing is off', () => {
    const d = detail([orgMember(ada, 'owner'), orgMember(bob, 'member')]);
    const s = sharing({ members: [member(bob), member(cy)], outsideSharing: false });
    expect([...pausedMembers(s, d)]).toEqual(['u-cy']);
    expect(pausedMembers({ ...s, outsideSharing: true }, d).size).toBe(0);
    expect(pausedMembers(s, null).size).toBe(0);
  });

  it('filters rows by name or username, ignoring case and accents', () => {
    const rows = [{ user: user('1', 'jose', 'José Núñez') }, { user: user('2', 'mia') }];
    expect(filterRows(rows, 'nun').map((r) => r.user.id)).toEqual(['1']);
    expect(filterRows(rows, '@MIA').map((r) => r.user.id)).toEqual(['2']);
    expect(filterRows(rows, '  ')).toHaveLength(2);
  });
});

describe('link address', () => {
  const api = (base: string) => createApi({ fetch: () => Promise.reject(new Error('no network in this test')), base });

  it('is the app page with the token in the fragment', () => {
    expect(api('https://wb.example.test/').sharing.linkUrl('AbC-_9')).toBe('https://wb.example.test/#s/AbC-_9');
  });

  it('keeps a sub-path and drops the page’s own hash and query', () => {
    expect(api('https://host.test/apps/qwb/').sharing.linkUrl('tok')).toBe('https://host.test/apps/qwb/#s/tok');
    expect(api('https://host.test/apps/qwb/index.html?x=1#board/abc').sharing.linkUrl('tok')).toBe('https://host.test/apps/qwb/#s/tok');
  });
});
