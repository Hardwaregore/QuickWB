/**
 * Entry point: shows the home page or a board (home/route.ts); for a board,
 * builds the App object and mounts every module.
 * Wiring only -- behaviour lives in the modules.
 */
import './styles.css';
import './ui/editing.css';

import { detectAccount, mountAccount, openAccountBoard } from './account/account';
import type { Actions, App } from './app';
import * as act from './core/actions';
import { contentBounds } from './core/elements';
import { expandRect } from './core/geometry';
import { Store } from './core/store';
import { mountBoardView } from './home/board';
import { currentStartRoute, HOME, parseHash, recall, showRoute, watchRoute } from './home/route';
import { startHome } from './home/start';
import { mountTopBar } from './home/topbar';
import { copySelection, cutSelection, initClipboard, pasteFromMenu } from './io/clipboard';
import { beginExport, endExport } from './io/export';
import {
  downloadFileElement,
  importFiles,
  initDragAndDrop,
  insertFilesDialog,
  openBoardDialog,
  saveBoardFile,
} from './io/files';
import { initPersistence, mountOtherTabNotice, type PersistenceInit } from './io/persist';
import { Board } from './render/board';
import { ImageCache } from './render/images';
import { SolveSession } from './solve/session';
import { mountGraphEditor } from './graph/editor';
import { exportAnnotatedPdf, selectedPdfAsset } from './pdf/export';
import { ToolController } from './tools/controller';
import { mountContextMenu } from './ui/contextmenu';
import { confirmDialog, initHelp, initToasts } from './ui/dialogs';
import { chromeFreeArea } from './ui/dom';
import { mountExportBar } from './ui/exportbar';
import { mountMenu } from './ui/menu';
import { initShortcuts } from './ui/shortcuts';
import { mountSolveBar, openSolveSettingsDialog } from './ui/solvebar';
import { mountStylePanel } from './ui/stylepanel';
import { initTextEditor } from './ui/texteditor';
import { mountToolbar } from './ui/toolbar';
import { mountZoomControls } from './ui/zoom';

