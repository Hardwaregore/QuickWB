/**
 * The MCP tools about boards as a whole (shared parts: mcp-kit.ts):
 * list_boards, create_board, rename_board, delete_board and share_board.
 *
 * They call the same functions as the app's own routes (boards.ts newBoard /
 * renameTo / removeBoard, sharing.ts), so every rule of the app holds here
 * too: only a board's manager renames, deletes or shares it, an organization
 * decides who may add boards and whether they may be shared outside it.
 * delete_board and share_board are refused unless the token was made with
 * full access (protocol-mcp.ts MCP_FULL_TOOLS; mcp-tools.ts guarded).
 */
import { listBoards, orgPolicy, toMeta } from './access.ts';
import { boardName, newBoard, removeBoard, renameTo } from './boards.ts';
import { HttpError } from './http.ts';
import {
  additive,
  argsOnly,
  asToolError,
  boardId,
  boardIdOf,
  boardInfo,
  boardOut,
  changing,
  flag,
  openFor,
  output,
  plural,
  readOnly,
  ToolError,
  type ToolContext,
  type ToolDefinition,
} from './mcp-kit.ts';
import { undoLog } from './mcp-undo.ts';
import { orgsOf } from './orgs.ts';
import { BOARD_NAME_MAX } from './protocol.ts';
import { LINK_URL_PREFIX, type BoardSharing } from './protocol-sharing.ts';
import { dropLink, dropMember, inviteMember, newLink, setMemberRole, sharingOf } from './sharing.ts';

/** A board name argument, as the app stores one. */
function nameArg(value: unknown, what = 'name'): string {
  try {
    return boardName(value);
  } catch (err) {
    if (err instanceof HttpError) {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      if (trimmed.length === 0 || trimmed.length > BOARD_NAME_MAX) throw new ToolError(`${what} must be 1 to ${BOARD_NAME_MAX} characters.`);
      throw new ToolError(`${what} has characters that cannot be used (line breaks, control or text-direction characters).`);
    }
    throw err;
  }
}

interface OrgChoice {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly canAddBoards: boolean;
}

/** The organizations the caller is an active member of. */
function organizations(tc: ToolContext): OrgChoice[] {
  return orgsOf(tc.ctx, tc.user)
    .filter((org) => org.status === 'active')
    .map((org) => ({
      id: org.id,
      name: org.name,
      role: org.role,
      canAddBoards: org.role !== 'member' || (orgPolicy(tc.ctx, org.id)?.membersCreateBoards ?? false),
    }));
}

const orgOut = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', enum: ['owner', 'admin', 'member'] },
    canAddBoards: { type: 'boolean', description: 'Whether you may create boards in it (create_board with organization).' },
  },
  required: ['id', 'name', 'role', 'canAddBoards'],
};

const listBoardsTool: ToolDefinition = {
  name: 'list_boards',
  title: 'List boards',
  description:
    'Lists every QuickWB board you can open: your own, boards shared with you and your organizations\' boards, most recently changed first. ' +
    'Use the id of a board with the other tools. Also lists the organizations you belong to (create_board can make a board in one).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { boards: { type: 'array', items: boardOut }, organizations: { type: 'array', items: orgOut } },
    required: ['boards', 'organizations'],
  },
  annotations: readOnly,
  async run(tc, args) {
    argsOnly(args, []);
    const boards = listBoards(tc.ctx, tc.user).map((access) => boardInfo(tc, access));
    const orgs = organizations(tc);
    const summary = boards.length === 0 ? 'No boards yet. create_board makes one.' : `${plural(boards.length, 'board')}.`;
    return output(summary, { boards, organizations: orgs });
  },
};

