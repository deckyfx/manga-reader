import { treaty } from "@elysiajs/eden";
import type { FontName, InstalledFont, TextStyle } from "../../src/shared/typeset";
import type { StyleLook } from "../../src/shared/text-styles";
import type { App } from "../../src/app";
import type { SfxLevel } from "../../src/shared/sfx-level";
import type { NoteCategory } from "../../src/shared/dictionary-notes";
import type { GlossaryFormat } from "../../src/shared/glossary";
import { newSession } from "../lib/session-epoch";

/** Type-safe API client via Eden Treaty; request and response shapes come from the server's route schemas. */
export const api = treaty<App>(
  typeof window !== "undefined" ? window.location.origin : "http://localhost:3579",
);

/** Readable message from an Eden error: the server's `{ error }` body, a validation summary, or the status. */
function errorText(error: unknown): string {
  if (error && typeof error === "object" && "value" in error) {
    const value = (error as { value: unknown }).value;
    if (typeof value === "string" && value) return value;
    if (value && typeof value === "object") {
      const body = value as { error?: unknown; summary?: unknown; message?: unknown };
      for (const field of [body.error, body.summary, body.message]) {
        if (typeof field === "string" && field) return field;
      }
    }
  }
  return "API error";
}

/** An API failure that kept its status, so 401 (signed out) can be told from 500 (broken). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

/** The response body of a successful Eden call; throws with the server's message otherwise. */
async function unwrap<R extends { data: unknown; error: unknown }>(call: Promise<R>): Promise<NonNullable<R["data"]>> {
  const { data, error } = await call;
  if (error || data === null || data === undefined) {
    const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 0;
    throw new ApiError(errorText(error), status);
  }
  return data as NonNullable<R["data"]>;
}

// ── Health / Settings ─────────────────────────────────────────────────────────

export const getHealth = () => unwrap(api.health.get());

export const getSettings = () => unwrap(api.api.settings.get());

export const patchEngine = (engine: string) => unwrap(api.api.settings.engine.patch({ engine }));

/** How sound effects are cleaned where neither the run nor the page says. Admin only. */
export const patchSfxLevel = (level: SfxLevel) => unwrap(api.api.settings["sfx-level"].patch({ sfx_level: level }));
/** Turns dictionary notes for translation on or off, or changes which kinds of sense they are for. Admin only. */
export const patchDictionaryNotes = (change: { enabled?: boolean; categories?: NoteCategory[] }) =>
  unwrap(api.api.settings["dictionary-notes"].patch(change));
/**
 * Changes runtime settings (engines, keys, addresses, timeouts, which models are switched on), by name; "" clears one.
 * Answers the settings as they are after it. Admin only.
 */
export const patchRuntime = (changes: Record<string, string>) => unwrap(api.api.settings.runtime.patch(changes));
/** Whether a translation server answers, with what Settings holds or with the values given. Admin only. */
export const testBackend = (backend: "deepl" | "sugoi" | "llm", values?: Record<string, string>) =>
  unwrap(api.api.settings.runtime.test.post({ backend, ...(values ? { values } : {}) }));
/** What an Ollama at the saved language-model address has pulled; `ollama` is null for any other server. Admin only. */
export const getLlmModels = () => unwrap(api.api.settings.llm.models.get());
/**
 * Removes an OCR reader's downloaded files, one that isn't chosen or busy; choosing it again downloads them again.
 * Answers the settings as they are after it. Admin only.
 */
export const removeOcrFiles = (engine: string) => unwrap(api.api.settings.models.ocr({ engine }).delete());
/** Has the server fetch its language model; how that goes is in {@link getSettings}. */
export const downloadLlm = () => unwrap(api.api.settings.llm.download.post());

// ── The server's glossary: read by contributors, changed by admins ──────────

export const listGlossary = (q?: string) => unwrap(api.api.settings.glossary.get({ query: q?.trim() ? { q: q.trim() } : {} }));
export type GlossaryList = Awaited<ReturnType<typeof listGlossary>>;
export type GlossaryItem = GlossaryList["entries"][number];
export type GlossaryInput = { ja: string; en: string; note?: string | null };

export const addGlossaryEntry = (entry: GlossaryInput) => unwrap(api.api.settings.glossary.post(entry));
export const updateGlossaryEntry = (id: number, entry: GlossaryInput) => unwrap(api.api.settings.glossary({ id }).put(entry));
export const deleteGlossaryEntry = (id: number) => unwrap(api.api.settings.glossary({ id }).delete());
/** Adds a file's entries; a word already there is kept (`skip`) or given the file's English (`replace`). All or nothing. */
export const importGlossary = (body: { format: GlossaryFormat; text: string; mode?: "skip" | "replace" }) =>
  unwrap(api.api.settings.glossary.import.post(body));
/** Where the whole glossary downloads from, as a file: a plain link, so the browser saves it. */
export const glossaryExportUrl = (format: GlossaryFormat) => `/api/settings/glossary/export?format=${format}`;


// ── Accounts ──────────────────────────────────────────────────────────────────

export type UserRole = "admin" | "contributor" | "reader";
/** What a self-registered account may start as; the server refuses admin here. */
export type RegistrationRole = Exclude<UserRole, "admin">;
export type SecondFactor = "totp" | "passkey";

/**
 * Every request that can start or end a session goes through this, which marks the session as changing before the
 * request is sent: anything made for the session before (a reading-progress save still waiting) is then dropped
 * rather than sent with the new session's cookie. See `lib/session-epoch.ts`.
 */
function changingSession<T>(call: () => Promise<T>): Promise<T> {
  newSession();
  return call();
}

/** Who is signed in, what guards the account, and whether the server is still waiting to be set up. */
export const getMe = () => unwrap(api.auth.api.me.get());

/**
 * Creates the first admin on an empty server, with the setup key the server printed at boot; the route closes behind
 * itself.
 */
export const setupFirstAdmin = (body: { username: string; password: string; display_name?: string | null; setup_key: string }) =>
  changingSession(() => unwrap(api.auth.api.setup.post(body)));

/** Creates your own account, when an admin has switched registration on. */
export const register = (body: { username: string; password: string; display_name?: string | null }) =>
  changingSession(() => unwrap(api.auth.api.register.post(body)));

/**
 * Signs in. An account with a second factor gets no session yet: the answer carries `mfa_required`, the methods it
 * accepts and a short-lived challenge to finish with.
 */
export const login = (body: { username: string; password: string }) => changingSession(() => unwrap(api.auth.api.login.post(body)));

export const loginWithTotp = (body: { challenge: string; code: string }) =>
  changingSession(() => unwrap(api.auth.api.login.totp.post(body)));

