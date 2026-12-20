/**
 * Admin, the Settings tab: who may create an account (open / requires
 * approval / closed), how many accounts the server takes, and how much each
 * person may store unless they have a limit of their own. Saved with its own
 * button; the server's answer is put back into the form and said in a line.
 */
import type { SignupMode } from '../../../server/protocol';
import type { ServerSettings } from '../../../server/protocol-admin';
import { h } from '../../ui/dom';
import { errorText } from '../api';
import { count, STORAGE_UNITS } from '../page/format';
import { button, card, cardFooter, field, inlineStatus, loader, numberUnit, segmented, setBusy, skeleton, textInput } from '../page/kit';
import { parseWholeNumber, settingsPatch, settingsSummary, SIGNUP_HINTS, SIGNUP_LABELS } from './admin-model';
import type { AdminStore } from './admin-store';
import type { SectionContext } from './index';

const MODES: readonly SignupMode[] = ['open', 'approval', 'closed'];

function settingsForm(ctx: SectionContext, store: AdminStore, first: ServerSettings): { el: HTMLElement; destroy(): void } {
  let stored = first;
  const signup = segmented<SignupMode>({
    label: 'Who may create an account',
    options: MODES.map((value) => ({ value, label: SIGNUP_LABELS[value] })),
    value: stored.signup,
    onChange: () => sync(),
  });
  const signupField = field(signup.el, { label: 'Who may create an account', hint: SIGNUP_HINTS[stored.signup] });

  const most = textInput({ name: 'max-users', inputmode: 'numeric', autocomplete: 'off', class: 'acct-num-input' });
  most.value = String(stored.maxUsers);
  const mostField = field(most, { label: 'Most accounts', narrow: true });

  const quota = numberUnit({ value: stored.defaultQuotaBytes, units: STORAGE_UNITS, unitLabel: 'Default storage unit', min: 0 });
  const quotaField = field(quota.el, { label: 'Storage per person', narrow: true });

  const status = inlineStatus('qwb-admin-settings-status');
  const discard = button({ label: 'Discard changes', kind: 'quiet' });
  const save = button({ label: 'Save settings', kind: 'primary', type: 'submit', disabled: true });

  const people = (): number => store.state.overview?.stats.users ?? store.state.users?.length ?? 0;
  const ownLimits = (): number => (store.state.users ?? []).filter((u) => u.quotaBytes !== null).length;

  /** What the form says now, or null while something cannot be read. */
  const draft = (): ServerSettings | null => {
    const max = parseWholeNumber(most.value);
    const q = quota.read();
    if (max.kind !== 'value' || q.kind !== 'value') return null;
    return { signup: signup.value, maxUsers: max.value, defaultQuotaBytes: q.base };
  };
  const changed = (): boolean => {
    const d = draft();
    return d === null || settingsPatch(stored, d) !== null;
  };

  const hints = (): void => {
    signupField.setHint(SIGNUP_HINTS[signup.value]);
    const n = people();
    const max = parseWholeNumber(most.value);
    mostField.setError(max.kind === 'invalid' && most.value.trim() !== '' ? max.reason : '');
    mostField.setHint(
      max.kind === 'value' && max.value < n
        ? `That is fewer than the ${count(n, 'account', 'accounts')} there are: nobody new can sign up until some are deleted.`
        : `There ${n === 1 ? 'is 1 account' : `are ${n} accounts`} now, counting those waiting and banned. Sign-up stops at this number.`,
    );
    const q = quota.read();
    quotaField.setError(q.kind === 'invalid' ? q.reason : '');
    const own = ownLimits();
    const others = own === 0 ? 'Nobody has a limit of their own yet.' : `${count(own, 'person has', 'people have')} a limit of their own, which this does not change.`;
    quotaField.setHint(q.kind === 'value' && q.base === 0 ? `With 0, people without a limit of their own cannot store anything. ${others}` : `For everyone without a limit of their own. ${others}`);
  };
  const sync = (): void => {
    hints();
    const differs = changed();
    save.disabled = !differs;
    discard.hidden = !differs;
    ctx.dirty('admin-settings', differs);
  };
  const put = (s: ServerSettings): void => {
    signup.value = s.signup;
    most.value = String(s.maxUsers);
    quota.set(s.defaultQuotaBytes);
    sync();
  };

  most.addEventListener('input', sync);
  quota.input.addEventListener('input', sync);
  quota.el.addEventListener('change', sync);
  discard.addEventListener('click', () => {
    put(stored);
    status.say('');
  });

  const form = h(
    'form',
    { class: 'acct-form qwb-admin-settings', novalidate: true },
    signupField.el,
    mostField.el,
    quotaField.el,
    cardFooter(status.el, discard, save),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (save.classList.contains('busy')) return;
    const max = parseWholeNumber(most.value);
    const q = quota.read();
    if (max.kind === 'invalid') mostField.setError(max.reason);
    if (q.kind !== 'value') quotaField.setError(q.kind === 'invalid' ? q.reason : 'Enter a size, such as 2 GB.');
    const d = draft();
    if (!d) {
      (max.kind === 'invalid' ? most : quota.input).focus();
      return;
    }
    const patch = settingsPatch(stored, d);
    if (!patch) return;
    status.say('');
    setBusy(save, true, 'Saving…');
    void store
      .saveSettings(patch)
      .then(
        (answer) => {
          stored = answer;
          put(answer);
          status.say(`Saved. ${settingsSummary(answer)}`, 'ok', true);
        },
        (err: unknown) => {
          if (!ctx.failed(err)) status.say(`Not saved. ${errorText(err)}`, 'problem');
        },
      )
      .finally(() => {
        setBusy(save, false);
        sync();
      });
  });

  // The counts in the hints follow the overview; what is typed stays.
  const off = store.subscribe((event) => {
    if (event.kind === 'overview' || event.kind === 'users') hints();
  });
  sync();
  return {
    el: form,
    destroy: () => {
      off();
      ctx.dirty('admin-settings', false);
    },
  };
}

/** The Settings tab's card. */
export function settingsCard(ctx: SectionContext, store: AdminStore): { el: HTMLElement; destroy(): void } {
  let made: { destroy(): void } | null = null;
  const body = loader({
    load: () => store.overview(),
    failed: ctx.failed,
    problem: 'Could not load the settings of this server.',
    skeleton: () => skeleton({ lines: 4 }),
    render: (overview) => {
      made?.destroy();
      const form = settingsForm(ctx, store, overview.settings);
      made = form;
      return form.el;
    },
  });
  return {
    el: card(
      { title: 'Sign-up and storage', description: 'Who may make an account here, and how much each person may store.' },
      body.el,
    ),
    destroy: () => made?.destroy(),
  };
}
