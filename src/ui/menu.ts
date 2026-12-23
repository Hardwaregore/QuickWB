/**
 * Top-left "hamburger" button with a dropdown menu, plus the Share button
 * top-right. Owner: ui-chrome agent.
 *
 * Share: Export lives inside it. The button mounted here is for a board that
 * cannot be shared with people (this browser's own boards, a link guest): it
 * opens a small menu with "Export PNG / PDF…" and "Save to file". An account
 * board replaces it with its own Share button, which opens the Share dialog
 * (collab/sharedialog.ts) with the same Export button in it.
 *
 * Menu items: Home (all boards), (separator) Open..., Save to file, Export image / PDF...,
 * Insert file..., Insert graph, Keep tool active (checkable; the only way to reach tool lock on phones,
 * where the toolbar has no room for its button), (separator) Select all,
 * Unlock all (disabled when nothing is locked), Zoom to fit, Clear board, (separator) Theme (light/dark toggle),
 * Scroll wheel (opens a small menu: automatic / always zooms / always pans),
 * Solve settings (API key and model of the solve tool), Keyboard shortcuts. Each row shows its current shortcut on the
 * right. With a server, the account entries (app.accountMenu) follow at the end. Proper menu semantics (role=menu/menuitem, arrow-key navigation,
 * Escape closes, click outside closes, focus returns to the button).
 * Hidden in export mode (the export bar takes over). On a view-only board
 * (store.readOnly) the entries that change the board are left out.
 */
import type { App } from '../app';
import { setWheelMode, WHEEL_MODES, wheelMode } from '../core/appprefs';
import { h } from './dom';
import { icon } from './icons';
import { iconButton, openMenu, setTip, type MenuEntry, type MenuHandle } from './widgets';

