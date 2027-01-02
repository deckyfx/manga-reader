/**
 * Checks before publishing: what on a page is probably wrong, as a list a person goes through before readers see it.
 *
 * - Text: Japanese the reader looped on (one character dozens of times), a block with no translation, Japanese left in
 *   one, a word written twice, `!?` where the house writes `?!`, and one Japanese line translated two ways in the chapter.
 * - Lettering, as the burn would draw it (the shared typesetter, from the blocks' stored text areas, as the Studio's
 *   preview does): text that overflows, text at the smallest size, a character no font draws, a size far from the
 *   page's usual one, and two blocks' lettering on top of each other.
 * - The page: a stage out of date or failed, lettering the clean left behind, and a bubble cleaned with nothing to
 *   letter in it.
 *
 * Nothing is stored but what somebody let stand (stores/check-store.ts): the checks are worked out from the page every
 * time. A dismissal holds for the fingerprint it was given — the block's content and what the check found — so it
 * lapses by itself once the block changes. Nothing here holds a publish back; the Studio warns with the count.
 */
import type { Page, PageStageRow } from "@/db/schema";
import type { PageBlock } from "@/services/page-pipeline";
import { getTypesetter } from "@/services/typeset-service";
import { planLettering } from "@/shared/lettering-plan";
import { stripRichText } from "@/shared/rich-text";
import { resolveStyle } from "@/shared/text-styles";
import { readerLoops } from "@/shared/reader-loops";
import {
  checkGroup,
  CHECK_KINDS,
  doubledWords,
  houseInterrobang,
  HOUSE_INTERROBANG,
  CLEANED_BY,
  INK_LEFT,
  japaneseLeft,
  missedRenderings,
  sourceKey,
  translationKey,
  wrongInterrobangs,
  type CheckGroup,
  type CheckKind,
  type Rendering,
} from "@/shared/page-checks";
import { installedFontsIn, MIN_FONT_SIZE, typesetPage, type InstalledFont, type Typesetter } from "@/shared/typeset";
import { CheckStore, dismissalKey, runFingerprint, stageFingerprint } from "@/stores/check-store";
import { PageStore, type StageName } from "@/stores/page-store";
import { SeriesNotesStore } from "@/stores/series-notes-store";
import { WorkspaceStore } from "@/stores/workspace-store";

/** One thing to look at. */
export interface CheckIssue {
  /** Which check, with what it is about where a page can have several (`stage:render`): what a dismissal names. */
  key: string;
  check: CheckKind;
  group: CheckGroup;
  /** The block it is about; null for the page. */
  block_id: number | null;
  message: string;
  /** What was seen, for dismissing it: a dismissal with another fingerprint doesn't hide it. */
  fingerprint: string;
  dismissed: boolean;
}

/** A page's checks. */
export interface PageChecks {
  page_id: string;
  /** The page is in the pipeline: its blocks are being replaced, so there is nothing to check until it is done. */
  pending: boolean;
  issues: CheckIssue[];
  /** Issues nobody dismissed. */
  open: number;
}

/** A size this much under the page's usual one (or this much over it, for a size set by hand) is worth a look. */
const ODD_SIZE_RATIO = 0.6;
/** "The page's usual size" means something from this many blocks lettered at the automatic size. */
const ODD_SIZE_MIN_PEERS = 3;
/** Lettering of two blocks overlapping by less than this, either way, is only their outlines touching (page pixels). */
const OVERLAP_MIN = 3;

const STAGE_LABELS: Record<StageName, string> = {
  detect: "Detection",
  ocr: "Reading (OCR)",
  translate: "Translation",
  clean_text: "Clean text",
  clean_sfx: "Clean SFX",
  render: "Burn",
};

/** JSON with object keys sorted, so the same style saved in another key order is the same content. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner);
}

const hash = (text: string): string => Bun.hash(text).toString(36);

/** A block's content: what, changed, makes a dismissal of a check on it lapse. Its measurements (clean, area) aren't. */
export function blockPrint(block: PageBlock): string {
  return hash(canonical([block.kind, block.x, block.y, block.w, block.h, block.shape ?? null, block.include, block.source_text ?? "", block.translated_text ?? "", block.style ?? null]));
}

/** One translation of a line somewhere in the chapter. */
interface LineUse {
  pageId: string;
  /** Position of the page in the chapter, from 1. */
  index: number;
  blockId: number;
  translation: string;
  key: string;
}

/** The chapter's lines by {@link sourceKey}, every translation each was given. */
export type ChapterLines = Map<string, LineUse[]>;

