/**
 * Profile: the picture and name other people see, the username, when the
 * account was made and how much of its storage is used.
 *
 * The picture is chosen with a file dialog, dropped anywhere on the section or
 * pasted, then cropped here (page/picture.ts) before anything is sent. The
 * display name is saved with its own button. Both answers go to ctx.setUser,
 * so the navigation shows them at once.
 */
import './profile.css';
import { AVATAR_TYPES, DISPLAY_NAME_MAX, type Profile } from '../../../server/protocol';
import { avatar } from '../../ui/avatar';
import { h } from '../../ui/dom';
import { errorText } from '../api';
import { count, formatBytes, formatDay, usage } from '../page/format';
import { badge, button, card, cardFooter, facts, field, fill, inlineStatus, loader, meter, note, person, sectionHeader, setBusy, setButtonLabel, skeleton, textInput } from '../page/kit';
import { pictureEditor, PictureError, readPicture, type PictureEditor } from '../page/picture';
import type { AccountSection, SectionContext } from './index';

function pictureCard(ctx: SectionContext): { el: HTMLElement; take(file: Blob): void; dropping(on: boolean): void; destroy(): void } {
  let editor: PictureEditor | null = null;
  const error = h('p', { class: 'acct-error', role: 'alert', hidden: true });
  const fail = (message: string): void => {
    error.textContent = message;
    error.hidden = message === '';
  };
  const status = inlineStatus();

  const face = h('div', { class: 'acct-pic-face' });
  const input = h('input', { type: 'file', accept: [...AVATAR_TYPES, 'image/*'].join(','), class: 'qwb-sr', tabindex: '-1', 'aria-hidden': 'true' });
  const choose = button({ label: 'Choose a picture', onClick: () => input.click() });
  const remove = button({ label: 'Remove', kind: 'quiet-danger' });
  const paint = (): void => {
    const has = ctx.user.avatar > 0;
    fill(face, avatar(ctx.user, { size: 88, url: ctx.api.avatarUrl(ctx.user) }));
    setButtonLabel(choose, has ? 'Change picture' : 'Choose a picture');
    remove.hidden = !has;
  };
  const idle = h(
    'div',
    { class: 'acct-pic' },
    face,
    h(
      'div',
      { class: 'acct-pic-text' },
      // Nothing is dragged onto a phone.
      h('p', {
        class: 'acct-hint',
        text: window.matchMedia('(hover: none) and (pointer: coarse)').matches
          ? 'Choose a picture, or paste one. You can move and zoom it before it is saved.'
          : 'Drop a picture here, paste one, or choose a file. You can move and zoom it before it is saved.',
      }),
      h('div', { class: 'acct-pic-actions' }, choose, remove, status.el),
    ),
  );
  const slot = h('div', { class: 'acct-pic-slot' }, idle);
  const el = card({ title: 'Picture', description: 'Shown beside your name on boards you share.' }, slot, error, input);
  el.classList.add('acct-pic-card');

  const close = (): void => {
    editor?.destroy();
    editor = null;
    slot.replaceChildren(idle);
    ctx.dirty('picture', false);
  };
  const take = (file: Blob): void => {
    fail('');
    status.say('');
    void readPicture(file).then(
      (picture) => {
        editor?.destroy();
        editor = pictureEditor({
          picture,
          onCancel: () => {
            close();
            choose.focus({ preventScroll: true });
          },
          onSave: async (image) => {
            try {
              ctx.setUser(await ctx.api.profile.setAvatar(image));
            } catch (err) {
              return ctx.failed(err) ? '' : errorText(err);
            }
            close();
            status.say('Picture saved', 'ok');
            choose.focus({ preventScroll: true });
            return '';
          },
        });
        slot.replaceChildren(editor.el);
        ctx.dirty('picture', true);
        editor.focus();
      },
      (err: unknown) => fail(err instanceof PictureError ? err.message : 'That picture could not be opened.'),
    );
  };
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    // The same file can be chosen again after Cancel.
    input.value = '';
    if (file) take(file);
  });
  remove.addEventListener('click', () => {
    fail('');
    setBusy(remove, true);
    void ctx.api.profile
      .removeAvatar()
      .then(
        (user) => {
          ctx.setUser(user);
          status.say('Picture removed', 'ok');
          choose.focus({ preventScroll: true });
        },
        (err: unknown) => {
          if (!ctx.failed(err)) fail(errorText(err));
        },
      )
      .finally(() => setBusy(remove, false));
  });
  ctx.onUser(paint);
  paint();
  return { el, take, dropping: (on) => el.classList.toggle('dropping', on), destroy: () => editor?.destroy() };
}

