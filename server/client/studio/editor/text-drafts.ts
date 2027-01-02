/**
 * Text typed into the block window and not saved yet, kept beside the page's block data rather than inside a field.
 *
 * The page query's cache holds each block as the server last said it was; this store holds, per block, only the texts
 * somebody changed and the text revision (`text_rev`) they were written over. What every view shows — the canvas's
 * lettering, the panel's row, the window — is the block with its draft laid over it (`withDrafts`), so typing redraws
 * the page at once, and a refetch of the page (a poll, a run finishing) can't undo a preview, since it replaces only
 * what is under the draft.
 *
 * A save names the draft's revision; the server refuses it (409) when the block has moved on since (a run, the script
 * page, another tab). The draft is then kept and marked, and the person chooses: save theirs over the block's new text
 * (`keepMine`, which rebases it on that revision) or take the block's (`drop`). Pure functions first, for tests; the
 * store after.
 */
import { create } from "zustand";

/** The two texts a person types: the Japanese, and the English (or a sound effect's new lettering). */
export type DraftField = "source_text" | "translated_text";

/** What is typed over one block: the fields changed (a field left out wasn't), and the revision they were written over. */
export interface TextDraft {
  source_text?: string;
  translated_text?: string;
  /** The block's `text_rev` when the typing began, moved on by each of this draft's own saves. */
  rev: number;
  /** The server refused its save: the block changed since `rev`. Cleared by a choice. */
  conflict?: boolean;
  /**
   * The opening of the editor it was typed in, when that isn't the one holding it now: text refused after its editor
   * moved on, offered again later. Of two such texts for a block, the later opening's is the newer. Typing over it, or
   * choosing, makes it this opening's.
   */
  from?: number;
}

export type Drafts = ReadonlyMap<number, TextDraft>;

/** The parts of a block the drafts read and lay themselves over. */
export interface DraftedBlock {
  id: number;
  source_text: string | null;
  translated_text: string | null;
  text_rev: number;
}

const hasText = (draft: TextDraft): boolean => draft.source_text !== undefined || draft.translated_text !== undefined;

/**
 * The blocks as they are shown: each with its draft's texts over its own. The same array comes back when no draft
 * applies, so what is worked out from it (the lettering plan) isn't worked out again for nothing.
 */
export function withDrafts<B extends DraftedBlock>(blocks: B[], drafts: Drafts): B[] {
  if (drafts.size === 0 || !blocks.some((block) => drafts.has(block.id))) return blocks;
  return blocks.map((block) => {
    const draft = drafts.get(block.id);
    if (!draft) return block;
    return {
      ...block,
      ...(draft.source_text !== undefined ? { source_text: draft.source_text } : {}),
      ...(draft.translated_text !== undefined ? { translated_text: draft.translated_text } : {}),
    };
  });
}

/**
 * A page as it is shown: its blocks with what is typed over them (see withDrafts), everything else as the server sent
 * it. The same page comes back when nothing is typed over it.
 */
export function shownPage<P extends { blocks: DraftedBlock[] }>(page: P | undefined, drafts: Drafts): P | undefined {
  if (!page) return page;
  const blocks = withDrafts(page.blocks, drafts) as P["blocks"];
  return blocks === page.blocks ? page : { ...page, blocks };
}

/**
 * The drafts after `text` was typed into `field` of `block` (as the page data has it now). A draft begun now is written
 * over the block's revision as shown; one already there keeps its own. Even text typed back to what the page shows
 * stays a draft until a save says so (`settleDraft`): an earlier save still on its way may be about to change the page.
 */
export function typeDraft(drafts: Drafts, block: DraftedBlock, field: DraftField, text: string): Drafts {
  const current = drafts.get(block.id);
  const draft: TextDraft = { ...(current ?? { rev: block.text_rev }), [field]: text };
  delete draft.from;
  return new Map(drafts).set(block.id, draft);
}

/**
 * The drafts after one of this block's saves landed, with the block as the server answered. What the answer holds
 * is no longer a draft; what was typed since stays, written over the revision that save made.
 */
export function settleDraft(drafts: Drafts, saved: DraftedBlock): Drafts {
  const current = drafts.get(saved.id);
  if (!current) return drafts;
  const draft: TextDraft = { ...current, rev: saved.text_rev };
  delete draft.conflict;
  for (const field of ["source_text", "translated_text"] as const) {
    if (draft[field] !== undefined && draft[field] === (saved[field] ?? "")) delete draft[field];
  }
  const next = new Map(drafts);
  if (hasText(draft)) next.set(saved.id, draft);
  else next.delete(saved.id);
  return next;
}

/** The drafts after the server refused a block's save because the block moved on: kept, and marked for a choice. */
export function conflictDraft(drafts: Drafts, blockId: number): Drafts {
  const current = drafts.get(blockId);
  if (!current) return drafts;
  return new Map(drafts).set(blockId, { ...current, conflict: true });
}

/**
 * "Save mine": the draft written over the block's revision now (`rev`, as the page shows it), so its next save replaces
 * the new text knowingly rather than being refused again.
 */
export function rebaseDraft(drafts: Drafts, blockId: number, rev: number): Drafts {
  const current = drafts.get(blockId);
  if (!current) return drafts;
  const draft: TextDraft = { ...current, rev };
  delete draft.conflict;
  delete draft.from;
  return new Map(drafts).set(blockId, draft);
}

