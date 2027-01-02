import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Eraser,
  FolderInput,
  Languages,
  Loader2,
  Megaphone,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Replace,
  RotateCcw,
  ScrollText,
  Send,
  Lock,
  LockOpen,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import {
  deleteBlock,
  getChapter,
  editBlocks,
  getPage,
  getPageChecks,
  PAGE_IMAGES,
  pageFileUrl,
  placeText,
  publishPage,
  rerunPage,
  stopPageRun,
  runStage,
  listFonts,
  type BlockPatch,
  type TextStyle,
  type PageImage,
  type StudioPageDetail,
  type PageChecks,
  getWorkspace,
} from "../api";
import { PageReportsList } from "./StudioReportsPage";
import { ActionsMenu, type MenuAction } from "../components/ActionsMenu";
import { useLockToggle } from "../hooks/useLockToggle";
import { StageSummary } from "../studio/editor/StageSummary";
import { AddToGlossaryDialog, GlossaryTargetContext, type GlossaryTarget } from "../studio/editor/AddToGlossary";
import { ChapterPicker } from "../components/ChapterPicker";
import { FinalizeDialog } from "../components/FinalizeDialog";
import { DiscardPageDialog } from "../components/DiscardPageDialog";
import { useConfirm } from "../components/ConfirmDialog";
import { usePageJobEvents } from "../hooks/usePageJobEvents";
import { isTyping } from "../studio/canvas/config";
import { useToast } from "../components/Toast";

import { pageTurner } from "../studio/canvas/page-turner";
import { PageCanvas, type PageCanvasHandle } from "../studio/canvas/PageCanvas";
import { buildLettering, relayoutBlock, useInstalledFonts, useTypesetter } from "../studio/text/typesetter";
import { placementOf, type StyleLook } from "../../src/shared/text-styles";
import type { Orientation } from "../../src/shared/typeset";
import { orientationStep, sizeStep } from "../studio/editor/style-steps";
import { keyboardOnPage, ownsArrowKeys, plainKeyAction, stepBlock } from "../studio/editor/editor-keys";
import { LetteringContext, type LetteringContextValue } from "../studio/editor/lettering-context";
import { StylesPanel } from "../studio/editor/StylesPanel";
import { readToolset, saveToolset, toolsetScope } from "../studio/toolset";
import { useEditorPage, useEditorStore } from "../stores/editor";
import { ProcessingOverlay, StageCompare, FinalizedView } from "../studio/editor/views";
import { useHeldWhile, useImageVersions } from "../studio/editor/image-versions";
import { BlockRow, readTranslateClean, type QuickClean } from "../studio/editor/BlockRows";
import { BlockWindow } from "../studio/editor/BlockWindow";
import { WindowArea, type WindowPlace } from "../studio/canvas/BlockWindowFrame";
import { adjacentBlock, blockOrder, windowStep } from "../studio/editor/block-list";
import { newOpening, shownPage, usePageDrafts, useTextDrafts } from "../studio/editor/text-drafts";
import { TextSaver, UnsavedTextError } from "../studio/editor/text-save";
import { useCanvasStore } from "../stores/canvas";
import { HistoryPanel } from "../studio/editor/HistoryPanel";
import { TuningPanel } from "../studio/editor/TuningPanel";
import { SentNotesPanel } from "../studio/editor/SentNotesPanel";
import { BlockSaveContext, saveBlockNow, type SaveBlock } from "../studio/editor/block-save";
import { FindReplaceDialog } from "../studio/editor/FindReplaceDialog";
import { ChecksPanel, GroupChecks, publishWarning, type CheckScope } from "../studio/editor/ChecksPanel";

/** Keys whose shortcut may be held down: the text size's. */
const REPEATABLE_KEYS = new Set(["+", "=", "-"]);
/** How far one press of the size keys moves a block's text size, in page pixels. */
const SIZE_STEP = 1;
const MIN_SIZE = 6, MAX_SIZE = 400;

/** How the orientation shortcut names what it chose. */
const ORIENTATION_NAMES: Record<Orientation, string> = { auto: "Auto", horizontal: "Horizontal", sideways: "Sideways", stacked: "Stacked" };

/** How the shortcuts' modifier is written on this machine. */
const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

const isBusy = (status: string | undefined) => status === "queued" || status === "running";

/** The stage that writes each page image; the original is always there. */
const IMAGE_STAGE: Partial<Record<PageImage, string>> = {
  "overlay.png": "detect",
  "mask.png": "detect",
  "clean-text.png": "clean_text",
  "clean-sfx.png": "clean_sfx",
  "render-overlay.png": "render",
  "result.png": "render",
};

