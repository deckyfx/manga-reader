/**
 * Server side of typesetting: finding where each block's text may go on the cleaned page, and loading the fonts.
 * Layout and rendering live in `@/shared/typeset`, which the Studio also runs for its live preview.
 */
import animeAce from "../../assets/fonts/anime-ace/animeace.ttf" with { type: "file" };
import animeAceBold from "../../assets/fonts/anime-ace/animeace_b.ttf" with { type: "file" };
import animeAceItalic from "../../assets/fonts/anime-ace/animeace_i.ttf" with { type: "file" };
// Dela Gothic One (OFL, https://github.com/syakuzen/DelaGothic at da8b03e), cut down to the symbols Anime Ace lacks.
// Its licence goes wherever it does: see @/lib/licences.
// To add one: pyftsubset DelaGothicOne-Regular.ttf --text='♥♡♪…' --layout-features='' --no-hinting --name-IDs='*'
//   --notdef-outline --drop-tables+=GSUB,GPOS,GDEF,BASE,vhea,vmtx,DSIG,gasp
import symbols from "../../assets/fonts/dela-gothic-one/dela-gothic-symbols.ttf" with { type: "file" };
// Comic Neue (OFL, google/fonts at 6b14a9e, ofl/comicneue): a lettering family with real lower case, which Anime Ace
// hasn't, offered beside the fonts folder's; its Bold is also the fallback for ASCII punctuation. See @/lib/licences.
import ascii from "../../assets/fonts/comic-neue/ComicNeue-Bold.ttf" with { type: "file" };
import comicNeue from "../../assets/fonts/comic-neue/ComicNeue-Regular.ttf" with { type: "file" };
import comicNeueItalic from "../../assets/fonts/comic-neue/ComicNeue-Italic.ttf" with { type: "file" };
import comicNeueBoldItalic from "../../assets/fonts/comic-neue/ComicNeue-BoldItalic.ttf" with { type: "file" };
// Noto Sans JP (OFL, google/fonts), instanced at Bold and cut down to kana, the jōyō and JIS first-level kanji and their
// marks by `bun run fonts:subset` (scripts/subset-fonts.ts). Its licence goes wherever it does: see @/lib/licences.
import japanese from "../../assets/fonts/noto-sans-jp/NotoSansJP-Bold-lettering.ttf" with { type: "file" };
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { env } from "@/env";
import { childLogger } from "@/lib/logger";
import { dilateMask, type Box } from "@/lib/mask";
import { familyOf } from "@/shared/font-family";
import { isInstalledFont, loadFonts, rectArea, Typesetter, type FontName, type InstalledFont, type TextArea } from "@/shared/typeset";

export type { TextArea } from "@/shared/typeset";

const log = childLogger("typeset");

/** Bundled font files (embedded in the single-file build). */
export const FONT_FILES: Record<FontName, string> = { regular: animeAce, bold: animeAceBold, italic: animeAceItalic, symbols, ascii, japanese };

/**
 * Fonts that come with the server and are offered as if installed: listed with the fonts folder's, chosen for a style
 * by the same file name, grouped into a family by it (`shared/font-family.ts`), and read from the executable. A file of
 * the same name in the fonts folder is used in its place.
 */
export const BUNDLED_FONTS: Readonly<Record<string, string>> = {
  "ComicNeue-Regular.ttf": comicNeue,
  "ComicNeue-Bold.ttf": ascii,
  "ComicNeue-Italic.ttf": comicNeueItalic,
  "ComicNeue-BoldItalic.ttf": comicNeueBoldItalic,
};

/** Whether a font is one of those that come with the server, whatever the fonts folder holds. */
export const isBundledFont = (name: string): boolean => Object.hasOwn(BUNDLED_FONTS, name);

/**
 * Where installed fonts are: any TrueType or OpenType file put here can be chosen for a style. Read when asked, so a
 * font added while the server runs is offered at once; one replaced under the same name is read again after a restart.
 */
export const fontsDir = (): string => env.FONTS_DIR;

/** An installed font as the Studio lists it. */
export interface InstalledFontFile {
  file: InstalledFont;
  bytes: number;
  /** Comes with the server (see {@link BUNDLED_FONTS}) rather than from the fonts folder. */
  bundled: boolean;
}

