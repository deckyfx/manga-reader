/**
 * The Komga API, as Mihon's Komga extension and Komga tracker use it.
 *
 * The shapes are checked against the Kotlin they are parsed by (keiyoushi/extensions-source src/all/komga/Dto.kt and
 * mihonapp/mihon data/track/komga/KomgaModels.kt): kotlinx serialization fails a whole answer over one missing
 * non-null field, so every field it reads is checked for presence and type. The requests are the extension's own:
 * the same paths, query parameters and bodies (Komga.kt, KomgaFilters.kt).
 *
 * Every test file shares one database, so each test makes its own series under a unique word and searches for it.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { hashPassword, createApiKey, SESSION_COOKIE } from "@/services/auth";
import { basicCredentials } from "@/plugins/auth/index";
import { Elysia } from "elysia";
import { authGuard, ruleFor } from "@/plugins/auth/guard";
import { komgaPlugin } from "@/plugins/komga/index";
import { studioPlugin } from "@/plugins/studio/index";
import { numberSorts } from "@/plugins/komga/catalog";
import { readingProgress, type ReadState } from "@/plugins/komga/progress";
import { historyFile } from "@/services/page-history";
import { ChapterStore, SeriesStore } from "@/stores/library-store";
import { PageStore, pageDir } from "@/stores/page-store";
import { TotpDeviceStore, UserStore } from "@/stores/user-store";
import { app, png } from "./harness";
import { join } from "node:path";

// ── Talking to it the way the extension does ─────────────────────────────────

interface Who {
  basic?: [string, string];
  /** How the header's bytes are written: OkHttp's default (Latin-1) unless said otherwise. */
  basicEncoding?: "latin1" | "utf8";
  cookie?: string;
  key?: string;
}

interface Answer<T> {
  status: number;
  body: T;
  headers: Headers;
  bytes: Uint8Array;
}

/** A request as the extension sends it: JSON in and out, credentials as asked. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a route's JSON, as each test reads it unless it names a type
async function komga<T = any>(method: string, path: string, who: Who = {}, body?: unknown): Promise<Answer<T>> {
  const headers: Record<string, string> = { "user-agent": "TachiyomiKomga/test" };
  if (who.basic) headers.authorization = `Basic ${Buffer.from(`${who.basic[0]}:${who.basic[1]}`, who.basicEncoding ?? "latin1").toString("base64")}`;
  if (who.cookie) headers.cookie = `${SESSION_COOKIE}=${who.cookie}`;
  if (who.key) headers["x-api-key"] = who.key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.handle(new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  const bytes = new Uint8Array(await res.arrayBuffer());
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, bytes, body: (type.includes("json") && bytes.length > 0 ? JSON.parse(new TextDecoder().decode(bytes)) : null) as T };
}

/** The extension's search body: everything not deleted, plus whatever conditions, plus the term. */
const search = (term: string | null, ...conditions: object[]) => ({
  condition: { allOf: [{ deleted: { operator: "isFalse" } }, ...conditions] },
  fullTextSearch: term,
});

let counter = 0;
const password = "a long enough password";

/** An account with a password, and a session for it (made directly, as the harness does). */
async function account(options: { showAdult?: boolean; role?: "reader" | "contributor"; password?: string } = {}) {
  const username = `komga-${process.pid}-${++counter}`;
  const user = await UserStore.insert({ username, passwordHash: await hashPassword(options.password ?? password), role: options.role ?? "reader", showAdult: options.showAdult ?? false });
  const { startSession } = await import("@/services/auth");
  const { token } = await startSession(user.id, "bun test");
  return { id: user.id, username, cookie: token };
}

/** A word no other test's series carries, to search by. */
const unique = (): string => `zq${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;

interface ChapterSpec {
  title?: string;
  number?: string | null;
  /** One entry per page: whether it is published. */
  pages: boolean[];
}

/** A series with chapters and pages; published pages get a snapshot as a publish would leave. */
async function makeSeries(spec: { title: string; adult?: boolean; tags?: string[]; author?: string | null; status?: string; chapters: ChapterSpec[] }) {
  const series = await SeriesStore.insert(
    { title: spec.title, adult: spec.adult ?? false, author: spec.author ?? null, status: spec.status ?? "ongoing", synopsis: "About it." },
    spec.tags ?? [],
  );
  const chapters: { id: number; pages: string[]; published: string[] }[] = [];
  for (const [c, chapterSpec] of spec.chapters.entries()) {
    const chapter = await ChapterStore.insert({ seriesId: series.id, title: chapterSpec.title ?? `Chapter ${c + 1}`, number: chapterSpec.number === undefined ? String(c + 1) : chapterSpec.number, sortOrder: c + 1 });
    const pages: string[] = [];
    const published: string[] = [];
    for (const [p, isPublished] of chapterSpec.pages.entries()) {
      const page = await PageStore.createInChapter(crypto.randomUUID(), "test", chapter.id, p + 1, null);
      await PageStore.update(page.id, { width: 40, height: 60 });
      await Bun.write(join(pageDir(page.id), "original.png"), await png("#ff0000", 40, 60));
      if (isPublished) {
        // A different colour per page, so an image can be told apart from its neighbours
        await Bun.write(historyFile(page.id, 1), await png(`#00${(16 + p).toString(16)}00`, 40, 60 + p));
        published.push(page.id);
      }
      pages.push(page.id);
    }
    chapters.push({ id: chapter.id, pages, published });
  }
  return { id: series.id, chapters };
}

