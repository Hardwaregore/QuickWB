/**
 * Wire contract of sharing and organizations (see protocol.ts for the conventions).
 *
 * BOARD SHARING. "manage" below = BoardMeta.access.manage.
 *
 *   GET    /api/boards/:id/sharing              -> BoardSharing            (manage; others get only `you`)
 *   POST   /api/boards/:id/members { username, role: ShareRole } -> BoardMember   (manage)
 *                                               404 'user_not_found', 409 'already_member',
 *                                               409 'not_ready' (that user has not signed in since sharing existed)
 *   PATCH  /api/boards/:id/members/:userId { role: ShareRole }   -> BoardMember   (manage)
 *   DELETE /api/boards/:id/members/:userId      -> 204   (manage: kick; anyone: themselves = leave)
 *   POST   /api/boards/:id/links   { role: ShareRole }           -> 201 BoardLink (manage)
 *   DELETE /api/boards/:id/links/:linkId[?members=keep] -> 204            (manage). Unless members=keep,
 *                                               the members whose role it gave (viaLink = linkId: they
 *                                               joined through it, or it raised them) are removed.
 *   PUT    /api/boards/:id/org     { orgId: string | null }      -> BoardMeta
 *                                               (the board's owner, who must be an active member allowed
 *                                               to create boards there; null takes it out again)
 *   PUT    /api/boards/:id/access/:userId { access: MemberAccess } -> 204  (manage, organization boards:
 *                                               that member's access to this one board; 'default' removes it)
 *
 * A kicked member or a deleted link loses access at once: open live
 * connections are closed with an 'access' event. Keys are not rotated.
 *
 * Every id inside a path is looked up under its parent (a link under its
 * board, a member under its organization, ...): one that belongs elsewhere is
 * 404 'not_found', like one that does not exist. A route about a board or an
 * organization the caller cannot open is 404 before anything else is checked.
 * Users who are not 'active' (pending, banned) are 'user_not_found' everywhere.
 *
 * SHARE LINKS. A link is LINK_URL_PREFIX + token appended to the app's URL
 * (`https://host/#s/<token>`): the token is in the fragment, so it is never
 * sent in a URL. The client sends it in LINK_HEADER.
 *
 *   GET    /api/share          (LINK_HEADER)    -> ShareInfo, 404 'not_found' for a dead link
 *                                               (this and join are what BoardLink.openedAt records)
 *   POST   /api/share/join     (LINK_HEADER + session) -> BoardMeta: the signed-in user becomes a member
 *                                               with the link's role (a member or owner keeps the higher one)
 *
 * With LINK_HEADER and no session these work for the link's board only, as a
 * guest: GET /api/boards/:id, GET and PUT /api/boards/:id/assets/:assetId
 * (PUT needs an 'editor' link; files count against the owner's storage) and
 * the live routes (protocol-live.ts). When a request carries both a session
 * that can open the board and a link, the session wins. Without a session, a
 * request whose LINK_HEADER names no link (deleted, or never made) is 404
 * 'not_found' on all of these, as on GET /api/share, never 401: the link is
 * gone, and there is nothing to sign in to. So is one whose link is deleted
 * while its body is read.
 *
 * ORGANIZATIONS. Roles: 'owner' (exactly one), 'admin', 'member'. "org admin"
 * below = owner or admin.
 *
 *   GET    /api/orgs                            -> { orgs: OrgSummary[] } (memberships and invitations)
 *   POST   /api/orgs           { name }         -> 201 OrgSummary (the caller is its owner)
 *   GET    /api/orgs/:id                        -> OrgDetail             (active members)
 *   PATCH  /api/orgs/:id       { name?, policy?: OrgPolicy } -> OrgDetail (org admin)
 *   DELETE /api/orgs/:id                        -> 204 (owner). Its boards go back to being their
 *                                               owners' personal boards; pooled keys are deleted.
 *   POST   /api/orgs/:id/members { username, role: 'admin' | 'member' } -> OrgMember (org admin;
 *                                               status 'invited' until they accept)
 *                                               404 'user_not_found', 409 'already_member', 409 'not_ready'
 *   POST   /api/orgs/:id/accept                 -> OrgSummary  (the invited user)
 *   POST   /api/orgs/:id/decline                -> 204         (the invited user)
 *   PATCH  /api/orgs/:id/members/:userId OrgMemberChange -> OrgMember (org admin; only the owner
 *                                               changes roles; role 'owner' hands the organization over;
 *                                               role 'member' also resets access to 'default' and ai to {}
 *                                               unless the same request sets them)
 *   DELETE /api/orgs/:id/members/:userId        -> 204 (org admin: kick; anyone: themselves = leave;
 *                                               409 'owner' for the owner). The boards that user owns
 *                                               leave the organization with them.
 *
 * Not a member (or only invited, where active is needed): 404 'not_found'.
 * A member without the right: 403 'forbidden'.
 *
 * ACCESS TO AN ORGANIZATION'S BOARDS for an active member, first match wins:
 *   1. the board's owner, and org admins: edit + manage
 *   2. PUT /api/boards/:id/access for that member
 *   3. OrgMember.access unless 'default'
 *   4. OrgPolicy.defaultAccess
 * 'none' = the organization gives them nothing on that board. Somebody who is
 * ALSO a direct member of the board (POST .../members) has the higher of the
 * two. While OrgPolicy.outsideSharing is off, links and direct members who are
 * not active members of the organization open nothing (they are kept, and
 * work again when it is turned back on), and POST /api/share/join is 403.
 *
 * When the owner of an organization is banned (OrgDetail.ownerBanned, told to
 * admins), any of its admins may make themselves owner (PATCH
 * .../members/<self> { role: 'owner' }). Deleting a
 * user hands their organization to its oldest admin, else its oldest active
 * member, else deletes it. A member who leaves or is removed takes their
 * boards and their pooled keys (protocol-ai.ts) out of the organization.
 */
