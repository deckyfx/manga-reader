/**
 * Running a page's stages on the blocks it has: one stage the Studio asked for, or every stage that is out of date.
 * The bookkeeping is the same either way — which run vouches for a whole stage, and what it outdates — so the Studio's
 * "run" route and the page jobs both go through {@link runPageStage}.
 *
 * Call everything here under the page's lock; the stages themselves belong in the global queue.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { awaitsReading, awaitsTranslation, translatesWithPage, type PageBlock, type PageJob, type PagePipeline, type PipelineEngines } from "@/services/page-pipeline";
import type { SfxLevel } from "@/shared/sfx-level";
import type { Page } from "@/db/schema";
import { runtimeSettings } from "@/stores/settings-store";
import { pageDir, PageStore, STAGE_FILES, type StageName } from "@/stores/page-store";

/** Stages that run on a page's existing blocks, in pipeline order, and the stages each run makes stale. */
export const STAGE_OUTDATES = {
  ocr: ["translate", "render"],
  translate: ["render"],
  // Re-cleaning text removes the sound-effect pass built on top of it
  clean_text: ["clean_sfx", "render"],
  clean_sfx: ["render"],
  render: [],
} as const satisfies Partial<Record<StageName, readonly StageName[]>>;

/** Every stage but `detect`, which is the one that makes the blocks (and so replaces them). */
export type RunnableStage = keyof typeof STAGE_OUTDATES;

/**
 * How a page's sound effects were cleaned, or null when no run has decided that. A page cleaned before there were levels
 * had everything taken, and so had one whose pass somebody ran from the Studio (`hasPass`); one finished before then
 * without either had its effects left alone, which a run that names no level keeps.
 */
export function appliedSfxLevel(page: Page, hasPass = false): SfxLevel | null {
  if (page.sfxLevel) return page.sfxLevel;
  if (page.cleanSfx || hasPass) return "aggressive";
  return page.status === "done" ? "off" : null;
}

/**
 * {@link appliedSfxLevel} with what the page's stages say of a pass run from the Studio: one whose image is there. A pass
 * that failed before it made one is no evidence; a later one that failed is no evidence against, since a failed pass
 * leaves the earlier image (and the result burned from it) as they were. Re-cleaning the text is what removes it.
 */
export async function recordedSfxLevel(page: Page): Promise<SfxLevel | null> {
  const row = (await PageStore.listStages(page.id)).find((s) => s.stage === "clean_sfx");
  const hasPass = !!row && existsSync(join(pageDir(page.id), STAGE_FILES.clean_sfx!));
  return appliedSfxLevel(page, hasPass);
}

/** The level a run takes a page at: the one it asks for, otherwise the page's own, otherwise the server's. */
export async function sfxLevelFor(page: Page, asked?: SfxLevel): Promise<SfxLevel> {
  return asked ?? (await recordedSfxLevel(page)) ?? runtimeSettings.sfxLevel;
}

