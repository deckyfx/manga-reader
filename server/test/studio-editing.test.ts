/**
 * The Studio's editing helpers that hold no canvas: the undo stack typed text and styles now share with shapes and
 * masks (client/studio/canvas/history.ts), and choosing several blocks at once (client/studio/canvas/pick.ts).
 */
import { describe, expect, test } from "bun:test";
import { CommandHistory, type Command } from "../client/studio/canvas/history";
import { asPicking, blocksInArea, patchStyle, togglePick } from "../client/studio/canvas/pick";
import { nextVisit, undoPatch } from "../client/studio/editor/block-save";
import { MAX_BLOCKS_AT_ONCE, tooManyBlocks } from "../src/shared/block-batch";
import { SaveQueue } from "../client/studio/editor/save-queue";

/** A server stand-in: one text, and commands that set it. */
function textOnServer(initial: string) {
  const server = { text: initial, writes: 0 };
  const set = (label: string, before: string, after: string, merge?: string, mergeWithin?: number): Command => ({
    label,
    merge,
    mergeWithin,
    undo: async () => {
      server.text = before;
      server.writes += 1;
    },
    redo: async () => {
      server.text = after;
      server.writes += 1;
    },
  });
  return { server, set };
}

describe("the undo stack", () => {
  test("saves of one stretch of typing are one step: undo goes back to before the first", async () => {
    const { server, set } = textOnServer("Ken runs.");
    const history = new CommandHistory(() => {});
    for (const [before, after] of [["Ken runs.", "Ken ru"], ["Ken ru", "Ken walks"], ["Ken walks", "Ken walks."]] as const) {
      server.text = after;
      history.push(set("Type lettering", before, after, "lettering:1:1"));
    }
    await history.undo();
    expect(server.text).toBe("Ken runs.");
    expect(history.canUndo).toBe(false);
    await history.redo();
    expect(server.text).toBe("Ken walks.");
  });

  test("another visit to the field, or another change between, is a step of its own", async () => {
    const { server, set } = textOnServer("a");
    const history = new CommandHistory(() => {});
    history.push(set("Type", "a", "b", "lettering:1:1"));
    history.push(set("Type", "b", "c", "lettering:1:2"));
    history.push(set("Move", "c", "c", undefined));
    history.push(set("Type", "c", "d", "lettering:1:2"));
    server.text = "d";
    await history.undo();
    expect(server.text).toBe("c");
    await history.undo();
    await history.undo();
    expect(server.text).toBe("b");
    await history.undo();
    expect(server.text).toBe("a");
  });

  test("nothing joins a step that was undone and redone", async () => {
    const { server, set } = textOnServer("a");
    const history = new CommandHistory(() => {});
    history.push(set("Type", "a", "b", "k"));
    await history.undo();
    await history.redo();
    history.push(set("Type", "b", "c", "k"));
    await history.undo();
    expect(server.text).toBe("b");
  });

  test("a style change joins the one before only within its time", async () => {
    let now = 0;
    const { server, set } = textOnServer("auto");
    const history = new CommandHistory(() => {}, 100, () => now);
    history.push(set("Style", "auto", "20px", "style:1", 1500));
    now = 1000;
    history.push(set("Style", "20px", "24px", "style:1", 1500));
    now = 4000;
    history.push(set("Style", "24px", "bold", "style:1", 1500));
    server.text = "bold";
    await history.undo();
    expect(server.text).toBe("24px");
    await history.undo();
    expect(server.text).toBe("auto");
  });

  test("a failed undo drops the history, which no longer matches the server", async () => {
    const history = new CommandHistory(() => {});
    history.push({ label: "x", undo: async () => { throw new Error("409"); }, redo: async () => {} });
    history.push({ label: "y", undo: async () => {}, redo: async () => {} });
    await history.undo();
    await expect(history.undo()).rejects.toThrow("409");
    expect([history.canUndo, history.canRedo]).toEqual([false, false]);
  });
});

