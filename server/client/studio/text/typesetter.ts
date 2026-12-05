import { useEffect, useState } from "react";
import { fontUrl, installedFontUrl, type LetteringPaths, type StudioBlock, type StudioPageDetail, type TextStyle } from "../../api";
import { resolveStyle, type StyleLook } from "../../../src/shared/text-styles";
import {
  areaFromStored,
  installedFontsIn,
  loadFonts,
  rectArea,
  shiftArea,
  Typesetter,
  typesetBlock,
  typesetPage,
  type Box,
  type InstalledFont,
  type TypesetEntry,
} from "../../../src/shared/typeset";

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

/** Installed fonts asked for already in this tab, loaded or failed: each is fetched once. */
const requested = new Map<InstalledFont, Promise<boolean>>();

/** Fetches and adds the installed fonts the typesetter hasn't got; true when any was added. A font that fails is skipped. */
async function addInstalledFonts(typesetter: Typesetter, fonts: readonly InstalledFont[]): Promise<boolean> {
  const added = await Promise.all(fonts.filter((font) => !typesetter.hasFont(font)).map((font) => {
    let load = requested.get(font);
    if (!load) {
      load = fetch(installedFontUrl(font))
        .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(`HTTP ${res.status}`))))
        .then((buffer) => {
          typesetter.addFont(font, buffer);
          return true;
        })
        // The preview letters it in the default, as the burn does with a font it can't read
        .catch((err: unknown) => {
          console.warn(`font ${font}:`, err);
          return false;
        });
      requested.set(font, load);
    }
    return load;
  }));
  return added.some(Boolean);
}

/**
 * Loads the installed fonts the page's lettering uses, and says how many times fonts arrived, so a preview built
 * before one did is built again.
 */
export function useInstalledFonts(typesetter: Typesetter | null, detail: StudioPageDetail | undefined): number {
  const [arrivals, setArrivals] = useState(0);
  const fonts = detail ? installedFontsIn([...detail.styles.map((style) => style.style), ...detail.blocks.map((block) => block.style ?? {})]) : [];
  const key = fonts.join("\n");
  useEffect(() => {
    if (!typesetter || fonts.length === 0) return;
    let cancelled = false;
    void addInstalledFonts(typesetter, fonts).then((added) => {
      if (added && !cancelled) setArrivals((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [typesetter, key]);
  return arrivals;
}

/** The look of the named style a block is lettered in, from the page's styles; undefined for none. */
export function namedLook(detail: Pick<StudioPageDetail, "styles">, block: Pick<StudioBlock, "style_id">): StyleLook | undefined {
  return block.style_id === null ? undefined : detail.styles.find((style) => style.id === block.style_id)?.style;
}

/** What a block is lettered with: its named style's look with its own fields over it, as the burn resolves it. */
export function blockLettering(detail: Pick<StudioPageDetail, "styles">, block: Pick<StudioBlock, "style_id" | "style">): TextStyle {
  return resolveStyle(namedLook(detail, block), block.style as TextStyle | null);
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
  const prepared = detail.blocks.flatMap((block) => {
    if ((block.kind !== "text" && block.kind !== "sfx") || !block.translated_text?.trim()) return [];
    const style = blockLettering(detail, block);
    const stored = block.area;
    const baseBox = stored ? stored.bound : { x: block.x, y: block.y, w: block.w, h: block.h };
    const dark = stored?.dark ?? false;
    const area = style.box
      ? rectArea(style.box, dark)
      : shiftArea(stored ? areaFromStored(stored) : rectArea(baseBox, dark), style.offset);
    return [{ block, kind: block.kind as "text" | "sfx", style, area, baseBox, placed: !!stored || !!style.box }];
  });
  const entries: TypesetEntry[] = prepared.map((p) => ({
    id: p.block.id,
    text: p.block.translated_text ?? "",
    area: p.area,
    style: p.style,
    // As the burn measures it: the original lettering of text blocks it letters, for emphasis. The burn skips blocks
    // left out of cleaning, so they mustn't move the page's typical size here either
    source: p.kind === "text" && p.block.include && p.block.source_text ? { box: { x: p.block.x, y: p.block.y, w: p.block.w, h: p.block.h }, text: p.block.source_text } : undefined,
  }));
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
  const style = { ...blockLettering(detail, block), box };
  delete style.offset;
  const page = { width: detail.page.width, height: detail.page.height };
  const emphasis = plan.items.find((item) => item.id === id)?.emphasis ?? undefined;
  return typesetBlock(typesetter, { id, text: block.translated_text, area: rectArea(box, block.area?.dark ?? false), style }, page, plan.pageFontSize, { emphasis })?.paths ?? null;
}
