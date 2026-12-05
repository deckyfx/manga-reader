import { useEffect, useState } from "react";
import { fontUrl, type LetteringPaths, type StudioPageDetail, type TextStyle } from "../../api";
import { loadFonts, rectArea, Typesetter, typesetBlock, typesetPage, type Box, type TypesetEntry } from "../../../src/shared/typeset";
import { planLettering } from "../../../src/shared/lettering-plan";

let shared: Promise<Typesetter> | null = null;

/** The shared typesetter with the fonts the server letters with, loaded once per tab (retried after a failure). */
export function loadTypesetter(): Promise<Typesetter> {
  shared ??= loadFonts(async (name) => {
    const res = await fetch(fontUrl(name));
    if (!res.ok) throw new Error(`font ${name}: HTTP ${res.status}`);
    return res.arrayBuffer();
  }).then((buffers) => Typesetter.fromBuffers(buffers));
  shared.catch(() => {
    shared = null;
  });
  return shared;
}

/** The typesetter once its fonts have loaded (null until then), plus a load error to show. */
export function useTypesetter(): { typesetter: Typesetter | null; error: string | null } {
  const [state, setState] = useState<{ typesetter: Typesetter | null; error: string | null }>({ typesetter: null, error: null });
  useEffect(() => {
    let cancelled = false;
    loadTypesetter().then(
      (typesetter) => !cancelled && setState({ typesetter, error: null }),
      (err: unknown) => !cancelled && setState({ typesetter: null, error: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/** One block's lettering as it floats on the canvas. */
export interface LetteringItem {
  id: number;
  kind: "text" | "sfx";
  /** Where the lettering sits (page pixels); it rotates around the box centre. */
  box: Box;
  rotation: number;
  /** The found area before any offset, so a move can be stored as an offset that keeps the bubble shape. */
  baseBox: Box;
  /** The block has an explicit text box (moves and resizes change the box). */
  hasExplicitBox: boolean;
  paths: LetteringPaths | null;
  fits: boolean;
  /** How much larger than the page's lettering the original was, when that made it emphasis; null otherwise. */
  emphasis: number | null;
  /** False until the server has found this block's text area; until then it's previewed in its region box. */
  placed: boolean;
}

export interface LetteringPlan {
  items: LetteringItem[];
  /** The shared automatic size, reused when one block is re-laid out live. */
  pageFontSize: number;
}

/**
 * The page's lettering as the burn would draw it, from the same shared code: each block's stored text area (moved by
 * its offset) or its explicit box, with its style. A block not placed yet is laid out in its own region box.
 */
export function buildLettering(detail: StudioPageDetail, typesetter: Typesetter): LetteringPlan {
  const page = { width: detail.page.width, height: detail.page.height };
  const prepared = planLettering(detail.blocks);
  const entries: TypesetEntry[] = prepared.map((p) => p.entry);
  const result = typesetPage(typesetter, entries, page);
  const items = prepared.map((p): LetteringItem => {
    const typeset = result.blocks.find((b) => b.id === p.block.id);
    return {
      id: p.block.id,
      kind: p.kind,
      box: p.area.bound,
      rotation: p.style.rotation ?? 0,
      baseBox: p.baseBox,
      hasExplicitBox: !!p.style.box,
      paths: typeset?.paths ?? null,
      fits: typeset?.layout.fits ?? false,
      emphasis: typeset?.emphasis ?? null,
      placed: p.placed,
    };
  });
  return { items, pageFontSize: result.pageFontSize };
}

/**
 * One block laid out again in a new text box, for live re-wrapping while its box is resized. Its emphasis comes from
 * the page plan, since measuring it needs the other blocks.
 */
export function relayoutBlock(typesetter: Typesetter, detail: StudioPageDetail, id: number, box: Box, plan: LetteringPlan): LetteringPaths | null {
  const block = detail.blocks.find((b) => b.id === id);
  if (!block?.translated_text?.trim()) return null;
  const style = { ...((block.style ?? {}) as TextStyle), box };
  delete style.offset;
  const page = { width: detail.page.width, height: detail.page.height };
  const emphasis = plan.items.find((item) => item.id === id)?.emphasis ?? undefined;
  return typesetBlock(typesetter, { id, text: block.translated_text, area: rectArea(box, block.area?.dark ?? false), style }, page, plan.pageFontSize, { emphasis })?.paths ?? null;
}
