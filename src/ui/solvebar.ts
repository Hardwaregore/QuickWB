/**
 * Solve chrome: the status chip and the settings dialog. Owner: solve-ui agent.
 *
 * SOLVE CARD (mountSolveBar): a floating rounded rectangle, top-centre just
 * below the toolbar on desktop and just above it on phones (< 640 px, where
 * the toolbar sits at the bottom); never overlaps the toolbar or the style
 * panel (solve.css moves it aside when the panel / the round style button
 * would be under it).
 *  - While store.tool === 'solve' and nothing is being solved: a big, oval
 *    question field, and under it "Add selection" (an area picked with the
 *    drag gesture, or what was selected when the tool was chosen; shown as a
 *    removable "Selection" while there is one), the quick settings button
 *    (show work / graphs / thinking in a small dialog, with a link to the
 *    account page) and Send.
 *    Send / Enter asks: about the selection when there is one (with or without
 *    a question), else about what is in view (a question is needed).
 *    Dragging over the board with an empty field keeps the selection and moves
 *    focus to the field, to add a question; with a question typed it is sent
 *    on release (solve/question.ts, tools/solve.ts). Escape empties the field,
 *    then drops the selection, then leaves it.
 *  - While store.solve?.phase === 'working': a spinner (CSS animation,
 *    disabled under prefers-reduced-motion), store.solve.message (fallback
 *    "Solving…") and a "Cancel" button that calls actions.cancelSolve().
 *  - While there is a thinking summary (solve/thinking.ts): "Show thinking" /
 *    "Hide thinking" for the side panel (thinkingpanel.ts) and, once the solve
 *    is over, a button that dismisses it. The summary also goes by itself: 10 s
 *    after the solve, or 2 s after the panel is closed, unless the panel is open
 *    or the card is under the mouse or has keyboard focus.
 *  - Hidden otherwise, and always hidden in export mode.
 * DOM chrome like the toolbar: class "chrome", not part of exports.
 *
 * The progress message is announced through a separate, always-mounted,
 * visually hidden aria-live="polite" region (role="status"): a live region
 * that only appears together with its first text is not announced reliably.
 * The visible copy is aria-hidden while working so it is not read twice.
 *
 * QUICK SETTINGS (openSolveSettingsDialog): a small modal with the three
 * switches "Show work", "Include graphs and diagrams" and "Show thinking"
 * (saved as they are switched) and a link to the Solve settings on the account
 * page (API key, model, effort, custom instructions). Only one at a time.
 */
import './solve.css';
import type { App } from '../app';
import { armQuestion, askQuestion, pendingSelection, questionDraft, setPendingSelection, setQuestionDraft, subscribeQuestion } from '../solve/question';
import { loadSolveSettings, saveSolveSettings } from '../solve/settings';
import { thinkingLog } from '../solve/thinking';
import { QUESTION_MAX_CHARS, solveOptions } from '../solve/types';
import { openModal, type ModalHandle } from './dialogs';
import { icon } from './icons';
import { h } from './dom';
import { mountThinkingPanel } from './thinkingpanel';
import { iconButton } from './widgets';

export const SOLVE_QUESTION_LABEL = 'Ask a question';
const WORKING_FALLBACK = 'Solving…';
/** How long a finished thinking summary is offered: untouched, and once the panel was closed. */
const THINKING_IDLE_MS = 10_000;
const THINKING_CLOSED_MS = 2_000;

let idSeq = 0;

