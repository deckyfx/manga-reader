/**
 * The browser-safe half of Baberu (shared/baberu.ts), which the server and the extension both run: the files it pins
 * and the pixels it hands the vision graph.
 */
import { describe, expect, test } from "bun:test";
import { BABERU_FILES, BABERU_REPO, BABERU_REVISION, BABERU_SIZE, baberuFileUrl, baberuInput, rgbaToRgb } from "@/shared/baberu";
import { OCR_ENGINES, PINNED_MODELS } from "@/shared/model-pins";

describe("the files the extension downloads", () => {
  test("are the server's own Baberu files, at the server's pin", () => {
    expect(BABERU_FILES.map((f) => f.path)).toEqual([...OCR_ENGINES.baberu.files]);
    expect(BABERU_REPO).toBe(OCR_ENGINES.baberu.repo);
    expect(BABERU_REVISION).toBe(PINNED_MODELS[BABERU_REPO]!.revision);
  });

  test("each carries a published hash to check it by", () => {
    for (const file of BABERU_FILES) expect(file.sha256 ?? file.gitOid).toMatch(/^[0-9a-f]{40,64}$/);
  });

  test("come from the pinned commit, not main", () => {
    expect(baberuFileUrl(BABERU_FILES[0]!)).toBe(`https://huggingface.co/${BABERU_REPO}/resolve/${BABERU_REVISION}/onnx/vision_int4.onnx`);
  });
});

describe("baberuInput", () => {
  test("stretches to 224×224, normalises with ImageNet's statistics, channel by channel", () => {
    // A 2×1 crop: red, then blue
    const { pixels } = baberuInput({ data: Uint8Array.from([255, 0, 0, 0, 0, 255]), width: 2, height: 1, channels: 3 });
    const plane = BABERU_SIZE * BABERU_SIZE;
    expect(pixels).toHaveLength(3 * plane);
    // Top-left is red: R high, B low; top-right is blue
    expect(pixels[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
    expect(pixels[2 * plane]).toBeCloseTo((0 - 0.406) / 0.225, 4);
    expect(pixels[BABERU_SIZE - 1]).toBeCloseTo((0 - 0.485) / 0.229, 4);
    expect(pixels[2 * plane + BABERU_SIZE - 1]).toBeCloseTo((1 - 0.406) / 0.225, 4);
  });

  test("refuses anything but RGB", () => {
    expect(() => baberuInput({ data: new Uint8Array(4), width: 1, height: 1, channels: 4 })).toThrow("3 channels");
  });
});

test("rgbaToRgb drops alpha, as sharp's removeAlpha does", () => {
  expect([...rgbaToRgb(Uint8ClampedArray.from([1, 2, 3, 0, 4, 5, 6, 255]), 2, 1).data]).toEqual([1, 2, 3, 4, 5, 6]);
});
