/**
 * Compare the OCR engines on bubble crops.
 *
 *   bun run ocr:compare <image|dir>...
 *   ENGINES=hayai,charspot bun run ocr:compare <image|dir>...
 *
 * Put the correct text in `<image>.txt` beside an image to also get a character error rate.
 * Compares every engine whose model is in data/models, or the ones named; a model gets there by choosing its reader in
 * Settings → Models once, which downloads it.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { env } from "@/env";
import { holdSetting } from "@/runtime-config";
import { OCR_ENGINES, type OcrEngineName } from "@/shared/model-pins";
import { inferenceHandlers } from "@/queue/inference-queue";
import { loadOcrEngine } from "@/services/ocr-engine";
import type { OcrOutput } from "@/services/ocr-service";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** Character error rate (Levenshtein over code points, whitespace ignored). */
function cer(predicted: string, expected: string): number {
  const a = [...predicted.replace(/\s+/g, "")];
  const b = [...expected.replace(/\s+/g, "")];
  if (b.length === 0) return a.length === 0 ? 0 : 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length] / b.length;
}

function collectImages(path: string): string[] {
  if (!existsSync(path)) {
    console.error(`skip: ${path} not found`);
    return [];
  }
  if (statSync(path).isDirectory()) {
    return readdirSync(path)
      .filter((f) => IMAGE_EXT.has(extname(f).toLowerCase()))
      .sort()
      .map((f) => join(path, f));
  }
  return IMAGE_EXT.has(extname(path).toLowerCase()) ? [path] : [];
}

function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const pct = (v: number): string => `${(v * 100).toFixed(1).padStart(5)}%`;

const images = Bun.argv.slice(2).flatMap(collectImages);
if (images.length === 0) {
  console.error("Usage: bun run ocr:compare <image|dir>...");
  process.exit(1);
}

process.env.OCR_DEBUG = "false";
// Readers are kept once loaded: one let go for idleness in the middle would time its reload as a reading
holdSetting("MODEL_IDLE_MINUTES", "0");
const folder = (engine: OcrEngineName): string => `${env.DATA_DIR}/models/${OCR_ENGINES[engine].folder}`;
const known = Object.keys(OCR_ENGINES) as OcrEngineName[];
const named = Bun.env.ENGINES?.split(",");
/** Whether an engine's model is all there. One that is only partly there, as an interrupted download leaves it, is mentioned. */
function downloaded(engine: OcrEngineName): boolean {
  if (!existsSync(folder(engine))) return false;
  const missing = OCR_ENGINES[engine].files.map((file) => basename(file)).filter((name) => !existsSync(join(folder(engine), name)));
  if (missing.length > 0) console.error(`skip: ${engine}, whose model lacks ${missing.join(", ")}`);
  return missing.length === 0;
}
const engines = known.filter((engine) => (named ? named.includes(engine) : downloaded(engine)));
if (engines.length === 0) {
  console.error(`No engine to compare: name some of ${known.join(", ")} in ENGINES, or download their models first`);
  process.exit(1);
}

interface Contestant {
  name: OcrEngineName;
  read: (image: Buffer) => Promise<string>;
  ms: number[];
  cer: number[];
}

const contestants: Contestant[] = [];
for (const name of engines) {
  // Loaded the way the server loads it, one after another: each takes the queue's handler, which is kept here
  holdSetting("OCR_ENGINE", name);
  await loadOcrEngine(folder(name));
  const handler = inferenceHandlers.ocr;
  const signal = new AbortController().signal;
  contestants.push({ name, read: async (image) => ((await handler({ imageBuffer: image }, signal)) as OcrOutput).text, ms: [], cer: [] });
}
// A reader is loaded by its first crop, not by loadOcrEngine, and readying the next engine lets the one before go: so
// each is warmed here, after all are readied, on the first image, and its first read is reported as its load. The
// readings that are compared are all of a reader already in memory
const warmup = Buffer.from(await Bun.file(images[0]!).arrayBuffer());
for (const engine of contestants) {
  const started = performance.now();
  await engine.read(warmup);
  console.log(`${engine.name.padEnd(9)} loaded (with its first read) in ${Math.round(performance.now() - started)}ms`);
}
console.log("");
let identical = 0;

for (const [index, path] of images.entries()) {
  const image = Buffer.from(await Bun.file(path).arrayBuffer());
  const expectedPath = path.slice(0, -extname(path).length) + ".txt";
  const expected = existsSync(expectedPath) ? (await Bun.file(expectedPath).text()).trim() : null;

  const rows: string[] = [];
  const readings = new Set<string>();
  for (const engine of contestants) {
    const started = performance.now();
    const text = await engine.read(image);
    const ms = performance.now() - started;
    engine.ms.push(ms);
    readings.add(text);
    let score = "        ";
    if (expected !== null) {
      const rate = cer(text, expected);
      engine.cer.push(rate);
      score = `CER${pct(rate)}`;
    }
    rows.push(`  ${engine.name.padEnd(9)} ${String(Math.round(ms)).padStart(5)}ms  ${score}  ${text}`);
  }
  if (readings.size === 1) identical++;

  console.log(`[${index + 1}/${images.length}] ${basename(path)}${readings.size === 1 ? "  (same)" : ""}`);
  for (const row of rows) console.log(row);
  if (expected !== null) console.log(`  ${"expected".padEnd(9)} ${" ".repeat(19)}  ${expected}`);
}

const mean = (values: number[]): string =>
  values.length ? pct(values.reduce((sum, v) => sum + v, 0) / values.length) : "   n/a";
console.log(`\n${images.length} images, ${identical} identical outputs`);
for (const { name, ms, cer: rates } of contestants) {
  console.log(`  ${name.padEnd(9)}  median ${Math.round(median(ms))}ms  mean CER ${mean(rates)}`);
}
process.exit(0);