/** Studio editor for one page: compare stage images, edit and re-run blocks, re-render, publish and roll back. */
export function StudioPageEditor() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const pageQ = useQuery({
    queryKey: ["studio-page", id],
    queryFn: () => getPage(id),
    enabled: id !== "",
    // The page can be re-run from elsewhere (extension, New page): poll so the editor notices, faster while it runs
    refetchInterval: (query) => (isBusy(query.state.data?.page.status) ? 2000 : 5000),
  });
  const setDetail = (detail: StudioPageDetail) => {
    qc.setQueryData(["studio-page", id], detail);
    // A save can change what the checks find without changing what their key is made of (a lettering style already
    // previewed, then saved): ask again, and the list across pages too
    void qc.invalidateQueries({ queryKey: ["studio-checks", id] });
    void qc.invalidateQueries({ queryKey: ["studio-group-checks"] });
  };

  // Checks before publishing, asked again whenever what they are made from changes: the blocks' content, the stages,
  // the page's state. Not on every poll of the page, which mostly changes nothing
  const checksSignature = useMemo(() => {
    const current = pageQ.data;
    if (!current) return null;
    return JSON.stringify([
      current.page.status,
      current.stages.map((s) => [s.stage, s.status, s.error]),
      current.blocks.map((b) => [b.id, b.kind, b.x, b.y, b.w, b.h, b.include, b.source_text, b.translated_text, b.style, b.style_id, b.clean, b.area?.bound]),
      // A block's lettering is its named style's look under its own: a style's new look is found again too
      current.styles.map((style) => [style.id, style.style]),
    ]);
  }, [pageQ.data]);
  // …once it has settled: a block being dragged or restyled previews its style many times a second
  const [settledSignature, setSettledSignature] = useState<string | null>(null);
  useEffect(() => {
    if (settledSignature === null) {
      setSettledSignature(checksSignature);
      return;
    }
    const timer = setTimeout(() => setSettledSignature(checksSignature), 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only asks whether this is the first signature; settling must not start the timer again
  }, [checksSignature]);
  const checksQ = useQuery({
    queryKey: ["studio-checks", id, settledSignature],
    queryFn: () => getPageChecks(id),
    enabled: settledSignature !== null,
    placeholderData: keepPreviousData,
  });
  // A dismissal's answer is newer than any check request still out, which read the findings before it: those are
  // cancelled first (awaited, since a cancelled fetch puts back what it found before), so they can't put them back
  const setChecks = (checks: PageChecks) => {
    const key = ["studio-checks", id, settledSignature];
    void qc.cancelQueries({ queryKey: ["studio-checks", id] }).then(() => {
      qc.setQueryData(key, checks);
      // …and read again: the answer was worked out from the blocks as they were, and a save may have landed since
      void qc.invalidateQueries({ queryKey: ["studio-checks", id] });
    });
  };

  // Text saves run on blur, which fires just before a button's click: actions wait for them so they see the new text
  const pendingSaves = useRef(new Set<Promise<unknown>>());
  const trackSave = useCallback((save: Promise<unknown>): Promise<unknown> => {
    const tracked = save.finally(() => pendingSaves.current.delete(tracked));
    // The block shows its own save error; this only keeps the rejection from being reported as unhandled
    void tracked.catch(() => {});
    pendingSaves.current.add(tracked);
    return tracked;
  }, []);
  // Edits that wait before saving (the page tuning panel's): an action sends them first, so it waits for them too
  const flushers = useRef(new Set<() => void>());
  const registerFlush = useCallback((flush: () => void) => {
    flushers.current.add(flush);
    return () => { flushers.current.delete(flush); };
  }, []);
  // Actions waiting on saves, by key: the ref rejects a second click synchronously, the state disables its control
  const queuedRef = useRef(new Set<string>());
  const [queued, setQueued] = useState<ReadonlySet<string>>(() => new Set());
  /** Sends the edits still waiting out their pause, so what comes next is queued after them. */
  const flushPending = useCallback(() => {
    for (const flush of flushers.current) flush();
  }, []);
  /**
   * Runs `action` after the saves under way and the edits still waiting. `drafts: false` leaves out the drafts a failed
   * or refused save kept: unlocking is what lets them be saved, so it mustn't wait on them.
   */
  const afterSaves = useCallback((key: string, action: () => void, { drafts = true }: { drafts?: boolean } = {}) => {
    if (queuedRef.current.has(key)) return;
    queuedRef.current.add(key);
    setQueued(new Set(queuedRef.current));
    const release = () => {
      queuedRef.current.delete(key);
      setQueued(new Set(queuedRef.current));
    };
    // A failed save leaves the server on the old text: don't run OCR, translate, render or publish against it. The
    // drafts are asked last: an empty queue isn't enough, since a draft whose save failed, or was refused and waits for
    // the person's choice, is shown on the page but isn't the page's text.
    // Releasing right before the action lets React batch it with the mutation's pending state, so the control stays disabled.
    for (const flush of flushers.current) flush();
    Promise.all([...pendingSaves.current]).then(() => (drafts ? textSaver.settleAll() : undefined)).then(() => {
      release();
      action();
    }, (err: unknown) => {
      release();
      // A failed save shows its own error in its window; a draft left unsaved may be in a window closed since
      if (!(err instanceof UnsavedTextError)) return;
      toast.error(err.message);
      if (err.blockId !== null) openBlockWindow(err.blockId, false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textSaver is the editor's for its life, and openBlockWindow reads only the store
  }, []);

  // What the editor is showing: shared with the canvas, the block list and the lettering panel. Page-specific
  // state comes through useEditorPage, which holds the defaults until the store is this page's; the panel is a
  // habit of the person's, not a property of the page
  const { view, canvasImage, selectedBlock, picked, blockWindow } = useEditorPage(id);
  const panelCollapsed = useEditorStore((state) => state.panelCollapsed);
  const windowFocus = useEditorStore((state) => state.windowFocus);
  const { setView, setCanvasImage, selectBlock: setSelectedBlock, setPanelCollapsed } = useEditorStore.getState();
  /**
   * Saves what is typed in the block window, for this opening of the editor: a save carries its text and page, so it
   * saves after the editor has moved on, and page actions wait on it (see afterSaves). Its callbacks run only after
   * this render, when saveBlock is there.
   */
  const [textSaver] = useState(() => new TextSaver({
    pageId: id,
    opening: newOpening(),
    save: (blockId, patch, step) => saveBlock(blockId, patch, step),
    changed: (detail) => setDetail(detail),
    refused: () => void qc.invalidateQueries({ queryKey: ["studio-page", id] }),
    hasBlock: (blockId) => qc.getQueryData<StudioPageDetail>(["studio-page", id])?.blocks.some((b) => b.id === blockId) ?? true,
    isSfx: (blockId) => (qc.getQueryData<StudioPageDetail>(["studio-page", id])?.blocks.find((b) => b.id === blockId)?.kind ?? "text") !== "text",
  }));
  /** What is typed in the block window and not saved yet, laid over the page's blocks wherever a block is shown. */
  const drafts = usePageDrafts(textSaver.opening);
  // A page opens fresh: nothing selected, no image rewritten yet. In a layout effect, not during render: this
  // editor is keyed by page, so a render-phase reset would notify the outgoing editor while this one renders.
  /** Which opening of the editor this component is, so its own leftovers can be told from the next visit's. */
  const opening = useRef<number | null>(null);
  const location = useLocation();
  useLayoutEffect(() => {
    useEditorStore.getState().openPage(id);
    useTextDrafts.getState().open(id, textSaver.opening);
    opening.current = useEditorStore.getState().session;
    // Arriving from a check on another page: that check's block, selected
    const arriving = (location.state as { block?: unknown } | null)?.block;
    if (typeof arriving === "number") useEditorStore.getState().selectBlock(arriving);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per page opened: the navigation state is read as the page opens
  }, [id]);
  /**
   * Whether the editor is still showing this page. Work started here can finish after the user has moved on — a
   * mutation's onSuccess runs whether or not the component is still mounted, and so do the canvas's callbacks —
   * and the editor's state is shared with whatever page is open now.
   */
  const showingThisPage = (): boolean => useEditorStore.getState().pageId === id;
  /**
   * Whether this editor is still the one open. Stricter than the page: leaving the page and coming back opens a
   * new editor with the same id, and the first visit's leftovers must not reach into the second's.
   */
  const thisEditor = (): boolean => showingThisPage() && useEditorStore.getState().session === opening.current;
  /**
   * Selecting a block, but only for the editor that asked. The canvas selects the region it has just created,
   * which it can only do once the server has answered — by then the user may have moved on, or come back to a
   * fresh editor of the same page, and the selection is shared.
   */
  const selectBlock = (blockId: number | null): void => {
    if (thisEditor()) setSelectedBlock(blockId);
  };
  /** Adds a block to those chosen together, or takes it out; only for the editor that asked, like selecting. */
  const pickBlock = (blockId: number): void => {
    if (thisEditor()) useEditorStore.getState().pickBlock(blockId);
  };
  const pickBlocks = (blockIds: readonly number[]): void => {
    if (thisEditor()) useEditorStore.getState().pickBlocks(blockIds);
  };
  /** Opens the block window on a block; `focus` moves the keyboard into it. Only for the editor that asked, like selecting. */
  const openBlockWindow = (blockId: number, focus: boolean): void => {
    if (thisEditor()) useEditorStore.getState().openBlockWindow(blockId, focus);
  };
  // In Lettering mode the window follows the selection on the canvas, as the lettering panel it replaces did; the
  // keyboard stays on the page, so the canvas's keys keep working until the window is entered
  const canvasMode = useCanvasStore((state) => state.mode);
  useEffect(() => {
    if (canvasMode === "lettering" && selectedBlock !== null && view === "canvas") openBlockWindow(selectedBlock, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- openBlockWindow is a new function every render and reads only the store
  }, [canvasMode, selectedBlock, view]);
  const canvasHandle = useRef<PageCanvasHandle>(null);
  /**
   * How the side panel and the lettering panel save a block: through the canvas, onto its undo stack, while it is
   * open; straight to the server in the Compare view, which has nothing to undo with.
   */
  // Saves keep one order across both paths. Straight to the server (no canvas: the Compare view) they go one at a time,
  // as the canvas's queue does, so an edit worked out from the block reads what the one before it saved; and a save
  // on the canvas waits for those to land before the canvas reads the block (after switching from Compare to Canvas).
  // A canvas save lets the next one go as soon as it is queued, since the canvas keeps its own order from there. The
  // path is chosen when a save's turn comes
  const saveTurn = useRef<Promise<void>>(Promise.resolve());
  /** The last save handed to the canvas, which a save without one waits for (the canvas may just have gone for Compare). */
  const lastCanvasSave = useRef<Promise<unknown>>(Promise.resolve());
  const saveBlock: SaveBlock = useCallback((blockId, after, step) => {
    let next!: () => void;
    const turn = new Promise<void>((resolve) => { next = resolve; });
    const before = saveTurn.current;
    saveTurn.current = turn;
    return before.then(async () => {
      const canvas = canvasHandle.current;
      if (canvas) {
        const queued = canvas.saveBlock(blockId, after, step);
        lastCanvasSave.current = queued;
        next();
        return queued;
      }
      // Switching from Canvas to Compare leaves the canvas's saves still landing: read the block after they have
      await Promise.allSettled([lastCanvasSave.current]);
      const direct = saveBlockNow(id, blockId, after);
      void direct.then(next, next);
      return direct;
    });
  }, [id]);
  const [findOpen, setFindOpen] = useState(false);

  // Opened from the script on one of its lines (`?block=`): that block starts selected, once the page has it
  const [searchParams] = useSearchParams();
  const askedBlock = Number(searchParams.get("block"));
  const selectedAsked = useRef(false);
  useEffect(() => {
    if (selectedAsked.current || !pageQ.data || !Number.isInteger(askedBlock) || askedBlock < 1) return;
    // A cached copy of the page may not have the block yet (a region drawn since): wait for the fetch that does
    if (!pageQ.data.blocks.some((b) => b.id === askedBlock)) return;
    selectedAsked.current = true;
    selectBlock(askedBlock);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selectBlock is a new function every render and reads only the store
  }, [pageQ.data, askedBlock]);

  /** A publish (or a rollback, which publishes an older revision) said as a notice, so the toolbar doesn't move. */
  const onPublished = (result: { revision: number; notified: number; open_checks?: number | null }) => {
    toast.success(
      `Published rev ${result.revision} · ${result.notified} open tab${result.notified === 1 ? "" : "s"} updated` +
        (result.open_checks ? ` · ${result.open_checks} check${result.open_checks === 1 ? "" : "s"} still open` : ""),
    );
    void qc.invalidateQueries({ queryKey: ["studio-page", id] });
    void qc.invalidateQueries({ queryKey: ["studio-history", id] });
  };
  /** A page action's failure, said as a notice each time it happens, not as a line that pushes the toolbar down. */
  const failed = (error: Error) => toast.error(error.message);
  const renderM = useMutation({ mutationFn: () => runStage(id, "render"), onSuccess: setDetail, onError: failed });
  const translateAllM = useMutation({ mutationFn: () => runStage(id, "translate"), onSuccess: setDetail, onError: failed });
  const cleanTextM = useMutation({ mutationFn: () => runStage(id, "clean_text"), onSuccess: setDetail, onError: failed });
  const cleanSfxM = useMutation({ mutationFn: () => runStage(id, "clean_sfx"), onSuccess: setDetail, onError: failed });
  /** "Read, translate, clean" for one block: here rather than in its row, which a block made text replaces as it runs. */
  const quickM = useMutation({
    mutationFn: (blockId: number) => readTranslateClean(id, blockId, setDetail),
    onSuccess: ({ detail, said, complete }) => {
      if (complete) {
        setDetail(detail);
        toast.success(said);
      }
      else toast.info(said);
    },
    onError: failed,
  });
  const publishM = useMutation({ mutationFn: () => publishPage(id), onSuccess: onPublished, onError: failed });
  /** Set while a Publish asks for the latest checks (and maybe confirms) before it is sent: one at a time. */
  const [askingToPublish, setAskingToPublish] = useState(false);
  // The whole pipeline again from the original; the page turns busy and the processing view follows the job
  const rerunM = useMutation({
    mutationFn: () => rerunPage(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["studio-page", id] }),
    onError: failed,
  });
  /** Stops the page's run; the job's end (its "Stopped") is what reloads the page, as after any run. */
  const stopRun = (pageId: string) => stopPageRun(pageId).catch((error: Error) => {
    failed(error);
    throw error;
  });
  const navigate = useNavigate();
  const [discarding, setDiscarding] = useState(false);
  /** A word being added to the series' notes, with what it was asked from; null while the dialog is shut. */
  const [glossaryAdd, setGlossaryAdd] = useState<{ ja: string; en: string } | null>(null);
  const [filing, setFiling] = useState(false);
  /** The finalize dialog: finalizing the page, or (already finalized) deleting its original too. */
  const [finalizing, setFinalizing] = useState<"finalize" | "raw" | null>(null);
  const confirm = useConfirm();
  const lock = useLockToggle();
  const toast = useToast();
  /**
   * What Ctrl (⌘) + B, L, P, R, ← / → and Plus / Minus do on this page as it is now; set each render, read by the key
   * handler. One that returns false had nothing to do, and leaves the key to the browser.
   */
  const shortcuts = useRef<Record<string, () => boolean | void>>({});
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      // Ctrl + Plus is Shift + = on most keyboards; the size keys may be held down to keep stepping
      const sizing = REPEATABLE_KEYS.has(key);
      if (!(e.ctrlKey || e.metaKey) || e.altKey || (e.shiftKey && key !== "+") || (e.repeat && !sizing)) return;
      const run = shortcuts.current[key];
      // Typing keeps its keys (Ctrl+B in a text box is the box's), and so does a dialog while it is open
      if (!run || isTyping(e.target) || document.querySelector("[aria-modal='true']")) return;
      // Taken from the browser (its bookmarks, address bar, print, reload and zoom) only while the editor has the
      // keyboard, and only when the shortcut had something to do: with no block selected, Ctrl + Plus still zooms
      if (run() !== false) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  /**
   * What ← / → and Tab do on this page as it is now (see editor-keys.ts); set each render once the page is read, read
   * by the key handler. Each says whether it had anything to do, and only then is the key taken from the browser.
   */
  const plainKeys = useRef<{ turn: (direction: -1 | 1) => boolean; bubble: (step: -1 | 1) => boolean }>({ turn: () => false, bubble: () => false });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = plainKeyAction(e);
      // A dialog keeps its keys while it is open, as for the other shortcuts
      if (!action || e.defaultPrevented || document.querySelector("[aria-modal='true']")) return;
      if (action.kind === "turn") {
        // Typing moves the caret, and a menu, tab list or slider moves within itself; nor from inside the block window,
        // where the page leaving under it would be a surprise
        if (isTyping(e.target) || ownsArrowKeys(e.target) || (e.target instanceof Element && e.target.closest("[role='dialog']"))) return;
        if (plainKeys.current.turn(action.direction)) e.preventDefault();
        return;
      }
      // Tab is how the keyboard goes from control to control: taken only while nothing has the focus but the page
      if (!keyboardOnPage(document.activeElement)) return;
      if (plainKeys.current.bubble(action.step)) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  /** What Alt+↑ / Alt+↓ do on this page as it is now: the block before or after the selected one; set each render. */
  const windowKeys = useRef<(step: -1 | 1) => boolean>(() => false);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const step = windowStep(e);
      // A dialog keeps its keys, and a list box opens on Alt+↓; typing doesn't stop it (what is typed is a draft, and
      // its save is sent as the window moves on), so the texts of one block after another can be written in a row
      if (step === null || e.defaultPrevented || document.querySelector("[aria-modal='true']") || (e.target instanceof HTMLSelectElement)) return;
      if (windowKeys.current(step)) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  // A page inside a chapter can be walked through in reading order, without going back to Manage each time
  const chapterId = pageQ.data?.page.location?.chapter_id ?? null;
  const chapterQ = useQuery({
    queryKey: ["chapter", chapterId, "library"],
    queryFn: () => getChapter(chapterId ?? 0, true),
    enabled: chapterId !== null,
  });
  // A page in a workspace walks through that workspace, in its order — including one filed into a chapter, which
  // belongs to both; the workspace is what is being worked on
  const workspaceId = pageQ.data?.page.workspace_id ?? null;
  const workspaceQ = useQuery({
    queryKey: ["workspace", workspaceId],
    queryFn: () => getWorkspace(workspaceId ?? 0),
    enabled: workspaceId !== null,
  });
  const neighbours = workspaceId !== null ? (workspaceQ.data?.pages ?? []) : (chapterQ.data?.pages ?? []);

  // The toolset is shared by the pages of a workspace (or chapter): this page opens with the view and stage image the
  // last one was left on, and the canvas restores its zoom, tool and brush the same way
  const toolScope = pageQ.data ? toolsetScope(workspaceId, chapterId) : null;
  // Once per editor, which is once per page: the route remounts the editor for each page (key={id}), so every page
  // runs this, and checks the saved image against its own stages
  const restoredScope = useRef<string | null>(null);
  useEffect(() => {
    if (toolScope === null || restoredScope.current === toolScope) return;
    restoredScope.current = toolScope;
    const saved = readToolset(toolScope);
    if (saved.view) setView(saved.view);
    const image = PAGE_IMAGES.find((img) => img.file === saved.canvasImage)?.file;
    // Only an image this page has: the next page may not have reached the stage that made it yet
    const stage = image ? IMAGE_STAGE[image] : undefined;
    if (image && (stage === undefined || pageQ.data?.stages.some((s) => s.stage === stage && s.status !== "error"))) setCanvasImage(image);
  }, [toolScope, pageQ.data, setView, setCanvasImage]);
  const chooseView = (next: "canvas" | "compare") => {
    setView(next);
    saveToolset(toolScope, { view: next });
  };
  const chooseImage = (next: PageImage) => {
    setCanvasImage(next);
    saveToolset(toolScope, { canvasImage: next });
  };
  /**
   * Shows the cleaned page, for what is judged or painted against it (lettering, the retouch brushes). A page not cleaned
   * yet keeps its background rather than pointing at an image that doesn't exist.
   */
  const showCleaned = (): void => {
    if (canvasImage === "clean-text.png" || canvasImage === "clean-sfx.png") return;
    const status = (name: string) => pageQ.data?.stages.find((s) => s.stage === name)?.status;
    if (status("clean_sfx") === "fresh") chooseImage("clean-sfx.png");
    else if (status("clean_text") !== undefined) chooseImage("clean-text.png");
  };
  const here = neighbours.findIndex((neighbour) => neighbour.id === id);
  const previousPage = here > 0 ? neighbours[here - 1] : undefined;
  const nextPage = here >= 0 ? neighbours[here + 1] : undefined;
  /** The wheel's way to the neighbours the header links to. At either end there is nowhere to go, and nothing happens. */
  const turnPage = (direction: -1 | 1): void => {
    const target = direction === 1 ? nextPage : previousPage;
    if (!target || !thisEditor()) return;
    // Text saves when its field is left. Clicking a link leaves the field by itself; the wheel doesn't
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && isTyping(focused)) focused.blur();
    void navigate(`/studio/pages/${target.id}`);
  };
  // Ctrl+Shift+F (⌘⇧F) opens find and replace; plain Ctrl+F stays the browser's own find in the page
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  // Every wheel event, also while the page is loading and no view is there to take it: see PageTurner.seen
  useEffect(() => {
    const onWheel = (e: WheelEvent) => pageTurner.seen(e.timeStamp);
    window.addEventListener("wheel", onWheel, { passive: true, capture: true });
    return () => window.removeEventListener("wheel", onWheel, { capture: true });
  }, []);
  const deleteBlockM = useMutation({
    mutationFn: (blockId: number) => deleteBlock(id, blockId),
    onSuccess: (next) => {
      setDetail(next);
      selectBlock(null);
    },
    onError: failed,
  });
  /** Deletes a region: undoable through the canvas when it's open, otherwise after a confirmation. */
  const removeBlock = async (blockId: number) => {
    if (canvasHandle.current) {
      // After pending text saves, so the undo snapshot holds the saved text rather than the old one
      afterSaves(`delete:${blockId}`, () => canvasHandle.current?.deleteBlock(blockId));
      return;
    }
    const confirmed = await confirm({
      title: `Delete region #${blockId}?`,
      message: "Its text, translation and lettering are removed. Outside the canvas this can't be undone.",
      confirmLabel: "Delete region",
      danger: true,
    });
    if (confirmed) deleteBlockM.mutate(blockId);
  };
  // While the page runs in the pipeline its files are being rewritten: follow the job and reload when it ends
  const job = usePageJobEvents(isBusy(pageQ.data?.page.status) ? id : null, () => {
    void qc.invalidateQueries({ queryKey: ["studio-page", id] });
    void qc.invalidateQueries({ queryKey: ["studio-history", id] });
  });

  /** Shows a block's style right away; the save that follows replaces it with the server's answer. */
  const setBlockStyle = useCallback((blockId: number, style: TextStyle | null) => {
    qc.setQueryData<StudioPageDetail>(["studio-page", id], (current) =>
      current && { ...current, blocks: current.blocks.map((b) => (b.id === blockId ? { ...b, style } : b)) });
  }, [qc, id]);

  /**
   * Letters a block in a named style (null: none). The style's look replaces the look the block had; where its text
   * sits stays. Shown at once, but saved only after every save already scheduled or under way — a look override typed
   * just before, above all — so an older save can't put the old overrides back over the style. Choices made while
   * waiting are saved in the order they were made, and the last one stands.
   */
  const styleChoices = useRef(Promise.resolve());
  /** The order lettering edits and shortcut presses were made in, and the presses still saving, by moment. */
  const editClock = useRef(0);
  const pressesSaving = useRef(new Map<number, Promise<unknown>>());
  const editStamp = useCallback(() => ++editClock.current, []);
  const presses = useRef(0);
  const pressCount = useCallback(() => presses.current, []);
  const afterShortcuts = useCallback(async (stamp: number) => {
    await Promise.allSettled([...pressesSaving.current].filter(([at]) => at < stamp).map(([, save]) => save));
  }, []);
  /** The shortcuts' own saves, which later presses don't wait for (see stepBlockStyle). */
  const shortcutSaves = useRef(new Set<Promise<unknown>>());
  /** When the next press may be queued: once the one before is on the canvas's queue, or saved without a canvas. */
  const shortcutTurn = useRef<Promise<void>>(Promise.resolve());
  /** Style choices still waiting to be saved, per block; the block's look controls are held while any is. */
  const choicesWaiting = useRef(new Map<number, number>());
  const [choosingStyle, setChoosingStyle] = useState<ReadonlySet<number>>(() => new Set());
  const applyStyle = useCallback((blockId: number, styleId: number | null) => {
    const shown = qc.getQueryData<StudioPageDetail>(["studio-page", id])?.blocks.find((b) => b.id === blockId);
    if (!shown) return;
    const waiting = choicesWaiting.current;
    waiting.set(blockId, (waiting.get(blockId) ?? 0) + 1);
    setChoosingStyle(new Set(waiting.keys()));
    const preview = placementOf(shown.style as TextStyle | null);
    qc.setQueryData<StudioPageDetail>(["studio-page", id], (current) =>
      current && { ...current, blocks: current.blocks.map((b) => (b.id === blockId ? { ...b, style_id: styleId, style: preview } : b)) });
    // Edits still waiting for their pause are sent now rather than after it
    for (const flush of flushers.current) flush();
    const earlier = [...pendingSaves.current];
    const save = styleChoices.current.then(() => Promise.allSettled(earlier)).then(async () => {
      // Through the canvas, onto its undo stack, after every change queued before it; where the block's text sits is
      // read as the server has it in its turn, so a move saved meanwhile is kept
      const next = await saveBlock(
        blockId,
        (block) => ({ style_id: styleId, style: placementOf(block.style as TextStyle | null) }),
        { label: styleId === null ? "Take the region out of its style" : "Letter the region in a style" },
      );
      if (useEditorStore.getState().pageId === id) qc.setQueryData(["studio-page", id], next);
    }).then(
      () => {
        // The checks' key may not change (the same overrides under another style): they are asked again
        void qc.invalidateQueries({ queryKey: ["studio-checks", id] });
        void qc.invalidateQueries({ queryKey: ["studio-group-checks"] });
      },
      (err: unknown) => {
        void qc.invalidateQueries({ queryKey: ["studio-page", id] });
        throw err;
      },
    );
    styleChoices.current = save.catch(() => {});
    trackSave(save);
    void save.catch(() => {}).finally(() => {
      const left = (waiting.get(blockId) ?? 1) - 1;
      if (left > 0) waiting.set(blockId, left);
      else waiting.delete(blockId);
      setChoosingStyle(new Set(waiting.keys()));
    });
  }, [qc, id, trackSave, saveBlock]);

  /**
   * Letters several chosen blocks in a named style (null: none) as one undo step, after the look edits being saved and
   * the style choices before it, as one block's choice waits (see applyStyle).
   */
  /** Why the last style chosen for several blocks wasn't saved; cleared by the next one that is. */
  const applyStyleToMany = useCallback((ids: readonly number[], styleId: number | null) => {
    for (const flush of flushers.current) flush();
    const earlier = [...pendingSaves.current];
    const chosen = [...ids];
    const save = styleChoices.current.then(() => Promise.allSettled(earlier)).then(async () => {
      // On the canvas, as one undo step; with none open (Compare), straight to the server for this page
      const canvas = canvasHandle.current;
      if (canvas) return canvas.applyStyleToBlocks(chosen, styleId);
      // Where each block's text sits is kept by the server as it has it then, under the page's lock: a move still on
      // its way from the canvas just closed isn't read back from before it landed
      const result = await editBlocks(id, chosen.map((idx) => ({ idx, style_id: styleId, clear_look: true })));
      if (useEditorStore.getState().pageId === id) setDetail(result.page);
    });
    styleChoices.current = save.catch(() => {});
    // Burn lettering and the other page actions wait for it, and stop if it fails; the failure is shown
    trackSave(save);
    save.catch((err: unknown) => toast.error(`Style not applied: ${err instanceof Error ? err.message : String(err)}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setDetail is a new function every render and reads only qc and id
  }, [id, trackSave]);

  /**
   * Sends every edit waiting for its pause and waits for every save under way: rejects if one of those fails. Deleting a
   * style waits on it, so the look it gives its blocks is the one they were last saved with.
   */
  const whenSaved = useCallback(async () => {
    for (const flush of flushers.current) flush();
    await Promise.all([...pendingSaves.current]);
  }, []);
  /** Styles being deleted: blocks in them can't change their look until it is done (see StylesPanel). */
  const [heldStyles, setHeldStyles] = useState<ReadonlySet<number>>(() => new Set());
  const holdStyle = useCallback((styleId: number) => {
    setHeldStyles((held) => new Set(held).add(styleId));
    return () => setHeldStyles((held) => {
      const next = new Set(held);
      next.delete(styleId);
      return next;
    });
  }, []);

  // Lettering as the burn would draw it, from the same shared typesetter the server uses. Built from the page as it is
  // shown, what is typed and not saved yet included, so the page redraws as the block window is typed in: the canvas
  // is the window's preview. (Built from the saved page alone, typed text reached the canvas only once saved, which the
  // side panel's old fields did when they were left — a click on the page.)
  const { typesetter, error: typesetterError } = useTypesetter();
  const previewDetail = useMemo(() => shownPage(pageQ.data, drafts), [pageQ.data, drafts]);
  const fontsQ = useQuery({ queryKey: ["studio-fonts"], queryFn: listFonts, staleTime: 60_000 });
  const fontArrivals = useInstalledFonts(typesetter, previewDetail, fontsQ.data?.installed);
  const letteringPlan = useMemo(
    () => (typesetter && previewDetail ? buildLettering(previewDetail, typesetter) : { items: [], pageFontSize: 0 }),
    // A font that arrived since letters differently with the same page
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fontArrivals isn't read: it builds the lettering again when a font arrives
    [typesetter, previewDetail, fontArrivals],
  );
  const pageStyles = previewDetail?.styles;
  const lettering = useMemo<LetteringContextValue>(() => ({
    styles: pageStyles ?? [],
    workspaceId,
    installedFonts: (fontsQ.data?.installed ?? []).map((font) => font.file as LetteringContextValue["installedFonts"][number]),
    builtInFonts: (fontsQ.data?.installed ?? []).filter((font) => font.bundled).map((font) => font.file as LetteringContextValue["builtInFonts"][number]),
    applyStyle,
    choosingStyle,
    registerFlush,
    whenSaved,
    heldStyles,
    holdStyle,
    editStamp,
    afterShortcuts,
    pressCount,
  }), [pageStyles, workspaceId, fontsQ.data, applyStyle, choosingStyle, registerFlush, whenSaved, heldStyles, holdStyle, editStamp, afterShortcuts, pressCount]);

  // The keys 1–9 letter the selected block in the workspace's first nine styles
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey || e.key < "1" || e.key > "9" || e.key.length !== 1) return;
      // Not behind a dialog: the keys belong to it while it is open
      if (document.querySelector("[aria-modal='true']")) return;
      const { selectedBlock: selected, picked: chosen } = useEditorStore.getState();
      const style = lettering.styles.filter((s) => s.workspace_id === workspaceId)[Number(e.key) - 1];
      if (!style || isBusy(pageQ.data?.page.status) || pageQ.data?.page.finalized || pageQ.data?.page.locked) return;
      // Several chosen: all of them, as the strip's Style menu does
      if (chosen.length > 1) {
        e.preventDefault();
        applyStyleToMany(chosen, style.id);
        return;
      }
      if (selected === null) return;
      e.preventDefault();
      lettering.applyStyle(selected, style.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lettering, workspaceId, pageQ.data, applyStyleToMany]);
  const relayout = useCallback(
    (blockId: number, box: { x: number; y: number; w: number; h: number }) =>
      typesetter && previewDetail ? relayoutBlock(typesetter, previewDetail, blockId, box, letteringPlan) : null,
    [typesetter, previewDetail, letteringPlan],
  );

  // Blocks without a found text area (never placed, or moved since) are placed automatically, without a burn, so the
  // lettering preview doesn't wait for one. Each set of missing blocks is tried once, so a block with no room can't loop.
  const placeTried = useRef("");
  const [placeError, setPlaceError] = useState<string | null>(null);
  useEffect(() => {
    const current = pageQ.data;
    // A locked page takes no placing: it is shown as it is, and the server would refuse it
    if (!current || isBusy(current.page.status) || current.page.locked) return;
    if (!current.page.has_result && !current.stages.some((stage) => stage.stage === "clean_text")) return;
    const missing = current.blocks.filter((b) => (b.kind === "text" || b.kind === "sfx") && !b.area);
    if (missing.length === 0) return;
    // Every block on the page counts, not only those missing: deleting a block takes its neighbours' areas away, and the
    // same neighbour missing its area again after another deletion must be placed again too
    const signature = JSON.stringify([id, missing.map((b) => [b.id, b.x, b.y, b.w, b.h]), current.blocks.map((b) => b.id)]);
    if (placeTried.current === signature) return;
    const timer = setTimeout(() => {
      // Marked before the request so an in-flight placement isn't started twice; cleared on failure so it's retried
      placeTried.current = signature;
      placeText(id).then(
        (next) => {
          setPlaceError(null);
          qc.setQueryData(["studio-page", id], next);
        },
        (err: unknown) => {
          if (placeTried.current === signature) placeTried.current = "";
          setPlaceError(err instanceof Error ? err.message : String(err));
        },
      );
    }, 700);
    return () => clearTimeout(timer);
  }, [pageQ.data, id, qc]);

  // The page the lettering is placed on was retouched or cleaned again in places: the text areas are found again on
  // it, as the burn will, so the preview doesn't letter into areas found on the page before. Once the changes rest
  const [retouches, setRetouches] = useState(0);
  /** The page whose text areas are waiting on the pause after its last change, if one is. */
  const placePending = useRef<string | null>(null);
  useEffect(() => {
    if (retouches === 0) return;
    placePending.current = id;
    const timer = setTimeout(() => {
      placePending.current = null;
      placeText(id).then(
        (next) => {
          if (!showingThisPage()) return;
          setPlaceError(null);
          qc.setQueryData(["studio-page", id], next);
        },
        (err: unknown) => {
          if (showingThisPage()) setPlaceError(err instanceof Error ? err.message : String(err));
        },
      );
    }, 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- showingThisPage is a new function every render and reads only the store and id
  }, [retouches, id, qc]);

  // Leaving the page (or the editor) before the pause is over still places it: its stored areas would otherwise stay
  // the ones found before the change, and reopening the page doesn't look again while it has areas. Nothing of the
  // editor is needed for it; the answer only refreshes that page's copy in the cache.
  useEffect(() => () => {
    const pending = placePending.current;
    if (pending === null) return;
    placePending.current = null;
    placeText(pending).then(
      (next) => qc.setQueryData(["studio-page", pending], next),
      (err: unknown) => console.warn(`Placing the text of page ${pending} after a retouch failed:`, err),
    );
  }, [id, qc]);

  // Each image's version is its file's (image-versions.ts), so a save reloads nothing and a rewrite, by whoever, reloads
  // it. While the page runs, its files are deleted and written again stage by stage: the editor keeps to the images it
  // had until it's over
  const running = isBusy(pageQ.data?.page.status);
  const latestVersions = useImageVersions(pageQ.data ? {
    files: pageQ.data.image_versions,
    resultSeq: pageQ.data.page.result_seq,
    revision: pageQ.data.page.revision,
  } : null);
  // A page opened mid-run has nothing from before it to hold, so it shows what there is
  const versions = useHeldWhile(latestVersions, running) ?? latestVersions;
  // The canvas stays up through a run, so what its remount used to do is done when the run ends: the mask and retouch
  // layers are read again (a run from the start deletes them) and undo forgets steps about blocks made anew
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) canvasHandle.current?.forgetWork();
    wasRunning.current = running;
  }, [running]);

  const detail = pageQ.data;
  if (pageQ.isLoading) return <Loader2 className="m-4 animate-spin text-gray-500" />;
  if (!detail) return <p className="m-4 text-sm text-red-400">{pageQ.error?.message ?? "Page not found"}</p>;

  const { page, stages, blocks } = detail;
  /** The blocks as every view shows them: what is typed over them included. */
  const shownBlocks = previewDetail?.blocks ?? blocks;
  const stageStatus = (name: string) => stages.find((s) => s.stage === name)?.status;
  const renderStage = stages.find((s) => s.stage === "render");
  const busy = isBusy(page.status);
  /** Nothing on the page can be changed: it is being translated, or it is locked (shown as it is, read-only). */
  const frozen = busy || page.locked;
  const textBlocks = shownBlocks.filter((b) => b.kind === "text");
  const sfxBlocks = shownBlocks.filter((b) => b.kind !== "text");
  const order = blockOrder(shownBlocks);
  const openChecks = checksQ.data?.open ?? 0;
  // The pages the server compares this one's lines with: its chapter's when it has one, as for translation context
  const checkScope: CheckScope | null = chapterId !== null ? { kind: "chapter", id: chapterId } : workspaceId !== null ? { kind: "workspace", id: workspaceId } : null;
  /** A check's page, with its block selected: this page, or another read with it. */
  const openCheck = (pageId: string, blockId: number | null) => {
    if (pageId === id) {
      if (blockId !== null) selectBlock(blockId);
      return;
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && isTyping(focused)) focused.blur();
    void navigate(`/studio/pages/${pageId}`, { state: { block: blockId } });
  };
  /** A page image's address, at the version the editor shows. */
  const imageUrl = (file: PageImage): string => pageFileUrl(page.id, file, versions?.[file]);
  // A block's "Read, translate, clean" ends in Clean text
  const cleaning = cleanTextM.isPending || cleanSfxM.isPending || quickM.isPending;
  const quick: QuickClean = {
    run: (blockId) => afterSaves(`quick:${blockId}`, () => quickM.mutate(blockId)),
    busy: cleaning || busy || [...queued].some((key) => key.startsWith("quick:")),
    running: quickM.isPending ? quickM.variables ?? null : null,
  };

  /** A stage's status in the latest page data: queued actions re-check it, since the saves they waited for can outdate it. */
  const latestStageStatus = (name: string) =>
    qc.getQueryData<StudioPageDetail>(["studio-page", id])?.stages.find((s) => s.stage === name)?.status;
  /** First reason in the list that applies, or undefined when the action can run. */
  const unavailableWhen = (...checks: [boolean, string][]): string | undefined => checks.find(([applies]) => applies)?.[1];
  const translating: [boolean, string] = [busy, "The page is being translated"];
  const textPassStatus = stageStatus("clean_text");
  const pageActions: MenuAction[] = [
    {
      key: "clean-text",
      label: "Clean text",
      icon: <Eraser size={14} />,
      hint: "Remove the lettering of text blocks",
      onSelect: () => afterSaves("clean-text", () => cleanTextM.mutate()),
      unavailable: unavailableWhen(translating, [cleaning, "A clean is already running"], [queued.has("clean-text"), "Waiting for edits to save"]),
      pending: cleanTextM.isPending,
      attention: textPassStatus === "stale",
    },
    {
      key: "clean-sfx",
      label: "Clean SFX",
      icon: <Megaphone size={14} />,
      hint: "Remove the ticked sound effects",
      onSelect: () => afterSaves("clean-sfx", () => {
        const textPass = latestStageStatus("clean_text");
        // A save it waited for (e.g. a "clean" toggle) may have outdated the text pass: the menu then shows why
        if (textPass === undefined || textPass === "fresh") cleanSfxM.mutate();
      }),
      // Sound effects are cleaned on top of the text pass: that one has to be current first
      unavailable: unavailableWhen(
        translating,
        [cleaning, "A clean is already running"],
        [queued.has("clean-sfx"), "Waiting for edits to save"],
        [textPassStatus !== undefined && textPassStatus !== "fresh", "Run Clean text first"],
      ),
      pending: cleanSfxM.isPending,
      attention: stageStatus("clean_sfx") === "stale",
    },
    {
      key: "translate-all",
      label: "Translate all",
      icon: <Languages size={14} />,
      hint: "Translate every text block again, except translations written by hand",
      onSelect: () => afterSaves("translate-all", () => translateAllM.mutate()),
      unavailable: unavailableWhen(translating, [translateAllM.isPending, "Already translating"], [queued.has("translate-all"), "Waiting for edits to save"]),
      pending: translateAllM.isPending,
      // Only when a block's source text has changed since it was translated — which is what the flag means, set
      // when a reading or an edit changes the Japanese and cleared when it is translated. The translate stage's own
      // status would add nothing and hides this on a page that has never been translated at all.
      attention: blocks.some((block) => block.needs_translate),
    },
    {
      key: "render",
      label: "Burn lettering",
      icon: <RefreshCw size={14} />,
      hint: "Draw the lettering into the page image",
      shortcut: `${MOD}B`,
      onSelect: () => afterSaves("render", () => renderM.mutate()),
      unavailable: unavailableWhen(translating, [renderM.isPending, "Already rendering"], [queued.has("render"), "Waiting for edits to save"]),
      pending: renderM.isPending,
      attention: renderStage?.status === "stale",
    },
    {
      key: "publish",
      label: "Publish",
      icon: <Send size={14} />,
      shortcut: `${MOD}P`,
      hint: "Send the latest burn to readers, and replace it in open extension tabs",
      tone: "safe",
      onSelect: () => afterSaves("publish", () => {
        // A text edit it waited for may have made the render stale: publishing would push the old image
        if (latestStageStatus("render") === "stale") return;
        // From here until the publish is sent, a second Publish would start another
        setAskingToPublish(true);
        void (async () => {
          try {
            // Asked now, after the saves: the list on screen may be from before them. Open checks are a warning, never
            // a reason not to publish, and a failure to ask is no reason either
            const latest = await getPageChecks(id).catch(() => null);
            if (latest && latest.open > 0 && !(await confirm(publishWarning(latest.open, "this page")))) return;
            publishM.mutate();
          } finally {
            setAskingToPublish(false);
          }
        })();
      }),
      unavailable: unavailableWhen(
        translating,
        [publishM.isPending || askingToPublish, "Already publishing"],
        [queued.has("publish"), "Waiting for edits to save"],
        [!page.has_result, "No result image yet"],
        [renderStage?.status === "stale", "Re-render before publishing"],
      ),
      pending: publishM.isPending,
    },
    {
      key: "file",
      label: page.location ? "Move to another chapter" : "File into a chapter",
      icon: <FolderInput size={14} />,
      hint: page.location ? "Copy this page into another chapter" : "Copy this draft into a chapter so it can be read",
      // After the saves: filing copies the page, tuning included, so an edit still waiting must be in it. The picker
      // is modal, so nothing can be edited while it is open
      onSelect: () => afterSaves("file", () => setFiling(true)),
      unavailable: unavailableWhen(translating, [queued.has("file"), "Waiting for edits to save"]),
      separated: true,
    },
    {
      key: "finalize",
      label: "Finalize…",
      icon: <Archive size={14} />,
      hint: "Delete the working files (regions, masks, passes, history), keeping only the final image",
      tone: "warning",
      // It stands apart from publishing when there is no filing between them
      separated: workspaceId !== null,
      onSelect: () => setFinalizing("finalize"),
      unavailable: unavailableWhen(translating, [!page.has_result, "No finished image yet"]),
    },
    {
      key: "rerun",
      label: page.finalized ? "Redo job…" : "Run again…",
      icon: <RotateCcw size={14} />,
      shortcut: `${MOD}R`,
      hint: "Detect, read, translate and clean the page again from its original",
      onSelect: () => {
        void (async () => {
          const ok = await confirm({
            title: "Run this page again?",
            message: "Every stage runs again from the original image. Regions you drew, text you edited and lettering styles are replaced by what the run finds. What readers see doesn't change until you publish.",
            confirmLabel: "Run again",
            danger: true,
          });
          // After the saves: a tuning edit made just before (detector confidence above all) is what this run is for
          if (ok) afterSaves("rerun", () => rerunM.mutate());
        })();
      },
      unavailable: unavailableWhen(translating, [rerunM.isPending, "Starting…"], [queued.has("rerun"), "Waiting for edits to save"]),
      pending: rerunM.isPending,
      separated: true,
    },
    {
      key: "delete",
      label: page.location ? "Discard…" : "Delete page",
      icon: <Trash2 size={14} />,
      hint: page.location ? "Drop the edits, take the page out of the chapter, or delete it" : "Discard the page and all its images",
      onSelect: () => setDiscarding(true),
      unavailable: unavailableWhen([busy, "Can't discard while the page is being translated"]),
      danger: true,
    },
  ];

  // A locked page takes no change: publish or file what it is, or discard it (unlocking is the toolbar's). A finalized page has no working
  // state left: redo it (original kept), delete its original, or delete it
  const menuActions: MenuAction[] = page.locked && !page.finalized
    ? pageActions.filter((action) => ["publish", "file", "delete"].includes(action.key))
    : page.finalized
    ? [
        // Not while locked: redoing it is a change, refused until it is unlocked
        ...pageActions.filter((action) => action.key === "rerun" && page.raw_kept && !page.locked),
        ...(page.raw_kept
          ? [{
              key: "delete-raw",
              label: "Delete the original…",
              icon: <Archive size={14} />,
              hint: "Free its space; the page becomes read-only for good",
              onSelect: () => setFinalizing("raw"),
              unavailable: unavailableWhen(translating),
            }]
          : []),
        ...pageActions.filter((action) => action.key === "delete"),
      ]
    : pageActions;
  // A workspace's page is filed with its workspace (from the workspace's page), never on its own
  const shownActions = workspaceId === null ? menuActions : menuActions.filter((action) => action.key !== "file");

  // The keys do what the menu and the Lock button would, asked the same way, and say why when they can't
  const fromMenu = (key: string) => () => {
    const action = menuActions.find((a) => a.key === key);
    if (!action) toast.info(page.locked ? "This page is locked: unlock it first (Ctrl+L)" : "Not something this page can do now");
    else if (action.unavailable) toast.info(action.unavailable);
    else action.onSelect();
  };
  /**
   * A change to the selected block's own style from a shortcut (orientation, size), made as the Lettering form would.
   * Every press counts, in order: each is a save on the block's queue (the canvas's), worked out by `change` from the
   * block as the server has it when its turn comes, so presses made while one is still saving, an Undo before it, the
   * Lettering form's pending change (sent first) or a named style just chosen are built on, never lost. The preview
   * steps on at once from what is shown. False when there is no block to change, so the key is left to the browser.
   */
  const stepBlockStyle = (
    label: string,
    change: (own: TextStyle | null, base: StyleLook | undefined) => { style: TextStyle | null; said: string },
  ): boolean => {
    const blockId = selectedBlock;
    if (blockId === null) return false;
    if (page.locked) {
      toast.info("This page is locked: unlock it first (Ctrl+L)");
      return true;
    }
    if (busy || page.finalized) return true;
    const current = qc.getQueryData<StudioPageDetail>(["studio-page", id]);
    const block = current?.blocks.find((b) => b.id === blockId);
    if (!current || !block) return false;
    const baseOf = (styleId: number | null) => (styleId === null ? undefined : current.styles.find((s) => s.id === styleId)?.style);
    // Edits still waiting out their pause (the Lettering form's) go into the queue ahead of this one
    flushPending();
    const shown = change(block.style as TextStyle | null, baseOf(block.style_id));
    setBlockStyle(blockId, shown.style);
    toast.info(shown.said);
    // It waits for the saves made before it that aren't presses (a Lettering form edit in flight holds its next one
    // back until it lands, and that one saves the form's whole style), and for named styles still waiting their turn
    // (`applyStyle`), so a press after either changes what they made, as the preview does. Presses wait for each other
    // only until the one before is queued (on the canvas, or in line for the server without one: `saveBlock`), which
    // keeps them in order without holding each back for the server
    // Its moment: a form edit made after it waits for it (`afterShortcuts`), one made before doesn't; and it starts a
    // new save group for the form, so an edit after it never joins one from before that this press waits for
    const at = editStamp();
    presses.current++;
    const earlier = [...pendingSaves.current].filter((tracked) => !shortcutSaves.current.has(tracked));
    // The choices made before this press, taken now: one made while it waits waits for it, and must not be waited for
    const choicesBefore = styleChoices.current;
    const ready = shortcutTurn.current.then(() => Promise.allSettled(earlier)).then(() => choicesBefore);
    const save = ready.then(() => saveBlock(
      blockId,
      (stored) => ({ style: change(stored.style as TextStyle | null, baseOf(stored.style_id)).style as BlockPatch["style"] }),
      { label, merge: `${label}:${blockId}`, mergeWithin: 2000 },
    ));
    shortcutTurn.current = ready.then(() => {}, () => {});
    // Tracked as it is, so an action waiting on the saves doesn't run after this one failed
    const tracked = trackSave(save);
    shortcutSaves.current.add(tracked);
    pressesSaving.current.set(at, tracked);
    void tracked.catch(() => {}).finally(() => {
      shortcutSaves.current.delete(tracked);
      pressesSaving.current.delete(at);
    });
    save.then(
      (detail) => { if (thisEditor()) setDetail(detail); },
      (error: Error) => {
        toast.error(error.message);
        void qc.invalidateQueries({ queryKey: ["studio-page", id] });
      },
    );
    return true;
  };
  /** Ctrl (⌘) + ← / →: the next orientation, or the previous (Auto → Horizontal → Sideways → Stacked → Auto). */
  const cycleOrientation = (step: 1 | -1) => stepBlockStyle("Change orientation", (own, base) => {
    const next = orientationStep(own, base, step);
    return { style: next.style, said: `Orientation: ${ORIENTATION_NAMES[next.orientation]}` };
  });
  /**
   * Ctrl (⌘) + Plus / Minus: the text a size larger or smaller. A block lettered at an automatic size starts from the
   * size it is lettered at now, which the press then sets as its own.
   */
  const stepSize = (step: 1 | -1) => {
    const lettered = letteringPlan.items.find((item) => item.id === selectedBlock)?.fontSize ?? null;
    return stepBlockStyle("Change text size", (own, base) => {
      const next = sizeStep(own, base, lettered, step * SIZE_STEP, MIN_SIZE, MAX_SIZE);
      return { style: next.style, said: next.size === null ? "Nothing lettered to size yet" : `Text size: ${next.size}` };
    });
  };
  shortcuts.current = {
    arrowright: () => cycleOrientation(1),
    arrowleft: () => cycleOrientation(-1),
    "+": () => stepSize(1),
    "=": () => stepSize(1),
    "-": () => stepSize(-1),
    b: fromMenu("render"),
    r: fromMenu("rerun"),
    p: fromMenu("publish"),
    l: () => {
      if (page.finalized && !page.locked) return;
      if (busy) toast.info("The page is being translated");
      // As the Lock button does: after the saves and what the canvas was still doing
      // Unlocking doesn't wait on drafts kept by refused saves: it is what lets them be saved
      else afterSaves("lock", () => {
        const canvas = canvasHandle.current;
        if (canvas) void canvas.exclusive(() => lock.toggleAsync(page));
        else lock.toggle(page);
      }, { drafts: !page.locked });
    },
  };

  plainKeys.current = {
    // As the header's links do: a link leaves the page without waiting for saves, which go on after it
    turn: (direction) => {
      if (!(direction === 1 ? nextPage : previousPage)) return false;
      turnPage(direction);
      return true;
    },
    // In the side panel's order, text blocks then sound effects; not on a page whose blocks aren't shown
    bubble: (step) => {
      const current = useEditorStore.getState().selectedBlock;
      if (current === null || busy || page.finalized) return false;
      const next = stepBlock(order, current, step);
      if (next === null) return false;
      selectBlock(next);
      return true;
    },
  };
  // In the list's order, stopping at either end; the window, when open, moves with the selection
  windowKeys.current = (step) => {
    const current = useEditorStore.getState().selectedBlock;
    if (current === null || busy || page.finalized) return false;
    const next = adjacentBlock(order, current, step);
    if (next === null) return true;
    if (useEditorStore.getState().blockWindow) openBlockWindow(next, false);
    else selectBlock(next);
    return true;
  };

  const findScope = workspaceId !== null ? { workspace_id: workspaceId } : page.location ? { chapter_id: page.location.chapter_id } : null;

  // The series this page is translated for: its chapter's, else its workspace's. Words added from a block go to its notes
  const seriesOfPage = page.location
    ? { id: page.location.series_id, title: page.location.series_title }
    : workspaceQ.data?.workspace.series_id != null
      ? { id: workspaceQ.data.workspace.series_id, title: workspaceQ.data.workspace.series_title ?? "this series" }
      : null;
  const glossaryTarget: GlossaryTarget | null = seriesOfPage && !frozen
    ? { seriesId: seriesOfPage.id, seriesTitle: seriesOfPage.title, add: (ja, en) => setGlossaryAdd({ ja, en }) }
    : null;

  /**
   * The block window on block `blockId`, where the canvas (beside its bubble) or the Compare view places it: the block
   * as it is shown, over the block as saved, writing through the same saves as everything else.
   */
  const renderWindow = (blockId: number, place: WindowPlace) => {
    const shown = shownBlocks.find((b) => b.id === blockId);
    const saved = blocks.find((b) => b.id === blockId);
    if (!shown || !saved || (shown.kind !== "text" && shown.kind !== "sfx")) return null;
    // Cleaned again on the canvas, where the page's text has been cleaned at all
    const canReclean = view === "canvas" && !frozen && stageStatus("clean_text") !== undefined;
    return (
      <BlockWindow
        place={place}
        pageId={page.id}
        block={shown}
        saved={saved}
        draft={drafts.get(blockId)}
        texts={textSaver}
        disabled={frozen}
        onChanged={setDetail}
        trackSave={trackSave}
        afterSaves={afterSaves}
        queued={queued}
        quick={quick}
        setBlockStyle={setBlockStyle}
        onDelete={() => void removeBlock(blockId)}
        checks={checksQ.data}
        checksLoading={checksQ.isFetching}
        onChecksChanged={setChecks}
        previous={adjacentBlock(order, blockId, -1)}
        next={adjacentBlock(order, blockId, 1)}
        onStep={(to) => openBlockWindow(to, false)}
        onClose={() => useEditorStore.getState().closeBlockWindow()}
        reclean={canReclean ? () => afterSaves(`reclean:${blockId}`, () => canvasHandle.current?.recleanBlock(blockId)) : null}
        focusRequest={windowFocus}
      />
    );
  };
  const windowShown = blockWindow && selectedBlock !== null && !page.finalized;

  return (
    <GlossaryTargetContext.Provider value={glossaryTarget}>
    <LetteringContext.Provider value={lettering}>
    <BlockSaveContext.Provider value={saveBlock}>
    <div className="flex flex-col h-full">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-gray-800">
        <Link
          to={workspaceId !== null ? `/studio/w/${workspaceId}` : page.location ? `/manage/chapters/${page.location.chapter_id}` : "/studio"}
          className="text-gray-400 hover:text-gray-50"
          title={workspaceId !== null ? "Back to the workspace" : page.location ? "Back to the chapter" : "All pages"}
        >
          <ArrowLeft size={18} />
        </Link>
        {workspaceId === null && page.location ? (
          <>
            <h1 className="flex min-w-0 max-w-[min(36rem,60vw)] items-center gap-1.5 text-base font-semibold">
              <Link to={`/read/series/${page.location.series_id}`} title={page.location.series_title} className="min-w-0 max-w-[50%] truncate text-gray-400 hover:text-gray-50">{page.location.series_title}</Link>
              <span className="text-gray-600">›</span>
              <Link to={`/manage/chapters/${page.location.chapter_id}`} title={page.location.chapter_title} className="min-w-0 truncate hover:text-indigo-300">{page.location.chapter_title}</Link>
            </h1>
            <div className="flex items-center gap-1 text-xs text-gray-500">
              <Link
                to={previousPage ? `/studio/pages/${previousPage.id}` : "#"}
                aria-disabled={!previousPage}
                title="Previous page in the chapter (←)"
                aria-label="Previous page in the chapter"
                className={`rounded p-1 ${previousPage ? "hover:bg-gray-800 hover:text-gray-50" : "pointer-events-none opacity-30"}`}
              >
                <ChevronLeft size={14} />
              </Link>
              <span className="tabular-nums">page {page.location.index}/{page.location.total}</span>
              <Link
                to={nextPage ? `/studio/pages/${nextPage.id}` : "#"}
                aria-disabled={!nextPage}
                title="Next page in the chapter (→)"
                aria-label="Next page in the chapter"
                className={`rounded p-1 ${nextPage ? "hover:bg-gray-800 hover:text-gray-50" : "pointer-events-none opacity-30"}`}
              >
                <ChevronRight size={14} />
              </Link>
            </div>
          </>
        ) : workspaceId !== null ? (
          <>
            <h1 className="flex min-w-0 max-w-[min(36rem,60vw)] items-center gap-1.5 text-base font-semibold">
              <Link to={`/studio/w/${workspaceId}`} title={workspaceQ.data?.workspace.name} className="min-w-0 max-w-[60%] truncate text-gray-400 hover:text-gray-50">
                {workspaceQ.data?.workspace.name ?? "Workspace"}
              </Link>
              <span className="text-gray-600">›</span>
              <span className="min-w-0 truncate" title={page.name ?? undefined}>{page.name ?? `Page ${page.id.slice(-8)}`}</span>
            </h1>
            {here >= 0 && (
              <div className="flex items-center gap-1 text-xs text-gray-500">
                <Link
                  to={previousPage ? `/studio/pages/${previousPage.id}` : "#"}
                  aria-disabled={!previousPage}
                  title="Previous page in the workspace (←)"
                  aria-label="Previous page in the workspace"
                  className={`rounded p-1 ${previousPage ? "hover:bg-gray-800 hover:text-gray-50" : "pointer-events-none opacity-30"}`}
                >
                  <ChevronLeft size={14} />
                </Link>
                <span className="tabular-nums">page {here + 1}/{neighbours.length}</span>
                <Link
                  to={nextPage ? `/studio/pages/${nextPage.id}` : "#"}
                  aria-disabled={!nextPage}
                  title="Next page in the workspace (→)"
                  aria-label="Next page in the workspace"
                  className={`rounded p-1 ${nextPage ? "hover:bg-gray-800 hover:text-gray-50" : "pointer-events-none opacity-30"}`}
                >
                  <ChevronRight size={14} />
                </Link>
              </div>
            )}
          </>
        ) : (
          <h1 className="max-w-[min(36rem,60vw)] truncate text-base font-semibold" title={page.name ?? undefined}>{page.name ?? `Page ${page.id.slice(-8)}`}</h1>
        )}
        {(workspaceId !== null || chapterId !== null) && (
          <Link
            to={`${workspaceId !== null ? `/studio/w/${workspaceId}` : `/studio/chapters/${chapterId}`}/script${selectedBlock !== null ? `?line=${id}:${selectedBlock}` : ""}`}
            title={`Every line of the ${workspaceId !== null ? "workspace" : "chapter"} in reading order, to read through and confirm`}
            className="flex items-center gap-1 text-xs text-gray-400 hover:text-gray-50"
          >
            <ScrollText size={14} aria-hidden /> Script
          </Link>
        )}
        <div className="flex flex-wrap gap-1.5">
          {/* The page's state, whether readers have its latest burn, and its stages: two chips at most, the rest folded */}
          <StageSummary page={page} stages={stages} />
          {openChecks > 0 && (
            <button
              onClick={() => setPanelCollapsed(false)}
              className="flex items-center gap-1 rounded-full bg-amber-900/50 px-2 py-0.5 text-xs text-amber-300 hover:bg-amber-900/80"
              title={`Checks before publishing: ${checksQ.data?.issues.filter((issue) => !issue.dismissed).map((issue) => `${issue.block_id !== null ? `#${issue.block_id}` : "page"} ${issue.message}`).join("; ")}`}
            >
              <TriangleAlert size={12} /> {openChecks} to check
            </button>
          )}
        </div>

        <button
          onClick={() => setFindOpen(true)}
          disabled={workspaceId === null && !page.location}
          title={workspaceId === null && !page.location
            ? "Find and replace works over a workspace or a chapter; this page is in neither"
            : `Find and replace in this ${workspaceId !== null ? "workspace" : "chapter"} (Ctrl+Shift+F)`}
          className="flex items-center gap-1.5 rounded-md border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-40"
        >
          <Replace size={13} />
          Replace
        </button>
        <div className="flex items-center rounded-md border border-gray-700 overflow-hidden text-xs" role="group" aria-label="Editor view">
          {(["canvas", "compare"] as const).map((value) => (
            <button
              key={value}
              onClick={() => chooseView(value)}
              aria-pressed={view === value}
              title={value === "canvas" ? "Edit the page: regions, masks and lettering" : "Compare the page's stages side by side"}
              className={`px-2.5 py-1 ${view === value ? "bg-indigo-600 text-white" : "text-gray-400 hover:bg-gray-800"}`}
            >
              {value === "canvas" ? "Canvas" : "Compare"}
            </button>
          ))}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {(!page.finalized || page.locked) && (
            // A state of the page rather than a step of its work, so beside the Actions menu rather than in it. A finalized
            // page shows it only while locked, to be unlocked (and then redone)
            <button
              type="button"
              // After the saves, and after what the canvas was still doing (a region move queued before the click): an edit
              // still on its way would be refused once the page is locked
              onClick={() => afterSaves("lock", () => {
                const canvas = canvasHandle.current;
                if (canvas) void canvas.exclusive(() => lock.toggleAsync(page));
                else lock.toggle(page);
              }, { drafts: !page.locked })}
              disabled={busy || lock.pendingId === page.id || queued.has("lock")}
              aria-pressed={page.locked}
              title={page.locked
                ? `Unlock (${MOD}L): runs and edits may change it again (it stays as it is until they do)`
                : `Lock (${MOD}L): nothing changes it, no run and no edit, until it is unlocked (a credit page, a cover, a page finished by hand)`}
              className={`flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
                page.locked ? "bg-indigo-600 text-white hover:bg-indigo-500" : "bg-gray-800 hover:bg-gray-700"
              }`}
            >
              {lock.pendingId === page.id ? <Loader2 size={14} className="animate-spin" /> : page.locked ? <Lock size={14} /> : <LockOpen size={14} />}
              {page.locked ? "Locked" : "Lock"}
            </button>
          )}
          <ActionsMenu actions={shownActions} title="What can be done to this page: clean, translate, burn, publish, finalize, run again" />
        </div>
      </div>

      {page.locked && !page.finalized && (
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 bg-gray-900/60 px-4 py-2 text-sm text-gray-300">
          <Lock size={14} className="shrink-0 text-gray-400" aria-hidden />
          <span>Locked: shown as it is, read-only. Nothing changes it, no run and no edit, until it is unlocked with the Locked button above.</span>
        </div>
      )}

      {page.finalized && !busy ? (
        <FinalizedView rawKept={page.raw_kept} imageUrl={imageUrl("result.png")} onTurnPage={turnPage} />
      ) : (
      // Kept mounted while the page runs, read-only under the run's progress: taking it down for the run, then up
      // again, fitted it afresh and reloaded every layer, which is most of what blinked
      <div className="relative flex-1 min-h-0 flex flex-col lg:flex-row">
        {busy && <ProcessingOverlay status={page.status} job={job} onStop={() => stopRun(page.id)} />}
        {view === "canvas" ? (
          <PageCanvas
            ref={canvasHandle}
            afterSaves={afterSaves}
            pageId={page.id}
            imageUrl={imageUrl(canvasImage)}
            originalUrl={imageUrl("original.png")}
            page={{ width: page.width, height: page.height }}
            blocks={shownBlocks}
            styles={detail.styles}
            workspaceId={workspaceId}
            onNamedStyle={applyStyleToMany}
            disabled={frozen}
            selectedId={selectedBlock}
            onSelect={selectBlock}
            picked={picked}
            onPick={pickBlock}
            onPickArea={pickBlocks}
            onDetail={setDetail}
            onReload={() => void qc.invalidateQueries({ queryKey: ["studio-page", id] })}
            onPageRetouched={() => { if (thisEditor()) setRetouches((n) => n + 1); }}
            lettering={letteringPlan.items}
            textPreviewAvailable={canvasImage === "clean-text.png" || canvasImage === "clean-sfx.png"}
            onStylePreview={setBlockStyle}
            relayout={relayout}
            initialToolset={readToolset(toolScope)}
            onToolsetChange={(patch) => saveToolset(toolScope, patch)}
            onTurnPage={turnPage}
            onModeChange={(mode) => {
              // Lettering is judged against the cleaned page, where it will be burned
              if (mode === "lettering") showCleaned();
            }}
            onWantsCleaned={showCleaned}
            windowOpen={windowShown}
            renderBlockWindow={renderWindow}
            onOpenBlock={(blockId) => openBlockWindow(blockId, true)}
            toolbarStart={
              <select
                aria-label="Canvas background image"
                value={canvasImage}
                onChange={(e) => {
                  chooseImage(PAGE_IMAGES.find((img) => img.file === e.target.value)?.file ?? canvasImage);
                  // Hand the keyboard back to the canvas so Delete and the tool keys work right away
                  e.currentTarget.blur();
                }}
                className="bg-gray-900 border border-gray-700 rounded-md px-2 py-1 text-xs"
              >
                {PAGE_IMAGES.map((img) => (
                  <option key={img.file} value={img.file}>{img.label}</option>
                ))}
              </select>
            }
          />
        ) : (
          // No bubble to put the window beside here: it keeps a place of its own
          <WindowArea window={windowShown && selectedBlock !== null ? (place) => renderWindow(selectedBlock, place) : null}>
            <StageCompare imageUrl={imageUrl} onTurnPage={turnPage} />
          </WindowArea>
        )}

        {panelCollapsed ? (
        <aside className="shrink-0 border-t lg:border-t-0 lg:border-l border-gray-800 p-1.5 flex lg:flex-col items-center gap-2">
          <button
            onClick={() => setPanelCollapsed(false)}
            title="Show the side panel"
            aria-label="Show the side panel"
            className="p-1.5 rounded-md text-gray-400 hover:text-gray-50 hover:bg-gray-800"
          >
            <PanelRightOpen size={16} />
          </button>
          <span className="text-[11px] text-gray-500 lg:[writing-mode:vertical-rl]">{blocks.length} regions</span>
        </aside>
        ) : (
        // Stacked below lg, at most 40% of the window, so the canvas keeps the rest and the resource monitor's room is
        // room to scroll inside the panel rather than height taken from the canvas
        <aside className="max-h-[40vh] lg:max-h-none lg:w-96 shrink-0 border-t lg:border-t-0 lg:border-l border-gray-800 overflow-y-auto hud-clear p-3 space-y-3">
          {/* Stays in view while the list scrolls, so the panel can be collapsed from anywhere */}
          <div className="sticky -top-3 z-10 -mx-3 -mt-3 px-3 pt-3 pb-2 flex items-center gap-2 text-xs text-gray-500 bg-gray-950/95 backdrop-blur border-b border-gray-800/60">
            {textBlocks.length} text block{textBlocks.length === 1 ? "" : "s"} · {sfxBlocks.length} sound effect{sfxBlocks.length === 1 ? "" : "s"}
            <button
              onClick={() => setPanelCollapsed(true)}
              title="Hide the side panel for more room"
              aria-label="Hide the side panel"
              className="ml-auto p-1 rounded-md text-gray-400 hover:text-gray-50 hover:bg-gray-800"
            >
              <PanelRightClose size={15} />
            </button>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-gray-500">
            <span title="Speech bubbles and captions: read with OCR, translated, removed by Clean text, lettered with the translation">
              <span className="inline-block h-2 w-2 rounded-sm bg-sky-400 mr-1 align-middle" />Text: OCR → translate → Clean text
            </span>
            <span title="Drawn sound effects: not read or translated; removed by Clean SFX when ticked; lettered only when you type new lettering">
              <span className="inline-block h-2 w-2 rounded-sm bg-orange-400 mr-1 align-middle" />Sound effect: Clean SFX, optional new lettering
            </span>
          </div>
          <PageReportsList pageId={page.id} onSelect={selectBlock} />
          <ChecksPanel
            pageId={page.id}
            checks={checksQ.data}
            loading={checksQ.isFetching}
            error={checksQ.error}
            selectedBlock={selectedBlock}
            onSelectBlock={selectBlock}
            onChanged={setChecks}
          />
          {checkScope && <GroupChecks scope={checkScope} currentPageId={page.id} onOpen={openCheck} />}
          {typesetterError && <p className="text-xs text-red-400">Lettering preview unavailable: {typesetterError}</p>}
          {placeError && <p className="text-xs text-amber-400">Couldn't place the lettering yet: {placeError}</p>}
          {/* To read; a row opens the block window, where the block is edited */}
          <div className="space-y-1.5" aria-label="Text blocks">
            {textBlocks.map((block) => (
              <BlockRow key={block.id} block={block} styles={detail.styles} draft={drafts.get(block.id)} checks={checksQ.data?.issues ?? []} selected={selectedBlock === block.id} picked={picked.includes(block.id)} onOpen={() => openBlockWindow(block.id, true)} onPick={() => pickBlock(block.id)} />
            ))}
          </div>
          {sfxBlocks.length > 0 && (
            <div className="pt-2 border-t border-gray-800 space-y-1.5" aria-label="Sound effects">
              <div className="text-xs text-gray-400">Sound effects · ticked ones are removed by Clean SFX; give one lettering to draw it again</div>
              {sfxBlocks.map((block) => (
                <BlockRow key={block.id} block={block} styles={detail.styles} draft={drafts.get(block.id)} checks={checksQ.data?.issues ?? []} selected={selectedBlock === block.id} picked={picked.includes(block.id)} onOpen={() => openBlockWindow(block.id, true)} onPick={() => pickBlock(block.id)} />
              ))}
            </div>
          )}
          <SentNotesPanel sent={detail.translation_notes} />
          <StylesPanel pageId={page.id} selectedBlock={selectedBlock} disabled={frozen} trackSave={trackSave} />
          {/* Not while an action waits for saves: an edit made then would miss the wait already under way */}
          <TuningPanel pageId={page.id} tuning={detail.tuning} disabled={frozen || queued.size > 0} onChanged={setDetail} trackSave={trackSave} registerFlush={registerFlush} />
          <HistoryPanel pageId={page.id} currentRevision={page.revision} disabled={frozen} onRolledBack={onPublished} />
        </aside>
        )}
      </div>
      )}

      {finalizing && (
        <FinalizeDialog
          pageIds={[page.id]}
          onlyRaw={finalizing === "raw"}
          onClose={() => setFinalizing(null)}
          onDone={() => setFinalizing(null)}
        />
      )}

      {filing && (
        <ChapterPicker
          pageId={page.id}
          pageLabel={page.name ?? page.id.slice(-8)}
          filed={page.location !== null && page.location !== undefined}
          onClose={() => setFiling(false)}
          onFiled={(toChapter) => {
            setFiling(false);
            void qc.invalidateQueries({ queryKey: ["studio-page", id] });
            navigate(`/manage/chapters/${toChapter}`);
          }}
        />
      )}

      {discarding && (
        <DiscardPageDialog
          page={{ ...page, worked: page.has_result || blocks.length > 0 || stages.length > 0 }}
          inCanvasTurn={canvasHandle.current ? (task) => canvasHandle.current!.exclusive(task) : undefined}
          onClose={() => setDiscarding(false)}
          onDone={({ deleted, reset }) => {
            setDiscarding(false);
            // Its work is gone: the cleaned page and the result shown may be too, undo would bring back regions that no
            // longer exist, and the painted layers shown are ones it no longer has. Only in the editor that asked
            if (reset && thisEditor()) {
              setCanvasImage("original.png");
              canvasHandle.current?.forgetWork();
            }
            if (deleted) {
              qc.removeQueries({ queryKey: ["studio-page", id] });
              navigate(workspaceId !== null
                ? `/studio/w/${workspaceId}`
                : page.location
                  ? `/manage/chapters/${page.location.chapter_id}`
                  : "/studio");
            } else {
              void qc.invalidateQueries({ queryKey: ["studio-page", id] });
            }
          }}
        />
      )}
      {findOpen && findScope && (
        <FindReplaceDialog
          scope={findScope}
          scopeName={workspaceId !== null ? "workspace" : "chapter"}
          afterSaves={(action) => afterSaves("find-replace", action)}
          runReplace={(apply) => {
            const canvas = canvasHandle.current;
            if (!canvas) return apply();
            // In the canvas's queue: an undo or save queued before it has finished, and nothing queued after it starts
            // until this page's history is cleared — undo would put back texts the replace has since changed
            return canvas.exclusive(async () => {
              try {
                const result = await apply();
                if (result.applied.some((change) => change.page_id === id)) canvas.clearHistory();
                return result;
              } catch (err) {
                // Whether it reached this page can't be told
                canvas.clearHistory();
                throw err;
              }
            });
          }}
          onClose={() => setFindOpen(false)}
        />
      )}
    </div>
    </BlockSaveContext.Provider>
      {glossaryAdd && seriesOfPage && (
        <AddToGlossaryDialog
          seriesId={seriesOfPage.id}
          seriesTitle={seriesOfPage.title}
          ja={glossaryAdd.ja}
          en={glossaryAdd.en}
          onClose={() => setGlossaryAdd(null)}
        />
      )}
    </LetteringContext.Provider>
    </GlossaryTargetContext.Provider>
  );
}

