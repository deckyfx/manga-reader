/**
 * Page images at reading size (`/read/api/pages/:id/image?w=`): WebP at the widths a screen asks for, made once and
 * kept, behind the same checks as the PNG.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { app, call, png, signedIn } from "./harness";
import { publishPage } from "@/services/page-publish";
import { PRUNE_AFTER_MS } from "@/services/reader-images";
import { PageStore, pageDir } from "@/stores/page-store";
import { SESSION_COOKIE } from "@/services/auth";

/** A series with one chapter holding one page of the given size; adult when asked. */
async function chapterPage(cookie: string, { width = 1600, height = 2200, adult = false, colour = "#3366cc" } = {}) {
  const made = await call<{ series: { id: number } }>(
    "POST", "/manage/api/series", { title: `Sized ${crypto.randomUUID()}`, adult }, { cookie },
  );
  const chapter = await call<{ unsorted: { id: number }[] }>(
    "POST", "/manage/api/chapters", { series_id: made.body.series.id, title: "One" }, { cookie },
  );
  const chapterId = chapter.body.unsorted[0]!.id;
  const form = new FormData();
  form.append("files", new File([await png(colour, width, height)], "1.png", { type: "image/png" }));
  expect((await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie })).status).toBe(200);
  const [page] = await PageStore.listByChapter(chapterId);
  return page.id;
}

/** A reader with no rights beyond reading, whom every request is from unless it says otherwise: reading needs an account. */
const reading = await signedIn("reader");

