/**
 * A person's picture: their profile picture when they have one, else their
 * initial on a colour derived from their id (so it is the same everywhere).
 * Used by the account page, the home page, share dialogs and live presence.
 */
import './avatar.css';
import { h } from './dom';

export interface AvatarUser {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  /** Version of the profile picture; 0 = none. */
  readonly avatar: number;
}

export interface AvatarOptions {
  /** CSS px (default 32). */
  readonly size?: number;
  /** Where the picture is (api.avatarUrl(user)); null / absent = show the initial. */
  readonly url?: string | null;
  /** Ring colour (live presence), e.g. '#3b82f6'. */
  readonly ring?: string;
  /** The person's name is written right beside it: hide the picture from screen readers. */
  readonly decorative?: boolean;
}

/** What to call someone: their display name, else their username. */
export function displayNameOf(user: Pick<AvatarUser, 'username' | 'displayName'>): string {
  return user.displayName.trim() || user.username;
}

const HUES = [4, 28, 48, 95, 150, 175, 200, 220, 255, 285, 320, 345];

/** A stable hue for an id. */
export function avatarHue(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return HUES[Math.abs(hash) % HUES.length]!;
}

export function initialOf(name: string): string {
  const first = Array.from(name.trim())[0] ?? '?';
  return first.toLocaleUpperCase();
}

export function avatar(user: AvatarUser, options: AvatarOptions = {}): HTMLElement {
  const size = options.size ?? 32;
  const name = displayNameOf(user);
  const hue = avatarHue(user.id || user.username);
  // Yellows and yellow-greens are light for their lightness: darker, so the white initial stays readable.
  const dim = hue >= 40 && hue <= 110 ? 1 : 0;
  const el = h('span', {
    class: 'qwb-avatar',
    style: `--avatar-size:${size}px;--avatar-hue:${hue};--avatar-dim:${dim}${options.ring ? `;--avatar-ring:${options.ring}` : ''}`,
  });
  if (options.decorative) el.setAttribute('aria-hidden', 'true');
  else {
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', name);
    el.title = name;
  }
  if (options.ring) el.classList.add('has-ring');
  const letter = h('span', { class: 'qwb-avatar-initial', 'aria-hidden': 'true', text: initialOf(name) });
  el.append(letter);
  if (options.url && user.avatar > 0) {
    const img = h('img', { class: 'qwb-avatar-img', alt: '', decoding: 'async', loading: 'lazy', draggable: 'false' });
    // A picture that fails to load leaves the initial showing.
    img.addEventListener('error', () => img.remove());
    img.src = options.url;
    el.append(img);
  }
  return el;
}