export const loginWithRecoveryCode = (body: { challenge: string; code: string }) =>
  changingSession(() => unwrap(api.auth.api.login.recovery.post(body)));

/** The WebAuthn request for a sign-in waiting on a passkey. */
export const passkeyLoginOptions = (challenge: string) => unwrap(api.auth.api.login.passkey.options.post({ challenge }));

export const loginWithPasskey = (body: { challenge: string; response: unknown }) =>
  changingSession(() => unwrap(api.auth.api.login.passkey.post(body)));

export const logout = () => changingSession(() => unwrap(api.auth.api.logout.post()));

/** Whether the reader shows this account adult series. */
export const setShowAdult = (show: boolean) => unwrap(api.auth.api.me.patch({ show_adult: show }));

/** Whether the server resource monitor is on this account's pages. */
export const setResourceMonitor = (show: boolean) => unwrap(api.auth.api.me.patch({ resource_monitor: show }));

/** Your display name and email; "" takes either off. Refused with 409 when another account has the email. */
export const updateProfile = (body: { display_name?: string | null; email?: string | null }) =>
  unwrap(api.auth.api.me.patch(body));

/** Sets or replaces your picture: PNG, JPEG, WebP or GIF, 5 MB at most; the server crops and resizes it. */
export const uploadAvatar = (avatar: File) => unwrap(api.auth.api.avatar.put({ avatar }));

/** Takes your picture off; your initials show instead. */
export const removeAvatar = () => unwrap(api.auth.api.avatar.delete());

/** Changes your own password; every other session is signed out. */
export const changePassword = (body: { current: string; next: string }) => unwrap(api.auth.api.password.post(body));

export const reissueRecoveryCodes = (password: string) => unwrap(api.auth.api.recovery.post({ password }));

// Authenticator apps — several per account

export const listAuthenticators = () => unwrap(api.auth.api.totp.get());

/** Starts enrolling one: answers with the secret and the otpauth:// URI to scan. */
export const addAuthenticator = (name: string) => unwrap(api.auth.api.totp.post({ name }));

/** Proves the app holds the secret. The first authenticator answers with the recovery codes. */
export const confirmAuthenticator = (id: number, code: string) =>
  unwrap(api.auth.api.totp({ id }).confirm.post({ code }));

export const removeAuthenticator = (id: number, password: string) =>
  unwrap(api.auth.api.totp({ id }).delete({ password }));

// Passkeys — several per account, enrolled from a signed-in session only

// ── Sign-in with an OpenID Connect provider ──
// Each start answers the provider's address, for the page to go to: the flow comes back to the server's callback

/** Starts a sign-in at the provider; `next` is the page to go on to afterwards. */
export const oidcLogin = (next?: string) => unwrap(api.auth.api.oidc.login.post(next ? { next } : {}));
/** Starts linking an identity at the provider to your account (your password first). */
export const oidcLink = (password: string) => unwrap(api.auth.api.oidc.link.post({ password }));
/** An admin's round trip with the saved settings: once it works, the sign-in screen offers the provider. */
export const oidcTest = () => unwrap(api.auth.api.oidc.test.post());
/** Your linked identities, and whether a provider is set up. */
export const listOidcLinks = () => unwrap(api.auth.api.oidc.links.get());
export const unlinkOidc = (id: number) => unwrap(api.auth.api.oidc.links({ id }).delete());

export const listPasskeys = () => unwrap(api.auth.api.passkeys.get());

export const passkeyRegistrationOptions = () => unwrap(api.auth.api.passkeys.options.post());

export const savePasskey = (body: { challenge: string; name: string; response: unknown }) =>
  unwrap(api.auth.api.passkeys.post(body));

export const removePasskey = (id: string, password: string) => unwrap(api.auth.api.passkeys({ id }).delete({ password }));

// API keys, for the extension and the desktop app

export const listApiKeys = () => unwrap(api.auth.api.keys.get());

/** The only time the key itself is readable. */
export const createApiKey = (name: string) => unwrap(api.auth.api.keys.post({ name }));

/** Stops the key working; the record of it stays until it is removed. */
export const revokeApiKey = (id: number) => unwrap(api.auth.api.keys({ id }).revoke.post());

/** Forgets a key that has already been revoked. The server refuses one still in use. */
export const deleteApiKey = (id: number) => unwrap(api.auth.api.keys({ id }).delete());

// ── Server policy and accounts (admin) ───────────────────────────────────────

export const getServerPolicy = () => unwrap(api.manage.api.settings.get());

export const updateServerPolicy = (body: { registration_enabled?: boolean; default_role?: RegistrationRole; scan_log_days?: number }) =>
  unwrap(api.manage.api.settings.put(body));

// ── Reviews: any signed-in account may rate a series or a chapter ────────────

export const listSeriesReviews = (id: number) => unwrap(api.read.api.series({ id }).reviews.get());

export const listChapterReviews = (id: number) => unwrap(api.read.api.chapters({ id }).reviews.get());

/** Writes the reader's review, replacing their earlier one if they had written one. */
export const putReview = (target: "series" | "chapter", id: number, body: { rating: number; body?: string | null }) =>
  unwrap(api.manage.api.reviews({ target })({ id }).put(body));

export const removeReview = (target: "series" | "chapter", id: number, reviewId: number) =>
  unwrap(api.manage.api.reviews({ target })({ id })({ reviewId }).delete());

export type ReviewPage = Awaited<ReturnType<typeof listSeriesReviews>>;
export type Review = ReviewPage["reviews"][number];

// ── Publish backfill (admin) ─────────────────────────────────────────────────

/** How many chapter pages hold a burn that was never published. */
/** Which Jitendex build the dictionary is, the newest release last seen, and an update's state. Admin, in a browser. */
export const getJitendex = () => unwrap(api.api.settings.jitendex.get());
/** Asks GitHub for the newest Jitendex release; a failure comes back in `check_error`. */
export const checkJitendex = () => unwrap(api.api.settings.jitendex.check.get());
/** Starts putting the newest Jitendex release in; follow it with {@link getJitendex}. */
export const updateJitendex = () => unwrap(api.api.settings.jitendex.update.post());
export type JitendexStatus = Awaited<ReturnType<typeof getJitendex>>;
export const publishBackfillPending = () => unwrap(api.manage.api["publish-backfill"].get());

/** Publishes those pages, so the reader never has to fall back to a burn. */
export const runPublishBackfill = () => unwrap(api.manage.api["publish-backfill"].post());

// ── Explain ───────────────────────────────────────────────────────────────────

/**
 * What a Japanese text's words are: its tokens, the dictionary's entry for each (null for one it skips or doesn't
 * have), and the server glossary's entries for its words. The server's own dictionary, Jisho only while it isn't
 * loaded. Contributors and admins.
 */
