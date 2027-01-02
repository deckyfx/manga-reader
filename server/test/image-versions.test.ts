/**
 * Which version of each page image the Studio asks for (client/studio/editor/image-versions.ts): every image but the
 * result by its file, as the page detail reports it (src/plugins/studio/image-versions.ts), so an address changes when
 * its file was written and only then, whoever wrote it; the result by `result_seq`. And what the page and workspace
 * lists version their thumbnails by: `result_seq` and the cover page's size.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { imageVersions, listOriginalVersion, resultVersion, type ImageVersionInput } from "../client/studio/editor/image-versions";
import { NO_FILE_VERSION } from "@/plugins/studio/image-versions";
import { pageDir } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

/** A page that ran through every stage without a sound-effect pass. */
const files: ImageVersionInput["files"] = {
  "original.png": "1000-10",
  "overlay.png": "1001-11",
  "mask.png": "1001-12",
  "clean-text.png": "1002-13",
  "clean-sfx.png": NO_FILE_VERSION,
  "render-overlay.png": "1003-14",
};
const base: ImageVersionInput = { files, resultSeq: 1, revision: 0 };

/** The images whose address differs between two sets of versions. */
const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys(a).filter((image) => a[image] !== b[image]).sort();

describe("page image versions", () => {
  test("each image but the result is at its file's version", () => {
    const versions = imageVersions(base);
    for (const [image, version] of Object.entries(files)) expect(versions[image as keyof typeof files]).toBe(version);
  });

  test("a file rewritten behind its stage's back (an area re-cleaned here or in another tab) changes only its own address", () => {
    const recleaned = { ...base, files: { ...files, "clean-text.png": "1090-13" } };
    expect(changed(imageVersions(base), imageVersions(recleaned))).toEqual(["clean-text.png"]);
  });

  test("a burn changes only what the render writes", () => {
    const burned = { ...base, files: { ...files, "render-overlay.png": "1100-15" }, resultSeq: 2 };
    expect(changed(imageVersions(base), imageVersions(burned))).toEqual(["render-overlay.png", "result.png"]);
  });

  test("a rollback, which puts an older result back and publishes it, changes only the result", () => {
    expect(changed(imageVersions(base), imageVersions({ ...base, resultSeq: 2, revision: 3 }))).toEqual(["result.png"]);
  });

  test("the lists version result.png as the editor does, and an original by the size it is stored with", () => {
    expect(imageVersions(base)["result.png"]).toBe(resultVersion({ revision: 0, result_seq: 1 }));
    expect(listOriginalVersion({ width: 0, height: 0 })).not.toBe(listOriginalVersion({ width: 40, height: 60 }));
  });
});

describe("what the page detail versions its images by", () => {
  let cookie = "";
  beforeAll(async () => {
    ({ cookie } = await signedIn("contributor"));
  });

  test("each file as it is: none while missing, and a new version whenever it is written, not when a stage goes stale", async () => {
    const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `File versions ${crypto.randomUUID()}` }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png("#336699", 40, 60)], "1.png"));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
    const pageId = upload.body.pages[0]!.id;
    type Detail = { image_versions: Record<string, string> };
    const versions = async () => (await call<Detail>("GET", `/studio/api/pages/${pageId}`, undefined, { cookie })).body.image_versions;

    const first = await versions();
    expect(first["original.png"]).not.toBe(NO_FILE_VERSION);
    expect(first["clean-text.png"]).toBe(NO_FILE_VERSION);
    // Nothing written: the same versions
    expect(await versions()).toEqual(first);

    // Written (a clean pass, a re-clean of some areas, a patch put back: whatever wrote it)
    const cleaned = join(pageDir(pageId), "clean-text.png");
    await Bun.write(cleaned, await png("#ffffff", 40, 60));
    const written = await versions();
    expect(written["clean-text.png"]).not.toBe(NO_FILE_VERSION);
    expect(written["original.png"]).toBe(first["original.png"]);

    // Written again, a moment later: a new version, though no stage row moved
    await Bun.sleep(5);
    await Bun.write(cleaned, await png("#eeeeee", 40, 60));
    expect((await versions())["clean-text.png"]).not.toBe(written["clean-text.png"]);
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