/** The fonts in the fonts folder, by name; none when there is no such folder. Files named otherwise are left out. */
async function folderFonts(): Promise<InstalledFontFile[]> {
  let names: string[];
  try {
    names = await readdir(fontsDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const fonts: InstalledFontFile[] = [];
  for (const name of names.filter(isInstalledFont)) {
    const info = await stat(join(fontsDir(), name)).catch(() => null);
    if (info?.isFile()) fonts.push({ file: name, bytes: info.size, bundled: false });
  }
  return fonts;
}

/** The fonts a style can choose besides Anime Ace, by name: the fonts folder's and those that come with the server. */
export async function listInstalledFonts(): Promise<InstalledFontFile[]> {
  const fonts = await folderFonts();
  for (const [name, path] of Object.entries(BUNDLED_FONTS)) {
    if (!isInstalledFont(name) || fonts.some((font) => font.file === name)) continue;
    fonts.push({ file: name, bytes: Bun.file(path).size, bundled: true });
  }
  return fonts.sort((a, b) => a.file.localeCompare(b.file));
}

/** An installed font's file, and whether it is the one that comes with the server rather than the fonts folder's. */
export interface InstalledFontSource {
  file: ReturnType<typeof Bun.file>;
  /**
   * Read from the executable (see {@link BUNDLED_FONTS}). Said here rather than worked out from the file: in a
   * compiled executable a bundled file's `name` is its bare file name, not the path it was imported as.
   */
  bundled: boolean;
}

/**
 * An installed font's file, or null when there is no such font: the fonts folder's, else the one that comes with the
 * server by that name. The name is checked, so it can't reach elsewhere.
 */
export async function installedFontFile(name: string): Promise<InstalledFontSource | null> {
  if (!isInstalledFont(name)) return null;
  const file = Bun.file(join(fontsDir(), name));
  if (await file.exists()) return { file, bundled: false };
  return isBundledFont(name) ? { file: Bun.file(BUNDLED_FONTS[name]), bundled: true } : null;
}

/** Grey levels from the bubble background still counted as background when flood-filling the interior. */
const BACKGROUND_TOLERANCE = 40;
/** Share of the interior's smaller side kept clear of the bubble outline. */
const EDGE_MARGIN = 0.08;
const MIN_EDGE_MARGIN = 4;
const MIN_AREA_PIXELS = 100;
/** Pixels left empty on the dividing line between two blocks that share an interior. */
const AREA_GAP = 6;

const luma = (rgb: Buffer, p: number): number => (rgb[p * 3] * 299 + rgb[p * 3 + 1] * 587 + rgb[p * 3 + 2] * 114) / 1000;

function clampBox(box: Box, width: number, height: number): Box {
  const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
  return { x, y, w: Math.max(1, Math.min(width, Math.ceil(box.x + box.w)) - x), h: Math.max(1, Math.min(height, Math.ceil(box.y + box.h)) - y) };
}

/**
 * Interior of the bubble around `block` on the cleaned page: flood fill from the block through
 * background-coloured pixels, bounded by the detected bubble (or a padded block box), then shrunk
 * away from outlines so text never touches the bubble edge.
 */
export function findTextArea(rgb: Buffer, width: number, height: number, block: Box, bubble: Box | null): TextArea | null {
  const outer = bubble
    ? { x: Math.min(bubble.x, block.x), y: Math.min(bubble.y, block.y), w: Math.max(bubble.x + bubble.w, block.x + block.w) - Math.min(bubble.x, block.x), h: Math.max(bubble.y + bubble.h, block.y + block.h) - Math.min(bubble.y, block.y) }
    : { x: block.x - 16, y: block.y - 16, w: block.w + 32, h: block.h + 32 };
  const bound = clampBox(outer, width, height);
  const bw = bound.w, bh = bound.h;

  const inner = clampBox(block, width, height);
  const levels: number[] = [];
  for (let y = inner.y; y < inner.y + inner.h; y++) {
    for (let x = inner.x; x < inner.x + inner.w; x++) levels.push(luma(rgb, y * width + x));
  }
  levels.sort((a, b) => a - b);
  const background = levels[Math.floor(levels.length / 2)];
  const isBackground = (p: number): boolean => Math.abs(luma(rgb, p) - background) <= BACKGROUND_TOLERANCE;

  const region = new Uint8Array(bw * bh);
  const queue = new Int32Array(bw * bh);
  let tail = 0;
  for (let y = Math.max(inner.y, bound.y); y < Math.min(inner.y + inner.h, bound.y + bh); y++) {
    for (let x = Math.max(inner.x, bound.x); x < Math.min(inner.x + inner.w, bound.x + bw); x++) {
      const local = (y - bound.y) * bw + (x - bound.x);
      if (!region[local] && isBackground(y * width + x)) {
        region[local] = 1;
        queue[tail++] = local;
      }
    }
  }
  for (let head = 0; head < tail; head++) {
    const local = queue[head];
    const lx = local % bw, ly = (local - lx) / bw;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = lx + dx, ny = ly + dy;
      if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
      const n = ny * bw + nx;
      if (region[n] || !isBackground((ny + bound.y) * width + nx + bound.x)) continue;
      region[n] = 1;
      queue[tail++] = n;
    }
  }

  const margin = Math.max(MIN_EDGE_MARGIN, Math.round(Math.min(bw, bh) * EDGE_MARGIN));
  const outside = new Uint8Array(bw * bh);
  for (let i = 0; i < outside.length; i++) outside[i] = region[i] ? 0 : 1;
  const nearOutline = dilateMask(outside, bw, bh, margin);
  const mask = new Uint8Array(bw * bh);
  let allowed = 0;
  for (let y = margin; y < bh - margin; y++) {
    for (let x = margin; x < bw - margin; x++) {
      const i = y * bw + x;
      if (nearOutline[i]) continue;
      mask[i] = 1;
      allowed++;
    }
  }
  if (allowed < MIN_AREA_PIXELS) return null;
  return { bound, mask, dark: background < 128 };
}

/**
 * Where a text block's lettering goes: the bubble interior when there is one, else the block's own box.
 *
 * Text written straight onto the artwork — a narration or a character's inner monologue with no bubble around it — has
 * no plain background to flood through, so `findTextArea` finds no room and the block would be left unlettered: its
 * original text cleaned away and nothing burned in its place. The block's box is exactly what was cleaned, so the
 * translation goes there, as a sound effect's does. A block entirely off the page gets no area: there's nowhere to
 * put it.
 */
export function textAreaFor(rgb: Buffer, width: number, height: number, block: Box, bubble: Box | null): TextArea | null {
  const onPage = block.x < width && block.y < height && block.x + block.w > 0 && block.y + block.h > 0;
  if (!onPage) return null;
  return findTextArea(rgb, width, height, block, bubble) ?? rectArea(clampBox(block, width, height), isDarkBackground(rgb, width, height, block));
}

/** Distance from a point to a box (0 inside). */
function distanceToBox(x: number, y: number, box: Box): number {
  return Math.hypot(Math.max(box.x - x, 0, x - (box.x + box.w)), Math.max(box.y - y, 0, y - (box.y + box.h)));
}

/**
 * Joined bubbles and overlapping caption boxes flood-fill into one shared interior. Give each contested
 * pixel to the block it is nearer to, leaving a gap on the dividing line so neighbouring texts never touch.
 * A pixel inside both blocks' boxes is nearer neither (both are 0 away): it goes to the larger block, or the earlier of
 * two the same size, rather than to neither — which left a block in the same place as another, or inside it, and the
 * one around it, without that room at all. Only outside both boxes does a tie leave the gap.
 */
export function separateAreas(entries: ReadonlyArray<{ area: TextArea; block: Box }>): void {
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i], b = entries[j];
      // Where both boxes are, the larger one's lettering goes (the earlier, for two the same size)
      const aWins = a.block.w * a.block.h >= b.block.w * b.block.h;
      const ab = a.area.bound, bb = b.area.bound;
      const x0 = Math.max(ab.x, bb.x), x1 = Math.min(ab.x + ab.w, bb.x + bb.w);
      const y0 = Math.max(ab.y, bb.y), y1 = Math.min(ab.y + ab.h, bb.y + bb.h);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const ia = (y - ab.y) * ab.w + (x - ab.x), ib = (y - bb.y) * bb.w + (x - bb.x);
          if (!a.area.mask[ia] || !b.area.mask[ib]) continue;
          const da = distanceToBox(x, y, a.block), db = distanceToBox(x, y, b.block);
          if (da === 0 && db === 0) {
            if (aWins) b.area.mask[ib] = 0;
            else a.area.mask[ia] = 0;
            continue;
          }
          if (da + AREA_GAP <= db) b.area.mask[ib] = 0;
          else if (db + AREA_GAP <= da) a.area.mask[ia] = 0;
          else a.area.mask[ia] = b.area.mask[ib] = 0;
        }
      }
    }
  }
}

