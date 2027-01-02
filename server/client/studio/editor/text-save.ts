/**
 * Saving the text typed into the block window (the drafts in text-drafts.ts), for one opening of the page editor.
 *
 * Each save asked for carries the texts as they were typed and the revision they were written over, and the page it
 * belongs to, so it is saved whatever happens to the editor meanwhile: leaving the page empties the drafts, and a save
 * still waiting its turn then saves what it carries rather than finding nothing and saving nothing. While the editor is
 * still this opening, the save reads the draft when its turn comes instead, which holds what was typed since, a "Save
 * mine" rebase, or nothing (taken back, or saved by the save before it).
 *
 * A block's saves go one after another, across openings too, so each names the revision the one before it made. The
 * server refuses a save whose revision the block has moved on from (409): the draft is kept and marked for a choice.
 *
 * Page actions (Burn lettering, Translate, Publish…) wait on `settleAll`: it saves again every draft left unsaved by a
 * failure, windows already closed included, and refuses while a draft waits for the choice, so an action never runs on
 * the page's stored text while the page shows a draft.
 */
import { ApiError, type BlockPatch, type StudioPageDetail } from "../../api";
import { nextVisit } from "./block-save";
import { keepRefusedAway, useTextDrafts, type DraftedBlock, type DraftField, type TextDraft } from "./text-drafts";

/** The texts of a draft that were typed (a field left out wasn't). */
export type DraftTexts = Pick<TextDraft, DraftField>;

/** One save asked for: which block, which visit to its fields (one undo step), and what was typed then. */
export interface TextSaveTarget {
  blockId: number;
  /** The visit to the block's fields the save belongs to: the saves of one visit are one undo step. */
  visit: number;
  /** What was typed when the save was asked for: what is saved if the editor has moved on by its turn. */
  texts: DraftTexts;
  /** The revision those texts were written over. */
  rev: number;
}

/** What a text saver needs from the editor that made it. */
export interface TextSaverDeps {
  pageId: string;
  /** The editor's opening (see newOpening in text-drafts.ts). */
  opening: number;
  /** Saves a block's texts through the page's block save (the canvas's undo stack while it is open). */
  save: (blockId: number, patch: BlockPatch, step: { label: string; merge: string }) => Promise<StudioPageDetail>;
  /** The page as a save answered it. */
  changed: (detail: StudioPageDetail) => void;
  /** A save was refused because the block moved on: what it is now is read again, for the choice. */
  refused: () => void;
  /** Whether the page (as last read) still has the block; a draft over a deleted bubble is let go. */
  hasBlock: (blockId: number) => boolean;
  /** Whether the block is a sound effect, whose English is its new lettering (the undo step's label). */
  isSfx: (blockId: number) => boolean;
}

/** Why a page action didn't run: text typed over a bubble isn't saved. Shown as the action's failure. */
export class UnsavedTextError extends Error {
  constructor(message: string, readonly blockId: number | null = null, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnsavedTextError";
  }
}

/** What a refused save says, for one bubble or several. */
export function conflictMessage(count: number): string {
  return count === 1
    ? "A bubble's text wasn't saved: it changed on the page since you began typing. Choose Save mine or Take the page's in its Text tab first."
    : `${count} bubbles' texts weren't saved: they changed on the page since you began typing. Choose Save mine or Take the page's for each in its Text tab first.`;
}

/** A text save's label on the undo stack, by the fields it changes. */
export const saveLabel = (texts: DraftTexts, sfx: boolean): string =>
  texts.source_text !== undefined && texts.translated_text !== undefined ? "Edit text"
    : texts.source_text !== undefined ? "Edit source text"
    : sfx ? "Edit lettering" : "Edit translation";

/** The typed texts of a draft, without its revision or mark. */
const textsOf = (draft: TextDraft): DraftTexts => ({
  ...(draft.source_text !== undefined ? { source_text: draft.source_text } : {}),
  ...(draft.translated_text !== undefined ? { translated_text: draft.translated_text } : {}),
});

/**
 * Each block's saves, by page and block, one after another: each resolves to the revision its save made, or undefined
 * when it saved nothing or failed. Kept across openings, so a save asked for on a return visit waits for one still
 * landing from the visit before.
 */
