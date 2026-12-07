/**
 * The reader's side of reading progress: a guest's places in this browser (client/lib/read-progress.ts), and how a
 * signed-in reader's place is sent as pages turn (client/lib/progress-saver.ts).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { CarryGate, ownerKnown, placesState } from "../client/lib/progress-gates";
import { issuedOrder, ProgressSaver } from "../client/lib/progress-saver";
import {
  allLocalProgress,
  carryLocalProgress,
  clearLocalProgress,
  localPlace,
  markLocalFinished,
  resumePage,
  saveLocalProgress,
  type MergeEntry,
} from "../client/lib/read-progress";
import { MAX_PAGE } from "../src/shared/reading";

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

  test("a stored page past what the server takes is nothing saved, so it can't fail the carry of the rest", () => {
    storage.setItem("read-progress-1", JSON.stringify({ page: MAX_PAGE + 1, finished: false, at: 100 }));
    storage.setItem("read-progress-2", String(MAX_PAGE + 1));
    storage.setItem("read-progress-3", JSON.stringify({ page: MAX_PAGE, finished: false, at: 200 }));
    expect(allLocalProgress().map((place) => place.chapterId)).toEqual([3]);
    expect(localPlace(1)).toBeNull();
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

  /** A saver that records what it sends (chapter, page, keepalive, seq), with its own session marker and count. */
  function recorder() {
    const sent: [number, number, boolean, number][] = [];
    const session = { epoch: 0 };
    const order = { tab: "tab-a", seq: 0 };
    const saver = new ProgressSaver(async (save) => {
      sent.push([save.chapterId, save.page, save.keepalive, save.seq]);
    }, DELAY, { session: () => session.epoch, order });
    return { sent, saver, session, order };
  }

  test("turns close together send only the page reached", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 1, 1);
    saver.at(1, 2, 1);
    saver.at(1, 3, 1);
    expect(sent).toEqual([]);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 3, false, 0]]);
  });

  test("the same page again is not sent twice, but going back to an earlier one is, numbered after it", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 5, 1);
    saver.flush();
    saver.at(1, 5, 1);
    await Bun.sleep(DELAY * 3);
    saver.at(1, 2, 1);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 5, false, 0], [1, 2, false, 1]]);
  });

  test("a page of another chapter sends the one waiting at once", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 9, 1);
    saver.at(2, 1, 1);
    expect(sent).toEqual([[1, 9, false, 0]]);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 9, false, 0], [2, 1, false, 1]]);
  });

  test("hiding the page sends what is waiting with keepalive; nothing waiting sends nothing", async () => {
    const { sent, saver } = recorder();
    saver.flush(true);
    saver.at(1, 4, 1);
    saver.flush(true);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([[1, 4, true, 0]]);
  });

  test("nothing waits behind a slow save: closing the tab sends the newest page at once, numbered after it", async () => {
    const sent: [number, boolean, number][] = [];
    const saver = new ProgressSaver(async (save) => {
      sent.push([save.page, save.keepalive, save.seq]);
      // Never answers, like a request still in flight
      await new Promise(() => undefined);
    }, DELAY, { order: { tab: "t", seq: 0 } });
    saver.at(1, 3, 1);
    saver.flush();
    saver.at(1, 4, 1);
    saver.flush(true);
    expect(sent).toEqual([[3, false, 0], [4, true, 1]]);
  });

  test("every saver in a tab counts on from the same number", () => {
    const order = { tab: "t", seq: 0 };
    const seqs: number[] = [];
    const send = async (save: { seq: number }) => void seqs.push(save.seq);
    const first = new ProgressSaver(send, DELAY, { order });
    first.at(1, 2, 1);
    first.flush();
    // The reader left and came back: a new saver, the same tab
    const second = new ProgressSaver(send, DELAY, { order });
    second.at(1, 3, 1);
    second.flush();
    expect(seqs).toEqual([0, 1]);
  });

  test("a save made in one session is not sent in another, even after its reader has gone", async () => {
    const { sent, saver, session } = recorder();
    saver.at(1, 4, 1);
    // Signed out and in as somebody else before the pause ran out; the reader's last act is the flush on leaving
    session.epoch++;
    saver.flush();
    saver.flush(true);
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([]);
  });

  test("each save names the account its page was reached as", () => {
    const accounts: number[] = [];
    const saver = new ProgressSaver(async (save) => void accounts.push(save.accountId), DELAY, { order: { tab: "t", seq: 0 } });
    saver.at(1, 2, 42);
    saver.flush();
    expect(accounts).toEqual([42]);
  });

  test("cancel drops what is waiting (the account changed)", async () => {
    const { sent, saver } = recorder();
    saver.at(1, 4, 1);
    saver.cancel();
    await Bun.sleep(DELAY * 3);
    expect(sent).toEqual([]);
  });
});

