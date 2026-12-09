/**
 * How every onnxruntime session here is made.
 *
 * onnxruntime's CPU memory arena is left off. With it on, a session keeps the largest working memory any run ever
 * needed, for as long as the session lives: measured on a real page, the text detector went from 271 MB loaded to
 * 1,155 MB after one page, and LaMa from 545 MB to 4,828 MB after a page it redrew six areas of. Off, each run gives its
 * memory back when it ends (313 MB and 649 MB after the same pages), and the detectors and readers run as fast. LaMa on
 * a heavy page is the one that pays: the first such page took 12–13 s rather than 7–8, the ones after it 8.5–10 s rather
 * than 7–10. Holding four gigabytes for the rest of the session to save that was the wrong way round.
 *
 * onnxruntime can shrink an arena after each run (`memory.enable_memory_arena_shrinkage`), but only as a run option,
 * which the Node.js binding doesn't pass on.
 */
import type * as ort from "onnxruntime-node";

export const SESSION_OPTIONS: ort.InferenceSession.SessionOptions = {
  executionProviders: ["cpu"],
  graphOptimizationLevel: "all",
  enableCpuMemArena: false,
};
