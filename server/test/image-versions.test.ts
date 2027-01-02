/**
 * Which version of each page image the Studio asks for (client/studio/editor/image-versions.ts): an address changes only
 * when its file may have, so a save reloads nothing and a burn reloads only what the render writes. And what the page
 * and workspace lists version their thumbnails by: `result_seq` and the cover page's size.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { imageVersions, listOriginalVersion, nextStageStamps, resultVersion, type ImageVersionInput, type StageStamp } from "../client/studio/editor/image-versions";
import { call, png, signedIn } from "./harness";

const stage = (name: string, status: string, updated_at: string): StageStamp => ({ stage: name, status, updated_at });

/** A page that ran through every stage, each at its own second. */
const ran: StageStamp[] = [
  stage("detect", "fresh", "2027-01-02 10:00:01"),
  stage("ocr", "fresh", "2027-01-02 10:00:02"),
  stage("translate", "fresh", "2027-01-02 10:00:03"),
  stage("clean_text", "fresh", "2027-01-02 10:00:04"),
  stage("render", "fresh", "2027-01-02 10:00:05"),
];
const base: ImageVersionInput = { stages: ran, resultSeq: 1, revision: 0, imagesNonce: 0 };

/** The versions after `steps`, each worked out from the stamps the one before left, as the editor's renders do. */
function after(...steps: ImageVersionInput[]) {
  let stamps = {};
  let versions = imageVersions(steps[0]!, stamps).versions;
  for (const step of steps) ({ stamps, versions } = imageVersions(step, stamps));
  return versions;
}

/** The images whose address differs between two sets of versions. */
const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).filter((image) => a[image] !== b[image]).sort();

describe("page image versions", () => {
  test("a block save, which marks the clean and render stages stale, changes no image's address", () => {
    const saved = ran.map((s) => (s.stage === "clean_text" || s.stage === "render" ? stage(s.stage, "stale", "2027-01-02 10:05:00") : s));
    // Saved again a minute later: the stale stages' rows are touched again, their files still not
    const again = saved.map((s) => (s.status === "stale" ? stage(s.stage, "stale", "2027-01-02 10:06:00") : s));
    expect(changed(after(base), after(base, { ...base, stages: saved }, { ...base, stages: again }))).toEqual([]);
  });

  test("a burn changes only what the render writes", () => {
    const burned = ran.map((s) => (s.stage === "render" ? stage("render", "fresh", "2027-01-02 10:07:00") : s));
    expect(changed(after(base), after(base, { ...base, stages: burned, resultSeq: 2 }))).toEqual(["render-overlay.png", "result.png"]);
  });

  test("a burn after the render went stale still reloads the result", () => {
    const stale = ran.map((s) => (s.stage === "render" ? stage("render", "stale", "2027-01-02 10:05:00") : s));
    const burned = ran.map((s) => (s.stage === "render" ? stage("render", "fresh", "2027-01-02 10:07:00") : s));
    const before = after(base, { ...base, stages: stale });
    expect(changed(before, after(base, { ...base, stages: stale }, { ...base, stages: burned, resultSeq: 2 }))).toEqual(["render-overlay.png", "result.png"]);
  });

  test("the editor's own rewrite of a cleaned page (a re-clean of some areas, a retouch) changes only the cleaned pages", () => {
    expect(changed(after(base), after(base, { ...base, imagesNonce: 1 }))).toEqual(["clean-sfx.png", "clean-text.png"]);
  });

  test("a rollback, which puts an older result back and publishes it, changes only the result", () => {
    expect(changed(after(base), after(base, { ...base, resultSeq: 2, revision: 3 }))).toEqual(["result.png"]);
  });

  test("a run from the start changes every image the detection leads to", () => {
    const rerun = ran.map((s) => stage(s.stage, "fresh", s.updated_at.replace("10:00", "11:00")));
    // clean-sfx.png has no stage in either: no SFX pass, no file
    expect(changed(after(base), after(base, { ...base, stages: rerun, resultSeq: 2 }))).toEqual(
      ["clean-text.png", "mask.png", "original.png", "overlay.png", "render-overlay.png", "result.png"],
    );
  });

  test("a stage with no row has no file, and is told apart from one that has", () => {
    const versions = after(base);
    expect(versions["clean-sfx.png"]).toStartWith("none");
    expect(after({ ...base, stages: [] })["overlay.png"]).toBe("none");
    expect(versions["overlay.png"]).not.toBe("none");
  });

  test("a page opened with a stage already stale versions it by what the row says", () => {
    const stale = ran.map((s) => (s.stage === "render" ? stage("render", "stale", "2027-01-02 10:05:00") : s));
    expect(after({ ...base, stages: stale })["render-overlay.png"]).toBe("2027-01-02 10:05:00");
  });

  test("working the stamps out again from their own answer changes nothing, as a render done twice must", () => {
    const stale = ran.map((s) => (s.stage === "render" ? stage("render", "stale", "2027-01-02 10:05:00") : s));
    const once = nextStageStamps(stale, nextStageStamps(ran, {}));
    expect(nextStageStamps(stale, once)).toEqual(once);
    const fresh = nextStageStamps(stale, {});
    expect(nextStageStamps(stale, fresh)).toEqual(fresh);
  });

  test("the lists version result.png as the editor does, and an original by the size it is stored with", () => {
    expect(after(base)["result.png"]).toBe(resultVersion({ revision: 0, result_seq: 1 }));
    expect(listOriginalVersion({ width: 0, height: 0 })).not.toBe(listOriginalVersion({ width: 40, height: 60 }));
  });
});

describe("what the lists version thumbnails by", () => {
  let cookie = "";
  beforeAll(async () => {
    ({ cookie } = await signedIn("contributor"));
  });

  test("a page's result_seq moves when its result is written; a workspace names its cover page's size", async () => {
    const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Versions ${crypto.randomUUID()}` }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png("#336699", 40, 60)], "1.png"));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
    const pageId = upload.body.pages[0]!.id;

    const listed = async () =>
      (await call<{ pages: { id: string; result_seq: number; has_result: boolean }[] }>("GET", `/studio/api/workspaces/${workspace.body.id}`, undefined, { cookie }))
        .body.pages.find((page) => page.id === pageId);
    expect(await listed()).toMatchObject({ result_seq: 0, has_result: false });

    // Locking a page nobody worked on writes its result (the original, with nothing found)
    const locked = await call<{ page: { result_seq: number; has_result: boolean } }>("POST", `/studio/api/pages/${pageId}/lock`, { locked: true }, { cookie });
    expect(locked.status).toBe(200);
    expect(locked.body.page).toMatchObject({ result_seq: 1, has_result: true });
    expect(await listed()).toMatchObject({ result_seq: 1, has_result: true });

    const workspaces = await call<{ id: number; first_page_id: string | null; first_page_size: { width: number; height: number } | null }[]>("GET", "/studio/api/workspaces", undefined, { cookie });
    expect(workspaces.body.find((w) => w.id === workspace.body.id)).toMatchObject({ first_page_id: pageId, first_page_size: { width: 40, height: 60 } });
  });
});
