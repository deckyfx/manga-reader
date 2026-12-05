/**
 * The reader's side of reading progress: a guest's places in this browser (client/lib/read-progress.ts), and how a
 * signed-in reader's place is sent as pages turn (client/lib/progress-saver.ts).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ProgressSaver } from "../client/lib/progress-saver";
import {
  allLocalProgress,
  clearLocalProgress,
  localPlace,
  markLocalFinished,
  resumePage,
  saveLocalProgress,
} from "../client/lib/read-progress";

/** A Storage that is a Map, so the code under test runs as in a browser. */
class MemoryStorage implements Storage {
  readonly kept = new Map<string, string>();
  get length() { return this.kept.size; }
  clear() { this.kept.clear(); }
  getItem(key: string) { return this.kept.get(key) ?? null; }
  key(index: number) { return [...this.kept.keys()][index] ?? null; }
  removeItem(key: string) { this.kept.delete(key); }
  setItem(key: string, value: string) { this.kept.set(key, value); }
}

const storage = new MemoryStorage();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
});
afterAll(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("a guest's places in this browser", () => {
  test("the latest page wins, the last page marks it read, and reading again keeps the mark", () => {
    saveLocalProgress(7, 3, 10);
    expect(localPlace(7)).toMatchObject({ page: 3, finished: false });
    saveLocalProgress(7, 10, 10);
    expect(localPlace(7)).toMatchObject({ page: 10, finished: true });
    saveLocalProgress(7, 2, 10);
    expect(localPlace(7)).toMatchObject({ page: 2, finished: true });
  });

  test("the bare page number earlier versions stored is still understood; junk is nothing saved", () => {
    storage.setItem("read-progress-4", "6");
    expect(localPlace(4)).toEqual({ chapterId: 4, page: 6, finished: false, at: 0 });
    for (const junk of ["", "1.5", "0", "{", '{"page":"3"}', "null"]) {
      storage.setItem("read-progress-5", junk);
      expect(localPlace(5)).toBeNull();
    }
  });

  test("marking by hand: read moves to the end, unread forgets", () => {
    markLocalFinished(3, true, 12);
    expect(localPlace(3)).toMatchObject({ page: 12, finished: true });
    markLocalFinished(3, false, 12);
    expect(localPlace(3)).toBeNull();
  });

  test("every place is listed newest first for carrying into an account, and can be cleared", () => {
    storage.setItem("read-progress-1", JSON.stringify({ page: 2, finished: false, at: 100 }));
    storage.setItem("read-progress-2", JSON.stringify({ page: 5, finished: true, at: 300 }));
    storage.setItem("read-progress-3", "4");
    storage.setItem("some-other-setting", "1");
    expect(allLocalProgress().map((place) => place.chapterId)).toEqual([2, 1, 3]);
    clearLocalProgress([1, 2, 3]);
    expect(allLocalProgress()).toEqual([]);
    expect(storage.getItem("some-other-setting")).toBe("1");
  });

  test("a chapter opens where it was left, or at the start when it was read to the end or nothing is saved", () => {
    expect(resumePage(undefined, 10)).toBe(1);
    expect(resumePage({ page: 4, finished: false }, 10)).toBe(4);
    expect(resumePage({ page: 4, finished: true }, 10)).toBe(4);
    expect(resumePage({ page: 10, finished: true }, 10)).toBe(1);
    // Pages removed since: the place is past the end, so it was read through
    expect(resumePage({ page: 12, finished: false }, 10)).toBe(1);
  });
});

describe("sending a signed-in reader's place", () => {
  const DELAY = 20;

  function recorder() {
    const sent: [number, number, boolean][] = [];
    const saver = new ProgressSaver(async (chapterId, page, keepalive) => {
      sent.push([chapterId, page, keepalive]);
    }, DELAY);
    return { sent, saver };
  }

  test("turns close together send only the page reached", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 1);
    saver.at(1, 2);
    saver.at(1, 3);
    expect(sent).toEqual([]);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 3, false]]);
  });

  test("the same page again is not sent twice, but going back to an earlier one is", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 5);
    saver.flush();
    saver.at(1, 5);
    await Bun.sleep(DELAY * 3);
    saver.at(1, 2);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 5, false], [1, 2, false]]);
  });

  test("a page of another chapter sends the one waiting at once", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 9);
    saver.at(2, 1);
    await Bun.sleep(0);
    expect(sent).toEqual([[1, 9, false]]);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 9, false], [2, 1, false]]);
  });

  test("hiding the page sends what is waiting with keepalive; nothing waiting sends nothing", async () => {
    const { sent, saver } = recorder();
    saver.flush(true);
    saver.at(1, 4);
    saver.flush(true);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 4, true]]);
  });

  test("saves go out one after another, so an older page can't land after a newer one", async () => {
    const landed: number[] = [];
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const saver = new ProgressSaver(async (_chapterId, page) => {
      if (page === 1) await slow;
      landed.push(page);
    }, DELAY);
    saver.at(1, 1);
    saver.flush();
    saver.at(1, 2);
    saver.flush();
    await Bun.sleep(DELAY);
    expect(landed).toEqual([]);
    release();
    await Bun.sleep(DELAY);
    expect(landed).toEqual([1, 2]);
  });

  test("cancel drops what is waiting (the account changed)", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 4);
    saver.cancel();
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([]);
  });
});
