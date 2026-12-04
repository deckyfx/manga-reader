/**
 * Running a page's stages on the blocks it has: one stage the Studio asked for, or every stage that is out of date.
 * The bookkeeping is the same either way — which run vouches for a whole stage, and what it outdates — so the Studio's
 * "run" route and the page jobs both go through {@link runPageStage}.
 *
 * Call everything here under the page's lock; the stages themselves belong in the global queue.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { awaitsReading, awaitsTranslation, type PageBlock, type PageJob, type PagePipeline, type PipelineEngines } from "@/services/page-pipeline";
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

const STAGE_ORDER: readonly RunnableStage[] = ["ocr", "translate", "clean_text", "clean_sfx", "render"];

/**
 * Runs one stage on the page's blocks and records what came of it: the stage is fresh when the run covered every block
 * it applies to, and the stages built on it are stale when it changed something.
 *
 * `blockIds` narrows `ocr` and `translate` to blocks somebody asked for, whoever wrote their text. `pendingOnly`
 * narrows them to the blocks that still need it — enough to make the stage fresh, since the rest already are.
 */
export async function runPageStage(
  pageId: string,
  pipeline: PagePipeline,
  stage: RunnableStage,
  engines: PipelineEngines,
  { blockIds, pendingOnly = false }: { blockIds?: number[]; pendingOnly?: boolean } = {},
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
      wholeStage = covers(job.blocks.filter((b) => b.kind === "text" && b.include && b.source_text?.trim() && !b.translation_edited));
      const before = snapshot("translated_text");
      await pipeline.translate(job, engines, idsOf(awaitsTranslation));
      changed = snapshot("translated_text") !== before;
      break;
    }
    // Cleaning always covers the whole kind; to fix part of the page use POST …/reclean with areas
    case "clean_text":
    case "clean_sfx":
      await pipeline.clean(job, stage === "clean_text" ? "text" : "sfx");
      break;
    case "render":
      await pipeline.render(job);
      break;
  }

  // Stale first: stopped between the two, the page asks for a stage too many rather than one too few
  if (changed && STAGE_OUTDATES[stage].length > 0) await PageStore.markStale(pageId, [...STAGE_OUTDATES[stage]]);
  if (wholeStage) await PageStore.setStage(pageId, stage, "fresh");
}

/** Whether a stage still has to run: out of date, failed, never run, its image gone, or a block waiting for it. */
function isDue(stage: RunnableStage, pageId: string, stages: ReadonlyMap<string, string>, job: PageJob, cleanSfx: boolean): boolean {
  // Optional: part of this page only when the run asks for it, or the page has had it before
  if (stage === "clean_sfx" && !cleanSfx && !stages.has("clean_sfx")) return false;
  if (stages.get(stage) !== "fresh") return true;
  const file = STAGE_FILES[stage];
  if (file !== null && !existsSync(join(pageDir(pageId), file))) return true;
  // A block can wait although its stage is fresh: left out when the stage ran, and put back since
  if (stage === "ocr") return job.blocks.some(awaitsReading);
  if (stage === "translate") return job.blocks.some(awaitsTranslation);
  return false;
}

/** The page's blocks and its stages' status, or null when it has no blocks stored yet. */
async function stageState(pageId: string): Promise<{ job: PageJob; stages: Map<string, string> } | null> {
  const [job, rows] = await Promise.all([PageStore.readJob(pageId), PageStore.listStages(pageId)]);
  return job && { job, stages: new Map(rows.map((row) => [row.stage, row.status])) };
}

/**
 * Whether the page can carry on from where it is instead of starting over. It can once `detect` has finished — even
 * with no blocks, since a person may have removed them all — unless it has to be cleaned and the text mask, which only
 * `detect` makes, is gone.
 */
export async function canResume(pageId: string, cleanSfx: boolean): Promise<boolean> {
  const state = await stageState(pageId);
  if (state?.stages.get("detect") !== "fresh") return false;
  // Reading counts as well: what a block turns out to say can put it into cleaning, or take it out
  const cleans = state.job.blocks.some(awaitsReading)
    || (["clean_text", "clean_sfx"] as const).some((stage) => isDue(stage, pageId, state.stages, state.job, cleanSfx));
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
  cleanSfx: boolean,
  run: (stage: RunnableStage, work: () => Promise<void>) => Promise<void>,
): Promise<void> {
  for (const stage of STAGE_ORDER) {
    const state = await stageState(pageId);
    if (!state) throw new Error("page has no detected blocks");
    if (!isDue(stage, pageId, state.stages, state.job, cleanSfx)) continue;
    await run(stage, () => runPageStage(pageId, pipeline, stage, engines, { pendingOnly: true }));
  }
}
