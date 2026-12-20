/**
 * AI: the settings of Solve (and of everything else that asks Claude). The
 * API key, model, effort and custom instructions are one form with a Save
 * button, stored in the account the way the board stores them
 * (solve/settings.ts, then the settings writer). The switches under it apply
 * at once, like the quick switches in the Solve bar's menu.
 *
 * WHOSE KEY: above the form is a slot for "use my own key / use an
 * organization's shared keys"; see KeySourceSlot. renderKeySource (below) fills
 * it by default: one choice per organization the user is an active member of
 * whose shared keys grant them anything (api.orgs.list + api.keys.pool), with
 * what is left today. Without such an organization the slot stays hidden.
 * provideKeySource() can replace it.
 */
import type { PoolStatus } from '../../../server/protocol-ai';
import type { OrgSummary } from '../../../server/protocol-sharing';
import { chosenOrg, poolLeftToday } from '../../solve/keysource';
import { h } from '../../ui/dom';
import { loadSolveSettings, maskApiKey, saveSolveSettings } from '../../solve/settings';
import { INSTRUCTIONS_MAX_CHARS, SOLVE_EFFORTS, SOLVE_MODELS, solveOptions, type SolveEffort, type SolveOptions } from '../../solve/types';
import { button, card, cardFooter, externalLink, field, fieldRow, inlineStatus, note, revealInput, sectionHeader, select, setBusy, skeleton, switchRow, textArea, textInput } from '../page/kit';
import type { AccountSection, SectionContext } from './index';
import type { KeySourceSetting } from '../../solve/types';

const CONSOLE_KEYS_URL = 'https://platform.claude.com/settings/keys';

/** What the key-source control gets to work with. */
export interface KeySourceSlot {
  /** Empty, above the "Key and model" card: put the control here (a card() from the kit). */
  readonly el: HTMLElement;
  readonly ctx: SectionContext;
  /**
   * Show or fold away the field for the user's own key: call it with false
   * while an organization's keys are chosen, so only what applies is on screen.
   */
  showOwnKey(show: boolean): void;
}

type KeySourceRenderer = (slot: KeySourceSlot) => void | (() => void);

const OWN_LABEL = 'My own key';
const TOOL_NAMES = { solve: 'Solve', handwriting: 'handwriting to LaTeX', annotate: 'writing on the board', figures: 'LaTeX figures' } as const;

/** An organization whose shared keys grant the user something, with their pool there. */
interface PooledOrg {
  readonly org: OrgSummary;
  readonly pool: PoolStatus;
}

/** The organizations to offer: active memberships whose keys grant the user anything. One that cannot be read is left out. */
async function pooledOrgs(ctx: SectionContext): Promise<PooledOrg[]> {
  const orgs = (await ctx.api.orgs.list()).filter((org) => org.status === 'active');
  const read = await Promise.all(
    orgs.map((org) =>
      ctx.api.keys.pool(org.id).then(
        (pool): PooledOrg | null => (pool.keys > 0 ? { org, pool } : null),
        () => null,
      ),
    ),
  );
  return read.filter((x): x is PooledOrg => x !== null);
}

/** The hint under the choice: what an organization's keys leave today, and what it turned off for them. */
function poolHint(pool: PoolStatus): string {
  const off = (Object.keys(TOOL_NAMES) as (keyof typeof TOOL_NAMES)[]).filter((tool) => !pool.tools.includes(tool)).map((tool) => TOOL_NAMES[tool]);
  const left = poolLeftToday(pool);
  return off.length > 0 ? `${left} Turned off with these keys: ${off.join(', ')}.` : `${left} Requests go through this QuickWB server and are paid from the organization’s keys.`;
}

/**
 * The default key-source control: a select of "My own key" and each
 * organization with shared keys for the user. Choosing saves at once (like
 * the switches). Hidden while loading, and for good when there is nothing to
 * choose (unless the saved choice names an organization that is gone, which
 * it then says).
 */
