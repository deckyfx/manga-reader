# Plan: the January 2027 batch

Sixteen requests (two since dropped), sorted from the most trivial to the hardest. Each says what is wrong today (with where), what to do,
and what is still open. Paths are under `server/` unless they say otherwise. The PR split and the open questions are at
the end.

---

## 1. Manage: the whole series card opens the series — trivial

**Today.** `client/components/SeriesListView.tsx` draws all three layouts (`ListRow` :206, `GridCard` :224,
`CoverTile` :240) as a plain `<li>`; only the cover (:112) and the title (:124) are links. The card also holds things
that must stay clickable: the "+N" tags `<details>` (:185) and Manage's Edit / Read / Delete (`ManagePage.tsx:115-143`).
A link can't hold a button, so the card can't simply be wrapped in one.

**Do.** A stretched link:
- The `<li>` gets `relative` and the title link gets `after:absolute after:inset-0`, so a click anywhere on the card
  opens the series.
- Tags and actions get `relative z-10`, so they stay clickable above the link.
- A hover border on all three layouts, so the card looks clickable.

The Read page uses the same component and gets the same fix; its tag chips stay filter buttons above the link.

## 2. "Run all pages" keeps the workspace page up to date — trivial

**Today.** `client/pages/StudioWorkspacePage.tsx` polls the run (`["workspace-run", id]`, :106-111). The page grid comes
from `["workspace", id]` (:105), which is refetched only when the run starts and when it ends (:113-133). Pages are
queued one at a time as their turn comes (`page-batch.ts:166-213`), so nothing refetches in between.

**Do.**
- Refetch `["workspace", id]` whenever the polled run's `currentPageId` / `done` / `failed` change. Each page's badge
  and thumbnail then update as it finishes.
- The editor's page strip shares the key (`StudioPageEditor.tsx:310-315`), so it is fixed too.

## 3. Studio "In chapters" lists everything as "Loose pages" — easy

**Today.** The heading `Loose pages` (`client/pages/StudioPagesPage.tsx:200-202`) is hard-coded, and shown whenever there
are workspaces, whatever the tab. The scopes also disagree on the server (`PageStore.listFiltered`,
`page-store.ts:325-343`):
- Inbox and All leave workspace pages out.
- "In chapters" (`chapterId IS NOT NULL`) keeps them.

So a workspace filed into a chapter shows all its pages as loose, and so does a chapter page whose draft is being
worked on in a workspace.

**Do.**
- "In chapters" groups pages by chapter (series · chapter), each group foldable like item 7.
- A page that is in a workspace, or whose draft is, gets a chip linking to that workspace. A chapter original's
  workspace needs a join on `pages.origin_page_id`; everything else is already in the summary
  (`page-summary.ts:76-79`).
- The "Loose pages" heading shows only under Inbox and All.

## 4. A shortcut to change a bubble's orientation — easy

**Which keys.** The letter shortcuts suggested don't work:

| Key | What it already does |
|---|---|
| Ctrl+V | Paste |
| Ctrl+A | Select all |
| Ctrl+H | The browser's history |
| Ctrl+T | A new tab. Chrome never gives this one to a page, so it can't be caught at all. |
| V, H, S without Ctrl | Canvas tools (`useCanvasShortcuts.ts:61-81`) |

**Chosen: Ctrl+← / Ctrl+→**, rotating; on a Mac it is ⌘, like the other editor shortcuts:
- It cycles the selected bubble's orientation: Auto → Horizontal → Sideways → Stacked → Auto, and the other way round.
- A short notice shows the orientation chosen.
- It does nothing while a text box has focus, so moving by word in text still works.
- It changes the bubble's own style, the same change the style form makes, so undo, burn staleness and the preview
  follow as usual.
- The editor's shortcut list and tooltips name it.

## 5. Add pages: a searchable series picker — easy

**Today.** `client/components/SeriesSelect.tsx` is a native `<select>` of every series (:88-97), with "+ New" beside it.
It never uses the server's `q` search (`read/index.ts:454`). There is no combobox anywhere in the client.

**Do.** A `SeriesCombobox` that replaces `SeriesChoice`, so its three users (Add pages, the workspace page, the Studio
pages page) all get it:
- Type to filter the series list.
- Move through the list with the arrow keys and pick with Enter.
- "No series" and "Create '…'" entries; the second replaces the separate "+ New" form.
- It follows the ARIA combobox pattern.
- The list opens in the top layer, so the dialog's scrolling body doesn't clip it.
- Escape closes the list, not the dialog (`data-closes-on-escape`, as now).