/** Whether a text block is lettered: in the cleaning, and so translated and burned. */
const lettered = (block: PageBlock): boolean => block.include && Boolean(block.translated_text?.trim());

/** Indexes the translated lines of the pages read together, `pages` in reading order. */
export function chapterLines(pages: readonly { id: string; blocks: readonly PageBlock[] }[]): ChapterLines {
  const lines: ChapterLines = new Map();
  pages.forEach((page, i) => {
    for (const block of page.blocks) {
      if (block.kind !== "text" || !lettered(block)) continue;
      const source = sourceKey(block.source_text);
      if (source === null) continue;
      // The same words are the same line, however they are lettered
      const translation = stripRichText(block.translated_text!).trim();
      const uses = lines.get(source) ?? [];
      uses.push({ pageId: page.id, index: i + 1, blockId: block.id, translation, key: translationKey(translation) });
      lines.set(source, uses);
    }
  });
  return lines;
}

/** What a page is checked from. */
export interface CheckInput {
  page: Pick<Page, "id" | "width" | "height" | "status" | "errorMessage"> & { runFinding?: string | null };
  blocks: readonly PageBlock[];
  stages: readonly (Pick<PageStageRow, "stage" | "status" | "errorMessage"> & { finding?: string | null })[];
  /** The chapter's lines, this page's among them; without it, lines are only compared within the page. */
  lines?: ChapterLines;
  /** What the page's series calls its words and characters (its glossary and character sheet); none without a series. */
  renderings?: readonly Rendering[];
}

/** A found issue before it is matched against dismissals. */
type Found = Omit<CheckIssue, "dismissed" | "group" | "key"> & { subject?: string };

/** Every issue on the page, page-wide ones first, then by block, each block's in the order of {@link CHECK_KINDS}. */
export function findIssues(input: CheckInput, typesetter: Typesetter): Omit<CheckIssue, "dismissed">[] {
  const found: Found[] = [];
  const prints = new Map(input.blocks.map((block) => [block.id, blockPrint(block)]));
  const onBlock = (block: PageBlock, check: CheckKind, message: string, seen = ""): void => {
    found.push({ check, block_id: block.id, message, fingerprint: hash(`${prints.get(block.id)}|${check}|${seen}`) });
  };

  found.push(...stageIssues(input));
  textIssues(input, onBlock);
  letteringIssues(input, typesetter, onBlock, prints);
  cleaningIssues(input.blocks, onBlock);

  const order = (issue: Found): number => CHECK_KINDS.indexOf(issue.check);
  return found
    .sort((a, b) => (a.block_id ?? 0) - (b.block_id ?? 0) || order(a) - order(b))
    .map(({ subject, ...issue }) => ({ ...issue, key: subject ? `${issue.check}:${subject}` : issue.check, group: checkGroup(issue.check) }));
}

/** A stage out of date or failed, and a run that failed before it got to record which. */
function stageIssues(input: CheckInput): Found[] {
  const issues: Found[] = [];
  if (input.page.status === "error") {
    const message = `The last run failed${input.page.errorMessage ? `: ${input.page.errorMessage}` : ""}`;
    issues.push({ check: "stage", subject: "run", block_id: null, message, fingerprint: runFingerprint(input.page.errorMessage, input.page.runFinding ?? null) });
  }
  for (const stage of input.stages) {
    if (stage.status !== "stale" && stage.status !== "error") continue;
    const label = STAGE_LABELS[stage.stage as StageName] ?? stage.stage;
    const message = stage.status === "error"
      ? `${label} failed${stage.errorMessage ? `: ${stage.errorMessage}` : ""}`
      : `${label} is out of date: something changed since it ran`;
    issues.push({ check: "stage", subject: stage.stage, block_id: null, message, fingerprint: stageFingerprint(stage.stage, stage.status, stage.errorMessage, stage.finding ?? null) });
  }
  return issues;
}

type OnBlock = (block: PageBlock, check: CheckKind, message: string, seen?: string) => void;

const quoted = (items: readonly string[]): string => items.map((item) => `“${item}”`).join(", ");

