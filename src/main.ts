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
import { currentStartRoute, HOME, localTarget, parseHash, recall, showRoute, watchRoute } from './home/route';
import { startHome } from './home/start';
import { startAccount } from './account/startaccount';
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
import type { Rect } from './core/types';
import { SolveSession } from './solve/session';
import { setPendingSelection } from './solve/question';
import { SOLVE_SIGN_IN_NOTE, solveAvailable } from './solve/settings';
import { mountGraphEditor } from './graph/editor';
import { graphFromText } from './graph/fromtext';
import { exportAnnotatedPdf, selectedPdfAsset } from './pdf/export';
import { ToolController } from './tools/controller';
import { mountContextMenu } from './ui/contextmenu';
import { confirmDialog, initHelp, initToasts } from './ui/dialogs';
import { chromeFreeArea } from './ui/dom';
import { mountExportBar } from './ui/exportbar';
import { mountMenu } from './ui/menu';
import { initShortcuts } from './ui/shortcuts';
import { mountSolveBar } from './ui/solvebar';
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
  if (route.view === 'account') {
    canvas.hidden = true;
    return startAccount(ui, visit);
  }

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
      persisted = await initPersistence(store, localTarget(named, remembered, lost));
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

  /** Solve needs an account; say so instead of doing nothing. */
  const solveAllowed = (): boolean => {
    if (solveAvailable()) return true;
    app.toast(SOLVE_SIGN_IN_NOTE, 'error');
    return false;
  };
  const solveSession = new SolveSession(app, {});
  /** A selection for the next question, drawn on the board; the card asks for the question. */
  const holdSolveSelection = (rect: Rect): void => {
    store.setSolve({ rect, phase: 'ready' });
    setPendingSelection(rect);
  };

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
    groupSelection: () => act.groupSelection(store),
    ungroupSelection: () => act.ungroupSelection(store),
    unlockElement: (id) => act.unlockElement(store, id),
    unlockAll: () => act.unlockAll(store),
    copy: () => copySelection(app),
    cut: () => cutSelection(app),
    paste: () => pasteFromMenu(app),
    reorder: (direction) => act.reorderSelection(store, direction),
    nudge: (dx, dy) => act.nudgeSelection(store, dx, dy),
    setStyle: (patch) => act.applyStyle(store, patch),
    setTool: (tool) => {
      if (tool !== 'solve') return store.setTool(tool);
      if (!solveAllowed()) return;
      // What was selected becomes the selection of the question (the tool itself holds none).
      const box = store.tool === 'solve' ? null : contentBounds(store.selectedElements());
      store.setTool('solve');
      if (box) holdSolveSelection(expandRect(box, Math.max(box.w, box.h) * 0.04));
    },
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
    insertGraph: () => {
      const area = chromeFreeArea(store.viewport.w, store.viewport.h);
      // With a text box selected (typically an equation), plot what it says.
      const selected = store.selectedElements();
      const text = selected.length === 1 && selected[0].type === 'text' ? selected[0].text : null;
      if (text === null || text.trim() === '') return act.insertGraph(store, area);
      const content = graphFromText(text);
      if (!content) app.toast('That text cannot be graphed, so here is a blank graph.');
      act.insertGraph(store, area, content ?? undefined);
    },
    goHome: () => view.goHome(),
    cancelExport: () => endExport(store),
    downloadFile: (id) => downloadFileElement(app, id),
    showHelp,
    solveRegion: (region) => void solveSession.start(region),
    // The selection waits for its question (or Send).
    solveSelection: () => {
      if (store.selectedElements().length > 0) actions.setTool('solve');
    },
    cancelSolve: () => solveSession.cancel(),
    openSolveSettings: () => {
      if (solveAllowed()) actions.openAccount();
    },
    openAccount: () => view.openAccount(),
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
