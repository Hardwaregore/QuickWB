/**
 * The sections of the account page (#account/<id>), one file each. The page
 * shell (page/shell.ts) lists the visible ones in its navigation and mounts
 * the one the address names.
 *
 * To add a section: write `sections/<id>.ts` exporting an AccountSection, add
 * it to SECTIONS below, and build its content from page/kit.ts. A section owns
 * everything under its container until its cleanup runs; it never touches the
 * navigation or another section.
 */
import type { SessionInfo, User } from '../../../server/protocol';
import type { ToastKind } from '../../app';
import type { IconName } from '../../ui/icons';
import type { ProfileHost } from '../accountforms';
import type { Api } from '../api';
import type { ConfirmOptions } from '../page/kit';
import type { SectionGroup } from '../page/paths';
import { admin } from './admin';
import { ai } from './ai';
import { connections } from './connections';
import { danger } from './danger';
import { kitGallery } from './kit-gallery';
import { organizations } from './organizations';
import { profile } from './profile';
import { security } from './security';

export type { SectionGroup } from '../page/paths';

/** What the page knows about the server it talks to. */
export type SessionFacts = Pick<SessionInfo, 'signupAllowed' | 'signup' | 'features'>;

/** Everything a section may use. One per mounted section; `path` is fixed for its lifetime. */
export interface SectionContext {
  readonly api: Api;
  readonly session: SessionFacts;
  /** The signed-in user as last known (changes after setUser). */
  readonly user: User;
  /**
   * After a profile change: the server's answer. The navigation and every
   * onUser() listener show it at once.
   */
  setUser(user: User): void;
  /** Called after every setUser. Removed by itself when the section is left. */
  onUser(listener: (user: User) => void): void;
  /** The page's own operations: password, sign out, delete (accountforms.ts). */
  readonly host: ProfileHost;
  toast(message: string, kind?: ToastKind): void;
  /** kit.confirm: resolves true when the user confirmed. */
  confirm(options: ConfirmOptions): Promise<boolean>;
  /** Give every failed request to this first: true when it was dealt with (the session ended and the page is leaving). */
  failed(error: unknown): boolean;
  /** Resolves once the server has the latest Solve settings: true when they were stored. */
  settled(): Promise<boolean>;
  /**
   * Unsaved changes. A form that needs an explicit Save says so while it
   * differs from what is stored (`key` names the form); the page then asks
   * before the section, or the page, is left: with `ask` when given (for what
   * is not a form, such as a secret shown once), else "Discard your changes?".
   */
  dirty(key: string, unsaved: boolean, ask?: ConfirmOptions): void;
  /** Ask to drop unsaved changes (true at once when there are none). True = go ahead; the marks are cleared. */
  confirmDiscard(): Promise<boolean>;
  /** What follows the section in the address: #account/<id>/<path...>. [] for the section itself. */
  readonly path: readonly string[];
  /**
   * Put the section's own place into the address without remounting it (the
   * section has already changed what it shows: a tab). Parts are [A-Za-z0-9_-]+.
   */
  setPath(path: readonly string[], how?: 'push' | 'replace'): void;
  /** Go to a section, or to another page of this one (which mounts it again with the new path). */
  open(sectionId: string, path?: readonly string[]): void;
}

export interface AccountSection {
  /** The address: #account/<id>. Lower case, [a-z0-9-]. */
  readonly id: string;
  /** In the navigation. One or two words. */
  readonly label: string;
  readonly icon: IconName;
  /** Where in the navigation (page/paths.ts SECTION_GROUPS); default 'you'. */
  readonly group?: SectionGroup;
  /** Not in the navigation: opened only by its address, or by ctx.open(). */
  readonly unlisted?: boolean;
  /** Whether this user gets the section at all. Asked again after setUser(). */
  visible(ctx: SectionContext): boolean;
  /**
   * Build the section into the empty `container`, starting with a
   * sectionHeader(). May return a cleanup, run when the section is left.
   */
  mount(container: HTMLElement, ctx: SectionContext): void | (() => void);
}

/** Every section, in navigation order inside its group. */
export const SECTIONS: readonly AccountSection[] = [
  profile,
  ai,
  security,
  organizations,
  connections,
  admin,
  danger,
  // The kit's reference page (#account/kit), for people working on this code: development builds only, and not in the navigation.
  ...(import.meta.env.DEV ? [kitGallery] : []),
];
