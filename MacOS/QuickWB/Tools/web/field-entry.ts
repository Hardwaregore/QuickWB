/**
 * Entry of QuickWB/Resources/mathfield.html: the web app's own equation field
 * (src/ui/equationfield.ts, MathLive) in a web view of the Mac app, driven by
 * Board/Editors/EquationField.swift. The parts of src/ui/texteditor.ts and
 * src/graph/editor.ts that listen to the field itself are here; what they do
 * with the board is in Swift. Rebuild with Tools/build-web-bundles.sh.
 */
import type { MathfieldElement } from 'mathlive';
import { typedTex } from '../../../../src/math/equation';
import { closeEquationKeyboard, createEquationField, loadEquationField, setUpEquationField } from '../../../../src/ui/equationfield';
import './field.css';

interface Handler {
  postMessage(message: unknown): void;
}
const handler = (window as unknown as { webkit?: { messageHandlers?: { field?: Handler } } }).webkit?.messageHandlers?.field;
const post = (message: Record<string, unknown>): void => handler?.postMessage({ ...message, session });

/** Where the field sits on the page, and how it looks (src/ui/texteditor.ts, place()). */
interface Place {
  /** Page px of the element's top-left corner, about which it is turned. */
  readonly x: number;
  readonly y: number;
  /** Of a row of the graph panel; 0: as wide as the formula. */
  readonly width: number;
  readonly rotation: number;
  readonly scale: number;
  readonly fontSize: number;
  readonly color: string;
  readonly opacity: number;
  /** The part of the page that is on screen: left, top, right, bottom. The page is larger than what is seen of it. */
  readonly view: readonly [number, number, number, number];
}
let seen: Place['view'] = [0, 0, innerWidth, innerHeight];

// MathLive hangs its list above the caret when there is less room below, by the height of the page: by what is seen of it.
Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => seen[1] + seen[3] });

/** Keep the list of commands on screen, but never over what is typed. */
function keepList(): void {
  const list = document.getElementById('mathlive-suggestion-popover');
  if (!list?.classList.contains('is-visible')) return;
  const { left, top, width } = list.getBoundingClientRect();
  const x = Math.max(seen[0], Math.min(left, seen[2] - width));
  if (Math.abs(x - left) > 0.5) list.style.left = `${x}px`;
  if (field && top < seen[1] && list.classList.contains('bottom-tip')) {
    list.classList.remove('ML__popover--reverse-direction', 'bottom-tip');
    list.classList.add('top-tip');
    list.style.top = `${field.getBoundingClientRect().bottom + 15}px`;
  }
  // It scrolls when all of it does not fit.
  const items = list.querySelector('ul');
  const room = seen[3] - list.getBoundingClientRect().top;
  if (items && list.classList.contains('top-tip') && room < items.offsetHeight) items.style.maxHeight = `${Math.max(100, room)}px`;
}

let session = 0;
let field: MathfieldElement | null = null;
let shadow: MathfieldElement | null = null;
let watcher: ResizeObserver | null = null;
const wrap = document.createElement('div');
document.body.append(wrap);

interface LatexAtom {
  value: string;
  mode?: string;
  readonly type?: string;
  readonly isSuggestion?: boolean;
}

/**
 * equationValue(field) without touching the field: what it will hold once a half-typed \command is turned into
 * what it means. The app has to know it at any time, because it cannot wait for an answer when editing ends.
 */
function finalValue(mf: MathfieldElement): string {
  if (mf.mode !== 'latex') return mf.getValue('latex-expanded');
  if (!shadow) {
    shadow = createEquationField();
    if (!shadow) return mf.getValue('latex-expanded');
    shadow.className = 'shadow';
    shadow.setAttribute('aria-hidden', 'true');
    shadow.tabIndex = -1;
    document.body.append(shadow);
  }
  // What is being typed is left out of the value, unless it is said to be mathematics. (Not public API: checked.)
  const model = (mf as unknown as { _mathfield?: { model?: { atoms?: readonly LatexAtom[] } } })._mathfield?.model;
  const atoms = model?.atoms ?? [];
  const guesses = atoms.filter((a) => a.isSuggestion === true).map((atom) => ({ atom, value: atom.value }));
  const group = atoms.find((a) => a.type === 'latexgroup');
  for (const g of guesses) g.atom.value = '';
  if (group) group.mode = 'math';
  const typed = mf.getValue('latex-expanded');
  if (group) group.mode = 'latex';
  for (const g of guesses) g.atom.value = g.value;
  shadow.setValue(typed, { silenceNotifications: true });
  return shadow.getValue('latex-expanded');
}

/** The boxes that take the pointer: the field, and MathLive's list of suggestions. In page px. */
function boxes(mf: MathfieldElement): Record<string, unknown> {
  const popover = document.getElementById('mathlive-suggestion-popover');
  const r = popover?.classList.contains('is-visible') ? popover.getBoundingClientRect() : null;
  return {
    // Before scaling and turning, from the element's corner.
    left: mf.offsetLeft,
    top: mf.offsetTop,
    width: mf.offsetWidth,
    height: mf.offsetHeight,
    popover: r && r.width > 0 ? [r.left, r.top, r.width, r.height] : null,
  };
}

const report = (type: string): void => {
  const mf = field;
  if (!mf) return;
  post({ type, value: mf.getValue('latex-expanded'), final: finalValue(mf), latex: mf.mode === 'latex', ...boxes(mf) });
};
/** After the page has been laid out (MathLive draws a frame later). */
const reportSoon = (): void => {
  requestAnimationFrame(() => requestAnimationFrame(() => report('state')));
};