export const renderKeySource: KeySourceRenderer = ({ el, ctx, showOwnKey }) => {
  let gone = false;
  const chosen = chosenOrg(loadSolveSettings());
  showOwnKey(chosen === null);
  const heading = { title: 'Whose key', description: 'Use your own Claude API key, or one of your organizations’ shared keys.' };
  // An organization is chosen, so the card will be there: hold its place while loading. Otherwise it may never appear.
  el.replaceChildren(...(chosen !== null ? [card(heading, skeleton({ lines: 1 }))] : []));
  el.hidden = chosen === null;
  void pooledOrgs(ctx).then(
    (offered) => {
      if (gone) return;
      const stale = chosen !== null && !offered.some((o) => o.org.id === chosen);
      // The organization's keys are no longer there: the own key stands in (solve/keysource.ts), so show its field.
      if (stale) showOwnKey(true);
      if (offered.length === 0 && !stale) {
        el.hidden = true;
        return;
      }
      const control = select<KeySourceSetting>({
        name: 'quickwb-key-source',
        options: [{ value: 'own', label: OWN_LABEL }, ...offered.map((o) => ({ value: `org:${o.org.id}` as const, label: `${o.org.name} (shared keys)` }))],
        value: chosen !== null && !stale ? `org:${chosen}` : 'own',
      });
      const hintFor = (value: KeySourceSetting): string => {
        const pick = offered.find((o) => `org:${o.org.id}` === value);
        if (pick) return poolHint(pick.pool);
        return stale
          ? 'The organization’s shared keys you chose are no longer available to you, so your own key is used.'
          : 'Requests go from this browser straight to Anthropic, billed to your key.';
      };
      const choice = field(control.el, { label: 'Key used for AI', hint: hintFor(control.value) });
      const status = inlineStatus();
      control.input.addEventListener('change', () => {
        const value = control.value;
        saveSolveSettings({ ...loadSolveSettings(), keySource: value });
        showOwnKey(value === 'own');
        choice.setHint(value === 'own' ? 'Requests go from this browser straight to Anthropic, billed to your key.' : hintFor(value));
        status.say('Saving…');
        void ctx.settled().then((ok) => status.say(ok ? 'Saved' : 'Not saved yet. It is kept and retried.', ok ? 'ok' : 'problem'));
      });
      el.replaceChildren(
        card({ ...heading, actions: [status.el] }, choice.el),
      );
      el.hidden = false;
    },
    (err: unknown) => {
      if (gone || ctx.failed(err)) return;
      // Only the choice is missing: the own-key form below still works, so it stays on screen.
      el.hidden = true;
      showOwnKey(true);
      console.warn('Could not list the organizations’ shared keys', err);
    },
  );
  return () => {
    gone = true;
  };
};

let keySource: KeySourceRenderer | null = renderKeySource;

/**
 * Fill the slot for choosing whose key AI requests use (AccountSettings.keySource:
 * 'own', or 'org:<id>' for an organization's shared keys). Call it once at
 * start-up, before the account page is mounted; `render` runs every time the
 * AI section opens and may return a cleanup.
 */
export function provideKeySource(render: KeySourceRenderer | null): void {
  keySource = render;
}

type Switchable = 'showWork' | 'visuals' | 'annotate' | 'showThinking';

const SWITCHES: readonly { readonly key: Switchable; readonly label: string; readonly hint: string }[] = [
  { key: 'showWork', label: 'Show the work', hint: 'The steps that lead to the answer, not only the answer.' },
  { key: 'visuals', label: 'Graphs and diagrams', hint: 'Solve adds a graph or a drawing when it helps.' },
  { key: 'annotate', label: 'Write and draw on the board', hint: 'Solve may put answers beside each problem and mark up what you highlighted.' },
  { key: 'showThinking', label: 'Show thinking', hint: 'A summary of the model’s reasoning while it works.' },
];

