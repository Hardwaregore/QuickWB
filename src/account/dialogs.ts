/**
 * Small modal building blocks of the account UI (on openModal), plus the
 * sign-in / create-account dialog and the "sign in again" dialog.
 *
 * The forms are real <form>s with autocomplete username / current-password /
 * new-password, so password managers can fill and save them. Passwords are
 * only ever held in the inputs, which are emptied when a dialog closes.
 */
import { PASSWORD_MAX, PASSWORD_MIN, USERNAME_PATTERN, type User } from '../../server/protocol';
import { openModal, type ModalHandle } from '../ui/dialogs';
import { h } from '../ui/dom';
import { errorText, isPending, type Api } from './api';

let idSeq = 0;
export const uid = (prefix: string): string => `${prefix}-${++idSeq}`;

export function field(label: string, input: HTMLInputElement): HTMLElement {
  if (!input.id) input.id = uid('qwb-field');
  input.classList.add('qwb-input');
  return h('div', { class: 'qwb-field' }, h('label', { class: 'qwb-label', for: input.id, text: label }), input);
}

export function textInput(attrs: Record<string, unknown>): HTMLInputElement {
  return h('input', { autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', ...attrs });
}

/** An inline error line, hidden while empty. */
export function errorLine(): { readonly el: HTMLElement; set(message: string): void } {
  const el = h('p', { class: 'qwb-error', role: 'alert', hidden: true });
  return {
    el,
    set(message) {
      el.textContent = message;
      el.hidden = message === '';
    },
  };
}

/** Said wherever a password is typed over plain http. */
export function insecureWarning(): HTMLElement | null {
  if (window.isSecureContext !== false) return null;
  return h('p', {
    class: 'qwb-warning',
    text: 'This connection is not encrypted: others on the network could read your password and your boards. Use https if you can.',
  });
}

export const FORGOTTEN_NOTE =
  'A forgotten password cannot be recovered: your data is encrypted with it, so keep it somewhere safe.';

export interface Choice<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly kind?: 'primary' | 'danger';
}

/** A question with named answers. Escape / backdrop give `dismiss`. */
export function choiceDialog<T extends string>(
  root: HTMLElement,
  opts: { title: string; message: string; choices: readonly Choice<T>[]; dismiss: T; className?: string },
): Promise<T> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    const finish = (value: T): void => {
      modal?.close();
      resolve(value);
    };
    const buttons = opts.choices.map((c) =>
      h('button', {
        type: 'button',
        class: `btn${c.kind ? ` ${c.kind}` : ''}`,
        text: c.label,
        dataset: { choice: c.value },
        onclick: () => finish(c.value),
      }),
    );
    modal = openModal(root, {
      title: opts.title,
      className: `qwb-choice-dialog${opts.className ? ` ${opts.className}` : ''}`,
      onCancel: () => finish(opts.dismiss),
      build: (titleId) => [
        h('h2', { class: 'dialog-title', id: titleId, text: opts.title }),
        h('p', { class: 'dialog-message', text: opts.message }),
        h('div', { class: 'dialog-actions qwb-actions' }, ...buttons),
      ],
    });
    (buttons.find((b) => b.classList.contains('primary')) ?? buttons[0])?.focus({ preventScroll: true });
  });
}

/**
 * An editor was made a viewer while the board held changes the server never
 * stored (collab/liveboard.ts onLostEdits): offer them as a file before the
 * board goes back to what everyone else sees. Resolves once the download has
 * started, or at once for Discard. Escape saves: nothing is lost by accident.
 */