afterEach(() => {
  // Tests that stand in for reading progress put the real (empty) one back
  (readingProgress.states as { mockRestore?: () => void }).mockRestore?.();
  (readingProgress.markRead as { mockRestore?: () => void }).mockRestore?.();
});

// ── What the Kotlin parses ───────────────────────────────────────────────────

type Shape = "string" | "string?" | "number" | "number?" | "boolean" | ["string"] | [Shape] | { [field: string]: Shape };

/** Fails unless every field the shape names is present with the type it says (`?` = may be null, never absent). */
function expectShape(value: unknown, shape: Shape, path = "$"): void {
  if (Array.isArray(shape)) {
    expect(Array.isArray(value), `${path} is an array`).toBe(true);
    for (const [i, item] of (value as unknown[]).entries()) expectShape(item, shape[0] as Shape, `${path}[${i}]`);
    return;
  }
  if (typeof shape === "object") {
    expect(typeof value === "object" && value !== null, `${path} is an object`).toBe(true);
    for (const [field, inner] of Object.entries(shape)) {
      expect(Object.hasOwn(value as object, field), `${path}.${field} is present`).toBe(true);
      expectShape((value as Record<string, unknown>)[field], inner, `${path}.${field}`);
    }
    return;
  }
  const nullable = shape.endsWith("?");
  if (nullable && value === null) return;
  expect(typeof value as string, `${path} is a ${shape}`).toBe(shape.replace("?", ""));
}

const AUTHOR: Shape = { name: "string", role: "string" };

/** Dto.kt's PageWrapperDto. */
const pageWrapper = (content: Shape): Shape => ({
  content: [content],
  empty: "boolean",
  first: "boolean",
  last: "boolean",
  number: "number",
  numberOfElements: "number",
  size: "number",
  totalElements: "number",
  totalPages: "number",
});

/** Dto.kt's SeriesDto, with the counts KomgaModels.kt (the tracker) adds. */
const SERIES: Shape = {
  id: "string",
  libraryId: "string",
  name: "string",
  created: "string?",
  lastModified: "string?",
  fileLastModified: "string",
  booksCount: "number",
  booksReadCount: "number",
  booksUnreadCount: "number",
  booksInProgressCount: "number",
  metadata: {
    status: "string",
    created: "string?",
    lastModified: "string?",
    title: "string",
    titleSort: "string",
    summary: "string",
    summaryLock: "boolean",
    readingDirection: "string",
    readingDirectionLock: "boolean",
    publisher: "string",
    publisherLock: "boolean",
    ageRating: "number?",
    ageRatingLock: "boolean",
    language: "string",
    languageLock: "boolean",
    genres: ["string"],
    genresLock: "boolean",
    tags: ["string"],
    tagsLock: "boolean",
    totalBookCount: "number?",
  },
  booksMetadata: {
    authors: [AUTHOR],
    tags: ["string"],
    releaseDate: "string?",
    summary: "string",
    summaryNumber: "string",
    created: "string",
    lastModified: "string",
  },
};

/** Dto.kt's BookDto. */
const BOOK: Shape = {
  id: "string",
  seriesId: "string",
  seriesTitle: "string",
  name: "string",
  number: "number",
  created: "string?",
  lastModified: "string?",
  fileLastModified: "string",
  sizeBytes: "number",
  size: "string",
  media: { status: "string", mediaType: "string", pagesCount: "number", mediaProfile: "string", epubDivinaCompatible: "boolean" },
  metadata: {
    title: "string",
    titleLock: "boolean",
    summary: "string",
    summaryLock: "boolean",
    number: "string",
    numberLock: "boolean",
    numberSort: "number",
    numberSortLock: "boolean",
    releaseDate: "string?",
    releaseDateLock: "boolean",
    authors: [AUTHOR],
    authorsLock: "boolean",
    tags: ["string"],
    tagsLock: "boolean",
  },
};

const PAGE: Shape = { number: "number", fileName: "string", mediaType: "string" };

/** KomgaModels.kt's ReadProgressV2Dto. */
const PROGRESS: Shape = {
  booksCount: "number",
  booksReadCount: "number",
  booksUnreadCount: "number",
  booksInProgressCount: "number",
  lastReadContinuousNumberSort: "number",
  maxNumberSort: "number",
};

/** Dto.kt's CollectionDto and ReadListDto are never sent (both lists are empty), so only the wrapper is checked. */

/** The extension's date parser takes `yyyy-MM-dd` or an ISO instant; these are always the latter. */
const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

// ── Signing in ───────────────────────────────────────────────────────────────

