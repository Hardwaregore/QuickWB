/**
 * Solve chrome: the status chip and the settings dialog. Owner: solve-ui agent.
 *
 * STATUS CHIP (mountSolveBar): a small floating pill, top-centre just below
 * the toolbar on desktop and just above it on phones (< 640 px, where the
 * toolbar sits at the bottom); never overlaps the toolbar or the style panel
 * (solve.css moves it aside when the panel / the round style button would be
 * under it).
 *  - While store.tool === 'solve' and nothing is being solved: the hint
 *    "Drag over a question to solve it", the field "Ask a question (optional)"
 *    and a small settings icon button that calls actions.openSolveSettings().
 *    What is typed goes with the next highlighted region; Enter (or the "Ask"
 *    button that appears with text) asks it on its own (solve/question.ts).
 *    Escape empties the field, then leaves it.
 *  - While store.solve?.phase === 'working': a spinner (CSS animation,
 *    disabled under prefers-reduced-motion), store.solve.message (fallback
 *    "Solving…") and a "Cancel" button that calls actions.cancelSolve().
 *  - While there is a thinking summary (solve/thinking.ts): "Show thinking" /
 *    "Hide thinking" for the side panel (thinkingpanel.ts) and, once the solve
 *    is over, a button that dismisses it. The summary also goes by itself: 10 s
 *    after the solve, or 2 s after the panel is closed, unless the panel is open
 *    or the chip is under the mouse or has keyboard focus.
 *  - Hidden otherwise, and always hidden in export mode.
 * DOM chrome like the toolbar: class "chrome", not part of exports.
 *
 * The progress message is announced through a separate, always-mounted,
 * visually hidden aria-live="polite" region (role="status"): a live region
 * that only appears together with its first text (the chip is display: none
 * until a solve starts) is not announced reliably. The visible copy in the
 * chip is aria-hidden while working so it is not read twice; the Cancel
 * button is described by the live region instead.
 *
 * SETTINGS DIALOG (openSolveSettingsDialog): modal built with openModal from
 * dialogs.ts (focus trap, Escape / backdrop = cancel, focus restored), title
 * "Solve settings":
 *  - "Claude API key": <input type="password" autocomplete="off" spellcheck="false">
 *    prefilled with the stored key, with a Show / Hide toggle button. While a
 *    key is stored, one line below names it in masked form ("sk-ant-…1234").
 *  - "Model": <select> of SOLVE_MODELS ("<label> — <hint>").
 *  - "Effort": <select> of SOLVE_EFFORTS.
 *  - Checkboxes "Show work", "Include graphs and diagrams", "Show thinking".
 *  - "Custom instructions": textarea (INSTRUCTIONS_MAX_CHARS), sent with every solve.
 *  - One quiet paragraph: what is sent to Anthropic's Claude API; where the key
 *    is stored (this browser, or signed in: the account on the server,
 *    encrypted); usage is billed to the key's account. Keys are created in the
 *    Claude Console
 *    (platform.claude.com), a link with target="_blank" rel="noopener noreferrer".
 *  - Buttons: "Remove key" (only when a key is stored; saves '' and resolves
 *    with the new settings; the other settings stay as they were), "Cancel",
 *    "Save" (primary). Enter in the key field saves. Saving an empty key is
 *    allowed (same as removing it).
 *  Resolves with saveSolveSettings(...)'s result, or null when cancelled.
 *  Only one instance at a time: a second call while open resolves null at once.
 *  The key is never logged and never put anywhere but the input's value.
 */
import './solve.css';
import type { App } from '../app';
import { askQuestion, questionDraft, setQuestionDraft, subscribeQuestion } from '../solve/question';
import { loadSolveSettings, maskApiKey, saveSolveSettings, solveSettingsLocation } from '../solve/settings';
import { thinkingLog } from '../solve/thinking';
import { INSTRUCTIONS_MAX_CHARS, QUESTION_MAX_CHARS, SOLVE_EFFORTS, SOLVE_MODELS, solveOptions, type SolveEffort, type SolveSettings } from '../solve/types';
import { openModal, type ModalHandle } from './dialogs';
import { h } from './dom';
import { mountThinkingPanel } from './thinkingpanel';
import { iconButton } from './widgets';

export const SOLVE_HINT_TEXT = 'Drag over a question to solve it';
export const SOLVE_QUESTION_LABEL = 'Ask a question (optional)';
const WORKING_FALLBACK = 'Solving…';
/** How long a finished thinking summary is offered: untouched, and once the panel was closed. */
const THINKING_IDLE_MS = 10_000;
const THINKING_CLOSED_MS = 2_000;
const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';