/** The raw answer, for the bytes and headers `call` doesn't keep. */
function get(path: string, { cookie = reading.cookie, headers = {} }: { cookie?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const all: Record<string, string> = { ...headers, cookie: `${SESSION_COOKIE}=${cookie}` };
  return app.handle(new Request(`http://localhost${path}`, { headers: all }));
}

async function imageOf(res: Response) {
  const bytes = Buffer.from(await res.arrayBuffer());
  const meta = await sharp(bytes).metadata();
  const { dominant } = await sharp(bytes).stats();
  return { format: meta.format, width: meta.width, height: meta.height, dominant };
}

const cacheFiles = (pageId: string): string[] => {
  const dir = join(pageDir(pageId), "reader");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("a page at reading size", () => {
  test("is a WebP at the width asked for, keeping its proportions", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie);
    for (const [w, width, height] of [["720", 720, 990], ["1080", 1080, 1485], ["1600", 1600, 2200], ["full", 1600, 2200]] as const) {
      const res = await get(`/read/api/pages/${pageId}/image?w=${w}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
      expect(await imageOf(res)).toMatchObject({ format: "webp", width, height });
    }
  });

  test("is never made wider than the page", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 900, height: 1300 });
    expect(await imageOf(await get(`/read/api/pages/${pageId}/image?w=1600`))).toMatchObject({ width: 900, height: 1300 });
    expect(await imageOf(await get(`/read/api/pages/${pageId}/image?w=720`))).toMatchObject({ width: 720 });
  });

  test("without a width is the stored PNG, as before", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 300, height: 400 });
    const res = await get(`/read/api/pages/${pageId}/image`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(await imageOf(res)).toMatchObject({ format: "png", width: 300 });
    expect(cacheFiles(pageId)).toEqual([]);
  });

  test("a width it doesn't offer is refused, and nothing is made", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 300, height: 400 });
    for (const w of ["500", "0", "99999", "abc", ""]) {
      expect((await get(`/read/api/pages/${pageId}/image?w=${w}`)).status).toBe(422);
    }
    expect(cacheFiles(pageId)).toEqual([]);
  });
});

describe("caching", () => {
  test("is made once: the next request gets the same file, tagged the same", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 800, height: 1100 });
    const first = await get(`/read/api/pages/${pageId}/image?w=720`);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[^"]+"$/);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const [file] = cacheFiles(pageId);
    expect(file).toEndWith("-720.webp");
    const written = statSync(join(pageDir(pageId), "reader", file!)).mtimeMs;

    const second = await get(`/read/api/pages/${pageId}/image?w=720`);
    expect(second.headers.get("etag")).toBe(etag);
    expect(cacheFiles(pageId)).toEqual([file!]);
    expect(statSync(join(pageDir(pageId), "reader", file!)).mtimeMs).toBe(written);
  });

  test("a browser holding the image is told it still holds, with no body", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 800, height: 1100 });
    const etag = (await get(`/read/api/pages/${pageId}/image?w=1080`)).headers.get("etag")!;

    const again = await get(`/read/api/pages/${pageId}/image?w=1080`, { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    expect(again.headers.get("cache-control")).toBe("private, no-cache");
    expect((await again.arrayBuffer()).byteLength).toBe(0);

    // Another size is another image
    expect((await get(`/read/api/pages/${pageId}/image?w=720`, { headers: { "if-none-match": etag } })).status).toBe(200);
  });

  test("requests at once all get the whole image, and leave one file behind", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 1200, height: 1700 });
    const answers = await Promise.all(Array.from({ length: 4 }, () => get(`/read/api/pages/${pageId}/image?w=1080`)));
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    expect(new Set(answers.map((res) => res.headers.get("etag"))).size).toBe(1);
    for (const res of answers) expect(await imageOf(res)).toMatchObject({ width: 1080 });
    expect(cacheFiles(pageId)).toHaveLength(1);
  });

  test("a publish is a new image: readers get it, and the old sizes are removed once they are old", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 800, height: 1100, colour: "#ff0000" });
    const before = await get(`/read/api/pages/${pageId}/image?w=720`);
    expect((await imageOf(before)).dominant).toMatchObject({ r: 248, g: 8, b: 8 });
    const oldTag = before.headers.get("etag")!;
    // Made long enough ago that no request can still be about to send it
    const old = join(pageDir(pageId), "reader", `${oldTag.slice(1, -1)}.webp`);
    const long = (Date.now() - PRUNE_AFTER_MS - 5_000) / 1000;
    utimesSync(old, long, long);

    await Bun.write(join(pageDir(pageId), "result.png"), await png("#0000ff", 800, 1100));
    await PageStore.noteResultChanged(pageId);
    await publishPage(pageId);

    // The old tag no longer matches: a browser holding the old image is sent the new one
    const after = await get(`/read/api/pages/${pageId}/image?w=720`, { headers: { "if-none-match": oldTag } });
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(oldTag);
    expect((await imageOf(after)).dominant).toMatchObject({ r: 8, g: 8, b: 248 });
    // The unpublished page was its original, which readers can still ask for beside the translation, so that one stays
    const tagFile = (tag: string) => `${tag.slice(1, -1)}.webp`;
    expect(cacheFiles(pageId).sort()).toEqual([tagFile(after.headers.get("etag")!), tagFile(oldTag)].sort());

    // A second publish replaces the first's sizes once they are old, and still not the original's
    const first = join(pageDir(pageId), "reader", tagFile(after.headers.get("etag")!));
    utimesSync(first, long, long);
    await Bun.write(join(pageDir(pageId), "result.png"), await png("#00ff00", 800, 1100));
    await PageStore.noteResultChanged(pageId);
    await publishPage(pageId);
    const again = await get(`/read/api/pages/${pageId}/image?w=720`);
    expect(cacheFiles(pageId).sort()).toEqual([tagFile(again.headers.get("etag")!), tagFile(oldTag)].sort());
  });

  test("another version's size made a moment ago is kept: a request may be about to send it", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 800, height: 1100, colour: "#ff0000" });
    const oldTag = (await get(`/read/api/pages/${pageId}/image?w=720`)).headers.get("etag")!;

    await Bun.write(join(pageDir(pageId), "result.png"), await png("#0000ff", 800, 1100));
    await PageStore.noteResultChanged(pageId);
    await publishPage(pageId);
    const newTag = (await get(`/read/api/pages/${pageId}/image?w=720`)).headers.get("etag")!;

    expect(cacheFiles(pageId).sort()).toEqual([`${oldTag.slice(1, -1)}.webp`, `${newTag.slice(1, -1)}.webp`].sort());
  });
});

describe("a page past what WebP can hold", () => {
  test("comes as the stored PNG at every size, with a tag of its own, and nothing is made", async () => {
    const { cookie } = await signedIn("contributor");
    // 17000 tall is past WebP's 16383 at its own width and at 720 (which it already is)
    const pageId = await chapterPage(cookie, { width: 720, height: 17_000 });
    for (const w of ["720", "full"]) {
      const res = await get(`/read/api/pages/${pageId}/image?w=${w}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("etag")).toMatch(/-png"$/);
      expect(await imageOf(res)).toMatchObject({ format: "png", width: 720, height: 17_000 });
      const again = await get(`/read/api/pages/${pageId}/image?w=${w}`, { headers: { "if-none-match": res.headers.get("etag")! } });
      expect(again.status).toBe(304);
    }
    expect(cacheFiles(pageId)).toEqual([]);
  });

  test("a narrower size that fits is still a WebP", async () => {
    const { cookie } = await signedIn("contributor");
    const pageId = await chapterPage(cookie, { width: 1600, height: 20_000 });
    const res = await get(`/read/api/pages/${pageId}/image?w=720`);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(await imageOf(res)).toMatchObject({ width: 720, height: 9000 });
    expect((await get(`/read/api/pages/${pageId}/image?w=full`)).headers.get("content-type")).toBe("image/png");
  });
});

describe("who may have it", () => {
  test("a page of an adult series is 404 to a reader who hasn't asked for them, as the PNG is", async () => {
    const owner = await signedIn("contributor");
    const pageId = await chapterPage(owner.cookie, { width: 300, height: 400, adult: true });
    const reader = await signedIn("reader");
    expect((await get(`/read/api/pages/${pageId}/image?w=720`, { cookie: reader.cookie })).status).toBe(404);
    // A guest is refused before the page is looked up
    expect((await call("GET", `/read/api/pages/${pageId}/image?w=720`)).status).toBe(401);
    // Nothing was made for somebody who may not see it
    expect(cacheFiles(pageId)).toEqual([]);

    expect((await call("PATCH", "/auth/api/me", { show_adult: true }, { cookie: reader.cookie })).status).toBe(200);
    expect((await get(`/read/api/pages/${pageId}/image?w=720`, { cookie: reader.cookie })).status).toBe(200);
  });

  test("a Studio draft, which no chapter holds, has no reading sizes", async () => {
    const { cookie } = await signedIn("contributor");
    const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Draft ${crypto.randomUUID()}` }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png()], "1.png", { type: "image/png" }));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
    const pageId = upload.body.pages[0]!.id;
    expect((await get(`/read/api/pages/${pageId}/image?w=720`, { cookie })).status).toBe(404);
    expect(cacheFiles(pageId)).toEqual([]);
  });

  test("an unknown page is 404", async () => {
    expect((await get("/read/api/pages/no-such-page/image?w=720")).status).toBe(404);
  });
});
