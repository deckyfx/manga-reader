import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Canvas, Circle, Ellipse, FabricImage, Line, Point, Polyline, Rect, util, type FabricObject } from "fabric";
import {
  createBlock,
  deleteBlock,
  deleteBlocks,
  editBlocks,
  getBlock,
  getPage,
  restoreBlocks,
  type RestoredBlock,
  type StudioBlock,
  putCleanedPatch,
  recleanAreas,
  saveMaskLayer,
  saveRetouchPatch,
  type CleanPatch,
  updateBlock,
  updateBlockGeometry,
  ApiError,
  type BlockGeometry,
  type BlockPatch,
  type MaskLayerName,
  type TextStyle,
  type StudioPageDetail,
} from "../../api";
import {
  blockIdOf,
  blockKind,
  draftOptions,
  geometryKey,
  geometryOf,
  pagePoint,
  polygonGeometry,
  regionKey,
  REGION_COLORS,
  type RegionKind,
} from "./geometry";
import { CommandHistory, type Command } from "./history";
import { MaskLayers, type Area, type StrokeRecord } from "./mask-layers";
import { CloneAim } from "./brush";
import { patchOf, RetouchLayer, type RemoveRecord, type RetouchRecord } from "./retouch-layer";
import { LetteringObject, letteringIdOf } from "./lettering-object";
import { pageTurner } from "./page-turner";
import { wheelIntent } from "./wheel";
import type { Toolset } from "../toolset";
import { canvasSession, ifCurrent, showsTextLayer, useCanvasStore } from "../../stores/canvas";
import { undoPatch, type BlockAfter, type SaveBlock } from "../editor/block-save";
import { blocksInArea, patchStyle } from "./pick";
import { lookOverride, placementOf } from "../../../src/shared/text-styles";
import { tooManyBlocks } from "../../../src/shared/block-batch";
import { PickedBar } from "./PickedBar";

/** A deleted block as the restore takes it back. */
const restorable = (block: StudioBlock): RestoredBlock => ({
  idx: block.id,
  kind: blockKind(block),
  x: block.x,
  y: block.y,
  w: block.w,
  h: block.h,
  ...(block.shape ? { shape: block.shape as BlockGeometry["shape"] } : {}),
  include: block.include,
  include_edited: block.include_edited,
  source_text: block.source_text,
  translated_text: block.translated_text,
  source_edited: block.source_edited,
  translation_edited: block.translation_edited,
  style: block.style,
  // Its named style comes back with it; the server keeps the look instead if that style can't be named again
  style_id: block.style_id,
  named_style: block.named_style,
});

/** What the canvas is set to right now, for handlers registered once (see the store). */
const canvasState = () => useCanvasStore.getState();
import {
  isTyping,
  MAX_ZOOM,
  MIN_REGION,
  MIN_ZOOM,
  NOT_CLEANED,
  paints,
  PANEL_PLACING_HEIGHT,
  PICK_COLOR,
  PANEL_WIDTH,
  type CanvasActions,
} from "./config";

import { CanvasToolbar } from "./CanvasToolbar";
import { clampPanelPin, readPanelPin, savePanelPin, windowSpot, type PanelPin } from "./panel-pin";
import { hiddenBoxCount, recleanPlan, syncLettering, syncRegions, type Entry } from "./layer-sync";
import type { PageCanvasProps } from "./props";
import { useCanvasShortcuts } from "./useCanvasShortcuts";

export type { EditMode, Tool } from "./config";
export type { PageCanvasHandle } from "./props";

interface PolygonDraft {
  points: { x: number; y: number }[];
  markers: Circle[];
  outline: Polyline | null;
  rubber: Line;
}

/** What the canvas says when its background image can't be loaded. */
const IMAGE_FAILED = "Could not load the page image";

/**
 * Fabric canvas for editing a page's regions: draw rectangles, ellipses and polygons, move / resize / delete them,
 * zoom and pan, undo and redo. The server is the source of truth: every change is sent right away and the canvas
 * redraws from the returned blocks.
 */
