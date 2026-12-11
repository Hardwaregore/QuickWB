/**
 * Bottom-left cluster: undo / redo, and zoom out / zoom label / zoom in / fit.
 * Owner: ui-chrome agent.
 *
 * The label shows formatZoom(store.camera.z); clicking it resets to 100%.
 * Undo / redo are disabled per store.canUndo / canRedo. Stays visible in
 * export mode except undo/redo. On narrow screens it sits above the toolbar or
 * collapses to stay out of the way.
 */
import type { App } from '../app';
import { formatZoom } from '../core/camera';
import { h } from './dom';
import { iconButton, setTip } from './widgets';

export function mountZoomControls(app: App, root: HTMLElement): void {
  const { store, actions } = app;

  const undo = iconButton({ icon: 'undo', label: 'Undo', keys: 'Mod+Z', tipPos: 'top', onClick: () => actions.undo() });
  const redo = iconButton({ icon: 'redo', label: 'Redo', keys: 'Mod+Shift+Z', tipPos: 'top', onClick: () => actions.redo() });
  const history = h('div', { class: 'cluster-group history-group' }, undo, redo);

  const zoomOut = iconButton({ icon: 'minus', label: 'Zoom out', keys: 'Mod+-', tipPos: 'top', className: 'zoom-step', onClick: () => actions.zoomOut() });
  const zoomIn = iconButton({ icon: 'plus', label: 'Zoom in', keys: 'Mod+=', tipPos: 'top', className: 'zoom-step', onClick: () => actions.zoomIn() });
  const label = h('button', { type: 'button', class: 'zoom-label', onclick: () => actions.zoomReset() });
  setTip(label, 'Reset zoom to 100%', 'Mod+0', 'top');
  const fit = iconButton({ icon: 'fit', label: 'Zoom to fit', keys: 'Shift+1', tipPos: 'top', className: 'zoom-fit', onClick: () => actions.zoomToFit() });
  const zoom = h('div', { class: 'cluster-group zoom-group' }, zoomOut, label, zoomIn, fit);

  const cluster = h(
    'div',
    { class: 'chrome zoom-cluster card', role: 'toolbar', 'aria-label': 'History and zoom' },
    history,
    h('div', { class: 'cluster-sep', 'aria-hidden': 'true' }),
    zoom,
  );

  const help = iconButton({ icon: 'help', label: 'Help & shortcuts', keys: '?', tipPos: 'left', onClick: () => actions.showHelp() });
  const helpWrap = h('div', { class: 'chrome help-wrap card' }, help);

  root.append(cluster, helpWrap);

  const sync = (changed?: ReadonlySet<string>): void => {
    if (!changed || changed.has('camera')) {
      const text = formatZoom(store.camera.z);
      label.textContent = text;
      label.setAttribute('aria-label', `Zoom ${text}. Reset to 100%`);
    }
    if (!changed || changed.has('history') || changed.has('elements')) {
      undo.disabled = !store.canUndo;
      redo.disabled = !store.canRedo;
    }
    if (!changed || changed.has('mode')) {
      const exporting = store.mode === 'export';
      cluster.classList.toggle('exporting', exporting);
      history.hidden = exporting;
    }
  };
  sync();
  store.subscribe((changed) => sync(changed));
}
