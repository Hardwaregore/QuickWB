/**
 * Saves the open board of a signed-in user to the server. DOM-free (unit-tested):
 * the caller reports changes with markDirty() and supplies capture().
 *
 * - Debounced: the first change starts a timer, so continuous work still saves
 *   regularly. At most one save is in flight.
 * - A save uploads the referenced assets the server does not have, PUTs the
 *   board, then uploads whatever the answer still reports missing. The server
 *   deletes unlisted assets, so `known` is cut down to the listed ids after
 *   every save: an undone deletion uploads its asset again.
 * - No answer / 5xx / 429: status 'retrying', exponential backoff.
 * - 401: status 'signedout', nothing is sent until resume().
 * - 409: the stored board is fetched. When, the camera apart, it is what the
 *   server held before (another device only panned or zoomed) or what an earlier
 *   attempt of ours sent whose answer got lost, its version and asset list are
 *   adopted and the save is sent again. Otherwise status 'conflict', nothing is
 *   sent any more (never overwrites). onlyViewChanged says whether there is
 *   anything of ours to lose (a stale tab that was only scrolled has not).
 * - After an attempt without an answer the server's state is unknown, so the
 *   next one sends even a board that looks like the last confirmed one (the
 *   change may have been undone meanwhile).
 * - 409 'shared': the board became shared elsewhere and is edited live now.
 *   Nothing is sent any more; onShared() is told (the page then opens it live,
 *   keeping what was changed here since `savedData`). The status stays
 *   'saving' meanwhile: the changes are not lost, they go another way.
 * - 404: 'gone' when verifyUser() confirms the same user is signed in, else
 *   'signedout' (another user's cookie sees this board as missing).
 * - 413: status 'toolarge'; tried again after the next change. Other errors:
 *   'failed', likewise.
 *
 * The object only exists for a board that was loaded successfully, so a failed
 * load can never be saved over.
 */
import { MAX_ASSET_BYTES, MAX_BOARD_BYTES, type BoardData, type BoardRecord, type BoardSaved } from '../../server/protocol';
import { defaultPrefs } from '../core/elements';
import { sanitizeDocument, sanitizeStyle } from '../core/serialize';
import type { Asset } from '../core/types';
import { ApiFailure, errorText, isTransient } from './api';
import { hashText } from './hash';

export type SyncStatus = 'saved' | 'saving' | 'retrying' | 'signedout' | 'conflict' | 'gone' | 'toolarge' | 'failed';

/** The board as it would be saved right now. */
export interface Capture {
  readonly data: BoardData;
  /** Every asset to keep on the server (see BoardSave.assetIds). */
  readonly assetIds: readonly string[];
  /** undefined for an asset this browser does not hold (its download failed). */
  asset(id: string): Asset | undefined;
}

export interface SyncApi {
  saveBoard(id: string, body: string): Promise<BoardSaved>;
  putAsset(boardId: string, assetId: string, asset: Asset): Promise<void>;
  getBoard(id: string): Promise<BoardRecord>;
}

export interface SyncOptions {
  readonly api: SyncApi;
  readonly boardId: string;
  /** Version of the loaded board. */
  readonly version: number;
  /** Ids of the assets the server has. */
  readonly known: Iterable<string>;
  readonly capture: () => Capture;
  /** True when the signed-in user is still the one who opened the board. */
  readonly verifyUser: () => Promise<boolean>;
  /** Debounce in ms (asked per change). */
  readonly delay?: () => number;
  readonly onStatus?: (status: SyncStatus, message: string) => void;
  /** The server already holds capture() as it is now (no save until something differs). */
  readonly clean?: boolean;
  /** A save was refused because the board is shared now (409 'shared'): it has to be opened live. */
  readonly onShared?: () => void;
}

export const SAVE_DELAY_MS = 800;
export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 30_000;
function fingerprint(dataJson: string, assetIds: readonly string[]): string {
  return `${dataJson}\n${[...assetIds].sort().join(',')}`;
}

