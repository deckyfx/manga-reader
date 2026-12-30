import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import tailwind from "bun-plugin-tailwind";
import pkg from "./package.json" with { type: "json" };
import { isReleaseVersion } from "./src/shared/client-compat";

/**
 * Fullstack build: the server entry bundles its HTML import → React client + Tailwind inline, and the whole thing
 * compiles to one executable in dist/.
 *
 * The two native modules are bundled rather than left external, because a compiled binary resolves nothing from
 * disk: its imports come from a virtual filesystem with no node_modules in it. Bundling embeds their `.node`
 * addons — but an addon still dlopens its own shared library by name, and those cannot be embedded, so they are
 * copied next to the binary and loaded from there at startup (see src/lib/native-libs.ts).
 *
 *   bun run build                      the machine this runs on
 *   bun run build --target=macos-arm64 somebody else's machine (see the note on cross-building below)
 *   bun run build --archive            …and a tar.gz of the result, named for its target
 *   bun run build --version=1.2.3      stamped 1.2.3 rather than package.json's version (what a release does)
 *   bun run build --revision=<sha>     stamped with that commit rather than the checkout's (an image builds without git)
 *   bun run build --no-aot             JIT-compiled rather than compiled ahead of time (see below)
 *   bun run build --no-trim            with every Bun API kept, whether the server calls it or not
 *
 * A build for this machine is compiled to machine code ahead of time (`aot`), which can't cross-compile, and trimmed
 * of the Bun and Node APIs the server never calls (`trim`); one for another machine is only trimmed, which without
 * `aot` takes out Bun's command-line tools. Both are experimental in Bun 1.5, hence the two switches to go without.
 */

/** What a target is called here, what Bun calls it, and which of this machine's libraries suit it. */
const TARGETS = {
  ubuntu64: { bun: "bun-linux-x64", platform: "linux", arch: "x64", binary: "app" },
  "linux-arm64": { bun: "bun-linux-arm64", platform: "linux", arch: "arm64", binary: "app" },
  "macos-arm64": { bun: "bun-darwin-arm64", platform: "darwin", arch: "arm64", binary: "app" },
  "macos-x64": { bun: "bun-darwin-x64", platform: "darwin", arch: "x64", binary: "app" },
  windows64: { bun: "bun-windows-x64", platform: "win32", arch: "x64", binary: "app.exe" },
} as const;

type TargetName = keyof typeof TARGETS;

const DIST = "./dist";

/**
 * Where this machine keeps the shared libraries the embedded addons open, per target — and only for the targets
 * whose libraries this build knows how to carry.
 *
 * Linux alone, for now, and deliberately listed rather than derived: the file names differ by platform (.so,
 * .dylib, .dll), and so do the names src/lib/native-libs.ts looks for when it loads them. A target missing from
 * here still builds — the JavaScript cross-compiles fine — and says plainly that its native parts are not included,
 * which is better than shipping a binary that looks complete and dies on its first image.
 */
const NATIVE_LIBS: Partial<Record<TargetName, string[]>> = {
  ubuntu64: [
    "node_modules/onnxruntime-node/bin/napi-v6/linux/x64",
    "node_modules/@img/sharp-libvips-linux-x64/lib",
  ],
};

/** The extension those libraries have, by platform; used to pick them out of their folders. */
const LIB_SUFFIX: Record<string, string> = { linux: ".so", darwin: ".dylib", win32: ".dll" };

const argument = (name: string): string | undefined =>
  Bun.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

const switchedOff = (name: string): boolean => Bun.argv.includes(`--no-${name}`);

/** The target that matches the machine doing the building, when there is one: the default nobody has to think about. */
const hostTarget = (Object.entries(TARGETS).find(([, t]) => t.platform === process.platform && t.arch === process.arch)?.[0] ?? "ubuntu64") as TargetName;

const requested = (argument("target") ?? hostTarget) as TargetName;
if (!(requested in TARGETS)) {
  console.error(`Unknown target "${requested}". Pick one of: ${Object.keys(TARGETS).join(", ")}`);
  process.exit(1);
}
const target = TARGETS[requested];
const archive = Bun.argv.includes("--archive");

