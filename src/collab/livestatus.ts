/**
 * The decisions of a shared board's page, apart from the page (DOM-free,
 * unit-tested; liveboard.ts and account/signedin.ts wire them up):
 *  - which engine opens a board: LiveSync for a board whose record has `live`,
 *    else the whole-board saver (BoardSync);
 *  - what the status pill at the top left says for the live engine's status;
 *  - what a fresh read of the board's record changes (role, name, AI tools);
 *  - the record a new LiveSync starts from when the page already holds work
 *    the room has not seen (a board that became shared while open, a role
 *    change): the last state both sides agreed on, with a live position that
 *    matches no room, so the engine's first connection merges three ways.
 */
import type { AiTool, BoardData, BoardRecord, BoardRole } from '../../server/protocol';
import { ApiFailure } from '../account/api-wire';
import type { StatusView } from '../account/chrome';
import type { SyncStatus } from '../account/sync';
import type { BoardAccessMode } from '../core/types';

/** How a board is kept in step with the server. */
export type BoardEngine = 'live' | 'private';

/** A record with `live` is shared (members, links, an organization, a write access token): it is edited live. */
export function engineFor(record: Pick<BoardRecord, 'live'>): BoardEngine {
  return record.live ? 'live' : 'private';
}

/** May this person change the board? Viewers may only look. */
export function canEditRole(role: BoardRole): boolean {
  return role !== 'viewer';
}

/** The store's access mode for a board opened with `engine` by someone with `role`. */
export function accessMode(engine: BoardEngine, role: BoardRole): BoardAccessMode {
  if (engine === 'private') return 'edit';
  return canEditRole(role) ? 'live' : 'view';
}

/** A whole-board save answered "this board is shared now": open it live instead. */
export function isSharedConflict(err: unknown): boolean {
  return err instanceof ApiFailure && err.status === 409 && err.code === 'shared';
}

/** The live engine as the pill needs it. */
export interface LiveState {
  readonly status: SyncStatus;
  readonly message: string;
  /** False for a viewer (or an editor who was just made one). */
  readonly mayEdit: boolean;
  /** Changes the room has not stored. */
  readonly unsaved: boolean;
}

export const VIEW_ONLY_TEXT = 'View only';
export const VIEW_ONLY_MESSAGE = 'You can look at this board, but not change it.';

/** Matches errorText's sentence for a request that got no answer. */
const OFFLINE = /cannot reach|no connection|offline|network/i;

/**
 * The pill for a live board. "Saved" only when the engine says the room
 * stored everything; a viewer sees "View only" in place of a save status.
 */
export function liveStatusView(s: LiveState): StatusView {
  const { status, message } = s;
  switch (status) {
    case 'signedout':
      return { status, tone: 'problem', text: 'Signed out', message: message || 'Your session has ended. Sign in again.' };
    case 'gone':
      return { status, tone: 'problem', text: 'No access', message: message || 'You no longer have access to this board.' };
    case 'toolarge':
      return { status, tone: 'problem', text: 'Too large', message };
    case 'failed':
      return { status, tone: 'problem', text: 'Not saved', message };
    case 'conflict':
      // LiveSync never reports it; kept total.
      return { status, tone: 'problem', text: 'Conflict', message };
    case 'retrying':
      if (s.unsaved) {
        const offline = OFFLINE.test(message);
        return { status, tone: 'problem', text: offline ? 'Offline, retrying' : 'Not saved, retrying', message };
      }
      return { status, tone: 'busy', text: 'Reconnecting…', message: message || 'The live connection was lost. Reconnecting.' };
    case 'saving':
      return { status, tone: 'busy', text: 'Saving…', message: '' };
    case 'saved':
      if (!s.mayEdit) return { status: 'readonly', tone: 'ok', text: VIEW_ONLY_TEXT, message: VIEW_ONLY_MESSAGE };
      return { status, tone: 'ok', text: 'Saved', message: 'Everyone on this board sees your changes.' };
  }
}

/** What a fresh read of the record means for the open page. */
export interface RecordChange {
  /** 'view' / 'edit': the role changed that way; null: no change. */
  readonly role: 'view' | 'edit' | null;
  /** The new name, or null when it is the same. */
  readonly name: string | null;
  /** The AI tools turned off, when they changed; else null. */
  readonly aiOff: readonly AiTool[] | null;
  /** The board is now edited live (it was saved whole until now). */
  readonly becameLive: boolean;
}

function sameTools(a: readonly AiTool[], b: readonly AiTool[]): boolean {
  return a.length === b.length && a.every((t) => b.includes(t));
}

export function recordChange(
  before: { readonly engine: BoardEngine; readonly canEdit: boolean; readonly name: string; readonly aiOff: readonly AiTool[] },
  record: BoardRecord,
): RecordChange {
  const canEdit = canEditRole(record.meta.access.role);
  return {
    role: canEdit === before.canEdit ? null : canEdit ? 'edit' : 'view',
    name: record.meta.name === before.name ? null : record.meta.name,
    aiOff: sameTools(before.aiOff, record.aiOff) ? null : record.aiOff,
    becameLive: before.engine === 'private' && engineFor(record) === 'live',
  };
}

/** The toast for a role change. */
export function roleChangeText(role: 'view' | 'edit'): string {
  return role === 'view' ? 'You can only view this board now.' : 'You can edit this board now.';
}

/** Never an epoch a room makes, so the engine always starts with a merge. */
export const MERGE_EPOCH = '';

/**
 * The record to start a LiveSync from when the page holds changes the room
 * may not have: `fresh` (for its assets, access and name) with `base` as its
 * data (the last state this page and the server agreed on) and a live position
 * no room has. The engine's first connection then reloads the board and merges
 * three ways (base / the room's board / what is on screen), so nothing made
 * here since `base` is lost and nothing of anyone else's is undone.
 */
export function mergeStart(fresh: BoardRecord, base: BoardData | null): BoardRecord {
  return { ...fresh, data: base, live: { epoch: MERGE_EPOCH, seq: 0 } };
}

/** The board as the page shows it now, as BoardData (for mergeStart's base). */
export function dataOf(elements: readonly unknown[]): BoardData {
  return { document: { elements }, prefs: null, theme: null };
}

/**
 * The type of a downloaded file, from its first bytes (a room reports only ids;
 * the elements of other people may reference files this page never listed).
 */
export function sniffMime(head: Uint8Array): string {
  const starts = (...bytes: number[]): boolean => bytes.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'image/webp';
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'application/pdf';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  let text = '';
  for (let i = 0; i < Math.min(head.length, 256); i++) text += String.fromCharCode(head[i]);
  // One group from the first "<!--" to the last "-->": repeated for each comment, it would try every way to divide a row
  // of comments, twice as many with each one more.
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*-->\s*)?<svg[\s>]/i.test(text)) return 'image/svg+xml';
  return 'application/octet-stream';
}

/** Throttles a repeated message (the view-only note on every refused change). */
export function throttle(ms: number, now: () => number = Date.now): () => boolean {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < ms) return false;
    last = t;
    return true;
  };
}