/** The drafts without this block's ("Take the page's": what was typed over it is let go). */
export function dropDraft(drafts: Drafts, blockId: number): Drafts {
  if (!drafts.has(blockId)) return drafts;
  const next = new Map(drafts);
  next.delete(blockId);
  return next;
}

/** Counts the openings of the page editor, so each has drafts of its own (see `newOpening`). */
let openings = 0;

/**
 * A new opening of the page editor. Drafts belong to one opening, not to a page: leaving a page and coming back opens
 * it afresh, and a save answered for the first visit must not settle, mark or drop what is typed in the second.
 */
export const newOpening = (): number => ++openings;

interface DraftState {
  /** The page the drafts are typed over. */
  pageId: string | null;
  /** The opening of the editor they belong to (0: none yet): a save landing for another changes nothing here. */
  opening: number;
  drafts: Drafts;
  /** A page opens with nothing typed over it. */
  open: (pageId: string, opening: number) => void;
  type: (opening: number, block: DraftedBlock, field: DraftField, text: string) => void;
  settle: (opening: number, saved: DraftedBlock) => void;
  conflict: (opening: number, blockId: number) => void;
  keepMine: (opening: number, blockId: number, rev: number) => void;
  drop: (opening: number, blockId: number) => void;
}

/**
 * Text whose save was refused (the block had changed) after its editor had moved on, by page and block: offered again,
 * as a refused draft waiting for the choice, when the page is next opened. Kept in this browser tab's memory only.
 */
const refusedAway = new Map<string, Map<number, TextDraft>>();

/**
 * Whether `incoming`, text refused after its editor moved on (so it names `from`), is newer than `held` for the same
 * block. A draft without `from` was typed in the opening holding it, `holder`, which is later than any opening whose
 * refusal arrives there. Within one opening a block's saves run one after another, so a later refusal is a later edit.
 */
const newerThan = (incoming: TextDraft, held: TextDraft | undefined, holder: number): boolean =>
  !held || (incoming.from ?? 0) >= (held.from ?? holder);

/** Puts `draft` among the texts kept for `pageId` unless a newer one for that block is kept there already. */
function keepAway(pageId: string, blockId: number, draft: TextDraft): void {
  const kept = refusedAway.get(pageId) ?? new Map<number, TextDraft>();
  if (newerThan(draft, kept.get(blockId), Infinity)) kept.set(blockId, draft);
  refusedAway.set(pageId, kept);
}

/**
 * Keeps text refused after its editor moved on (`draft.from` names that opening). The page open in another opening
 * takes it at once, unless what is there for that block is newer (typed there, or refused from a later opening); any
 * other page gets it when next opened.
 */
export function keepRefusedAway(pageId: string, blockId: number, draft: TextDraft): void {
  const state = useTextDrafts.getState();
  if (state.pageId === pageId && state.opening !== 0) {
    if (newerThan(draft, state.drafts.get(blockId), state.opening)) {
      useTextDrafts.setState({ drafts: new Map(state.drafts).set(blockId, draft) });
    }
    return;
  }
  keepAway(pageId, blockId, draft);
}

/** The open page's drafts, shared by the block window (which writes them) and everything that shows a block. */
export const useTextDrafts = create<DraftState>((set, get) => {
  /** Applies `change` only while the drafts are this opening's. */
  const inOpening = (opening: number, change: (drafts: Drafts) => Drafts) => {
    if (get().opening !== opening) return;
    const next = change(get().drafts);
    if (next !== get().drafts) set({ drafts: next });
  };
  return {
    pageId: null,
    opening: 0,
    drafts: new Map(),
    // A page opens with nothing typed over it, but for text refused while it wasn't open, offered again for the choice.
    // What the page left waits for a choice nobody made is kept the same way, so coming back offers it again
    open: (pageId, opening) => {
      const left = get();
      if (left.pageId !== null && left.opening !== 0) {
        for (const [blockId, draft] of left.drafts) {
          if (draft.conflict) keepAway(left.pageId, blockId, { ...draft, from: draft.from ?? left.opening });
        }
      }
      const kept = refusedAway.get(pageId);
      refusedAway.delete(pageId);
      set({ pageId, opening, drafts: new Map(kept ?? []) });
    },
    type: (opening, block, field, text) => inOpening(opening, (drafts) => typeDraft(drafts, block, field, text)),
    settle: (opening, saved) => inOpening(opening, (drafts) => settleDraft(drafts, saved)),
    conflict: (opening, blockId) => inOpening(opening, (drafts) => conflictDraft(drafts, blockId)),
    keepMine: (opening, blockId, rev) => inOpening(opening, (drafts) => rebaseDraft(drafts, blockId, rev)),
    drop: (opening, blockId) => inOpening(opening, (drafts) => dropDraft(drafts, blockId)),
  };
});

/** The drafts of the editor's opening `opening`, or none while the store holds another's. */
export function usePageDrafts(opening: number): Drafts {
  const mine = useTextDrafts((state) => state.opening === opening);
  const drafts = useTextDrafts((state) => state.drafts);
  return mine ? drafts : NO_DRAFTS;
}

const NO_DRAFTS: Drafts = new Map();
