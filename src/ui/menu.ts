/**
 * Top-left "hamburger" button with a dropdown menu, plus the primary Export
 * button top-right. Owner: ui-chrome agent.
 *
 * Menu items: Open..., Save to file, Export image / PDF..., Insert file...,
 * Keep tool active (checkable; the only way to reach tool lock on phones,
 * where the toolbar has no room for its button), (separator) Select all,
 * Unlock all (disabled when nothing is locked), Zoom to fit, Clear board, (separator) Theme (light/dark toggle),
 * Solve settings (API key and model of the solve tool), Keyboard shortcuts. Each row shows its shortcut on the
 * right. With a server, the account entries (app.accountMenu) follow at the end. Proper menu semantics (role=menu/menuitem, arrow-key navigation,
 * Escape closes, click outside closes, focus returns to the button).
 * Hidden in export mode (the export bar takes over).
 */
import type { App } from '../app';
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
    return [
      { label: 'Open…', icon: 'open', keys: 'Mod+O', onSelect: actions.openBoard },
      { label: 'Save to file', icon: 'download', keys: 'Mod+S', onSelect: actions.saveBoard },
      { label: 'Export PNG / PDF…', icon: 'export', keys: 'Mod+E', onSelect: actions.startExport },
      { label: 'Insert file…', icon: 'image', keys: 'I', onSelect: actions.insertFiles },
      { label: 'Keep tool active', icon: 'pin', keys: 'Q', checked: store.toolLocked, onSelect: actions.toggleToolLock },
      'separator',
      { label: 'Select all', icon: 'select', keys: 'Mod+A', disabled: empty, onSelect: actions.selectAll },
      { label: 'Unlock all', icon: 'unlock', disabled: !anyLocked, onSelect: actions.unlockAll },
      { label: 'Zoom to fit', icon: 'fit', keys: 'Shift+1', disabled: empty, onSelect: actions.zoomToFit },
      { label: 'Clear board', icon: 'trash', danger: true, disabled: empty, onSelect: actions.clearBoard },
      'separator',
      { label: dark ? 'Light theme' : 'Dark theme', icon: dark ? 'sun' : 'moon', onSelect: actions.toggleTheme },
      { label: 'Solve settings…', icon: 'settings', onSelect: actions.openSolveSettings },
      { label: 'Keyboard shortcuts', icon: 'keyboard', keys: '?', onSelect: actions.showHelp },
      ...(account.length > 0 ? ['separator' as const, ...account] : []),
    ];
  };

  const open = (focusFirst: boolean): void => {
    if (handle) return;
    const r = menuWrap.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    button.classList.add('open');
    handle = openMenu({
      root,
      entries: entries(),
      label: 'Main menu',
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

  const exportBtn = h(
    'button',
    { type: 'button', class: 'btn primary export-btn', onclick: () => actions.startExport() },
    icon('export', 18),
    h('span', { class: 'btn-label', text: 'Export' }),
  );
  setTip(exportBtn, 'Export image or PDF', 'Mod+E', 'left');

  const menuWrap = h('div', { class: 'chrome menu-wrap card' }, button);
  const exportWrap = h('div', { class: 'chrome export-wrap' }, exportBtn);
  root.append(menuWrap, exportWrap);

  const sync = (): void => {
    const exporting = store.mode === 'export';
    menuWrap.hidden = exporting;
    exportWrap.hidden = exporting;
    if (exporting) handle?.close(false);
  };
  sync();
  store.subscribe((changed) => {
    if (changed.has('mode')) sync();
  });
}
