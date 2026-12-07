/**
 * The Studio's editing helpers that hold no canvas: the undo stack typed text and styles now share with shapes and
 * masks (client/studio/canvas/history.ts), and choosing several blocks at once (client/studio/canvas/pick.ts).
 */
import { describe, expect, test } from "bun:test";
import { CommandHistory, type Command } from "../client/studio/canvas/history";
import { asPicking, blocksInArea, patchStyle, togglePick } from "../client/studio/canvas/pick";
import { undoPatch } from "../client/studio/editor/block-save";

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
    const block = { source_text: "元", source_edited: true, translated_text: null, translation_edited: false, include: false, style: { font_size: 20 } };
    expect(undoPatch(block, { translated_text: "Mine" })).toEqual({ translated_text: "", translation_edited: false });
    expect(undoPatch(block, { source_text: "直" })).toEqual({ source_text: "元", source_edited: true });
    expect(undoPatch(block, { include: true, style: null })).toEqual({ include: false, style: { font_size: 20 } });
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
