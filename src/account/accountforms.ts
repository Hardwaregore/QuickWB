/**
 * The account page's password forms: change the password (sections/security.ts)
 * and delete the account (sections/danger.ts), and what the page asks of
 * whoever mounts it (ProfileHost).
 *
 * Both are real <form>s with a username field for password managers, so the
 * new password is offered for saving. Passwords are only ever held in the
 * inputs, which clear() empties.
 */
import { PASSWORD_MAX, PASSWORD_MIN } from '../../server/protocol';
import { h } from '../ui/dom';
import { ApiFailure, errorText } from './api';
import { FORGOTTEN_NOTE, insecureWarning } from './dialogs';
import { button, cardFooter, field, inlineStatus, note, setBusy, textInput } from './page/kit';

export interface ProfileHost {
  readonly username: string;
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
  signOut(): void;
  /** Ends every session of the account, this one included. Absent while the server has no way to do it: then it is not offered. */
  signOutEverywhere?(): Promise<void>;
  /** Asks for confirmation; resolves false when the account was kept. */
  deleteAccount(password: string): Promise<boolean>;
  /** Called with every failed request; true when it was dealt with (the page is leaving). */
  failed(error: unknown): boolean;
}

export interface AccountForms {
  readonly change: HTMLFormElement;
  readonly remove: HTMLFormElement;
  /** Empty the password fields. */
  clear(): void;
}

export function accountForms(host: ProfileHost): AccountForms {
  const clear = (): void => {
    for (const input of [changeForm, deleteForm].flatMap((f) => [...f.querySelectorAll<HTMLInputElement>('input[type="password"]')])) input.value = '';
  };

  const password = (name: string, autocomplete: 'current-password' | 'new-password'): HTMLInputElement =>
    textInput({ type: 'password', name, autocomplete, maxlength: String(PASSWORD_MAX) });
  /** Tells password managers whose password this is. */
  const who = (): HTMLInputElement => {
    const input = h('input', { type: 'text', name: 'username', autocomplete: 'username', readonly: 'readonly', class: 'qwb-hidden', tabindex: '-1', 'aria-hidden': 'true' });
    input.value = host.username;
    return input;
  };
  const errorLine = (): HTMLElement => h('p', { class: 'acct-error qwb-error', role: 'alert', hidden: true });
  const say = (line: HTMLElement, message: string): void => {
    line.textContent = message;
    line.hidden = message === '';
  };

  let busy = false;
  /** `work` resolves with what is wrong with the form ('' = done). */
  const submitting = (form: HTMLFormElement, error: HTMLElement, submit: HTMLButtonElement, work: () => Promise<string>): void => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy) return;
      say(error, '');
      busy = true;
      setBusy(submit, true);
      void work()
        .then((message) => say(error, message))
        .catch((err: unknown) => {
          if (host.failed(err)) clear();
          else if (err instanceof ApiFailure && err.code === 'bad_credentials') say(error, 'That password is wrong.');
          else say(error, errorText(err));
        })
        .finally(() => {
          busy = false;
          setBusy(submit, false);
        });
    });
  };

  const current = password('current-password', 'current-password');
  const next = password('new-password', 'new-password');
  const repeat = password('confirm-password', 'new-password');
  const changeError = errorLine();
  // Stays until the form is sent again: the fields are empty by then, and this is all that says it worked.
  const changed = inlineStatus('qwb-changed');
  const changeButton = button({ label: 'Change password', kind: 'primary', type: 'submit' });
  const changeForm = h(
    'form',
    { class: 'acct-form qwb-password-form', method: 'post', novalidate: true },
    who(),
    field(current, { label: 'Current password', narrow: true }).el,
    field(next, { label: 'New password', hint: `At least ${PASSWORD_MIN} characters.`, narrow: true }).el,
    field(repeat, { label: 'Repeat new password', narrow: true }).el,
    note(FORGOTTEN_NOTE),
    insecureWarning(),
    changeError,
    cardFooter(changed.el, changeButton),
  );
  submitting(changeForm, changeError, changeButton, async () => {
    changed.say('');
    if (!current.value) return 'Enter your current password.';
    if (next.value.length < PASSWORD_MIN) return `The new password needs at least ${PASSWORD_MIN} characters.`;
    if (next.value !== repeat.value) return 'The new passwords do not match.';
    await host.changePassword(current.value, next.value);
    current.value = next.value = repeat.value = '';
    changed.say('Password changed. Other devices were signed out.', 'ok', true);
    return '';
  });

  const deletePassword = password('password', 'current-password');
  const deleteError = errorLine();
  const deleteButton = button({ label: 'Delete account', kind: 'danger', type: 'submit' });
  const deleteForm = h(
    'form',
    { class: 'acct-form qwb-delete-form', method: 'post', novalidate: true },
    who(),
    field(deletePassword, { label: 'Password', hint: 'Enter your password to confirm it is you.', narrow: true }).el,
    insecureWarning(),
    deleteError,
    cardFooter(deleteButton),
  );
  submitting(deleteForm, deleteError, deleteButton, async () => {
    if (!deletePassword.value) return 'Enter your password.';
    await host.deleteAccount(deletePassword.value);
    return '';
  });

  return { change: changeForm, remove: deleteForm, clear };
}