export function mountSolveBar(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  const liveId = `solve-status-${++idSeq}`;

  const spinner = h('span', { class: 'solve-spinner', 'aria-hidden': 'true', hidden: true });
  const text = h('span', { class: 'solve-text' });
  const settingsBtn = iconButton({
    icon: 'settings',
    label: 'Quick settings',
    className: 'solve-settings-btn',
    onClick: () => void openSolveSettingsDialog(root, () => actions.openSolveSettings()),
  });
  const cancelBtn = h('button', {
    type: 'button',
    class: 'btn solve-cancel',
    text: 'Cancel',
    'aria-describedby': liveId,
    hidden: true,
    onclick: () => actions.cancelSolve(),
  });
  const question = h('textarea', {
    class: 'solve-input solve-question',
    name: 'quickwb-solve-question',
    autocomplete: 'off',
    enterkeyhint: 'send',
    rows: '1',
    maxlength: String(QUESTION_MAX_CHARS),
    placeholder: SOLVE_QUESTION_LABEL,
    'aria-label': SOLVE_QUESTION_LABEL,
  });
  const selectionBtn = h('button', { type: 'button', class: 'btn solve-selection' });
  const sendBtn = iconButton({ icon: 'send', label: 'Send', className: 'solve-send primary' });
  const questionBox = h(
    'div',
    { class: 'solve-question-box', hidden: true },
    question,
    h('div', { class: 'solve-actions-row' }, selectionBtn, h('span', { class: 'solve-spacer' }), settingsBtn, sendBtn),
  );

  const thinkingBtn = h('button', { type: 'button', class: 'btn solve-thinking-toggle', hidden: true });
  const dismissBtn = iconButton({
    icon: 'close',
    label: 'Dismiss thinking',
    className: 'solve-thinking-dismiss',
    onClick: () => {
      thinkingLog.clear();
      // The button is gone with the summary.
      if (!bar.hidden) question.focus();
    },
  });
  dismissBtn.hidden = true;

  const chip = h(
    'div',
    { class: 'solve-chip card', role: 'group', 'aria-label': 'Solve' },
    h('div', { class: 'solve-status-row' }, spinner, text, thinkingBtn, dismissBtn, cancelBtn),
    questionBox,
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

  const send = (): void => {
    const value = question.value.trim();
    const selected = pendingSelection();
    if (selected) {
      // The question (maybe none) goes with the selection.
      setQuestionDraft(question.value);
      armQuestion();
      setPendingSelection(null);
      store.setSolve(null);
      // The field is hidden while the answer is on its way.
      question.blur();
      if (!store.toolLocked) store.setTool('select');
      actions.solveRegion(selected);
      return;
    }
    if (value === '') {
      app.toast('Type a question, or drag over the board to add a selection.');
      return;
    }
    question.blur();
    askQuestion(app, value);
  };
  sendBtn.addEventListener('click', send);
  selectionBtn.addEventListener('click', () => {
    if (pendingSelection()) {
      setPendingSelection(null);
      question.focus();
      return;
    }
    // Nothing is selected while the Solve tool is active, so the area is dragged out on the board.
    question.blur();
    app.toast('Drag over the board to add a selection.');
  });
  /** One line high until the text needs more (CSS caps it). */
  const fit = (): void => {
    question.style.height = 'auto';
    if (question.scrollHeight > question.clientHeight) question.style.height = `${question.scrollHeight}px`;
    else question.style.height = '';
  };
  question.addEventListener('input', () => {
    setQuestionDraft(question.value);
    fit();
  });
  question.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      send();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (question.value !== '') setQuestionDraft('');
      else if (pendingSelection()) setPendingSelection(null);
      else question.blur();
    }
  });
  let heldSelection: object | null = null;
  const syncDraft = (): void => {
    const draft = questionDraft();
    if (question.value !== draft) {
      question.value = draft;
      fit();
    }
    const selected = pendingSelection();
    // The selection is drawn on the board, as long as nothing else owns the highlight.
    if (selected) {
      if (store.solve?.phase !== 'working' && !(store.solve?.phase === 'selecting')) store.setSolve({ rect: selected, phase: 'ready' });
    } else if (store.solve?.phase === 'ready') store.setSolve(null);
    selectionBtn.textContent = '';
    selectionBtn.classList.toggle('on', selected !== null);
    selectionBtn.append(icon(selected ? 'close' : 'crop', 16), h('span', { text: selected ? 'Selection' : 'Add selection' }));
    selectionBtn.setAttribute('aria-label', selected ? 'Remove the selection' : 'Add a selection');
    // A new selection asks for its question.
    if (selected && selected !== heldSelection && !bar.hidden) question.focus({ preventScroll: true });
    heldSelection = selected;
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

    // Just a status (working, or the thinking toggle): the small pill, not the card with the question box.
    chip.classList.toggle('working', working || !solving);
    spinner.hidden = !working;
    cancelBtn.hidden = !working;
    questionBox.hidden = working || !solving;
    thinkingBtn.hidden = !thought;
    setText(thinkingBtn, panel.isOpen ? 'Hide thinking' : 'Show thinking');
    thinkingBtn.setAttribute('aria-expanded', String(panel.isOpen));
    dismissBtn.hidden = !thought || working;
    text.hidden = !working;
    setText(text, working ? message : '');
    if (working) text.setAttribute('aria-hidden', 'true');
    else text.removeAttribute('aria-hidden');
    chip.classList.toggle('has-status', working || thought);
    chip.setAttribute('aria-busy', String(working));
  }

  store.subscribe((changed) => {
    // Leaving the Solve tool drops a selection nobody is going to ask about.
    if (changed.has('tool') && store.tool !== 'solve' && pendingSelection() && store.solve?.phase !== 'working') setPendingSelection(null);
    if (changed.has('tool') || changed.has('solve') || changed.has('mode')) sync();
  });
  sync();
}