describe("who may ask", () => {
  test("nobody gets 401, which is what makes the extension send its user name and password", async () => {
    expect((await komga("GET", "/api/v1/libraries")).status).toBe(401);
    expect((await komga("POST", "/api/v1/series/list?page=0", {}, search(null))).status).toBe(401);
    expect((await komga("GET", "/api/v2/series/1/read-progress/tachiyomi")).status).toBe(401);
  });

  test("the guard's table says so too: any account, and an API key is enough", () => {
    // The plugin refuses a missing account itself as well; the table is what the rest of the server reads
    for (const path of ["/api/v1/libraries", "/api/v1/books/1/pages/1", "/api/v2/series/1/read-progress/tachiyomi"]) {
      expect([path, ruleFor(path)]).toEqual([path, { needs: "reader", sessionOnly: false }]);
    }
  });

  test("a good password over Basic is let in and given a session cookie, which then works alone", async () => {
    const { username } = await account();
    const first = await komga("GET", "/api/v1/libraries", { basic: [username, password] });
    expect(first.status).toBe(200);
    const token = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(first.headers.get("set-cookie") ?? "")?.[1];
    expect(token).toBeDefined();
    expect((await komga("GET", "/api/v1/libraries", { cookie: token })).status).toBe(200);
  });

  test("a wrong password, or none, is 401 and starts no session", async () => {
    const { username } = await account();
    const wrong = await komga("GET", "/api/v1/libraries", { basic: [username, "not the password"] });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("set-cookie") ?? "").not.toContain(SESSION_COOKIE);
    expect((await komga("GET", "/api/v1/libraries", { basic: ["nobody-at-all", password] })).status).toBe(401);
  });

  test("an account with a second factor can't get past it with the password alone", async () => {
    const { id, username } = await account();
    const device = await TotpDeviceStore.insert(id, "phone", "JBSWY3DPEHPK3PXP");
    await TotpDeviceStore.confirm(device.id);
    expect((await komga("GET", "/api/v1/libraries", { basic: [username, password] })).status).toBe(401);
  });

  test("an API key in X-API-Key is let in, a wrong one is not, and a password beside a wrong key is not tried", async () => {
    const { id, username } = await account({ role: "contributor" });
    const { key } = await createApiKey(id, "mihon");
    expect((await komga("GET", "/api/v1/libraries", { key })).status).toBe(200);
    expect((await komga("GET", "/api/v1/libraries", { key: "wo_not-a-key" })).status).toBe(401);
    expect((await komga("GET", "/api/v1/libraries", { key: "wo_not-a-key", basic: [username, password] })).status).toBe(401);
  });

  test("Basic is taken on these routes only, not anywhere else", async () => {
    const { username } = await account({ role: "contributor" });
    expect((await komga("GET", "/studio/api/workspaces", { basic: [username, password] })).status).toBe(401);
    // Nor on a route registered after the plugin, which a hook leaking out of it would reach
    const after = new Elysia().use(authGuard).use(komgaPlugin).use(studioPlugin);
    const basic = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const res = await after.handle(new Request("http://localhost/studio/api/workspaces", { headers: { authorization: basic } }));
    expect(res.status).toBe(401);
  });

  test("guessing is limited as at the sign-in screen: past the limit even the right password is refused", async () => {
    const { username } = await account();
    for (let i = 0; i < 10; i++) expect((await komga("GET", "/api/v1/libraries", { basic: [username, `guess ${i}`] })).status).toBe(401);
    expect((await komga("GET", "/api/v1/libraries", { basic: [username, password] })).status).toBe(401);
  });

  test("the header is read as UTF-8 first, then as Latin-1 (OkHttp's default) when that reads differently", () => {
    const utf8 = `Basic ${Buffer.from("anna:pässwörd", "utf8").toString("base64")}`;
    const latin1 = `Basic ${Buffer.from("anna:pässwörd", "latin1").toString("base64")}`;
    expect(basicCredentials(utf8)).toEqual([{ username: "anna", password: "pässwörd" }, { username: "anna", password: "pÃ¤sswÃ¶rd" }]);
    // Not UTF-8 at all: Latin-1 is the only reading
    expect(basicCredentials(latin1)).toEqual([{ username: "anna", password: "pässwörd" }]);
    // Plain ASCII reads the same both ways, so once
    expect(basicCredentials(`Basic ${Buffer.from("a:b:c").toString("base64")}`)).toEqual([{ username: "a", password: "b:c" }]);
    expect(basicCredentials("Bearer abc")).toEqual([]);
    expect(basicCredentials(undefined)).toEqual([]);
  });

  test("a password is let in whichever way the client encoded it, including Latin-1 bytes that are valid UTF-8", async () => {
    // "Ã©" in Latin-1 is C3 A9, which reads as "é" in UTF-8: only the second reading is the password
    const latin1 = await account({ password: "caf\u00c3\u00a9 au lait" });
    expect((await komga("GET", "/api/v1/libraries", { basic: [latin1.username, "caf\u00c3\u00a9 au lait"], basicEncoding: "latin1" })).status).toBe(200);
    const utf8 = await account({ password: "pässwörd über alles" });
    expect((await komga("GET", "/api/v1/libraries", { basic: [utf8.username, "pässwörd über alles"], basicEncoding: "utf8" })).status).toBe(200);
    expect((await komga("GET", "/api/v1/libraries", { basic: [utf8.username, "pässwörd über alles"], basicEncoding: "latin1" })).status).toBe(200);
  });
});

// ── The library and its series ───────────────────────────────────────────────

