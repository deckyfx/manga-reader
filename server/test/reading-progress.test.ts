/**
 * Reading progress per account: the place in each chapter, the read mark, the history, and the continue-reading row.
 *
 * The rule being pinned down is that the latest reading wins, not the highest page: reading a chapter again from the
 * start puts the place back at the start. Having read a chapter through is kept until somebody marks it unread.
 * Everything is the caller's own, and adult series stay hidden from accounts that haven't asked for them — in the
 * continue-reading row and the history as much as anywhere else.
 */
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/index";
import { readingHistory, readingProgress, readingTabOrder } from "@/db/schema";
import { ProgressStore, SITTING_GAP_MS, TAB_ORDER_TTL_MS } from "@/stores/progress-store";
import { call, png, signedIn } from "./harness";

interface Progress {
  chapter_id: number;
  page: number;
  finished: boolean;
  updated_at: string;
}

interface ContinueItem {
  series: { id: number; title: string };
  chapter: { id: number; title: string; pages: number };
  progress: Progress;
}

interface HistoryItem {
  id: number;
  series: { id: number };
  chapter: { id: number; pages: number };
  page: number;
  finished: boolean;
  started_at: string;
  read_at: string;
}

async function aSeries(cookie: string, adult = false): Promise<number> {
  const made = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Progress ${crypto.randomUUID()}`, adult }, { cookie });
  return made.body.series.id;
}

/** A chapter of the series holding `pages` pages. */
async function aChapter(cookie: string, seriesId: number, pages = 3): Promise<number> {
  const made = await call<{ unsorted: { id: number }[] }>("POST", "/manage/api/chapters", { series_id: seriesId, title: `Ch ${crypto.randomUUID().slice(0, 6)}` }, { cookie });
  const chapterId = made.body.unsorted.at(-1)!.id;
  if (pages > 0) {
    const form = new FormData();
    for (let i = 1; i <= pages; i++) form.append("files", new File([await png()], `${i}.png`, { type: "image/png" }));
    expect((await call("POST", `/manage/api/chapters/${chapterId}/pages`, form, { cookie })).status).toBe(200);
  }
  return chapterId;
}

interface SaveAnswer {
  progress: Progress | null;
  applied: boolean;
}

/** A save through the route, with the progress it answers as `body` (and whether its page was applied). */
async function putProgress(cookie: string, chapterId: number, body: { page: number; account_id?: number; tab?: string; seq?: number }) {
  const reply = await call<SaveAnswer>("PUT", `/read/api/progress/chapters/${chapterId}`, body, { cookie });
  return { status: reply.status, body: (reply.body?.progress ?? null) as Progress, applied: reply.body?.applied };
}

const save = (cookie: string, chapterId: number, page: number) => putProgress(cookie, chapterId, { page });

const continueOf = async (cookie: string) => (await call<ContinueItem[]>("GET", "/read/api/progress/continue", undefined, { cookie })).body;

const historyOf = async (cookie: string, chapterId: number) =>
  (await call<HistoryItem[]>("GET", "/read/api/progress/history", undefined, { cookie })).body.filter((item) => item.chapter.id === chapterId);

describe("saving a place", () => {
  test("saves and reads back the page, and reaching the last page marks the chapter finished", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 3);

    const first = await save(reader.cookie, chapterId, 2);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ chapter_id: chapterId, page: 2, finished: false });

    const listed = await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: reader.cookie });
    expect(listed.body).toEqual([first.body]);

    expect((await save(reader.cookie, chapterId, 3)).body).toMatchObject({ page: 3, finished: true });
  });

  test("the latest reading wins over a higher page, and reading again keeps the read mark", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 3);

    await save(reader.cookie, chapterId, 3);
    const again = await save(reader.cookie, chapterId, 1);
    expect(again.body).toMatchObject({ page: 1, finished: true });
  });

  test("a page past the end — pages removed since the chapter was opened — counts as the last", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 2);
    expect((await save(reader.cookie, chapterId, 9)).body).toMatchObject({ page: 2, finished: true });
  });

  test("bad bodies are 422, a chapter that isn't there is 404, and one with no pages is 409", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 1);
    const empty = await aChapter(owner.cookie, seriesId, 0);
    const as = { cookie: reader.cookie };

    for (const body of [{}, { page: 0 }, { page: 1.5 }, { page: "two" }, { page: -1 }, { page: null }]) {
      expect((await call("PUT", `/read/api/progress/chapters/${chapterId}`, body, as)).status).toBe(422);
    }
    for (const body of [{}, { finished: "yes" }]) {
      expect((await call("PUT", `/read/api/progress/chapters/${chapterId}/finished`, body, as)).status).toBe(422);
    }
    for (const body of [{}, { entries: [{ chapter_id: chapterId, page: 1, finished: false }] }, { entries: [{ chapter_id: chapterId, page: 0, finished: false, read_at: 1 }] }]) {
      expect((await call("POST", "/read/api/progress/merge", body, as)).status).toBe(422);
    }
    expect((await call("GET", "/read/api/progress/history?limit=0", undefined, as)).status).toBe(422);

    expect((await save(reader.cookie, 999_999, 1)).status).toBe(404);
    expect((await save(reader.cookie, empty, 1)).status).toBe(409);
  });
});

describe("marking by hand", () => {
  test("read puts the place at the end; unread forgets the place; neither is a reading in the history", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 4);
    const as = { cookie: reader.cookie };

    const read = await call<{ progress: Progress | null }>("PUT", `/read/api/progress/chapters/${chapterId}/finished`, { finished: true }, as);
    expect(read.body.progress).toMatchObject({ page: 4, finished: true });
    expect(await historyOf(reader.cookie, chapterId)).toEqual([]);

    const unread = await call<{ progress: Progress | null }>("PUT", `/read/api/progress/chapters/${chapterId}/finished`, { finished: false }, as);
    expect(unread.body.progress).toBeNull();
    expect((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, as)).body).toEqual([]);
  });
});

describe("saves out of order", () => {
  const put = putProgress;

  test("a save from a tab older than the last one applied from it is left out, and says where things stand", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    // Page 4 was sent as the tab closed and got there first; page 3, sent before it, arrives late
    expect((await put(reader.cookie, chapterId, { page: 4, tab: "tab-a", seq: 8 })).body.page).toBe(4);
    const late = await put(reader.cookie, chapterId, { page: 3, tab: "tab-a", seq: 7 });
    expect(late.status).toBe(200);
    expect(late.body.page).toBe(4);
    // The same number again is no newer either
    expect((await put(reader.cookie, chapterId, { page: 1, tab: "tab-a", seq: 8 })).body.page).toBe(4);
    expect((await historyOf(reader.cookie, chapterId)).map((entry) => entry.page)).toEqual([4]);
  });

  test("going back to a lower page later still counts, and so does another tab or a save that doesn't say", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    await put(reader.cookie, chapterId, { page: 4, tab: "tab-a", seq: 1 });
    expect((await put(reader.cookie, chapterId, { page: 2, tab: "tab-a", seq: 2 })).body.page).toBe(2);
    expect((await put(reader.cookie, chapterId, { page: 1, tab: "tab-b", seq: 0 })).body.page).toBe(1);
    expect((await put(reader.cookie, chapterId, { page: 3 })).body.page).toBe(3);
  });

  test("a save made for another account than the session's is refused with 409, and writes nothing", async () => {
    const owner = await signedIn("contributor");
    const mine = await signedIn("reader");
    const theirs = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 5);

    // The page still thinks it is `mine`; another tab has signed this browser in as `theirs`
    const refused = await put(theirs.cookie, chapterId, { page: 3, account_id: mine.id, tab: "tab-a", seq: 1 });
    expect(refused.status).toBe(409);
    for (const who of [mine, theirs]) {
      expect((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: who.cookie })).body).toEqual([]);
      expect(await historyOf(who.cookie, chapterId)).toEqual([]);
    }
    // Named as itself, it is saved
    expect((await put(theirs.cookie, chapterId, { page: 3, account_id: theirs.id } as { page: number })).body.page).toBe(3);
    expect((await call("PUT", `/read/api/progress/chapters/${chapterId}`, { page: 1, account_id: 0 }, { cookie: theirs.cookie })).status).toBe(422);
  });

  test("each tab's order is its own: another tab saving in between doesn't let a late save through", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    await put(reader.cookie, chapterId, { page: 4, tab: "tab-a", seq: 8 });
    expect((await put(reader.cookie, chapterId, { page: 1, tab: "tab-b", seq: 0 })).applied).toBe(true);
    const late = await put(reader.cookie, chapterId, { page: 3, tab: "tab-a", seq: 7 });
    expect(late.applied).toBe(false);
    expect(late.body.page).toBe(1);
    // Later saves from either tab still count, a lower page included
    expect((await put(reader.cookie, chapterId, { page: 2, tab: "tab-a", seq: 9 })).body.page).toBe(2);
    expect((await put(reader.cookie, chapterId, { page: 1, tab: "tab-b", seq: 1 })).body.page).toBe(1);
  });

  test("tabs not heard from for a day are forgotten", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);
    const tabs = async () => (await db.select().from(readingTabOrder).where(eq(readingTabOrder.userId, reader.id))).map((row) => row.tab).sort();

    await ProgressStore.save(reader.id, chapterId, 2, 5, new Date(Date.now() - TAB_ORDER_TTL_MS - 120_000), { tab: "old", seq: 5 });
    await ProgressStore.save(reader.id, chapterId, 3, 5, new Date(Date.now() - 60_000), { tab: "recent", seq: 1 });
    expect(await tabs()).toEqual(["recent"]);
  });

  test("a late save that finished the chapter still marks it read, keeping the newer page", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    // Read to the end (seq 7), then turned back to page 3 (seq 8); the end arrives last
    await put(reader.cookie, chapterId, { page: 3, tab: "tab-a", seq: 8 });
    const late = await put(reader.cookie, chapterId, { page: 5, tab: "tab-a", seq: 7 });
    expect(late.applied).toBe(false);
    expect(late.body).toMatchObject({ page: 3, finished: true });
  });

  test("but not when the chapter was marked unread after it", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 5);
    const unread = () => call("PUT", `/read/api/progress/chapters/${chapterId}/finished`, { finished: false }, { cookie: reader.cookie });

    await put(reader.cookie, chapterId, { page: 3, tab: "tab-a", seq: 8 });
    expect((await unread()).status).toBe(200);
    // Nothing to put back: the mark removed the place, and the late save doesn't bring it back
    const afterMark = await put(reader.cookie, chapterId, { page: 5, tab: "tab-a", seq: 7 });
    expect(afterMark.applied).toBe(false);
    expect(afterMark.body).toBeNull();

    // Read on after the mark (seq 9), then another late save from before it arrives
    await put(reader.cookie, chapterId, { page: 2, tab: "tab-a", seq: 9 });
    const later = await put(reader.cookie, chapterId, { page: 5, tab: "tab-a", seq: 6 });
    expect(later.body).toMatchObject({ page: 2, finished: false });
  });

  test("a tab or count given badly is refused", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 2);
    for (const body of [{ page: 1, tab: "", seq: 1 }, { page: 1, tab: "x".repeat(65), seq: 1 }, { page: 1, tab: "t", seq: -1 }, { page: 1, tab: "t", seq: 0.5 }]) {
      expect((await call("PUT", `/read/api/progress/chapters/${chapterId}`, body, { cookie: reader.cookie })).status).toBe(422);
    }
  });
});

describe("history", () => {
  test("saves close together are one sitting; a save after a long gap starts another", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);
    const start = Date.now() - 3 * SITTING_GAP_MS;

    await ProgressStore.save(reader.id, chapterId, 1, 5, new Date(start));
    await ProgressStore.save(reader.id, chapterId, 5, 5, new Date(start + 60_000));
    // Read again, a long while later, and stopped part-way
    await ProgressStore.save(reader.id, chapterId, 2, 5, new Date(start + 60_000 + SITTING_GAP_MS + 1));

    const entries = await historyOf(reader.cookie, chapterId);
    expect(entries.map(({ page, finished }) => ({ page, finished }))).toEqual([
      { page: 2, finished: false },
      { page: 5, finished: true },
    ]);
    expect(new Date(entries[1]!.started_at).getTime()).toBe(start);
    expect(new Date(entries[1]!.read_at).getTime()).toBe(start + 60_000);
  });
});

describe("continue reading", () => {
  test("lists each series once, by its most recently read chapter, newest first", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const older = await aSeries(owner.cookie);
    const newer = await aSeries(owner.cookie);
    const olderChapter = await aChapter(owner.cookie, older, 3);
    const first = await aChapter(owner.cookie, newer, 3);
    const second = await aChapter(owner.cookie, newer, 3);
    const t0 = Date.now() - 60_000;

    await ProgressStore.save(reader.id, olderChapter, 2, 3, new Date(t0));
    await ProgressStore.save(reader.id, first, 2, 3, new Date(t0 + 1_000));
    await ProgressStore.save(reader.id, second, 1, 3, new Date(t0 + 2_000));

    const list = await continueOf(reader.cookie);
    expect(list.map((item) => [item.series.id, item.chapter.id, item.progress.page])).toEqual([
      [newer, second, 1],
      [older, olderChapter, 2],
    ]);
    expect(list[0]!.chapter.pages).toBe(3);
  });

  test("a series whose latest chapter was read to the end is left out — an older half-read one doesn't come back", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const one = await aChapter(owner.cookie, seriesId, 3);
    const two = await aChapter(owner.cookie, seriesId, 3);
    const t0 = Date.now() - 60_000;

    await ProgressStore.save(reader.id, one, 2, 3, new Date(t0));
    await ProgressStore.save(reader.id, two, 3, 3, new Date(t0 + 1_000));
    expect((await continueOf(reader.cookie)).some((item) => item.series.id === seriesId)).toBe(false);

    // Reading the finished chapter again brings it back, at the page it is at now
    await ProgressStore.save(reader.id, two, 1, 3, new Date(t0 + 2_000));
    const back = (await continueOf(reader.cookie)).find((item) => item.series.id === seriesId);
    expect(back).toMatchObject({ chapter: { id: two }, progress: { page: 1, finished: true } });
  });

  test("adult series are left out unless the account asked for them", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie, true);
    const chapterId = await aChapter(owner.cookie, seriesId, 3);
    // Saved while it could be seen (the switch on), then the switch turned off again
    expect((await call("PATCH", "/auth/api/me", { show_adult: true }, { cookie: reader.cookie })).status).toBe(200);
    expect((await save(reader.cookie, chapterId, 2)).status).toBe(200);
    expect((await continueOf(reader.cookie)).some((item) => item.series.id === seriesId)).toBe(true);
    expect((await historyOf(reader.cookie, chapterId)).length).toBe(1);

    expect((await call("PATCH", "/auth/api/me", { show_adult: false }, { cookie: reader.cookie })).status).toBe(200);
    expect((await continueOf(reader.cookie)).some((item) => item.series.id === seriesId)).toBe(false);
    expect(await historyOf(reader.cookie, chapterId)).toEqual([]);
    // And reached directly, it is as if it weren't there
    expect((await save(reader.cookie, chapterId, 1)).status).toBe(404);
    expect((await call("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: reader.cookie })).status).toBe(404);
    expect((await call("PUT", `/read/api/progress/chapters/${chapterId}/finished`, { finished: true }, { cookie: reader.cookie })).status).toBe(404);
  });
});

describe("whose progress", () => {
  test("an account sees only its own", async () => {
    const owner = await signedIn("contributor");
    const mine = await signedIn("reader");
    const theirs = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 3);

    await save(mine.cookie, chapterId, 2);
    expect((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: theirs.cookie })).body).toEqual([]);
    expect((await continueOf(theirs.cookie)).some((item) => item.chapter.id === chapterId)).toBe(false);
    expect(await historyOf(theirs.cookie, chapterId)).toEqual([]);

    // Their own reading doesn't move mine
    await save(theirs.cookie, chapterId, 3);
    expect((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: mine.cookie })).body[0]).toMatchObject({ page: 2, finished: false });
  });

  test("a guest is refused, and so is an API key, which may still read the rest", async () => {
    const owner = await signedIn("contributor");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 1);
    expect((await call("GET", "/read/api/progress/continue")).status).toBe(401);
    expect((await call("PUT", `/read/api/progress/chapters/${chapterId}`, { page: 1 })).status).toBe(401);

    const key = await call<{ key: string }>("POST", "/auth/api/keys", { name: "tool" }, { cookie: owner.cookie });
    expect((await call("PUT", `/read/api/progress/chapters/${chapterId}`, { page: 1 }, { key: key.body.key })).status).toBe(403);
    // The rest of the reader is any account's, a key's too, and a guest's no more than progress is
    expect((await call("GET", `/read/api/chapters/${chapterId}`, undefined, { key: key.body.key })).status).toBe(200);
    expect((await call("GET", `/read/api/chapters/${chapterId}`)).status).toBe(401);
  });
});

describe("carrying a browser's progress into the account", () => {
  test("the latest wins per chapter, read-through carries either way, and what isn't there is skipped", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const accountNewer = await aChapter(owner.cookie, seriesId, 4);
    const browserNewer = await aChapter(owner.cookie, seriesId, 4);
    const onlyBrowser = await aChapter(owner.cookie, seriesId, 4);
    const hidden = await aChapter(owner.cookie, await aSeries(owner.cookie, true), 4);
    const now = Date.now();

    await ProgressStore.save(reader.id, accountNewer, 2, 4, new Date(now - 1_000));
    await ProgressStore.save(reader.id, browserNewer, 3, 4, new Date(now - 60_000));

    const merged = await call<{ merged: number; skipped: number; accepted: number[]; gone: number[] }>("POST", "/read/api/progress/merge", {
      entries: [
        // Older than the account's place, but read through: only the mark carries over
        { chapter_id: accountNewer, page: 4, finished: true, read_at: now - 30_000 },
        { chapter_id: browserNewer, page: 1, finished: false, read_at: now - 10_000 },
        // A clock running fast counts as now
        { chapter_id: onlyBrowser, page: 2, finished: false, read_at: now + 3_600_000 },
        { chapter_id: hidden, page: 2, finished: false, read_at: now },
        { chapter_id: 999_999, page: 2, finished: false, read_at: now },
      ],
    }, { cookie: reader.cookie });
    expect(merged.body).toEqual({ merged: 3, skipped: 2, accepted: [accountNewer, browserNewer, onlyBrowser], gone: [999_999] });

    const byChapter = new Map((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: reader.cookie })).body.map((p) => [p.chapter_id, p]));
    expect(byChapter.get(accountNewer)).toMatchObject({ page: 2, finished: true });
    expect(byChapter.get(browserNewer)).toMatchObject({ page: 1, finished: false });
    expect(byChapter.get(onlyBrowser)).toMatchObject({ page: 2, finished: false });
    expect(new Date(byChapter.get(onlyBrowser)!.updated_at).getTime()).toBeLessThanOrEqual(Date.now());
    expect((await historyOf(reader.cookie, onlyBrowser)).length).toBe(1);
    expect(await db.select().from(readingProgress).where(and(eq(readingProgress.userId, reader.id), eq(readingProgress.chapterId, hidden)))).toEqual([]);
  });
});

describe("carrying a browser's progress: times and sittings", () => {
  test("a time past what a date can hold counts as now, rather than failing the whole batch", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const one = await aChapter(owner.cookie, seriesId, 3);
    const two = await aChapter(owner.cookie, seriesId, 3);

    const merged = await call<{ merged: number; skipped: number; accepted: number[]; gone: number[] }>("POST", "/read/api/progress/merge", {
      entries: [
        { chapter_id: one, page: 2, finished: false, read_at: 8_640_000_000_000_001 },
        { chapter_id: two, page: 1, finished: false, read_at: Number.MAX_SAFE_INTEGER },
      ],
    }, { cookie: reader.cookie });
    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({ merged: 2, skipped: 0 });
    const places = (await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: reader.cookie })).body;
    for (const place of places) expect(new Date(place.updated_at).getTime()).toBeLessThanOrEqual(Date.now());
  });

  test("a merged reading close after the last sitting extends it, keeping when it started; a later one starts another", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);
    const start = Date.now() - 3 * SITTING_GAP_MS;
    await ProgressStore.save(reader.id, chapterId, 1, 5, new Date(start));

    const merge = (page: number, readAt: number) => call("POST", "/read/api/progress/merge", {
      entries: [{ chapter_id: chapterId, page, finished: false, read_at: readAt }],
    }, { cookie: reader.cookie });

    await merge(3, start + 60_000);
    let entries = await historyOf(reader.cookie, chapterId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ page: 3 });
    expect(new Date(entries[0]!.started_at).getTime()).toBe(start);
    expect(new Date(entries[0]!.read_at).getTime()).toBe(start + 60_000);

    await merge(4, start + 60_000 + SITTING_GAP_MS + 1);
    entries = await historyOf(reader.cookie, chapterId);
    expect(entries.map((entry) => entry.page)).toEqual([4, 3]);
  });
});

describe("carrying a browser's progress: whose", () => {
  test("a merge started for another account than the session's is refused with 409, and writes nothing", async () => {
    const owner = await signedIn("contributor");
    const mine = await signedIn("reader");
    const theirs = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 3);
    const entries = [{ chapter_id: chapterId, page: 2, finished: false, read_at: Date.now() }];

    const refused = await call("POST", "/read/api/progress/merge", { account_id: mine.id, entries }, { cookie: theirs.cookie });
    expect(refused.status).toBe(409);
    for (const who of [mine, theirs]) {
      expect((await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: who.cookie })).body).toEqual([]);
    }
    const taken = await call<{ accepted: number[] }>("POST", "/read/api/progress/merge", { account_id: theirs.id, entries }, { cookie: theirs.cookie });
    expect(taken.body.accepted).toEqual([chapterId]);
  });
});

describe("the third review", () => {
  const finishedPut = (cookie: string, chapterId: number, body: { finished: boolean; account_id?: number; tab?: string; seq?: number }) =>
    call<{ progress: Progress | null }>("PUT", `/read/api/progress/chapters/${chapterId}/finished`, body, { cookie });

  test("a mark made for another account than the session's is refused with 409, and changes nothing", async () => {
    const owner = await signedIn("contributor");
    const mine = await signedIn("reader");
    const theirs = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const chapterId = await aChapter(owner.cookie, seriesId, 3);
    await save(theirs.cookie, chapterId, 2);

    expect((await finishedPut(theirs.cookie, chapterId, { finished: true, account_id: mine.id })).status).toBe(409);
    expect((await finishedPut(theirs.cookie, chapterId, { finished: false, account_id: mine.id })).status).toBe(409);
    const places = (await call<Progress[]>("GET", `/read/api/progress/series/${seriesId}`, undefined, { cookie: theirs.cookie })).body;
    expect(places).toMatchObject([{ page: 2, finished: false }]);
    expect((await finishedPut(theirs.cookie, chapterId, { finished: true, account_id: theirs.id })).body.progress).toMatchObject({ finished: true });
  });

  test("unread outranks every save its tab had sent, even one not yet arrived", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    await putProgress(reader.cookie, chapterId, { page: 2, tab: "tab-a", seq: 5 });
    // Seq 6 (the last page) is still on the way when the tab marks the chapter unread, having given out up to 6
    expect((await finishedPut(reader.cookie, chapterId, { finished: false, tab: "tab-a", seq: 6 })).status).toBe(200);
    const late = await putProgress(reader.cookie, chapterId, { page: 5, tab: "tab-a", seq: 6 });
    expect(late.applied).toBe(false);
    expect(late.body).toBeNull();
    // The tab's next save counts
    expect((await putProgress(reader.cookie, chapterId, { page: 1, tab: "tab-a", seq: 7 })).body).toMatchObject({ page: 1, finished: false });
  });

  test("a late save that finished the chapter goes into the history, the sitting keeping its newer page", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 5);

    await putProgress(reader.cookie, chapterId, { page: 3, tab: "tab-a", seq: 8 });
    await putProgress(reader.cookie, chapterId, { page: 5, tab: "tab-a", seq: 7 });
    expect((await historyOf(reader.cookie, chapterId)).map(({ page, finished }) => ({ page, finished }))).toEqual([{ page: 3, finished: true }]);
  });

  test("a read-through carried in where the account read more recently goes into the history too", async () => {
    const owner = await signedIn("contributor");
    const reader = await signedIn("reader");
    const chapterId = await aChapter(owner.cookie, await aSeries(owner.cookie), 4);
    const now = Date.now();
    await ProgressStore.save(reader.id, chapterId, 2, 4, new Date(now - 1_000));

    await call("POST", "/read/api/progress/merge", {
      entries: [{ chapter_id: chapterId, page: 4, finished: true, read_at: now - 3 * SITTING_GAP_MS }],
    }, { cookie: reader.cookie });
    const entries = await historyOf(reader.cookie, chapterId);
    expect(entries.map(({ page, finished }) => ({ page, finished }))).toEqual([{ page: 2, finished: false }, { page: 4, finished: true }]);
    expect(new Date(entries[1]!.read_at).getTime()).toBe(now - 3 * SITTING_GAP_MS);
  });
});

describe("deleting", () => {
  const rowsFor = async (chapterId: number) => ({
    progress: (await db.select().from(readingProgress).where(eq(readingProgress.chapterId, chapterId))).length,
    history: (await db.select().from(readingHistory).where(eq(readingHistory.chapterId, chapterId))).length,
  });

  test("a chapter, a series and an account each take their progress and history with them", async () => {
    const owner = await signedIn("contributor");
    const admin = await signedIn("admin");
    const reader = await signedIn("reader");
    const seriesId = await aSeries(owner.cookie);
    const byChapter = await aChapter(owner.cookie, seriesId, 2);
    const bySeries = await aChapter(owner.cookie, await aSeries(owner.cookie), 2);
    const byAccount = await aChapter(owner.cookie, seriesId, 2);
    for (const chapterId of [byChapter, bySeries, byAccount]) await save(reader.cookie, chapterId, 1);
    for (const chapterId of [byChapter, bySeries, byAccount]) expect(await rowsFor(chapterId)).toEqual({ progress: 1, history: 1 });

    expect((await call("DELETE", `/manage/api/chapters/${byChapter}`, undefined, { cookie: owner.cookie })).status).toBe(200);
    expect(await rowsFor(byChapter)).toEqual({ progress: 0, history: 0 });

    const seriesOf = (await call<{ chapter: { series_id: number } }>("GET", `/read/api/chapters/${bySeries}`, undefined, { cookie: reader.cookie })).body.chapter.series_id;
    expect((await call("DELETE", `/manage/api/series/${seriesOf}`, undefined, { cookie: owner.cookie })).status).toBe(200);
    expect(await rowsFor(bySeries)).toEqual({ progress: 0, history: 0 });

    expect((await call("DELETE", `/manage/api/users/${reader.id}`, undefined, { cookie: admin.cookie })).status).toBe(200);
    expect(await rowsFor(byAccount)).toEqual({ progress: 0, history: 0 });
  });
});