export const explainText = (text: string) => unwrap(api.analyze.post({ text, sanitize: true, mode: "local" }));
export type Explained = Awaited<ReturnType<typeof explainText>>;

// ── Region scans (your own; everyone's for an admin) ─────────────────────────

/** A page of scans, newest first. `beforeId` is the id of the last row already shown. */
export const listScans = (query: { user?: number; q?: string; beforeId?: number; limit?: number } = {}) =>
  unwrap(api.manage.api.scans.get({
    query: {
      ...(query.user !== undefined ? { user: query.user } : {}),
      ...(query.q ? { q: query.q } : {}),
      ...(query.beforeId !== undefined ? { before_id: query.beforeId } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    },
  }));

export const listUsers = () => unwrap(api.manage.api.users.get());

export const createUser = (body: { username: string; password: string; role: UserRole; display_name?: string | null }) =>
  unwrap(api.manage.api.users.post(body));

export const updateUser = (id: number, body: { role?: UserRole; display_name?: string | null; password?: string; disabled?: boolean }) =>
  unwrap(api.manage.api.users({ id }).put(body));

export const deleteUser = (id: number) => unwrap(api.manage.api.users({ id }).delete());
/** Takes somebody's picture down (admin): they can put up another, but this one is gone. */
export const removeUserAvatar = (id: number) => unwrap(api.manage.api.users({ id }).avatar.delete());

// Sessions

/** Where this account is signed in; the current one is marked rather than offered for sign-out. */
export const listMySessions = () => unwrap(api.auth.api.sessions.get());

export const endMySession = (id: string) => unwrap(api.auth.api.sessions({ id }).delete());

export const listAllSessions = () => unwrap(api.manage.api.sessions.get());

export const endAnySession = (id: string) => unwrap(api.manage.api.sessions({ id }).delete());

export type Me = Awaited<ReturnType<typeof getMe>>;
export type SessionSummary = Awaited<ReturnType<typeof listMySessions>>[number];
export type AdminSession = Awaited<ReturnType<typeof listAllSessions>>[number];
export type AccountSummary = Awaited<ReturnType<typeof listUsers>>[number];
export type Account = NonNullable<Me["user"]>;
export type Authenticator = Awaited<ReturnType<typeof listAuthenticators>>[number];
export type RegionScan = Awaited<ReturnType<typeof listScans>>[number];

/** How many scans a search matches over every page (all of them with none): what deleting them all would take. */
export const countScans = (query: { user?: number; q?: string } = {}) =>
  unwrap(api.manage.api.scans.count.get({
    query: { ...(query.user !== undefined ? { user: query.user } : {}), ...(query.q ? { q: query.q } : {}) },
  }));

/** Deletes one scan: your own, or anyone's for an admin. */
export const deleteScan = (id: number) => unwrap(api.manage.api.scans({ id }).delete());

/**
 * Translates one of your own scans with the server's engine, and writes it to the scan: an untranslated one gets its
 * first translation (from the cache when the same text was translated the same way), and `fresh` ("Translate again")
 * translates it anew and replaces what it had. `scan_saved` in the answer says whether the scan holds a translation now.
 */
export const translateScan = (scan: Pick<RegionScan, "id" | "source_text">, fresh: boolean) =>
  unwrap(api.translate.post({ text: scan.source_text, scan_id: scan.id, ...(fresh ? { fresh: true } : {}) }));

/** The most ids one delete request may name: the server's limit. */
export const SCAN_DELETE_BATCH = 1000;

/**
 * Deletes these scans, or every one a search matches (`matching: {}` is every scan you may delete). More ids than one
 * request may name go in batches, one after another; a batch that fails stops there, and says how many went before it.
 */
export async function deleteScans(which: { ids: number[] } | { matching: { q?: string; user?: number } }): Promise<{ deleted: number }> {
  if ("matching" in which) return unwrap(api.manage.api.scans.delete.post(which));
  let deleted = 0;
  for (let at = 0; at < which.ids.length; at += SCAN_DELETE_BATCH) {
    try {
      deleted += (await unwrap(api.manage.api.scans.delete.post({ ids: which.ids.slice(at, at + SCAN_DELETE_BATCH) }))).deleted;
    } catch (err) {
      if (deleted === 0) throw err;
      throw new ApiError(`${deleted} deleted, then: ${err instanceof Error ? err.message : String(err)}`, err instanceof ApiError ? err.status : 0);
    }
  }
  return { deleted };
}
export type Passkey = Awaited<ReturnType<typeof listPasskeys>>[number];
export type ApiKeySummary = Awaited<ReturnType<typeof listApiKeys>>[number];
export type ServerPolicy = Awaited<ReturnType<typeof getServerPolicy>>;

// ── Studio ────────────────────────────────────────────────────────────────────

/** Which pages the Studio lists: the Inbox (drafts), the pages inside chapters, or both. */
export type PageScope = "inbox" | "chapter" | "all";

export const listPages = (query: { filed?: PageScope; chapter_id?: number; q?: string } = {}) =>
  unwrap(api.studio.api.pages.get({ query }));

export const getPage = (id: string) => unwrap(api.studio.api.pages({ id }).get());

/**
 * Discards a page: its data and all its images. Refused while the page is being translated, and refused for a page
 * inside a chapter unless `force` — that page is part of what people read.
 */
export const deletePage = (id: string, force = false) =>
  unwrap(api.studio.api.pages({ id }).delete(undefined, { query: force ? { force: true } : {} }));

/** Queue a new page from an upload (base64 / data URL) or an image URL; progress arrives on `pageEventsUrl`. */
export const createPage = (body: { image?: string; url?: string; sfx_level?: SfxLevel; force?: boolean }) =>
  unwrap(api.studio.api.pages.post(body));

/** SSE stream of a page job's progress (Eden doesn't model EventSource). */
export const pageEventsUrl = (id: string) => `/api/translate-page/${id}/events`;

export type { PageJobEvent } from "../../src/stores/translation-job-store";

// ── Workspaces: folders of Studio pages ───────────────────────────────────────

/** Readers' reports on lines: open ones by default, of one page or chapter when asked. */
export const listReports = (query: { status?: "open" | "resolved" | "all"; page_id?: string; chapter_id?: number; offset?: number; limit?: number } = {}) =>
  unwrap(api.studio.api.reports.get({ query }));

export const setReportStatus = (id: number, status: "open" | "resolved") => unwrap(api.studio.api.reports({ id }).patch({ status }));

export type LineReport = Awaited<ReturnType<typeof listReports>>["reports"][number];

export const listWorkspaces = (query: { source_url?: string } = {}) => unwrap(api.studio.api.workspaces.get({ query }));

export const getWorkspace = (id: number) => unwrap(api.studio.api.workspaces({ id }).get());

export const createWorkspace = (body: { name: string; source_url?: string; source_provider?: string; adult?: boolean; series_id?: number | null }) =>
  unwrap(api.studio.api.workspaces.post(body));

/** Renames a workspace, marks it adult, or gives it a series (null takes it away; refused while it works on a chapter). */
export const renameWorkspace = (id: number, body: { name?: string; adult?: boolean; series_id?: number | null }) =>
  unwrap(api.studio.api.workspaces({ id }).patch(body));

/**
 * Closes a workspace. Its drafts go with it unless `keepPages`, which leaves them loose in the Studio; pages already
 * filed into a chapter always stay there.
 */
export const deleteWorkspace = (id: number, keepPages = false) =>
  unwrap(api.studio.api.workspaces({ id }).delete(undefined, { query: keepPages ? { keep_pages: true } : {} }));

/**
 * Appends images at `startIndex` (0-based). A batch sent again skips the positions it already stored, so a retry
 * after a dropped connection can't duplicate pages.
 */
/** The same into a Studio workspace: each address keeps its position, so a retried list fills gaps. */
export const importWorkspacePageUrls = (id: number, urls: string[], startIndex: number) =>
  unwrap(api.studio.api.workspaces({ id }).pages.urls.post({ urls, start_index: startIndex }));

export const uploadWorkspacePages = (id: number, files: File[], startIndex: number, sources?: string[]) =>
  unwrap(api.studio.api.workspaces({ id }).pages.post({ files, start_index: startIndex, ...(sources ? { sources } : {}) }));

/** Appends the pages of one zip or tar archive at `startIndex`: the server unpacks it and keeps its top, or its one folder. */
export const uploadWorkspaceArchive = (id: number, file: File, startIndex: number) =>
  unwrap(api.studio.api.workspaces({ id }).pages.archive.post({ file, start_index: startIndex }));

/** Asks every page's machine translations again (after the series' notes changed); a run then does it. 409 while one runs. */
export const translateWorkspaceAgain = (id: number) => unwrap(api.studio.api.workspaces({ id })["translate-again"].post());

/** Translates the pages that need it, each carrying on from where it is (`force` starts them over); 409 when a run is already going. */
export const startWorkspaceRun = (id: number, body: { force?: boolean; sfx_level?: SfxLevel; page_ids?: string[] } = {}) =>
  unwrap(api.studio.api.workspaces({ id }).run.post(body));

/** Progress of that run, or `{ pending }` when none has started. */
export const getWorkspaceRun = (id: number) => unwrap(api.studio.api.workspaces({ id }).run.get());

/** Stops that run: the page it is on ends "Stopped" and no page after it starts. 409 when none is going. */
export const stopWorkspaceRun = (id: number) => unwrap(api.studio.api.workspaces({ id }).run.stop.post());

/** Publishes every page of the workspace holding work readers can't see yet (a draft publishes over its origin). */
/** Publishes the workspace's edited pages, or only these of them (the ones the person was told about). */
export const publishWorkspace = (id: number, pageIds?: string[]) =>
  unwrap(api.studio.api.workspaces({ id }).publish.post(pageIds ? { page_ids: pageIds } : {}));

/** Works on a chapter in the Studio: a workspace of draft copies, made or extended. */
export const sendChapterToStudio = (id: number) => unwrap(api.manage.api.chapters({ id })["to-studio"].post());

/** Moves the workspace's pages into a chapter, in order, publishing the translated ones. */
export const fileWorkspace = (id: number, chapterId: number) =>
  unwrap(api.studio.api.workspaces({ id }).file.post({ chapter_id: chapterId }));

export type StudioWorkspace = Awaited<ReturnType<typeof listWorkspaces>>[number];
export type WorkspaceRunState = Awaited<ReturnType<typeof getWorkspaceRun>>;

export type { FontChoice, FontVariant, InstalledFont, LetteringPaths, Orientation, TextAlign, TextPatch, TextStyle } from "../../src/shared/typeset";
export type { LookField, StyleLook } from "../../src/shared/text-styles";

/**
 * Edits a block's text, whether the clean pass removes its lettering (`include`), its lettering style (`style`
 * replaces the stored overrides; null or {} resets to automatic), or the named style it is lettered in (`style_id`;
 * null for none). `confirmed` confirms the line (with any text sent along) or takes that back; a text changed without
 * it takes back an earlier confirmation.
 */
export const updateBlock = (id: string, idx: number, fields: BlockPatch) =>
  unwrap(api.studio.api.pages({ id }).blocks({ idx }).patch(fields));

/**
 * One edit of a block: its texts, whether it is cleaned, its lettering style and named style. `source_edited` / `translation_edited`
 * say who wrote a text sent with it, when that isn't the person sending it — an undo putting a machine's text back.
 */
export interface BlockPatch {
  /** Null: a source text never read, put back by an undo. */
  source_text?: string | null;
  translated_text?: string;
  include?: boolean;
  /** Whether `include` is a person's choice; an undo sends it with `include`. */
  include_edited?: boolean;
  style?: TextStyle | null;
  /** The named style it is lettered in; null for none. */
  style_id?: number | null;
  /** Drops its own look fields, keeping where its text sits as the server has it then. Not with `style`. */
  clear_look?: boolean;
  source_edited?: boolean;
  translation_edited?: boolean;
  /** Whether the region still has to be read; an undo sends it with `source_text`. */
  needs_ocr?: boolean;
  /** Confirms the line (with any text sent along) or takes that back. */
  confirmed?: boolean;
  /** The text revision the sender read; the server refuses the save when the block holds another. */
  rev?: number;
  /**
   * Makes it a text block or a sound effect; cleaned as that by a person's choice, and read when made text. Only with
   * `include`, `include_edited`, `needs_ocr` and `needs_translate`, which an undo sends with it.
   */
  kind?: "text" | "sfx";
  /** Whether it waits for a translation; an undo sends it with `kind`. */
  needs_translate?: boolean;
}

/** The pages a find and replace goes through, and what it looks for (see src/shared/find-replace.ts). */
export interface FindRequest {
  chapter_id?: number;
  workspace_id?: number;
  find: string;
  replace: string;
  match_case?: boolean;
  whole_word?: boolean;
}

/** Every text in the pages the search would change, and what it would become; changes nothing. */
export const findReplacePreview = (request: FindRequest & { fields: ("translation" | "source")[] }) =>
  unwrap(api.studio.api["find-replace"].preview.post(request));

/** Makes the previewed changes that were kept, each sent with the text as it was previewed. */
export const findReplaceApply = (request: FindRequest & { changes: { page_id: string; block_id: number; field: "translation" | "source"; before: string }[] }) =>
  unwrap(api.studio.api["find-replace"].apply.post(request));

export type FindPreview = Awaited<ReturnType<typeof findReplacePreview>>;
export type FindApplied = Awaited<ReturnType<typeof findReplaceApply>>;
export type FindMatch = FindPreview["matches"][number];

/** Which pages a script covers: a Studio workspace's, or a chapter's. */
export type ScriptScope = { workspace_id: number } | { chapter_id: number };

/** Every line of a workspace's or a chapter's pages in reading order, and what the rest of its series translated them as. */
export const getScript = (scope: ScriptScope) => unwrap(api.studio.api.script.get({ query: scope }));

export type Script = Awaited<ReturnType<typeof getScript>>;
export type ScriptPage = Script["pages"][number];
export type ScriptLine = ScriptPage["lines"][number];
export type { RememberedTranslation } from "../../src/shared/script-line";


/** A workspace's named lettering styles, in order. */
export const listStyles = (workspaceId: number) => unwrap(api.studio.api.workspaces({ id: workspaceId }).styles.get());

/** A new named style at the end of the workspace's list. */
export const createStyle = (workspaceId: number, name: string, style: StyleLook = {}) =>
  unwrap(api.studio.api.workspaces({ id: workspaceId }).styles.post({ name, style }));

/** Adds the usual six (dialogue, shout, whisper, thought, narration, SFX) the workspace has no style of that name for. */
export const addPresetStyles = (workspaceId: number) => unwrap(api.studio.api.workspaces({ id: workspaceId }).styles.presets.post());

/** Renames, reorders or changes the look of a style; a new look marks render stale on every page that uses it. */
export const updateStyle = (workspaceId: number, styleId: number, fields: { name?: string; style?: StyleLook; sort_order?: number }) =>
  unwrap(api.studio.api.workspaces({ id: workspaceId }).styles({ styleId }).patch(fields));

/** Deletes a style; the blocks lettered in it keep its look as their own style. */
export const deleteStyle = (workspaceId: number, styleId: number) =>
  unwrap(api.studio.api.workspaces({ id: workspaceId }).styles({ styleId }).delete());

export type NamedStyle = Awaited<ReturnType<typeof listStyles>>[number];

/** The fonts installed in the server's fonts folder, which a style can use besides Anime Ace. */
export const listFonts = () => unwrap(api.studio.api.fonts.get());

/** An installed font's file, loaded by the live preview when a style uses it. */
export const installedFontUrl = (file: InstalledFont) => `/studio/api/fonts/installed/${encodeURIComponent(file)}`;

/**
 * Sets the page's threshold overrides: a number sets one, null puts it back to the default, a key left out is kept.
 * Answers with the page, whose stages show what the change outdated.
 */
export const setPageTuning = (id: string, changes: { flat_tolerance?: number | null; mask_dilate?: number | null; detect_confidence?: number | null }) =>
  unwrap(api.studio.api.pages({ id }).tuning.patch(changes));

/** Finds and stores each block's text area without burning, so lettering can be previewed right away. */
export const placeText = (id: string) => unwrap(api.studio.api.pages({ id }).place.post());

/** A lettering font, loaded by the Studio's live text preview. */
export const fontUrl = (name: FontName) => `/studio/api/fonts/${name}`;

/** Painted mask layers: `add` marks text the detector missed, `erase` marks art it wrongly took for text. */
export type MaskLayerName = "add" | "erase";

/** Saves a painted layer: a page-size PNG (data URL), white where painted. An empty layer is removed. */
export const saveMaskLayer = (id: string, layer: MaskLayerName, image: string) =>
  unwrap(api.studio.api.pages({ id }).mask({ layer }).put({ image }));

/**
 * Cleans only these areas of the latest cleaned page again, using the detector mask plus the painted layers — or, with
 * `mask` (a page-size PNG data URL, white where painted), only the pixels painted there. Answers with the page and what
 * changed on the cleaned page (null when nothing did), which `putCleanedPatch` can undo.
 */
export const recleanAreas = (id: string, areas: { x: number; y: number; w: number; h: number }[], mask?: string) =>
  unwrap(api.studio.api.pages({ id }).reclean.post(mask === undefined ? { areas } : { areas, mask }));

/** What a re-clean changed: the box, and its pixels before and after as PNG data URLs. */
export type CleanPatch = NonNullable<Awaited<ReturnType<typeof recleanAreas>>["patch"]>;

/**
 * Puts `image` into the latest cleaned page at (x, y), provided the page still holds `expect` there: the undo and redo
 * of a re-clean, with the two sides of its patch.
 */
export const putCleanedPatch = (id: string, patch: { x: number; y: number; image: string; expect: string }) =>
  unwrap(api.studio.api.pages({ id }).cleaned.put(patch));

/** The Studio's retouch brushes: clean a spot again, copy pixels from elsewhere, or paint the original back. */
export type RetouchBrush = "remove" | "clone" | "restore";

/**
 * Replaces the retouch layer's pixels in a box with `image` (a PNG data URL with transparency, placed at x, y): the
 * clone and restore brushes' strokes, and their undo.
 */
export const saveRetouchPatch = (id: string, x: number, y: number, image: string) =>
  unwrap(api.studio.api.pages({ id }).retouch.put({ x, y, image }));

/** Region outline stored with a block; rect is the default (returned as null). */
export type BlockShape =
  | { type: "rect" }
  | { type: "ellipse" }
  | { type: "polygon"; points: { x: number; y: number }[] };

/** Box (always bounding the shape) and optional outline, in page pixels. */
export interface BlockGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  shape?: BlockShape;
}

