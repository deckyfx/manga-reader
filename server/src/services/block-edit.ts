/**
 * What an edit of a block's text, cleaning choice or lettering style changes: the fields to store and the stages it
 * outdates. One place, so the block edit route and a chapter-wide find and replace are the same edit — the same
 * stages marked stale and the same "written by hand" flags set.
 */
import type { BlockKind } from "@/lib/mask";
import type { PageBlock } from "@/services/page-pipeline";
import { placementOf, resolveStyle, type StyleLook } from "@/shared/text-styles";
import type { TextStyle } from "@/shared/typeset";
import type { BlockFields, StageName } from "@/stores/page-store";

/** An edit as a client sends it. */
export interface BlockEdit {
  /** Null is a source text never read, as a block is before OCR: what an undo of typing into such a block puts back. */
  source_text?: string | null;
  translated_text?: string;
  include?: boolean;
  /**
   * Whether `include` is a person's choice; taken to be so when left out. An undo sends it, so a sound effect a level
   * chose goes back to being the level's. Only alongside `include`.
   */
  include_edited?: boolean;
  /** Replaces the stored overrides; null or {} is the automatic layout (or just the named style). */
  style?: TextStyle | null;
  /**
   * The workspace's named style to letter it in, under its own style; null for none. Its overrides are left as they
   * are: send `style` with it to clear them. Checked by the caller (see `namedLook` below).
   */
  style_id?: number | null;
  /** Drops the block's own look fields, keeping where its text sits, from the block as it is now. Not with `style`. */
  clear_look?: boolean;
  /**
   * Who wrote the text sent with this edit, when the client knows better than "the person sending it": an undo puts a
   * machine's text back as the machine's. Only alongside that text; it applies even when the text is the same, since
   * putting the author back is the point of sending it.
   */
  source_edited?: boolean;
  translation_edited?: boolean;
  /** Whether the region still has to be read (moved since it was), put back by an undo. Only alongside `source_text`. */
  needs_ocr?: boolean;
  /** Confirms the line (with any text sent along) or takes that back, as the chapter's script does. */
  confirmed?: boolean;
  /**
   * What the block is: a line of text (read, translated, cleaned by the text pass) or a sound effect (cleaned by the SFX
   * pass only). Only with `include`, `include_edited`, `needs_ocr`, `needs_translate` and `rev`, which an undo sends to
   * put it back as it was.
   */
  kind?: BlockKind;
  /**
   * Whether the block waits for a translation, as an undo of a kind change puts it back: a sound effect made text may
   * start waiting, and made a sound effect again nothing else would stop it. Only alongside `kind`.
   */
  needs_translate?: boolean;
}

/**
 * The stages a block of `kind` joining or leaving a page outdates, as drawing or deleting one does. Only a text block
 * joining is read and translated; either kind leaving takes nothing from the page's reading or translation.
 */
const joiningOutdates = (kind: BlockKind): readonly StageName[] =>
  kind === "sfx" ? ["clean_sfx", "render"] : ["ocr", "translate", "clean_text", "clean_sfx", "render"];
const leavingOutdates = (kind: BlockKind): readonly StageName[] =>
  // The sound-effect pass cleans on top of clean-text.png, so whatever outdates the text pass outdates it too
  kind === "sfx" ? ["clean_sfx", "render"] : ["clean_text", "clean_sfx", "render"];

/** Two lettering styles are the same whatever order their keys were written in (null = automatic). */
export function sameStyle(a: TextStyle | null, b: TextStyle | null): boolean {
  const canonical = (value: unknown): unknown =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, canonical(v)]))
      : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * The stored fields and stale stages for `edit` on `block`. Only what actually changes outdates anything: saving a
 * field back unchanged (a blur on an untouched box, a re-save of the same style) leaves the stages as they were,
 * instead of asking for a re-render that would produce the same image.
 */