describe("the undo stack and the work around it", () => {
  test("an undo or redo asked for before the page froze does nothing once its turn comes, and keeps its step", async () => {
    const { server, set } = textOnServer("a");
    const history = new CommandHistory(() => {});
    let frozen = false;
    history.frozen = () => frozen;
    history.push(set("Type", "a", "b"));
    server.text = "b";
    // Queued behind other work, as the canvas queues it; the page starts a run before that work ends
    let finishEarlier: () => void = () => {};
    const earlier = new Promise<void>((resolve) => { finishEarlier = resolve; });
    const undoing = earlier.then(() => history.undo());
    frozen = true;
    server.text = "the run's";
    finishEarlier();
    await undoing;
    expect(server.text).toBe("the run's");
    expect([history.canUndo, history.canRedo]).toEqual([true, false]);
    await history.redo();
    expect(server.text).toBe("the run's");
    // Thawed, the step is there to take
    frozen = false;
    await history.undo();
    expect(server.text).toBe("a");
    frozen = true;
    await history.redo();
    expect(server.text).toBe("a");
    expect(history.canRedo).toBe(true);
  });

  test("an undo whose answer comes after the history was cleared doesn't bring its step back", async () => {
    let answer: () => void = () => {};
    const history = new CommandHistory(() => {});
    history.push({ label: "Type", undo: () => new Promise<void>((resolve) => { answer = resolve; }), redo: async () => {} });
    const undoing = history.undo();
    // A find and replace changed the text meanwhile, and the editor forgot the steps that would put it back
    history.clear();
    answer();
    await undoing;
    expect([history.canUndo, history.canRedo]).toEqual([false, false]);
  });

  test("so does a redo", async () => {
    let answer: () => void = () => {};
    const history = new CommandHistory(() => {});
    history.push({ label: "Type", undo: async () => {}, redo: () => new Promise<void>((resolve) => { answer = resolve; }) });
    await history.undo();
    const redoing = history.redo();
    history.clear();
    answer();
    await redoing;
    expect([history.canUndo, history.canRedo]).toEqual([false, false]);
  });

  test("whether a save joins the step before is asked and pushed at one moment, and the two agree", async () => {
    let now = 0;
    const history = new CommandHistory(() => {}, 100, () => now);
    const step = { merge: "style:1", mergeWithin: 1500 };
    history.push({ label: "a", ...step, undo: async () => {}, redo: async () => {} });
    now = 1000;
    const at = history.time();
    expect(history.joins(step, at)).toBe(true);
    // The save's request took longer than the window: it still joins, as it was told it would
    now = 5000;
    history.push({ label: "b", ...step, undo: async () => { throw new Error("never run: it joined"); }, redo: async () => {} }, at);
    expect(history.undoLabel).toBe("b");
    expect(history.joins(step)).toBe(false);
    // One step, undone by the first save's undo: the second's would throw
    await history.undo();
    expect(history.canUndo).toBe(false);
  });

  test("what an undo sends back is the server's block, for the fields the save changes", () => {
    const block = {
      kind: "sfx" as const, source_text: "元", source_edited: true, needs_ocr: false, needs_translate: false, translated_text: null, translation_edited: false,
      include: false, include_edited: false, style: { font_size: 20 }, style_id: null, named_style: null,
    };
    expect(undoPatch(block, { translated_text: "Mine" })).toEqual({ translated_text: "", translation_edited: false });
    expect(undoPatch(block, { source_text: "直" })).toEqual({ source_text: "元", source_edited: true, needs_ocr: false });
    // A cleaning choice goes back with whose it was: here a sound-effect level's, not a person's
    expect(undoPatch(block, { include: true, style: null })).toEqual({ include: false, include_edited: false, style: { font_size: 20 } });
    // A new kind chose what is cleaned, read and translated too, and all of it goes back
    expect(undoPatch(block, { kind: "text" })).toEqual({ kind: "sfx", include: false, include_edited: false, needs_ocr: false, needs_translate: false });
    // A source text never read goes back unread, and waiting to be read
    expect(undoPatch({ ...block, source_text: null, source_edited: false, needs_ocr: true }, { source_text: "typed" }))
      .toEqual({ source_text: null, source_edited: false, needs_ocr: true });
    // A named style goes back as it was while the page may still name it; another workspace's goes back as its look
    const styled = { ...block, style: { rotation: 5 }, style_id: 7, named_style: { font: "italic" as const } };
    expect(undoPatch(styled, { style_id: 9, style: null })).toEqual({ style_id: 7, style: { rotation: 5 } });
    expect(undoPatch(styled, { style_id: 9, style: null }, (id) => id !== 7)).toEqual({ style_id: null, style: { font: "italic", rotation: 5 } });
  });

  test("visits to a field are numbered over the editor's life, not the field's", () => {
    const first = nextVisit();
    const second = nextVisit();
    expect(second).toBeGreaterThan(first);
  });
});