/** Content restored along with a region (e.g. undoing a delete), stored in the same request. */
export interface BlockContent {
  include?: boolean;
  /** Whether a person decided that; the server takes it to be so when left out. */
  include_edited?: boolean;
  source_text?: string | null;
  translated_text?: string | null;
  /** Whether a person wrote those texts; the server takes it to be so when left out. */
  source_edited?: boolean;
  translation_edited?: boolean;
  style?: TextStyle | null;
  /** The named style it was lettered in. */
  style_id?: number | null;
}

/** Adds a region drawn on the canvas; returns the page detail with the new block. */
export const createBlock = (id: string, kind: "text" | "sfx", geometry: BlockGeometry, content: BlockContent = {}) =>
  unwrap(api.studio.api.pages({ id }).blocks.post({ kind, ...content, ...geometry }));

/** Moves / resizes / reshapes a region. */
export const updateBlockGeometry = (id: string, idx: number, geometry: BlockGeometry) =>
  unwrap(api.studio.api.pages({ id }).blocks({ idx }).put(geometry));

/** Removes a region. */
export const deleteBlock = (id: string, idx: number) => unwrap(api.studio.api.pages({ id }).blocks({ idx }).delete());

/** The same edit as `updateBlock` on several blocks, all or none; answers with the page and the blocks as they were. */
export const editBlocks = (id: string, edits: (BlockPatch & { idx: number })[]) =>
  unwrap(api.studio.api.pages({ id }).blocks.edit.post({ edits }));

