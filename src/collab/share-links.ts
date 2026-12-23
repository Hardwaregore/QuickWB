/**
 * The Links part of the Share dialog: the board's share links ("Anyone with
 * the link can edit / view"), each with Copy link, how many people joined
 * through it and Delete (asking whether those people keep their access), and
 * making a new one with a role.
 *
 * Copying confirms in place ("Copied"); where the browser has no clipboard
 * (plain http) the address is shown selected in a field to copy by hand.
 */
import type { BoardLink, ShareRole } from '../../server/protocol-sharing';
import { h, isMac } from '../ui/dom';
import { icon } from '../ui/icons';
import { iconButton } from '../ui/widgets';
import { badge, button, select, setBusy, setButtonLabel, textInput } from '../account/page/kit';
import { formatAgo } from '../account/page/format';
import {
  joinedText,
  joinedThrough,
  linksNote,
  linkTitle,
  people,
  ROLE_OPTIONS,
  shareErrorText,
  sortLinks,
  withLink,
  withoutLink,
  isStale,
} from './share-logic';
import type { ShareModel } from './share-model';
import { ask, copyToClipboard, focusAfterRemoval, linkMark, quiet, section, shareId, syncRows } from './share-ui';

interface LinkRow {
  readonly el: HTMLElement;
  readonly copy: HTMLButtonElement;
  readonly remove: HTMLButtonElement;
  readonly detail: HTMLElement;
  readonly manual: HTMLElement;
}