describe("choosing several blocks", () => {
  test("Shift-click adds to the selected block, and taking all but one out leaves it selected", () => {
    let state = togglePick({ selected: 3, picked: [] }, 5);
    expect(state).toEqual({ selected: null, picked: [3, 5] });
    state = togglePick(state, 7);
    expect(state).toEqual({ selected: null, picked: [3, 5, 7] });
    state = togglePick(state, 5);
    expect(state).toEqual({ selected: null, picked: [3, 7] });
    state = togglePick(state, 3);
    expect(state).toEqual({ selected: 7, picked: [] });
    expect(togglePick(state, 7)).toEqual({ selected: null, picked: [] });
    expect(togglePick({ selected: null, picked: [] }, 2)).toEqual({ selected: 2, picked: [] });
  });

  test("a change to more regions than one request takes is refused before it is tried", () => {
    expect(tooManyBlocks(MAX_BLOCKS_AT_ONCE)).toBeNull();
    expect(tooManyBlocks(MAX_BLOCKS_AT_ONCE + 1)).toBe(`At most ${MAX_BLOCKS_AT_ONCE} regions can be changed at once; ${MAX_BLOCKS_AT_ONCE + 1} are chosen`);
  });

  test("an area chooses every block it touches; one block is the ordinary selection", () => {
    const blocks = [
      { id: 1, x: 0, y: 0, w: 10, h: 10 },
      { id: 2, x: 20, y: 0, w: 10, h: 10 },
      { id: 3, x: 0, y: 50, w: 10, h: 10 },
    ];
    expect(blocksInArea(blocks, { x: 5, y: 5, w: 20, h: 2 })).toEqual([1, 2]);
    // Touching edges don't count: the rectangle has to reach inside the box
    expect(blocksInArea(blocks, { x: 10, y: 0, w: 10, h: 10 })).toEqual([]);
    expect(asPicking([3])).toEqual({ selected: 3, picked: [] });
    expect(asPicking([2, 1, 2])).toEqual({ selected: null, picked: [2, 1] });
    expect(asPicking([])).toEqual({ selected: null, picked: [] });
  });

  test("a style for several keeps each block's other settings, and unset ones go back to automatic", () => {
    expect(patchStyle({ font_size: 20, fill: "#ff0000" }, { align: "left" })).toEqual({ font_size: 20, fill: "#ff0000", align: "left" });
    expect(patchStyle(null, { font: "italic" })).toEqual({ font: "italic" });
    expect(patchStyle({ font_size: 20 }, { font_size: undefined })).toBeNull();
    expect(patchStyle({ font_size: 20, uppercase: false }, { uppercase: undefined })).toEqual({ font_size: 20 });
  });
});

/** A SaveQueue on a clock of its own, whose saves answer when told to. */
function queueOnHand(delay = 100) {
  const timers: { run: () => void; due: number }[] = [];
  let now = 0;
  const saved: string[] = [];
  const answers: (() => void)[] = [];
  const queue = new SaveQueue<{ text: string; visit: number }>(delay, {
    saving: () => {},
    error: () => {},
    setTimer: (run, ms) => {
      const timer = { run, due: now + ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      const at = timers.indexOf(timer as (typeof timers)[number]);
      if (at >= 0) timers.splice(at, 1);
    },
  });
  const save = (value: { text: string; visit: number }) => new Promise<void>((resolve) => {
    saved.push(`${value.visit}:${value.text}`);
    answers.push(resolve);
  });
  const schedule = (text: string, visit: number) => queue.schedule({ text, visit }, save, () => {}, { group: String(visit) });
  const tick = (ms: number) => {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.due <= now) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    }
  };
  /** Answers the oldest save still running, and lets what it starts begin. */
  const answer = async () => {
    answers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { queue, saved, schedule, tick, answer };
}