/** One block as the server has it now. */
export const getBlock = (id: string, idx: number) => unwrap(api.studio.api.pages({ id }).blocks({ idx }).get());

/** Removes several regions in one transaction; answers with the page and the regions as they were when they went. */
export const deleteBlocks = (id: string, ids: number[]) => unwrap(api.studio.api.pages({ id }).blocks.delete.post({ ids }));

/** A deleted region as the restore takes it back: what `deleteBlocks` answered with, less what the server works out. */
export type RestoredBlock = Parameters<ReturnType<typeof api.studio.api.pages>["blocks"]["restore"]["post"]>[0]["blocks"][number];

/** Puts deleted regions back in one transaction, each under its own index while that is free; answers with their ids. */
export const restoreBlocks = (id: string, blocks: RestoredBlock[]) => unwrap(api.studio.api.pages({ id }).blocks.restore.post({ blocks }));

/** Re-run OCR or translation (for `blockIds`, or every text block), clean text / sound effects, or typeset the page again. */
export const runStage = (id: string, stage: "ocr" | "translate" | "clean_text" | "clean_sfx" | "render", blockIds?: number[]) =>
  unwrap(api.studio.api.pages({ id }).run.post({ stage, block_ids: blockIds }));

export const publishPage = (id: string) => unwrap(api.studio.api.pages({ id }).publish.post());