/**
 * The version the binary reports (`--version`, `--doctor`, `/health`): the one asked for, else package.json's. A
 * release passes the tag's, so `server-v1.2.3` reports 1.2.3 whatever package.json last said; package.json is not
 * rewritten, so a release leaves the working tree as it found it. Held to semver as the client check reads it (no
 * leading zeros) and to what a Docker tag can also carry (no `+`), since the image is published under the same name.
 */
const givenVersion = argument("version");
if (givenVersion !== undefined && !isReleaseVersion(givenVersion)) {
  console.error(`--version=${givenVersion} won't do: it should look like 1.2.3 or 1.2.3-rc.1, with no leading zeros`);
  process.exit(1);
}
const version = givenVersion ?? pkg.version;

/**
 * The commit the binary says it was built from (`/health`, the About page): the one given, else this checkout's HEAD
 * with `-dirty` when it has uncommitted changes, else none. An image is built from a folder with no `.git` in it, so
 * the Dockerfile hands over its REVISION argument; a build with neither simply doesn't say.
 */
const givenRevision = argument("revision");
if (givenRevision !== undefined && givenRevision !== "" && !/^[0-9a-f]{7,40}$/.test(givenRevision)) {
  console.error(`--revision=${givenRevision} won't do: it should be a commit's hexadecimal id`);
  process.exit(1);
}

/** HEAD of the checkout this runs in, or "" when there is no git or no repository. */
function checkoutRevision(): string {
  try {
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stderr: "ignore" });
    if (head.exitCode !== 0) return "";
    const sha = head.stdout.toString().trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return "";
    const changes = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=no"], { stderr: "ignore" });
    return changes.exitCode === 0 && changes.stdout.toString().trim() !== "" ? `${sha}-dirty` : sha;
  } catch {
    // No git on this machine
    return "";
  }
}

const revision = givenRevision || checkoutRevision();

/**
 * Whether this machine's native libraries suit the target. Cross-building the JavaScript is Bun's business and it
 * does it happily; the libraries are ours, and we only have the ones that were installed here. A binary for
 * another platform therefore comes out incomplete, and says so rather than looking finished.
 */
const libDirs = NATIVE_LIBS[requested] ?? [];
/**
 * Whether the native libraries for this target can come from this machine: the platforms must agree, *and* this
 * build must know where that platform keeps them. Both, or the binary goes out without them.
 */
const nativeMatches = target.platform === process.platform && target.arch === process.arch && libDirs.length > 0;

/**
 * Where this build lands. The one for this machine takes ./dist, which is what `bun run start` runs and what
 * docs/SERVER.md tells people to look for; a build for somebody else's machine goes in a folder of its own, so it cannot
 * quietly replace a binary that runs here with one that does not.
 */
const OUT_DIR = nativeMatches ? DIST : join(DIST, requested);

/** Ahead of time only for this machine: `aot` compiles for the processor and system it runs on, and no other. */
const aot = target.platform === process.platform && target.arch === process.arch && !switchedOff("aot");
const trim = !switchedOff("trim");

/**
 * Keeps `with { type: "text" }` imports text. With any plugin in the build, Bun's own text loader is lost to them, and
 * under `aot` such an import comes out as the file's path in the binary: the migrations would run their paths as SQL.
 * Listed before Tailwind, so it answers them first.
 */
const textImports: BunPlugin = {
  name: "text-imports",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) =>
      args.with?.type === "text" ? { path: resolve(dirname(args.importer), args.path), namespace: "text-import" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "text-import" }, async (args) => ({
      contents: `export default ${JSON.stringify(await Bun.file(args.path).text())};`,
      loader: "js",
    }));
  },
};

