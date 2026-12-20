/**
 * The account page (#account): a page of its own, not a dialog. It has a
 * navigation and one section at a time: Profile, AI (the Solve settings),
 * Security, Organizations, Connections, Admin and the danger zone.
 *
 * This file only puts the parts together:
 *   page/shell.ts      the frame, the navigation, the address, unsaved changes
 *   page/kit.ts        what sections are built from
 *   sections/index.ts  the sections, one file each
 */
import './account.css';
import type { User } from '../../server/protocol';
import type { ToastKind } from '../app';
import type { ProfileHost } from './accountforms';
import type { Api } from './api';
import { mountShell } from './page/shell';
import { SECTIONS, type SessionFacts } from './sections/index';

export interface AccountPageOptions {
  readonly api: Api;
  readonly user: User;
  readonly session: SessionFacts;
  readonly host: ProfileHost;
  toast(message: string, kind?: ToastKind): void;
  /** Go back to where the page was opened from: `steps` history entries back. */
  back(steps: number): void;
  /** Resolves once the server has the latest Solve settings (or has given up). */
  settled(): Promise<boolean>;
}

export interface AccountPage {
  /** True when the page may be left; asks first when something is unsaved. */
  canLeave(): Promise<boolean>;
}

export function mountAccountPage(root: HTMLElement, opts: AccountPageOptions): AccountPage {
  return mountShell({ root, sections: SECTIONS, ...opts });
}