export const listHistory = (id: string) => unwrap(api.studio.api.pages({ id }).history.get());

export const rollbackPage = (id: string, revision: number) =>
  unwrap(api.studio.api.pages({ id }).rollback.post({ revision }));

export const historyImageUrl = (id: string, revision: number) => `/studio/api/pages/${id}/history/${revision}`;

// ── Checks before publishing ──────────────────────────────────────────────────

/** What on a page is probably wrong, dismissed ones marked. */
export const getPageChecks = (id: string) => unwrap(api.studio.api.pages({ id }).checks.get());
export type PageChecks = Awaited<ReturnType<typeof getPageChecks>>;
export type CheckIssue = PageChecks["issues"][number];

/** Lets a check stand as it was seen; it comes back once its block, or what it found, changes. */
export const dismissCheck = (id: string, issue: Pick<CheckIssue, "key" | "block_id" | "fingerprint">) =>
  unwrap(api.studio.api.pages({ id }).checks.dismissals.put({ key: issue.key, block_id: issue.block_id, fingerprint: issue.fingerprint }));

/** Shows a dismissed check again. */
export const restoreCheck = (id: string, issue: Pick<CheckIssue, "key" | "block_id">) =>
  unwrap(api.studio.api.pages({ id }).checks.dismissals.delete({ key: issue.key, block_id: issue.block_id }));

/** Every page's checks in a chapter, in reading order. */
export const getChapterChecks = (id: number) => unwrap(api.studio.api.chapters({ id }).checks.get());
/** …and in a workspace, in its order. */
export const getWorkspaceChecks = (id: number) => unwrap(api.studio.api.workspaces({ id }).checks.get());
export type ListedChecks = Awaited<ReturnType<typeof getWorkspaceChecks>>;

// ── Read (library + reader, read-only) ────────────────────────────────────────

export type ReadingDirection = "rtl" | "ltr";
export type SeriesStatus = "ongoing" | "completed" | "hiatus";

export interface SeriesQuery {
  q?: string;
  /** A series must carry all of these. */
  tags?: string[];
  /** A series carrying any of these is left out. */
  exclude?: string[];
  has_chapters?: boolean;
  status?: SeriesStatus;
  sort?: "title" | "recent";
  /** Working on the library rather than reading it: a contributor sees adult series whatever their preference. */
  library?: boolean;
}

/** `?library=true` for the library tools (Manage, the Studio's File dialog); see `SeriesQuery.library`. */
const libraryQuery = (library: boolean | undefined) => (library ? { library: "true" } : {});
const withLibrary = (url: string, library: boolean | undefined) => (library ? `${url}${url.includes("?") ? "&" : "?"}library=true` : url);

export const listSeries = (query: SeriesQuery = {}) =>
  unwrap(api.read.api.series.get({
    query: {
      ...(query.q ? { q: query.q } : {}),
      ...(query.tags?.length ? { tags: query.tags.join(",") } : {}),
      ...(query.exclude?.length ? { exclude: query.exclude.join(",") } : {}),
      ...(query.has_chapters ? { has_chapters: "true" } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.sort ? { sort: query.sort } : {}),
      ...libraryQuery(query.library),
    },
  }));

export const listSeriesTags = () => unwrap(api.read.api.series.tags.get());

export const getSeries = (id: number, library = false) => unwrap(api.read.api.series({ id }).get({ query: libraryQuery(library) }));

export const getChapter = (id: number, library = false) => unwrap(api.read.api.chapters({ id }).get({ query: libraryQuery(library) }));

/** Series cover: uploaded, else the first page of its first chapter. */
export const seriesCoverUrl = (id: number, version?: string | number, library = false) =>
  withLibrary(`/read/api/series/${id}/cover${version !== undefined ? `?v=${encodeURIComponent(String(version))}` : ""}`, library);

/** Page image for the reader: the published result, else the original. */
export const readPageImageUrl = (id: string, version?: string | number, library = false) =>
  withLibrary(`/read/api/pages/${id}/image${version !== undefined ? `?v=${encodeURIComponent(String(version))}` : ""}`, library);

/** Each page's published bubbles (box, reading order, Japanese, English), for study mode. */
export const getChapterBubbles = (id: number) => unwrap(api.read.api.chapters({ id }).bubbles.get());

/** Published dialogue containing `q`, in Japanese or English, optionally in one series. */
export const searchDialogue = (q: string, seriesId?: number) =>
  unwrap(api.read.api.search.get({ query: { q, ...(seriesId !== undefined ? { series_id: seriesId } : {}) } }));

/** "This line is wrong": any signed-in account, about one bubble of a published page. */
export const reportLine = (body: { page_id: string; place: number; revision: number; note?: string | null }) => unwrap(api.manage.api.reports.post(body));

export type ChapterBubbles = Awaited<ReturnType<typeof getChapterBubbles>>;
export type ReaderBubble = ChapterBubbles["pages"][number]["bubbles"][number];
export type DialogueSearch = Awaited<ReturnType<typeof searchDialogue>>;

// ── Reading progress (a signed-in account's own) ─────────────────────────────

