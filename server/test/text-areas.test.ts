/**
 * Where two blocks' lettering areas meet: each keeps the room nearer itself, a block in the very same place as another
 * gives way to it rather than both losing everything, detection keeps one block per place, and deleting a block lets
 * the ones beside it have back the room it took.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { rectArea, storedArea } from "@/shared/typeset";
import { withoutRepeats } from "@/services/page-pipeline";
import { separateAreas } from "@/services/typeset-service";
import { PageStore } from "@/stores/page-store";
import { call, png, signedIn } from "./harness";

const filled = (mask: Uint8Array): number => mask.reduce((sum, v) => sum + v, 0);

describe("separating areas", () => {
  test("two blocks in the very same place: the later gives way, and the earlier keeps all its room", () => {
    const box = { x: 10, y: 10, w: 40, h: 80 };
    const first = { block: box, area: rectArea(box, false) };
    const second = { block: { ...box }, area: rectArea(box, false) };
    separateAreas([first, second]);
    expect(filled(first.area.mask)).toBe(40 * 80);
    expect(filled(second.area.mask)).toBe(0);
  });

  test("a block inside another: the larger keeps the room both boxes cover", () => {
    const outer = { block: { x: 0, y: 0, w: 200, h: 50 }, area: rectArea({ x: 0, y: 0, w: 200, h: 50 }, false) };
    const inner = { block: { x: 0, y: 0, w: 120, h: 50 }, area: rectArea({ x: 0, y: 0, w: 200, h: 50 }, false) };
    separateAreas([outer, inner]);
    // All of where both boxes are (the inner box) stays the outer block's; only the usual gap along the inner box's
    // edge, outside it, is nobody's
    for (let y = 0; y < 50; y++) for (let x = 0; x < 120; x++) expect(outer.area.mask[y * 200 + x]).toBe(1);
    expect(filled(inner.area.mask)).toBe(0);
  });

  test("neighbours still split what they share, nearer to each, with a gap between", () => {
    const left = { block: { x: 0, y: 0, w: 40, h: 40 }, area: rectArea({ x: 0, y: 0, w: 80, h: 40 }, false) };
    const right = { block: { x: 40, y: 0, w: 40, h: 40 }, area: rectArea({ x: 0, y: 0, w: 80, h: 40 }, false) };
    separateAreas([left, right]);
    expect(filled(left.area.mask)).toBeGreaterThan(0);
    expect(filled(right.area.mask)).toBeGreaterThan(0);
    expect(filled(left.area.mask) + filled(right.area.mask)).toBeLessThan(80 * 40);
  });
});

describe("detected blocks", () => {
  test("a second block of the same kind in the very same box is dropped; one of another kind is kept", () => {
    const blocks = [
      { kind: "text", x: 10, y: 20, w: 30, h: 40 },
      { kind: "text", x: 10, y: 20, w: 30, h: 40 },
      { kind: "sfx", x: 10, y: 20, w: 30, h: 40 },
    ];
    expect(withoutRepeats(blocks)).toEqual([blocks[0], blocks[2]]);
  });

  test("a piece of a larger block (the same line grouped again, in part) is dropped; a block beside it is kept", () => {
    const whole = { kind: "text", x: 64, y: 5, w: 770, h: 89 };
    const piece = { kind: "text", x: 66, y: 6, w: 508, h: 86 };
    const beside = { kind: "text", x: 700, y: 50, w: 200, h: 100 };
    expect(withoutRepeats([whole, piece, beside])).toEqual([whole, beside]);
  });
});

describe("deleting a block", () => {
  let cookie = "";
  beforeAll(async () => {
    ({ cookie } = await signedIn("contributor"));
  });

  test("takes away the areas found beside it, so they are found again with its room; others keep theirs", async () => {
    const workspace = await call<{ id: number }>("POST", "/studio/api/workspaces", { name: `Areas ${crypto.randomUUID()}` }, { cookie });
    const form = new FormData();
    form.append("files", new File([await png("#ffffff", 400, 300)], "1.png"));
    form.append("start_index", "0");
    const upload = await call<{ pages: { id: string }[] }>("POST", `/studio/api/workspaces/${workspace.body.id}/pages`, form, { cookie });
    const pageId = upload.body.pages[0]!.id;
    for (const box of [{ x: 20, y: 20, w: 100, h: 60 }, { x: 110, y: 20, w: 100, h: 60 }, { x: 300, y: 200, w: 60, h: 60 }]) {
      await call("POST", `/studio/api/pages/${pageId}/blocks`, { kind: "text", ...box, source_text: "あ", translated_text: "a" }, { cookie });
    }
    const job = (await PageStore.readJob(pageId))!;
    for (const block of job.blocks) block.area = storedArea(rectArea({ x: block.x - 16, y: block.y - 16, w: block.w + 32, h: block.h + 32 }, false));
    PageStore.writeJob(pageId, job);
    const [first, second, far] = job.blocks;

    const res = await call("DELETE", `/studio/api/pages/${pageId}/blocks/${second!.id}`, undefined, { cookie });
    expect(res.status).toBeLessThan(300);
    const after = (await PageStore.readJob(pageId))!;
    expect(after.blocks.find((b) => b.id === first!.id)?.area).toBeUndefined();
    expect(after.blocks.find((b) => b.id === far!.id)?.area).toBeDefined();
  });
});
