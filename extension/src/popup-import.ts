/**
 * The popup's chapter import panel: what the extractor found on this page, what to do with it, and how far the
 * import has got.
 *
 * Everything the page supplied — titles, image addresses — is put on screen with `textContent`, never as markup: it
 * comes from whatever site the user happens to be on.
 */
import { findWorkspaceBySource, type WorkspaceRef } from "./api";
import { ensureContentScript } from "./inject";
import type { ChapterExtractResult, SeriesExtractResult } from "./chapter-extract";
import type { SeriesInfo } from "../../server/src/shared/providers/series-info";
import { MAX_SERIES_TAGS, splitTags, tagProblem } from "../../server/src/shared/tags";
import { loadServerAccess } from "./settings-store";
import type { ExtractProgressMsg, ImportRequest } from "./types";

/** The background worker's answer to `import-status`. */
interface ImportStatusReply {
  job: {
    workspaceId: number;
    workspaceName: string;
    pages: { index: number; url: string; state: string; reason?: string }[];
    finishedAt?: number;
    error?: string;
    /** The server refused to start translating them (426): the pages are in, the run isn't. */
    runRefused?: string;
    /** A gallery: its pages are read by the tab, which therefore has to stay open. */
    resolves?: boolean;
  } | null;
  done: number;
  failed: number;
  total: number;
  running: boolean;
}

const POLL_MS = 900;

let pollTimer: number | undefined;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function body(): HTMLElement {
  const node = document.getElementById("import-body");
  if (!node) throw new Error("the popup is missing its import panel");
  return node;
}

function show(...nodes: Node[]): void {
  const panel = body();
  panel.replaceChildren(...nodes);
}

function message(text: string, tone: "muted" | "error" = "muted"): void {
  show(el("p", tone === "error" ? "error" : "muted", text));
}

/** One image of a gallery: says so, and takes this tab to the gallery when its address is known. */
function showPageView(text: string, gallery: string | null, importable: boolean, tabId: number): void {
  if (!importable) {
    show(el("p", "muted", text), el("p", "muted", "Importing from this site isn't supported yet."));
    return;
  }
  if (!gallery) {
    show(el("p", "muted", text), el("p", "muted", "Open the gallery's own page to import it."));
    return;
  }
  const go = el("button", "menu-btn primary", "Open the gallery");
  go.addEventListener("click", () => {
    void chrome.tabs.update(tabId, { url: gallery }).then(() => window.close());
  });
  show(el("p", "muted", text), el("p", "muted", "Import it from the gallery's own page."), go);
}

const send = <T>(msg: unknown): Promise<T> => chrome.runtime.sendMessage(msg) as Promise<T>;

/** The tab the user is looking at, when it is a page a content script can read. */
async function activeTab(): Promise<chrome.tabs.Tab | null> {
  // Opened in its own window from the context menu, the panel is told which tab to read: "the active tab" in that
  // window would be the panel itself
  const pointed = Number(new URL(location.href).searchParams.get("tab"));
  const tab = Number.isInteger(pointed) && pointed > 0
    ? await chrome.tabs.get(pointed).catch(() => undefined)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) return null;
  return tab;
}

// ── Progress ─────────────────────────────────────────────────────────────────

async function renderProgress(status: ImportStatusReply): Promise<void> {
  const { job } = status;
  if (!job) return;
  const finished = job.finishedAt !== undefined;

  const nodes: Node[] = [
    el("p", "import-name", job.workspaceName),
    el("p", "muted", finished
      ? `${status.done} of ${status.total} page${status.total === 1 ? "" : "s"} imported${status.failed > 0 ? `, ${status.failed} failed` : ""}`
      : `Importing ${status.done + status.failed} of ${status.total}…`),
  ];

  if (job.error) nodes.push(el("p", "error", job.error));
  if (job.runRefused) {
    nodes.push(el("p", "error", `The pages were uploaded, but translating them wasn't started: ${job.runRefused}`));
  }
  // The popup can close now — the pages are read by the gallery tab, so that is what has to stay
  if (job.resolves && !finished && !job.error) {
    nodes.push(el("p", "muted", "Keep the gallery tab open until every page is read. This popup can close."));
  }
  // Stopped rather than finished: the pages already downloaded are still waiting, so offer to carry on
  if (job.error && !finished) {
    const again = el("button", "menu-btn", "Try again");
    again.addEventListener("click", () => {
      void send({ type: "retry-import" }).then(() => pollProgress());
    });
    nodes.push(again);
  }
  // Only the first few reasons: a chapter whose CDN is refusing everything would otherwise fill the popup
  for (const page of job.pages.filter((candidate) => candidate.state === "failed").slice(0, 3)) {
    nodes.push(el("p", "error", `Page ${page.index + 1}: ${page.reason ?? "failed"}`));
  }

  const { serverUrl } = await loadServerAccess();
  if (serverUrl) {
    const open = el("a", "menu-btn", "Open the workspace") as HTMLAnchorElement;
    open.href = `${serverUrl}/studio/w/${job.workspaceId}`;
    open.target = "_blank";
    open.rel = "noreferrer";
    nodes.push(open);
  }

  if (finished) {
    const done = el("button", "menu-btn", "Done");
    done.addEventListener("click", () => {
      void send({ type: "clear-import" }).then(() => void start());
    });
    nodes.push(done);
  }

  show(...nodes);
}

