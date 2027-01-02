/**
 * The page editor's unmodified keys: ← / → turn to the previous / next page, Tab / Shift+Tab select the next /
 * previous bubble. Which key means what is decided apart from the DOM, so it can be tested; the last two helpers say
 * whether the focus leaves the keys to the editor at all.
 */

/** What a key press asks of the editor, or null when it is none of these keys. */
export type PlainKeyAction = { kind: "turn"; direction: -1 | 1 } | { kind: "bubble"; step: -1 | 1 };

/** The parts of a key press read here; a KeyboardEvent has them all. */
export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

export function plainKeyAction(e: KeyPress): PlainKeyAction | null {
  // Ctrl / ⌘ + ← / → turn a block's orientation; Alt + ← / → is the browser's back and forward
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === "Tab") return { kind: "bubble", step: e.shiftKey ? -1 : 1 };
  // Held down, the arrow would fly through pages faster than they can load: one press, one page
  if (e.shiftKey || e.repeat) return null;
  if (e.key === "ArrowLeft") return { kind: "turn", direction: -1 };
  if (e.key === "ArrowRight") return { kind: "turn", direction: 1 };
  return null;
}

/**
 * The block `step` along from `current` in `order` (the side panel's), wrapping round at either end, so Tab keeps
 * going through the page's bubbles as it goes through a form's fields. A block no longer in the list starts from
 * the first (or, backwards, the last); null only when there are no blocks.
 */
export function stepBlock(order: readonly number[], current: number | null, step: -1 | 1): number | null {
  if (order.length === 0) return null;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return step === 1 ? order[0]! : order[order.length - 1]!;
  return order[(at + step + order.length) % order.length]!;
}

/** Roles whose element moves within itself on the arrow keys, which a page turn mustn't take from it. */
const ARROW_KEY_ROLES = ["menu", "menubar", "tablist", "listbox", "radiogroup", "slider", "tree", "grid"]
  .map((role) => `[role='${role}']`)
  .join(",");

export const ownsArrowKeys = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(ARROW_KEY_ROLES) !== null;

/**
 * Whether the keyboard is with the page rather than a control: nothing focused, or the canvas (Fabric's elements and
 * the area round them take no focus of their own, so clicking the page usually leaves it on the body).
 */
export const keyboardOnPage = (active: Element | null): boolean =>
  active === null || active === document.body || active === document.documentElement || active instanceof HTMLCanvasElement;