export function mountMenu(app: App, root: HTMLElement): void {
  const { store, actions } = app;
  let handle: MenuHandle | null = null;

  const button = iconButton({ icon: 'menu', label: 'Menu', tipPos: 'right', className: 'menu-btn' });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');

  const entries = (): MenuEntry[] => {
    const dark = store.theme === 'dark';
    const empty = store.elements.length === 0;
    const anyLocked = store.elements.some((el) => el.locked);
    const account = app.accountMenu?.() ?? [];
    const wheel = WHEEL_MODES.find((m) => m.mode === wheelMode()) ?? WHEEL_MODES[0];
    const edit = !store.readOnly;
    const all: (MenuEntry | false)[] = [
      // A guest through a share link has only this board (collab/guestboard.ts).
      !app.linkGuest && { label: 'Home — all boards', icon: 'boards', command: 'home', onSelect: actions.goHome },
      !app.linkGuest && 'separator',
      edit && { label: 'Open…', icon: 'open', command: 'openBoard', onSelect: actions.openBoard },
      { label: 'Save to file', icon: 'download', command: 'saveBoard', onSelect: actions.saveBoard },
      { label: 'Export PNG / PDF…', icon: 'export', command: 'export', onSelect: actions.startExport },
      edit && { label: 'Insert file…', icon: 'image', command: 'insertFiles', onSelect: actions.insertFiles },
      edit && { label: 'Insert graph', icon: 'graph', command: 'insertGraph', onSelect: actions.insertGraph },
      edit && { label: 'Keep tool active', icon: 'pin', command: 'toggleToolLock', checked: store.toolLocked, onSelect: actions.toggleToolLock },
      'separator',
      { label: 'Select all', icon: 'select', command: 'selectAll', disabled: empty, onSelect: actions.selectAll },
      edit && { label: 'Unlock all', icon: 'unlock', disabled: !anyLocked, onSelect: actions.unlockAll },
      { label: 'Zoom to fit', icon: 'fit', command: 'zoomToFit', disabled: empty, onSelect: actions.zoomToFit },
      edit && { label: 'Clear board', icon: 'trash', danger: true, disabled: empty, onSelect: actions.clearBoard },
      'separator',
      { label: dark ? 'Light theme' : 'Dark theme', icon: dark ? 'sun' : 'moon', onSelect: actions.toggleTheme },
      { label: `Scroll wheel: ${wheel.label}`, icon: 'mouse', onSelect: openWheelMenu },
      { label: 'Solve settings…', icon: 'settings', onSelect: actions.openSolveSettings },
      { label: 'Keyboard shortcuts', icon: 'keyboard', command: 'help', onSelect: actions.showHelp },
      ...(account.length > 0 ? ['separator' as const, ...account] : []),
    ];
    return all.filter((e): e is MenuEntry => e !== false);
  };

  /** Show a menu under the menu button. */
  const show = (items: readonly MenuEntry[], label: string, focusFirst: boolean): void => {
    const r = menuWrap.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    button.classList.add('open');
    handle = openMenu({
      root,
      entries: items,
      label,
      x: r.left,
      y: r.bottom + 8,
      ignoreOutside: [button],
      focusFirst,
      returnFocus: button,
      className: 'main-menu',
      onClose: () => {
        handle = null;
        button.setAttribute('aria-expanded', 'false');
        button.classList.remove('open');
      },
    });
  };

  const open = (focusFirst: boolean): void => {
    if (!handle) show(entries(), 'Main menu', focusFirst);
  };

  function openWheelMenu(): void {
    const current = wheelMode();
    show(
      [
        { kind: 'heading', text: 'Scroll wheel' },
        ...WHEEL_MODES.map(
          (m): MenuEntry => ({ label: m.label, checked: m.mode === current, radio: true, onSelect: () => setWheelMode(m.mode) }),
        ),
        { kind: 'note', text: 'Automatic: a mouse wheel zooms, a trackpad scroll pans. A PDF always scrolls.' },
      ],
      'Scroll wheel',
      false,
    );
    handle?.el.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
  }

  button.addEventListener('click', (e) => {
    if (handle) handle.close(false);
    // detail === 0: activated from the keyboard, so start on the first item.
    else open(e.detail === 0);
  });
  button.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open(true);
    }
  });

  // Share: for a board without people to share it with, the ways to hand it on.
  let shareHandle: MenuHandle | null = null;
  const shareBtn = h(
    'button',
    { type: 'button', class: 'btn primary export-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    icon('export', 18),
    h('span', { class: 'btn-label', text: 'Share' }),
  );
  setTip(shareBtn, 'Share: export or save to a file', undefined, 'left');
  const openShare = (focusFirst: boolean): void => {
    if (shareHandle) return;
    const r = shareBtn.getBoundingClientRect();
    shareBtn.setAttribute('aria-expanded', 'true');
    shareHandle = openMenu({
      root,
      entries: [
        { label: 'Export PNG / PDF…', icon: 'export', command: 'export', onSelect: actions.startExport },
        { label: 'Save to file', icon: 'download', command: 'saveBoard', onSelect: actions.saveBoard },
      ],
      label: 'Share',
      // Under the button; openMenu keeps it on screen at the right edge.
      x: r.left,
      y: r.bottom + 8,
      ignoreOutside: [shareBtn],
      focusFirst,
      returnFocus: shareBtn,
      className: 'export-menu',
      onClose: () => {
        shareHandle = null;
        shareBtn.setAttribute('aria-expanded', 'false');
      },
    });
  };
  shareBtn.addEventListener('click', (e) => {
    if (shareHandle) shareHandle.close(false);
    else openShare(e.detail === 0);
  });
  shareBtn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openShare(true);
    }
  });

  const menuWrap = h('div', { class: 'chrome menu-wrap card' }, button);
  const exportWrap = h('div', { class: 'chrome export-wrap' }, shareBtn);
  root.append(menuWrap, exportWrap);

  const sync = (): void => {
    const exporting = store.mode === 'export';
    menuWrap.hidden = exporting;
    exportWrap.hidden = exporting;
    if (exporting) {
      handle?.close(false);
      shareHandle?.close(false);
    }
  };
  sync();
  store.subscribe((changed) => {
    if (changed.has('mode')) sync();
  });
}