/** Follows a running import until it ends; the popup may be closed at any point, which stops nothing. */
function pollProgress(): void {
  window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    void send<ImportStatusReply>({ type: "import-status" }).then((status) => {
      if (!status?.job) {
        window.clearInterval(pollTimer);
        void start();
        return;
      }
      void renderProgress(status);
      if (status.job.finishedAt !== undefined) window.clearInterval(pollTimer);
    });
  }, POLL_MS);
}

// ── New series from this page ────────────────────────────────────────────────

/** The button, when this page says enough about itself to start a series from. */
async function seriesButton(tabId: number): Promise<HTMLElement | null> {
  // Self-contained on purpose: relying on the caller to have injected first is how this read broke before
  try {
    await ensureContentScript(tabId);
  } catch {
    return null;
  }
  let read: SeriesExtractResult | undefined;
  try {
    read = await chrome.tabs.sendMessage(tabId, { type: "extract-series" }) as SeriesExtractResult | undefined;
  } catch {
    // No answer is no button, not an error: this is an offer, and the chapter read beside it still stands
    return null;
  }
  if (!read?.ok) return null;
  const button = el("button", "menu-btn", "New series from this page");
  button.addEventListener("click", () => renderSeries(read.info));
  return button;
}

/**
 * What the page said, for the user to correct before it becomes a series. Everything here came off somebody else's
 * page, so it goes on screen as text and into inputs — never as markup.
 */
function renderSeries(info: SeriesInfo): void {
  const title = el("input", "import-input") as HTMLInputElement;
  title.value = info.title;
  title.maxLength = 200;
  title.setAttribute("aria-label", "Series title");

  const synopsis = el("textarea", "import-input") as HTMLTextAreaElement;
  synopsis.value = info.synopsis ?? "";
  synopsis.rows = 4;
  synopsis.maxLength = 4000;
  synopsis.setAttribute("aria-label", "Synopsis");

  // The page's own tags, as suggestions the person edits — comma-separated, since that is how anyone types a list
  const tags = el("input", "import-input") as HTMLInputElement;
  tags.value = (info.tags ?? []).slice(0, MAX_SERIES_TAGS).join(", ");
  tags.placeholder = "Tags, comma-separated";
  tags.setAttribute("aria-label", "Tags");

  const adultRow = el("label", "import-row");
  const adult = el("input") as HTMLInputElement;
  adult.type = "checkbox";
  adult.checked = info.adult === true;
  adultRow.append(adult, el("span", undefined, "Adult — hidden from readers who haven't asked for it"));

  const create = el("button", "menu-btn primary", "Create series");
  const back = el("button", "link-btn", "Back");
  back.addEventListener("click", () => void start());
  // Inside the form, not in place of it: `message()` replaces the whole panel, which would take the fields — and
  // whatever the person had corrected in them — along with the failure it was reporting
  const failure = el("p", "error");
  failure.hidden = true;
  const failed = (text: string): void => {
    failure.textContent = text;
    failure.hidden = false;
    create.removeAttribute("disabled");
  };

  create.addEventListener("click", () => {
    const name = title.value.trim();
    if (!name) {
      failed("Give the series a title.");
      return;
    }
    // Checked here, with the limits the server applies, so an over-long list is fixed in the form rather than refused
    const tagList = splitTags(tags.value);
    const problem = tagProblem(tagList);
    if (problem) {
      failed(problem);
      return;
    }
    failure.hidden = true;
    create.setAttribute("disabled", "true");
    void send<{ ok: boolean; error?: string; series?: { id: number; title: string; coverError?: string } }>({
      type: "create-series",
      request: {
        title: name,
        ...(synopsis.value.trim() ? { synopsis: synopsis.value.trim() } : {}),
        ...(info.cover ? { cover: info.cover } : {}),
        adult: adult.checked,
        ...(tagList.length > 0 ? { tags: tagList } : {}),
      },
    }).then(async (answer) => {
      if (!answer?.ok || !answer.series) {
        failed(answer?.error ?? "The series couldn't be made.");
        return;
      }
      const nodes: Node[] = [el("p", "import-name", answer.series.title), el("p", "muted", "Series created.")];
      // A cover that wouldn't download is worth saying, and worth nothing more: the series is there either way
      if (answer.series.coverError) nodes.push(el("p", "muted", `The cover didn't come across: ${answer.series.coverError}`));
      const { serverUrl } = await loadServerAccess();
      if (serverUrl) {
        const open = el("a", "menu-btn", "Open it") as HTMLAnchorElement;
        open.href = `${serverUrl}/manage/series/${answer.series.id}`;
        open.target = "_blank";
        open.rel = "noreferrer";
        nodes.push(open);
      }
      const done = el("button", "link-btn", "Done");
      done.addEventListener("click", () => void start());
      nodes.push(done);
      show(...nodes);
    }).catch((err: unknown) => {
      // A worker that went away mid-click would otherwise leave a dead button and no explanation
      failed(err instanceof Error ? err.message : String(err));
    });
  });

  const nodes: Node[] = [
    el("p", "import-found", "What this page says about itself"),
    title,
    synopsis,
    tags,
    adultRow,
  ];
  if (info.cover) nodes.push(el("p", "muted", "Its cover comes across too."));
  nodes.push(failure, create, back);
  show(...nodes);
}