export function planBlockEdit(
  block: PageBlock,
  edit: BlockEdit,
  {
    translationAnswersSource = true,
    namedLook,
  }: {
    /** The look of the named style `edit.style_id` names, when it names one: the caller has read and checked it. */
    namedLook?: StyleLook;
    /**
     * Whether a translation sent with a new source text answers it, as one a person writes beside the text they
     * changed does. A find and replace's doesn't: it changed both by the same rule, and the new source text still
     * has to be translated.
     */
    translationAnswersSource?: boolean;
  } = {},
): { fields: BlockFields; stale: StageName[] } {
  // A new source text makes its translation stale too; a new translation only needs typesetting again; toggling
  // whether a block is cleaned affects its clean pass (text cleaning also feeds the sfx pass) and the result.
  const stale = new Set<StageName>();
  // Null and "" both say nothing, but only null says "not read yet": either way round is a change to store
  const newSource = edit.source_text === undefined ? undefined
    : edit.source_text === null ? (block.source_text !== null && block.source_text !== undefined ? null : undefined)
    : edit.source_text !== (block.source_text ?? "") ? edit.source_text : undefined;
  const newTranslation = edit.translated_text !== undefined && edit.translated_text !== (block.translated_text ?? "") ? edit.translated_text : undefined;
  if (newSource !== undefined) stale.add("translate").add("render");
  if (newTranslation !== undefined) stale.add("render");
  // A text somebody typed is theirs, and a run over the whole page leaves it alone; clearing it gives it back to the
  // machine. A hand-written translation stays when the source text under it changes: the block then says it needs
  // translating, and a person decides. One nobody knows the author of counts as the machine's from here on, or
  // correcting the text of an older page would never get it translated again
  // An author sent with the text is stored whether or not the text changed: an undo after the text was typed and then
  // typed back still has to give it back to the machine
  // A source text put back as unread is nobody's, whatever the request says about who wrote it
  const sourceEdited = edit.source_text === null ? false
    : newSource !== undefined && newSource !== null ? edit.source_edited ?? newSource.trim() !== ""
    : edit.source_text !== undefined ? edit.source_edited : undefined;
  const translationEdited = newTranslation !== undefined
    ? edit.translation_edited ?? newTranslation.trim() !== ""
    : edit.translated_text !== undefined && edit.translation_edited !== undefined ? edit.translation_edited
    : newSource !== undefined && block.translation_edited === undefined ? false : undefined;
  // An empty style is the automatic layout: stored as none
  const sent = edit.clear_look ? placementOf(block.style) : edit.style;
  const style = sent === undefined ? undefined : sent && Object.keys(sent).length > 0 ? sent : null;
  // Lettering changes only need the text burned again: what the block is lettered with, its named style's look under its
  // own fields, compared before and after
  const named = edit.style_id === undefined ? block.named_style : edit.style_id === null ? undefined : namedLook;
  const lettering = resolveStyle(named, style === undefined ? block.style : style);
  if (!sameStyle(lettering, resolveStyle(block.named_style, block.style))) stale.add("render");
  // `include` is sent when a person decides, and nothing else sends it: keeping a block in is as much their choice as
  // taking it out, and a level then leaves it either way. Only a change outdates anything
  const includeEdited = edit.include !== undefined ? edit.include_edited ?? true : undefined;
  if (edit.include !== undefined && edit.include !== block.include) {
    for (const s of block.kind === "sfx" ? (["clean_sfx", "render"] as const) : (["clean_text", "clean_sfx", "render"] as const)) stale.add(s);
  }
  // A confirmation vouches for the text it comes with: sent with an edit, it confirms the new text; an edit without
  // one takes back whatever was confirmed before, whichever screen (or find and replace) it was made on
  const textChanged = newSource !== undefined || newTranslation !== undefined;
  const confirmed = edit.confirmed ?? (textChanged && block.confirmed ? false : undefined);
  const fields: BlockFields = {
    sourceText: edit.source_text, translatedText: edit.translated_text, include: edit.include, includeEdited, style, styleId: edit.style_id,
    sourceEdited, translationEdited, confirmed,
    needsOcr: edit.source_text !== undefined ? edit.needs_ocr : undefined,
    // The source changed, and nothing sent with it answers it
    needsTranslate: newSource !== undefined && !translationAnswersSource ? true : undefined,
  };
  if (edit.kind !== undefined && edit.kind !== block.kind) Object.assign(fields, kindChange(block, edit, edit.kind, stale));
  return { fields, stale: [...stale] };
}

/**
 * What turning `block` into a `kind` stores, adding the stages it outdates to `stale`: the block leaves one clean pass
 * and joins the other, as if deleted and drawn again where it is.
 *
 * Somebody who says what a block is says they want it cleaned as that, so it is cleaned, and by their choice
 * (`include_edited`): no sound-effect level excludes a sound effect made by hand, and a text block was never a level's to
 * begin with. An undo sends the block's old `include` and `include_edited`, giving a level's choice back to the level.
 * A block made text is read again (unless a person wrote its text) and translated once it has something to translate; its
 * texts are kept either way, so turning it back loses nothing.
 */
function kindChange(block: PageBlock, edit: BlockEdit, kind: BlockKind, stale: Set<StageName>): BlockFields {
  for (const s of [...leavingOutdates(block.kind), ...joiningOutdates(kind)]) stale.add(s);
  if (kind === "sfx") {
    return { kind, include: edit.include ?? true, includeEdited: edit.include_edited ?? true, needsOcr: edit.needs_ocr, needsTranslate: edit.needs_translate };
  }
  const source = Boolean(block.source_text?.trim());
  return {
    kind,
    include: edit.include ?? true,
    includeEdited: edit.include_edited ?? true,
    needsOcr: edit.needs_ocr ?? !block.source_edited,
    // Waiting for a translation when it says something and has none, or one older than what it says now; a block not
    // read yet is told by its reading. An undo says what it was
    needsTranslate: edit.needs_translate ?? (source && (!block.translated_text?.trim() || block.needs_translate === true)),
  };
}
