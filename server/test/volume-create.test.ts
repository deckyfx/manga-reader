/**
 * Making a volume answers which volume was made (`volume_id`), as making a chapter answers `chapter_id`, so the File
 * dialog can make a volume and put a new chapter straight into it.
 */
import { describe, expect, test } from "bun:test";
import { call, signedIn } from "./harness";

interface Detail {
  series: { id: number };
  volumes: { id: number; title: string; number: string | null; chapters: { id: number }[] }[];
  unsorted: unknown[];
  volume_id?: number;
  chapter_id?: number;
}

describe("making a volume", () => {
  test("answers the series as before, plus the id of the volume it made, which a chapter can then be made in", async () => {
    const { cookie } = await signedIn("contributor");
    const made = await call<Detail>("POST", "/manage/api/series", { title: `Volumes ${crypto.randomUUID()}` }, { cookie });
    const seriesId = made.body.series.id;
    // A volume there already, with the same title: only the answer's id can tell which is the new one
    await call("POST", "/manage/api/volumes", { series_id: seriesId, title: "Same", number: "1" }, { cookie });

    const volume = await call<Detail>("POST", "/manage/api/volumes", { series_id: seriesId, title: "Same", number: "2" }, { cookie });
    expect(volume.status).toBe(200);
    expect(volume.body.series.id).toBe(seriesId);
    expect(volume.body.volumes.map((entry) => entry.number)).toEqual(["1", "2"]);
    expect(volume.body.volume_id).toBe(volume.body.volumes[1]!.id);

    const chapter = await call<Detail>("POST", "/manage/api/chapters", { series_id: seriesId, volume_id: volume.body.volume_id, title: "In it", number: "5" }, { cookie });
    expect(chapter.status).toBe(200);
    expect(chapter.body.volumes[1]!.chapters.map((entry) => entry.id)).toEqual([chapter.body.chapter_id!]);
  });

  test("in a series that isn't there is a 404, with no id", async () => {
    const { cookie } = await signedIn("contributor");
    const res = await call<Detail>("POST", "/manage/api/volumes", { series_id: 987654321, title: "Nowhere" }, { cookie });
    expect(res.status).toBe(404);
    expect(res.body.volume_id).toBeUndefined();
  });
});
