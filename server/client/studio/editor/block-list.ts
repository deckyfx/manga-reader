/**
 * What the page editor's block list and block window show of each block, and how they walk through the blocks, worked
 * out apart from React so it can be tested: the rows' markers and chips, the order Previous / Next (Alt+↑ / Alt+↓)
 * follow, which key press asks for them, and the tab the window opens on.
 */
import type { CheckIssue, NamedStyle, StudioBlock, TextStyle } from "../../api";
import { overriddenFields, resolveStyle } from "../../../src/shared/text-styles";
import type { Orientation } from "../../../src/shared/typeset";

/** A block row's markers, in the order they are shown. */
export type RowMarker =
  | { kind: "unsaved" }
  | { kind: "conflict" }
  | { kind: "checks"; count: number }
  | { kind: "translate" }
  | { kind: "excluded" }
  | { kind: "by-hand"; fields: "both" | "source" | "translation" }
  | { kind: "confirmed" };

/** The parts of a block its row's markers are read from. */
type MarkedBlock = Pick<StudioBlock, "id" | "kind" | "include" | "source_edited" | "translation_edited" | "confirmed" | "needs_translate">;

/**
 * What a block's row says about it besides its text: typed and not saved (or refused, the block having moved on), open
 * checks on it, a translation due, left out of cleaning, text a person wrote, confirmed in the script. A sound effect
 * is never read or translated, so only the first three and its cleaning apply to it.
 */
export function rowMarkers(
  block: MarkedBlock,
  { draft, checks }: { draft?: { conflict?: boolean } | undefined; checks: readonly Pick<CheckIssue, "block_id" | "dismissed">[] },
): RowMarker[] {
  const markers: RowMarker[] = [];
  if (draft) markers.push({ kind: draft.conflict ? "conflict" : "unsaved" });
  const open = checks.filter((issue) => issue.block_id === block.id && !issue.dismissed).length;
  if (open > 0) markers.push({ kind: "checks", count: open });
  const text = block.kind === "text";
  if (text && block.needs_translate) markers.push({ kind: "translate" });
  if (!block.include) markers.push({ kind: "excluded" });
  if (text && (block.source_edited || block.translation_edited)) {
    markers.push({ kind: "by-hand", fields: block.source_edited && block.translation_edited ? "both" : block.source_edited ? "source" : "translation" });
  }
  if (text && block.confirmed) markers.push({ kind: "confirmed" });
  return markers;
}

/** A row's chips: the named style the block is lettered in (and whether it sets its own look over it), and its orientation. */
export interface RowChips {
  /** The named style's name; null for none. */
  style: string | null;
  /** The block sets look fields of its own (over its style, or with none). */
  custom: boolean;
  /** How it is lettered when that was chosen: null for automatic, the default. */
  orientation: Exclude<Orientation, "auto"> | null;
}

export function rowChips(block: Pick<StudioBlock, "style" | "style_id">, styles: readonly Pick<NamedStyle, "id" | "name" | "style">[]): RowChips {
  const named = block.style_id === null ? undefined : styles.find((style) => style.id === block.style_id);
  const own = block.style as TextStyle | null;
  const orientation = resolveStyle(named?.style, own).orientation;
  return {
    style: named?.name ?? null,
    custom: overriddenFields(own).length > 0,
    orientation: orientation && orientation !== "auto" ? orientation : null,
  };
}

/** The order the list shows blocks in, and Previous / Next and Tab walk: text blocks, then sound effects. */
export function blockOrder(blocks: readonly Pick<StudioBlock, "id" | "kind">[]): number[] {
  return [...blocks.filter((block) => block.kind === "text"), ...blocks.filter((block) => block.kind !== "text")].map((block) => block.id);
}

/**
 * The block before (-1) or after (1) `current` in `order`, or null at either end: Previous and Next stop there rather
 * than going round, so the buttons can say there is nothing further. A block no longer listed starts from the first
 * (or, going back, the last).
 */
export function adjacentBlock(order: readonly number[], current: number | null, step: -1 | 1): number | null {
  if (order.length === 0) return null;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return step === 1 ? order[0]! : order[order.length - 1]!;
  return order[at + step] ?? null;
}

/** The parts of a key press read here; a KeyboardEvent has them all. */
export interface WindowKeyPress {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * Alt+↑ / Alt+↓: the previous / next block, or null for any other key. Alt alone, so it meets none of the editor's
 * other keys: Ctrl (⌘) + ← / → turns a block's orientation, plain ← / → the page, Tab / Shift+Tab the bubbles, and
 * Alt + ← / → is the browser's Back and Forward.
 */
export function windowStep(e: WindowKeyPress): -1 | 1 | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  return e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : null;
}

/** The block window's tabs, in order. */
export const WINDOW_TABS = ["text", "lettering", "actions", "checks"] as const;
export type WindowTab = (typeof WINDOW_TABS)[number];

export const WINDOW_TAB_KEY = "studio-block-window-tab";

/** The tab the window was last left on, kept in this browser; Text when there is none (or storage can't be read). */
export function readWindowTab(): WindowTab {
  try {
    const saved = localStorage.getItem(WINDOW_TAB_KEY);
    return WINDOW_TABS.find((tab) => tab === saved) ?? "text";
  } catch {
    return "text";
  }
}

/** Keeps the tab last used; best effort, as storage can be missing or full. */
export function saveWindowTab(tab: WindowTab): void {
  try {
    localStorage.setItem(WINDOW_TAB_KEY, tab);
  } catch {
    // Not remembered: the window opens on Text next time
  }
}

/** The engines a page can be translated with, as `/api/settings` names the one in use. */
export type EngineInUse = "local" | "deepl" | "sugoi" | "llm";

const ENGINE_NAMES: Record<EngineInUse, string> = { local: "the built-in model", deepl: "DeepL", sugoi: "Sugoi", llm: "the language model" };

/**
 * What to say beside "Add to glossary" when the translator in use reads no glossary: only the language model does.
 * Null when it is the language model, or the engine isn't known yet.
 */
export function glossaryUnusedNote(engine: EngineInUse | undefined): string | null {
  if (engine === undefined || engine === "llm") return null;
  const name = ENGINE_NAMES[engine];
  return `Your translator is ${name}: the glossary isn't used until the language model is chosen.`;
}