function textIssues(input: CheckInput, onBlock: OnBlock): void {
  const lines = input.lines ?? chapterLines([{ id: input.page.id, blocks: input.blocks }]);
  for (const block of input.blocks) {
    if (!block.include || (block.kind !== "text" && block.kind !== "sfx")) continue;
    // The text is kept as read, for a person to see; what was sent to be translated had the run cut short
    const loops = readerLoops(block.source_text ?? "");
    if (loops.length > 0) {
      const runs = loops.map(({ char, count }) => `「${char}」 ${count} times`).join(", ");
      onBlock(block, "reader_loop", `The reader repeated ${runs}: read it again or correct the Japanese`, loops.map(({ char, count }) => `${char}${count}`).join("|"));
    }
    // The words, not the markup that letters them: `[b]THE[/b] THE` is a doubled word, and `[i]` is no Japanese
    const translation = stripRichText(block.translated_text)?.trim() ?? "";
    if (block.kind === "text" && translation === "" && block.source_text?.trim()) {
      onBlock(block, "untranslated", "It has Japanese text and no translation");
      continue;
    }
    if (translation === "") continue;

    const japanese = japaneseLeft(translation);
    if (japanese.length > 0) onBlock(block, "japanese", `Japanese left in the translation: ${japanese.slice(0, 8).join("")}`, japanese.join(""));
    const doubled = doubledWords(translation);
    if (doubled.length > 0) onBlock(block, "doubled_word", `A word written twice: ${quoted(doubled)}`, doubled.join("|"));
    const marks = wrongInterrobangs(translation);
    if (marks.length > 0) {
      onBlock(block, "interrobang", `${quoted(marks)} where the house style is ${HOUSE_INTERROBANG}: ${quoted(marks.map(houseInterrobang))}`, marks.join("|"));
    }

    if (block.kind !== "text") continue;
    const missed = missedRenderings(block.source_text ?? "", translation, input.renderings ?? []);
    if (missed.length > 0) {
      const message = `The series' notes give ${missed.map((r) => `${r.ja} as “${r.en}”`).join(", ")}, and the translation doesn't say ${missed.length === 1 ? "it" : "them"}`;
      onBlock(block, "glossary", message, missed.map((r) => `${r.ja}=${r.en}`).sort().join("|"));
    }
    const source = sourceKey(block.source_text);
    const others = source === null ? [] : (lines.get(source) ?? []).filter((use) =>
      use.key !== translationKey(translation) && !(use.pageId === input.page.id && use.blockId === block.id));
    if (others.length > 0) {
      // Each other translation once, saying where it is
      const seen = new Map<string, LineUse>();
      for (const use of others) if (!seen.has(use.key)) seen.set(use.key, use);
      const where = (use: LineUse): string => (use.pageId === input.page.id ? `#${use.blockId}` : `page ${use.index} #${use.blockId}`);
      const message = `The same line is translated differently elsewhere: ${[...seen.values()].map((use) => `“${use.translation}” (${where(use)})`).join(", ")}`;
      onBlock(block, "inconsistent", message, [...seen.keys()].sort().join("|"));
    }
  }
}

function letteringIssues(input: CheckInput, typesetter: Typesetter, onBlock: OnBlock, prints: Map<number, string>): void {
  const { page } = input;
  if (page.width === 0 || page.height === 0) return;
  // What the burn letters: blocks left in the cleaning, with a translation
  const planned = planLettering(input.blocks.filter((block) => block.include));
  if (planned.length === 0) return;
  const typeset = typesetPage(typesetter, planned.map((p) => p.entry), page);
  const blockById = new Map(input.blocks.map((block) => [block.id, block]));

  for (const id of typeset.skipped) {
    const block = blockById.get(id);
    if (block) onBlock(block, "overflow", "There is no room for its lettering where it is");
  }

  const auto = typeset.blocks.filter((result) => {
    const plan = planned.find((p) => p.block.id === result.id);
    return plan && plan.style.font_size === undefined && result.emphasis === null && result.layout.fits;
  });
  const usual = auto.length >= ODD_SIZE_MIN_PEERS ? typeset.pageFontSize : null;

  for (const result of typeset.blocks) {
    const plan = planned.find((p) => p.block.id === result.id)!;
    const block = plan.block;
    const size = result.layout.fontSize;
    const fixed = plan.style.font_size !== undefined;
    if (!result.layout.fits) {
      onBlock(block, "overflow", fixed ? `Its text doesn't fit at the ${size}px it is set to` : "Its text doesn't fit its area, even at the smallest size");
    } else if (!result.patch && result.layout.lines.length > 0) {
      // Laid out, but where nothing of it is on the page (moved off it): the burn draws nothing
      onBlock(block, "overflow", "Its lettering is placed off the page, so nothing of it is burned");
    } else if (!fixed && size <= MIN_FONT_SIZE) {
      onBlock(block, "smallest_size", `Lettered at the smallest size there is (${size}px) to fit`);
    } else if (usual !== null && result.emphasis === null && (size < usual * ODD_SIZE_RATIO || (fixed && size > usual / ODD_SIZE_RATIO))) {
      onBlock(block, "odd_size", `Lettered at ${size}px, where the page's usual size is ${usual}px`, `${size}|${usual}`);
    }
    const missing = typesetter.undrawable(block.translated_text ?? "", plan.style)
      // Japanese has a check of its own
      .filter((char) => japaneseLeft(char).length === 0);
    if (missing.length > 0) onBlock(block, "missing_glyph", `No font here draws ${quoted(missing)}: it would be an empty box`, missing.join(""));
  }

  // Lettering on lettering: the glyphs' boxes on the page, turned with the block
  const boxes = typeset.blocks.flatMap((result) => {
    const plan = planned.find((p) => p.block.id === result.id)!;
    return result.paths ? [{ block: plan.block, box: pageBox(result.paths.bounds, plan.area.bound, plan.style.rotation ?? 0) }] : [];
  });
  // One issue per block, naming every block it runs into: a dismissal is per block and check, so it has to cover them
  // all, and lapses when any of them changes
  for (const a of boxes) {
    const neighbours = boxes.filter((b) => {
      if (b === a) return false;
      const w = Math.min(a.box.x2, b.box.x2) - Math.max(a.box.x1, b.box.x1);
      const h = Math.min(a.box.y2, b.box.y2) - Math.max(a.box.y1, b.box.y1);
      return w >= OVERLAP_MIN && h >= OVERLAP_MIN;
    }).map((b) => b.block).sort((x, y) => x.id - y.id);
    if (neighbours.length === 0) continue;
    const named = neighbours.map((b) => `#${b.id}'s`);
    const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
    onBlock(a.block, "overlap", `Its lettering runs into ${list}`, neighbours.map((b) => `${b.id}:${prints.get(b.id)}`).join("|"));
  }
}