const result = await Bun.build({
  // boot.ts, not index.ts: it loads the shared libraries before the server's imports can ask for them
  entrypoints: ["./src/boot.ts"],
  compile: {
    outfile: `${OUT_DIR}/${target.binary}`,
    // Naming a target with `aot` asks for a cross-compile, which it can't do: left out, it builds for this machine,
    // which is the target. Left out, not undefined, which Bun refuses
    ...(aot ? {} : { target: target.bun }),
    aot,
    trim,
    // Bun reads .env itself, before any code runs (src/setup/settings-file.ts); `aot` would otherwise leave it unread
    autoloadDotenv: true,
    // A bunfig.toml in the folder it starts from could name preload scripts to run inside the server: never read one
    autoloadBunfig: false,
  },
  plugins: [textImports, tailwind],
  target: "bun",
  minify: true,
  sourcemap: "inline",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    // Read by src/lib/server-version.ts; a run from source leaves it undeclared and falls back to package.json
    MANGA_READER_VERSION: JSON.stringify(version),
    // Read by src/lib/server-version.ts too; "" means the build couldn't tell
    MANGA_READER_REVISION: JSON.stringify(revision),
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log.message);
  process.exit(1);
}

const libDir = join(OUT_DIR, "lib");
await rm(libDir, { recursive: true, force: true });
let copied = 0;
if (nativeMatches) {
  await mkdir(libDir, { recursive: true });
  for (const dir of libDirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      console.error(`Missing ${dir} — run bun install for this platform before building`);
      process.exit(1);
    }
    for (const entry of entries) {
      if (!entry.includes(LIB_SUFFIX[target.platform] ?? ".so")) continue;
      await Bun.write(join(libDir, basename(entry)), Bun.file(join(dir, entry)));
      copied++;
    }
  }
  if (copied === 0) {
    console.error("No shared libraries found to copy — the binary would not start");
    process.exit(1);
  }
}

if (archive) {
  // Staged in a folder of its own so the archive unpacks into one, rather than scattering into the current
  // directory — and so tar can take the files from disk with their permissions intact
  const root = `manga-reader-${requested}`;
  const stage = join(DIST, root);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  await Bun.write(join(stage, target.binary), Bun.file(join(OUT_DIR, target.binary)));
  await Bun.$`chmod +x ${join(stage, target.binary)}`.quiet();
  if (nativeMatches) {
    await mkdir(join(stage, "lib"), { recursive: true });
    for (const entry of await readdir(libDir)) {
      await Bun.write(join(stage, "lib", entry), Bun.file(join(libDir, entry)));
    }
  }

  // tar rather than Bun.Archive, which writes the files but not their permissions: the executable would come out
  // of the archive unable to run, which is a poor first impression and an obscure one to diagnose
  const out = `${DIST}/${root}.tar.gz`;
  const tarred = await Bun.$`tar -czf ${out} -C ${DIST} ${root}`.nothrow().quiet();
  await rm(stage, { recursive: true, force: true });
  if (tarred.exitCode !== 0) {
    console.error(`Could not write ${out}: ${tarred.stderr.toString().trim() || "tar failed"}`);
    process.exit(1);
  }
  console.log(`Archived → ${out} (${(Bun.file(out).size / 1_048_576).toFixed(0)} MB)`);
}

console.log(`Build complete → ${join(OUT_DIR, target.binary)} for ${requested}, version ${version}${revision ? ` (${revision})` : ""}`);
console.log(`  ${aot ? "compiled ahead of time" : "JIT-compiled"}, ${trim ? "trimmed of the APIs it never calls" : "with every API kept"}`);
if (nativeMatches) console.log(`  ${copied} shared libraries in ${libDir}, loaded by the binary itself`);
else {
  const why = libDirs.length === 0
    ? `this build doesn't yet know where ${target.platform} keeps onnxruntime's and sharp's libraries`
    : `this machine has ${process.platform}/${process.arch} builds and ${requested} needs ${target.platform}/${target.arch}`;
  console.log(`  no shared libraries: ${why}.`);
  console.log(`  The binary will start and then fail to load onnxruntime and sharp. Build it on a ${target.platform}`);
  console.log(`  machine, and add its library folders to NATIVE_LIBS with the names native-libs.ts should preload.`);
}