function stops(mf: MathfieldElement): void {
  mf.addEventListener('input', () => {
    report('input');
    reportSoon();
  });
  for (const type of ['mode-change', 'selection-change']) {
    mf.addEventListener(type, () => {
      report('state');
      reportSoon();
    });
  }
  // Tab past the last slot: on to the style panel (or back into the text, which is this field).
  mf.addEventListener('move-out', (e) => {
    const direction = (e as CustomEvent<{ direction?: string }>).detail?.direction;
    if (direction !== 'forward' && direction !== 'backward') return;
    if (tab === null) return;
    e.preventDefault();
    post({ type: 'tab', backwards: tab });
  });
}

/** While a Tab key press is being handled: whether Shift was down. */
let tab: boolean | null = null;

/** Keys that end the editing: runs before the field's own handlers. */
function keys(mf: MathfieldElement, row: boolean): void {
  wrap.onkeydown = null;
  const onKey = (e: KeyboardEvent): void => {
    if (e.isComposing || e.keyCode === 229) return;
    tab = e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey ? e.shiftKey : null;
    if (tab !== null) {
      const now = tab;
      setTimeout(() => {
        if (tab === now) tab = null;
      }, 0);
    }
    const mod = e.ctrlKey || e.metaKey;
    const latex = mf.mode === 'latex';
    // No event says what is typed after a backslash.
    if (latex || e.key === '\\') {
      setTimeout(() => report('state'), 0);
      reportSoon();
    }
    let done: string | null = null;
    if (row) {
      if (e.key === 'Enter' && !latex) done = 'commit';
      else if (e.key === 'Escape' && !latex) done = 'revert';
    } else if (e.key === 'Enter' ? mod || (!e.shiftKey && !latex) : e.key === 'Escape' && !latex) {
      done = 'done';
    }
    if (done === null) return;
    e.preventDefault();
    e.stopPropagation();
    report('state');
    post({ type: done });
  };
  wrap.addEventListener('keydown', onKey, { capture: true, signal: aborter.signal });
}

let aborter = new AbortController();

const api = {
  /** Put a new field on the page. Its state follows as a message. */
  open(id: number, tex: string, row: boolean, label: string, place: Place): boolean {
    api.close();
    session = id;
    const mf = createEquationField();
    if (!mf) return false;
    aborter = new AbortController();
    field = mf;
    mf.setAttribute('aria-label', label);
    // There is a keyboard.
    mf.mathVirtualKeyboardPolicy = 'manual';
    if (row) mf.className = 'graph-input graph-expr graph-math';
    wrap.className = row ? 'row' : 'text-editor';
    api.place(place);
    wrap.append(mf);
    setUpEquationField(mf, tex);
    keys(mf, row);
    stops(mf);
    watcher = new ResizeObserver(() => report('state'));
    watcher.observe(mf);
    report('open');
    reportSoon();
    return true;
  },
  place(p: Place): void {
    seen = p.view;
    wrap.style.left = `${p.x}px`;
    wrap.style.top = `${p.y}px`;
    wrap.style.width = p.width > 0 ? `${p.width}px` : '';
    wrap.style.transform = `rotate(${p.rotation}rad) scale(${p.scale})`;
    if (!field) return;
    field.style.fontSize = `${p.fontSize}px`;
    field.style.color = p.color;
    field.style.opacity = String(p.opacity);
  },
  /**
   * Take the keyboard; `typed` was typed before the field could. `at`: put the cursor at this page point.
   * The app holds back what is typed until 'focused': a field may not take the focus for a few frames.
   */
  focus(typed: string, at: readonly [number, number] | null, tries = 40): void {
    const mf = field;
    if (!mf) return;
    mf.focus();
    if (!(document.activeElement === mf && document.hasFocus()) && tries > 0) {
      const now = session;
      setTimeout(() => {
        if (session === now) api.focus(typed, at, tries - 1);
      }, 8);
      return;
    }
    if (at) {
      const offset = mf.getOffsetFromPoint(at[0], at[1], { bias: 0 });
      if (offset >= 0) mf.position = offset;
    }
    if (typed !== '') {
      mf.executeCommand(['insert', typedTex(typed), { selectionMode: 'placeholder', format: 'latex' }]);
      report('input');
    }
    post({ type: 'focused' });
    reportSoon();
  },
  setValue(tex: string): void {
    field?.setValue(tex, { silenceNotifications: true });
    report('state');
    reportSoon();
  },
  command(name: string): void {
    field?.executeCommand(name as 'undo');
    reportSoon();
  },
  close(): void {
    aborter.abort();
    watcher?.disconnect();
    watcher = null;
    if (field) closeEquationKeyboard();
    field?.remove();
    field = null;
    tab = null;
  },
};
(window as unknown as Record<string, unknown>)['quickwb'] = api;

// MathLive's list comes, goes and moves on its own.
new MutationObserver((changes) => {
  if (changes.some((c) => c.target instanceof Element && c.target.id === 'mathlive-suggestion-popover')) {
    keepList();
    report('state');
  }
}).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'], subtree: true });

// The page is a part of the board: no menu of its own beyond the app's, nothing dropped on it.
for (const type of ['dragover', 'drop']) document.addEventListener(type, (e) => e.preventDefault());

void loadEquationField().then((loaded) => {
  // All fonts first: a formula must not be drawn in others for a moment.
  if (loaded) void Promise.allSettled([...document.fonts].map((f) => f.load())).then(() => post({ type: 'loaded' }));
  else post({ type: 'failed' });
});