async function start(): Promise<void> {
  // The address names the view; without one (the site was just opened), the last one.
  const named = parseHash(location.hash);
  const route = currentStartRoute();
  const remembered = recall().route;
  watchRoute();

  const canvas = document.getElementById('board') as HTMLCanvasElement;
  const ui = document.getElementById('ui') as HTMLElement;

  const showHome = async (visit: Awaited<ReturnType<typeof detectAccount>>): Promise<void> => {
    canvas.hidden = true;
    await startHome(ui, visit);
  };
  const visit = await detectAccount();
  if (route.view === 'home') return showHome(visit);

  const store = new Store();
  const images = new ImageCache(store.assets);

  // Keep the document theme attribute in sync with the store.
  const applyTheme = (): void => {
    document.documentElement.dataset.theme = store.theme;
  };
  applyTheme();
  store.subscribe((changed) => {
    if (changed.has('theme')) applyTheme();
    if (changed.has('assets')) images.prune();
  });

  // Signed in, the board comes from the server and never touches this browser's storage.
  const session = await openAccountBoard(ui, visit, store, route.id);

  // Otherwise restore the autosaved board before anything renders (gives up on a hanging IndexedDB).
  let persisted: PersistenceInit | null = null;
  if (!session) {
    // With a server that lost or refused the session, the address may still name an account board.
    const lost = visit.startup.kind === 'expired' || visit.startup.kind === 'offline';
    try {
      persisted = await initPersistence(store, {
        boardId: !lost && named?.view === 'board' ? named.id : null,
        remembered: remembered?.view === 'board' ? remembered.id : null,
      });
    } catch (err) {
      console.warn('Persistence unavailable', err);
    }
    // No such board (any more): show those there are.
    if (persisted?.missing) {
      showRoute(HOME, 'replace');
      return showHome(visit);
    }
  }
  applyTheme();

  const board = new Board(canvas, store, images);
  const toast = initToasts(ui);
  const showHelp = initHelp(ui);

  const app = {
    store,
    images,
    board,
    toast,
    confirm: (opts) => confirmDialog(ui, opts),
  } as App;

  const solveSession = new SolveSession(app, { openSettings: () => openSolveSettingsDialog(ui) });

  const actions: Actions = {
    // Undo during a drag cancels just the drag (it holds pre-gesture originals).
    undo: () => {
      if (!app.tools.cancelGesture()) store.undo();
    },
    redo: () => {
      if (!app.tools.cancelGesture()) store.redo();
    },
    deleteSelection: () => act.deleteSelection(store),
    duplicateSelection: () => act.duplicateSelection(store),
    selectAll: () => act.selectAll(store),
    lockSelection: () => act.lockSelection(store),
    unlockElement: (id) => act.unlockElement(store, id),
    unlockAll: () => act.unlockAll(store),
    copy: () => copySelection(app),
    cut: () => cutSelection(app),
    paste: () => pasteFromMenu(app),
    reorder: (direction) => act.reorderSelection(store, direction),
    nudge: (dx, dy) => act.nudgeSelection(store, dx, dy),
    setStyle: (patch) => act.applyStyle(store, patch),
    setTool: (tool) => store.setTool(tool),
    toggleToolLock: () => store.setToolLocked(!store.toolLocked),
    zoomIn: () => act.zoomStep(store, 1),
    zoomOut: () => act.zoomStep(store, -1),
    zoomReset: () => act.zoomReset(store),
    zoomToFit: () => act.zoomToFit(store, chromeFreeArea(store.viewport.w, store.viewport.h)),
    toggleTheme: () => store.setTheme(store.theme === 'dark' ? 'light' : 'dark'),
    insertFiles: () => void insertFilesDialog(app),
    importFiles: (files, at) => void importFiles(app, files, at),
    openBoard: () => void openBoardDialog(app),
    saveBoard: () => void saveBoardFile(app),
    clearBoard: () => {
      if (store.elements.length === 0) return;
      void app
        .confirm({
          title: 'Clear the board?',
          message: 'Everything on the board will be removed. You can undo this.',
          confirmLabel: 'Clear board',
          danger: true,
        })
        .then((ok) => {
          if (ok) act.clearBoard(store);
        });
    },
    startExport: () => {
      if (store.mode === 'export') return;
      // With a PDF page selected, "Export" means that PDF, annotations and all.
      const pdf = selectedPdfAsset(store);
      if (pdf) void exportAnnotatedPdf(app, pdf);
      else beginExport(store);
    },
    insertGraph: () => act.insertGraph(store, chromeFreeArea(store.viewport.w, store.viewport.h)),
    goHome: () => view.goHome(),
    cancelExport: () => endExport(store),
    downloadFile: (id) => downloadFileElement(app, id),
    showHelp,
    solveRegion: (region) => void solveSession.start(region),
    solveSelection: () => {
      const box = contentBounds(store.selectedElements());
      if (!box) return;
      // A little air around the selection, relative to its size (zoom-independent).
      void solveSession.start(expandRect(box, Math.max(box.w, box.h) * 0.04));
    },
    cancelSolve: () => solveSession.cancel(),
    openSolveSettings: () => void openSolveSettingsDialog(ui),
  };
  (app as { actions: Actions }).actions = actions;
  (app as { tools: App['tools'] }).tools = new ToolController(canvas, app);

  mountMenu(app, ui);
  mountToolbar(app, ui);
  mountStylePanel(app, ui);
  mountZoomControls(app, ui);
  mountExportBar(app, ui);
  mountSolveBar(app, ui);
  mountContextMenu(app, ui, canvas);
  initTextEditor(app, ui);
  initShortcuts(app);
  mountGraphEditor(app, ui);
  initClipboard(app);
  initDragAndDrop(app, ui);
  if (persisted?.otherTabOpen) mountOtherTabNotice(ui, persisted.autosaving);
  const top = mountTopBar(app, ui);
  const account = mountAccount(app, ui, visit, session, persisted, top);
  const view = mountBoardView({
    app,
    top,
    account,
    persisted,
    boardId: session?.board.meta.id ?? persisted?.boardId ?? null,
  });

  // Handy for debugging and for the e2e tests.
  (window as unknown as { __quickwb: App }).__quickwb = app;
  document.documentElement.dataset.ready = 'true';
}

void start();