// ── What the page holds ──────────────────────────────────────────────────────

function renderFound(found: Extract<ChapterExtractResult, { ok: true }>, sourceUrl: string, tabId: number, earlier: WorkspaceRef | null): void {
  const chosen = new Set(found.images);
  const suggested = [found.title, found.chapter ? `Chapter ${found.chapter}` : null].filter(Boolean).join(" — ");

  const header = el("p", "import-found", `Found ${found.images.length} page${found.images.length === 1 ? "" : "s"} · ${found.label}`);

  const name = el("input", "import-input") as HTMLInputElement;
  name.value = (suggested || "Imported chapter").slice(0, 200);
  name.maxLength = 200;
  name.setAttribute("aria-label", "Workspace name");

  // Every page gets a row: the untick list is the safety net for a wrong guess, and a stray image is as likely to
  // be page 20 as page 2. The list scrolls.
  const list = el("div", "import-list");
  found.images.forEach((url, i) => {
    const row = el("label", "import-row");
    const tick = el("input") as HTMLInputElement;
    tick.type = "checkbox";
    tick.checked = true;
    tick.addEventListener("change", () => {
      if (tick.checked) chosen.add(url);
      else chosen.delete(url);
      header.textContent = `Found ${chosen.size} page${chosen.size === 1 ? "" : "s"} · ${found.label}`;
    });
    row.append(tick, el("span", "import-row-index", String(i + 1)), el("span", "import-row-url", url.split("/").pop() ?? url));
    list.append(row);
  });

  const translate = el("label", "import-option");
  const translateTick = el("input") as HTMLInputElement;
  translateTick.type = "checkbox";
  translateTick.checked = true;
  translate.append(translateTick, el("span", undefined, "Translate after import"));

  let addToEarlier: HTMLInputElement | null = null;
  const options: Node[] = [translate];
  if (earlier) {
    const reuse = el("label", "import-option");
    addToEarlier = el("input") as HTMLInputElement;
    addToEarlier.type = "checkbox";
    addToEarlier.checked = true;
    reuse.append(addToEarlier, el("span", undefined, `Add to “${earlier.name}” (${earlier.pages} pages)`));
    options.push(reuse);
  }

  const importButton = el("button", "menu-btn import-go", "Import chapter");
  // Shown inside the panel rather than replacing it: a refused start (server down, key missing) should leave the
  // form, the name and the ticks exactly as they were so the button can simply be pressed again
  const importError = el("p", "error");
  importError.hidden = true;
  const failed = (text: string): void => {
    importError.textContent = text;
    importError.hidden = false;
    importButton.removeAttribute("disabled");
  };

  importButton.addEventListener("click", () => {
    const images = found.images.filter((url) => chosen.has(url));
    if (images.length === 0) {
      failed("Tick at least one page to import.");
      return;
    }
    importError.hidden = true;
    importButton.setAttribute("disabled", "true");
    const request: ImportRequest = {
      sourceUrl,
      provider: found.provider,
      minIntervalMs: found.minIntervalMs,
      images,
      name: name.value.trim() || "Imported chapter",
      runAfter: translateTick.checked,
      resolves: found.resolves,
      tabId,
      ...(found.tags && found.tags.length > 0 ? { tags: found.tags } : {}),
      ...(found.adult !== undefined ? { adult: found.adult } : {}),
      ...(earlier && addToEarlier?.checked ? { workspaceId: earlier.id } : {}),
    };
    send<{ ok: boolean; error?: string }>({ type: "start-chapter-import", request }).then((reply) => {
      if (!reply?.ok) {
        failed(reply?.error ?? "the import didn't start");
        return;
      }
      void send<ImportStatusReply>({ type: "import-status" }).then((status) => void renderProgress(status));
      pollProgress();
    }).catch((err: unknown) => failed(err instanceof Error ? err.message : String(err)));
  });

  const rescan = el("button", "link-btn", "Scan again");
  rescan.addEventListener("click", () => void start(true));

  show(header, name, list, ...options, importError, importButton, rescan);
}

