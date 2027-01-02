# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repo layout

```
server/      Bun server: OCR, translation, page pipeline, Studio + reader SPA (TypeScript, Elysia, Drizzle, onnxruntime-node)
extension/   Browser extension (MV3, TypeScript + Bun)
desktop/     Avalonia desktop companion (C#, .NET 10); talks to the server's /health, /ocr, /analyze
docs/        SERVER.md: the full guide to running, configuring, building and releasing the server (README.md is the short
             one for the public)
             PLAN_dashboard_studio.md: the Studio / reader plan with per-phase design notes
             PLAN_translation_quality.md: what comes next for translation, lettering, the Studio and the reader, and why
tools/       sugoi/: a containerised Sugoi translation server the Bun server can use (its address in Settings)
compose.yaml the stack `manga-reader` (fixed `name:`, so every checkout shares its volumes): `server` (the published
             deckyfx/manga-reader image, or server/Dockerfile with --build); Sugoi is there commented out
MangaReader.slnx  .NET solution for the desktop app
```

The ASP.NET Core (C#) server was removed; its last version is tagged `csharp-server-final`.

## Common commands

### Server

```bash
cd server
bun install
bun run dev              # bun --hot src/boot.ts, listens on :3579 (the user runs the server; don't start it yourself)
bun run typecheck        # bun check (covers src/, client/, scripts/); tsc stays for the types:api emit
bun lint                 # Bun's linter, default rules; CI runs it with --max-warnings=0 (no "lint" script: it would shadow it)
bun run build            # embed migrations → typecheck → ./dist/app + dist/lib/*.so (built from src/boot.ts), aot + trim
bun run build --no-aot   # …JIT-compiled instead; --no-trim keeps every API (both are experimental in Bun 1.5)
bun run build --archive  # …and dist/manga-reader-<target>.tar.gz, for handing to CI or to a machine
bun run build --target=macos-arm64   # ubuntu64 (default), linux-arm64, macos-arm64, macos-x64, windows64
bun run build --version=1.2.3        # stamp that version (--version, --doctor, /health) instead of package.json's
bun run start            # runs the built binary; it loads dist/lib itself, so no LD_LIBRARY_PATH is needed
./dist/app --doctor      # what this machine can and cannot run: libraries, models, fonts, folders
./dist/app --setup       # ask the setup questions again: where it listens to .env (data/settings.env in the container), the rest to Settings
docker compose up -d           # from the repo root: the published image (deckyfx/manga-reader), reading server/.env
docker compose up -d --build   # …built here from ./server instead (tagged with the published name)
docker compose up -d --pull never  # …that local build, never replaced by the published image
bun run db:generate      # after changing src/db/schema.ts: drizzle-kit generate + re-embed migrations
bun run page <image>     # run the page pipeline from the CLI (scripts/page.ts)
bun run fonts:subset     # remake the Japanese fallback font (assets/fonts/noto-sans-jp/) from Noto Sans JP
bun run types:api        # emit API types for the extension's Eden client (server/types/)
```

### Extension

```bash
cd extension
bun install
bun run build        # production (type-check + build, bumps version, writes manga-reader-chrome.zip)
bun run build:dev    # dev build: no version bump, no archive
bun run test         # bun test (the SSE reader in src/sse.ts)
bun run typecheck    # regenerates ../server types:api (tsc, which emits), then bun check
bun lint             # as the server's
```

### Desktop

```bash
cd desktop
dotnet build
dotnet run
```

## Server architecture

**Entry** (`src/boot.ts`): the one entry for source runs and the executable alike. Before the server is imported it
loads the shared libraries the embedded addons need, reads `<DATA_DIR>/settings.env` beneath the environment and
`.env`, and answers `--help`, `--version`, `--licenses`, `--doctor` and `--setup` — importing the server *does* things
(the database module creates its file, the logger its folder), so a question about the machine must be answered first.

**Setup mode** (`src/setup/`): nothing in it imports the database or the logger, since it runs
before them. A start with no settings file (`.env` or `<DATA_DIR>/settings.env`), no database file and no
`DATABASE_URL` (`first-run.ts`), and no `MANGA_READER_SETUP=skip`, is set up before the server is imported: with a terminal, the first question is
whether to answer there (`commands/setup.ts`) or in a browser; without one, the browser wizard starts directly
(`first-run-flow.ts`). The wizard (`wizard-server.ts`) is a `Bun.serve` on the configured HOST/PORT (or `SOCKET_PATH`) serving one page
embedded as a string (`wizard-page.ts`); every POST carries the setup key (`setup-key.ts`: random, printed, written to
`<DATA_DIR>/setup-key` 0600, compared in constant time). Both askers check answers through `answers.ts` and
`shared/account-rules.ts` (which the auth routes' schemas are built from); runtime answers go through Settings' own
check (`settingProblem`). Both ask in the same five steps (account and address, reader, translator, models and sound
effects, review); the browser's is a stepped page whose problems from the server send it back to the step that asked.
On submit the runtime answers are saved first, through `saveRuntimeSettings` as Settings saves them
(`setup/keep-choices.ts` makes the database folder, migrates and saves), so nothing acknowledged can be lost; then only
the boot settings (PORT, HOST, DATA_DIR) are written (`.env`, or `settings.env` in the container, marked by
`MANGA_READER_IN_CONTAINER=1`) and applied beneath the environment. The admin (password hashed) is held in memory
(`pending-admin.ts`, never written to a file); the wizard stops, the boot imports `@/index`, and after migrations
`services/first-admin.ts` makes the admin through `UserStore.insertFirstAdmin` and removes the key file. An answer left
empty clears its setting (a setup run again can take back a key); one not asked leaves it. With no account at all, it makes a fresh key at every start and logs it for the fallback
`/setup` page (`POST /auth/api/setup` needs `setup_key`). Precedence for boot settings: environment > `.env` >
`settings.env`. A later choice of database belongs here, before migrations.

**Runtime settings** (`src/runtime-config.ts`, `src/stores/settings-store.ts`): engines, keys, addresses, time limits,
the OCR reader, the local language model, which models are switched on, idle minutes and the SFX level live in
`server_settings` only — not in `env.ts`, not read from the environment or any file (a leftover line is ignored, and
`--doctor` says so). `RUNTIME_SETTINGS` lists them with their kind; `runtime.X` reads one at each use, so a change takes
effect at once; `saveRuntimeSettings` is the one way to change them (the PATCH `/api/settings/runtime` route, the
setup's answers), which checks (`settingProblem`), normalises, seals secrets with `lib/secret-box.ts`, writes in one
transaction and never logs a value. GET `/api/settings` sends a secret only as `set` and its last four. What a change
sets going is `followChanges` in `route-settings.ts`: a model switched on is downloaded and readied
(`services/model-parts.ts`, the same functions the boot uses; a start left unready by one becomes ready once every
required part is there), one switched off marked absent and let go as soon as its use ends (`releaseWhenIdle`), a new
OCR reader fetched while the old one goes on reading (`ocrEngineServing`; once in, it reads every crop from then on),
idle timers set again when the idle minutes change, the language model's process let go when its address or catalogue
model changes. Sizes shown for downloads are decimal (`shared/download-size.ts`), in Settings and the setup alike. Tests stand a setting up with `holdSetting(name, value)` (memory only), never
`Bun.env`. `env.ts` keeps only what is needed before the database opens and experts' model overrides.

**Boot** (`src/index.ts`): run embedded Drizzle migrations, read the runtime settings (and save a first run's answers), fail page jobs interrupted by the last shutdown and sweep leftover deleted-page folders, download and check the model files switched on (`services/model-parts.ts`; `bootState` tracks readiness; `/health` reports it), then listen. Nothing is loaded into memory at boot: see *Models in memory*. `env.ts` is the typed boot config (port, `DATABASE_URL`, folders, model repos/revisions/files); the rest is *Runtime settings*.

**HTTP** is Elysia, one plugin per area, put together in `src/app.ts` (which doesn't listen; `src/index.ts` does). A listening server goes through Bun's router and `app.handle()` through Elysia's, and they differ: what only shows over a socket is tested in `test/served.test.ts`.
- `src/api.ts` + `src/plugins/route-*.ts`: extension and desktop routes (`/health`, `/ocr`, `/translate`, `/analyze`, `/api/translate-page/*` with SSE progress, `/api/settings`). The extension imports these types through Eden Treaty.
- `src/plugins/studio/`: `/studio/api/*`, covering page detail, block edits, mask layers, re-clean, the retouch layer (`retouch.png`, drawn over the cleaned page by the render), stage runs, text placement, publish, history and fonts.
  The chapter script (`script.ts`, `/studio/api/script`, client `pages/StudioScriptPage.tsx`) lists a workspace's or
  chapter's lines in reading order and edits them through the same block PATCH as the canvas; `confirmed` on a block
  vouches for its text as it is, so any change to the source or translation — a person's or a run's — takes it back.
  Every text change gives the block a new `text_rev` (from the page's `text_seq`, which only goes up, so a block made
  again under an old number never repeats one). A PATCH naming `rev` is refused with 409 when the block has moved on;
  the script always names it, and a confirmation must (it approves both texts at that revision); the canvas doesn't.
  The script's unsaved edits live in a session store (`client/studio/script/edit-store.ts`), reset on account change.
  The page editor's side panel lists its blocks to read (`BlockRow` in `client/studio/editor/BlockRows.tsx`); a block
  is edited in the block window (`editor/BlockWindow.tsx`: tabs Text, Lettering, Actions, Checks; not modal, placed by
  the canvas beside its bubble or where it was dragged, `canvas/BlockWindowFrame.tsx`, `panel-pin.ts`). Text typed
  there is a draft (`editor/text-drafts.ts`) laid over the page query's blocks wherever a block is shown
  (`shownPage`), so the canvas letters it as it is typed; its save names the draft's `rev`, and a 409 keeps the draft
  for the person to choose (Save mine / Take the page's). The canvas's redo leaves a save's `rev` out, and a save
  refused that way keeps the undo history. Drafts belong to one opening of the editor, not to a page; a save
  (`editor/text-save.ts`) carries its text and page, so one still waiting when the editor moves on saves what it
  carries, and page actions (`afterSaves`) wait on `settleAll`, which saves again what a failure left and refuses
  while a refused draft waits for the choice.
  Pages are added through one dialog (`client/components/AddPagesDialog.tsx`): from the Studio's "+ New → Pages", one
  image or address is a page translated at once and more become a new workspace, named there; from a workspace they
  are added to it. A folder (read by the browser) and a zip or tar archive (`POST …/workspaces/:id/pages/archive`,
  unpacked by `Bun.Archive`) give only the images at their top, or directly inside their one folder
  (`shared/page-files.ts`); nothing deeper is read.
  A page can be locked (`pages.locked`, `services/page-lock.ts`, `POST /studio/api/pages/:id/lock`): nothing changes it,
  no run and no edit (`editBlocker` refuses, but publishing, deleting and discarding its work pass `allowLocked`), and
  the editor shows it read-only. Locking a page nobody worked on makes it what a run that found nothing leaves (its
  original as every image, no blocks, those stages fresh), so publishing and filing need nothing else; a worked page
  keeps its work. Unlocking takes only the lock off. "Discard the work" (`POST …/pages/:id/reset`) returns any page to
  what an import leaves.
- `src/plugins/read/`: the `/read/api/*` reader skeleton.
- `src/plugins/route-spa.ts`: the React SPA (`client/`) is served through Bun's `serve.routes` (`/home`, `/studio/*`, `/read/*`, `/settings`); `/` redirects to `/home`.

**Deleting from the library** comes in two kinds. The plain delete under `/manage/api` returns a series' or chapter's
pages to the Inbox, leaves a volume's chapters unsorted, and only unfiles a page. "Delete and purge"
(`/manage/api/purge/:kind/:id`, `src/services/library-purge.ts`, admin in a browser) removes the pages for good, with what
cascades from their rows, their chapters, volumes, series, covers and reviews, in one transaction. Then it removes their
folders, parked first under the name the start-up sweep (`PageStore.sweepDeletedPageFolders`) knows. A page's folder
is its own: copies (drafts, the same image in another chapter) are copied, never linked, so they are kept. A purge is
refused while a page under it is queued or running, about to start over, or in a chapter or workspace run.

**Database**: SQLite through Drizzle (`src/db/schema.ts`). Migrations live in `src/db/migrations/` and are embedded into `src/db/migrations-embedded.ts` so the single executable carries them. Stores in `src/stores/` (e.g. `PageStore`: pages, per-stage state, blocks with style / area JSON) are the source of truth; page folders under `data/jobs/<id>/` hold images only.

**Page pipeline** (`src/services/page-pipeline.ts`): detect → OCR → translate → clean text (→ clean SFX) → render (burn). Each stage has a fresh / stale / error state; edits mark later stages stale. A run that isn't forced resumes: `src/services/page-stages.ts` runs only the stages that are due, on the blocks the page has, and only `detect` — a forced run, or a page with nothing to keep — replaces them. Text a person wrote (`source_edited` / `translation_edited` on the block) is left alone by a run over the whole page: only a run on that very block, or starting the page over, replaces it. Pages a forced batch run has yet to start over can't be edited (`awaitsStartOver` in `src/services/page-batch.ts`). Work is ordered through `src/queue/page-queue.ts`: `withPageLock` per page (so work on a page waits for that page's run), whole-page runs one at a time (`runExclusiveResult` — a label makes the queue log what the work cost), Studio work on one page (a burn, a stage on chosen blocks, placing text, a re-clean) beside that queue (`runBeside`), so it never waits for another page's run — which, with a remote language model, was mostly waiting on the network — and the heavy models (the text detector, the bubble detector, LaMa) one call at a time whoever asks (`modelTurn`, taken by their holders: `holdModel`'s `oneAtATime`), so two working memories never stack. A heavy model's use must not ask for another inside it.
A page's run (`startRun` in `page-jobs.ts`) can be stopped, queued or going (`stopPageRun`,
`POST /studio/api/pages/:id/stop`, not under the page's lock, which the run holds): it has an `AbortController` from the
moment it is queued, handed to its engines (`enginesFor` in `page-engines.ts`: the inference queue's `enqueue` takes a
stop signal, and so do `translateTexts` and the language model's turn). One waiting its turn ends at once and never
runs (its files are cleared only in its turn): its wait for the queue is given up (`runExclusiveResult`'s signal), so
its page lock, pending slot and `done` are let go then, not when the work ahead of it ends. One going drops a remote
engine's request at once (Ollama stops writing when its client goes), while a model on this machine finishes its call
and the run stops before the next stage, before detection, and after the last stage rather than ending translated. The
page ends `error` with `STOPPED` ("Stopped"), its events say so, and the stage stopped halfway isn't marked failed, just
due; the translate stage keeps the batches it finished before the one stopped. A workspace's Run all stops through `POST /studio/api/workspaces/:id/run/stop` (`stopBatchRun`): the page it is on,
and no page after it; its state says `stopped`. The editor's processing card has Stop, the workspace's run bar Stop all;
neither asks first, since nothing a run finished is lost.

**What gets cleaned** (`src/services/block-filter.ts`): the detector marks anything letter-like, so blocks are filtered out of cleaning in two passes — geometry at detect (specks, slivers, page numbers in the margin) and, once read, anything that says nothing (`……`, `！？`). Excluded blocks are kept and drawn dashed, never dropped; the Studio can switch them back on. A re-read that changes inclusion marks the clean stages stale.

**Sound effects** are cleaned at a level (`src/shared/sfx-level.ts`: off, mild, moderate, aggressive; `src/services/sfx-choice.ts` decides). A good part of what the detector takes for them is the drawing (a finger, a bubble's edge), and what tells lettering apart is that it stands by itself, so mild and moderate ask that first. The pass chooses as it runs: what a level leaves is excluded like any other block, and `include_edited` marks what a person decided, which no level changes. A run uses the level it was asked for, else the page's own (`sfx_level`), else the server's (Settings, starting from `SFX_LEVEL`). A page from before there were levels has no `sfx_level`, and its own is read from what was done to it (`appliedSfxLevel` in `page-stages.ts`): `aggressive` when it had them cleaned (`clean_sfx` on the page, or a Studio pass that made `clean-sfx.png`), `off` when it finished without, and only a page that never finished takes the server's. The Studio's Clean SFX, asked for no level, cleans at the server's level or `moderate` rather than an inherited `off`. A client from before the levels sends `clean_sfx` instead (`src/lib/sfx-request.ts`): `true` is the server's level, or `moderate` when that is `off`, never the page's own; `false` is `off`; `sfx_level` wins when both come. Another level runs `clean_sfx` again on the same text pass, and the burn after it; nothing else. The detector also takes one
for the other: a block's kind is changed through the block PATCH's `kind` (`kindChange` in `services/block-edit.ts`),
which moves it from one clean pass to the other, cleaned as the new kind by a person's choice (`include_edited`, so no
level excludes it), gives it a new `text_rev`, and has a block made text read and translated; its texts are kept. The
Studio's "Read, translate, clean" on a block (`readTranslateClean` in `client/studio/editor/BlockRows.tsx`) runs its OCR,
its translation and the page's Clean text one after another, and a sound effect's row offers it with making it text.

**How it is cleaned** (`src/services/inpaint-service.ts`): letters on a plain background are filled with its colour, letters on a smooth shading with that shading continued across them (a quadratic per channel fitted to the ring round the letters, `lib/surface-fit.ts`, taken only when nearly all of the ring is within `gradient_tolerance` of it — which screentone and busy art never are), and the rest is redrawn by LaMa. In between, `lettering-surround.ts` looks at what is round the letters: an outline of their own is removed with them (LaMa would spread it over the art), a small box they stand on is kept and filled. What somebody painted is removed as painted, and no outline is looked for round it; what they erased from the mask is no lettering. Both are subject to the mask's growth (4 pixels by default), like the detector's own strokes: a painted area is removed a little past its edge, and an erased pixel beside a stroke that is still marked can be cleaned with it. Each block's `clean` records the method and how much ink is left (`clean-check.ts`).

**Translation** (`src/services/translate-service.ts`, `translation-engine.ts`): one resolver decides the engine (built-in ONNX, DeepL, a self-hosted Sugoi at the address in Settings, or a language model) for every route and the pipeline alike — clients say *whether* to translate, never *how*. An engine chosen in Settings is the answer whether or not it is set up: DeepL without a key or Sugoi without an address is refused with what it needs (`engineNotSetUp`: by the routes through `translatorNotReady`, and again by `translateTexts` and the queue's handler, so the command line and queued work are told too), never swapped for another; only `auto` picks among the engines set up (Sugoi, DeepL, the built-in model). Settings → Translation lets every engine be chosen and shows only the chosen one's setup (with `auto`, each engine it may use and its status). A page's blocks go in one request (50 at a time for DeepL, 64 for Sugoi, 1 for the built-in model, which has no round trip to save); a wrong-length answer is an error, since position is all that ties a translation to its block. Every request also carries what the page says around its texts (`translation-context.ts`: the page's lines in reading order and the last few of the page before it, excluded blocks left out), even when one block is translated alone; DeepL gets it as `context`, with the source language and its better model, and the other engines ignore it. A single text (`/ocr`, `/translate`) has no page; the language model still gets the glossary's entries and the dictionary's notes for it (below). A region scan from the extension asks `/ocr` with `translate: false` and the tab's address (`page_url`, kept on the scan without its fragment, http(s) only: `shared/page-url.ts`), shows the text, then asks `/translate` with the `scan_id` `/ocr` returned, which writes the translation onto that scan's log entry (the asker's own, not yet translated); the desktop's `translate: true` is served in one request as before. A scan with a page is translated in its page's context (`services/scan-context.ts`): the same account's last five scans on that page from the six hours before it, as the lines before it (DeepL's `context`) and, for the language model, the translated ones as an answered question with their English, as a page's settled lines are; and, when the page's address is an import's (`workspaces.source_url`, without its fragment) whose workspace works on a chapter, that series' notes. A scan with no page, or the first on its page of no series, is asked exactly what a text alone was. Single texts are cached (`translation_cache`, `services/translation-cache.ts`, `translateOne` in `translator.ts`) under a hash of the text (spaces ignored) and of what makes its translation: the engine and its model, and what that engine reads of the rest — DeepL the lines with it, the language model those lines with their English, the series' notes and every glossary entry and note it is told; never the image. `/translate` answers `cached`; `fresh: true` ("Translate again") skips the cache, keeps the new translation in its place and replaces the scan's. An empty translation isn't kept, and the daily sweep drops entries after 30 days. The page pipeline never reads the cache. The scan log (`region_scans`, `ScanStore`) is read
at `/manage/api/scans` and deleted from by id or by the list's search (`DELETE /manage/api/scans/:id`,
`POST /manage/api/scans/delete`, `GET .../count` first): the account's own only, anyone's for an admin, a browser's only.
Nothing refers to a scan; `ocr_logs` / `translate_logs` keep unlinked copies of the text and are left alone. Transient failures (429, 5xx, a container still loading) are retried with backoff (`src/lib/retry.ts`); a malformed answer is not, and is logged (its first 400 characters).
What is sent to every engine has the reader's loops cut (`withoutReaderLoops` in `translator.ts`, the one funnel:
pages, single texts and `/translate`; `shared/reader-loops.ts`): a run of ten or more of one letter, or twenty of a mark
lettering stretches (ー ～ ！ ？ ・ … っ ♡ …), is cut to three — a reader once looped 66 グ, and the language model,
copying it as a key, looped on it until it ran out of tokens and lost the page. The block keeps what was read, and
the `reader_loop` check flags it.

**Dictionary notes** (`src/services/translation-notes.ts`): before a page's texts (or a single text, a scan's) go to
the language model, its words are looked up in Jitendex, and those with a slang, vulgar, X-rated or Internet-field sense (生配信) — or a sexual
sense behind an innocent first one, which the dictionary doesn't mark (筆おろし) — go along as notes, the marked senses
first; colloquial is a category too, off by default because it is mostly the grammar of speech. Words are found as runs
of up to four tokens, since kuromoji cuts 筆おろし in two; a single token's entry must be the kind of word the tokenizer
took it for, except a verb's 連用形 standing as a noun (推しの), a dependent token (てる) is no word by itself, and a
common word counts only when a marked sense is among its first two. They go in the page's
question, never the system message. DeepL gets none: tried against it, a note in `context` made it romanise the word
("'fude-oroshi' video") where it had translated it without one. DeepL takes no glossary either (below).
A text without a page gets them beside it rather than in a page's context (`withReference` in `translator.ts`), and without the tokenizer or index a page goes without. Admins switch them and choose the categories in Settings → Dictionary (`/api/settings/dictionary-notes`); the index cache carries a
version (`INDEX_VERSION` in `dictionary-service.ts`), raised whenever what is indexed changes.
What went with a page's latest language-model translation is kept on the page (`pages.translation_notes_json`,
`shared/sent-notes.ts`): replaced by every translation of it, null after one by an engine that takes none or with
nothing to tell. The Studio's page editor lists it ("Dictionary notes sent with this page"), read-only.

**Jitendex updates** (`src/services/jitendex-update.ts`, routes `/api/settings/jitendex`, admin in a browser, shown in
Settings → Dictionary): the build installed is recorded beside the zip (`jitendex.json`: the release's tag, with the
zip's size and time; a zip without one, or not the one recorded, is an unknown build). The first download reads the tag
from the redirect that names the release (`resolveJitendexDownload`, HEADs with `redirect: "manual"`), since the address
it ends at, a storage host's, doesn't.
Check asks GitHub's releases API (`JITENDEX_RELEASE_API`), and its failure is in the answer, not thrown. An update, one
at a time, downloads beside the old zip, builds the new index (`indexJitendex`, which is also what proves it is a
dictionary), swaps the zip and then its index in, records the tag, and lets the dictionary in memory go once nothing
uses it (`releaseModelWhenIdle`), even when the record then fails, and makes a switched-on dictionary that wasn't ready
ready. A failure before the swap says the dictionary is as it was; one after says what is in. A load that builds the
index cache writes it only when the zip it read is still the one there (`indexJitendex` compares before and after), so
an update's swap during it can't pair old entries with the new zip. Explain (`/analyze`)
answers with the server glossary's entries for its text too (`glossary`), shown above the dictionary's words in the
extension and in the SPA's `ExplainPanel` (My scans, the admin's scans, the Studio's block window).

**The server glossary** (`glossary_terms`, `src/stores/glossary-store.ts`, routes in `src/plugins/route-glossary.ts`
under `/api/settings/glossary`, edited at `/settings/glossary`): one English rendering per Japanese word, for every
series. Contributors read and export it; only an admin, in a browser, changes it — the guard's table has entries for
changes only (`changes: true`) for that. Files are CSV (`japanese,english,note`) or GalTransl / LinguaGacha JSON
(`[{"name", "message"}]`, `message` the English alone and the note in a `note` key of its own; `shared/glossary.ts`); an
import is all or nothing, and a word already there is kept or replaced as asked. For the language model only: the
entries whose Japanese a page's texts (or a single text, a scan's) have (spaces ignored) go in that page's question, never the system message; a
series' own glossary entry for the word wins (it is in the system message already), and a glossary entry wins over the
dictionary's note on the same word. Entries the texts may have in another spelling or form (`services/glossary-related.ts`:
a run of up to four tokens that reads like an entry, in hiragana, or is written like it with its last token in its
dictionary form — 筆下ろし for 筆おろし, 推してる for 推す) go too, at most eight, under a heading of their own that calls them
maybes; they need the tokenizer, so a server with a glossary loads the dictionary for the language model's texts even
with notes off, and without it there are none. They are kept on the page's record (`related` in `shared/sent-notes.ts`)
and listed by the Studio. Entries, notes and maybes share `NOTES_TOKENS`, in that order, and a page too long goes
without them all. DeepL gets none, and takes no glossary of its own: that was decided against (docs/PLAN_batch_2027_01.md,
item 14), since its glossaries match words literally, so the maybes can't go, and one per series would be rebuilt and
uploaded on every change, for an engine hardly used. Which engine is told the glossaries and notes is
`takesReference` in `shared/engine-reference.ts` (the language model only); Settings → Translation says so under each
engine, and Settings → Glossary, Settings → Dictionary and the series notes (page and panel) show a notice
(`EngineReferenceNotice`) while another engine translates.

**The language model** (engine `llm`): chosen on purpose or not at all — `auto` never picks it, a request can't start it, and while it isn't installed pages are refused with the reason rather than translated by something else. `llm-install.ts` fetches a pinned llama.cpp and the model chosen from the catalogue (`LLM_MODELS` in `shared/model-pins.ts`: adding one is an entry; its file is held to the hub's hash and the entry's `sha256`) into `data/llama/` and `data/models/llm/`, only when an admin asks or at a start with the engine already set to it; `llama-server.ts` runs it as a child process (first use to idle timeout, gone with the server, and on `--hot`; `--list-devices` before each start says which GPU `--gpu-layers 99` uses, shown in Settings), and a language-model server's address in Settings replaces both. An Ollama at that address is recognised by its `/api/version` (`services/ollama.ts`, never throwing): `GET /api/settings/llm/models` lists what it has pulled for the model field, and Test (`backend-test.ts`) says its version, whether the model is pulled and the context window it gets (the model's `num_ctx` from `/api/show`, else the loaded window from `/api/ps`, else unknown — said, not guessed), warning under `CONTEXT_TOKENS`, since Ollama cuts a longer prompt from its start and the OpenAI endpoint can't ask for more (docs/SERVER.md → Using Ollama). `translator.ts` is the way in for every engine, because this one stays out of the inference queue: a page takes longer than the queue's limit allows. `llm-translate.ts` sends one page per request after the earlier pages as a conversation with their *final* English. A page's lines already translated go with a request for its other lines as settled English, except those that say a series' glossary word or character name otherwise than the notes do (`settledThatAgree`): the model follows the page's own English over the notes, so asking one bubble again beside old "sales rep" lines kept "Sales reps". Three things there are measured, so keep them: the answer's keys carry the Japanese (without it, lines slipped a bubble), old pages are dropped by halves (one at a time empties the model's cache on every page), and JSON is written in order by hand (a JavaScript object puts `"10"` before `"01"`). An answer that can't be used (not
JSON, or `finish_reason: "length"`) is asked for again in halves, each a question of its own, down to one line, which
gets one more try at temperature 0.3; lines a whole answer left out are asked for together once at 0.3, as before. So
one line the model loops on costs only itself: the others are kept (`PartialTranslation`, which the pipeline writes
before failing the stage with "left N of M texts untranslated" for the rest, which still await translation — a block
that had English keeps it with `needs_translate` set — and with the engine and what went with the answered requests,
recorded as any translation's). A half is never sent empty. Lines answered are kept across the tries a busy server is
given, so a try asks only for the rest; a failure that ends the tries after some came back (a time limit, a refusal) is
a `PartialTranslation` too, its message saying the failure. A stop is not: it is thrown as it came, and the lines of the
batch stopped in are dropped, while the pipeline writes the batches finished before it, as it does before any later
batch's failure. Every
rejected answer is logged with its finish reason, how many lines were asked and its first 400 characters. Before the conversation, at the end of the system message, come the series' notes, character sheet (a line per character) and glossary (`src/stores/series-notes-store.ts`, edited at `/manage/series/:id/notes`; written by `src/shared/series-brief.ts`, which also refuses a sheet over 3,000 tokens at save, so a page and its answer always fit beside it): the same on every page of a series, so llama.cpp's prompt cache keeps them, and nothing at all for a page with no series, which is asked exactly what it was before. They are people's words, so the rule before them calls them reference, not instructions. A page reaches its series through its chapter, or through the chapter its workspace works on, or else through the series
its workspace was given (`workspaces.series_id`, chosen where a workspace is made or from the chip on its page; filing
sets it to the chapter's). The workspace page edits that series' notes in a side panel (`SeriesNotesPanel`, the same
editor as `/manage/series/:id/notes`, with glossary CSV / JSON import and export), the block window adds a word to them
("Add to glossary", with a note there when the translator in use takes no glossary), and `POST /studio/api/workspaces/:id/translate-again` asks every machine translation again (a
person's kept, locked pages left) for the next run. The `glossary` check flags a line whose Japanese says a word the
series' glossary or character sheet renders and whose English doesn't (`missedRenderings` in `shared/page-checks.ts`).

**Finalized pages** lose their blocks, so `markFinalized` keeps a transcript first (`pages.transcript_json`: place, Japanese and the English that counts, per block in reading order, excluded blocks left out). `PageStore.repository` reads it wherever it would have read the page's blocks for context — the language model's story and DeepL's lines of the page before. A draft published over a finalized chapter page remakes its transcript from the blocks copied in. Pages finalized before it was kept have none and contribute nothing.

**OCR engines** (`src/services/ocr-engine.ts`): Settings picks `charspot` (default since 2027-01, in place of `hayai`: `DEFAULT_OCR_ENGINE` says why), `hayai`, `baberu` or `manga-ocr`; what each is made of is the table in `src/shared/model-pins.ts`. An admin removes the files of a reader that isn't the one chosen (`DELETE /api/settings/models/ocr/:engine`, `services/ocr-files.ts`, in the OCR part's turn): refused while it is chosen, while it still reads until the chosen one takes over, while a reader is being downloaded or readied, or while it reads a crop; only its own `folder` under `DATA_DIR/models` goes, never a path from the request. Baberu, Hayai and CharSpot are ports of their authors' Python, held to its numbers by tests — including the resize, which is Pillow's rather than sharp's (`src/shared/pillow-resize.ts`), because the models were trained behind it. CharSpot's graph does everything after the resize, the reading order included, so only the resize and padding before it and the joining after it are ported (`charspot-ocr-service.ts`); `test/fixtures/charspot/` holds what the author's package made of some synthetic crops, and its test reads them with the real model too when `CHARSPOT_MODEL_DIR` names a folder holding it.

**Models in memory** (`src/lib/lazy-model.ts`, `src/services/model-memory.ts`): the readers, both detectors, LaMa, the built-in translator and the dictionary with its tokenizer are each loaded by their first use (concurrent first uses share one load) and given back after the idle minutes in Settings (10; 0 keeps them) with nothing using them — never while a use runs, which is why every caller goes through the holder's `use()` rather than keeping the model. So a server translating with DeepL never loads the built-in translator, and a page cleaned by fills alone never loads LaMa. Readiness as reported means the files are there and the last load didn't fail (`bootState.reportedReady`), not that the model is in memory; routes send work on the files alone (the `bootState.*Ready` flags), so a failed load is tried again by the next piece of work. `/api/settings` says which are in memory (`loaded`). A load that fails halfway releases what it made (`createSessions`, `releasedOnFailure` in `src/lib/onnx-options.ts`). Sessions are made with onnxruntime's memory arena off (`src/lib/onnx-options.ts`): on, a session keeps the largest working memory it ever needed (LaMa held 4.8 GB after one heavy page). glibc keeps what is freed, so a release, and a few quiet seconds after work, end with `malloc_trim` (`src/lib/heap-trim.ts`); without it a released session gave back nothing.

**Model files** (`src/shared/model-pins.ts`, `src/services/model-installer.ts`, `model-record.ts`): every default model is pinned to a commit, and a start-up moves an existing install to a raised pin — downloaded beside, checked against the published hashes, swapped in as a set. To raise one, change `revision` and move the old commit to `supersedes`: that list is how the server knows files it may replace from files somebody put there. The `.models.json` in a model folder records what was verified, so nothing is hashed twice.

**Resource measurement** (`src/lib/resource-probe.ts`, `src/services/resource-monitor.ts`): each stage is sampled while it runs and logged with what it used (processor, resident memory and what the stage added, GPU where sysfs can report it, and the language model's own llama-server process, read from `/proc/<pid>` for the pid `llama-server.ts` registers with `watchCompanion`; null where there is no /proc). `/api/resources/events` streams the same readings to the monitor (`client/studio/ResourceHud.tsx`, which shows the language model as a figure of its own), sampling only while somebody watches. The layout mounts the monitor on every page for an account that may read the stream (contributors and admins) and hasn't switched it off on its account page (`users.show_resource_monitor`, `PATCH /auth/api/me` `resource_monitor`); on the reader's pages it sits above the reader's bottom bar.

**Profiles and pictures**: an account edits its own display name and email through `PATCH /auth/api/me` (rules in
`src/shared/account-rules.ts`, shared with the client; the email is lower-cased, unique — 409 — shown to the account and to admins,
and read by nothing else: no sign-in, no mail). Its picture (`PUT`/`DELETE /auth/api/avatar`, `src/services/avatars.ts`) is judged by its
bytes, cropped square and kept as 256 and 64 pixel WebP in `<DATA_DIR>/avatars/<id>-<hash>`, the stem on
`users.avatar`; a new picture is a new name, so `/auth/api/avatars/:file` (any signed-in account) caches for a year.
Changing either is a browser session's only (the guard's table). An admin can take a picture down
(`DELETE /manage/api/users/:id/avatar`) but not put one up, and deleting an account removes its files. One change to a
picture runs at a time per account (`withAvatarLock`); files a failed removal left are swept, at start and daily,
once nothing names them and they are an hour old (`sweepAvatars`). An account without a picture is drawn as its
initials on a colour from its id.

**Sign-in with an OpenID Connect provider** (`services/oidc-client.ts`, `oidc-flows.ts`, `oidc-settings.ts`, routes
under `/auth/api/oidc` in `plugins/auth/index.ts`; set up in Settings → Authentication, one form with one Save; docs/SERVER.md says how). Any provider
with a discovery document that takes a client secret (Basic, or POST when it lists only that) or a public client, through
`jose` alone; `private_key_jwt` isn't supported. The settings are runtime settings (`OIDC_*`), the secret sealed. The
sign-in screen offers it only while it is switched on and a round trip with exactly these settings has worked
(`oidc_verified` in `server_settings`: issuer, client ID and a fingerprint of the secret; changing any of the three
retires it, so changing it back needs a test too, and raises a generation that stops every flow begun before it). A
proof is written in one transaction with its last checks, a test's with its admin session. A flow starts from a POST
whose Origin is this server's own; it is held on the server under its `state` and bound to the browser by a cookie.
The callback answers with a page that moves on, not a redirect. An identity (issuer + `sub`, in `oauth_accounts`) signs
in only an account it was linked to from that account's page, with the password; email is never matched and no
account is created. No second factor is asked after it. `OIDC_ONLY` turns passwords off for everyone while the provider is
usable (`passwordsRefused`, checked before the password is, at every step of a password sign-in and over Basic), and
an admin switches it on only with the provider working after the save and their own identity linked (`oidcOnlyProblem`,
and `oidcOnlyLastWord` again inside the save's transaction). Switching the provider off or changing its client switches
it off in the same write; an account's last identity at the provider can't be unlinked while it is on (checked inside
the unlink's transaction, against the stored switch); `--allow-passwords` switches it off from the command line. The design follows AnpanOS's, which is proven against Pocket ID.

**About** (`/about`, `client/pages/AboutPage.tsx`) is made from `/health`, open to anyone like it: `version.revision`
is the commit `build.ts` stamped (`--revision`, else the checkout's HEAD with `-dirty`; the Dockerfile and the
release pass it), null from source.

**Checks before publishing** (`src/services/page-checks.ts`, routes in `src/plugins/studio/checks.ts`): what on a page is
probably wrong — text, lettering (judged by the shared typesetter through `src/shared/lettering-plan.ts`, as the
Studio's preview is), and stage and cleaning state — worked out on every request, never stored. Only dismissals are
(`page_check_dismissals`), each with a fingerprint of the block's content and what was found, so it lapses when either
changes. They never block a publish; the Studio warns with the count, and the page's publish answers with it.

**Lettering** is shared code: `src/shared/typeset.ts` (browser-safe, opentype.js + hyphen) lays out and draws text for both the server burn and the Studio's live preview, so they match. Beside it, `lettering-face.ts` decides which glyphs draw a character (the crossbar I, accents, the fallback fonts: Dela Gothic's symbols for ♥ ♪ ★, Comic Neue Bold for ASCII punctuation a font lacks or decorates — Anime Ace's `{ }` are emphasis marks, its `^` missing — never letters or digits, and Noto Sans JP Bold for kana and kanji only (`isJapaneseScript`: never Latin, nor the Japanese punctuation the stand-ins write the English way), so Japanese left in a bubble is lettered rather than boxed; it is cut to kana, the jōyō and JIS X 0208 first-level kanji (`scripts/joyo-kanji.txt`, `scripts/jis-level1-kanji.txt`) and their marks by `bun run fonts:subset`, whose output is committed) and `line-breaks.ts` scores where lines end. Text areas are stored unshifted on blocks; style offset / box are applied on top (see `.coderabbit.yaml`).
A block may also be in a workspace's named style (`text_styles`, `shared/text-styles.ts`): the style's look first, the
block's own style over it. A translation may carry markup (`shared/rich-text.ts`: `[b]`, `[i]`, `[size=NN%]`, nested;
anything unbalanced stays literal text), lettered run by run in the family's real face or a made one
(`font-family.ts`, `run-look.ts`) and stripped wherever the text leaves as plain (bubbles, engine context, checks). A
style's `orientation` is horizontal, sideways (turned 90° clockwise), stacked (upright letters in columns) or, left out,
auto, which turns only a box at least twice as tall as wide whose horizontal lines would overflow or come out far
smaller, and then stacks rather than turns sideways while stacked letters at least 60% as large (upright letters read
more easily); `Typesetter.layout()` letters horizontally unless the style it is given names an orientation, and a style that
names none gets auto only through `typesetBlock` / `typesetPage`. Fonts beyond Anime Ace are Comic Neue's four faces, which come with the server
(`BUNDLED_FONTS` in `typeset-service.ts`: listed as `bundled`, under Built in, by file name like an installed font), and
whatever `.ttf` / `.otf` files are in `data/fonts` (`FONTS_DIR`), where a file of a built-in one's name replaces it.
Anime Ace's lower case is capitals, so the capitals switch is disabled while it is the font.

**Client** (`client/`): React 19 + TanStack Query + Tailwind v4, Fabric.js canvas for the Studio editor (`client/studio/canvas/`).

## Extension architecture

MV3 extension; a region scan is read either in the browser or by the server:
- **In the browser**, in the engine iframe the content script keeps (`engine.html` / `engine.ts`, an ES module):
  - **Manga OCR (Baberu)** on onnxruntime-web's plain wasm build, one thread (a frame inside a site's page can't be
    cross-origin isolated). Preprocessing and decoding are the server's own (`server/src/shared/baberu.ts`); the model
    is downloaded once by the options page from Hugging Face at the server's pin, checked against the hashes in
    `BABERU_FILES` (raise them with the pin), and kept in Cache Storage (`baberu-store.ts`), which the iframe reads.
    `ort/` in the zip holds the wasm; `ort.env.wasm.wasmPaths` points there, never at a CDN.
  - **Tesseract.js**, with language files from tessdata.projectnaptha.com.
  - Translation by Chrome's built-in Translator API (`browser-translator.ts`), or by the server (`translation-route.ts`).
    Chrome 158 offers the API in the extension's service worker, so the worker translates (no site's
    Permissions-Policy reaches it); without it there, the engine iframe does (`allow="translator"`). Availability is
    per origin, so the options page (the same extension origin) makes the first translator from a click, which
    downloads Chrome's model; a content script, in the site's origin, would never find it ready.
- **Remote server**: calls the Bun server's routes through a typed Eden client (`src/api.ts`). A region scan shows the
  text as soon as `/ocr` has read it and fills the translation in from a second request (`/translate` with `scan_id`),
  since a language model can take seconds; a failed translation leaves the text with the reason. The worker sends the
  tab's address with the scan (`pageUrlForScan`: a web page's, without its fragment), which is what the server tells
  the translation about. A translation shown has Translate again (`fresh`, past the server's cache), and says when it
  came from that cache.
- **A scan the server read is three jobs**: read, translate, explain. Only reading starts by itself; Translate and
  Explain are buttons in the result panel unless the Remote server tab's "After a scan" ticks start them as soon as the
  text is in (`autoTranslate`, `autoExplain`, both off by default; `src/scan-jobs.ts` decides), side by side. Translate
  is the server's, with the scan's `scan_id`, so its log entry gets it. An Explain started by itself lists the words
  under the translation (`inline`, a token matching the scan's `explainPending`); one pressed shows its own view, with
  Back. A job on its way keeps its button disabled through every redraw of the panel, so it can't be asked twice. A scan
  read in the browser is as before: translated by itself by `translateWith`, and no Explain. Every request to the
  user's server goes through `serverFetch` (`src/server-fetch.ts`), which adds `X-Client: extension/<manifest
  version>` and refuses redirects; nothing else (Hugging Face, tessdata, the sites read) gets the header. The options
  page's Test Connection and the popup in server mode read `/health` and show a banner from `compatVerdict`
  (`src/server-compat.ts`); a 426 from any call is worded by `refusalMessage` there, through `errorMessage`.

Key files: `background.ts` (service worker), `content.ts` (overlay + selection), `options.ts` (settings page), `types.ts` (shared types).

## Desktop architecture

**State machine**: `MainViewModel` drives the app through `AppStatus` states: `Idle → Capturing → Selecting → Analyzing → Error`.

**Services:** `HotkeyService` (SharpHook global hotkey `Super+Shift+O`), `ScreenCaptureService`, `LocalTesseractService` (on-device fallback), `ServerClient` (typed `HttpClient` for `/ocr`, `/analyze`, `/health`, `/api/whoami`, with `X-Api-Key` when set). Settings (`ServerUrl`, default `http://localhost:3579`, and `ApiKey`) persist through `SettingsStore`.

**Its half of the contract is C#, so nothing type-checks it against the server**: `desktop/Models/ServerModels.cs`
is pinned from the other side by `server/test/desktop-contract.test.ts`. `/health`'s `version` is an object
(`server`, `bun`, `started_at`) and readiness is per part, each `true`/`false`/`"disabled"`; `/ocr` and `/analyze`
need a contributor's key, while `/health` answers anyone — so Test Connection asks `/api/whoami` too, or it passes
while the hotkey fails. Like the server's routes, the desktop says *whether* to translate (`translate: true`), never
which engine.

## Client compatibility

`server/src/shared/client-compat.ts` (browser-safe; the extension imports it) is the contract between the server and
its clients:
- **A client may name itself** in a request: `X-Client: extension/0.2.1` or `desktop/1.2.3`. Neither sends it yet
  (the extension starts in its 0.2.1; the desktop has no plan for it), and a request without it passes unchecked.
  `src/plugins/plugin-client-compat.ts` (in `src/app.ts`, after `cors`, before the auth guard) answers a known client
  below its minimum with `426 { error, client, version, min_version }` on every route but `/health`. No header, an
  unknown kind or an unreadable version is served as before (the SPA, browsers, older clients). Each kind and version
  served is logged once per process.
- **The server publishes** `api` (`API_VERSION`) and `min_client` (`MIN_CLIENT_VERSIONS`) in `/health`, which answers
  even a refused client, so it can say why; `/api/settings` carries `api` beside `capabilities`.
- **A new feature is announced in `capabilities`**, never by raising `api`. `API_VERSION` is raised only for a breaking
  change: a route removed, a field renamed, a meaning changed.
- **Raise `MIN_CLIENT_VERSIONS` only for a breaking change**, and keep the previous API working for a release: the
  Chrome Web Store can hold an extension's update back for days.

## Key invariants

- **Never commit `server/.env`**: it holds a real DeepL API key. Stage specific files, never `git add -A`.
- **Drizzle migrations are committed and embedded**: change `src/db/schema.ts`, then `bun run db:generate` (it re-embeds). Never edit or delete existing migration files.
- **`server/data/` is gitignored**: models, the SQLite database, page folders and logs are runtime-only.
- **A compiled binary resolves nothing from disk**: everything comes from its virtual filesystem, so anything that
  requires a package *by name at runtime* fails there — sharp's ESM build (hence `src/lib/sharp.ts` and its `.cjs`
  shim) and pino's transports (hence the compiled branch in `src/lib/logger.ts`). Native `.node` addons are embedded
  by bundling, but the shared libraries they dlopen are not, so `bun run build` copies those into `dist/lib/` and
  `src/boot.ts` — the binary's entry — loads them before the server's imports run (`src/lib/native-libs.ts`).
- **The executable is compiled ahead of time and trimmed** (`build.ts`: `aot` for this machine, `trim` for every
  target). With any plugin in the build, Bun loses its own loader for `with { type: "text" }` imports, and under `aot`
  each became its file's path: the migrations would have run `/$bunfs/root/0009_….sql` as SQL. The `textImports` plugin,
  listed before Tailwind, keeps them text; checked by building without it. `--doctor` passing proves the native
  libraries load, not that the database migrates.
- **The server's Bun is pinned in three places, and they move together**: `bun-version` in the workflows runs
  `bun test`, while the exact `bun` devDependency in `server/package.json` is what `bun run` puts first on PATH — so it
  is the Bun that type-checks, runs `bun run dev`, and is embedded in the compiled binary. CI fails when those two
  differ. The third, `BUN_VERSION` in `server/Dockerfile`, only runs the image's `bun install`; keep it level anyway.
- **Don't run the server**: the user runs it. Test in-process with `app.handle()` and a scratch `DATABASE_URL`; never delete anything under `data/` that a test didn't create.
- **A test that pins behaviour should be checked by breaking the behaviour**: remove the fix, watch the test fail,
  put it back. Several times now a test has passed for the wrong reason and only this caught it — including one
  that exercised `MigrationManager.runMigrations` and so proved nothing about the foreign-key pragma, because
  SQLite defaults foreign keys *off* and only `init()` turns them on.
- **A release is the tag `server-vX.Y.Z`**, and only that (docs/SERVER.md → Releasing): it publishes the Linux x64 archive to
  a GitHub release and `deckyfx/manga-reader:X.Y.Z` + `:latest` to Docker Hub (secrets `DOCKERHUB_USERNAME`,
  `DOCKERHUB_TOKEN`). The tag is the version: both are built with it (`build.ts --version`, the Dockerfile's
  `SERVER_VERSION`), read through `src/lib/server-version.ts`, so package.json's `version` isn't what a release says.
  Never push an image or a tag by hand.
- **`desktop/bin/`, `desktop/obj/`, `*/publish/`** are gitignored build output.