describe("carrying a guest's places into an account", () => {
  const placed = (chapterId: number, page: number, at: number) =>
    storage.setItem(`read-progress-${chapterId}`, JSON.stringify({ page, finished: false, at }));
  /** A server that takes every chapter it is sent. */
  const takesAll = (entries: MergeEntry[]) => ({ accepted: entries.map((entry) => entry.chapter_id), gone: [] });

  test("goes in batches until every place is carried, newest first, and forgets them here", async () => {
    for (let id = 1; id <= 5; id++) placed(id, 2, id * 100);
    const batches: number[][] = [];
    const done = await carryLocalProgress(async (entries) => {
      batches.push(entries.map((entry) => entry.chapter_id));
      return takesAll(entries);
    }, () => true, 2);
    expect(done).toBe(true);
    expect(batches).toEqual([[5, 4], [3, 2], [1]]);
    expect(allLocalProgress()).toEqual([]);
  });

  test("stops before the next batch once the account has changed, leaving the rest here", async () => {
    for (let id = 1; id <= 4; id++) placed(id, 2, id * 100);
    let same = true;
    const done = await carryLocalProgress(async (entries) => {
      same = false;
      return takesAll(entries);
    }, () => same, 2);
    expect(done).toBe(false);
    expect(allLocalProgress().map((place) => place.chapterId)).toEqual([2, 1]);
  });

  test("a place read again while its batch was on the way is newer, and stays", async () => {
    placed(7, 3, 100);
    await carryLocalProgress(async (entries) => {
      // Signed out meanwhile and read on as a guest
      saveLocalProgress(7, 8, 20);
      return takesAll(entries);
    }, () => true);
    expect(localPlace(7)).toMatchObject({ page: 8 });
  });

  test("only what the server took, or whose chapter is gone, is forgotten; what it skipped stays for later", async () => {
    for (const id of [1, 2, 3]) placed(id, 2, id * 100);
    // 1 is taken, 2 is a chapter that no longer exists, 3 is hidden from this account for now
    await carryLocalProgress(async () => ({ accepted: [1], gone: [2] }), () => true);
    expect(allLocalProgress().map((place) => place.chapterId)).toEqual([3]);
  });

  test("a refused or failed request rejects, stops, and forgets nothing it didn't finish", async () => {
    for (let id = 1; id <= 4; id++) placed(id, 2, id * 100);
    let calls = 0;
    await expect(carryLocalProgress(async (entries) => {
      // The second batch is refused: another tab signed this browser in as somebody else
      if (++calls === 2) throw new Error("this save was made for another account than the one signed in");
      return takesAll(entries);
    }, () => true, 2)).rejects.toThrow("another account");
    expect(calls).toBe(2);
    expect(allLocalProgress().map((place) => place.chapterId)).toEqual([2, 1]);
  });
});

