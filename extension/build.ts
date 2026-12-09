import { $ } from "bun";
import path from "node:path";

const DEV = process.argv.includes("--dev");
const MINOR = process.argv.includes("--minor");
/** Don't touch the version at all — for a check that must leave the working tree as it found it. */
const NO_BUMP = process.argv.includes("--no-bump");
/** Use exactly this version, rather than working one out — for a release, where the tag is the version. */
const GIVEN = process.argv.find((a) => a.startsWith("--version="))?.split("=")[1];

// One of these sets the version and the other leaves it alone, so together they would build an archive whose
// manifest disagrees with the version this prints. Say so rather than picking one.
if (GIVEN !== undefined && NO_BUMP) {
  console.error("--version= and --no-bump contradict each other: pass one or the other.");
  process.exit(1);
}

// ── Version ────────────────────────────────────────────────────────────────────
// Ordinarily this bumps the patch (or the minor with --minor) and writes it to package.json and
// static/manifest.json so the two stay in sync. A build that is checking something, or building a version somebody
// else decided, says so: --no-bump leaves both files alone, and --version=X.Y.Z writes that and nothing else.

const pkgFile      = Bun.file("./package.json");
const manifestFile = Bun.file("./static/manifest.json");

const pkg      = await pkgFile.json()      as { version: string; [k: string]: unknown };
const manifest = await manifestFile.json() as { version: string; [k: string]: unknown };

const [major, minor, patch] = (pkg.version ?? "1.0.0").split(".").map(Number);
const bumped = MINOR
  ? `${major}.${(minor ?? 0) + 1}.0`
  : `${major}.${minor}.${(patch ?? 0) + 1}`;
const newVersion = GIVEN ?? (NO_BUMP ? (pkg.version ?? "1.0.0") : bumped);

/**
 * Chrome is particular about a manifest version, and finds out at install time rather than at build time: one to
 * four numbers, each 0–65535, no leading zeros, and not every one of them zero. A tag that breaks those rules
 * should stop the build here, not the upload later.
 */
function versionComplaint(version: string): string | null {
  const parts = version.split(".");
  if (parts.length < 1 || parts.length > 4) return "it takes one to four numbers separated by dots";
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return `"${part}" is not a number`;
    if (part.length > 1 && part.startsWith("0")) return `"${part}" has a leading zero, which Chrome rejects`;
    if (Number(part) > 65535) return `${part} is above 65535, which Chrome rejects`;
  }
  if (parts.every((part) => Number(part) === 0)) return "every number is zero, which Chrome rejects";
  return null;
}

if (GIVEN !== undefined) {
  const complaint = versionComplaint(GIVEN);
  if (complaint !== null) {
    console.error(`--version=${GIVEN} won't do: ${complaint}.`);
    process.exit(1);
  }
}

if (!NO_BUMP) {
  pkg.version      = newVersion;
  manifest.version = newVersion;
  await Bun.write(pkgFile,      JSON.stringify(pkg,      null, 2) + "\n");
  await Bun.write(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
}

console.log(`📦 Building Manga Reader extension v${newVersion}${DEV ? " (dev)" : ""}\n`);

console.log("  Cleaning dist...");
await $`rm -rf ./dist && mkdir -p ./dist`;

const entries = [
  { name: "background", file: "./src/background.ts" },
  { name: "content",    file: "./src/content.ts" },
  { name: "options",    file: "./src/options.ts" },
  // A module, split: the manga reader (onnxruntime and all) is a chunk of its own, loaded only when it is chosen
  { name: "engine",     file: "./src/engine.ts", module: true },
  { name: "popup",      file: "./src/popup.ts" },
];

let ok = true;

for (const { name, file, module } of entries) {
  process.stdout.write(`  Building ${name}.ts...`);

  const result = await Bun.build({
    entrypoints: [file],
    outdir: "./dist",
    target: "browser",
    format: module ? "esm" : "iife",
    splitting: module === true,
    naming: { chunk: "chunks/[name]-[hash].[ext]" },
    minify: !DEV,
  });

  if (!result.success) {
    console.log(" ❌");
    for (const log of result.logs) console.error(`    ${log.message}`);
    ok = false;
  } else {
    console.log(" ✅");
  }
}

if (!ok) {
  console.error("\n❌ Build failed.");
  process.exit(1);
}

console.log("  Copying static files...");
await $`cp -r ./static/* ./dist/`;

// ── Vendor Tesseract.js files ──────────────────────────────────────────────────
// Copy worker + WASM files from node_modules into dist/tesseract/
// so they can be referenced as chrome.runtime.getURL("tesseract/...")

console.log("  Copying Tesseract vendor files...");
await $`mkdir -p ./dist/tesseract`;

const nodeModules = path.join(import.meta.dir, "node_modules");

// tesseract.js worker
const workerSrc = path.join(nodeModules, "tesseract.js", "dist", "worker.min.js");
await $`cp ${workerSrc} ./dist/tesseract/worker.min.js`;

// tesseract.js browser bundle (loaded as a <script> tag — NOT bundled by Bun)
const tJsSrc = path.join(nodeModules, "tesseract.js", "dist", "tesseract.min.js");
await $`cp ${tJsSrc} ./dist/tesseract/tesseract.min.js`;
process.stdout.write(`    tesseract.min.js ✅\n`);

// tesseract.js-core (simd-lstm variant). The .wasm.js carries the WebAssembly inside it, base64, and is all the
// worker loads: the separate .wasm beside it in node_modules was shipped for years and never fetched.
const coreFile = path.join(nodeModules, "tesseract.js-core", "tesseract-core-simd-lstm.wasm.js");
await $`cp ${coreFile} ./dist/tesseract/tesseract-core-simd-lstm.wasm.js`;
process.stdout.write(`    tesseract-core-simd-lstm.wasm.js ✅\n`);

// ── Vendor onnxruntime-web (the manga reader) ─────────────────────────────────
// The plain WebAssembly build, single-threaded: its .wasm is loaded from the extension's own files (ort.env.wasm
// .wasmPaths), never from a CDN, since remote code isn't allowed. The model is data, downloaded on first use.
console.log("  Copying onnxruntime-web files...");
await $`mkdir -p ./dist/ort`;
for (const f of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"]) {
  await $`cp ${path.join(nodeModules, "onnxruntime-web", "dist", f)} ./dist/ort/${f}`;
  process.stdout.write(`    ${f} ✅\n`);
}

console.log("  ✅\n");
console.log("🎉 Extension ready in ./dist/");
console.log("   Load it in Chrome: chrome://extensions → Load unpacked → select ./dist/\n");

if (!DEV) {
  // ── Archive (zip — required by Chrome Web Store and manual sideloading) ─────
  process.stdout.write("  Archiving dist → manga-reader-chrome.zip...");

  await Bun.$`rm -f manga-reader-chrome.zip && cd dist && zip -rq ../manga-reader-chrome.zip .`;

  const size = Bun.file("manga-reader-chrome.zip").size;
  console.log(` ✅  (${(size / 1024).toFixed(1)} KB)`);
  console.log("   manga-reader-chrome.zip ready for Chrome Web Store or manual install.");
}