export const ai: AccountSection = {
  id: 'ai',
  label: 'AI',
  icon: 'solve',
  group: 'you',
  visible: () => true,
  mount(container, ctx) {
    const stored = loadSolveSettings();
    const options = solveOptions(stored);

    // ------------------------------------------------------------ key, model, effort, instructions
    const keyInput = textInput({
      type: 'password',
      class: 'acct-mono',
      // Not a login: keep browsers and password managers from offering to fill or save it.
      name: 'quickwb-api-key',
      autocomplete: 'off',
      'data-1p-ignore': 'true',
      'data-lpignore': 'true',
      'data-bwignore': 'true',
      'data-form-type': 'other',
      placeholder: 'sk-ant-…',
    });
    keyInput.value = stored.apiKey;
    const keyNote = h('p', { class: 'acct-note', hidden: true });
    const showKeyNote = (key: string): void => {
      keyNote.hidden = key === '';
      keyNote.textContent = key === '' ? '' : `Saved in your account: ${maskApiKey(key)}`;
    };
    showKeyNote(stored.apiKey);
    const keyField = field(revealInput(keyInput, 'API key'), {
      label: 'Claude API key',
      hint: h('span', null, 'Kept in your account, encrypted on the server. You make one in the ', externalLink('Claude Console', CONSOLE_KEYS_URL), '.'),
    });
    const ownKey = h('div', { class: 'acct-stack' }, keyField.el, keyNote);

    const model = select({
      name: 'quickwb-solve-model',
      options: SOLVE_MODELS.map((m) => ({ value: m.id, label: m.hint ? `${m.label} — ${m.hint}` : m.label })),
      value: stored.model,
    });
    const effort = select<SolveEffort>({ name: 'quickwb-solve-effort', options: SOLVE_EFFORTS.map((e) => ({ value: e.id, label: e.label })), value: options.effort });
    const instructions = textArea({
      name: 'quickwb-solve-instructions',
      maxlength: String(INSTRUCTIONS_MAX_CHARS),
      spellcheck: 'true',
      placeholder: 'For example: explain like I am 14, use SI units.',
    });
    instructions.value = options.instructions;

    const status = inlineStatus('qwb-saved');
    const saveButton = button({ label: 'Save', kind: 'primary', type: 'submit' });
    const removeButton = button({ label: 'Remove key', kind: 'quiet-danger', onClick: () => save('') });
    removeButton.hidden = stored.apiKey === '';

    /** What the account has, to tell unsaved changes by. */
    let base = { apiKey: stored.apiKey, model: model.value, effort: effort.value, instructions: options.instructions };
    const sync = (): void => {
      ctx.dirty('ai', keyInput.value !== base.apiKey || model.value !== base.model || effort.value !== base.effort || instructions.value !== base.instructions);
    };
    function save(apiKey: string): void {
      // The switches below are kept as they are.
      const next = saveSolveSettings({ ...loadSolveSettings(), apiKey, model: model.value, effort: effort.value, instructions: instructions.value });
      const kept = solveOptions(next);
      keyInput.value = next.apiKey;
      instructions.value = kept.instructions;
      showKeyNote(next.apiKey);
      removeButton.hidden = next.apiKey === '';
      base = { apiKey: next.apiKey, model: model.value, effort: effort.value, instructions: kept.instructions };
      sync();
      status.say('Saving…');
      setBusy(saveButton, true);
      void ctx.settled().then((ok) => {
        setBusy(saveButton, false);
        status.say(ok ? 'Saved to your account.' : 'Not saved yet. It is kept and retried.', ok ? 'ok' : 'problem');
      });
    }

    const form = h(
      'form',
      { class: 'acct-form', novalidate: true },
      ownKey,
      fieldRow(field(model.el, { label: 'Model' }).el, field(effort.el, { label: 'Effort', hint: 'Higher takes longer and uses more of your key.' }).el),
      field(instructions, { label: 'Custom instructions', optional: true, hint: 'Sent with every question.' }).el,
      cardFooter(status.el, removeButton, saveButton),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      save(keyInput.value);
    });
    form.addEventListener('input', sync);
    form.addEventListener('change', sync);

    // ------------------------------------------------------------ switches
    const switched = inlineStatus();
    const flip = (key: Switchable, on: boolean): void => {
      const change: Partial<SolveOptions> = { [key]: on };
      saveSolveSettings({ ...loadSolveSettings(), ...change });
      switched.say('Saving…');
      void ctx.settled().then((ok) => switched.say(ok ? 'Saved' : 'Not saved yet. It is kept and retried.', ok ? 'ok' : 'problem'));
    };
    const switches = SWITCHES.map((s) => switchRow({ label: s.label, hint: s.hint, checked: options[s.key], onChange: (on) => flip(s.key, on) }).el);

    // ------------------------------------------------------------ whose key
    const slot = h('div', { class: 'acct-slot', dataset: { slot: 'key-source' }, hidden: keySource === null });
    const slotCleanup = keySource?.({ el: slot, ctx, showOwnKey: (show) => (ownKey.hidden = !show) });

    container.append(
      sectionHeader({ title: 'AI', description: 'Claude answers Solve questions and turns handwriting into LaTeX. Choose the key it uses and how answers are made.' }),
      slot,
      card({ title: 'Key and model' }, form),
      card({ title: 'Answers', description: 'What Solve puts on the board. These apply at once.', actions: [switched.el], flush: true }, h('div', { class: 'acct-switches' }, ...switches)),
      note(
        'What you highlight, your question and your custom instructions are sent to Anthropic’s Claude API. With your own key, requests go from this browser straight to Anthropic and are billed to the key’s account.',
      ),
    );
    return () => slotCleanup?.();
  },
};