// ── Entry ────────────────────────────────────────────────────────────────────

/** Shows whichever of the three states applies: an import in flight, a find to confirm, or why neither is possible. */
export async function start(rescan = false): Promise<void> {
  window.clearInterval(pollTimer);
  try {
    const status = await send<ImportStatusReply>({ type: "import-status" });
    if (status?.job) {
      await renderProgress(status);
      if (status.job.finishedAt === undefined) pollProgress();
      return;
    }

    const tab = await activeTab();
    if (!tab?.id) {
      message("Open a chapter page to import it.");
      return;
    }

    message(rescan ? "Scanning the page…" : "Looking at this page…");
    try {
      await ensureContentScript(tab.id);
    } catch {
      // The browser keeps every extension out of some pages: the Web Store, the new-tab page, a PDF viewer
      message("The browser doesn't let extensions read this page.");
      return;
    }
    // Each step of the read, as the page reports it. A long walk also warns that closing the popup ends it: the
    // result comes back to this popup, and a closed popup has nowhere to put it.
    const onProgress = (msg: unknown): void => {
      if (!msg || typeof msg !== "object" || (msg as { type?: unknown }).type !== "extract-progress") return;
      show(
        el("p", "muted", (msg as ExtractProgressMsg).message),
        el("p", "muted", "Keep this popup open until it finishes — closing it stops the read."),
      );
    };
    chrome.runtime.onMessage.addListener(onProgress);
    let found: ChapterExtractResult | undefined;
    try {
      found = await chrome.tabs.sendMessage(tab.id, { type: "extract-chapter", rescan }) as ChapterExtractResult | undefined;
    } catch {
      // Injection succeeded but the page went away before it answered — the raw "Receiving end does not exist"
      // tells the user nothing they can act on
      found = undefined;
    } finally {
      chrome.runtime.onMessage.removeListener(onProgress);
    }
    if (!found) {
      // Injected, yet nothing answered: most likely the page navigated away while it was being read
      message("The page didn't answer — try again once it has finished loading.");
      return;
    }
    if (!found.ok) {
      if (found.pageView) {
        showPageView(found.error, found.pageView.importable ? found.pageView.gallery : null, found.pageView.importable, tab.id);
        return;
      }
      message(found.error, "error");
      return;
    }
    if (found.images.length === 0) {
      // A page with no chapter images is very often a series page, so offer what it is good for instead
      const none = el("p", "muted", "No chapter images found on this page.");
      const again = el("button", "link-btn", "Scan again");
      again.addEventListener("click", () => void start(true));
      const nodes: Node[] = [none, again];
      const series = await seriesButton(tab.id);
      if (series) nodes.push(series);
      show(...nodes);
      return;
    }

    // An earlier import of this same address can be extended instead of duplicated; a server that can't be reached
    // just means the choice isn't offered
    const sourceUrl = tab.url ?? "";
    const access = await loadServerAccess();
    const earlier = access.serverUrl && access.apiKey
      ? await findWorkspaceBySource(access.serverUrl, access.apiKey, sourceUrl).catch(() => null)
      : null;
    renderFound(found, sourceUrl, tab.id, earlier);
  } catch (err) {
    message(err instanceof Error ? err.message : String(err), "error");
  }
}