describe("the third review", () => {
  const placed = (chapterId: number, page: number, at: number) =>
    storage.setItem(`read-progress-${chapterId}`, JSON.stringify({ page, finished: false, at }));

  test("a stored time that isn't a whole, non-negative number reads as unknown (0)", () => {
    for (const at of [-1, 1.5, "100", null, 1e300]) {
      storage.setItem("read-progress-9", JSON.stringify({ page: 2, finished: false, at }));
      expect(localPlace(9)?.at).toBe(0);
    }
  });

  test("places on the way are out of storage, so a second carry meanwhile can't send them too", async () => {
    placed(1, 2, 100);
    placed(2, 3, 200);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = carryLocalProgress(async (entries) => {
      await held;
      return { accepted: entries.map((entry) => entry.chapter_id), gone: [] };
    }, () => true);
    const seenBySecond: number[] = [];
    await carryLocalProgress(async (entries) => {
      seenBySecond.push(...entries.map((entry) => entry.chapter_id));
      return { accepted: [], gone: [] };
    }, () => true);
    expect(seenBySecond).toEqual([]);
    release();
    await first;
    expect(allLocalProgress()).toEqual([]);
  });

  test("a failed batch goes back as it was, unless the chapter was read again meanwhile", async () => {
    placed(1, 2, 100);
    placed(2, 3, 200);
    await expect(carryLocalProgress(async () => {
      saveLocalProgress(2, 9, 20);
      throw new Error("offline");
    }, () => true)).rejects.toThrow("offline");
    expect(localPlace(1)).toEqual({ chapterId: 1, page: 2, finished: false, at: 100 });
    expect(localPlace(2)).toMatchObject({ page: 9 });
  });

  test("closing the tab sends the last unanswered save again with keepalive, same number; an answered one isn't", async () => {
    const sent: [number, boolean, number][] = [];
    const answers: (() => void)[] = [];
    const saver = new ProgressSaver(async (save) => {
      sent.push([save.page, save.keepalive, save.seq]);
      if (!save.keepalive) await new Promise<void>((resolve) => answers.push(resolve));
    }, 20, { order: { tab: "t", seq: 0 } });
    saver.at(1, 3, 1);
    saver.flush();
    saver.flush(true);
    // Hidden and then closed: sent again once, not twice
    saver.flush(true);
    expect(sent).toEqual([[3, false, 0], [3, true, 0]]);

    saver.at(1, 4, 1);
    saver.flush();
    answers[1]!();
    await Bun.sleep(0);
    saver.flush(true);
    expect(sent).toEqual([[3, false, 0], [3, true, 0], [4, false, 1]]);
  });

  test("an unanswered save isn't sent again once the session has changed", () => {
    const sent: number[] = [];
    const session = { epoch: 0 };
    const saver = new ProgressSaver(async (save) => {
      sent.push(save.page);
      await new Promise(() => undefined);
    }, 20, { order: { tab: "t", seq: 0 }, session: () => session.epoch });
    saver.at(1, 3, 1);
    saver.flush();
    session.epoch++;
    saver.flush(true);
    expect(sent).toEqual([3]);
  });

  test("an unread mark names the highest number the tab has given out, or nothing before the first save", () => {
    const order = { tab: "t", seq: 0 };
    expect(issuedOrder(order)).toBeUndefined();
    order.seq = 7;
    expect(issuedOrder(order)).toEqual({ tab: "t", seq: 6 });
  });

  test("a guest is known only when the server said so; a failed /me is neither guest nor ready", () => {
    expect(ownerKnown({ accountId: null, loading: false, failed: false })).toBe(true);
    expect(ownerKnown({ accountId: null, loading: true, failed: false })).toBe(false);
    expect(ownerKnown({ accountId: null, loading: false, failed: true })).toBe(false);
    // An account the server named stays known through a failed refresh: a changed session is refused by the server
    expect(ownerKnown({ accountId: 4, loading: false, failed: true })).toBe(true);

    const idle = { isError: false, isSuccess: false };
    expect(placesState({ accountId: null, loading: false, failed: true }, idle)).toBe("error");
    expect(placesState({ accountId: null, loading: true, failed: false }, idle)).toBe("loading");
    expect(placesState({ accountId: null, loading: false, failed: false }, idle)).toBe("ready");
    expect(placesState({ accountId: 4, loading: false, failed: false }, idle)).toBe("loading");
    expect(placesState({ accountId: 4, loading: false, failed: false }, { isError: false, isSuccess: true })).toBe("ready");
    expect(placesState({ accountId: 4, loading: false, failed: false }, { isError: true, isSuccess: false })).toBe("error");
  });

  test("reads wait for a carry under way, and progress is asked again when it settles, failed or not", async () => {
    const gate = new CarryGate();
    const order: string[] = [];
    let finish: (ok: boolean) => void = () => undefined;
    const carry = gate.run(
      () => new Promise<void>((resolve, reject) => { finish = (ok) => (ok ? resolve() : reject(new Error("refused"))); }),
      () => order.push("settled"),
    );
    const read = gate.after(async () => void order.push("read"))();
    await Bun.sleep(0);
    expect(order).toEqual([]);
    finish(false);
    await carry;
    await read;
    expect(order).toEqual(["settled", "read"]);

    const ok = gate.run(async () => undefined, () => order.push("settled again"));
    await ok;
    expect(order.at(-1)).toBe("settled again");
  });
});