## 6. Read: chapters as a list by volume, in "Chapters" and "Reviews" tabs — easy

**Today.** `client/pages/SeriesPage.tsx` groups chapters by volume (:95-110), but as a grid of cards (`ChapterList`,
:133-185) whose titles are cut short (`truncate`, :156). Reviews sit under everything (:116). The only tabs in the client
are local to `ManageSeriesPage.tsx:431-502` (ARIA tablist, arrow keys, `?tab=` in the address).

**Do.**
- Move `SeriesTabs` into a shared `Tabs` component. Manage keeps using it, and items 8 and 12 use it too.
- The series page gets two tabs, **Chapters** and **Reviews** (with the review count). The tab is kept in the address,
  so Back and a shared link land on it.
- Chapters: each volume is a collapsible section ("Volume N · title — 12 chapters"), and chapters with no volume come
  last under "No volume".
- Each chapter is one row: its number, the whole title (wrapping, never cut), the page count, the "page N" resume mark
  and the read toggle.
- Long series: every volume is folded except the one you are reading. "Expand all" and "Collapse all" sit at the top.

## 7. Workspaces grouped by series, folded and unfolded — easy to medium

**Today.** The Studio's workspace list is flat, newest first (`StudioPagesPage.tsx:152-198`). A workspace already knows
its series (`workspaces.series_id`, or its chapter's, `WorkspaceStore.seriesFor`).

**Do.** No schema change:
- The list is grouped by series, each series a section that folds.
- The heading shows the series' title, how many workspaces it has, how many are running and when it was last worked
  on, with links to its notes and its Manage page.
- Sections are ordered by latest activity; "No series" comes last.
- Tidying up:
  - Each section folds and unfolds by itself.
  - "Collapse all" and "Expand all" act on every section.
  - What you folded is remembered per account in this browser, so the view stays tidy the next time.
  - A section with a running page unfolds by itself, so progress isn't hidden.
- A "Newest first" switch keeps the flat list for whoever wants it.

## 7b. From testing PR A (added 2027-01-02, done in PR B)

- **Japanese lettered as squares** (e.g. a bubble whose English is still Japanese). By design a character no font draws
  is its empty box, so that it is noticed; Anime Ace and both fallbacks (Dela Gothic's symbols, Comic Neue Bold's
  punctuation) cover Latin only. **Done:** Noto Sans JP Bold, cut down by `bun run fonts:subset` (with the
  `subset-font` dev dependency) to kana, the jōyō and JIS first-level kanji (981 kB), is bundled as a fallback for
  kana and kanji only.
- **← / → turn to the previous / next page** in the editor (the workspace's or chapter's order, as the page strip),
  not while typing, and distinct from Ctrl/⌘ + ← / → (orientation).
- **Tab / Shift+Tab select the next / previous bubble**, in reading order, only while a bubble is selected and the focus
  isn't in a field or on a button (Tab is how the keyboard moves between controls otherwise).
- **The Lettering panel keeps where it was put**: its pinned position saved in this browser and used on every page,
  rather than reset on each.

## 8. "File into chapter": a bigger dialog, in tabs, that copes with hundreds of chapters — medium (done in PR B)

**Today.** `client/components/ChapterPicker.tsx` works in two steps: pick a series (or make one, :191-243), then pick a
chapter or make one. Volumes are ignored: chapters are flattened into one list (:135), and a new chapter is made with no
volume (:121-125).

**Do.** The dialog is enlarged (about 5xl wide, 85% of the window's height). After the series is chosen, step 2 has two
tabs:
- **Existing chapter**, for filing into a chapter that is already there:
  - Volumes are listed down the left, each with its chapter count and "No volume" last.
  - The chapters of the volume picked are listed on the right, one row each: number, title, page count.
  - A search box above both finds a chapter by number or title across every volume, so chapter 312 is one word away.
  - It opens on the volume of the latest chapter.
  - Hundreds of rows are fine for a list (`content-visibility` keeps rows off screen cheap), so nothing is paged.
- **New chapter / volume**:
  - A volume picker: the series' volumes, "No volume", or "New volume", which asks for its number and title on the
    spot.
  - The chapter's number defaults to one past the series' last.
  - Its title.
  - `POST /manage/api/volumes` will return the new `volume_id` (it returns only the series today), so what is made is
    picked.

Step 1's search box gets a "Create '…'" entry like item 5, so making a series is where you're already typing. (It can
already make one, through the "New series" form, but that's easy to miss.)

## 9. ~~The per-bubble Translate button and the glossary~~ — dropped

It was the redraw bug (item 12): after the text was changed in the right panel, the page kept drawing the old, wrong
translation until it was clicked, so it looked as if the glossary had been ignored. The button goes through the same
translate path as a page run, with the same engine and the same glossary.

## 10. A page run no longer blocks other pages — medium (done in PR B)

**Today.** One lane serialises all heavy work (`runExclusive`, `queue/page-queue.ts:22-40`). A page run holds it for the
**whole run**, translation included (`page-jobs.ts:198`). So a burn, a text placement or a re-clean on *any* page waits
for page B's run to finish, which is the case that makes no sense.

**What it should do** (as you put it):
- **Same page: wait.** A burn of page A waits for page A's run to finish. The per-page lock (`withPageLock`) does this
  already, and it stays.
- **Runs: one at a time.** A run of page A waits for page C's run. The run lane stays FIFO for whole-page runs.
- **Other pages: don't wait for a run.** A burn, placement, re-clean, ink refresh or single-stage run on chosen blocks
  takes its page's lock only, never the run lane.

**Why that's safe.**
- The lane existed to keep two heavy model calls from running at once (memory).
- Model calls already go one at a time through the inference queue (`inference-queue.ts`). A re-clean on page B
  therefore waits for one model call of B's run at most, not the whole run, and memory still holds one call's work at
  a time.
- First, check that every model call (detection included) goes through that queue, and route any that doesn't; the
  lane was hiding it.
- Publish doesn't take the lane now, so once its burn is done it doesn't wait.

**Tests.**
- A burn on page B finishes while page A's run waits on a slow stub.
- A burn on page A waits for A's run.
- Runs stay FIFO.
- Two model calls never overlap.

## 11. Horizontal lettering in narrow boxes — medium to hard

**Today.** Auto already turns a tall, narrow box to stacked, so this is for boxes lettered horizontally (chosen, or auto
staying horizontal). Lines are broken and scored in `shared/line-breaks.ts`, and rows follow the bubble's shape
(`text-rows.ts`).

**Do.**
- **One word per line is a good answer in a narrow box**, not a last resort. It's preferred over shrinking the text,
  as long as the words fit at a readable size.
- **Better hyphenation:**
  - Only words of seven letters or more are hyphenated, with at least three letters on each side.
  - Breaks at an existing hyphen, slash or dash come first.
  - Names (capitalised mid-sentence), words joined by markup and the last word of a block are never hyphenated.
  - A hyphen costs more than a plain break, so it's used only when it saves real size.
- **No single-letter lines, and no very short last line** unless that is the only line.
- Measured before and after on the regression pages' narrow bubbles, since this changes lines on pages already burned.
  A page changes only when it is burned again.

## 12. The Studio's block panel: read-only rows, one block window in tabs — medium to hard (done in PR C)

**Today.** The right panel draws a full typeset form for every bubble, which clutters it. It also has a bug: a change
made there, to the text or to the style, isn't drawn on the page until the page is clicked, so the old lettering stays
on screen (this is what looked like item 9).

**Do.**
- **The panel becomes a list of read-only rows**, one per bubble, showing:
  - its number and the Japanese and English (two lines each);
  - its orientation and style as small chips;
  - markers for excluded, edited by a person, confirmed, and has a check.
- **Clicking a row, or double-clicking a bubble on the canvas (or Enter with one selected), opens the block window.**
  - It is a small floating window, not a modal (about 440 px wide, at most 80% of the window's height). The page stays
    visible and can still be clicked, and nothing is dimmed.
  - It opens beside the bubble, on the side with more room, and can be dragged; where you left it is remembered.
  - Clicking another bubble on the canvas switches the window to that bubble. Previous / Next (Alt+↑ / Alt+↓) walk
    through them too.
- **Its preview is the page itself.** The window has no preview of its own. Edits are drawn on the canvas as you type,
  by the same typesetter the burn uses, so what you see is what burns and there is nothing else to keep matching.
- **It is grouped in tabs** (item 6's `Tabs`), remembering the tab last used:
  - **Text:** the Japanese and English editors, add to glossary.
  - **Lettering:** the one typeset form (style, orientation, size, line height, offset, box).
  - **Actions:** read again, translate again, explain, clean again, include or exclude, delete.
  - **Checks:** the bubble's checks, with dismiss.
- Saving works as it does on the canvas now.
- **One source of truth, and it isn't the window.** A bubble's text and style live in one place, the page's block data on
  the client (the page query's cache and the canvas store it feeds, backed by the server). Everything reads from it,
  and the window only writes to it:
  - The window edits that shared state directly, with its unsaved text as a draft in it, so the canvas and the panel's
    row show it as you type. The row marks it unsaved until it is saved.
  - Saving is the existing block PATCH, as now. The answer replaces the shared state, so what every view shows is what
    was stored.
  - A change made elsewhere (a run finishing, translate again, the chapter script page, another tab) lands in the same
    state, so an open window shows it. If the window holds unsaved text for that bubble meanwhile, its save names the
    block's `rev`, and a 409 says the bubble moved on, offering to keep either version, as the script page does. A
    person's edit never silently overwrites a run's result, nor the other way round.
  - Tests: an edit in the window shows in the row and on the canvas before saving; a saved edit survives a refetch;
    a run changing the bubble while the window is open updates it; a stale save is refused with the choice.
- **The redraw bug isn't fixed in the old form, which goes.** Its cause is fixed instead, because the window's edits go
  down the same path to the canvas and would hit it too. It is most likely that the canvas redraws a bubble's lettering
  when the selection changes rather than when its data does. The test is that a text or style change made from outside
  the canvas redraws the bubble at once.
- Editing many bubbles' text in a row still has the chapter script page.

## 13. Lettering: measured ink so text isn't clipped — hard

**Today.** All fitting in `shared/typeset.ts` uses advance widths, never what is drawn:
- Faux italic is a shear applied when drawing (`run-look.ts:11-12`, 0.21), so its tops overhang to the right by about a
  fifth of the cap height. Real italic's overhang is ignored too.
- The horizontal fit checks a line's advance against the box, and places it vertically by cap height alone
  (`compact`, :1004-1005), ignoring ascenders, descenders and accents.
- Stacked columns are as wide as the widest advance, and rows as tall as the size (:1038-1059).
- Ink is measured only after layout, to size the burn's patch (`paths()`, :1356-1403). The patch never clips the
  letters, but the box can.

**Do.**
- Measure the ink of each run, slant included. `extentOf` exists for accents (`lettering-face.ts:167-172`), and
  `RunLook` knows the slant.
- Use it in three places, with the stroke as a margin:
  - the line-width check;
  - vertical placement (ascenders and descenders);
  - stacked column width and row height.
- Lines still *break* on advances, so existing pages keep their lines; only the fit changes.
- Tests for faux italic, real italic, accented capitals, descenders in stacked, and a stroke.
- A before/after burn of the regression pages.
- Done after item 11, since both change how lines fit.

## 14. ~~A glossary for DeepL~~ — dropped: DeepL takes no glossary (clean-up and notices done in PR C)

**Why.** The language model is the engine in use, and it already gets the series glossary, the server glossary and the
dictionary notes. DeepL is rarely used. Its glossaries match words literally, with no forms or other spellings, so the
related maybes can't go. One per series would have to be rebuilt and re-uploaded on every change. That is real upkeep
for an engine hardly used.

**Clean up** what still promises a DeepL glossary:
- `server/client/pages/settings/GlossarySection.tsx:129` says "DeepL doesn't use this glossary yet". It becomes "Only
  the language model uses this glossary; DeepL, Sugoi and the built-in model don't."
- `CLAUDE.md:168` ("its fixed renderings belong in a DeepL glossary") and `:204` ("syncing it to a DeepL glossary is
  still to do") are reworded to the decision: DeepL takes no glossary.
- `docs/PLAN_translation_quality.md:172` ("The glossary also serves DeepL, through its own glossary feature") is marked
  dropped, with the reason.
- `TODO.txt:40` ("DeepL glossary sync…") is ticked off as dropped. It is your local, untracked file, so this is a
  local edit, not part of the PR.

**Say it properly wherever the glossary is set up or used** (in PR C, with the block window). Each place knows the
engine in use, from `/api/settings`:
- **Settings → Translation**, under DeepL (and under Sugoi and the built-in model), says it uses no glossary, series
  notes or dictionary notes. DeepL still gets the page's surrounding lines as `context`, as now. With `auto`, the same
  note stands beside each engine it may pick.
- **Settings → Glossary** and the **series notes** editor (the Manage page and the workspace's side panel): when the
  engine in use isn't the language model, a notice at the top says "Your translator is DeepL: this glossary isn't used
  until the language model is chosen", with a link to Settings → Translation. Nothing is hidden or disabled, since the
  glossary is kept for when the language model is used.
- **The block window's Text tab:** the same notice beside "Add to glossary" when the engine takes none.
- **Settings → Dictionary** already says DeepL doesn't get the notes (`DictionarySection.tsx:70`). It is checked to
  read the same as the rest.

**If DeepL ever becomes the main engine**, this is where to start again (the first sketch, unchecked):

**Do.**
- One DeepL glossary per series (JA → EN), from the server glossary plus that series' glossary, series entries winning.
  One more for pages with no series, from the server glossary alone.
- A glossary changes by being made anew and the old one deleted, tracked by a fingerprint of its entries. Nothing is
  uploaded while nothing changed.
- `glossary_id` goes with every DeepL request, for pages and single texts. A glossary that's gone is made again once;
  after that, the request goes without it, with a warning.
- Settings → Translation shows each glossary's state, with "Sync now".
- DeepL matches literally, so the related maybes can't go, nor entries whose English has markup.
- First, a spike against DeepL's documentation:
  - JA → EN glossary support;
  - the v2 or v3 glossary endpoints;
  - the limits;
  - whether `context` and a glossary go together.
- Live DeepL calls are approved for this (your key, which has credit to spare).

## 15. Less blinking in the Studio — hard (done in PR C, but the recording check in step 6 is still owed)

**Found**, in order of how much each shows:
1. **Every action reloads the page image.** Its version is `${page.updated_at}-${revision}-…`
   (`StudioPageEditor.tsx:664`), and nearly every write bumps `pages.updated_at`, block saves and lock included. The
   canvas downloads the whole PNG again and swaps it in (`PageCanvas.tsx:1240-1271`).
2. **Compare view** remembers failed images by address. A new version makes a stage that doesn't exist yet look present
   again: a broken image shows, the split moves, then it hides again (`views.tsx:233-247`; `ProcessingView` :54-55).
3. **A busy page replaces the canvas with the processing view** (`StudioPageEditor.tsx:1052-1056`). A rerun, or a
   workspace run reaching this page, unmounts the canvas; it remounts, fits again, and reloads its mask and retouch
   layers.
4. **List thumbnails** are versioned by `updated_at` too (`StudioPageCard.tsx:50`, the workspace cover at
   `StudioPagesPage.tsx:166`).
5. Smaller: checks and "Saving…" spinners flicker on every save.

**Do.**
1. Version each image by the stage that writes it: that stage's `updated_at`, plus the layers' nonce (`IMAGE_STAGE`,
   :83-89). A block save then changes no image address, and a burn changes only the result's.
   *Changed in review:* a stage's row can't say when its file changed (a stage rewritten and then gone stale between
   two polls kept its old stamp, and an area re-cleaned in one editor reloaded in no other), so every image but the
   result is versioned by its file: the page detail's `image_versions`, each file's mtime in ms and size
   (`src/plugins/studio/image-versions.ts`). The result keeps `result_seq`, and the nonce is gone.
2. Compare view keys failures by stage and version, and swaps an image only once the new one has loaded.
3. The canvas stays mounted while busy, with the processing state as an overlay, read-only until done.
4. Thumbnails are versioned by the render stage, not `updated_at`.
5. Spinners appear only after about 300 ms, so fast saves show none.
6. Checked by recording the editor through each action before and after (headless Chrome against your dev server,
   frames compared), since "blinks less" otherwise has no test.

## 15b. From testing PR B (added 2027-01-02, done in PR C)

- **A page stuck on a looping read.** The reader wrote one character dozens of times (a bubble ending in 66 グ). The
  language model copied the key, looped until it ran out of tokens, and its cut-off JSON lost the whole page. Four
  fixes:
  - **Reader-loop guard** (`shared/reader-loops.ts`): a run of 10 or more of one letter, or 20 or more of a mark that
    lettering stretches (ー ！ ・ …), is cut to three before it goes to any engine. Pages, single bubbles, `/ocr` and
    `/translate` are all covered, context lines too. The block keeps the text as read, and a new `reader_loop` check
    flags it.
  - **Split retry:** a cut-off or unparseable answer is asked again in halves, down to single lines. The lines that
    came back are kept (`PartialTranslation`), the stage fails naming only the missing ones, and a new run asks for
    those alone.
  - **Raw answers logged:** every rejected answer is logged with why it stopped and its first 400 characters, and so is
    an unusable Sugoi or DeepL answer.
  - **Stop:** a Stop button on a running page (`POST /studio/api/pages/:id/stop`) and Stop all on a workspace run
    (`POST /studio/api/workspaces/:id/run/stop`). A remote request is dropped at once, and Ollama stops generating. A
    model on this machine finishes its call, and the run stops before the next stage. A run that hasn't started leaves
    the page as it was.
- **Capitals couldn't be switched off.** Anime Ace has no lower case: its lower-case letters are drawn as capitals.
  - Comic Neue now comes with the server (all four faces, from google/fonts), listed under "Built in" beside the fonts
    folder's.
  - The capitals switch is disabled while Anime Ace is the font, with an (i) saying why.
- Not covered: re-translating one bubble from the editor isn't a page run, so it can't be stopped.

## 16. Series metadata from MangaUpdates (Baka-Updates) and MangaDex — hardest

**Their APIs, not scraping.**
- MangaUpdates has a public v1 API (`api.mangaupdates.com/v1`: search is `POST /series/search`, a series is
  `GET /series/{id}`).
- So does MangaDex (`api.mangadex.org`: `GET /manga?title=…`, covers through `cover_art`).
- An API is stable where page markup isn't, and it is the route their terms allow.
- Verified so far:
  - MangaDex documents that it rate-limits.
  - The about-5-a-second figure and a credit requirement come from third-party pages.
  - Nothing official about MangaUpdates' schema or limits has been found yet.

So a spike against both official documents comes first.

**What each gives.**

| Source | What it gives |
|---|---|
| MangaUpdates | Titles and associated names, authors and artists, genres and categories, year, status, type, description, a cover |
| MangaDex | Titles in several languages, alternative titles, authors and artists, tags, year, status, description, content rating, covers per volume |

**Schema (one migration).**
- `series` gets `alt_titles_json`, `year`, `artist` (beside `author`) and `original_language`.
- A `series_links` table holds the series, the source, the source's id and address, and when it was last read. One row
  per source, so a series can be linked to both and refreshed later.
- Genres become tags in `series_tags`.

**Flow (Manage → series → "Scrape with…"), after Stash's.**
1. Pick the source: **MangaDex** or **MangaUpdates**. Search by the series' title (editable). Results show the cover,
   titles, year and authors, so the right one is picked by eye. A series already linked to that source skips the
   search and fetches its entry directly.
2. **A two-column form: left what the source has, right what is stored.** One row per field (title, alternative
   titles, synopsis, author, artist, year, status, tags, cover).
   - Each row has a control to take the left value into the right. "Take all" takes every field.
   - The right column stays editable, so a taken value can be corrected before saving.
   - Lists (alternative titles, tags) can be merged as well as replaced.
   - Covers: the source's covers are offered as additions to the gallery, never replacing the pinned one unless
     chosen.
   - Nothing changes until Save.
3. Save writes the right column through `PUT /manage/api/series/:id` and downloads the chosen covers through the safe
   image fetch (`image-fetch.ts`) into `series_covers`. It records the link to that source.
4. **Scrape again with the other source:** the right column now holds what was saved, so some fields can come from
   MangaDex and others from MangaUpdates, one pass each.

The same lookup can prefill the form wherever a series is made (SeriesForm, the filing dialog, Add pages' "Create '…'").

**Server.**
- `services/metadata/`: one fetcher per source behind `search(title)` / `get(id)`, both returning `SeriesMetadata`.
- `withRetry` with 429 / `Retry-After` honoured, and spacing per source.
- Results cached for a day.
- An honest `User-Agent` (the app and its version, nothing personal).
- Admin in a browser only.
- Adult results are shown only to accounts that may see adult series.
- Each source is credited if its policy asks.

**Tests.**
- Recorded answers from each API (no live calls in CI).
- The mapping.
- The review merge (untouched fields stay).
- A 429 retried.

---

## 17. CharSpot as the reader, and removing readers' files (added 2027-01-02, done in PR D)

**Why.** Hayai v2.7 looped on long passages (the 66 グ page) and dropped lines. CharSpot v2-base
(`muscgab/manga-ocr-charspot-v2-base`, Apache-2.0, 47M parameters, ONNX published) finds and classifies each character
and orders them, with no text decoder, so it can't loop.

**Trial** on 1,079 crops of the user's pages (the pipeline's own `crops/`), read by both through `ocr:compare`:
- The readings were the same on 642; 291 more differed only in punctuation style (CharSpot writes `!?` half-width).
- Of the 146 real disagreements, judged by eye against the crop: CharSpot right 91, Hayai 33, both wrong 12, style 8,
  unclear 2.
  - By kind: narration and titles 69 / 14, dialogue 19 / 4, code 1 / 11, SFX 2 / 0, art with no lettering 0 / 4.
  - CharSpot also won on horizontal text (67 / 26), despite its card's warning.
- Hayai's failures: loops and dropped lines on long passages, パ read as バ, kanji slips in handwritten fonts, `\` as V.
- CharSpot's failures: Latin letters dropped (if → f, IDE → DE, `<script>` → `<scipt>`), code punctuation, 先 → 失,
  invented kanji on bare art.
- Speed: 29 ms a crop against 95 ms (median, CPU). Caveat: the sample is mostly one series, heavy on notes and code.

**Done.**
- CharSpot is a fourth reader, a port of its author's preprocessing held to their Python byte for byte.
- It is the default (`DEFAULT_OCR_ENGINE`); a server whose Settings name a reader keeps it, and one on the default
  downloads CharSpot (~193 MB) at its next start.
- Settings → Models lists each reader's files on disk, with **Remove files** for a reader not in use.

**Considered and dropped:** Hayai re-reading blocks that are mostly Latin or code. The best rule found (30% of the
reading Latin or code) fixed 18 crops for 6 made worse, about 1%, at the cost of a second model, a setting and special
cases; the language model mostly puts such words right anyway, and a person fixes the rest. A per-block "Read again
with…" would be the simpler tool if code pages keep coming.

## PRs

CodeRabbit reviews one PR an hour, so these are cut to go one after another:

| PR | Items | Notes |
|---|---|---|
| A (#71, merged 2027-01-02) | 1, 2, 3, 4 | Quick fixes to the lists and the orientation shortcut, and what testing it found (braces, size keys, selection actions, the status strip, the glossary-aware retranslation). |
| B (#72, merged 2027-01-02) | 5, 6, 7, 7b, 8, 10 | Combobox, shared tabs, the reader's chapters, workspaces by series; Japanese lettering, page and bubble keys, the panel's place; Ollama; SFX → text; the filing dialog; page runs stop blocking other pages. |
| C (#73, in review) | 12, 14, 15, 15b | The block panel and block window (with the redraw fix); the DeepL glossary clean-up and notices; less blinking; the reader-loop guard, split retry and Stop; Comic Neue built in. |
| D (in review after C) | 17 | CharSpot as the default reader, and removing readers' files. |
| E | 11, 13 | Lettering fit: narrow boxes, then measured ink. Regression burns before and after. |
| F | 16 | Metadata: spike, then the migration, fetchers and the two-column form. |

Only F needs a migration. Its number is taken when it is written, never reserved.

## Decided

- Orientation shortcut: Ctrl+← / Ctrl+→ (⌘ on a Mac), rotating.
- Workspaces: grouped by series, foldable, no folders table.
- The block window: small and floating, no preview of its own, in tabs.
- Metadata: both sources, scraped one at a time into a two-column form (after Stash).
- DeepL: no glossary support; the promises of one are cleaned up, and Settings, the glossary editors and the block
  window say so (item 14).
- The glossary bubble (9): dropped; it was item 12's redraw bug.
- OCR: CharSpot is the default reader; Hayai, Baberu and Manga-OCR stay as choices. No automatic second reader.