describe("saving typed text after a pause", () => {
  test("a flush saves what is waiting at once, after the save running", async () => {
    const { queue, saved, schedule, tick, answer } = queueOnHand();
    schedule("a", 1);
    tick(100);
    schedule("ab", 1);
    queue.flush();
    await answer();
    expect(saved).toEqual(["1:a", "1:ab"]);
    await answer();
    // Nothing more: the flush was used up
    schedule("abc", 1);
    await answer();
    expect(saved).toEqual(["1:a", "1:ab"]);
    tick(100);
    expect(saved).toEqual(["1:a", "1:ab", "1:abc"]);
  });

  test("a visit's text waiting behind a running save is saved as that visit's, apart from the next visit's", async () => {
    const { queue, saved, schedule, tick, answer } = queueOnHand();
    schedule("a", 1);
    tick(100);
    expect(saved).toEqual(["1:a"]);
    // Typed and left while "a" is still being saved: it waits
    schedule("ab", 1);
    queue.flush();
    // The field is entered again and typed in before that save ends
    schedule("abc", 2);
    expect(saved).toEqual(["1:a"]);
    await answer();
    // Visit 1's last text goes on its own, as visit 1's; visit 2's waits for its pause
    expect(saved).toEqual(["1:a", "1:ab"]);
    await answer();
    // The flush was for visit 1: visit 2's text still waits for its own pause
    expect(saved).toEqual(["1:a", "1:ab"]);
    tick(100);
    expect(saved).toEqual(["1:a", "1:ab", "2:abc"]);
  });

  test("within one visit, values typed meanwhile are one save", async () => {
    const { saved, schedule, tick, answer } = queueOnHand();
    schedule("a", 7);
    tick(50);
    schedule("ab", 7);
    tick(50);
    schedule("abc", 7);
    tick(100);
    expect(saved).toEqual(["7:abc"]);
    await answer();
  });
});

describe("a Lettering edit made after a shortcut press", () => {
  /**
   * The sequence: save A in flight, edit B waiting behind it, a shortcut press that waits for both, then edit C, which
   * waits for the press. `pressGroup` is the group C is given: the press's own (what the editor does) or B's.
   */
  async function sequence(pressGroup: string): Promise<"finished" | "stuck"> {
    const tracked: Promise<unknown>[] = [];
    let now = 0;
    const timers: { run: () => void; due: number }[] = [];
    const queue = new SaveQueue<{ name: string; afterPress: boolean }>(100, {
      saving: () => {},
      error: () => {},
      setTimer: (run, ms) => { const timer = { run, due: now + ms }; timers.push(timer); return timer; },
      clearTimer: (timer) => { const at = timers.indexOf(timer as (typeof timers)[number]); if (at >= 0) timers.splice(at, 1); },
    });
    const tick = (ms: number) => { now += ms; for (const t of [...timers]) if (t.due <= now) { timers.splice(timers.indexOf(t), 1); t.run(); } };
    let answerA!: () => void;
    let press: Promise<unknown> = Promise.resolve();
    const save = async (value: { name: string; afterPress: boolean }) => {
      if (value.name === "A") return new Promise<void>((resolve) => { answerA = resolve; });
      // An edit made after the press goes after it (`afterShortcuts`)
      if (value.afterPress) await press;
    };
    const track = (saving: Promise<unknown>) => void tracked.push(saving.catch(() => {}));
    queue.schedule({ name: "A", afterPress: false }, save, track, { group: "0" });
    tick(100);
    queue.schedule({ name: "B", afterPress: false }, save, track, { group: "0" });
    // The press: flushes B, and waits for every save made before it
    queue.flush();
    press = Promise.allSettled([...tracked]);
    queue.schedule({ name: "C", afterPress: true }, save, track, { group: pressGroup });
    queue.flush();
    answerA();
    const all = Promise.allSettled([press, ...tracked]).then(() => "finished" as const);
    return Promise.race([all, Bun.sleep(300).then(() => "stuck" as const)]);
  }

  test("goes in a save of its own, so it and the press don't wait on each other", async () => {
    expect(await sequence("1")).toBe("finished");
  });

  test("(folded into the edit from before the press, as before, they did)", async () => {
    expect(await sequence("0")).toBe("stuck");
  });
});
