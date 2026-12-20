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
  SHARED_OPEN_NOTE,
} from './io/files';
import { initPersistence, mountOtherTabNotice, type PersistenceInit } from './io/persist';
import { throttle, VIEW_ONLY_MESSAGE } from './collab/livestatus';
import { mountGuestBoard, showGuestBoard } from './collab/guestboard';
import { openShareLink, type GuestVisit } from './collab/shareopen';
import { Board } from './render/board';
import { ImageCache } from './render/images';
import type { Rect } from './core/types';
import { SolveSession } from './solve/session';
import { solveBlock } from './solve/availability';
import { boardAi, checkKeySource } from './solve/keysource';
import { HandwritingSession, mountHandwritingStatus } from './solve/handwriting';
import { setPendingSelection } from './solve/question';
import { loadSolveSettings, SOLVE_AVAILABILITY_EVENT, SOLVE_SIGN_IN_NOTE, solveAvailable } from './solve/settings';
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

/** What a viewer of a shared board is told when they try to change it (the same words as on opening it). */
const VIEW_ONLY_NOTE = VIEW_ONLY_MESSAGE;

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
  /** The board the address names (a share link: the one it opens). */
  let boardId: string | null = route.view === 'board' ? route.id : null;

  // Keep the document theme attribute in sync with the store.
  const applyTheme = (): void => {
    document.documentElement.dataset.theme = store.theme;
  };
  applyTheme();
  store.subscribe((changed) => {
    if (changed.has('theme')) applyTheme();
    if (changed.has('assets')) images.prune();
  });

  // Solve wiring: can the server compile LaTeX figures (SessionInfo.features.latex)? Asked while the
  // board loads; false when signed out, unknown or slow to answer.
  const latexAsked: Promise<boolean> =
    visit.startup.kind === 'user'
      ? Promise.race([
          visit.api.session().then(
            (info) => info.features.latex,
            () => false,
          ),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
        ])
      : Promise.resolve(false);

  // A share link (collab/shareopen.ts): signed in, it is joined and opens as an account board
  // (the address is #board/<id> now); otherwise the board opens as a guest, live.
  let guest: GuestVisit | null = null;
  if (route.view === 'share') {
    const opened = await openShareLink(ui, visit, route.token);
    if (opened.kind === 'member') boardId = opened.boardId;
    else guest = opened.guest;
  }

  // Signed in, the board comes from the server and never touches this browser's storage.
  const session = guest ? null : await openAccountBoard(ui, visit, store, boardId);
  if (guest) showGuestBoard(store, guest);

  // Otherwise restore the autosaved board before anything renders (gives up on a hanging IndexedDB).
  let persisted: PersistenceInit | null = null;
  // A guest's board is the link's: this browser's own boards are not touched.
  if (!session && !guest) {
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
  // Solve wiring: figures only when signed in on a server that can compile them.
  const latexOn = session ? await latexAsked : false;

  const board = new Board(canvas, store, images);
  const toast = initToasts(ui);
  const showHelp = initHelp(ui);

  const app = {
    store,
    images,
    board,
    toast,
    confirm: (opts) => confirmDialog(ui, opts),
    // A guest through a share link has no home page (menu.ts, home/topbar.ts).
    ...(guest ? { linkGuest: true } : {}),
  } as App;

  // View only (a viewer of a shared board): the store refuses every change (store.ts); say why, once in a while.
  const viewNoteDue = throttle(4000);
  store.onRefused = () => {
    if (viewNoteDue()) app.toast(VIEW_ONLY_NOTE);
  };
  /** Commands that change the board do nothing on a view-only board but say why (before any file picker or work). */
  const editing =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      if (store.readOnly) store.onRefused?.();
      else fn(...args);
    };

  /** Solve needs an account; say so instead of doing nothing. */
  const solveAllowed = (): boolean => {
    if (solveAvailable()) return true;
    app.toast(SOLVE_SIGN_IN_NOTE, 'error');
    return false;
  };
  // Solve wiring (solve/keysource.ts boardAi): the tools off on this board (BoardRecord.aiOff) plus
  // those the chosen organization's shared keys do not allow, and api.latex for figures when the
  // server can compile them. A local (signed-out) board has none of it.
  // Live wiring: rebuilt from every fresh read of the board's record (signedin.ts onRecord), so a
  // change of the organization's AI tools shows without a reload; the sessions read it through these.
  const latex = session && latexOn ? (source: string) => session.api.latex(source) : null;
  // A guest through a share link: the board's AI-off list too (no pooled keys, no figures: they need an account).
  let ai = boardAi({ aiOff: session?.board.aiOff ?? guest?.board.aiOff ?? [], latex });
  const onRecord = (record: { readonly aiOff: Parameters<typeof boardAi>[0]['aiOff'] }): void => {
    ai = boardAi({ aiOff: record.aiOff, latex });
    // The toolbar's Solve button shows whether Solve is off here.
    window.dispatchEvent(new Event(SOLVE_AVAILABILITY_EVENT));
  };
  if (session) session.onRecord = onRecord;
  const disabledTools = (): ReturnType<typeof ai.disabledTools> => ai.disabledTools();
  const offReason = (tool: Parameters<typeof ai.offReason>[0]): string | null => ai.offReason(tool);
  const solveSession = new SolveSession(app, {
    boardId: () => session?.board.meta.id ?? guest?.board.meta.id ?? null,
    offReason,
    deps: { disabledTools, renderLatex: latex ?? undefined },
  });
  const handwriting = new HandwritingSession(app, {
    boardId: () => session?.board.meta.id ?? guest?.board.meta.id ?? null,
    disabledTools,
    offReason,
    onStatus: mountHandwritingStatus(ui, () => handwriting.cancel()),
  });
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
    deleteSelection: editing(() => act.deleteSelection(store)),
    duplicateSelection: editing(() => act.duplicateSelection(store)),
    selectAll: () => act.selectAll(store),
    lockSelection: editing(() => act.lockSelection(store)),
    groupSelection: editing(() => act.groupSelection(store)),
    ungroupSelection: editing(() => act.ungroupSelection(store)),
    unlockElement: editing((id: string) => act.unlockElement(store, id)),
    unlockAll: editing(() => act.unlockAll(store)),
    copy: () => copySelection(app),
    cut: editing(() => cutSelection(app)),
    paste: editing(() => pasteFromMenu(app)),
    reorder: editing((direction: Parameters<Actions['reorder']>[0]) => act.reorderSelection(store, direction)),
    nudge: editing((dx: number, dy: number) => act.nudgeSelection(store, dx, dy)),
    setStyle: editing((patch: Parameters<Actions['setStyle']>[0], opts?: Parameters<Actions['setStyle']>[1]) => act.applyStyle(store, patch, opts)),
    setTool: (tool) => {
      if (tool !== 'solve') return store.setTool(tool);
      // Solve wiring (solve/availability.ts, the toolbar shows the same): say why instead of arming the tool.
      const blocked = solveBlock({ signedIn: solveAvailable(), readOnly: store.readOnly, ai });
      if (blocked?.kind === 'view') return store.onRefused?.();
      if (blocked?.kind === 'signin') return void solveAllowed();
      if (blocked) return app.toast(blocked.reason);
      // What was selected becomes the selection of the question (the tool itself holds none).
      const box = store.tool === 'solve' ? null : contentBounds(store.selectedElements());
      store.setTool('solve');
      if (box) holdSolveSelection(expandRect(box, Math.max(box.w, box.h) * 0.04));
    },
    solveUnavailable: () => solveBlock({ signedIn: solveAvailable(), readOnly: store.readOnly, ai })?.reason ?? null,
    toggleToolLock: () => store.setToolLocked(!store.toolLocked),
    zoomIn: () => act.zoomStep(store, 1),
    zoomOut: () => act.zoomStep(store, -1),
    zoomReset: () => act.zoomReset(store),
    zoomToFit: () => act.zoomToFit(store, chromeFreeArea(store.viewport.w, store.viewport.h)),
    toggleTheme: () => store.setTheme(store.theme === 'dark' ? 'light' : 'dark'),
    insertFiles: editing(() => void insertFilesDialog(app)),
    importFiles: (files, at) => void importFiles(app, files, at),
    openBoard: editing(() => {
      // It would replace the board for everyone on it (io/files.ts openBoardFile says the same for a drop).
      if (store.access === 'live') return app.toast(SHARED_OPEN_NOTE, 'error');
      void openBoardDialog(app);
    }),
    saveBoard: () => void saveBoardFile(app),
    clearBoard: editing(() => {
      if (store.elements.length === 0) return;
      void app
        .confirm({
          title: 'Clear the board?',
          message:
            store.access === 'live'
              ? 'Everything on the board is removed for everyone on it. You can undo this.'
              : 'Everything on the board will be removed. You can undo this.',
          confirmLabel: 'Clear board',
          danger: true,
        })
        .then((ok) => {
          if (ok) act.clearBoard(store);
        });
    }),
    startExport: () => {
      if (store.mode === 'export') return;
      // With a PDF page selected, "Export" means that PDF, annotations and all.
      const pdf = selectedPdfAsset(store);
      if (pdf) void exportAnnotatedPdf(app, pdf);
      else beginExport(store);
    },
    insertGraph: editing(() => {
      const area = chromeFreeArea(store.viewport.w, store.viewport.h);
      // With a text box selected (typically an equation), plot what it says.
      const selected = store.selectedElements();
      const text = selected.length === 1 && selected[0].type === 'text' ? selected[0].text : null;
      if (text === null || text.trim() === '') return act.insertGraph(store, area);
      const content = graphFromText(text);
      if (!content) app.toast('That text cannot be graphed, so here is a blank graph.');
      act.insertGraph(store, area, content ?? undefined);
    }),
    goHome: () => view.goHome(),
    cancelExport: () => endExport(store),
    downloadFile: (id) => downloadFileElement(app, id),
    showHelp,
    solveRegion: editing((region: Rect) => void solveSession.start(region)),
    // The selection waits for its question (or Send).
    solveSelection: editing(() => {
      if (store.selectedElements().length > 0) actions.setTool('solve');
    }),
    cancelSolve: () => solveSession.cancel(),
    handwritingToLatex: editing(() => void handwriting.start()),
    handwritingUnavailable: () => (store.readOnly ? VIEW_ONLY_NOTE : handwriting.unavailableReason()),
    openSolveSettings: () => {
      // The key, effort and instructions are in the account page's AI section.
      if (solveAllowed()) view.openAccount('ai');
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
  const account = guest ? null : mountAccount(app, ui, visit, session, persisted, top);
  const view = guest
    ? mountGuestBoard({ app, root: ui, top, visit, guest, onRecord })
    : mountBoardView({
        app,
        top,
        account,
        persisted,
        boardId: session?.board.meta.id ?? persisted?.boardId ?? null,
      });

  // Solve wiring: the chosen organization's shared keys may be gone (left it, no keys any more): say so,
  // and what is used instead (solve/keysource.ts checkKeySource).
  if (session) {
    void checkKeySource(session.api, loadSolveSettings()).then((note) => {
      if (note) app.toast(note);
    });
  }

  // Handy for debugging and for the e2e tests.
  (window as unknown as { __quickwb: App }).__quickwb = app;
  document.documentElement.dataset.ready = 'true';
}

void start();