function nameCard(ctx: SectionContext): HTMLElement {
  const input = textInput({ name: 'display-name', autocomplete: 'name', autocapitalize: 'words', maxlength: String(DISPLAY_NAME_MAX), placeholder: ctx.user.username });
  input.value = ctx.user.displayName;
  const made = field(input, {
    label: 'Display name',
    hint: `What other people see instead of your username. Up to ${DISPLAY_NAME_MAX} characters; leave it empty to show ${ctx.user.username}.`,
    narrow: true,
  });
  const status = inlineStatus();
  const save = button({ label: 'Save name', kind: 'primary', type: 'submit', disabled: true });
  const changed = (): boolean => input.value.trim() !== ctx.user.displayName;
  // The name as it is typed, the way lists of people show it: also what an empty field falls back to, and the letter a picture-less circle gets.
  const preview = h('div', { class: 'acct-name-preview' });
  const showPreview = (): void =>
    fill(
      preview,
      h('span', { class: 'acct-name-preview-label', text: 'How others see you' }),
      person({ ...ctx.user, displayName: input.value.trim() }, { url: ctx.api.avatarUrl(ctx.user) }),
    );
  const sync = (): void => {
    save.disabled = !changed();
    ctx.dirty('display-name', changed());
  };
  input.addEventListener('input', () => {
    made.setError('');
    showPreview();
    sync();
  });
  // A new picture shows here too.
  ctx.onUser(showPreview);
  showPreview();
  const form = h('form', { class: 'acct-form', novalidate: true }, made.el, preview, cardFooter(status.el, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!changed() || save.classList.contains('busy')) return;
    made.setError('');
    setBusy(save, true, 'Saving…');
    void ctx.api.profile
      .update({ displayName: input.value.trim() })
      .then(
        (user) => {
          ctx.setUser(user);
          input.value = user.displayName;
          status.say('Saved', 'ok');
        },
        (err: unknown) => {
          if (!ctx.failed(err)) made.setError(errorText(err));
        },
      )
      .finally(() => {
        setBusy(save, false);
        sync();
      });
  });
  return card({ title: 'Name' }, form);
}

function storage(p: Profile): Node[] {
  const used = usage(p.storageBytes, p.quotaBytes);
  const limited = used.ratio !== null;
  const text = limited ? `${formatBytes(p.storageBytes)} of ${formatBytes(p.quotaBytes)} used` : `${formatBytes(p.storageBytes)} used`;
  const advice =
    p.quotaBytes === 0
      ? ' Your account has no storage, so boards cannot be saved: ask an admin of this server for a limit.'
      : used.level === 'full'
        ? ' Your storage is full: new files and changes may be refused until you delete boards or files.'
        : used.level === 'near'
          ? ' You are close to your limit.'
          : '';
  return [
    h(
      'div',
      { class: 'acct-usage' },
      h('p', { class: 'acct-usage-text' }, h('strong', { text: formatBytes(p.storageBytes) }), limited ? ` of ${formatBytes(p.quotaBytes)} used` : ' used'),
      limited ? h('span', { class: 'acct-usage-share', text: used.percent }) : null,
    ),
    // A limit of 0 shows full (as admin-people.ts does): nothing fits.
    limited ? meter({ label: 'Storage used', value: p.quotaBytes <= 0 ? 1 : p.storageBytes, max: p.quotaBytes <= 0 ? 1 : p.quotaBytes, text }).el : null,
    note(`${p.boards === 0 ? 'You own no boards yet. Boards you own count here, with the pictures and files on them.' : `${count(p.boards, 'board', 'boards')} you own, with the pictures and files on them.`}${advice}`),
  ].filter((n): n is HTMLElement => n !== null);
}

export const profile: AccountSection = {
  id: 'profile',
  label: 'Profile',
  icon: 'user',
  group: 'you',
  visible: () => true,
  mount(container, ctx) {
    const picture = pictureCard(ctx);

    // Asked once; the facts and the storage card both wait for it.
    let first: Promise<Profile> | null = ctx.api.profile.get();
    const since = h('span', { class: 'acct-pending', text: '…' });
    const sinceKnown = (text: string): void => {
      since.textContent = text;
      since.classList.remove('acct-pending');
    };
    first.then(
      (p) => sinceKnown(formatDay(p.createdAt) || 'Unknown'),
      () => sinceKnown('Unknown'),
    );
    // Not "Account": that is the page's own heading.
    const details = card(
      { title: 'Account details' },
      facts([
        {
          label: 'Username',
          value: h('span', { class: 'acct-fact-line' }, h('span', { text: ctx.user.username }), ctx.user.role === 'admin' ? badge('Admin', 'strong') : null),
        },
        { label: 'Member since', value: since },
      ]),
      note('You sign in with your username, and people use it to share boards with you. It cannot be changed.'),
    );

    const stored = loader<Profile>({
      load: () => {
        const asked = first ?? ctx.api.profile.get();
        first = null;
        return asked;
      },
      render: storage,
      skeleton: () => skeleton({ lines: 2 }),
      problem: 'Could not load how much storage you use.',
      failed: ctx.failed,
    });

    container.append(
      sectionHeader({ title: 'Profile', description: 'How you appear to the people you share boards with.' }),
      picture.el,
      nameCard(ctx),
      details,
      card({ title: 'Storage' }, stored.el),
    );

    // A picture can be dropped anywhere on the page, or pasted.
    const hasFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') === true;
    let over = 0;
    const onEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      over++;
      picture.dropping(true);
    };
    const onLeave = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      over = Math.max(0, over - 1);
      if (over === 0) picture.dropping(false);
    };
    const onOver = (e: DragEvent): void => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      // Never let the browser open the file in place of the page.
      e.preventDefault();
      over = 0;
      picture.dropping(false);
      const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/')) ?? e.dataTransfer?.files[0];
      if (file) picture.take(file);
    };
    const onPaste = (e: ClipboardEvent): void => {
      if (document.querySelector('[aria-modal="true"]')) return;
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (!file) return;
      e.preventDefault();
      picture.take(file);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    document.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
      document.removeEventListener('paste', onPaste);
      picture.destroy();
    };
  },
};
