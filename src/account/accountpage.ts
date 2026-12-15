/**
 * The account page (#account): who is signed in, the Solve settings (API key,
 * model, effort, custom instructions), the password and deleting the account.
 * A page of its own, not a dialog. The quick switches of Solve (show work,
 * graphs, thinking) stay in the solve bar's settings menu.
 */
import './account.css';
import { INSTRUCTIONS_MAX_CHARS, SOLVE_EFFORTS, SOLVE_MODELS, solveOptions, type SolveEffort } from '../solve/types';
import { loadSolveSettings, maskApiKey, saveSolveSettings } from '../solve/settings';
import { h } from '../ui/dom';
import { accountForms, type ProfileHost } from './accountforms';

const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';

export interface AccountPageOptions {
  readonly host: ProfileHost;
  /** Go back to where the page was opened from. */
  back(): void;
  /** Resolves once the server has the latest Solve settings (or has given up). */
  settled(): Promise<boolean>;
}

let seq = 0;

export function mountAccountPage(root: HTMLElement, opts: AccountPageOptions): void {
  const { host } = opts;
  const n = ++seq;
  const forms = accountForms(host);

  // ------------------------------------------------------------ solve
  const keyId = `acct-key-${n}`;
  const modelId = `acct-model-${n}`;
  const effortId = `acct-effort-${n}`;
  const instructionsId = `acct-instructions-${n}`;
  const stored = loadSolveSettings();
  const options = solveOptions(stored);

  const keyInput = h('input', {
    type: 'password',
    id: keyId,
    class: 'solve-input solve-key-input',
    // Not a login: keep browsers and password managers from offering to fill or save it.
    name: 'quickwb-api-key',
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    'data-1p-ignore': 'true',
    'data-lpignore': 'true',
    'data-bwignore': 'true',
    'data-form-type': 'other',
    placeholder: 'sk-ant-…',
  });
  keyInput.value = stored.apiKey;
  const revealBtn = h('button', { type: 'button', class: 'solve-reveal', 'aria-controls': keyId });
  const setRevealed = (on: boolean): void => {
    keyInput.type = on ? 'text' : 'password';
    revealBtn.textContent = on ? 'Hide' : 'Show';
    revealBtn.setAttribute('aria-label', on ? 'Hide API key' : 'Show API key');
  };
  setRevealed(false);
  revealBtn.addEventListener('mousedown', (e) => e.preventDefault());
  revealBtn.addEventListener('click', () => setRevealed(keyInput.type === 'password'));
  const keyNote = h('p', { class: 'solve-note', hidden: true });
  const showKeyNote = (key: string): void => {
    keyNote.hidden = key === '';
    keyNote.textContent = key === '' ? '' : `Saved in your account: ${maskApiKey(key)}`;
  };
  showKeyNote(stored.apiKey);

  const modelSelect = h(
    'select',
    { id: modelId, class: 'solve-input solve-select', name: 'quickwb-solve-model' },
    ...SOLVE_MODELS.map((m) => h('option', { value: m.id, text: m.hint ? `${m.label} — ${m.hint}` : m.label })),
  );
  modelSelect.value = stored.model;
  if (modelSelect.selectedIndex < 0) modelSelect.selectedIndex = 0;
  const effortSelect = h(
    'select',
    { id: effortId, class: 'solve-input solve-select', name: 'quickwb-solve-effort' },
    ...SOLVE_EFFORTS.map((e) => h('option', { value: e.id, text: e.label })),
  );
  effortSelect.value = options.effort;
  const instructions = h('textarea', {
    id: instructionsId,
    class: 'solve-input solve-textarea',
    name: 'quickwb-solve-instructions',
    rows: '4',
    maxlength: String(INSTRUCTIONS_MAX_CHARS),
    placeholder: 'For example: explain like I am 14, use SI units.',
  });
  instructions.value = options.instructions;

  const saved = h('span', { class: 'qwb-saved', role: 'status', 'aria-live': 'polite' });
  let clearTimer: number | undefined;
  const say = (text: string, problem = false): void => {
    saved.textContent = text;
    saved.classList.toggle('problem', problem);
    window.clearTimeout(clearTimer);
    if (text !== '' && !problem) clearTimer = window.setTimeout(() => (saved.textContent = ''), 4000);
  };
  const save = (apiKey: string): void => {
    // The quick switches (show work, graphs, thinking) are kept as they are.
    const next = saveSolveSettings({
      ...loadSolveSettings(),
      apiKey,
      model: modelSelect.value,
      effort: effortSelect.value as SolveEffort,
      instructions: instructions.value,
    });
    keyInput.value = next.apiKey;
    showKeyNote(next.apiKey);
    removeBtn.hidden = next.apiKey === '';
    say('Saving…');
    void opts.settled().then((ok) => say(ok ? 'Saved to your account.' : 'Not saved yet. It is kept and retried.', !ok));
  };
  const removeBtn = h('button', { type: 'button', class: 'btn solve-remove', text: 'Remove key', hidden: stored.apiKey === '', onclick: () => save('') });
  const solveForm = h(
    'form',
    { class: 'qwb-form', novalidate: true, 'aria-labelledby': `acct-solve-${n}` },
    h('h2', { class: 'qwb-section', id: `acct-solve-${n}`, text: 'Solve' }),
    h(
      'div',
      { class: 'solve-field' },
      h('label', { class: 'solve-label', for: keyId, text: 'Claude API key' }),
      h('div', { class: 'solve-key' }, keyInput, revealBtn),
      keyNote,
    ),
    h('div', { class: 'solve-field' }, h('label', { class: 'solve-label', for: modelId, text: 'Model' }), h('div', { class: 'solve-select-wrap' }, modelSelect)),
    h('div', { class: 'solve-field' }, h('label', { class: 'solve-label', for: effortId, text: 'Effort' }), h('div', { class: 'solve-select-wrap' }, effortSelect)),
    h('div', { class: 'solve-field' }, h('label', { class: 'solve-label', for: instructionsId, text: 'Custom instructions' }), instructions),
    h(
      'p',
      { class: 'solve-about' },
      'The area you highlight, your question and your custom instructions are sent to Anthropic’s Claude API. ' +
        'Your key is stored in your account, encrypted on the server; requests still go from this browser straight to Anthropic, ' +
        'and usage is billed to the key’s account. Create a key in the Claude Console at ',
      h('a', { href: CONSOLE_KEYS_URL, target: '_blank', rel: 'noopener noreferrer', text: 'platform.claude.com' }),
      '. Show work, graphs and thinking are switched in the Solve bar’s settings.',
    ),
    h('div', { class: 'qwb-actions dialog-actions' }, saved, removeBtn, h('button', { type: 'submit', class: 'btn primary', text: 'Save' })),
  );
  solveForm.addEventListener('submit', (e) => {
    e.preventDefault();
    save(keyInput.value);
  });

  // ------------------------------------------------------------ page
  const signOut = h('button', { type: 'button', class: 'btn qwb-sign-out', text: 'Sign out', onclick: () => host.signOut() });
  const page = h(
    'main',
    { class: 'qwb-home qwb-account-page', 'aria-labelledby': 'qwb-account-title' },
    h(
      'div',
      { class: 'qwb-home-inner qwb-account-inner' },
      h(
        'header',
        { class: 'qwb-home-head' },
        h(
          'div',
          { class: 'qwb-home-titles' },
          h('button', { type: 'button', class: 'qwb-link qwb-back', text: '‹ Back', onclick: () => opts.back() }),
          h('h1', { class: 'qwb-home-title', id: 'qwb-account-title', text: 'Account' }),
          h('p', { class: 'qwb-home-where', text: `Signed in as ${host.username}` }),
        ),
        h('div', { class: 'qwb-home-buttons' }, signOut),
      ),
      h('section', { class: 'qwb-acct-section card' }, solveForm),
      h('section', { class: 'qwb-acct-section card' }, forms.change),
      h('section', { class: 'qwb-acct-section card' }, forms.remove),
    ),
  );
  root.prepend(page);
  page.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)) opts.back();
  });
  window.addEventListener('pagehide', () => forms.clear());
}