/** Per series, the chapter read last, when that reading stopped short of the end; newest first. */
export const getContinueReading = () => unwrap(api.read.api.progress.continue.get());

/** When what was read, newest first. */
export const getReadingHistory = (limit?: number) =>
  unwrap(api.read.api.progress.history.get({ query: limit === undefined ? {} : { limit } }));

/** The account's place in each chapter of a series it has opened (chapters never opened are absent). */
export const getSeriesProgress = (seriesId: number) => unwrap(api.read.api.progress.series({ id: seriesId }).get());

/**
 * Saves the page the reader is at. `keepalive` lets the request finish after the tab is closed or hidden, which is
 * the last chance to save a place the debounce hadn't sent yet. `tab` and `seq` put it in order among this tab's
 * saves, so the server can tell an older one that arrives late (see `lib/progress-saver.ts`). `accountId` is who the
 * page thinks is signed in; the server refuses the save (409) when the session is somebody else's.
 */
export const saveChapterProgress = (save: { chapterId: number; page: number; accountId: number; keepalive: boolean; tab: string; seq: number }) =>
  unwrap(api.read.api.progress.chapters({ id: save.chapterId }).put(
    { page: save.page, account_id: save.accountId, tab: save.tab, seq: save.seq },
    save.keepalive ? { fetch: { keepalive: true } } : undefined,
  ));

/**
 * Marks a chapter read (its place moves to the end) or unread (its place is forgotten), for the account the page
 * shows — refused (409) when the session has become somebody else's. `issued` is this tab's save order so far, so an
 * unread mark outranks the tab's saves still on the way.
 */
export const setChapterFinished = (chapterId: number, finished: boolean, accountId: number, issued?: { tab: string; seq: number }) =>
  unwrap(api.read.api.progress.chapters({ id: chapterId }).finished.put({ finished, account_id: accountId, ...issued }));

/**
 * Carries this browser's progress into the account it was started for. The server refuses it (409) when the session
 * has become somebody else's since.
 */
export const mergeProgress = (accountId: number, entries: { chapter_id: number; page: number; finished: boolean; read_at: number }[]) =>
  unwrap(api.read.api.progress.merge.post({ account_id: accountId, entries }));

// ── Manage (library editing) ──────────────────────────────────────────────────

export const createSeries = (body: {
  title: string;
  synopsis?: string | null;
  author?: string | null;
  status?: SeriesStatus;
  reading_direction?: ReadingDirection;
  /** Adult work: hidden from readers who haven't asked for it. */
  adult?: boolean;
  tags?: string[];
}) => unwrap(api.manage.api.series.post(body));

/**
 * A one-shot: a series tagged `oneshot` (unless a tag says so already, or there is no room) and its one chapter,
 * "Oneshot", made together. File pages into `chapter_id` as into any chapter.
 */
export const createOneshot = (body: { title: string; adult?: boolean; tags?: string[] }) => unwrap(api.manage.api.series.oneshot.post(body));

// ── Delete and purge (admin) ─────────────────────────────────────────────────

export type PurgeKind = "page" | "chapter" | "volume" | "series";
/** What "Delete and purge" would remove, and why it can't now (`blocked`), for the confirmation. */
export const purgePreview = (kind: PurgeKind, id: string | number) => unwrap(api.manage.api.purge({ kind })({ id: String(id) }).get());
/**
 * Removes it for good: every page under it with its files, then its chapters, volumes and series as far as it reaches.
 * `scope` is the confirmed preview's: the server refuses (409) once what it would remove is anything else.
 */
export const purgeLibrary = (target: { kind: PurgeKind; id: string | number; scope: string }) =>
  unwrap(api.manage.api.purge({ kind: target.kind })({ id: String(target.id) }).delete(undefined, { query: { scope: target.scope } }));

export const updateSeries = (id: number, body: {
  title?: string;
  synopsis?: string | null;
  author?: string | null;
  status?: SeriesStatus;
  reading_direction?: ReadingDirection;
  /** Replaces the whole tag set. */
  tags?: string[];
}) => unwrap(api.manage.api.series({ id }).put(body));

// ── Translation notes: what the language model is told with every page of a series ──

/** The series' notes, character sheet and glossary. Contributors only: readers are never served them. */
export const getSeriesNotes = (id: number) => unwrap(api.manage.api.series({ id }).notes.get());

/**
 * Adds one glossary term or character to a series' notes on the server, in one go; `replace` puts it in place of the
 * entry for the same Japanese, which without it is refused with 409.
 */
export const addSeriesNotesEntry = (id: number, body: { kind: "term" | "character"; ja: string; en: string; note?: string | null; replace?: boolean }) =>
  unwrap(api.manage.api.series({ id }).notes.entry.post(body));

/** Replaces all three at once; the next page translated reads the new ones. */
export const saveSeriesNotes = (id: number, body: Parameters<ReturnType<typeof api.manage.api.series>["notes"]["put"]>[0]) =>
  unwrap(api.manage.api.series({ id }).notes.put(body));

export type SeriesNotes = Awaited<ReturnType<typeof getSeriesNotes>>;
export type CharacterEntry = SeriesNotes["characters"][number];
export type TermEntry = SeriesNotes["terms"][number];

// ── Cover art: a series may hold several; the pinned one shows, else the newest ──

export const listSeriesCovers = (id: number, library = false) => unwrap(api.read.api.series({ id }).covers.get({ query: libraryQuery(library) }));

export const addSeriesCover = (id: number, cover: File, label?: string) =>
  unwrap(api.manage.api.series({ id }).covers.post({ cover, ...(label ? { label } : {}) }));

/** Shows this cover instead of the newest. */
export const pinSeriesCover = (id: number, coverId: number) =>
  unwrap(api.manage.api.series({ id }).covers({ coverId }).pin.put());

/** Back to showing the newest. */
export const unpinSeriesCover = (id: number) => unwrap(api.manage.api.series({ id }).covers.pin.delete());

export const removeSeriesCover = (id: number, coverId: number) =>
  unwrap(api.manage.api.series({ id }).covers({ coverId }).delete());

/** One particular cover's image, rather than whichever the series currently shows. */
export const coverArtUrl = (id: number, coverId: number, library = false) => withLibrary(`/read/api/series/${id}/covers/${coverId}`, library);

export const deleteSeries = (id: number) => unwrap(api.manage.api.series({ id }).delete());

export const createVolume = (body: { series_id: number; title: string; number?: string | null }) =>
  unwrap(api.manage.api.volumes.post(body));

export const updateVolume = (id: number, body: { title?: string; number?: string | null; sort_order?: number }) =>
  unwrap(api.manage.api.volumes({ id }).put(body));

export const deleteVolume = (id: number) => unwrap(api.manage.api.volumes({ id }).delete());

