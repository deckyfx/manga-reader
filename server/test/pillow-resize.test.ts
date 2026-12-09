/**
 * The resize the OCR models were trained behind. The expected numbers are Pillow 11.3's own, for the same pixels:
 *
 *   Image.fromarray(source.reshape(4, 5, 3)).resize((7, 3), Image.BICUBIC)
 */
import { describe, expect, test } from "bun:test";
import { pillowResize } from "@/shared/pillow-resize";

/** Five by four pixels of hard edges, where an almost-right resize shows. */
const source = {
  data: Uint8Array.from({ length: 60 }, (_, i) => (i * i * 37 + 11 * i) % 256),
  width: 5,
  height: 4,
  channels: 3,
};

describe("resizing as Pillow does", () => {
  test("bicubic, wider and less tall", () => {
    const { data, width, height } = pillowResize(source, 7, 3, "bicubic");
    expect([width, height]).toEqual([7, 3]);
    expect(Array.from(data)).toEqual([
      6, 82, 159, 69, 131, 189, 131, 160, 190, 126, 137, 144, 51, 171, 215, 53, 209, 242, 96, 231, 231,
      60, 111, 108, 135, 167, 140, 204, 204, 143, 200, 181, 99, 119, 184, 172, 125, 127, 201, 177, 61, 191,
      148, 169, 75, 100, 102, 107, 61, 35, 113, 80, 31, 71, 169, 147, 145, 135, 169, 176, 52, 131, 168,
    ]);
  });

  test("bilinear, narrower and taller", () => {
    expect(Array.from(pillowResize(source, 2, 6, "bilinear").data)).toEqual([
      73, 99, 187, 68, 201, 221, 95, 158, 167, 92, 175, 203, 126, 200, 142, 126, 147, 181,
      162, 130, 122, 164, 142, 163, 122, 101, 107, 133, 131, 151, 72, 88, 97, 91, 121, 143,
    ]);
  });

  test("the same size is the same picture", () => {
    expect(pillowResize(source, 5, 4, "bicubic").data).toEqual(source.data);
  });
});