/** The box of lettering bounds (local to `bound`) on the page, turned `rotation` degrees about the bound's centre. */
function pageBox(bounds: { x1: number; y1: number; x2: number; y2: number }, bound: { x: number; y: number; w: number; h: number }, rotation: number) {
  const cx = bound.w / 2, cy = bound.h / 2;
  const radians = (rotation * Math.PI) / 180, cos = Math.cos(radians), sin = Math.sin(radians);
  const corners = [[bounds.x1, bounds.y1], [bounds.x2, bounds.y1], [bounds.x1, bounds.y2], [bounds.x2, bounds.y2]].map(([x, y]) => [
    bound.x + cx + (x! - cx) * cos - (y! - cy) * sin,
    bound.y + cy + (x! - cx) * sin + (y! - cy) * cos,
  ] as const);
  const xs = corners.map(([x]) => x), ys = corners.map(([, y]) => y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

function cleaningIssues(blocks: readonly PageBlock[], onBlock: OnBlock): void {
  for (const block of blocks) {
    if (!block.clean || !block.include) continue;
    if (block.clean.ink > INK_LEFT) {
      const how = CLEANED_BY[block.clean.method] ?? "redrawn by LaMa";
      onBlock(block, "ink_left", `About ${Math.round(block.clean.ink * 100)}% of its lettering still shows after the clean (${how})`);
    }
    // One with Japanese and no translation is already said: no translation
    if (block.kind === "text" && !block.translated_text?.trim() && !block.source_text?.trim()) {
      onBlock(block, "empty_bubble", "It was cleaned, and nothing will be lettered in it: reading it found no text");
    }
  }
}

/** The issues with what was dismissed marked, and how many are left. */
function withDismissals(pageId: string, issues: Omit<CheckIssue, "dismissed">[], dismissed: Map<string, string> | undefined): PageChecks {
  const marked = issues.map((issue) => ({
    ...issue,
    dismissed: dismissed?.get(dismissalKey({ blockIdx: issue.block_id ?? 0, checkKey: issue.key })) === issue.fingerprint,
  }));
  return { page_id: pageId, pending: false, issues: marked, open: marked.filter((issue) => !issue.dismissed).length };
}

const busy = (page: Pick<Page, "status">): boolean => page.status === "queued" || page.status === "running";

/** The pages a page is read with, in reading order: its chapter's, else its workspace's, else itself. */
async function readWith(page: Page): Promise<Page[]> {
  if (page.chapterId !== null) return PageStore.listByChapter(page.chapterId);
  if (page.workspaceId !== null) return WorkspaceStore.pages(page.workspaceId);
  return [page];
}

/** Every page's blocks, read once. */
async function blocksOf(pages: readonly Page[]): Promise<Map<string, PageBlock[]>> {
  const jobs = await Promise.all(pages.map(async (page) => [page.id, (await PageStore.readJob(page.id))?.blocks ?? []] as const));
  return new Map(jobs);
}

/** The installed fonts these pages' lettering is in, so the checks measure it in them as the burn does. */
function fontsOf(pageBlocks: Iterable<readonly PageBlock[]>): InstalledFont[] {
  return installedFontsIn([...pageBlocks].flat().map((block) => resolveStyle(block.named_style, block.style)));
}

/** One page's checks, its lines compared with the rest of the pages it is read with. Null when there is no such page. */
/**
 * What the series a page is translated for calls its words and characters: its glossary terms and character names.
 * None for a page without a series. Each series is read once per `cache`.
 */
async function renderingsOf(pageId: string, cache?: Map<number, Rendering[]>): Promise<Rendering[]> {
  const seriesId = await SeriesNotesStore.seriesOfPage(pageId);
  if (seriesId === null) return [];
  const known = cache?.get(seriesId);
  if (known) return known;
  const notes = SeriesNotesStore.read(seriesId);
  const renderings = [...notes.terms.map((term) => ({ ja: term.ja, en: term.en })), ...notes.characters.map((c) => ({ ja: c.ja_name, en: c.en_name }))];
  cache?.set(seriesId, renderings);
  return renderings;
}

export async function checkPage(pageId: string): Promise<PageChecks | null> {
  const page = await PageStore.findById(pageId);
  if (!page) return null;
  if (busy(page)) return { page_id: page.id, pending: true, issues: [], open: 0 };
  const group = await readWith(page);
  const blocks = await blocksOf(group.some((p) => p.id === page.id) ? group : [...group, page]);
  const [stages, typesetter, dismissed] = await Promise.all([PageStore.listStages(page.id), getTypesetter(fontsOf([blocks.get(page.id) ?? []])), CheckStore.dismissed([page.id])]);
  const lines = chapterLines(group.map((p) => ({ id: p.id, blocks: blocks.get(p.id) ?? [] })));
  const issues = findIssues({ page, blocks: blocks.get(page.id) ?? [], stages, lines, renderings: await renderingsOf(page.id) }, typesetter);
  return withDismissals(page.id, issues, dismissed.get(page.id));
}

/** A page's checks as a chapter-wide list shows them. */
export interface ListedPageChecks extends PageChecks {
  name: string | null;
  /** Its place in the list, from 1. */
  index: number;
}

/** The checks of pages read together, in that order (a chapter's, a workspace's), and how many are open across them. */
export async function checkPages(pages: readonly Page[]): Promise<{ pages: ListedPageChecks[]; open: number }> {
  const blocks = await blocksOf(pages);
  const [typesetter, dismissed] = await Promise.all([getTypesetter(fontsOf(blocks.values())), CheckStore.dismissed(pages.map((p) => p.id))]);
  const listedLines = chapterLines(pages.map((p) => ({ id: p.id, blocks: blocks.get(p.id) ?? [] })));
  // A page filed into a chapter is compared with that chapter, as it is on its own (see readWith): a workspace's list
  // then says what the page's own does. Each chapter is read once
  const byChapter = new Map<number, ChapterLines>();
  const linesFor = async (page: Page): Promise<ChapterLines> => {
    if (page.chapterId === null) return listedLines;
    let lines = byChapter.get(page.chapterId);
    if (!lines) {
      const chapter = await PageStore.listByChapter(page.chapterId);
      const missing = await blocksOf(chapter.filter((p) => !blocks.has(p.id)));
      lines = chapterLines(chapter.map((p) => ({ id: p.id, blocks: blocks.get(p.id) ?? missing.get(p.id) ?? [] })));
      byChapter.set(page.chapterId, lines);
    }
    return lines;
  };
  const listed: ListedPageChecks[] = [];
  const bySeries = new Map<number, Rendering[]>();
  for (const [i, page] of pages.entries()) {
    const where = { name: page.name, index: i + 1 };
    if (busy(page)) {
      listed.push({ page_id: page.id, pending: true, issues: [], open: 0, ...where });
      continue;
    }
    // Lettering a page takes tens of milliseconds, and a chapter is dozens of pages: let other requests in between
    if (i > 0) await Bun.sleep(0);
    const stages = await PageStore.listStages(page.id);
    const issues = findIssues({ page, blocks: blocks.get(page.id) ?? [], stages, lines: await linesFor(page), renderings: await renderingsOf(page.id, bySeries) }, typesetter);
    listed.push({ ...withDismissals(page.id, issues, dismissed.get(page.id)), ...where });
  }
  return { pages: listed, open: listed.reduce((sum, page) => sum + page.open, 0) };
}