export function PageCanvas({
  pageId, imageUrl, originalUrl, page, blocks, styles = [], workspaceId = null, disabled, selectedId, onSelect, picked: pickedIds, onPick, onPickArea, afterSaves, onDetail, onReload, toolbarStart, onImagesChanged,
  lettering, textPreviewAvailable, onStylePreview, relayout, onTurnPage, onModeChange, onWantsCleaned, onPageRetouched, windowOpen = false, renderBlockWindow, onOpenBlock, initialToolset, onToolsetChange, onNamedStyle, ref,
}: PageCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  // Only blocks the page still has: one chosen may have been deleted, or the page reloaded, since
  const picked = useMemo(() => pickedIds.filter((id) => blocks.some((b) => b.id === id)), [pickedIds, blocks]);
  const canvasRef = useRef<Canvas | null>(null);
  const entriesRef = useRef(new Map<number, Entry>());
  const actionsRef = useRef<CanvasActions | null>(null);
  const fittedRef = useRef(false);
  /** The page's image is up, or couldn't be: until then the wheel doesn't turn on to the next. */
  const shownRef = useRef(false);
  const spaceRef = useRef(false);
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  // The toolset starts where the previous page of the workspace left it; read once, since the canvas owns it after
  const [startingToolset] = useState<Toolset>(() => initialToolset ?? {});
  // Opened with the toolset the previous page was left with. In a layout effect, so the store is set before paint
  // without updating the outgoing canvas — which is still mounted while this one renders — mid-render. The ref
  // keeps StrictMode's second mount in development from opening the page twice.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current) return;
    opened.current = true;
    useCanvasStore.getState().open(startingToolset);
  }, [startingToolset]);
  const { tool, kind, brushLayer, retouchBrush, brushSize, showMask, showText, showBoxes, mode, paintedAreas, peekOriginal } = useCanvasStore();
  /**
   * The page these rendered values belong to. The first render of a new canvas reads the store before the layout
   * effect above opens it, so it holds the *previous* page's tools — and an effect from that render runs all the
   * same. Anything that tells the editor what it is looking at, or writes to the workspace's remembered toolset,
   * has to sit out that one render, or it would report the page the user just left.
   */
  const session = useCanvasStore((state) => state.session);
  const rendersThisPage = (): boolean => session === useCanvasStore.getState().session;
  const { setPaintedAreas, setRecleaning, setZoom, addBusy, setError } = useCanvasStore.getState();
  /** Bumped to load the mask layers from the server again (after a failed save). */
  const [layersNonce, setLayersNonce] = useState(0);
  const maskRef = useRef<MaskLayers | null>(null);
  /** The retouch layer over the cleaned page, which the remove, clone and restore brushes paint. */
  const retouchRef = useRef<RetouchLayer | null>(null);
  /**
   * What undo and redo showed while the page's retouch layer was loading: put on it once it's loaded, since the
   * snapshot it read may be from before them. Each entry writes a whole box, so one already in the snapshot does no harm.
   */
  const retouchReplay = useRef<{ pageId: string; shown: { record: RetouchRecord; state: "before" | "after" }[] } | null>(null);
  /** The cleaned page the background shows, for the clone brush, or why it shows none (see RetouchLayer.showCleaned). */
  const cleanedRef = useRef<CanvasImageSource | string>("Loading the page image…");
  const offerCleaned = (cleaned: CanvasImageSource | string) => {
    cleanedRef.current = cleaned;
    retouchRef.current?.showCleaned(cleaned);
  };
  /** Where the clone brush copies from (Alt+click). */
  const aimRef = useRef(new CloneAim());
  const brushCursorRef = useRef<Circle | null>(null);
  const cloneMarkerRef = useRef<Circle | null>(null);
  /** Floating lettering objects by block id. */
  const letteringRef = useRef(new Map<number, LetteringObject>());
  const panelHostRef = useRef<HTMLDivElement>(null);
  const [panelPosition, setPanelPosition] = useState<{ left: number; top: number } | null>(null);
  /**
   * Where the user dragged the lettering panel; it stays there for every selection, and every page, until it's set to
   * follow again. Read as the canvas mounts (once per page) and clamped to this canvas area by updatePanelRef.
   */
  const [panelPin, setPanelPin] = useState<PanelPin | null>(readPanelPin);
  /**
   * The user's own moves (a drag, Follow) are kept; the re-clamp below is not, so a window made smaller for a moment
   * doesn't pull the place kept for the next page in with it.
   */
  const pinPanel = useCallback((pin: PanelPin | null) => {
    setPanelPin(pin);
    savePanelPin(pin);
  }, []);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const historyRef = useRef<CommandHistory | null>(null);
  historyRef.current ??= new CommandHistory(rerender);
  const history = historyRef.current;

  // Latest props for handlers registered once on the canvas; what the canvas is *set to* lives in the store, which
  // those handlers read with getState()
  const showTextLayer = showsTextLayer(useCanvasStore.getState(), textPreviewAvailable);
  const live = useRef({
    pageId, page, blocks, styles, workspaceId, disabled, selectedId, picked, lettering, textPreviewAvailable, afterSaves,
    onSelect, onPick, onPickArea, onDetail, onReload, onImagesChanged, onStylePreview, relayout, onTurnPage, onModeChange, onWantsCleaned, onPageRetouched, onToolsetChange, onOpenBlock,
  });
  live.current = {
    pageId, page, blocks, styles, workspaceId, disabled, selectedId, picked, lettering, textPreviewAvailable, afterSaves,
    onSelect, onPick, onPickArea, onDetail, onReload, onImagesChanged, onStylePreview, relayout, onTurnPage, onModeChange, onWantsCleaned, onPageRetouched, onToolsetChange, onOpenBlock,
  };
  // Undo and redo ask when their turn in the queue comes: the page may have started a run, or been locked, since
  history.frozen = () => live.current.disabled;

  // Every toolset change is handed on, so the workspace's next page opens with it
  useEffect(() => {
    if (!rendersThisPage()) return;
    live.current.onToolsetChange?.({ tool, kind, brushLayer, retouchBrush, brushSize, showMask, mode, showText });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, kind, brushLayer, retouchBrush, brushSize, showMask, mode, showText, session]);

  /** Runs server changes one after another; a failure shows the error, drops the history and reloads the page. */
  const enqueue = useCallback((task: () => Promise<void>) => {
    // Whatever this reports belongs to the page open now; a page opened meanwhile has its own busy count and error
    const session = canvasSession();
    addBusy(1);
    queueRef.current = queueRef.current
      .then(async () => {
        await task();
        ifCurrent(session, () => setError(null));
      })
      .catch((err: unknown) => {
        ifCurrent(session, () => setError(err instanceof Error ? err.message : String(err)));
        history.clear();
        for (const entry of entriesRef.current.values()) entry.key = "";
        // The reload brings back the server's styles: pending canvas baselines no longer apply
        styleBaselineRef.current.clear();
        live.current.onReload();
        // A failed layer save leaves the overlay ahead of the server: show what the server has
        setLayersNonce((n) => n + 1);
      })
      .finally(() => ifCurrent(session, () => addBusy(-1)));
  }, [history, addBusy, setError]);

  /** Applies a change now and records it for undo. */
  const perform = useCallback((command: Command) => {
    enqueue(async () => {
      await command.redo();
      history.push(command);
    });
  }, [enqueue, history]);

  /** Asks for the block window on a block, with the keyboard in it (a double-click, or Enter). */
  const openBlock = (id: number | null | undefined) => {
    if (id !== null && id !== undefined) live.current.onOpenBlock?.(id);
  };

  /** Highest block id in a detail: a newly created block always gets the next index. */
  const newestId = (detail: StudioPageDetail): number => Math.max(...detail.blocks.map((b) => b.id));

  const createRegion = useCallback((regionKind: RegionKind, geometry: BlockGeometry) => {
    let current: number | null = null;
    perform({
      label: "Add region",
      redo: async () => {
        const detail = await createBlock(live.current.pageId, regionKind, geometry);
        const id = newestId(detail);
        if (current !== null) history.alias(current, id);
        current = id;
        live.current.onDetail(detail);
        live.current.onSelect(id);
      },
      undo: async () => {
        if (current === null) return;
        live.current.onDetail(await deleteBlock(live.current.pageId, history.resolve(current)));
        live.current.onSelect(null);
      },
    });
  }, [history, perform]);

  const reshapeRegion = useCallback((id: number, before: BlockGeometry, after: BlockGeometry) => {
    const apply = (geometry: BlockGeometry) => async () => {
      live.current.onDetail(await updateBlockGeometry(live.current.pageId, history.resolve(id), geometry));
    };
    perform({ label: "Move or resize region", redo: apply(after), undo: apply(before) });
  }, [history, perform]);

  /**
   * Deletes regions as one step; undo brings each back with its text, cleaning choice and lettering style. Both ways
   * are one request, so a failure leaves all of them as they were rather than some. What undo puts back is what the
   * server answered the delete with — the regions as they were when they went, including a save that landed a moment
   * before — and they go back under their own ids, so nothing needs remapping unless an id was taken meanwhile.
   */
  const deleteRegions = useCallback((ids: readonly number[]) => {
    if (ids.length === 0) return;
    // Refused here rather than by the server: a refused request would cost the undo history, and nothing changed
    const tooMany = tooManyBlocks(ids.length);
    if (tooMany) return setError(tooMany);
    // The deletion belongs to this page: queued work must not delete or recreate a block on a page opened meanwhile
    const pageId = live.current.pageId;
    /** Each region's id now, by the id it was chosen under: it changes only if undo has to put it back elsewhere. */
    const current = new Map(ids.map((id) => [id, id]));
    const idNow = (id: number): number => history.resolve(current.get(id) ?? id);
    /** The regions as the last delete removed them, with the id each was chosen under. */
    let removed: { chosen: number; block: StudioBlock }[] = [];
    perform({
      label: ids.length === 1 ? "Delete region" : `Delete ${ids.length} regions`,
      redo: async () => {
        const result = await deleteBlocks(pageId, ids.map(idNow));
        const byId = new Map(result.deleted.map((block) => [block.id, block]));
        removed = ids.flatMap((chosen) => {
          const block = byId.get(idNow(chosen));
          return block ? [{ chosen, block }] : [];
        });
        if (live.current.pageId !== pageId) return;
        live.current.onDetail(result.page);
        live.current.onSelect(null);
      },
      undo: async () => {
        const result = await restoreBlocks(pageId, removed.map(({ block }) => restorable(block)));
        removed.forEach(({ chosen, block }, i) => {
          const restored = result.ids[i] ?? block.id;
          // Only when its own id was taken: other steps then find the region under the new one
          if (restored !== block.id) history.alias(block.id, restored);
          current.set(chosen, restored);
        });
        if (live.current.pageId !== pageId) return;
        live.current.onDetail(result.page);
        // They come back chosen, as they were when deleted
        live.current.onPickArea(result.ids);
      },
    });
  }, [history, perform, setError]);

  /**
   * Deletes once the edits waiting to be saved are in (a field just left, a style change still in its pause), as
   * deleting from the side list does: one landing after the delete would find its block gone, and the failure would
   * take the undo history with it.
   */
  const deleteWhenSaved = useCallback((ids: readonly number[]) => {
    const chosen = [...ids];
    const afterSaves = live.current.afterSaves;
    if (afterSaves) afterSaves(`delete:${chosen.join(",")}`, () => deleteRegions(chosen));
    else deleteRegions(chosen);
  }, [deleteRegions]);

  /**
   * One edit on several blocks as one step, made in one request so a failure leaves all of them as they were. What
   * each block gets is worked out from the server's copy when the step's turn comes in the queue, after the steps
   * before it (two quick clicks each see the other's result), and what undo puts back is what the server answered
   * with: each block as it was just before, under the page's lock.
   */
  const editBlocksAsOne = useCallback((ids: readonly number[], label: string, editFor: (block: StudioBlock) => BlockPatch, onSaved?: () => void): Promise<void> => {
    // One request or none: more than it takes is refused before anything is queued, with the history kept
    const tooMany = tooManyBlocks(ids.length);
    if (tooMany) {
      setError(tooMany);
      return Promise.reject(new Error(tooMany));
    }
    /** Settles when the step is first made, so a caller can wait for it (Burn lettering waits for a style choice). */
    let made = { resolve: (): void => {}, reject: (_err: unknown): void => {} };
    const done = new Promise<void>((resolve, reject) => {
      made = { resolve, reject };
    });
    let first = true;
    const pageId = live.current.pageId;
    /** By the id each block was chosen under; worked out on the first run and sent again by a redo. */
    let after: (BlockPatch & { idx: number })[] | null = null;
    let before: (BlockPatch & { idx: number })[] = [];
    const send = async (edits: (BlockPatch & { idx: number })[]) => {
      const result = await editBlocks(pageId, edits.map((edit) => ({ ...edit, idx: history.resolve(edit.idx) })));
      if (live.current.pageId === pageId) live.current.onDetail(result.page);
      onSaved?.();
      return result;
    };
    perform({
      label,
      redo: async () => {
        const once = first;
        first = false;
        try {
          await makeEdits();
          if (once) made.resolve();
        } catch (err) {
          if (once) made.reject(err);
          throw err;
        }
      },
      undo: async () => {
        if (before.length > 0) await send(before);
      },
    });
    return done;

    async function makeEdits(): Promise<void> {
        if (!after) {
          const page = await getPage(pageId);
          after = ids.flatMap((id) => {
            const block = page.blocks.find((b) => b.id === history.resolve(id));
            return block ? [{ idx: id, ...editFor(block) }] : [];
          });
        }
        const edits = after;
        if (edits.length === 0) return;
        const result = await send(edits);
        before = edits.map((edit, i) => {
          const was = result.before[i];
          return { idx: edit.idx, ...(was ? undoPatch(was, edit, canName) : {}) };
        });
    }
  }, [history, perform, setError]);

  /** Whether a block on this page may be put back in this named style: its workspace's (see undoPatch). */
  const canName = (styleId: number): boolean =>
    live.current.styles.some((s) => s.id === styleId && s.workspace_id === live.current.workspaceId);

  /**
   * Gives several blocks the same style settings, each keeping the rest of its own: shown at once from what the canvas
   * shows, stored from what the server has (see editBlocksAsOne).
   */
  const restyleBlocks = useCallback((ids: readonly number[], patch: Partial<TextStyle>, label: string) => {
    // Nothing shown for a change that won't be made
    const tooMany = tooManyBlocks(ids.length);
    if (tooMany) return setError(tooMany);
    // A block in a named style is given what it sets over that style: "bold" on a block whose style is italic is an
    // override, while on one with no style it is the automatic font, and stored as nothing
    const namedLookOf = (id: number) => {
      const styleId = live.current.blocks.find((b) => b.id === id)?.style_id ?? null;
      return styleId === null ? undefined : live.current.styles.find((s) => s.id === styleId)?.style;
    };
    const shown = new Map(ids.map((id) => [id, patchStyle(currentStyle(id), lookOverride(patch, namedLookOf(id)))]));
    for (const [id, style] of shown) {
      styleBaselineRef.current.set(id, style);
      live.current.onStylePreview(id, style);
    }
    editBlocksAsOne(ids, label, (block) => ({ style: patchStyle((block.style ?? null) as TextStyle | null, lookOverride(patch, block.named_style)) }), () => {
      // Saved: the server's styles are current again, unless a later change on the canvas is waiting
      for (const [id, style] of shown) if (styleBaselineRef.current.get(id) === style) styleBaselineRef.current.delete(id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- currentStyle never changes (useCallback with no deps) and is declared further down: naming it here would read it before it exists
  }, [editBlocksAsOne, setError]);

  /**
   * Letters several blocks in a named style (null: none) as one step: each keeps where its text sits, and loses the look
   * it had, as one block does (see applyStyle in the page editor). Undo gives each its style and look back.
   */
  const applyStyleToBlocks = useCallback((ids: readonly number[], styleId: number | null): Promise<void> => {
    const name = styleId === null ? null : live.current.styles.find((s) => s.id === styleId)?.name;
    return editBlocksAsOne(
      ids,
      name ? `Letter ${ids.length} regions in ${name}` : `Take ${ids.length} regions out of their style`,
      (block) => ({ style_id: styleId, style: placementOf((block.style ?? null) as TextStyle | null) }),
    );
  }, [editBlocksAsOne]);

  /** Whether the clean passes remove several blocks, as one step; undo gives each its own choice back, and whose it was. */
  const includeBlocks = useCallback((ids: readonly number[], include: boolean) => {
    editBlocksAsOne(ids, include ? `Clean ${ids.length} regions` : `Leave ${ids.length} regions uncleaned`, () => ({ include }));
  }, [editBlocksAsOne]);

  /** Makes several blocks text blocks or sound effects, as one step; undo gives each its kind and cleaning choice back. */
  const kindBlocks = useCallback((ids: readonly number[], kind: "text" | "sfx") => {
    editBlocksAsOne(ids, kind === "text" ? `Make ${ids.length} regions text` : `Make ${ids.length} regions sound effects`, () => ({ kind }));
  }, [editBlocksAsOne]);

  /**
   * A block's text, cleaning choice or style from the side panel or the lettering panel: saved after the canvas's own
   * changes and recorded, so Undo takes it back — by saving what was there, an edit like any other. What was there is
   * read from the server when this save's turn comes, not taken from the caller: an undo queued before it may still be
   * changing that block, and a field entered meanwhile would hold the text from before the undo.
   */
  const saveBlock: SaveBlock = useCallback((id: number, edit: BlockAfter, step) => new Promise((resolve, reject) => {
    const pageId = live.current.pageId;
    const apply = async (patch: BlockPatch): Promise<StudioPageDetail> => {
      const detail = await updateBlock(pageId, history.resolve(id), patch);
      if (live.current.pageId === pageId) live.current.onDetail(detail);
      return detail;
    };
    enqueue(async () => {
      /** The save names the text revision it was written over (the block window's do): refused, it changed nothing. */
      let named = false;
      try {
        // A save that continues the step before (the same visit to a field) is undone with that step, and needs no
        // "before" of its own; asked and pushed at one moment, so the answer can't change in between
        const at = history.time();
        // An edit worked out from the block reads it now, in its turn
        const stored = typeof edit === "function" || !history.joins(step, at) ? await getBlock(pageId, history.resolve(id)) : null;
        const after = typeof edit === "function" ? edit(stored!) : edit;
        named = after.rev !== undefined;
        const before = history.joins(step, at) || !stored ? null : undoPatch(stored, after, canName);
        const detail = await apply(after);
        // The text revision a save named is the one it was written over: a redo, after an undo made another, writes
        // over that one as every step of the history does
        const { rev: _named, ...again } = after;
        history.push({
          label: step.label,
          merge: step.merge,
          mergeWithin: step.mergeWithin,
          undo: async () => {
            if (before) await apply(before);
          },
          redo: async () => void (await apply(again)),
        }, at);
        resolve(detail);
      } catch (err) {
        reject(err);
        // Refused because the block's text moved on since the save's text was written (it named that revision):
        // nothing changed, so the history stands; the caller says so and offers the choice
        if (named && err instanceof ApiError && err.status === 409) return;
        // The queue shows the error, forgets the history and reloads the page, as for any failed change
        throw err;
      }
    });
  }), [enqueue, history]);

  /**
   * Runs work from outside the canvas (a find and replace) in the canvas's queue: what was queued before it, an undo
   * included, has finished, and nothing queued after it starts until it has. Its failure is the caller's to report.
   */
  const exclusive = <T,>(task: () => Promise<T>): Promise<T> => {
    const session = canvasSession();
    addBusy(1);
    const result = queueRef.current.then(task);
    queueRef.current = result.then(() => {}, () => {}).finally(() => ifCurrent(session, () => addBusy(-1)));
    return result;
  };

  useImperativeHandle(ref, () => ({
    deleteBlock: (id: number) => {
      if (live.current.disabled) return;
      deleteRegions([id]);
    },
    saveBlock,
    exclusive,
    applyStyleToBlocks,
    recleanBlock: (id: number) => {
      const block = live.current.blocks.find((b) => b.id === id);
      if (block && !live.current.disabled) reclean([{ x: block.x, y: block.y, w: block.w, h: block.h }], []);
    },
    clearHistory: () => history.clear(),
    forgetWork: () => {
      history.clear();
      setPaintedAreas([]);
      setLayersNonce((n) => n + 1);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [deleteRegions, saveBlock, applyStyleToBlocks, history]);

  /**
   * Saves the painted layers a stroke changed, to the page and layers it was painted on (the user may have moved to
   * another page while an earlier save was in flight); the server marks the clean stages stale.
   */
  const saveLayers = useCallback(async (pageId: string, mask: MaskLayers, touched: Record<MaskLayerName, boolean>) => {
    for (const name of ["add", "erase"] as const) {
      if (!touched[name]) continue;
      const detail = await saveMaskLayer(pageId, name, mask.exportLayer(name));
      // A late answer for a page the editor has left must not replace the current page's detail
      if (live.current.pageId === pageId) live.current.onDetail(detail);
    }
  }, []);

  const paintStroke = useCallback((record: StrokeRecord) => {
    const pageId = live.current.pageId;
    const mask = maskRef.current;
    if (!mask) return;
    // The stroke is already on the layer when it's recorded: only a later redo paints it again
    let firstRun = true;
    const show = (state: "before" | "after") => {
      mask.apply(record, state);
      if (maskRef.current === mask) canvasRef.current?.requestRenderAll();
    };
    // The page this stroke was painted on; its saves can land after another page has opened
    const strokeSession = canvasSession();
    /** Queues the stroke's area for Re-clean: only when the change can add pixels to the effective mask. */
    const markForReclean = () => {
      // Not `live.current.pageId === pageId` — both are this canvas's own, so that was always true. The painted
      // areas are shared, and the next page must not be offered a Re-clean of coordinates from this one.
      ifCurrent(strokeSession, () => setPaintedAreas((areas) => [...areas, record.area]));
    };
    perform({
      label: record.layer === "add" ? "Paint mask" : "Erase mask",
      redo: async () => {
        const replay = !firstRun;
        if (replay) show("after");
        firstRun = false;
        await saveLayers(pageId, mask, record.touched);
        // The first run is queued below, right away; a redone add paints the text back in
        if (replay && record.layer === "add") markForReclean();
      },
      undo: async () => {
        show("before");
        await saveLayers(pageId, mask, record.touched);
        // Undoing an erase brings detected pixels back into the mask
        if (record.layer === "erase") markForReclean();
      },
    });
    if (record.layer === "add") markForReclean();
  }, [perform, saveLayers, setPaintedAreas]);

  /** What the status line says after a re-clean whose change is too large to send back: it has no undo. */
  const TOO_LARGE_TO_UNDO = "Cleaned, but the change is too large to undo";

  /** The cleaned page changed (a re-clean, its undo or redo, a retouch stroke): the stage images and text areas follow. */
  const pageChanged = (pageId: string, images: boolean) => {
    if (live.current.pageId !== pageId) return;
    if (images) live.current.onImagesChanged();
    live.current.onPageRetouched?.();
  };

  /**
   * A change to the cleaned page made by a re-clean, as an undoable command: both directions put one side of its patch
   * back, and the server refuses if the page no longer holds the other side there (it was cleaned again since).
   */
  const cleanedPatchCommand = useCallback((pageId: string, patch: CleanPatch, label: string): Command => {
    const put = (image: string, expect: string) => async () => {
      const detail = await putCleanedPatch(pageId, { x: patch.x, y: patch.y, image, expect });
      if (live.current.pageId !== pageId) return;
      live.current.onDetail(detail);
      pageChanged(pageId, true);
    };
    return { label, undo: put(patch.before, patch.after), redo: put(patch.after, patch.before) };
  }, []);

  /**
   * Shows a retouch stroke's pixels as they were before or after it, and saves that box; the render goes stale. Shown
   * on the page's retouch layer as it is now (one loaded again from the server after a failed save included), and
   * saved from the record itself, which is what the layer then holds there: a save still queued when the page was
   * turned has no layer any more, and must not lose the stroke.
   */
  const showRetouch = useCallback(async (pageId: string, record: RetouchRecord, state: "before" | "after") => {
    const layer = retouchRef.current;
    if (layer?.pageId === pageId) {
      layer.apply(record, state);
      canvasRef.current?.requestRenderAll();
    } else if (retouchReplay.current?.pageId === pageId) {
      retouchReplay.current.shown.push({ record, state });
    }
    const detail = await saveRetouchPatch(pageId, record.area.x, record.area.y, patchOf(record[state]));
    if (live.current.pageId !== pageId) return;
    live.current.onDetail(detail);
    pageChanged(pageId, false);
  }, []);

  /** Saves a clone or restore stroke's box of the retouch layer, as undo and redo leave it. */
  const retouchStroke = useCallback((record: RetouchRecord) => {
    const pageId = live.current.pageId;
    perform({
      label: record.brush === "clone" ? "Clone" : "Restore the original",
      // The stroke is already on the layer when it's recorded: showing it again changes nothing
      redo: () => showRetouch(pageId, record, "after"),
      undo: () => showRetouch(pageId, record, "before"),
    });
  }, [perform, showRetouch]);

  /**
   * Cleans the spot a remove stroke painted, after the changes already queued; the tint stays until it's done, and no
   * retouch stroke starts meanwhile. Clone and restore strokes over the spot come off with it (they would hide the
   * cleaned page). Undone and redone as one, through the patch the server answers with — recorded as soon as the
   * page has changed, before the layer is saved, so a failure there can't leave a change with no undo.
   */
  const removeStroke = useCallback((record: RemoveRecord) => {
    const pageId = live.current.pageId;
    const layer = retouchRef.current;
    if (!layer) return;
    const erased = layer.eraseUnder(record);
    /** Puts the layer's display back where the server's layer is: before the erasure, which it never got. */
    const unerase = () => {
      if (erased && retouchRef.current?.pageId === pageId) retouchRef.current.apply(erased, "before");
    };
    const session = canvasSession();
    addBusy(1);
    setRecleaning(true);
    queueRef.current = queueRef.current
      .then(async () => {
        try {
          let cleaned: Command | null = null;
          let tooLarge = false;
          try {
            const { patch, undo_too_large, ...detail } = await recleanAreas(pageId, [record.area], record.mask);
            if (live.current.pageId !== pageId) return;
            live.current.onDetail(detail);
            pageChanged(pageId, true);
            cleaned = patch ? cleanedPatchCommand(pageId, patch, "Remove") : null;
            tooLarge = undo_too_large;
          } catch (err) {
            unerase();
            throw err;
          }
          // Undo of the cleaning alone would be half of it; a change too large to undo has none, and the commands
          // before it would put back pixels it has replaced, so they go too
          if (tooLarge) history.clear();
          else if (cleaned || erased) {
            history.push({
              label: "Remove",
              undo: async () => {
                await cleaned?.undo();
                if (erased) await showRetouch(pageId, erased, "before");
              },
              redo: async () => {
                await cleaned?.redo();
                if (erased) await showRetouch(pageId, erased, "after");
              },
            });
          }
          if (erased) {
            try {
              await showRetouch(pageId, erased, "after");
            } catch (err) {
              // The save may have been written before it failed: show the layer the server has, whichever it is. The
              // recorded command still puts it right: its undo saves the layer as it was, its redo erases again
              if (live.current.pageId === pageId) setLayersNonce((n) => n + 1);
              throw err;
            }
          }
          ifCurrent(session, () => setError(tooLarge ? TOO_LARGE_TO_UNDO : null));
        } catch (err) {
          if (live.current.pageId === pageId) ifCurrent(session, () => setError(err instanceof Error ? err.message : String(err)));
        } finally {
          layer.clearRemoval();
          canvasRef.current?.requestRenderAll();
        }
      })
      .finally(() => ifCurrent(session, () => {
        setRecleaning(false);
        addBusy(-1);
      }));
  }, [history, cleanedPatchCommand, showRetouch, addBusy, setError, setRecleaning]);

  /** Strokes of the retouch tool, for the canvas's handlers registered once. */
  const retouchActions = useRef({ retouchStroke, removeStroke });
  retouchActions.current = { retouchStroke, removeStroke };

  /** Moves, resizes or rotates a block's text box: previewed at once, saved as an undoable style change. */
  /**
   * The latest style each block was given on the canvas, kept until that change's own save lands: a second quick move
   * must record the first move's result as its "before", even if a page refresh brings back the older style meanwhile
   * (the editor is remounted per page, so entries never outlive their page).
   */
  const styleBaselineRef = useRef(new Map<number, TextStyle | null>());

  /** The block's current lettering style, including canvas changes not rendered into `blocks` yet. */
  const currentStyle = useCallback((id: number): TextStyle | null => {
    const baseline = styleBaselineRef.current;
    if (baseline.has(id)) return baseline.get(id) ?? null;
    return (live.current.blocks.find((b) => b.id === id)?.style ?? null) as TextStyle | null;
  }, []);

  /** Moves, resizes or rotates a block's text box: previewed at once, saved as an undoable style change. */
  const restyle = useCallback((id: number, before: TextStyle | null, after: TextStyle | null) => {
    // The change belongs to this page: a queued save must not write to, or update, a page opened meanwhile
    const pageId = live.current.pageId;
    styleBaselineRef.current.set(id, after);
    live.current.onStylePreview(id, after);
    const apply = (style: TextStyle | null) => async () => {
      const target = history.resolve(id);
      if (live.current.pageId === pageId) live.current.onStylePreview(target, style);
      const detail = await updateBlock(pageId, target, { style });
      // Saved: the server now has this style, so the block's own value is current again
      if (styleBaselineRef.current.get(id) === style) styleBaselineRef.current.delete(id);
      if (live.current.pageId === pageId) live.current.onDetail(detail);
    };
    perform({ label: "Move, resize or rotate text", redo: apply(after), undo: apply(before) });
  }, [history, perform]);

  // Canvas lifecycle: created by hand inside the host so React never reconciles Fabric's DOM; StrictMode-safe
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // The maps the cleanup empties: made once with their refs, never replaced
    const letteringObjects = letteringRef.current;
    const entries = entriesRef.current;
    const element = document.createElement("canvas");
    host.appendChild(element);
    const canvas = new Canvas(element, {
      width: host.clientWidth,
      height: host.clientHeight,
      selection: false,
      preserveObjectStacking: true,
      uniformScaling: false,
      fireMiddleClick: true,
      stopContextMenu: true,
      backgroundColor: "#030712",
    });
    canvasRef.current = canvas;

    const resize = new ResizeObserver(() => {
      canvas.setDimensions({ width: host.clientWidth, height: host.clientHeight });
      canvas.requestRenderAll();
    });
    resize.observe(host);

    const setZoomTo = (value: number, at: Point) => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
      canvas.zoomToPoint(at, next);
      setZoom(next);
      live.current.onToolsetChange?.({ zoom: next });
      canvas.requestRenderAll();
    };

    const fit = () => {
      const { width, height } = live.current.page;
      if (!width || !height) return;
      const cw = canvas.getWidth();
      const ch = canvas.getHeight();
      const scale = Math.min(cw / width, ch / height) * 0.96;
      canvas.setViewportTransform([scale, 0, 0, scale, (cw - width * scale) / 2, (ch - height * scale) / 2]);
      setZoom(scale);
      live.current.onToolsetChange?.({ zoom: null });
      canvas.requestRenderAll();
    };

    /**
     * Opens a page at a remembered zoom rather than fitted: centred across, and from the top when it's taller than
     * the view, which is where a tall page is read from.
     */
    const openAt = (scale: number) => {
      const { width, height } = live.current.page;
      if (!width || !height) return fit();
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
      const cw = canvas.getWidth();
      const ch = canvas.getHeight();
      const top = height * next > ch ? 16 : (ch - height * next) / 2;
      canvas.setViewportTransform([next, 0, 0, next, (cw - width * next) / 2, top]);
      setZoom(next);
      canvas.requestRenderAll();
    };

    // ── Drawing state ─────────────────────────────────────────────────────────
    let draft: { obj: Rect | Ellipse; start: { x: number; y: number } } | null = null;
    let polygon: PolygonDraft | null = null;
    let panning: { x: number; y: number } | null = null;
    let painting = false;
    /** A Shift-drag choosing every block it touches. */
    let marquee: { rect: Rect; start: { x: number; y: number } } | null = null;
    /** Shift, Ctrl or ⌘ held on a click: the block is added to those chosen (or taken out) instead of selected alone. */
    const addsToPick = (e: Event | undefined): boolean =>
      e instanceof MouseEvent && (e.shiftKey || e.ctrlKey || e.metaKey);

    // Outline of the mask brush under the pointer, sized in page pixels
    const brushCursor = new Circle({
      originX: "center",
      originY: "center",
      radius: 1,
      fill: "transparent",
      stroke: "#f9fafb",
      strokeWidth: 1,
      strokeUniform: true,
      selectable: false,
      evented: false,
      visible: false,
      objectCaching: false,
    });
    canvas.add(brushCursor);
    brushCursorRef.current = brushCursor;
    // Where the clone brush copies from: dashed, so it isn't taken for the brush itself
    const cloneMarker = new Circle({
      originX: "center",
      originY: "center",
      radius: 1,
      fill: "transparent",
      stroke: "#f472b6",
      strokeWidth: 1.5,
      strokeDashArray: [4, 3],
      strokeUniform: true,
      selectable: false,
      evented: false,
      visible: false,
      objectCaching: false,
    });
    canvas.add(cloneMarker);
    cloneMarkerRef.current = cloneMarker;

    /** Which layer the stroke in progress paints. */
    let retouching = false;
    const finishStroke = () => {
      if (!painting) return;
      painting = false;
      if (retouching) {
        retouching = false;
        const record = retouchRef.current?.endStroke();
        // A remove stroke is a spot to clean; the others are already on the layer
        if (record && "mask" in record) retouchActions.current.removeStroke(record);
        else if (record) retouchActions.current.retouchStroke(record);
        return;
      }
      const record = maskRef.current?.endStroke();
      if (record) paintStroke(record);
    };

    const cancelDrawing = () => {
      finishStroke();
      if (draft) canvas.remove(draft.obj);
      draft = null;
      if (polygon) {
        canvas.remove(...polygon.markers, polygon.rubber);
        if (polygon.outline) canvas.remove(polygon.outline);
      }
      polygon = null;
      canvas.requestRenderAll();
    };

    const finishPolygon = (): boolean => {
      if (!polygon) return false;
      const points = polygon.points;
      cancelDrawing();
      if (points.length < 3) return true;
      const geometry = polygonGeometry(points, live.current.page);
      if (geometry.w >= MIN_REGION && geometry.h >= MIN_REGION) createRegion(canvasState().kind, geometry);
      return true;
    };

    const addPolygonPoint = (scene: { x: number; y: number }) => {
      const p = pagePoint(scene, live.current.page);
      const scale = canvas.getZoom();
      const style = draftOptions(canvasState().kind);
      if (!polygon) {
        polygon = { points: [], markers: [], outline: null, rubber: new Line([p.x, p.y, p.x, p.y], { ...style, fill: undefined }) };
        canvas.add(polygon.rubber);
      }
      const first = polygon.points[0];
      // Clicking the first point closes the shape (10 screen pixels of tolerance at any zoom)
      if (first && polygon.points.length >= 3 && Math.hypot(p.x - first.x, p.y - first.y) <= 10 / scale) {
        finishPolygon();
        return;
      }
      const last = polygon.points.at(-1);
      // A double-click sends two presses at the same spot: don't add the point twice
      if (last && Math.hypot(p.x - last.x, p.y - last.y) <= 2 / scale) return;
      polygon.points.push(p);
      const marker = new Circle({
        left: p.x,
        top: p.y,
        radius: 4 / scale,
        originX: "center",
        originY: "center",
        fill: REGION_COLORS[canvasState().kind].stroke,
        selectable: false,
        evented: false,
      });
      polygon.markers.push(marker);
      if (polygon.outline) canvas.remove(polygon.outline);
      polygon.outline = new Polyline(polygon.points.map((q) => ({ x: q.x, y: q.y })), { ...style, fill: "transparent" });
      canvas.add(polygon.outline, marker);
      polygon.rubber.set({ x1: p.x, y1: p.y, x2: p.x, y2: p.y });
      canvas.requestRenderAll();
    };

    const deleteSelected = () => {
      // Several chosen: all of them, as one step
      if (live.current.picked.length > 1) {
        if (!live.current.disabled) deleteWhenSaved(live.current.picked);
        return;
      }
      const active = canvas.getActiveObject();
      // Lettering stands for its region: deleting it removes the region (undoable)
      const id = blockIdOf(active) ?? letteringIdOf(active) ?? (canvasState().mode === "lettering" ? live.current.selectedId ?? undefined : undefined);
      if (id !== undefined && !live.current.disabled) deleteWhenSaved([id]);
    };

    actionsRef.current = {
      finishPolygon,
      cancelDrawing,
      deleteSelected,
      fit,
      openAt,
      zoomBy: (factor) => setZoomTo(canvas.getZoom() * factor, new Point(canvas.getWidth() / 2, canvas.getHeight() / 2)),
      zoomTo: (value) => setZoomTo(value, new Point(canvas.getWidth() / 2, canvas.getHeight() / 2)),
    };

    // ── Pointer handling ──────────────────────────────────────────────────────
    canvas.on("mouse:wheel", (opt) => {
      const e = opt.e;
      e.preventDefault();
      e.stopPropagation();
      const intent = wheelIntent(e, canvasState().wheelMode, canvas.getHeight());
      if ("zoom" in intent) {
        setZoomTo(canvas.getZoom() * intent.zoom, new Point(e.offsetX, e.offsetY));
      } else if ("turn" in intent) {
        // Not under a drag or a stroke, nor with a polygon half drawn: the page would leave with it
        if (e.buttons !== 0 || panning || painting || draft || polygon) return;
        const turn = pageTurner.feed(intent.turn, e.timeStamp, shownRef.current);
        if (turn !== 0) live.current.onTurnPage(turn);
      } else {
        canvas.relativePan(new Point(-intent.pan.dx, -intent.pan.dy));
        canvas.requestRenderAll();
      }
    });

    canvas.on("mouse:down", (opt) => {
      const e = opt.e as MouseEvent;
      // A focused form control (e.g. the stage picker) would swallow Delete / Backspace and the tool keys
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && isTyping(focused)) focused.blur();
      // Pan: space-drag or middle-drag with any tool, or dragging empty space with the select tool or in Lettering mode
      const panTool = canvasState().mode === "lettering" || canvasState().tool === "select";
      // Shift-drag on empty space where a drag would pan chooses the blocks it touches instead; not while the boxes are
      // hidden, since nothing is picked that can't be seen
      if (e.shiftKey && !opt.target && panTool && !spaceRef.current && e.button === 0 && canvasState().showBoxes && !live.current.disabled) {
        const start = pagePoint(opt.scenePoint, live.current.page);
        const rect = new Rect({
          left: start.x, top: start.y, width: 1, height: 1, originX: "left", originY: "top",
          fill: "rgba(252, 211, 77, 0.08)", stroke: PICK_COLOR, strokeWidth: 1, strokeUniform: true, strokeDashArray: [4, 3],
          selectable: false, evented: false, objectCaching: false,
        });
        canvas.add(rect);
        marquee = { rect, start };
        return;
      }
      // Lettering mode: pressing a region that has no lettering yet selects it (so its lettering can be typed)
      if (canvasState().mode === "lettering" && !opt.target && !spaceRef.current && e.button !== 1) {
        const p = opt.scenePoint;
        // Not while the boxes are hidden: nothing is picked that can't be seen
        const hit = !canvasState().showBoxes ? undefined : live.current.blocks
          .filter((b) => (b.kind === "text" || b.kind === "sfx") && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h)
          .sort((a, b) => a.w * a.h - b.w * b.h)[0];
        if (hit && addsToPick(e)) live.current.onPick(hit.id);
        else live.current.onSelect(hit ? hit.id : null);
      }
      if (spaceRef.current || e.button === 1 || (panTool && !opt.target)) {
        panning = { x: e.clientX, y: e.clientY };
        canvas.setCursor("grabbing");
        return;
      }
      if (canvasState().mode === "lettering") return;
      if (canvasState().tool === "retouch") {
        const layer = retouchRef.current;
        if (live.current.disabled || !layer || e.button === 2) return;
        const point = pagePoint(opt.scenePoint, live.current.page);
        const { retouchBrush: brush, brushSize: size } = canvasState();
        if (brush === "clone" && e.altKey) {
          aimRef.current.pick(point);
          cloneMarker.set({ left: point.x, top: point.y, radius: size / 2, visible: true });
          canvas.requestRenderAll();
          return;
        }
        const unready = layer.unready(brush, canvasState().recleaning);
        if (unready) {
          setError(unready);
          return;
        }
        const offset = brush === "clone" ? aimRef.current.start(point) : undefined;
        if (offset === null) {
          setError("Alt+click first, to pick where the clone brush copies from");
          return;
        }
        setError(null);
        painting = true;
        retouching = true;
        layer.beginStroke(brush, point, size, canvas, offset);
        canvas.requestRenderAll();
        return;
      }
      if (canvasState().tool === "brush") {
        const mask = maskRef.current;
        if (live.current.disabled || !mask || e.button === 2) return;
        painting = true;
        mask.setVisible(true);
        mask.beginStroke(canvasState().brushLayer, pagePoint(opt.scenePoint, live.current.page), canvasState().brushSize);
        canvas.requestRenderAll();
        return;
      }
      const current = live.current;
      const { tool, kind } = canvasState();
      if (current.disabled || tool === "select") return;
      if (tool === "polygon") {
        // Pressing an existing region doesn't start a polygon; once one is being drawn, points may land on
        // top of other regions (outlining a bubble that already has a detected box inside it)
        if (opt.target && !polygon) return;
        addPolygonPoint(opt.scenePoint);
        return;
      }
      // Pressing on an existing region selects or moves it instead of drawing on top
      if (opt.target) return;
      const start = pagePoint(opt.scenePoint, current.page);
      const style = draftOptions(kind);
      const obj = tool === "rect"
        ? new Rect({ ...style, left: start.x, top: start.y, width: 1, height: 1 })
        : new Ellipse({ ...style, left: start.x, top: start.y, rx: 0.5, ry: 0.5 });
      canvas.add(obj);
      draft = { obj, start };
    });

    canvas.on("mouse:move", (opt) => {
      const e = opt.e as MouseEvent;
      if (panning) {
        canvas.relativePan(new Point(e.clientX - panning.x, e.clientY - panning.y));
        panning = { x: e.clientX, y: e.clientY };
        canvas.requestRenderAll();
        return;
      }
      const p = pagePoint(opt.scenePoint, live.current.page);
      if (marquee) {
        marquee.rect.set({
          left: Math.min(p.x, marquee.start.x), top: Math.min(p.y, marquee.start.y),
          width: Math.max(1, Math.abs(p.x - marquee.start.x)), height: Math.max(1, Math.abs(p.y - marquee.start.y)),
        });
        canvas.requestRenderAll();
        return;
      }
      if (canvasState().mode === "regions" && paints(canvasState().tool)) {
        const { tool, retouchBrush, brushSize } = canvasState();
        brushCursor.set({ left: p.x, top: p.y, radius: brushSize / 2, visible: true });
        canvas.bringObjectToFront(brushCursor);
        const marker = tool === "retouch" && retouchBrush === "clone" ? aimRef.current.marker(p) : null;
        cloneMarker.set(marker ? { left: marker.x, top: marker.y, radius: brushSize / 2, visible: true } : { visible: false });
        if (marker) canvas.bringObjectToFront(cloneMarker);
        if (painting) {
          if (retouching) retouchRef.current?.strokeTo(p);
          else maskRef.current?.strokeTo(p);
        }
        canvas.requestRenderAll();
        return;
      }
      if (draft) {
        const x = Math.min(p.x, draft.start.x);
        const y = Math.min(p.y, draft.start.y);
        const w = Math.max(1, Math.abs(p.x - draft.start.x));
        const h = Math.max(1, Math.abs(p.y - draft.start.y));
        if (draft.obj instanceof Rect) draft.obj.set({ left: x, top: y, width: w, height: h });
        else draft.obj.set({ left: x, top: y, rx: w / 2, ry: h / 2 });
        canvas.requestRenderAll();
      } else if (polygon) {
        polygon.rubber.set({ x2: p.x, y2: p.y });
        canvas.requestRenderAll();
      }
    });

    canvas.on("mouse:up", () => {
      if (marquee) {
        const { rect, start } = marquee;
        marquee = null;
        canvas.remove(rect);
        canvas.requestRenderAll();
        const area = { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
        if (area.w < 3 && area.h < 3) {
          // A Shift-click, not a drag: in Lettering mode it adds the region under it, as on a region with lettering
          if (canvasState().mode !== "lettering") return;
          const hit = blocksInArea(live.current.blocks.filter((b) => b.kind === "text" || b.kind === "sfx"), { x: start.x, y: start.y, w: 1, h: 1 })
            .map((id) => live.current.blocks.find((b) => b.id === id)!)
            .sort((a, b) => a.w * a.h - b.w * b.h)[0];
          if (hit) live.current.onPick(hit.id);
          return;
        }
        live.current.onPickArea(blocksInArea(live.current.blocks, area));
        return;
      }
      if (panning) {
        panning = null;
        canvas.setCursor(spaceRef.current ? "grab" : "default");
        return;
      }
      if (painting) {
        finishStroke();
        return;
      }
      if (!draft) return;
      const { obj } = draft;
      draft = null;
      const geometry = geometryOf(obj, live.current.page);
      canvas.remove(obj);
      canvas.requestRenderAll();
      if (geometry.w >= MIN_REGION && geometry.h >= MIN_REGION) createRegion(canvasState().kind, geometry);
    });

    canvas.on("mouse:dblclick", (opt) => {
      if (canvasState().mode === "lettering") {
        openBlock(letteringIdOf(opt.target) ?? live.current.selectedId);
        return;
      }
      if (canvasState().tool === "polygon") finishPolygon();
      // A region double-clicked with the pointer opens its window; a drawing tool's double-click is only two clicks
      else if (canvasState().tool === "select") openBlock(blockIdOf(opt.target));
    });

    // Live re-wrap while a lettering box is resized (once per frame)
    let relayoutFrame = 0;
    canvas.on("object:scaling", (e) => {
      const target = e.target;
      const id = letteringIdOf(target);
      if (id === undefined || !(target instanceof LetteringObject)) return;
      cancelAnimationFrame(relayoutFrame);
      relayoutFrame = requestAnimationFrame(() => {
        const w = Math.max(4, Math.round(target.width * target.scaleX));
        const h = Math.max(4, Math.round(target.height * target.scaleY));
        const center = target.getCenterPoint();
        target.setPaths(live.current.relayout(id, { x: Math.round(center.x - w / 2), y: Math.round(center.y - h / 2), w, h }));
        canvas.requestRenderAll();
      });
    });

    // The floating panel follows its lettering through pans, zooms and moves
    canvas.on("after:render", () => updatePanelRef.current());

    canvas.on("mouse:out", () => {
      brushCursor.set({ visible: false });
      cloneMarker.set({ visible: false });
      canvas.requestRenderAll();
    });

    // ── Selection and edits ───────────────────────────────────────────────────
    const selectFrom = (selected: FabricObject[] | undefined, e: Event | undefined) => {
      const id = blockIdOf(selected?.[0]) ?? letteringIdOf(selected?.[0]);
      if (id === undefined) return;
      // Shift / Ctrl: one more of several (the canvas lets go of it as the one selected when two or more are chosen)
      if (addsToPick(e)) live.current.onPick(id);
      else live.current.onSelect(id);
    };
    canvas.on("selection:created", (e) => selectFrom(e.selected, e.e));
    canvas.on("selection:updated", (e) => selectFrom(e.selected, e.e));
    canvas.on("selection:cleared", (e) => {
      // Only a user deselect clears the panel's selection (programmatic discards pass no event)
      if (e.e) live.current.onSelect(null);
    });

    canvas.on("object:modified", (e) => {
      const letteringId = letteringIdOf(e.target);
      if (letteringId !== undefined && e.target instanceof LetteringObject) {
        const obj = e.target;
        const item = live.current.lettering.find((i) => i.id === letteringId);
        const block = live.current.blocks.find((b) => b.id === letteringId);
        if (!item || !block) return;
        const { width: pw, height: ph } = live.current.page;
        const w = Math.max(4, Math.min(pw, Math.round(obj.width * obj.scaleX)));
        const h = Math.max(4, Math.min(ph, Math.round(obj.height * obj.scaleY)));
        const center = obj.getCenterPoint();
        // The stored box is the unrotated rectangle around the rotation centre, kept inside the page
        const x = Math.min(Math.max(0, Math.round(center.x - w / 2)), pw - w);
        const y = Math.min(Math.max(0, Math.round(center.y - h / 2)), ph - h);
        const rotation = Math.round((((((obj.angle ?? 0) + 180) % 360) + 360) % 360 - 180) * 10) / 10;
        const before = currentStyle(letteringId);
        const after: TextStyle = { ...(before ?? {}) };
        const resized = w !== item.box.w || h !== item.box.h;
        if (resized || item.hasExplicitBox) {
          // A resized (or already free) box: the text wraps in this rectangle
          after.box = { x, y, w, h };
          delete after.offset;
        } else {
          // A plain move keeps the bubble-shaped wrapping: stored as an offset from the found area
          const dx = x - item.baseBox.x, dy = y - item.baseBox.y;
          if (dx || dy) after.offset = { x: dx, y: dy };
          else delete after.offset;
        }
        if (rotation) after.rotation = rotation;
        else delete after.rotation;
        obj.set({ width: w, height: h, scaleX: 1, scaleY: 1 });
        obj.setPositionByOrigin(new Point(x + w / 2, y + h / 2), "center", "center");
        obj.setCoords();
        restyle(letteringId, before, Object.keys(after).length > 0 ? after : null);
        return;
      }
      const id = blockIdOf(e.target);
      if (id === undefined) return;
      const entry = entriesRef.current.get(id);
      const after = geometryOf(e.target, live.current.page);
      if (!entry) return;
      const block = live.current.blocks.find((b) => b.id === id);
      const kindOfBlock = block ? blockKind(block) : "text";
      const before = entry.geometry;
      if (geometryKey(before, kindOfBlock) === geometryKey(after, kindOfBlock)) return;
      // Advance the baseline now: a second edit before the server answers must record this edit as its "before",
      // and the matching key keeps the response from redrawing the object (a failure resets keys and reloads)
      entry.geometry = after;
      entry.key = regionKey(after, kindOfBlock, block?.include ?? true);
      reshapeRegion(id, before, after);
    });

    return () => {
      resize.disconnect();
      peekRef.current = null;
      // A live re-wrap queued during a resize must not run against the disposed canvas
      cancelAnimationFrame(relayoutFrame);
      actionsRef.current = null;
      canvasRef.current = null;
      brushCursorRef.current = null;
      cloneMarkerRef.current = null;
      letteringObjects.clear();
      entries.clear();
      fittedRef.current = false;
      shownRef.current = false;
      void canvas.dispose();
      host.replaceChildren();
    };
  }, [createRegion, deleteRegions, deleteWhenSaved, reshapeRegion, paintStroke, restyle, currentStyle, setError, setZoom]);

  // Background image: the chosen stage image at page scale; fit the page into view once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    // The clone brush copies this image when it is a cleaned page: nothing until it has arrived
    offerCleaned(live.current.textPreviewAvailable ? "Loading the cleaned page…" : NOT_CLEANED);
    FabricImage.fromURL(imageUrl)
      .then((img) => {
        if (cancelled || canvasRef.current !== canvas) return;
        img.set({ originX: "left", originY: "top", left: 0, top: 0, selectable: false, evented: false });
        canvas.backgroundImage = img;
        if (live.current.textPreviewAvailable) offerCleaned(img.getElement());
        if (!fittedRef.current) {
          const saved = startingToolset.zoom;
          if (typeof saved === "number") actionsRef.current?.openAt(saved);
          else actionsRef.current?.fit();
          fittedRef.current = true;
        }
        shownRef.current = true;
        // The canvas stays up through a run, so an image missing while the page ran can arrive afterwards
        if (useCanvasStore.getState().error === IMAGE_FAILED) setError(null);
        canvas.requestRenderAll();
      })
      .catch(() => {
        if (cancelled) return;
        // Nothing more is coming: the wheel may go past a page whose image is missing
        shownRef.current = true;
        offerCleaned(IMAGE_FAILED);
        setError(IMAGE_FAILED);
      });
    return () => {
      cancelled = true;
    };
  }, [imageUrl, createRegion, deleteRegions, reshapeRegion, paintStroke, setError, startingToolset.zoom]);

  // Holding O (or the toolbar's eye) shows the page as it came in over everything; letting go puts the work back
  const peekRef = useRef<{ url: string; image: FabricImage } | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !peekOriginal) return;
    let cancelled = false;
    let shown: FabricImage | null = null;
    const show = (image: FabricImage) => {
      if (cancelled || canvasRef.current !== canvas) return;
      shown = image;
      canvas.add(image);
      canvas.bringObjectToFront(image);
      canvas.requestRenderAll();
    };
    const cached = peekRef.current;
    if (cached?.url === originalUrl) show(cached.image);
    else {
      FabricImage.fromURL(originalUrl)
        .then((image) => {
          image.set({ originX: "left", originY: "top", left: 0, top: 0, selectable: false, evented: false });
          peekRef.current = { url: originalUrl, image };
          show(image);
        })
        .catch(() => {
          if (!cancelled) setError("Could not load the original page");
        });
    }
    return () => {
      cancelled = true;
      if (shown && canvasRef.current === canvas) {
        canvas.remove(shown);
        canvas.requestRenderAll();
      }
    };
  }, [peekOriginal, originalUrl, createRegion, deleteRegions, reshapeRegion, paintStroke, setError]);

  // Mask overlay: the detector's mask and the painted layers, loaded per page and again after a failed save
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !page.width || !page.height) return;
    const controller = new AbortController();
    const mask = new MaskLayers(pageId, { width: page.width, height: page.height });
    mask.load(controller.signal)
      .then(() => {
        if (controller.signal.aborted || canvasRef.current !== canvas) return;
        mask.attach(canvas);
        // The mask overlay goes over the retouched page, not under it
        retouchRef.current?.sendToBack(canvas);
        mask.setVisible(canvasState().mode === "regions" && (canvasState().showMask || canvasState().tool === "brush"));
        maskRef.current = mask;
        canvas.requestRenderAll();
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(`Could not load the text mask: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      controller.abort();
      if (maskRef.current === mask) {
        mask.detach(canvas);
        maskRef.current = null;
      }
    };
  }, [pageId, page.width, page.height, layersNonce, createRegion, deleteRegions, reshapeRegion, paintStroke, setError]);

  // Retouch layer: loaded per page and again after a failed save, like the mask layers
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !page.width || !page.height) return;
    const controller = new AbortController();
    const layer = new RetouchLayer(pageId, { width: page.width, height: page.height });
    const replay: NonNullable<typeof retouchReplay.current> = { pageId, shown: [] };
    retouchReplay.current = replay;
    layer.load(controller.signal)
      .then(() => {
        if (controller.signal.aborted || canvasRef.current !== canvas) return;
        for (const { record, state } of replay.shown) layer.apply(record, state);
        if (retouchReplay.current === replay) retouchReplay.current = null;
        layer.attach(canvas);
        layer.setVisible(live.current.textPreviewAvailable);
        retouchRef.current = layer;
        layer.showCleaned(cleanedRef.current);
        if (canvasState().tool === "retouch") loadOriginal(layer);
        canvas.requestRenderAll();
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(`Could not load the retouch layer: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      controller.abort();
      if (retouchReplay.current === replay) retouchReplay.current = null;
      if (retouchRef.current === layer) {
        layer.detach(canvas);
        retouchRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadOriginal is a new function every render and reads only setError, which never changes
  }, [pageId, page.width, page.height, layersNonce, createRegion, deleteRegions, reshapeRegion, paintStroke, setError]);

  // The retouch layer is drawn on the cleaned page: shown over it, and not over the original or the burned result
  useEffect(() => {
    retouchRef.current?.setVisible(textPreviewAvailable);
    canvasRef.current?.requestRenderAll();
  }, [textPreviewAvailable]);

  // Picking the retouch tool loads what its brushes copy from, and shows the cleaned page they paint over
  useEffect(() => {
    if (tool !== "retouch" || mode !== "regions" || !rendersThisPage()) return;
    live.current.onWantsCleaned?.();
    const layer = retouchRef.current;
    if (layer) loadOriginal(layer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, mode, session]);

  // Lettering layer: one floating object per lettered block, interactive in Lettering mode
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    syncLettering(canvas, letteringRef.current, lettering, { mode, disabled, showTextLayer, selectedId, showBoxes });
    updatePanelRef.current();
  }, [lettering, mode, showTextLayer, showBoxes, disabled, selectedId, createRegion, deleteRegions, reshapeRegion, paintStroke, restyle]);

  // The block window opening (or closing) is placed beside its bubble at once, not at the next render of the canvas
  useEffect(() => updatePanelRef.current(), [windowOpen]);

  /** Loads the original for the restore brush; a failure shows the error, and picking the tool again tries again. */
  function loadOriginal(layer: RetouchLayer): void {
    layer.loadOriginal().catch((err: unknown) => {
      if (!layer.detached) setError(`Could not load the original: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // The overlay shows while painting, or when asked for, and only in Regions mode
  useEffect(() => {
    maskRef.current?.setVisible(mode === "regions" && (showMask || tool === "brush"));
    canvasRef.current?.requestRenderAll();
  }, [showMask, tool, mode]);

  // Regions: redraw only blocks whose geometry changed; keep the selection in sync with the panel
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    syncRegions(canvas, entriesRef.current, blocks, { mode, disabled, selectedId, showBoxes }, letteringRef.current, picked);
  }, [blocks, disabled, selectedId, picked, showBoxes, mode, createRegion, deleteRegions, reshapeRegion, paintStroke, restyle]);

  // Hiding the boxes lets go of the selected region too: its box and handles would be the one thing left in the way
  const boxesShown = useRef(showBoxes);
  useEffect(() => {
    if (boxesShown.current && !showBoxes) live.current.onSelect(null);
    boxesShown.current = showBoxes;
  }, [showBoxes]);

  // Switching tools abandons a half-drawn region; the brush paints over regions instead of picking them
  useEffect(() => {
    actionsRef.current?.cancelDrawing();
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Drawing tools only draw in Regions mode; Lettering mode points and drags
    canvas.defaultCursor = mode === "regions" && tool !== "select" ? "crosshair" : "default";
    canvas.skipTargetFind = mode === "regions" && paints(tool);
    if (!paints(tool) || mode !== "regions") brushCursorRef.current?.set({ visible: false });
    if (tool !== "retouch" || mode !== "regions" || retouchBrush !== "clone") cloneMarkerRef.current?.set({ visible: false });
    canvas.requestRenderAll();
  }, [tool, mode, retouchBrush]);

  // Switching modes tells the editor (Lettering switches the background to the cleaned page)
  useEffect(() => {
    if (!rendersThisPage()) return;
    live.current.onModeChange?.(mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, session]);

  // A different page starts a fresh history and has nothing painted yet
  useEffect(() => {
    history.clear();
    setPaintedAreas([]);
    aimRef.current = new CloneAim();
  }, [pageId, history, setPaintedAreas]);

  // Keyboard: tools, undo / redo, delete, polygon finish / cancel, fit, space to pan
  useCanvasShortcuts({ enqueue, history, canvasRef, spaceRef, actionsRef, live, openBlock });

  /** Keeps the block window beside the selected block, on the side with more room (see windowSpot). */
  const updatePanelRef = useRef<() => void>(() => {});
  updatePanelRef.current = () => {
    const canvas = canvasRef.current;
    const host = panelHostRef.current;
    // A pinned window is re-clamped when the canvas area shrinks (window or side panel resize), so it stays reachable
    if (host) {
      setPanelPin((pin) => (pin ? clampPanelPin(pin, host.clientWidth, host.clientHeight) : pin));
    }
    const block = selectedId !== null ? blocks.find((b) => b.id === selectedId) : undefined;
    if (!canvas || !host || !windowOpen || !block || !renderBlockWindow) {
      setPanelPosition((current) => (current === null ? current : null));
      return;
    }
    // Beside its lettering where it has some (moved, resized or turned), else beside its region
    const obj = letteringRef.current.get(block.id);
    const corners = obj
      ? obj.getCoords()
      : [new Point(block.x, block.y), new Point(block.x + block.w, block.y + block.h)];
    const screen = corners.map((p) => util.transformPoint(p, canvas.viewportTransform));
    const xs = screen.map((p) => p.x), ys = screen.map((p) => p.y);
    const area = { width: host.clientWidth, height: host.clientHeight };
    const height = Math.min(PANEL_PLACING_HEIGHT, window.innerHeight * 0.8, area.height - 16);
    const { left, top } = windowSpot(
      { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) },
      area,
      { width: Math.min(PANEL_WIDTH, area.width - 16), height },
    );
    setPanelPosition((current) => (current && Math.abs(current.left - left) < 1 && Math.abs(current.top - top) < 1 ? current : { left, top }));
  };

  const panelSpot = panelPin ?? panelPosition;

  // Re-clean targets: the painted spots when there are any, otherwise the selected region's box
  const { targets: recleanTargets, title: recleanTitle } = recleanPlan(paintedAreas, blocks, selectedId);

  /**
   * Runs after pending saves (so the painted layers are on the server); a failure only shows the error. Cleans `areas`
   * (the painted spots, or the selected region's box), and forgets the painted spots in `used` once done.
   */
  const reclean = (areas: Area[] = recleanTargets, used: Area[] = paintedAreas) => {
    // The areas belong to this page: the queued run must not re-clean, or update, a page opened meanwhile
    const targetPageId = pageId;
    if (areas.length === 0) return;
    const session = canvasSession();
    addBusy(1);
    setRecleaning(true);
    queueRef.current = queueRef.current
      .then(async () => {
        try {
          const { patch, undo_too_large, ...detail } = await recleanAreas(targetPageId, areas);
          if (live.current.pageId !== targetPageId) return;
          live.current.onDetail(detail);
          pageChanged(targetPageId, true);
          if (patch) history.push(cleanedPatchCommand(targetPageId, patch, "Re-clean"));
          // No undo for it, and the commands before it would put back pixels it has replaced
          else if (undo_too_large) history.clear();
          ifCurrent(session, () => {
            setPaintedAreas((current) => current.filter((area) => !used.includes(area)));
            setError(undo_too_large ? TOO_LARGE_TO_UNDO : null);
          });
        } catch (err) {
          if (live.current.pageId === targetPageId) ifCurrent(session, () => setError(err instanceof Error ? err.message : String(err)));
        }
      })
      .finally(() => ifCurrent(session, () => {
        setRecleaning(false);
        addBusy(-1);
      }));
  };


  return (
    <section className="flex-1 min-w-0 min-h-0 flex flex-col">
      <CanvasToolbar
        toolbarStart={toolbarStart}
        disabled={disabled}
        textPreviewAvailable={textPreviewAvailable}
        reclean={() => reclean()}
        recleanTargets={recleanTargets}
        recleanTitle={recleanTitle}
        enqueue={enqueue}
        history={history}
        actionsRef={actionsRef}
        selectedId={selectedId}
        hiddenBoxes={hiddenBoxCount(blocks, selectedId)}
        picked={picked.length}
      />
      {picked.length > 1 && (
        <PickedBar
          count={picked.length}
          disabled={disabled}
          onStyle={(patch, label) => restyleBlocks(picked, patch, label)}
          styles={styles.filter((s) => s.workspace_id === workspaceId)}
          onNamedStyle={(styleId) => onNamedStyle?.(picked, styleId)}
          onInclude={(include) => includeBlocks(picked, include)}
          onKind={(kind) => kindBlocks(picked, kind)}
          onDelete={() => deleteWhenSaved(picked)}
          onClear={() => onSelect(null)}
        />
      )}
      <div ref={panelHostRef} className="relative flex-1 min-h-0 overflow-hidden">
        <div
          ref={hostRef}
          className="absolute inset-0"
          // Working on the page takes the keyboard back from a toolbar button left focused, so Tab walks the bubbles
          // (editor-keys.ts: only while the page has the keyboard) rather than the controls
          onPointerDown={() => {
            const active = document.activeElement;
            if (active instanceof HTMLElement && active.matches("button, a, [role='button'], [role='tab'], [role='radio']")) active.blur();
          }}
        />
        {windowOpen && panelPosition && panelSpot && selectedId !== null && renderBlockWindow
          && renderBlockWindow(selectedId, { spot: panelSpot, pinned: panelPin !== null, onPin: pinPanel, hostRef: panelHostRef })}
      </div>
    </section>
  );
}