/** Whether the cleaned page is dark inside `box` (median brightness), so default lettering is light. */
export function isDarkBackground(rgb: Buffer, width: number, height: number, box: Box): boolean {
  const area = clampBox(box, width, height);
  const levels: number[] = [];
  for (let y = area.y; y < area.y + area.h; y++) {
    for (let x = area.x; x < area.x + area.w; x++) levels.push(luma(rgb, y * width + x));
  }
  levels.sort((a, b) => a - b);
  return (levels[Math.floor(levels.length / 2)] ?? 255) < 128;
}

let sharedTypesetter: Promise<Typesetter> | null = null;

/**
 * Installed fonts that couldn't be read, with the file as it was then ("missing", or its size and time). Such a font is
 * tried again — and reported again if it still fails — only once its file has changed: installed after a style named
 * it, or replaced by one that reads. Until then each burn letters it in the default without a word.
 */
const unreadable = new Map<string, string>();

/** The installed font's file as it is now, to tell whether a failed one has changed since. */
async function fileState(name: InstalledFont): Promise<string> {
  const info = await stat(join(fontsDir(), name)).catch(() => null);
  if (info?.isFile()) return `${info.size}:${info.mtimeMs}`;
  return isBundledFont(name) ? "bundled" : "missing";
}

/**
 * The installed fonts named, with the rest of their families that the fonts folder has (`Foo-Bold.ttf` beside
 * `Foo-Regular.ttf`), so a bold or italic run letters in the family's own face (see `shared/font-family.ts`).
 */