describe("the library", () => {
  test("is one library, as the login check and the default-libraries setting read it", async () => {
    const { cookie } = await account();
    const libraries = await komga("GET", "/api/v1/libraries", { cookie });
    expectShape(libraries.body, [{ id: "string", name: "string" }]);
    expect(libraries.body).toHaveLength(1);
  });

  test("lists series in Komga's shape, and its search finds them by title, with Lucene's escaping undone", async () => {
    const { cookie } = await account();
    const word = unique();
    const made = await makeSeries({ title: `Night (${word}) Shift: Two`, tags: ["drama"], author: "Ann Author", chapters: [{ pages: [true, true] }] });
    // The extension's own escaping (Komga.kt): reserved characters get a backslash
    const term = `(${word}) Shift: Two`.replace(/[-+&|!(){}[\]^"~*?:\\/]/g, "\\$&");
    const list = await komga("POST", "/api/v1/series/list?page=0&sort=metadata.titleSort,asc", { cookie }, search(term));
    expect(list.status).toBe(200);
    expectShape(list.body, pageWrapper(SERIES));
    expect(list.body.content.map((s: { id: string }) => s.id)).toEqual([String(made.id)]);

    const series = list.body.content[0];
    expect(series).toMatchObject({
      libraryId: "library",
      name: `Night (${word}) Shift: Two`,
      booksCount: 1,
      metadata: { status: "ONGOING", readingDirection: "RIGHT_TO_LEFT", tags: ["drama"], summary: "About it." },
      booksMetadata: { authors: [{ name: "Ann Author", role: "writer" }] },
    });
    for (const time of [series.created, series.lastModified, series.fileLastModified, series.booksMetadata.created]) expect(time).toMatch(ISO_INSTANT);
  });

  test("pages through results the way the extension asks (0-based, 20 a page), saying when it has reached the end", async () => {
    const { cookie } = await account();
    const word = unique();
    for (let i = 0; i < 23; i++) await makeSeries({ title: `${word} ${String(i).padStart(2, "0")}`, chapters: [{ pages: [true] }] });
    const first = await komga("POST", "/api/v1/series/list?page=0&sort=metadata.titleSort,asc", { cookie }, search(word));
    expect(first.body).toMatchObject({ number: 0, size: 20, numberOfElements: 20, totalElements: 23, totalPages: 2, first: true, last: false, empty: false });
    const second = await komga("POST", "/api/v1/series/list?page=1&sort=metadata.titleSort,asc", { cookie }, search(word));
    expect(second.body).toMatchObject({ number: 1, numberOfElements: 3, first: false, last: true });
    expect(second.body.content.map((s: { name: string }) => s.name)).toEqual([`${word} 20`, `${word} 21`, `${word} 22`]);
    const beyond = await komga("POST", "/api/v1/series/list?page=2", { cookie }, search(word));
    expect(beyond.body).toMatchObject({ empty: true, last: true, content: [] });
  });

  test("paging takes whole numbers only", async () => {
    const { cookie } = await account();
    for (const query of ["page=0.5", "size=1.5", "page=-1", "size=0"]) {
      const status = (await komga("POST", `/api/v1/series/list?${query}`, { cookie }, search(null))).status;
      expect([query, status >= 400 && status < 500]).toEqual([query, true]);
    }
  });

  test("sorts by title either way, and by date updated for the latest-updates list", async () => {
    const { cookie } = await account();
    const word = unique();
    const a = await makeSeries({ title: `${word} A`, chapters: [{ pages: [true] }] });
    const b = await makeSeries({ title: `${word} B`, chapters: [{ pages: [true] }] });
    const ids = async (sort: string) =>
      (await komga("POST", `/api/v1/series/list?page=0&sort=${sort}`, { cookie }, search(word))).body.content.map((s: { id: string }) => s.id);
    expect(await ids("metadata.titleSort,asc")).toEqual([String(a.id), String(b.id)]);
    expect(await ids("metadata.titleSort,desc")).toEqual([String(b.id), String(a.id)]);
    // A page of A published later makes A the latest update
    const later = a.chapters[0]!.published[0]!;
    const { utimesSync } = await import("node:fs");
    const future = new Date(Date.now() + 60_000);
    utimesSync(historyFile(later, 1), future, future);
    expect(await ids("lastModifiedDate,desc")).toEqual([String(a.id), String(b.id)]);
    expect(await ids("random,asc")).toHaveLength(2);
  });

  test("filters by the conditions the extension builds: tag, status, author, library, collection", async () => {
    const { cookie } = await account();
    const word = unique();
    const tagged = await makeSeries({ title: `${word} tagged`, tags: ["romance"], author: "Writer One", status: "completed", chapters: [{ pages: [true] }] });
    const plain = await makeSeries({ title: `${word} plain`, tags: ["action"], status: "ongoing", chapters: [{ pages: [true] }] });
    const ids = async (...conditions: object[]) =>
      (await komga("POST", "/api/v1/series/list?page=0&sort=metadata.titleSort,asc", { cookie }, search(word, ...conditions))).body.content.map((s: { id: string }) => s.id);

    expect(await ids({ anyOf: [{ tag: { operator: "is", value: "romance" } }] })).toEqual([String(tagged.id)]);
    expect(await ids({ anyOf: [{ tag: { operator: "is", value: "romance" } }, { tag: { operator: "is", value: "action" } }] })).toEqual([String(plain.id), String(tagged.id)]);
    expect(await ids({ anyOf: [{ seriesStatus: { operator: "is", value: "ENDED" } }] })).toEqual([String(tagged.id)]);
    expect(await ids({ anyOf: [{ author: { operator: "is", value: { name: "Writer One", role: "writer" } } }] })).toEqual([String(tagged.id)]);
    expect(await ids({ anyOf: [{ libraryId: { operator: "is", value: "library" } }] })).toHaveLength(2);
    expect(await ids({ anyOf: [{ libraryId: { operator: "is", value: "another" } }] })).toEqual([]);
    expect(await ids({ collectionId: { operator: "is", value: "1" } })).toEqual([]);
    // What the filter panel offers comes from what can be read
    expect((await komga("GET", "/api/v1/tags", { cookie })).body).toEqual(expect.arrayContaining(["romance", "action"]));
    expect((await komga("GET", "/api/v1/authors", { cookie })).body).toContainEqual({ name: "Writer One", role: "writer" });
  });

  test("an operator Komga doesn't have is refused rather than guessed at", async () => {
    const { cookie } = await account();
    const refused = await komga("POST", "/api/v1/series/list?page=0", { cookie }, search(null, { tag: { operator: "beginsWith", value: "x" } }));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
  });

  test("filters by read state, from the account's reading progress", async () => {
    const { cookie, id: userId } = await account();
    const word = unique();
    const read = await makeSeries({ title: `${word} read`, chapters: [{ pages: [true] }] });
    const started = await makeSeries({ title: `${word} started`, chapters: [{ pages: [true] }, { pages: [true] }] });
    const unread = await makeSeries({ title: `${word} unread`, chapters: [{ pages: [true] }] });
    const states = spyOn(readingProgress, "states").mockImplementation(async (asked, chapterIds) => {
      expect(asked).toBe(userId);
      const known = new Map<number, ReadState>([[read.chapters[0]!.id, "read"], [started.chapters[0]!.id, "read"]]);
      return new Map([...known].filter(([chapterId]) => chapterIds.includes(chapterId)));
    });
    const ids = async (...statuses: string[]) =>
      (await komga("POST", "/api/v1/series/list?page=0&sort=metadata.titleSort,asc", { cookie }, search(word, { anyOf: statuses.map((value) => ({ readStatus: { operator: "is", value } })) }))).body.content.map((s: { id: string }) => s.id);

    expect(await ids("READ")).toEqual([String(read.id)]);
    expect(await ids("IN_PROGRESS")).toEqual([String(started.id)]);
    // The extension's "Unread" box asks for both
    expect(await ids("UNREAD", "IN_PROGRESS")).toEqual([String(started.id), String(unread.id)]);
    expect(states).toHaveBeenCalled();
  });
});

// ── What is hidden ───────────────────────────────────────────────────────────

describe("what an account doesn't see", () => {
  test("adult series are hidden from an account that hasn't asked for them, everywhere, as if they didn't exist", async () => {
    const word = unique();
    const adult = await makeSeries({ title: `${word} adult`, adult: true, chapters: [{ pages: [true] }] });
    const chapterId = adult.chapters[0]!.id;
    const paths = [
      `/api/v1/series/${adult.id}`,
      `/api/v1/series/${adult.id}/books?unpaged=true&media_status=READY&deleted=false`,
      `/api/v1/series/${adult.id}/thumbnail`,
      `/api/v1/books/${chapterId}`,
      `/api/v1/books/${chapterId}/pages`,
      `/api/v1/books/${chapterId}/pages/1`,
      `/api/v1/books/${chapterId}/thumbnail`,
      `/api/v2/series/${adult.id}/read-progress/tachiyomi`,
    ];

    const reader = await account();
    expect((await komga("POST", "/api/v1/series/list?page=0", { cookie: reader.cookie }, search(word))).body.totalElements).toBe(0);
    expect((await komga("POST", "/api/v1/books/list?page=0", { cookie: reader.cookie }, search(word))).body.totalElements).toBe(0);
    for (const path of paths) expect([path, (await komga("GET", path, { cookie: reader.cookie })).status]).toEqual([path, 404]);
    expect((await komga("PUT", `/api/v2/series/${adult.id}/read-progress/tachiyomi`, { cookie: reader.cookie }, { lastBookNumberSortRead: 1 })).status).toBe(404);

    const optedIn = await account({ showAdult: true });
    expect((await komga("POST", "/api/v1/series/list?page=0", { cookie: optedIn.cookie }, search(word))).body.totalElements).toBe(1);
    for (const path of paths) expect([path, (await komga("GET", path, { cookie: optedIn.cookie })).status]).toEqual([path, 200]);
  });

  test("a contributor sees adult series here only by asking, as in the reader", async () => {
    const word = unique();
    await makeSeries({ title: `${word} adult`, adult: true, chapters: [{ pages: [true] }] });
    const contributor = await account({ role: "contributor" });
    expect((await komga("POST", "/api/v1/series/list?page=0", { cookie: contributor.cookie }, search(word))).body.totalElements).toBe(0);
  });

  test("unpublished pages aren't pages, a chapter without a published page isn't a book, a series without one isn't listed", async () => {
    const { cookie } = await account();
    const word = unique();
    const partly = await makeSeries({
      title: `${word} partly`,
      chapters: [{ pages: [true, false, true] }, { pages: [false, false] }, { pages: [true] }],
    });
    const nothing = await makeSeries({ title: `${word} nothing`, chapters: [{ pages: [false] }] });

    const list = await komga("POST", "/api/v1/series/list?page=0", { cookie }, search(word));
    expect(list.body.content.map((s: { id: string }) => s.id)).toEqual([String(partly.id)]);
    expect(list.body.content[0].booksCount).toBe(2);
    expect((await komga("GET", `/api/v1/series/${nothing.id}`, { cookie })).status).toBe(404);

    const books = await komga("GET", `/api/v1/series/${partly.id}/books?unpaged=true&media_status=READY&deleted=false`, { cookie });
    expect(books.body.content.map((b: { id: string }) => b.id)).toEqual([String(partly.chapters[0]!.id), String(partly.chapters[2]!.id)]);
    expect((await komga("GET", `/api/v1/books/${partly.chapters[1]!.id}`, { cookie })).status).toBe(404);

    const first = partly.chapters[0]!;
    const pages = await komga("GET", `/api/v1/books/${first.id}/pages`, { cookie });
    expect(pages.body.map((p: { number: number }) => p.number)).toEqual([1, 2]);
    expect(books.body.content[0].media.pagesCount).toBe(2);
    // Page 2 is the chapter's third page: the unpublished one between is skipped, not served as its original
    const second = await komga("GET", `/api/v1/books/${first.id}/pages/2`, { cookie });
    expect(second.bytes).toEqual(new Uint8Array(await Bun.file(historyFile(first.published[1]!, 1)).arrayBuffer()));
    expect((await komga("GET", `/api/v1/books/${first.id}/pages/3`, { cookie })).status).toBe(404);
  });
});

// ── Books and pages ──────────────────────────────────────────────────────────

describe("books and pages", () => {
  test("a series' books, as the chapter list asks for them, in Komga's shape and in reading order", async () => {
    const { cookie } = await account();
    const word = unique();
    const made = await makeSeries({ title: `${word} books`, author: "Ann", tags: ["drama"], chapters: [{ title: "Start", number: "1", pages: [true, true] }, { title: "Middle", number: "1.5", pages: [true] }, { title: "End", number: "2", pages: [true] }] });
    const books = await komga("GET", `/api/v1/series/${made.id}/books?unpaged=true&media_status=READY&deleted=false`, { cookie });
    expect(books.status).toBe(200);
    expectShape(books.body, pageWrapper(BOOK));
    expect(books.body).toMatchObject({ first: true, last: true, totalElements: 3 });
    const [start, middle, end] = books.body.content;
    expect(start).toMatchObject({
      id: String(made.chapters[0]!.id),
      seriesId: String(made.id),
      seriesTitle: `${word} books`,
      name: "Start",
      number: 1,
      media: { status: "READY", pagesCount: 2, mediaProfile: "DIVINA" },
      metadata: { title: "Start", number: "1", numberSort: 1, authors: [{ name: "Ann", role: "writer" }], tags: ["drama"], releaseDate: null },
    });
    expect(start.sizeBytes).toBeGreaterThan(0);
    expect(start.size).toMatch(/^\d+(\.\d)? (B|KiB|MiB)$/);
    expect(start.created).toMatch(ISO_INSTANT);
    // The chapters' own numbers, since they rise in reading order
    expect([middle.metadata.numberSort, end.metadata.numberSort]).toEqual([1.5, 2]);
  });

  test("a book standing alone, its pages, a page's image, and its thumbnail", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} book`, chapters: [{ pages: [true, true] }] });
    const chapter = made.chapters[0]!;
    // The extension asks for a book with the series' book-list parameters when a book is the "manga"
    const book = await komga("GET", `/api/v1/books/${chapter.id}?unpaged=true&media_status=READY&deleted=false`, { cookie });
    expect(book.status).toBe(200);
    expectShape(book.body, BOOK);

    const pages = await komga("GET", `/api/v1/books/${chapter.id}/pages`, { cookie });
    expectShape(pages.body, [PAGE]);
    expect(pages.body).toMatchObject([{ number: 1, fileName: "1.png", mediaType: "image/png" }, { number: 2, mediaType: "image/png" }]);

    const image = await komga("GET", `/api/v1/books/${chapter.id}/pages/1`, { cookie });
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.bytes).toEqual(new Uint8Array(await Bun.file(historyFile(chapter.published[0]!, 1)).arrayBuffer()));
    // `convert=png` is what the extension adds for a type it can't show; these are PNG already, and it changes nothing
    expect((await komga("GET", `/api/v1/books/${chapter.id}/pages/1?convert=png`, { cookie })).bytes).toEqual(image.bytes);

    const thumbnail = await komga("GET", `/api/v1/books/${chapter.id}/thumbnail`, { cookie });
    expect([thumbnail.status, thumbnail.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    const series = await komga("GET", `/api/v1/series/${made.id}/thumbnail`, { cookie });
    expect([series.status, series.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
  });

  test("the series itself, as the details refresh reads it", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} detail`, status: "hiatus", chapters: [{ pages: [true] }] });
    const series = await komga("GET", `/api/v1/series/${made.id}`, { cookie });
    expectShape(series.body, SERIES);
    expect(series.body).toMatchObject({ id: String(made.id), metadata: { status: "HIATUS" } });
    expect((await komga("GET", "/api/v1/series/999999999", { cookie })).status).toBe(404);
  });

  test("books are searched and filtered like series, for the extension's \"Books\" search", async () => {
    const { cookie } = await account();
    const word = unique();
    const made = await makeSeries({ title: `${word} series`, tags: ["mystery"], chapters: [{ title: "The Clue", pages: [true] }, { title: "The End", pages: [true] }] });
    const list = await komga("POST", "/api/v1/books/list?page=0&sort=metadata.title,asc", { cookie }, search(`${word} clue`));
    expectShape(list.body, pageWrapper(BOOK));
    expect(list.body.content.map((b: { id: string }) => b.id)).toEqual([String(made.chapters[0]!.id)]);
    const tagged = await komga("POST", "/api/v1/books/list?page=0", { cookie }, search(word, { anyOf: [{ tag: { operator: "is", value: "mystery" } }] }));
    expect(tagged.body.totalElements).toBe(2);
  });

  test("numbers are the chapters' own only when they rise in reading order; otherwise places", () => {
    expect(numberSorts(["1", "2", "2.5", "10"])).toEqual([1, 2, 2.5, 10]);
    expect(numberSorts(["1", "Special", "3"])).toEqual([1, 2, 3]);
    expect(numberSorts(["3", "1", "2"])).toEqual([1, 2, 3]);
    expect(numberSorts(["1", "1"])).toEqual([1, 2]);
    expect(numberSorts([null, null])).toEqual([1, 2]);
    // A number too large to be finite is no number
    expect(numberSorts(["1", "9".repeat(310)])).toEqual([1, 2]);
    // Two that Mihon, holding them as 32-bit floats, couldn't tell apart
    expect(numberSorts(["1", "1.00000001"])).toEqual([1, 2]);
    expect(numberSorts(["1", "1.3", "1.5"])).toEqual([1, 1.3, 1.5]);
  });

  test("a book's number doesn't change when another chapter of the series becomes readable", async () => {
    const { cookie } = await account();
    // Numbered chapters with an unnumbered one still unpublished: places, from the start
    const special = await makeSeries({ title: `${unique()} special`, chapters: [{ number: "10", pages: [true] }, { number: "20", pages: [true] }, { number: null, pages: [false] }] });
    const sortsOf = async (seriesId: number) =>
      (await komga("GET", `/api/v1/series/${seriesId}/books?unpaged=true&media_status=READY&deleted=false`, { cookie })).body.content.map((book: { metadata: { numberSort: number } }) => book.metadata.numberSort);
    expect(await sortsOf(special.id)).toEqual([1, 2]);
    const late = special.chapters[2]!;
    const [pageId] = (await PageStore.listByChapter(late.id)).map((page) => page.id);
    await Bun.write(historyFile(pageId!, 1), await png());
    expect(await sortsOf(special.id)).toEqual([1, 2, 3]);

    // Chapters' own numbers, one in the middle unpublished: the others keep theirs when it is published
    const gap = await makeSeries({ title: `${unique()} gap`, chapters: [{ number: "1", pages: [true] }, { number: "2", pages: [false] }, { number: "3", pages: [true] }] });
    expect(await sortsOf(gap.id)).toEqual([1, 3]);
    const book = await komga("GET", `/api/v1/books/${gap.chapters[2]!.id}`, { cookie });
    expect([book.body.number, book.body.metadata.numberSort]).toEqual([3, 3]);
  });

  test("a book's page image reads that chapter's pages only", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} scoped`, chapters: [{ pages: [true] }, { pages: [true, true] }] });
    const wide = spyOn(PageStore, "listByChapters");
    try {
      const image = await komga("GET", `/api/v1/books/${made.chapters[1]!.id}/pages/2`, { cookie });
      expect(image.bytes).toEqual(new Uint8Array(await Bun.file(historyFile(made.chapters[1]!.published[1]!, 1)).arrayBuffer()));
      expect(wide).not.toHaveBeenCalled();
    } finally {
      wide.mockRestore();
    }
  });
});

// ── The rest of what the extension asks for ──────────────────────────────────

describe("the filter panel's lists", () => {
  test("read lists and collections are empty pages; genres and publishers are empty lists", async () => {
    const { cookie } = await account();
    const readlists = await komga("GET", "/api/v1/readlists?page=0&search=x&sort=name,asc", { cookie });
    expectShape(readlists.body, pageWrapper({}));
    expect(readlists.body).toMatchObject({ content: [], empty: true, last: true, totalElements: 0 });
    const collections = await komga("GET", "/api/v1/collections?unpaged=true", { cookie });
    expect(collections.body).toMatchObject({ content: [], last: true });
    expect((await komga("GET", "/api/v1/genres", { cookie })).body).toEqual([]);
    expect((await komga("GET", "/api/v1/publishers", { cookie })).body).toEqual([]);
    expectShape((await komga("GET", "/api/v1/authors", { cookie })).body, [AUTHOR]);
  });

  test("a word only an adult series carries isn't offered to an account that doesn't see it", async () => {
    const secret = unique();
    await makeSeries({ title: `${unique()} adult`, adult: true, tags: [secret], chapters: [{ pages: [true] }] });
    const reader = await account();
    expect((await komga("GET", "/api/v1/tags", { cookie: reader.cookie })).body).not.toContain(secret);
  });
});

// ── Mihon's tracker ──────────────────────────────────────────────────────────

describe("the tracker's read progress", () => {
  test("reports the counts and the last book read without a gap, in the shape the tracker parses", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} tracked`, chapters: [{ pages: [true] }, { pages: [true] }, { pages: [true] }, { pages: [true] }] });
    const [one, two, , four] = made.chapters;
    spyOn(readingProgress, "states").mockResolvedValue(new Map<number, ReadState>([[one!.id, "read"], [two!.id, "read"], [four!.id, "read"]]));
    const progress = await komga("GET", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie });
    expectShape(progress.body, PROGRESS);
    // Book 4 is read too, but 3 isn't: Komga (and so the tracker) counts up to the gap
    expect(progress.body).toEqual({ booksCount: 4, booksReadCount: 3, booksUnreadCount: 1, booksInProgressCount: 0, lastReadContinuousNumberSort: 2, maxNumberSort: 4 });
  });

  test("is the reader's own progress: a chapter read in the browser is read in Mihon, one half-read is in progress", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} shared`, chapters: [{ pages: [true, true] }, { pages: [true, true] }, { pages: [true] }] });
    const [one, two] = made.chapters;
    // The web reader's own saves: the last page of chapter 1, the first of chapter 2
    expect((await komga("PUT", `/read/api/progress/chapters/${one!.id}`, { cookie }, { page: 2 })).status).toBe(200);
    expect((await komga("PUT", `/read/api/progress/chapters/${two!.id}`, { cookie }, { page: 1 })).status).toBe(200);

    const progress = await komga("GET", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie });
    expect(progress.body).toEqual({ booksCount: 3, booksReadCount: 1, booksUnreadCount: 1, booksInProgressCount: 1, lastReadContinuousNumberSort: 1, maxNumberSort: 3 });
    const series = await komga("GET", `/api/v1/series/${made.id}`, { cookie });
    expect(series.body).toMatchObject({ booksReadCount: 1, booksInProgressCount: 1, booksUnreadCount: 1 });

    // Another account's reading is its own
    const other = await account();
    const theirs = await komga("GET", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie: other.cookie });
    expect(theirs.body).toMatchObject({ booksReadCount: 0, booksInProgressCount: 0 });
  });

  test("\"read up to\" from Mihon is the reader's \"mark read\": finished, at the last page, out of continue reading", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} from mihon`, chapters: [{ pages: [true, true] }, { pages: [true, false, true] }, { pages: [true] }] });
    const [one, two, three] = made.chapters;
    // Half-way through chapter 2 in the browser: continue reading offers it
    await komga("PUT", `/read/api/progress/chapters/${two!.id}`, { cookie }, { page: 1 });
    const before = await komga("GET", "/read/api/progress/continue", { cookie });
    expect(before.body.map((entry: { chapter: { id: number } }) => entry.chapter.id)).toContain(two!.id);

    expect((await komga("PUT", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie }, { lastBookNumberSortRead: 2 })).status).toBe(204);

    const places = await komga("GET", `/read/api/progress/series/${made.id}`, { cookie });
    const byChapter = new Map(places.body.map((entry: { chapter_id: number; page: number; finished: boolean }) => [entry.chapter_id, entry]));
    // The place is the chapter's last page of all its pages (3, with the unpublished one), as the reader counts them
    expect(byChapter.get(one!.id)).toMatchObject({ finished: true, page: 2 });
    expect(byChapter.get(two!.id)).toMatchObject({ finished: true, page: 3 });
    expect(byChapter.has(three!.id)).toBe(false);
    const after = await komga("GET", "/read/api/progress/continue", { cookie });
    expect(after.body.map((entry: { chapter: { id: number } }) => entry.chapter.id)).not.toContain(two!.id);

    const progress = await komga("GET", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie });
    expect(progress.body).toMatchObject({ booksReadCount: 2, lastReadContinuousNumberSort: 2 });
  });

  test("\"read up to\" a number Mihon held as a 32-bit float still reaches that book", async () => {
    const { cookie, id: userId } = await account();
    const made = await makeSeries({ title: `${unique()} float`, chapters: [{ number: "1", pages: [true] }, { number: "1.3", pages: [true] }, { number: "2", pages: [true] }] });
    const markRead = spyOn(readingProgress, "markRead").mockResolvedValue(undefined);
    // 1.3 as Mihon sends it back: its float, widened to a double
    expect(Math.fround(1.3)).not.toBe(1.3);
    await komga("PUT", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie }, { lastBookNumberSortRead: Math.fround(1.3) });
    expect(markRead).toHaveBeenCalledWith(userId, [made.chapters[0]!.id, made.chapters[1]!.id]);
  });

  test("with nothing stored yet, everything is unread", async () => {
    const { cookie } = await account();
    const made = await makeSeries({ title: `${unique()} untracked`, chapters: [{ pages: [true] }, { pages: [true] }] });
    const progress = await komga("GET", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie });
    expect(progress.body).toEqual({ booksCount: 2, booksReadCount: 0, booksUnreadCount: 2, booksInProgressCount: 0, lastReadContinuousNumberSort: 0, maxNumberSort: 2 });
  });

  test("\"read up to\" marks every book numbered up to it that isn't read yet, for this account, and answers 204", async () => {
    const { cookie, id: userId } = await account();
    const made = await makeSeries({ title: `${unique()} marked`, chapters: [{ pages: [true] }, { pages: [true] }, { pages: [true] }] });
    const [one, two] = made.chapters;
    spyOn(readingProgress, "states").mockResolvedValue(new Map<number, ReadState>([[one!.id, "read"]]));
    const markRead = spyOn(readingProgress, "markRead").mockResolvedValue(undefined);
    const put = await komga("PUT", `/api/v2/series/${made.id}/read-progress/tachiyomi`, { cookie }, { lastBookNumberSortRead: 2 });
    expect(put.status).toBe(204);
    expect(markRead).toHaveBeenCalledWith(userId, [two!.id]);
  });
});