let idSeq = 0;

export function mountSolveBar(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const liveId = `solve-status-${++idSeq}`;

  const spinner = h('span', { class: 'solve-spinner', 'aria-hidden': 'true', hidden: true });
  const text = h('span', { class: 'solve-text' });
  const settingsBtn = iconButton({
    icon: 'settings',
    label: 'Solve settings',
    className: 'solve-settings-btn',
    onClick: () => actions.openSolveSettings(),
  });
  const cancelBtn = h('button', {
    type: 'button',
    class: 'btn solve-cancel',
    text: 'Cancel',
    'aria-describedby': liveId,
    hidden: true,
    onclick: () => actions.cancelSolve(),
  });
  const questionHintId = `solve-question-hint-${++idSeq}`;
  const question = h('input', {
    type: 'text',
    class: 'solve-input solve-question',
    name: 'quickwb-solve-question',
    autocomplete: 'off',
    enterkeyhint: 'send',
    maxlength: String(QUESTION_MAX_CHARS),
    placeholder: SOLVE_QUESTION_LABEL,
    'aria-label': SOLVE_QUESTION_LABEL,
    'aria-describedby': questionHintId,
  });
  const questionHint = h('span', {
    class: 'solve-sr',
    id: questionHintId,
    text: 'Highlight an area to ask about it, or press Enter to ask without one.',
  });
  const askBtn = h('button', { type: 'button', class: 'btn solve-ask', text: 'Ask', hidden: true });
  const questionBox = h('div', { class: 'solve-question-box', hidden: true }, question, askBtn, questionHint);

  const thinkingBtn = h('button', { type: 'button', class: 'btn solve-thinking-toggle', hidden: true });
  const dismissBtn = iconButton({
    icon: 'close',
    label: 'Dismiss thinking',
    className: 'solve-thinking-dismiss',
    onClick: () => {
      thinkingLog.clear();
      // The button is gone with the summary.
      if (!settingsBtn.hidden && !bar.hidden) settingsBtn.focus();
    },
  });
  dismissBtn.hidden = true;

  const chip = h(
    'div',
    { class: 'solve-chip card', role: 'group', 'aria-label': 'Solve' },
    spinner,
    text,
    questionBox,
    thinkingBtn,
    dismissBtn,
    settingsBtn,
    cancelBtn,
  );
  // Full-width, click-through positioning box; the chip is the only part that takes pointer events.
  const bar = h('div', { class: 'chrome solve-bar', hidden: true }, chip);
  const live = h('div', { class: 'solve-live', id: liveId, role: 'status', 'aria-live': 'polite' });
  root.append(bar, live);

  let expiry: number | undefined;
  let expiryDelay = THINKING_IDLE_MS;
  let expiryState = '';
  let hovered = false;
  /** (Re)start the countdown to dropping the summary, or stop it while it is in use. */
  const arm = (): void => {
    window.clearTimeout(expiry);
    if (thinkingLog.status !== 'done' || panel.isOpen || hovered || chip.querySelector(':focus-visible')) return;
    expiry = window.setTimeout(() => thinkingLog.clear(), expiryDelay);
  };
  chip.addEventListener('pointerenter', (e) => {
    // A touch leaves no pointer resting on the chip.
    hovered = e.pointerType === 'mouse';
    arm();
  });
  chip.addEventListener('pointerleave', () => {
    hovered = false;
    arm();
  });
  chip.addEventListener('focusin', arm);
  // Focus has not moved yet while focusout runs.
  chip.addEventListener('focusout', () => queueMicrotask(arm));

  const panel = mountThinkingPanel(app, root, thinkingLog, {
    onChange: () => sync(),
    focusToggle: () => thinkingBtn.focus(),
    onDismiss: () => {
      expiryDelay = THINKING_CLOSED_MS;
      arm();
    },
  });
  thinkingBtn.setAttribute('aria-controls', panel.id);
  thinkingBtn.addEventListener('click', () => panel.toggle());

  const submit = (): void => {
    const value = question.value.trim();
    if (value === '') return;
    // The field is hidden while the answer is on its way.
    question.blur();
    askQuestion(app, value);
  };
  askBtn.addEventListener('click', submit);
  question.addEventListener('input', () => setQuestionDraft(question.value));
  question.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (question.value !== '') setQuestionDraft('');
      else question.blur();
    }
  });
  const syncDraft = (): void => {
    const draft = questionDraft();
    if (question.value !== draft) question.value = draft;
    askBtn.hidden = draft.trim() === '';
  };
  subscribeQuestion(syncDraft);
  syncDraft();

  /** Write only real changes: every write to the live region is an announcement. */
  const setText = (el: HTMLElement, value: string): void => {
    if (el.textContent !== value) el.textContent = value;
  };

  function sync(): void {
    const solve = store.solve;
    const working = solve?.phase === 'working';
    const message = working ? solve.message?.trim() || WORKING_FALLBACK : '';
    setText(live, message);

    const solving = store.tool === 'solve';
    const thought = thinkingLog.status !== 'none';
    const show = store.mode !== 'export' && (working || solving || thought);
    const state = `${thinkingLog.status} ${panel.isOpen}`;
    if (state !== expiryState) {
      expiryState = state;
      expiryDelay = THINKING_IDLE_MS;
      // A hidden chip gets no pointerleave.
      if (!show) hovered = false;
      arm();
    }
    bar.hidden = !show;
    if (!show) return;

    chip.classList.toggle('working', working);
    spinner.hidden = !working;
    cancelBtn.hidden = !working;
    settingsBtn.hidden = working || !solving;
    questionBox.hidden = working || !solving;
    thinkingBtn.hidden = !thought;
    setText(thinkingBtn, panel.isOpen ? 'Hide thinking' : 'Show thinking');
    thinkingBtn.setAttribute('aria-expanded', String(panel.isOpen));
    dismissBtn.hidden = !thought || working;
    text.hidden = !working && !solving;
    setText(text, working ? message : SOLVE_HINT_TEXT);
    if (working) text.setAttribute('aria-hidden', 'true');
    else text.removeAttribute('aria-hidden');
    chip.setAttribute('aria-busy', String(working));
  }

  store.subscribe((changed) => {
    if (changed.has('tool') || changed.has('solve') || changed.has('mode')) sync();
  });
  sync();
}