import type { AiTool, BoardRole, PublicUser } from './protocol.ts';

/** Appended to the app URL: location.hash = LINK_URL_PREFIX + token. */
export const LINK_URL_PREFIX = '#s/';
export const ORG_NAME_MAX = 80;
export const MAX_BOARD_MEMBERS = 100;
export const MAX_BOARD_LINKS = 20;
export const MAX_ORG_MEMBERS = 500;
export const MAX_ORGS_PER_USER = 20;

export type ShareRole = 'editor' | 'viewer';

export interface BoardMember {
  readonly user: PublicUser;
  readonly role: ShareRole;
  /** ms since the epoch */
  readonly addedAt: number;
  /**
   * The id of the link their current role comes from (they joined through it, or it raised the role
   * they had), or null when they were invited by name. Deleting that link removes them (unless
   * members=keep); a manager changing their role does not change this.
   */
  readonly viaLink: string | null;
}

export interface BoardLink {
  readonly id: string;
  readonly role: ShareRole;
  /** base64url; put after LINK_URL_PREFIX. */
  readonly token: string;
  readonly createdAt: number;
  /**
   * When someone last opened the board through it, with or without an account and the people who
   * have the board anyway included (to the minute); 0 = not yet; null = not known, for a link made
   * before this was recorded and not opened since.
   */
  readonly openedAt: number | null;
}

/** An organization member's access to one board. */
export type MemberAccess = 'default' | 'none' | 'view' | 'edit';

export interface BoardSharing {
  /** The caller's own role (always present). */
  readonly you: BoardRole;
  readonly owner: PublicUser;
  readonly members: readonly BoardMember[];
  readonly links: readonly BoardLink[];
  /** Organization boards: per-member exceptions (PUT /api/boards/:id/access). */
  readonly overrides: readonly { readonly user: PublicUser; readonly access: MemberAccess }[];
  /** False when the board's organization forbids sharing outside it (members and links cannot be added). */
  readonly outsideSharing: boolean;
}

export interface ShareInfo {
  readonly boardId: string;
  readonly boardName: string;
  readonly role: ShareRole;
  readonly owner: PublicUser;
}

export type OrgRole = 'owner' | 'admin' | 'member';

export interface OrgPolicy {
  /** What a member may do with the organization's boards unless set otherwise. */
  readonly defaultAccess: 'none' | 'view' | 'edit';
  /** May plain members create boards in (and move their boards into) the organization? */
  readonly membersCreateBoards: boolean;
  /** May the organization's boards be shared with people outside it (members by name, links)? */
  readonly outsideSharing: boolean;
  /** AI tools on the organization's boards and with its pooled keys; a missing tool is on. */
  readonly ai: Readonly<Partial<Record<AiTool, boolean>>>;
}

export const DEFAULT_ORG_POLICY: OrgPolicy = {
  defaultAccess: 'edit',
  membersCreateBoards: true,
  outsideSharing: true,
  ai: {},
};

export interface OrgSummary {
  readonly id: string;
  readonly name: string;
  readonly role: OrgRole;
  readonly status: 'invited' | 'active';
  readonly members: number;
  /** Who invited the caller (for an invitation), else null. */
  readonly invitedBy: PublicUser | null;
}

export interface OrgMember {
  readonly user: PublicUser;
  readonly role: OrgRole;
  readonly status: 'invited' | 'active';
  /** Their access to every board of the organization; 'default' = OrgPolicy.defaultAccess. */
  readonly access: MemberAccess;
  /** Per-member AI switches that win over OrgPolicy.ai; a missing tool follows the policy. */
  readonly ai: Readonly<Partial<Record<AiTool, boolean>>>;
  readonly joinedAt: number;
}

export interface OrgMemberChange {
  readonly role?: OrgRole;
  readonly access?: MemberAccess;
  readonly ai?: Readonly<Partial<Record<AiTool, boolean>>>;
}

export interface OrgDetail {
  readonly org: OrgSummary;
  readonly policy: OrgPolicy;
  /**
   * Org admins see everyone including invitations; members see active members,
   * with every other member's access 'default' and ai {} (their own as set).
   */
  readonly members: readonly OrgMember[];
  /** The AI tools that are on for the caller in this organization. */
  readonly aiAllowed: readonly AiTool[];
  /**
   * The owner's account is banned (always false for a plain member): an admin
   * may then take the organization over (PATCH .../members/<self> { role: 'owner' }).
   */
  readonly ownerBanned: boolean;
}