describe("the fourth review", () => {
  test("a read that waited on a carry is refused when the session changed meanwhile, or while it was asked", async () => {
    const session = { epoch: 0 };
    const gate = new CarryGate(() => session.epoch);
    let finish: () => void = () => undefined;
    void gate.run(() => new Promise<void>((resolve) => { finish = resolve; }), () => undefined);
    let asked = false;
    const waiting = gate.after(async () => {
      asked = true;
      return "first account's places";
    })();
    session.epoch++;
    finish();
    await expect(waiting).rejects.toThrow("somebody else");
    // Not even asked: the request would go out with the new account's cookie
    expect(asked).toBe(false);

    const during = gate.after(async () => {
      session.epoch++;
      return "answered for the old session";
    })();
    await expect(during).rejects.toThrow("somebody else");
    expect(await gate.after(async () => "same session")()).toBe("same session");
  });

  test("a guest reading a chapter again while its place is on the way keeps the read mark, if the carry fails", async () => {
    storage.setItem("read-progress-5", JSON.stringify({ page: 10, finished: true, at: 100 }));
    await expect(carryLocalProgress(async () => {
      // Signed out while the merge was pending, and opened the chapter again at page 2
      saveLocalProgress(5, 2, 10);
      throw new Error("offline");
    }, () => true)).rejects.toThrow("offline");
    expect(localPlace(5)).toMatchObject({ page: 2, finished: true });
  });

  test("marked unread while its place is on the way, it doesn't come back when the carry fails", async () => {
    storage.setItem("read-progress-6", JSON.stringify({ page: 10, finished: true, at: 100 }));
    await expect(carryLocalProgress(async () => {
      markLocalFinished(6, false, 10);
      throw new Error("offline");
    }, () => true)).rejects.toThrow("offline");
    expect(localPlace(6)).toBeNull();
  });
});

describe("the fifth review", () => {
  test("a carry settling its own place leaves a later carry's place of the same chapter alone", async () => {
    storage.setItem("read-progress-5", JSON.stringify({ page: 10, finished: true, at: 100 }));
    let acceptA: () => void = () => undefined;
    const carryA = carryLocalProgress(async (entries) => {
      await new Promise<void>((resolve) => { acceptA = resolve; });
      return { accepted: entries.map((entry) => entry.chapter_id), gone: [] };
    }, () => true);
    // A has page 10 on the way; the guest reads the chapter again, and carry B takes page 2
    saveLocalProgress(5, 2, 10);
    let failB: () => void = () => undefined;
    const carryB = carryLocalProgress(async () => {
      await new Promise<void>((resolve) => { failB = resolve; });
      throw new Error("offline");
    }, () => true);
    await Bun.sleep(0);
    acceptA();
    await carryA;
    failB();
    await expect(carryB).rejects.toThrow("offline");
    expect(localPlace(5)).toMatchObject({ page: 2, finished: true });
  });
});