const createBoardTool: ToolDefinition = {
  name: 'create_board',
  title: 'Create a board',
  description:
    'Makes a new, empty board and returns its id: a personal board, or with organization a board of that organization (its members get the access the organization gives them). ' +
    'Needs a token with write access.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: BOARD_NAME_MAX, description: 'The board\'s name as people will see it.' },
      organization: { type: 'string', description: 'The id or the name of one of your organizations (list_boards shows them). Absent: a personal board.' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  outputSchema: boardOut,
  annotations: additive,
  async run(tc, args) {
    argsOnly(args, ['name', 'organization']);
    const name = nameArg(args['name']);
    let orgId: string | null = null;
    if (args['organization'] !== undefined) {
      const wanted = args['organization'];
      if (typeof wanted !== 'string' || wanted.trim() === '') throw new ToolError('organization must be the id or the name of one of your organizations.');
      const orgs = organizations(tc);
      const key = wanted.trim().toLowerCase();
      const found = orgs.filter((org) => org.id === wanted.trim());
      const byName = found.length > 0 ? found : orgs.filter((org) => org.name.trim().toLowerCase() === key);
      if (byName.length === 0) {
        const have = orgs.length === 0 ? 'You are in no organization.' : `Yours: ${orgs.map((org) => `"${org.name}" (${org.id})`).join(', ')}.`;
        throw new ToolError(`You are in no organization "${wanted.slice(0, 80)}". ${have}`);
      }
      if (byName.length > 1) throw new ToolError(`Several of your organizations are named "${wanted.slice(0, 80)}": give the id (${byName.map((org) => org.id).join(', ')}).`);
      orgId = byName[0]!.id;
    }
    let info: Record<string, unknown>;
    try {
      info = boardInfo(tc, newBoard(tc.ctx, tc.user, name, orgId));
    } catch (err) {
      asToolError(err);
    }
    return output(`Created board "${name}" (${info['id'] as string})${orgId ? ` in ${info['organization'] as string}` : ''}.`, info);
  },
};

const renameBoardTool: ToolDefinition = {
  name: 'rename_board',
  title: 'Rename a board',
  description: 'Gives a board a new name. Only for a board you manage (your own, or an organization board you administer). People who have it open see the new name at once.',
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, name: { type: 'string', minLength: 1, maxLength: BOARD_NAME_MAX, description: 'The new name.' } },
    required: ['board_id', 'name'],
    additionalProperties: false,
  },
  outputSchema: boardOut,
  annotations: changing,
  async run(tc, args) {
    argsOnly(args, ['board_id', 'name']);
    const id = boardIdOf(args);
    const name = nameArg(args['name']);
    const access = await openFor(tc, id, 'manage');
    const before = toMeta(tc.ctx, access).name;
    try {
      renameTo(tc.ctx, access, name);
    } catch (err) {
      asToolError(err, id);
    }
    const info = boardInfo(tc, await openFor(tc, id, 'view'));
    return output(`Renamed "${before}" to "${name}".`, info);
  },
};

const deleteBoardTool: ToolDefinition = {
  name: 'delete_board',
  title: 'Delete a board',
  description:
    'Deletes a board for good, with everything on it and every file it holds, for everyone it is shared with. THIS CANNOT BE UNDONE (undo does not bring a board back). ' +
    'Only for a board you manage, and only with a token made with full access. confirm_name must be the board\'s exact current name. ' +
    'Do this only when the person asked for this very board to be deleted.',
  inputSchema: {
    type: 'object',
    properties: { board_id: boardId, confirm_name: { type: 'string', description: 'The board\'s current name, exactly, to confirm that this is the board meant.' } },
    required: ['board_id', 'confirm_name'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { deleted: { type: 'string' }, name: { type: 'string' } }, required: ['deleted', 'name'] },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'confirm_name']);
    const id = boardIdOf(args);
    const access = await openFor(tc, id, 'manage');
    const name = toMeta(tc.ctx, access).name;
    if (args['confirm_name'] !== name) {
      throw new ToolError(`confirm_name does not match: board ${id} is named "${name}". Pass that exact name to delete it; nothing was deleted.`);
    }
    try {
      removeBoard(tc.ctx, access);
    } catch (err) {
      asToolError(err, id);
    }
    undoLog(tc.ctx).forget(id);
    return output(`Deleted the board "${name}" (${id}) for good.`, { deleted: id, name });
  },
};

