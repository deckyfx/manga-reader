/**
 * "Create as one-shot" in the File dialog: a series and its one chapter, "Oneshot", made together, the series tagged
 * `oneshot`, and the pages filed in through the route every chapter uses. It ends as "Create series" then a chapter
 * named "Oneshot" would.
 */
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@/db/index";
import { series } from "@/db/schema";
import { MAX_SERIES_TAGS, withOneshotTag } from "@/shared/tags";
import { SeriesStore } from "@/stores/library-store";
import { call, png, signedIn } from "./harness";

interface Detail {
  series: { id: number; title: string; status: string; adult: boolean; tags: string[]; reading_direction: string };
  volumes: unknown[];
  unsorted: { id: number; title: string; number: string | null; sort_order: number; volume_id: number | null }[];
  chapter_id: number;
  oneshot_tag?: "added" | "present" | "full";
}

/** A workspace of two uploaded pages. */
async function workspace(cookie: string): Promise<number> {
  const made = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: "A one-shot" }, { cookie });
  const form = new FormData();
  for (const name of ["a.png", "b.png"]) form.append("files", new File([await png()], name));
  form.append("start_index", "0");
  await call("POST", `/studio/api/workspaces/${made.body.id}/pages`, form, { cookie });
  return made.body.id;
}

/** What two series have in common when they were made the same way: everything but ids, titles and times. */
const shape = (d: Detail) => ({
  series: { status: d.series.status, adult: d.series.adult, tags: d.series.tags, reading_direction: d.series.reading_direction },
  volumes: d.volumes,
  unsorted: d.unsorted.map(({ title, number, sort_order, volume_id }) => ({ title, number, sort_order, volume_id })),
});

describe("a one-shot", () => {
  test("is a series tagged oneshot with one chapter, Oneshot, filed as the usual way would file it", async () => {
    const { cookie } = await signedIn("contributor");
    const made = await call<Detail>("POST", "/manage/api/series/oneshot", { title: `One ${crypto.randomUUID()}`, tags: ["Romance", "school"], adult: true }, { cookie });
    expect(made.status).toBe(200);
    expect(made.body.oneshot_tag).toBe("added");
    expect(made.body.series.tags).toEqual(["oneshot", "romance", "school"]);
    expect(made.body.unsorted).toEqual([expect.objectContaining({ id: made.body.chapter_id, title: "Oneshot", number: "1", sort_order: 1, volume_id: null })]);

    // The usual way: "Create series", then a chapter named Oneshot, numbered as the dialog numbers a new series' first
    const usual = await call<Detail>("POST", "/manage/api/series", { title: `Two ${crypto.randomUUID()}`, tags: ["romance", "school", "oneshot"], adult: true }, { cookie });
    const chapter = await call<Detail>("POST", "/manage/api/chapters", { series_id: usual.body.series.id, title: "Oneshot", number: "1" }, { cookie });
    expect(shape(made.body)).toEqual(shape(chapter.body));

    // Filed in through the route any chapter's pages go through
    const filed = await call("POST", `/studio/api/workspaces/${await workspace(cookie)}/file`, { chapter_id: made.body.chapter_id }, { cookie });
    expect(filed.status).toBe(200);
    expect(filed.body).toMatchObject({ filed: 2, skipped: [] });
  });

  test("keeps a tag that says one-shot already, and the person's tags when there is no room", async () => {
    const { cookie } = await signedIn("contributor");
    const said = await call<Detail>("POST", "/manage/api/series/oneshot", { title: `Said ${crypto.randomUUID()}`, tags: ["format:One-Shot"] }, { cookie });
    expect([said.body.oneshot_tag, said.body.series.tags]).toEqual(["present", ["format:one-shot"]]);

    const full = Array.from({ length: MAX_SERIES_TAGS }, (_, i) => `tag ${i}`);
    const crowded = await call<Detail>("POST", "/manage/api/series/oneshot", { title: `Full ${crypto.randomUUID()}`, tags: full }, { cookie });
    expect(crowded.body.oneshot_tag).toBe("full");
    expect(crowded.body.series.tags.toSorted()).toEqual(full.toSorted());

    for (const tag of ["oneshot", "OneShot", "one shot", "one_shot", "genre:oneshot"]) expect([tag, withOneshotTag([tag]).added]).toEqual([tag, "present"]);
    expect(withOneshotTag(["shot"]).tags).toEqual(["shot", "oneshot"]);
  });

  test("leaves no series behind when its chapter can't be made", () => {
    const title = `Half ${crypto.randomUUID()}`;
    // A chapter the database refuses: no title
    expect(() => SeriesStore.insertWithChapter({ title }, ["oneshot"], { title: null as unknown as string, number: "1" })).toThrow();
    expect(db.select().from(series).where(eq(series.title, title)).all()).toEqual([]);
  });

  test("is a contributor's to make", async () => {
    const { cookie } = await signedIn("reader");
    expect((await call("POST", "/manage/api/series/oneshot", { title: "Not mine" }, { cookie })).status).toBe(403);
  });
});
