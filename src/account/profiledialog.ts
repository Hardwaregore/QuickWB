/** The "Account" dialog: change password, sign out, delete the account. */
import { PASSWORD_MAX, PASSWORD_MIN } from '../../server/protocol';
import { openModal, type ModalHandle } from '../ui/dialogs';
import { h } from '../ui/dom';
import { iconButton } from '../ui/widgets';
import { ApiFailure, errorText } from './api';
import { errorLine, field, FORGOTTEN_NOTE, insecureWarning, textInput } from './dialogs';

export interface ProfileHost {
  readonly username: string;
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
  signOut(): void;
  /** Asks for confirmation; resolves false when the account was kept. */
  deleteAccount(password: string): Promise<boolean>;
  /** Called with every failed request; true when it was dealt with (the dialog closes). */
  failed(error: unknown): boolean;
}

export function profileDialog(root: HTMLElement, host: ProfileHost): void {
  let modal: ModalHandle | null = null;
  const close = (): void => {
    for (const input of modal?.dialog.querySelectorAll<HTMLInputElement>('input[type="password"]') ?? []) input.value = '';
    modal?.close();
  };

  const password = (name: string, autocomplete: 'current-password' | 'new-password'): HTMLInputElement =>
    textInput({ type: 'password', name, autocomplete, maxlength: String(PASSWORD_MAX) });
  /** Tells password managers whose password this is. */
  const who = (): HTMLInputElement => {
    const input = textInput({ type: 'text', name: 'username', autocomplete: 'username', readonly: 'readonly', class: 'qwb-hidden', tabindex: '-1', 'aria-hidden': 'true' });
    input.value = host.username;
    return input;
  };

  let busy = false;
  const submitting = (form: HTMLFormElement, error: { set(m: string): void }, work: () => Promise<string>): void => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy) return;
      error.set('');
      busy = true;
      void work()
        .then((message) => error.set(message))
        .catch((err: unknown) => {
          if (host.failed(err)) close();
          else if (err instanceof ApiFailure && err.code === 'bad_credentials') error.set('That password is wrong.');
          else error.set(errorText(err));
        })
        .finally(() => {
          busy = false;
        });
    });
  };

  const current = password('current-password', 'current-password');
  const next = password('new-password', 'new-password');
  const repeat = password('confirm-password', 'new-password');
  const changeError = errorLine();
  const changed = h('p', { class: 'qwb-note qwb-changed', role: 'status', hidden: true, text: 'Password changed. Other devices were signed out.' });
  const changeForm = h(
    'form',
    { class: 'qwb-form qwb-password-form', method: 'post', novalidate: true },
    h('h3', { class: 'qwb-section', text: 'Change password' }),
    who(),
    field('Current password', current),
    field('New password', next),
    field('Repeat new password', repeat),
    h('p', { class: 'qwb-note', text: FORGOTTEN_NOTE }),
    insecureWarning(),
    changeError.el,
    changed,
    h('div', { class: 'qwb-actions dialog-actions' }, h('button', { type: 'submit', class: 'btn', text: 'Change password' })),
  );
  submitting(changeForm, changeError, async () => {
    changed.hidden = true;
    if (!current.value) return 'Enter your current password.';
    if (next.value.length < PASSWORD_MIN) return `The new password needs at least ${PASSWORD_MIN} characters.`;
    if (next.value !== repeat.value) return 'The new passwords do not match.';
    await host.changePassword(current.value, next.value);
    current.value = next.value = repeat.value = '';
    changed.hidden = false;
    return '';
  });

  const deletePassword = password('password', 'current-password');
  const deleteError = errorLine();
  const deleteForm = h(
    'form',
    { class: 'qwb-form qwb-delete-form', method: 'post', novalidate: true },
    h('h3', { class: 'qwb-section', text: 'Delete account' }),
    h('p', { class: 'qwb-note', text: 'Removes your account with all its boards, files and settings from the server.' }),
    who(),
    field('Password', deletePassword),
    deleteError.el,
    h('div', { class: 'qwb-actions dialog-actions' }, h('button', { type: 'submit', class: 'btn danger', text: 'Delete account' })),
  );
  submitting(deleteForm, deleteError, async () => {
    if (!deletePassword.value) return 'Enter your password.';
    await host.deleteAccount(deletePassword.value);
    return '';
  });

  modal = openModal(root, {
    title: 'Account',
    className: 'qwb-account-dialog qwb-profile-dialog',
    onCancel: close,
    build: (titleId) => [
      h(
        'div',
        { class: 'dialog-head' },
        h('h2', { class: 'dialog-title', id: titleId, text: 'Account' }),
        iconButton({ icon: 'close', label: 'Close', tipPos: 'left', className: 'dialog-close', onClick: close }),
      ),
      h(
        'div',
        { class: 'qwb-who' },
        h('span', { class: 'dialog-message', text: `Signed in as ${host.username}` }),
        h('button', {
          type: 'button',
          class: 'btn qwb-sign-out',
          text: 'Sign out',
          onclick: () => {
            close();
            host.signOut();
          },
        }),
      ),
      changeForm,
      deleteForm,
    ],
  });
  modal.dialog.focus({ preventScroll: true });
}
