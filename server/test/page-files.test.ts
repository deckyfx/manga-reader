import { describe, expect, test } from "bun:test";
import { pageLevel, pickPageFiles } from "@/shared/page-files";

describe("pickPageFiles", () => {
  test("images at the top are the pages, sorted as names read, and folders beside them are left", () => {
    const picked = pickPageFiles(["10.png", "2.jpg", "1.webp", "notes.txt", "extra/3.png"]);
    expect(picked.pages).toEqual(["1.webp", "2.jpg", "10.png"]);
    expect(picked.folder).toBeNull();
    expect(picked.left).toBe(2);
  });

  test("a top with no image and one folder is read one level down, and only that level", () => {
    const picked = pickPageFiles(["Chapter 12/002.png", "Chapter 12/001.png", "Chapter 12/bonus/003.png", "readme.txt"]);
    expect(picked.pages).toEqual(["Chapter 12/001.png", "Chapter 12/002.png"]);
    expect(picked.folder).toBe("Chapter 12");
    expect(picked.left).toBe(2);
  });

  test("two folders at the top give nothing: which one is the chapter isn't guessed", () => {
    expect(pickPageFiles(["a/1.png", "b/1.png"]).pages).toEqual([]);
  });

  test("a folder with no images of its own is no chapter: the one folder of images is read", () => {
    const picked = pickPageFiles(["a/1.png", "b/deep/2.png", "c/notes.txt"]);
    expect(picked.folder).toBe("a");
    expect(picked.pages).toEqual(["a/1.png"]);
  });

  test("a single folder holding only folders gives nothing: nothing deeper is read", () => {
    expect(pickPageFiles(["outer/inner/1.png", "outer/inner/2.png"]).pages).toEqual([]);
  });

  test("resource forks and hidden files are not pages and don't count as a second folder", () => {
    const picked = pickPageFiles(["ch/1.png", "__MACOSX/ch/._1.png", ".DS_Store", "ch/.hidden.png"]);
    expect(picked.pages).toEqual(["ch/1.png"]);
    expect(picked.folder).toBe("ch");
  });

  test("backslashes and a leading ./ are read as the same paths", () => {
    expect(pickPageFiles(["./ch\\2.png", "./ch\\1.png"]).pages).toEqual(["ch/1.png", "ch/2.png"]);
  });
});

describe("pageLevel", () => {
  test("decides from the top's listing alone", () => {
    expect(pageLevel(["1.png"], ["x"])).toEqual({ take: "top" });
    expect(pageLevel(["info.txt"], ["x"])).toEqual({ take: "folder", folder: "x" });
    expect(pageLevel([], ["x", "y"])).toEqual({ take: "none" });
    expect(pageLevel([], [])).toEqual({ take: "none" });
  });
});