const chains = new Map<string, Promise<Landed | undefined>>();

/** A revision a save made, and the opening of the editor whose save made it. */
interface Landed {
  rev: number;
  opening: number;
}

/**
 * The revision each block's last save made, by page and block. A save that runs after the editor has moved on can't ask
 * the drafts which revision it is over; once the block's chain has emptied it can't ask the save before it either, and
 * the revision it was typed over may be older than one this editor's own save made since. Revisions only go up.
 */
const landedRevs = new Map<string, Landed>();

/** Saves the block window's text for one opening of the page editor (see the file's comment). */
/** How many rounds of saves a page action waits through for text typed meanwhile (see TextSaver.settleAll). */
const SETTLE_ROUNDS = 3;

export class TextSaver {
  constructor(private readonly deps: TextSaverDeps) {}

  get opening(): number {
    return this.deps.opening;
  }

  /** Whether the drafts in the store are this opening's. */
  private here(): boolean {
    return useTextDrafts.getState().opening === this.deps.opening;
  }

  /**
   * Records `text` typed into `field` of `block` (as the page has it, not as shown) and gives the save to ask for, with
   * what is typed now.
   */
  type(block: DraftedBlock, field: DraftField, text: string, visit: number): TextSaveTarget {
    useTextDrafts.getState().type(this.deps.opening, block, field, text);
    return this.target(block.id, visit) ?? { blockId: block.id, visit, texts: { [field]: text }, rev: block.text_rev };
  }

  /** The save to ask for to save the block's draft as it is now, or null when there is none. */
  target(blockId: number, visit: number): TextSaveTarget | null {
    if (!this.here()) return null;
    const draft = useTextDrafts.getState().drafts.get(blockId);
    return draft ? { blockId, visit, texts: textsOf(draft), rev: draft.rev } : null;
  }

  /** "Save mine": the draft written over revision `rev`, the block's now. */
  keepMine(blockId: number, rev: number): void {
    useTextDrafts.getState().keepMine(this.deps.opening, blockId, rev);
  }

  /** "Take the page's": what was typed over the block is let go. */
  drop(blockId: number): void {
    useTextDrafts.getState().drop(this.deps.opening, blockId);
  }

  /**
   * Saves a draft once the block's save before it has landed. Rejects when it isn't saved: the server's failure, or an
   * UnsavedTextError when the block moved on (the draft is then marked for the choice) or the draft already waits for it.
   */
  send(target: TextSaveTarget): Promise<void> {
    const key = `${this.deps.pageId}:${target.blockId}`;
    const mine = (chains.get(key) ?? Promise.resolve(undefined)).then((landed) => this.run(target, landed));
    const rest = mine.catch(() => undefined);
    chains.set(key, rest);
    void rest.then(() => {
      if (chains.get(key) === rest) chains.delete(key);
    });
    return mine.then(() => {});
  }

  /**
   * A revision a save made, as one this opening's save may name: only one made by this opening or an earlier one. A
   * later visit's save is text typed after this, which an older edit still waiting mustn't overwrite by naming it.
   */
  private usable(landed: Landed | undefined): number | undefined {
    return landed && landed.opening <= this.deps.opening ? landed.rev : undefined;
  }