export const createChapter = (body: { series_id: number; volume_id?: number | null; title: string; number?: string | null }) =>
  unwrap(api.manage.api.chapters.post(body));

export const updateChapter = (id: number, body: { title?: string; number?: string | null; sort_order?: number; volume_id?: number | null }) =>
  unwrap(api.manage.api.chapters({ id }).put(body));

export const deleteChapter = (id: number) => unwrap(api.manage.api.chapters({ id }).delete());

/** Files images or ZIP / CBZ archives into a chapter. */
export const importChapterPages = (id: number, files: File[]) => unwrap(api.manage.api.chapters({ id }).pages.post({ files }));

/** Downloads image addresses into a chapter, in the order given. */
export const importChapterPageUrls = (id: number, urls: string[]) =>
  unwrap(api.manage.api.chapters({ id }).pages.urls.post({ urls }));

export const reorderChapterPages = (id: number, ids: string[]) => unwrap(api.manage.api.chapters({ id }).pages.reorder.put({ ids }));

export const chapterExportUrl = (id: number) => `/manage/api/chapters/${id}/export`;

/**
 * Translates a chapter's unfinished pages, each carrying on from where it is. `force` runs every page again from its
 * original, losing edits made by hand: ask first, with `getChapterHandEdits`.
 */
export const startChapterRun = (id: number, body?: { force?: boolean; sfx_level?: SfxLevel }) =>
  unwrap(api.manage.api.chapters({ id }).run.post(body ?? {}));

/** How many pages a forced run would start over, and the ids of those holding edits made by hand. */
export const getChapterHandEdits = (id: number) => unwrap(api.manage.api.chapters({ id })["hand-edits"].get());

export const getChapterRun = (id: number) => unwrap(api.manage.api.chapters({ id }).run.get());

/** Pages that aren't in a chapter yet (extension jobs and uploads). */
export const listInbox = () => unwrap(api.manage.api.inbox.get());

/** Moves a page between chapters (null = Inbox), renames it, or sets its reading position. */
export const filePage = (id: string, body: { chapter_id?: number | null; sort_order?: number; name?: string | null }) =>
  unwrap(api.manage.api.pages({ id }).put(body));

/** Takes a page out of its chapter, keeping the page and its images. */
export const unfilePage = (id: string) => unwrap(api.manage.api.pages({ id }).delete());

/** Copies a draft into a chapter, keeping it in the Inbox; `keep_draft: false` moves the page instead. */
export const copyPageIntoChapter = (chapterId: number, pageId: string, body?: { keep_draft?: boolean; name?: string | null }) =>
  unwrap(api.manage.api.chapters({ id: chapterId }).pages({ pageId }).post(body ?? {}));

/** Publishes one page: what readers get catches up with the current burn. */
export const publishPageEdits = (id: string) => unwrap(api.manage.api.pages({ id }).publish.post());

/** Publishes every page of a chapter that holds unpublished edits. */
export const publishChapterEdits = (id: number) => unwrap(api.manage.api.chapters({ id }).publish.post());

/** Runs the whole pipeline again for one page, from its stored original. */
/**
 * Finalizes pages: their working files, stages and blocks go, the final image (and the original, unless `delete_raw`)
 * stays. `dry_run` reports what would go and the space freed, changing nothing. Each page answers for itself.
 */
export const finalizePages = (ids: string[], options: { delete_raw?: boolean; dry_run?: boolean } = {}) =>
  unwrap(api.studio.api.pages.finalize.post({ ids, ...options }));

export type FinalizeReport = Awaited<ReturnType<typeof finalizePages>>;

export const rerunPage = (id: string, body?: { sfx_level?: SfxLevel }) =>
  unwrap(api.studio.api.pages({ id }).rerun.post(body ?? {}));

/**
 * Stops the page's run, queued or going: it ends "Stopped", keeping what its finished stages made. One waiting its turn
 * ends at once; one running stops its remote request at once, or else before its next stage. 409 when none is going.
 */
export const stopPageRun = (id: string) => unwrap(api.studio.api.pages({ id }).stop.post());

/** Discards the work done on a page: it goes back to its original, untouched, as an import leaves it. */
export const resetPage = (id: string) => unwrap(api.studio.api.pages({ id }).reset.post());

/** Locks the page (nothing changes it, no run and no edit, until it is unlocked) or unlocks it, keeping it as it is. */
export const setPageLocked = (id: string, locked: boolean) => unwrap(api.studio.api.pages({ id }).lock.post({ locked }));

export type SeriesSummary = Awaited<ReturnType<typeof listSeries>>[number];
export type SeriesDetail = Awaited<ReturnType<typeof getSeries>>;
export type VolumeWithChapters = SeriesDetail["volumes"][number];
export type ChapterSummary = SeriesDetail["unsorted"][number];
export type ChapterDetail = Awaited<ReturnType<typeof getChapter>>;
export type ReadPage = ChapterDetail["pages"][number];
export type ChapterRunState = Awaited<ReturnType<typeof getChapterRun>>;
export type ChapterProgress = Awaited<ReturnType<typeof getSeriesProgress>>[number];
export type ContinueItem = Awaited<ReturnType<typeof getContinueReading>>[number];
export type HistoryItem = Awaited<ReturnType<typeof getReadingHistory>>[number];

export type StudioPageSummary = Awaited<ReturnType<typeof listPages>>[number];
export type StudioPageDetail = Awaited<ReturnType<typeof getPage>>;
export type StudioBlock = StudioPageDetail["blocks"][number];
export type StudioStage = StudioPageDetail["stages"][number];
/** Where a filed page sits: its series, its chapter and its place in the reading order. */
export type PageLocation = NonNullable<StudioPageDetail["page"]["location"]>;

/** Images stored per page, in pipeline order. */
export const PAGE_IMAGES = [
  { file: "original.png", label: "Original" },
  { file: "overlay.png", label: "Detection" },
  { file: "mask.png", label: "Detected text mask" },
  { file: "clean-text.png", label: "Cleaned text" },
  { file: "clean-sfx.png", label: "Cleaned SFX" },
  { file: "render-overlay.png", label: "Typeset areas" },
  { file: "result.png", label: "Result" },
] as const;

export type PageImage = (typeof PAGE_IMAGES)[number]["file"];

/** Every image the Studio loads for a page: the stage images, the painted mask layers and the retouch layer. */
export type PageFile = PageImage | "mask-add.png" | "mask-erase.png" | "retouch.png";

/** URL of a page image; `version` changes after edits so the browser doesn't show a cached copy. */
export const pageFileUrl = (id: string, file: PageFile, version?: string | number) =>
  `/studio/api/pages/${id}/files/${file}${version !== undefined ? `?v=${encodeURIComponent(String(version))}` : ""}`;