export function linksSection(model: ShareModel): HTMLElement {
  const part = section('links', 'Links');
  const note = quiet('', 'sharedlg-links-note');
  const outside = quiet('', 'sharedlg-unavailable');
  const list = h('ul', { class: 'sharedlg-list sharedlg-links-list', 'aria-label': 'Share links' });
  const empty = quiet('No links yet. A link lets anyone who has it open the board, with or without an account.', 'sharedlg-empty');
  const role = select<ShareRole>({ options: ROLE_OPTIONS, value: 'viewer', name: 'sharedlg-link-role' });
  role.el.classList.add('sharedlg-role-select');
  role.input.setAttribute('aria-label', 'What people with the new link can do');
  const create = button({ label: 'Create link', icon: 'plus' });
  create.classList.add('sharedlg-create-link');
  const createRow = h('div', { class: 'sharedlg-create' }, role.el, create);
  part.body.append(note, outside, list, empty, createRow);
  const rows = new Map<string, LinkRow>();

  const linkOf = (id: string): BoardLink | undefined => model.state.sharing.links.find((l) => l.id === id);

  const makeRow = (linkId: string): LinkRow => {
    const copy = button({ label: 'Copy link', icon: 'copy', small: true });
    copy.classList.add('sharedlg-copy');
    const remove = iconButton({ icon: 'trash', label: 'Delete link', tipPos: 'left', className: 'sharedlg-remove sharedlg-delete-link' });
    const title = h('span', { class: 'sharedlg-link-title' });
    const detail = h('span', { class: 'sharedlg-row-sub' });
    const said = h('span', { class: 'sharedlg-sr', role: 'status', 'aria-live': 'polite' });
    const manual = h('div', { class: 'sharedlg-manual', hidden: true });
    const mark = h('span', { class: 'sharedlg-mark-slot' });
    const el = h(
      'li',
      { class: 'sharedlg-row sharedlg-link-row', dataset: { linkId } },
      h('div', { class: 'sharedlg-row-main' }, mark, h('span', { class: 'sharedlg-row-text' }, title, detail)),
      h('div', { class: 'sharedlg-row-end' }, copy, remove),
      manual,
      said,
    );
    let timer: number | undefined;
    copy.addEventListener('click', () => {
      const link = linkOf(linkId);
      if (!link) return;
      const url = model.api.sharing.linkUrl(link.token);
      void copyToClipboard(url).then((ok) => {
        window.clearTimeout(timer);
        if (ok) {
          manual.hidden = true;
          copy.classList.add('done');
          setButtonLabel(copy, 'Copied');
          copy.querySelector('svg.icon')?.replaceWith(icon('check', 18));
          said.textContent = 'Link copied.';
          timer = window.setTimeout(() => {
            copy.classList.remove('done');
            setButtonLabel(copy, 'Copy link');
            copy.querySelector('svg.icon')?.replaceWith(icon('copy', 18));
            said.textContent = '';
          }, 2000);
          return;
        }
        // No clipboard here: the address, selected, to copy by hand.
        const id = shareId('manual');
        const field = textInput({ readonly: 'readonly', class: 'sharedlg-manual-input', id, 'aria-label': 'Link to copy' });
        field.value = url;
        field.addEventListener('focus', () => field.select());
        manual.replaceChildren(
          field,
          h('p', { class: 'sharedlg-note', text: `This browser cannot copy here. The link is selected: copy it with ${isMac() ? '⌘C' : 'Ctrl+C'}.` }),
        );
        manual.hidden = false;
        field.focus({ preventScroll: true });
        field.select();
      });
    });
    remove.addEventListener('click', () => void deleteLink(linkId, row));
    const row: LinkRow = { el, copy, remove, detail, manual };
    // The title and mark depend on the role only, which a link never changes.
    const link = linkOf(linkId);
    if (link) {
      title.textContent = linkTitle(link.role);
      mark.replaceChildren(linkMark(link.role));
      copy.setAttribute('aria-label', `Copy link: ${linkTitle(link.role).toLowerCase()}`);
      remove.setAttribute('aria-label', `Delete link: ${linkTitle(link.role).toLowerCase()}`);
    }
    return row;
  };

  const updateRow = (row: LinkRow, linkId: string): void => {
    const link = linkOf(linkId);
    if (!link) return;
    const joined = joinedThrough(model.state.sharing, linkId);
    const made = link.createdAt > 0 ? formatAgo(link.createdAt, Date.now()) : '';
    row.detail.textContent = made ? `${joinedText(joined)} · Made ${made}` : joinedText(joined);
    const paused = !model.state.sharing.outsideSharing;
    row.el.classList.toggle('paused', paused);
    const existing = row.el.querySelector('.sharedlg-link-paused');
    if (paused && !existing) {
      const b = badge('Paused', 'danger');
      b.classList.add('sharedlg-link-paused');
      row.el.querySelector('.sharedlg-row-text')?.append(b);
    } else if (!paused) existing?.remove();
  };

  async function deleteLink(linkId: string, row: LinkRow): Promise<void> {
    const link = linkOf(linkId);
    if (!link) return;
    const joined = joinedThrough(model.state.sharing, linkId);
    const groupName = shareId('keep');
    const radios = joined > 0
      ? [
          radio(groupName, 'remove', `Remove the ${people(joined)} who joined through it`, true),
          radio(groupName, 'keep', `Let ${joined === 1 ? 'them' : 'them all'} keep their access`, false),
        ]
      : [];
    const choice =
      joined > 0
        ? [h('fieldset', { class: 'sharedlg-choice' }, h('legend', { class: 'sharedlg-choice-legend', text: `${people(joined)} joined through this link` }), ...radios.map((r) => r.el))]
        : [];
    const ok = await ask(model.host, {
      title: 'Delete this link?',
      message: 'It stops working at once, also for anyone who has the board open through it.',
      confirmLabel: 'Delete link',
      danger: true,
      content: choice,
    });
    if (!ok) return;
    const keepMembers = radios.some((r) => r.value === 'keep' && r.input.checked);
    row.copy.disabled = true;
    row.remove.disabled = true;
    try {
      await model.api.sharing.deleteLink(model.boardId, linkId, { keepMembers });
      const refocus = focusAfterRemoval(row.el, '.sharedlg-copy', create);
      model.set({ sharing: withoutLink(model.state.sharing, linkId, keepMembers) });
      refocus();
      model.say(joined > 0 && !keepMembers ? `Link deleted, and the ${people(joined)} who joined through it no longer have access.` : 'Link deleted.', 'ok');
      model.changed();
    } catch (err) {
      row.copy.disabled = false;
      row.remove.disabled = false;
      model.say(shareErrorText(err, 'unlink'), 'problem');
      if (isStale(err)) void model.reload();
    }
  }

  create.addEventListener('click', () => {
    if (create.classList.contains('busy')) return;
    setBusy(create, true, 'Creating…');
    model.api.sharing.createLink(model.boardId, role.value).then(
      (link) => {
        setBusy(create, false);
        model.set({ sharing: withLink(model.state.sharing, link) });
        model.say('Link created. Copy it to share it.', 'ok');
        rows.get(link.id)?.copy.focus({ preventScroll: true });
        rows.get(link.id)?.el.scrollIntoView({ block: 'nearest' });
        model.changed();
      },
      (err: unknown) => {
        setBusy(create, false);
        model.say(shareErrorText(err, 'link'), 'problem');
      },
    );
  });

  const paint = (): void => {
    const s = model.state.sharing;
    const orgName = model.state.org?.name ?? 'The organization';
    note.textContent = linksNote(model.state.owner, model.me.id);
    note.hidden = !s.outsideSharing;
    outside.hidden = s.outsideSharing;
    outside.textContent = s.outsideSharing
      ? ''
      : `${orgName} does not allow sharing outside it, so links cannot be made${s.links.length > 0 ? ' and the ones below do not work while the board is in it' : ''}.`;
    createRow.hidden = !s.outsideSharing;
    syncRows(list, rows, sortLinks(s.links).map((l) => l.id), makeRow, updateRow);
    list.hidden = s.links.length === 0;
    empty.hidden = s.links.length > 0 || !s.outsideSharing;
    part.heading.textContent = s.links.length > 0 ? `Links · ${s.links.length}` : 'Links';
  };
  model.on(paint);
  paint();
  return part.el;
}

function radio(name: string, value: string, label: string, checked: boolean): { el: HTMLElement; input: HTMLInputElement; value: string } {
  const input = h('input', { type: 'radio', name, value, class: 'sharedlg-radio', checked });
  return { el: h('label', { class: 'sharedlg-choice-option' }, input, h('span', { text: label })), input, value };
}