// ---------------------------------------------------------------- share_board

const SHARE_ACTIONS = ['show', 'invite', 'set_role', 'remove_member', 'create_link', 'remove_link'] as const;
type ShareAction = (typeof SHARE_ACTIONS)[number];

const linkUrl = (tc: ToolContext, token: string): string => `${tc.origin}/${LINK_URL_PREFIX}${token}`;

function sharingData(tc: ToolContext, id: string, sharing: BoardSharing): Record<string, unknown> {
  return {
    board: id,
    owner: sharing.owner.username,
    outsideSharing: sharing.outsideSharing,
    members: sharing.members.map((m) => ({
      username: m.user.username,
      ...(m.user.displayName ? { displayName: m.user.displayName } : {}),
      role: m.role,
      ...(m.viaLink ? { viaLink: m.viaLink } : {}),
    })),
    links: sharing.links.map((l) => ({ id: l.id, role: l.role, url: linkUrl(tc, l.token), createdAt: new Date(l.createdAt).toISOString() })),
  };
}

const shareBoardTool: ToolDefinition = {
  name: 'share_board',
  title: 'Share a board',
  description:
    'Shows or changes who has a board. Only for a board you manage, and only with a token made with full access. action: ' +
    '"show" (members and share links); "invite" (username, role: that QuickWB user becomes a member); "set_role" (username, role); "remove_member" (username); ' +
    '"create_link" (role: makes a link that lets ANYONE who has it open the board with that role; returned as url); ' +
    '"remove_link" (link_id; the people who joined through it are removed too unless keep_members is true). ' +
    'role is "viewer" (can look) or "editor" (can change). Always returns the sharing as it is afterwards. Share only with people the board\'s owner named.',
  inputSchema: {
    type: 'object',
    properties: {
      board_id: boardId,
      action: { type: 'string', enum: SHARE_ACTIONS },
      username: { type: 'string', description: 'invite, set_role, remove_member: the person\'s QuickWB username.' },
      role: { type: 'string', enum: ['viewer', 'editor'], description: 'invite, set_role, create_link.' },
      link_id: { type: 'string', description: 'remove_link: the link\'s id (from "show").' },
      keep_members: { type: 'boolean', description: 'remove_link: keep the people who joined through the link as members. Default false.' },
    },
    required: ['board_id', 'action'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      board: { type: 'string' },
      owner: { type: 'string', description: 'Username of the owner.' },
      outsideSharing: { type: 'boolean', description: 'False when the board\'s organization forbids sharing outside it.' },
      members: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            username: { type: 'string' },
            displayName: { type: 'string' },
            role: { type: 'string', enum: ['viewer', 'editor'] },
            viaLink: { type: 'string', description: 'The id of the link their role comes from.' },
          },
          required: ['username', 'role'],
        },
      },
      links: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, role: { type: 'string', enum: ['viewer', 'editor'] }, url: { type: 'string' }, createdAt: { type: 'string' } },
          required: ['id', 'role', 'url', 'createdAt'],
        },
      },
      link: { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string' }, url: { type: 'string' } }, description: 'create_link: the new link.' },
    },
    required: ['board', 'owner', 'outsideSharing', 'members', 'links'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(tc, args) {
    argsOnly(args, ['board_id', 'action', 'username', 'role', 'link_id', 'keep_members']);
    const id = boardIdOf(args);
    const action = args['action'];
    if (typeof action !== 'string' || !(SHARE_ACTIONS as readonly string[]).includes(action)) throw new ToolError(`action must be one of: ${SHARE_ACTIONS.join(', ')}.`);
    const takes: Readonly<Record<ShareAction, readonly string[]>> = {
      show: [],
      invite: ['username', 'role'],
      set_role: ['username', 'role'],
      remove_member: ['username'],
      create_link: ['role'],
      remove_link: ['link_id', 'keep_members'],
    };
    const allowed = takes[action as ShareAction];
    for (const key of ['username', 'role', 'link_id', 'keep_members']) {
      if (args[key] !== undefined && !allowed.includes(key)) throw new ToolError(`"${action}" does not take ${key}.`);
    }
    const need = (key: string): string => {
      const v = args[key];
      if (typeof v !== 'string' || v.trim() === '') throw new ToolError(`"${action}" needs ${key}.`);
      return v.trim();
    };
    const role = (): string => {
      const v = need('role');
      if (v !== 'viewer' && v !== 'editor') throw new ToolError('role must be "viewer" or "editor".');
      return v;
    };
    const { ctx, user } = tc;
    await openFor(tc, id, 'manage');
    /** The member with that username (set_role, remove_member). */
    const memberId = (username: string): string => {
      const name = username.replace(/^@/, '').toLowerCase();
      const found = sharingOf(ctx, user, id).members.find((m) => m.user.username.toLowerCase() === name);
      if (!found) throw new ToolError(`"${username.slice(0, 64)}" is not a member of this board. "show" lists its members.`);
      return found.user.id;
    };
    let summary = '';
    let link: Record<string, unknown> | null = null;
    try {
      switch (action as ShareAction) {
        case 'show':
          break;
        case 'invite': {
          const username = need('username').replace(/^@/, '');
          const member = await inviteMember(ctx, user, id, username, role(), tc.address || 'mcp');
          summary = `${member.user.username} is now ${member.role === 'editor' ? 'an editor' : 'a viewer'} of the board.`;
          break;
        }
        case 'set_role': {
          const username = need('username');
          const wanted = role();
          const member = setMemberRole(ctx, user, id, memberId(username), wanted);
          summary = `${member.user.username} is now ${member.role === 'editor' ? 'an editor' : 'a viewer'}.`;
          break;
        }
        case 'remove_member': {
          const username = need('username');
          dropMember(ctx, user, id, memberId(username));
          summary = `Removed ${username.replace(/^@/, '')} from the board.`;
          break;
        }
        case 'create_link': {
          const made = await newLink(ctx, user, id, role());
          link = { id: made.id, role: made.role, url: linkUrl(tc, made.token) };
          summary = `Made a link that lets anyone who has it ${made.role === 'editor' ? 'edit' : 'view'} the board: ${link['url'] as string}`;
          break;
        }
        case 'remove_link': {
          const linkId = need('link_id');
          const keep = flag(args['keep_members'], 'keep_members', false);
          if (!sharingOf(ctx, user, id).links.some((l) => l.id === linkId)) throw new ToolError(`This board has no link "${linkId.slice(0, 64)}". "show" lists its links.`);
          dropLink(ctx, user, id, linkId, keep);
          summary = keep ? 'Removed the link; the people who joined through it stay.' : 'Removed the link and the people who joined through it.';
          break;
        }
      }
    } catch (err) {
      if (err instanceof HttpError && err.code === 'user_not_found') throw new ToolError('There is nobody with that username on this server.');
      asToolError(err, id);
    }
    let sharing: BoardSharing;
    try {
      sharing = sharingOf(ctx, user, id);
    } catch (err) {
      asToolError(err, id);
    }
    const data = sharingData(tc, id, sharing);
    if (link) data['link'] = link;
    const state = `${plural(sharing.members.length, 'member')}, ${plural(sharing.links.length, 'link')}.`;
    return output(summary ? `${summary} Now: ${state}` : `Shared with ${state}`, data);
  },
};

export const BOARD_TOOLS: readonly ToolDefinition[] = [listBoardsTool, createBoardTool, renameBoardTool, deleteBoardTool, shareBoardTool];