/** The open settings dialog, if any (only one at a time). */
let openDialog: ModalHandle | null = null;

export function openSolveSettingsDialog(root: HTMLElement): Promise<SolveSettings | null> {
  if (openDialog) return Promise.resolve(null);

  return new Promise((resolve) => {
    const stored = loadSolveSettings();
    const hasKey = stored.apiKey !== '';
    const inAccount = solveSettingsLocation() === 'account';
    const n = ++idSeq;
    const keyId = `solve-key-${n}`;
    const modelId = `solve-model-${n}`;
    const noteId = `solve-key-note-${n}`;
    const effortId = `solve-effort-${n}`;
    const instructionsId = `solve-instructions-${n}`;
    const options = solveOptions(stored);

    let modal: ModalHandle | null = null;
    let done = false;
    const finish = (result: SolveSettings | null): void => {
      if (done) return;
      done = true;
      // Do not leave the key behind in a detached input.
      keyInput.value = '';
      openDialog = null;
      modal?.close();
      resolve(result);
    };
    const save = (apiKey: string): void =>
      finish(
        saveSolveSettings({
          apiKey,
          model: modelSelect.value,
          effort: effortSelect.value as SolveEffort,
          showWork: showWork.input.checked,
          visuals: visuals.input.checked,
          showThinking: showThinking.input.checked,
          instructions: instructions.value,
        }),
      );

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
      'aria-describedby': hasKey ? noteId : undefined,
    });
    keyInput.value = stored.apiKey;
    keyInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      save(keyInput.value);
    });

    const revealBtn = h('button', { type: 'button', class: 'solve-reveal', 'aria-controls': keyId });
    const setRevealed = (on: boolean): void => {
      keyInput.type = on ? 'text' : 'password';
      revealBtn.textContent = on ? 'Hide' : 'Show';
      revealBtn.setAttribute('aria-label', on ? 'Hide API key' : 'Show API key');
    };
    setRevealed(false);
    // A click or tap keeps the caret (and the on-screen keyboard) in the field; Tab still reaches the button.
    revealBtn.addEventListener('mousedown', (e) => e.preventDefault());
    revealBtn.addEventListener('click', () => setRevealed(keyInput.type === 'password'));

    const modelSelect = h(
      'select',
      { id: modelId, class: 'solve-input solve-select', name: 'quickwb-solve-model' },
      ...SOLVE_MODELS.map((m) => h('option', { value: m.id, text: m.hint ? `${m.label} — ${m.hint}` : m.label })),
    );
    modelSelect.value = stored.model;
    // A stored id that is no longer offered: fall back to the default (first) model.
    if (modelSelect.selectedIndex < 0) modelSelect.selectedIndex = 0;

    const effortSelect = h(
      'select',
      { id: effortId, class: 'solve-input solve-select', name: 'quickwb-solve-effort' },
      ...SOLVE_EFFORTS.map((e) => h('option', { value: e.id, text: e.label })),
    );
    effortSelect.value = options.effort;

    const checkbox = (label: string, hint: string, checked: boolean): { input: HTMLInputElement; row: HTMLElement } => {
      const hintId = `solve-hint-${++idSeq}`;
      const input = h('input', { type: 'checkbox', class: 'solve-checkbox', 'aria-describedby': hintId });
      input.checked = checked;
      const row = h(
        'div',
        { class: 'solve-option' },
        h('label', { class: 'solve-check' }, input, h('span', { text: label })),
        h('p', { class: 'solve-note', id: hintId, text: hint }),
      );
      return { input, row };
    };
    const showWork = checkbox('Show work', 'Off: only the answer, graphs and diagrams.', options.showWork);
    const visuals = checkbox('Include graphs and diagrams', 'Off: answers are text only.', options.visuals);
    const showThinking = checkbox('Show thinking', 'A summary of the model’s reasoning, in a side panel.', options.showThinking);

    const instructions = h('textarea', {
      id: instructionsId,
      class: 'solve-input solve-textarea',
      name: 'quickwb-solve-instructions',
      rows: '3',
      maxlength: String(INSTRUCTIONS_MAX_CHARS),
      placeholder: 'For example: explain like I am 14, use SI units.',
    });
    instructions.value = options.instructions;

    const removeBtn = hasKey
      ? h('button', { type: 'button', class: 'btn solve-remove', text: 'Remove key', onclick: () => finish(saveSolveSettings({ ...stored, apiKey: '' })) })
      : null;
    const cancelBtn = h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => finish(null) });
    const saveBtn = h('button', { type: 'button', class: 'btn primary', text: 'Save', onclick: () => save(keyInput.value) });

    modal = openModal(root, {
      title: 'Solve settings',
      className: 'solve-dialog',
      onCancel: () => finish(null),
      build: (titleId) => [
        h('h2', { class: 'dialog-title', id: titleId, text: 'Solve settings' }),
        h(
          'div',
          { class: 'solve-field' },
          h('label', { class: 'solve-label', for: keyId, text: 'Claude API key' }),
          h('div', { class: 'solve-key' }, keyInput, revealBtn),
          hasKey ? h('p', {
                class: 'solve-note',
                id: noteId,
                text: `Saved in ${inAccount ? 'your account' : 'this browser'}: ${maskApiKey(stored.apiKey)}`,
              }) : null,
        ),
        h(
          'div',
          { class: 'solve-field' },
          h('label', { class: 'solve-label', for: modelId, text: 'Model' }),
          h('div', { class: 'solve-select-wrap' }, modelSelect),
        ),
        h(
          'div',
          { class: 'solve-field' },
          h('label', { class: 'solve-label', for: effortId, text: 'Effort' }),
          h('div', { class: 'solve-select-wrap' }, effortSelect),
        ),
        h('div', { class: 'solve-field', role: 'group', 'aria-label': 'What to show' }, showWork.row, visuals.row, showThinking.row),
        h(
          'div',
          { class: 'solve-field' },
          h('label', { class: 'solve-label', for: instructionsId, text: 'Custom instructions' }),
          instructions,
        ),
        h(
          'p',
          { class: 'solve-about' },
          'The area you highlight, your question and your custom instructions are sent to Anthropic’s Claude API. ' +
            (inAccount
              ? 'Your key is stored in your account, encrypted on the server; requests still go from this browser straight to Anthropic, '
              : 'Your key is stored only in this browser, ') +
            'and usage is billed to the key’s account. Create a key in the Claude Console at ',
          h('a', { href: CONSOLE_KEYS_URL, target: '_blank', rel: 'noopener noreferrer', text: 'platform.claude.com' }),
          '.',
        ),
        h('div', { class: 'dialog-actions solve-actions' }, removeBtn, cancelBtn, saveBtn),
      ],
    });
    openDialog = modal;

    keyInput.focus({ preventScroll: true });
    keyInput.select();
  });
}