  /** One save, in its turn; `landed` is the revision the block's save before it made, if it saved. */
  private async run(target: TextSaveTarget, landed: Landed | undefined): Promise<Landed | undefined> {
    const { opening, save, changed, refused, isSfx } = this.deps;
    let texts: DraftTexts;
    let rev: number;
    if (this.here()) {
      // Still this opening: the draft as it is now, or nothing to save when it is gone (saved, or taken back)
      const draft = useTextDrafts.getState().drafts.get(target.blockId);
      if (!draft) return undefined;
      if (draft.conflict) throw new UnsavedTextError(conflictMessage(1), target.blockId);
      texts = textsOf(draft);
      rev = draft.rev;
    } else {
      // The editor has moved on (another page, or this one opened again): what was typed is saved as it was asked
      // for, over the revision the block's save before it made, which the drafts can no longer say
      texts = target.texts;
      rev = Math.max(this.usable(landed) ?? target.rev, this.usable(landedRevs.get(`${this.deps.pageId}:${target.blockId}`)) ?? target.rev, target.rev);
    }
    if (texts.source_text === undefined && texts.translated_text === undefined) return undefined;
    try {
      const detail = await save(target.blockId, { ...texts, rev }, {
        label: saveLabel(texts, isSfx(target.blockId)),
        merge: `text:${target.blockId}:${target.visit}`,
      });
      changed(detail);
      const answered = detail.blocks.find((b) => b.id === target.blockId);
      if (answered) {
        landedRevs.set(`${this.deps.pageId}:${target.blockId}`, { rev: answered.text_rev, opening });
        useTextDrafts.getState().settle(opening, answered);
      }
      return answered ? { rev: answered.text_rev, opening } : undefined;
    } catch (err) {
      // The block moved on since the typing began: kept, for the person to choose, and still a failure, so an action
      // waiting on the saves doesn't run over the page's text as if this had been saved
      if (err instanceof ApiError && err.status === 409) {
        // Refused after the editor moved on: kept for the page, and offered with the choice when it is next open (or
        // at once, in another opening of it that has nothing typed over the block), rather than lost with no word
        if (this.here()) useTextDrafts.getState().conflict(opening, target.blockId);
        else keepRefusedAway(this.deps.pageId, target.blockId, { ...texts, rev, conflict: true, from: opening });
        refused();
        throw new UnsavedTextError(conflictMessage(1), target.blockId, { cause: err });
      }
      throw err;
    }
  }

  /**
   * Waits for this page's text saves under way, then saves again every draft of this opening still unsaved (a failed
   * save leaves its draft, in a window that may be closed since). Rejects with an UnsavedTextError while any draft waits
   * for the person's choice after a refusal, or when a draft still can't be saved: an action must not run then.
   */
  async settleAll(): Promise<void> {
    // Text typed while a round's saves were out is a draft of its own, saved by the next round; a person still typing
    // after a few rounds is told so rather than have the action run over what they type
    for (let round = 0; round < SETTLE_ROUNDS; round++) {
      await this.settleRound();
      if (!this.here() || this.unsavedBlocks().length === 0) return;
    }
    throw new UnsavedTextError("A bubble's text is still being typed: try again once it is done", this.unsavedBlocks()[0]!);
  }

  /** This opening's drafts on bubbles that still exist, conflicts left out: what a round of saves leaves unsaved. */
  private unsavedBlocks(): number[] {
    return [...useTextDrafts.getState().drafts].filter(([blockId, draft]) => !draft.conflict && this.deps.hasBlock(blockId)).map(([blockId]) => blockId);
  }

  /** One round of {@link settleAll}: waits for the saves under way, then saves every draft left. */
  private async settleRound(): Promise<void> {
    const prefix = `${this.deps.pageId}:`;
    await Promise.all([...chains].filter(([key]) => key.startsWith(prefix)).map(([, chain]) => chain));
    if (!this.here()) return;
    const retries: { blockId: number; saved: Promise<void> }[] = [];
    for (const [blockId, draft] of useTextDrafts.getState().drafts) {
      // Its bubble was deleted: there is nothing to save it to, nor a window to choose in, refused or not
      if (!this.deps.hasBlock(blockId)) {
        this.drop(blockId);
        continue;
      }
      if (draft.conflict) continue;
      retries.push({ blockId, saved: this.send({ blockId, visit: nextVisit(), texts: textsOf(draft), rev: draft.rev }) });
    }
    const results = await Promise.allSettled(retries.map((retry) => retry.saved));
    const waiting = this.here() ? [...useTextDrafts.getState().drafts].filter(([, draft]) => draft.conflict) : [];
    if (waiting.length > 0) throw new UnsavedTextError(conflictMessage(waiting.length), waiting[0]![0]);
    const failed = results.findIndex((result) => result.status === "rejected");
    if (failed >= 0) {
      const reason: unknown = (results[failed] as PromiseRejectedResult).reason;
      const message = reason instanceof Error ? reason.message : String(reason);
      throw new UnsavedTextError(`A bubble's text couldn't be saved: ${message}`, retries[failed]!.blockId, { cause: reason });
    }
  }
}