/** A fingerprint without the camera: what throwing this view away would lose. */
function withoutCamera(print: string): string {
  // JSON.stringify writes no line breaks: the first one ends the data.
  const end = print.indexOf('\n');
  const data = JSON.parse(print.slice(0, end)) as { document?: object };
  return JSON.stringify({ ...data, document: { ...data.document, camera: undefined } }) + print.slice(end);
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const sortKeys = (_key: string, v: unknown): unknown =>
  isRec(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v;

/** Board data without its camera, keys sorted: equal strings differ in the view at most. */
function viewless(data: unknown): string | null {
  if (!isRec(data) || !isRec(data.document)) return null;
  return JSON.stringify({ ...data, document: { ...data.document, camera: undefined } }, sortKeys);
}

/**
 * What another client's save of this board may look like, the camera apart: as
 * sent, or as it comes out of loading it (the sanitisers fill in defaults).
 */
function contentHashes(dataJson: string): string[] {
  const data = JSON.parse(dataJson) as BoardData;
  const loaded = { ...data, document: sanitizeDocument(data.document), prefs: sanitizeStyle(data.prefs, defaultPrefs()) };
  return [data, loaded].flatMap((d) => {
    const text = viewless(d);
    return text === null ? [] : [hashText(text)];
  });
}

function tooBig(body: string): boolean {
  if (body.length * 3 <= MAX_BOARD_BYTES) return false;
  return new TextEncoder().encode(body).length > MAX_BOARD_BYTES;
}

export class BoardSync {
  private readonly opts: SyncOptions;
  private version: number;
  private known: Set<string>;
  /** Assets the server refused (413), by id. */
  private readonly rejected = new Map<string, string>();
  private assetSet = '';

  private revision = 0;
  private savedRevision = 0;
  /** What the server holds, when that is certain: an attempt that matches it is not sent. */
  private savedPrint: string | null = null;
  /** The last state this tab and the server agreed on; null when a change may be only here. */
  private base: string | null = null;
  /** The data (JSON) the server holds at `version`; null when that is not known. */
  private stored: string | null = null;
  /** contentHashes of every attempt without an answer since the last confirmed one. */
  private readonly uncertain = new Set<string>();

  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private failures = 0;
  private blocked: 'signedout' | 'conflict' | 'gone' | 'shared' | null = null;
  private problem: 'retrying' | 'toolarge' | 'failed' | null = null;
  private paused = false;
  private lastStatus: SyncStatus = 'saved';
  private detail = '';

  constructor(options: SyncOptions) {
    this.opts = options;
    this.version = options.version;
    this.known = new Set(options.known);
    if (options.clean) {
      const c = options.capture();
      this.stored = JSON.stringify(c.data);
      this.savedPrint = this.base = fingerprint(this.stored, c.assetIds);
    }
  }

  get status(): SyncStatus {
    if (this.blocked === 'shared') return 'saving';
    return this.blocked ?? this.problem ?? (this.unsaved ? 'saving' : 'saved');
  }

  /** True once a save answered that the board is shared now (see onShared). */
  get shared(): boolean {
    return this.blocked === 'shared';
  }

  /**
   * The board data the server last confirmed (null when nothing was saved or
   * loaded yet: an empty board). What this tab changed since is the difference
   * to it.
   */
  get savedData(): BoardData | null {
    return this.stored === null ? null : (JSON.parse(this.stored) as BoardData);
  }
  /** Why the status is not 'saved' / 'saving' ('' when there is nothing to say). */
  get message(): string {
    return this.detail;
  }
  /** True while there are changes the server has not confirmed. */
  get unsaved(): boolean {
    return this.revision > this.savedRevision;
  }

  /** True when the board differs from what was last loaded or saved by pan and zoom at most. */
  get onlyViewChanged(): boolean {
    if (this.base === null) return false;
    const c = this.opts.capture();
    return withoutCamera(fingerprint(JSON.stringify(c.data), c.assetIds)) === withoutCamera(this.base);
  }

  markDirty(): void {
    this.revision++;
    this.schedule();
    this.emit();
  }

  /** Save now. Resolves true when the server has everything. */
  async flush(): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      if (this.inflight) await this.inflight;
      if (!this.unsaved) return true;
      if (this.blocked || this.paused) return false;
      this.clearTimer();
      // An explicit save is worth another try at what a full quota refused.
      this.forgetQuota();
      await this.run();
      if (this.problem) return false;
    }
    return !this.unsaved;
  }

  /** Stop sending. Resolves when the request in flight (if any) is over. */
  pause(): Promise<void> {
    this.paused = true;
    this.clearTimer();
    return this.inflight ?? Promise.resolve();
  }

  /** After pause(), or after signing in again. A conflict stays. */
  resume(): void {
    this.paused = false;
    if (this.blocked === 'signedout') {
      this.blocked = null;
      this.detail = '';
    }
    if (this.problem === 'retrying') this.problem = null;
    this.failures = 0;
    this.clearTimer();
    this.emit();
    if (this.unsaved && !this.blocked) void this.run();
  }

  /** The session ended (noticed by another request). */
  signedOut(): void {
    if (this.blocked) return;
    this.blocked = 'signedout';
    this.clearTimer();
    this.emit();
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay = this.opts.delay?.() ?? SAVE_DELAY_MS): void {
    if (this.timer !== null || this.blocked || this.paused) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delay);
  }

  private run(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.blocked || this.paused || !this.unsaved) return Promise.resolve();
    const revision = this.revision;
    this.inflight = this.attempt(revision).then(() => {
      this.inflight = null;
      // Changes made while the request was out.
      if (this.revision > revision) this.schedule();
      this.emit();
    });
    return this.inflight;
  }

  private forgetQuota(): void {
    for (const [id, code] of this.rejected) if (code !== 'too_large') this.rejected.delete(id);
  }

  private async upload(capture: Capture, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      if (this.paused) return;
      if (this.known.has(id) || this.rejected.has(id)) continue;
      const asset = capture.asset(id);
      if (!asset) continue;
      if (asset.blob.size > MAX_ASSET_BYTES) {
        this.rejected.set(id, 'too_large');
        continue;
      }
      try {
        await this.opts.api.putAsset(this.opts.boardId, id, asset);
        this.known.add(id);
      } catch (err) {
        if (!(err instanceof ApiFailure) || err.status !== 413) throw err;
        this.rejected.set(id, err.code);
      }
    }
  }

  private succeed(revision: number, print: string): void {
    this.savedPrint = this.base = print;
    this.savedRevision = revision;
    this.problem = null;
    this.failures = 0;
    this.detail = '';
  }

  private async attempt(revision: number): Promise<void> {
    const { api, boardId } = this.opts;
    try {
      const capture = this.opts.capture();
      const assetIds = [...capture.assetIds];
      const dataJson = JSON.stringify(capture.data);
      const print = fingerprint(dataJson, assetIds);
      if (print === this.savedPrint) return this.succeed(revision, print);

      const assetSet = [...assetIds].sort().join(',');
      if (assetSet !== this.assetSet) {
        this.assetSet = assetSet;
        this.forgetQuota();
      }
      await this.upload(capture, assetIds);
      if (this.paused) return;

      const body = `{"version":${this.version},"data":${dataJson},"assetIds":${JSON.stringify(assetIds)}}`;
      if (tooBig(body)) {
        this.problem = 'toolarge';
        this.detail = 'The board is too large to save. Remove some content.';
        return;
      }
      let saved: BoardSaved;
      try {
        saved = await api.saveBoard(boardId, body);
      } catch (err) {
        if (isTransient(err)) this.lostAnswer(dataJson, print);
        if (err instanceof ApiFailure && err.status === 409 && err.code !== 'shared' && (await this.adoptStored())) return await this.attempt(revision);
        throw err;
      }
      this.version = saved.version;
      this.stored = dataJson;
      this.uncertain.clear();
      // Not agreed until the files it lists are there too.
      this.savedPrint = this.base = null;
      // Whatever was not listed is deleted on the server now, which makes room.
      const listed = new Set(assetIds);
      for (const id of this.known) {
        if (listed.has(id)) continue;
        this.known.delete(id);
        this.forgetQuota();
      }
      for (const id of saved.missingAssets) this.known.delete(id);
      await this.upload(capture, saved.missingAssets);
      if (this.paused) return;

      const refused = assetIds.find((id) => this.rejected.has(id) && !this.known.has(id));
      if (refused !== undefined) {
        this.problem = 'toolarge';
        this.detail =
          this.rejected.get(refused) === 'quota'
            ? 'Your account’s storage is full: a file on this board is not saved.'
            : 'A file on this board is too large to save.';
        return;
      }
      this.succeed(revision, print);
    } catch (err) {
      await this.fail(err);
    }
  }

  /** A save may or may not have reached the server. */
  private lostAnswer(dataJson: string, print: string): void {
    for (const hash of contentHashes(dataJson)) this.uncertain.add(hash);
    this.savedPrint = null;
    if (this.base !== null && withoutCamera(print) !== withoutCamera(this.base)) this.base = null;
  }

  /**
   * After a 409: may the stored board be saved over? Yes when the camera is all
   * that separates it from what the server held before or from an attempt of
   * ours. Then its version and asset list are adopted.
   */
  private async adoptStored(): Promise<boolean> {
    if (this.stored === null && this.uncertain.size === 0) return false;
    const record = await this.opts.api.getBoard(this.opts.boardId);
    // Only a board that moved can be worth another try (and a retry cannot loop).
    if (record.meta.version === this.version) return false;
    const found = viewless(record.data);
    if (found === null) return false;
    const hash = hashText(found);
    if (this.stored === null || !contentHashes(this.stored).includes(hash)) {
      if (!this.uncertain.has(hash)) return false;
      // The server holds a lost save of ours, not what was last agreed on.
      this.base = null;
    } else {
      // The content last agreed on. If a save of other content went unanswered,
      // it may have arrived and been undone elsewhere since (two writes or
      // more): saving again would bring it back. One write cannot be both.
      const agreed = contentHashes(this.stored);
      const unanswered = [...this.uncertain].some((h) => !agreed.includes(h));
      if (unanswered && record.meta.version !== this.version + 1) return false;
    }
    this.uncertain.clear();
    this.stored = JSON.stringify(record.data);
    this.savedPrint = null;
    this.version = record.meta.version;
    this.known = new Set(record.assets.map((a) => a.id));
    this.forgetQuota();
    return true;
  }

  private async fail(err: unknown): Promise<void> {
    this.detail = errorText(err);
    const status = err instanceof ApiFailure ? err.status : -1;
    if (status === 401) {
      this.blocked = 'signedout';
    } else if (status === 409 && err instanceof ApiFailure && err.code === 'shared') {
      this.blocked = 'shared';
      this.detail = '';
      this.clearTimer();
      // After this attempt has finished (the caller pauses and replaces this object).
      queueMicrotask(() => this.opts.onShared?.());
    } else if (status === 409) {
      this.blocked = 'conflict';
      this.detail = 'This board was changed somewhere else.';
    } else if (status === 404) {
      let same: boolean;
      try {
        same = await this.opts.verifyUser();
      } catch (probeError) {
        return this.retryLater(probeError);
      }
      this.blocked = same ? 'gone' : 'signedout';
      this.detail = same ? 'This board no longer exists on the server.' : 'You are no longer signed in to this account.';
    } else if (status === 413) {
      this.problem = 'toolarge';
    } else if (isTransient(err)) {
      this.retryLater(err);
    } else {
      console.error('Saving the board failed', err);
      this.problem = 'failed';
    }
  }

  private retryLater(err: unknown): void {
    this.problem = 'retrying';
    this.detail = errorText(err);
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** this.failures);
    this.failures++;
    this.clearTimer();
    this.schedule(delay);
  }

  private emit(): void {
    const status = this.status;
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    this.opts.onStatus?.(status, this.detail);
  }
}