export async function lostEditsDialog(root: HTMLElement, message: string, saveToFile: () => void): Promise<void> {
  const answer = await choiceDialog(root, {
    title: 'Your latest changes were not saved',
    message: `${message} Discarding them shows the board as everyone else sees it.`,
    choices: [
      { value: 'discard', label: 'Discard' },
      { value: 'file', label: 'Save to a file', kind: 'primary' },
    ],
    dismiss: 'file',
    className: 'qwb-lost-dialog',
  });
  if (answer === 'file') {
    saveToFile();
    // The download takes what is on screen now; give it a moment before the board changes.
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** A modal that cannot be dismissed, for work the user has to wait for. */
export function busyDialog(root: HTMLElement, title: string): ModalHandle {
  const modal = openModal(root, {
    title,
    className: 'qwb-busy-dialog',
    onCancel: () => undefined,
    build: (titleId) => [h('h2', { class: 'dialog-title', id: titleId, role: 'status', text: title })],
  });
  modal.dialog.focus({ preventScroll: true });
  return modal;
}

export type AuthMode = 'login' | 'register';

/** Sign in or create an account. Resolves with the signed-in user, or null when closed. */
export function authDialog(
  root: HTMLElement,
  api: Api,
  opts: { signupAllowed: boolean; username?: string; intro?: string; cancelLabel?: string },
): Promise<User | null> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    let mode: AuthMode = 'login';
    let busy = false;
    let done = false;
    const titleId = uid('qwb-auth-title');
    const title = h('h2', { class: 'dialog-title', id: titleId });
    const body = h('div');

    const finish = (user: User | null): void => {
      if (done) return;
      done = true;
      for (const input of body.querySelectorAll<HTMLInputElement>('input[type="password"]')) input.value = '';
      modal?.close();
      resolve(user);
    };

    /** Rebuilt per mode, so that password managers see the right autocomplete fields. */
    const render = (username: string): void => {
      const register = mode === 'register';
      title.textContent = register ? 'Create account' : 'Sign in';
      const name = textInput({ type: 'text', name: 'username', autocomplete: 'username', required: true, maxlength: '32' });
      name.value = username;
      const password = textInput({
        type: 'password',
        name: register ? 'new-password' : 'password',
        autocomplete: register ? 'new-password' : 'current-password',
        required: true,
        maxlength: String(PASSWORD_MAX),
      });
      const confirm = register
        ? textInput({ type: 'password', name: 'confirm-password', autocomplete: 'new-password', required: true, maxlength: String(PASSWORD_MAX) })
        : null;
      const error = errorLine();
      const submit = h('button', { type: 'submit', class: 'btn primary', text: register ? 'Create account' : 'Sign in' });
      const form = h(
        'form',
        { class: 'qwb-form', method: 'post', novalidate: true },
        field('Username', name),
        field('Password', password),
        confirm ? field('Repeat password', confirm) : null,
        register ? h('p', { class: 'qwb-note', text: `At least ${PASSWORD_MIN} characters. ${FORGOTTEN_NOTE}` }) : null,
        insecureWarning(),
        error.el,
        h(
          'div',
          { class: 'dialog-actions qwb-actions' },
          h('button', { type: 'button', class: 'btn qwb-auth-cancel', text: opts.cancelLabel ?? 'Cancel', onclick: () => finish(null) }),
          submit,
        ),
      );
      const swap = opts.signupAllowed
        ? h('button', {
            type: 'button',
            class: 'qwb-link',
            text: register ? 'I already have an account' : 'Create an account',
            onclick: () => {
              if (busy) return;
              mode = register ? 'login' : 'register';
              render(name.value);
            },
          })
        : null;

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (busy) return;
        const user = name.value.trim();
        if (!user || !password.value) return error.set('Enter a username and a password.');
        if (confirm) {
          if (!USERNAME_PATTERN.test(user)) return error.set('Usernames are 3 to 32 letters, digits, dots, dashes or underscores.');
          if (password.value.length < PASSWORD_MIN) return error.set(`The password needs at least ${PASSWORD_MIN} characters.`);
          if (password.value !== confirm.value) return error.set('The passwords do not match.');
        }
        error.set('');
        busy = true;
        submit.disabled = true;
        const credentials = { username: user, password: password.value };
        (register ? api.register(credentials) : api.login(credentials)).then(
          (signedIn) => {
            if (!isPending(signedIn)) return finish(signedIn);
            // Created, but an admin has to approve it first: there is no session yet.
            busy = false;
            submit.disabled = false;
            error.set('Your account was created. An admin has to approve it before you can sign in.');
          },
          (err: unknown) => {
            busy = false;
            submit.disabled = false;
            error.set(errorText(err));
          },
        );
      });

      body.replaceChildren(form, ...(swap ? [swap] : []));
      (username ? password : name).focus({ preventScroll: true });
    };

    modal = openModal(root, {
      title: 'Sign in',
      className: 'qwb-account-dialog qwb-auth-dialog',
      onCancel: () => {
        if (!busy) finish(null);
      },
      build: () => [title, ...(opts.intro ? [h('p', { class: 'dialog-message', text: opts.intro })] : []), body],
    });
    modal.dialog.setAttribute('aria-labelledby', titleId);
    render(opts.username ?? '');
  });
}

export type ReauthResult = 'signedin' | 'later' | 'discard';

/**
 * The session ended with the board open: sign in again without reloading. The
 * username is fixed, so the board cannot end up in another account.
 */
export function reauthDialog(
  root: HTMLElement,
  opts: {
    username: string;
    message: string;
    signIn: (password: string) => Promise<void>;
    saveToFile: () => void;
  },
): Promise<ReauthResult> {
  return new Promise((resolve) => {
    let modal: ModalHandle | null = null;
    let busy = false;
    const name = textInput({ type: 'text', name: 'username', autocomplete: 'username', readonly: 'readonly' });
    name.value = opts.username;
    const password = textInput({ type: 'password', name: 'password', autocomplete: 'current-password', maxlength: String(PASSWORD_MAX) });
    const error = errorLine();
    const submit = h('button', { type: 'submit', class: 'btn primary', text: 'Sign in' });
    const finish = (result: ReauthResult): void => {
      password.value = '';
      modal?.close();
      resolve(result);
    };
    const form = h(
      'form',
      { class: 'qwb-form', method: 'post', novalidate: true },
      field('Username', name),
      field('Password', password),
      insecureWarning(),
      error.el,
      h(
        'div',
        { class: 'dialog-actions qwb-actions' },
        h('button', { type: 'button', class: 'btn', text: 'Not now', onclick: () => finish('later') }),
        submit,
      ),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy || !password.value) return;
      busy = true;
      submit.disabled = true;
      error.set('');
      opts.signIn(password.value).then(
        () => finish('signedin'),
        (err: unknown) => {
          busy = false;
          submit.disabled = false;
          error.set(err instanceof Error && err.name !== 'ApiFailure' ? err.message : errorText(err));
        },
      );
    });
    modal = openModal(root, {
      title: 'Sign in again',
      className: 'qwb-account-dialog qwb-reauth-dialog',
      onCancel: () => finish('later'),
      build: (titleId) => [
        h('h2', { class: 'dialog-title', id: titleId, text: 'Sign in again' }),
        h('p', { class: 'dialog-message', text: opts.message }),
        form,
        h(
          'div',
          { class: 'qwb-links' },
          h('button', { type: 'button', class: 'qwb-link qwb-save-file', text: 'Save board to a file', onclick: () => opts.saveToFile() }),
          h('button', { type: 'button', class: 'qwb-link qwb-discard', text: 'Discard changes and reload', onclick: () => finish('discard') }),
        ),
      ],
    });
    password.focus({ preventScroll: true });
  });
}