/** The open settings dialog, if any (only one at a time). */
let openDialog: ModalHandle | null = null;

/** The switches that change with every question; the rest of Solve's settings are on the account page. */
export function openSolveSettingsDialog(root: HTMLElement, openAccount: () => void): Promise<void> {
  if (openDialog) return Promise.resolve();
  return new Promise((resolve) => {
    const options = solveOptions(loadSolveSettings());
    const checkbox = (label: string, hint: string, checked: boolean, change: (on: boolean) => void): HTMLElement => {
      const hintId = `solve-hint-${++idSeq}`;
      const input = h('input', { type: 'checkbox', class: 'solve-checkbox', 'aria-describedby': hintId });
      input.checked = checked;
      input.addEventListener('change', () => change(input.checked));
      return h(
        'div',
        { class: 'solve-option' },
        h('label', { class: 'solve-check' }, input, h('span', { text: label })),
        h('p', { class: 'solve-note', id: hintId, text: hint }),
      );
    };
    // Each switch is saved as it is flipped; the other settings are read afresh so none is overwritten.
    const set = (patch: Partial<ReturnType<typeof loadSolveSettings>>): void => void saveSolveSettings({ ...loadSolveSettings(), ...patch });
    let modal: ModalHandle | null = null;
    const finish = (): void => {
      openDialog = null;
      modal?.close();
      resolve();
    };
    modal = openModal(root, {
      title: 'Solve quick settings',
      className: 'solve-dialog',
      onCancel: finish,
      build: (titleId) => [
        h('h2', { class: 'dialog-title', id: titleId, text: 'Quick settings' }),
        h(
          'div',
          { class: 'solve-field', role: 'group', 'aria-label': 'What to show' },
          checkbox('Show work', 'Off: only the answer, graphs and diagrams.', options.showWork, (on) => set({ showWork: on })),
          checkbox('Include graphs and diagrams', 'Off: answers are text only.', options.visuals, (on) => set({ visuals: on })),
          checkbox('Write and draw on the board', 'Solve may write answers onto the question, and change or remove what is there when you ask it to. Off: answers go beside the question, and nothing on the board is touched.', options.annotate, (on) => set({ annotate: on })),
          checkbox('Show thinking', 'A summary of the model’s reasoning, in a side panel.', options.showThinking, (on) => set({ showThinking: on })),
        ),
        h(
          'p',
          { class: 'solve-about' },
          'Your API key, the model, effort and custom instructions are in the ',
          h('button', {
            type: 'button',
            class: 'qwb-link',
            text: 'Solve settings of your account',
            onclick: () => {
              finish();
              openAccount();
            },
          }),
          '.',
        ),
        h('div', { class: 'dialog-actions solve-actions' }, h('button', { type: 'button', class: 'btn primary', text: 'Done', onclick: finish })),
      ],
    });
    openDialog = modal;
    // Inside the dialog, so that Escape and Tab reach it.
    modal.dialog.focus({ preventScroll: true });
  });
}