async function withFamilies(installed: readonly InstalledFont[]): Promise<InstalledFont[]> {
  if (installed.length === 0) return [];
  let available: InstalledFont[];
  try {
    available = (await listInstalledFonts()).map((font) => font.file);
  } catch (err) {
    // Without the folder's list the fonts asked for are still loaded, each as it can be; only their families are missed
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "The fonts folder couldn't be listed; installed fonts load without their families");
    return [...installed];
  }
  return [...new Set([...installed, ...installed.flatMap((name) => familyOf(name, available))])];
}

/**
 * Process-wide typesetter (every bundled font parsed), loaded on first use, with these installed fonts and their
 * families added. A font that is missing or isn't one is logged and letters as the default, as it does in the Studio.
 * One loaded stays as it was read until a restart, even if its file is replaced.
 */
export async function getTypesetter(installed: readonly InstalledFont[] = []): Promise<Typesetter> {
  sharedTypesetter ??= loadFonts((name) => Bun.file(FONT_FILES[name]).arrayBuffer()).then((buffers) => Typesetter.fromBuffers(buffers));
  const typesetter = await sharedTypesetter;
  for (const name of await withFamilies(installed)) {
    if (typesetter.hasFont(name)) continue;
    const state = await fileState(name);
    if (unreadable.get(name) === state) continue;
    try {
      const found = await installedFontFile(name);
      if (!found) throw new Error("no such file in the fonts folder");
      typesetter.addFont(name, await found.file.arrayBuffer());
      unreadable.delete(name);
    } catch (err) {
      unreadable.set(name, state);
      log.warn({ font: name, err: err instanceof Error ? err.message : String(err) }, "An installed font couldn't be read; lettering in the default instead");
    }
  }
  return typesetter;
}