const STAGE_ORDER: readonly RunnableStage[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

/**
 * Runs one stage on the page's blocks and records what came of it: the stage is fresh when the run covered every block
 * it applies to, and the stages built on it are stale when it changed something.
 *
 * `blockIds` narrows `ocr` and `translate` to blocks somebody asked for, whoever wrote their text. `pendingOnly`
 * narrows them to the blocks that still need it — enough to make the stage fresh, since the rest already are.
 * `sfxLevel` is what `clean_sfx` cleans at, and is remembered for the page.
 */
export async function runPageStage(
  pageId: string,
  pipeline: PagePipeline,
  stage: RunnableStage,
  engines: PipelineEngines,
  { blockIds, pendingOnly = false, sfxLevel }: { blockIds?: number[]; pendingOnly?: boolean; sfxLevel?: SfxLevel } = {},
): Promise<void> {
  const job = await pipeline.readJob();
  if (!job) throw new Error("page has no detected blocks");
  if (blockIds?.some((id) => !job.blocks.some((b) => b.id === id))) throw new Error("unknown block id");

  const idsOf = (pending: (b: PageBlock) => boolean): number[] | undefined =>
    pendingOnly ? job.blocks.filter(pending).map((b) => b.id) : blockIds;
  // Whether this run covered every block the stage applies to; a partial run can't vouch for the whole stage
  const covers = (targets: PageBlock[]): boolean => pendingOnly || !blockIds || targets.every((b) => blockIds.includes(b.id));
  const snapshot = (field: "source_text" | "translated_text" | "include"): string => JSON.stringify(job.blocks.map((b) => [b.id, b[field] ?? ""]));

  let wholeStage = true;
  // A new image is always a change for what's built on it. New text is one only if it differs: a re-read or
  // re-translation that comes back the same leaves the stages after it as they were, rather than asking for work that
  // would produce the same result
  let changed = true;
  switch (stage) {
    case "ocr": {
      wholeStage = covers(job.blocks.filter((b) => b.kind === "text" && !b.source_edited));
      const [textBefore, includedBefore] = [snapshot("source_text"), snapshot("include")];
      await pipeline.ocr(job, engines.ocr, idsOf(awaitsReading));
      changed = snapshot("source_text") !== textBefore;
      // Reading a block can also decide it says nothing, which takes it out of cleaning — and a page already cleaned
      // around it is then cleaned wrongly, whatever its stage row says. The burned image was made from that
      if (snapshot("include") !== includedBefore) await PageStore.markStale(pageId, ["clean_text", "clean_sfx", "render"]);
      break;
    }
    case "translate": {
      // The same blocks translate() works on, or a run that skipped the excluded ones would look partial
      wholeStage = covers(job.blocks.filter(translatesWithPage));
      const before = snapshot("translated_text");
      try {
        await pipeline.translate(job, engines, idsOf(awaitsTranslation));
      } catch (err) {
        // The lines a translation that failed part of the way did give are kept: what is built on them is out of date
        if (snapshot("translated_text") !== before) await PageStore.markStale(pageId, [...STAGE_OUTDATES.translate]);
        throw err;
      }
      changed = snapshot("translated_text") !== before;
      break;
    }
    // Cleaning always covers the whole kind; to fix part of the page use POST …/reclean with areas
    case "clean_text":
      await pipeline.clean(job, "text");
      break;
    case "clean_sfx":
      await pipeline.clean(job, "sfx", sfxLevel);
      if (sfxLevel) {
        // The burn goes out of date before the new level is saved: stopped between the two, the level would say this pass
        // is done while the burn still shows the last one, and nothing would be due to make it again
        await PageStore.markStale(pageId, ["render"]);
        await PageStore.update(pageId, { sfxLevel });
      }
      break;
    case "render":
      await pipeline.render(job);
      break;
  }

  // Stale first: stopped between the two, the page asks for a stage too many rather than one too few
  if (changed && STAGE_OUTDATES[stage].length > 0) await PageStore.markStale(pageId, [...STAGE_OUTDATES[stage]]);
  if (wholeStage) await PageStore.setStage(pageId, stage, "fresh");
}

interface StageState {
  page: Page;
  job: PageJob;
  stages: ReadonlyMap<string, string>;
}

/** Whether a stage still has to run: out of date, failed, never run, its image gone, or a block waiting for it. */
function isDue(stage: RunnableStage, { page, job, stages }: StageState, sfxLevel: SfxLevel): boolean {
  const pageId = page.id;
  if (stage === "clean_sfx") {
    // Optional: no part of a page whose effects are left alone, unless it has had them cleaned before. Then it runs again
    // at the new level, off included, and what comes out is what that level leaves
    if (!stages.has("clean_sfx")) return sfxLevel !== "off";
    if (appliedSfxLevel(page, true) !== sfxLevel) return true;
  }
  if (stages.get(stage) !== "fresh") return true;
  const file = STAGE_FILES[stage];
  if (file !== null && !existsSync(join(pageDir(pageId), file))) return true;
  // A block can wait although its stage is fresh: left out when the stage ran, and put back since
  if (stage === "ocr") return job.blocks.some(awaitsReading);
  if (stage === "translate") return job.blocks.some(awaitsTranslation);
  return false;
}

/** The page's blocks and its stages' status, or null when it has no blocks stored yet. */
async function stageState(pageId: string): Promise<StageState | null> {
  const [page, job, rows] = await Promise.all([PageStore.findById(pageId), PageStore.readJob(pageId), PageStore.listStages(pageId)]);
  return page && job ? { page, job, stages: new Map(rows.map((row) => [row.stage, row.status])) } : null;
}

/**
 * Whether the page can carry on from where it is instead of starting over. It can once `detect` has finished — even
 * with no blocks, since a person may have removed them all — unless it has to be cleaned and the text mask, which only
 * `detect` makes, is gone.
 */
export async function canResume(pageId: string, sfxLevel: SfxLevel): Promise<boolean> {
  const state = await stageState(pageId);
  if (state?.stages.get("detect") !== "fresh") return false;
  // Reading counts as well: what a block turns out to say can put it into cleaning, or take it out
  const cleans = state.job.blocks.some(awaitsReading)
    || (["clean_text", "clean_sfx"] as const).some((stage) => isDue(stage, state, sfxLevel));
  return !cleans || existsSync(join(pageDir(pageId), "mask.png"));
}

/**
 * Runs the stages that are due, in pipeline order, on the blocks the page has. What is due is asked again before each
 * one, since a stage can outdate those after it: right after `detect` that is all of them; on a page whose translation
 * was corrected, only the render. `run` wraps each stage (to measure it, and to know which one failed).
 */
export async function runDueStages(
  pageId: string,
  pipeline: PagePipeline,
  engines: PipelineEngines,
  sfxLevel: SfxLevel,
  run: (stage: RunnableStage, work: () => Promise<void>) => Promise<void>,
): Promise<void> {
  for (const stage of STAGE_ORDER) {
    const state = await stageState(pageId);
    if (!state) throw new Error("page has no detected blocks");
    if (!isDue(stage, state, sfxLevel)) continue;
    await run(stage, () => runPageStage(pageId, pipeline, stage, engines, { pendingOnly: true, sfxLevel }));
  }
}
