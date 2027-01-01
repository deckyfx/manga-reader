/**
 * What the people translating a series have written down for the translator: notes, a character sheet and a glossary.
 * Read and written as one thing, because that is how it is edited and how the language model is given it.
 */
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, seriesCharacters, seriesNotes, seriesTerms, workspaces } from "@/db/schema";
import { briefTooLong, normaliseNotes, type SeriesNotes } from "@/shared/series-brief";

export type { CharacterEntry, SeriesNotes, TermEntry } from "@/shared/series-brief";

/** How many glossary terms and characters a series' notes keep, as the notes route does. */
const MAX_TERMS = 300;
const MAX_CHARACTERS = 100;

export class SeriesNotesStore {
  /**
   * What is written down for this series; empty for one nobody has written anything for. Read in one transaction, as
   * {@link replace} writes it, so a save in between can't give old notes with a new sheet.
   */
  static read(seriesId: number): SeriesNotes {
    const [row, characters, terms] = db.transaction((tx) => [
      tx.select({ notes: seriesNotes.notes }).from(seriesNotes).where(eq(seriesNotes.seriesId, seriesId)).get(),
      tx.select().from(seriesCharacters).where(eq(seriesCharacters.seriesId, seriesId)).orderBy(asc(seriesCharacters.sortOrder), asc(seriesCharacters.id)).all(),
      tx.select().from(seriesTerms).where(eq(seriesTerms.seriesId, seriesId)).orderBy(asc(seriesTerms.sortOrder), asc(seriesTerms.id)).all(),
    ] as const);
    return {
      notes: row?.notes ?? "",
      characters: characters.map((c) => ({
        ja_name: c.jaName,
        en_name: c.enName,
        pronoun: c.pronoun,
        speech: c.speech,
        first_person: c.firstPerson,
        calls_others: c.callsOthers,
        note: c.note,
      })),
      terms: terms.map((term) => ({ ja: term.ja, en: term.en, note: term.note })),
    };
  }

  /**
   * Replaces everything written down for this series, in one transaction: the editor saves the whole sheet at once, so
   * a half-saved one would be a sheet nobody wrote. Entries are kept in the order given, as {@link normaliseNotes} keeps
   * them: the same rows the size limit was checked against.
   */
  /**
   * Adds one glossary term or character to the series' notes, or puts it in place of the one for the same Japanese
   * (spaces ignored) when `replace`. Read, merged and written with no await between, so two additions at once each keep
   * the other's. Says what the entry for that word is already, instead, when there is one and `replace` isn't asked;
   * and why not, when the notes would then be too long for the model.
   */
  static addEntry(seriesId: number, entry: { kind: "term" | "character"; ja: string; en: string; note: string | null }, replace: boolean):
    | { ok: true; notes: SeriesNotes }
    | { ok: false; existing: string }
    | { ok: false; tooLong: string } {
    const notes = SeriesNotesStore.read(seriesId);
    const key = (text: string) => text.replace(/\s+/g, "");
    let next: SeriesNotes;
    if (entry.kind === "term") {
      const at = notes.terms.findIndex((term) => key(term.ja) === key(entry.ja));
      const there = notes.terms[at];
      if (there && !replace) return { ok: false, existing: there.en };
      // A note not given keeps the one the word had: replacing its English says nothing of its note
      const term = { ja: entry.ja, en: entry.en, note: entry.note ?? there?.note ?? null };
      next = { ...notes, terms: there ? notes.terms.map((t, i) => (i === at ? term : t)) : [...notes.terms, term] };
    } else {
      const at = notes.characters.findIndex((c) => key(c.ja_name) === key(entry.ja));
      const there = notes.characters[at];
      if (there && !replace) return { ok: false, existing: there.en_name };
      next = {
        ...notes,
        characters: there
          ? notes.characters.map((c, i) => (i === at ? { ...c, en_name: entry.en, note: entry.note ?? c.note } : c))
          : [...notes.characters, { ja_name: entry.ja, en_name: entry.en, pronoun: null, speech: null, first_person: null, calls_others: null, note: entry.note }],
      };
    }
    // The sheet's own limits too, as the whole-sheet save keeps them: past them, no later save of these notes would go
    if (next.terms.length > MAX_TERMS) return { ok: false, tooLong: `a series' glossary holds ${MAX_TERMS} entries at the most` };
    if (next.characters.length > MAX_CHARACTERS) return { ok: false, tooLong: `a series' character sheet holds ${MAX_CHARACTERS} characters at the most` };
    const tooLong = briefTooLong(next);
    if (tooLong) return { ok: false, tooLong };
    SeriesNotesStore.replace(seriesId, next);
    return { ok: true, notes: SeriesNotesStore.read(seriesId) };
  }

  static replace(seriesId: number, next: SeriesNotes): void {
    const kept = normaliseNotes(next);
    db.transaction((tx) => {
      tx.insert(seriesNotes)
        .values({ seriesId, notes: kept.notes })
        .onConflictDoUpdate({ target: seriesNotes.seriesId, set: { notes: kept.notes, updatedAt: sql`(datetime('now'))` } })
        .run();
      tx.delete(seriesCharacters).where(eq(seriesCharacters.seriesId, seriesId)).run();
      tx.delete(seriesTerms).where(eq(seriesTerms.seriesId, seriesId)).run();
      for (const [sortOrder, c] of kept.characters.entries()) {
        tx.insert(seriesCharacters).values({
          seriesId,
          sortOrder,
          jaName: c.ja_name,
          enName: c.en_name,
          pronoun: c.pronoun,
          speech: c.speech,
          firstPerson: c.first_person,
          callsOthers: c.calls_others,
          note: c.note,
        }).run();
      }
      for (const [sortOrder, term] of kept.terms.entries()) {
        tx.insert(seriesTerms).values({ seriesId, sortOrder, ja: term.ja, en: term.en, note: term.note }).run();
      }
    });
  }

  /**
   * The series a page is translated for: its chapter's, or — for a draft or an import still in the Studio — that of the
   * chapter its workspace works on, or else the series its workspace was given. Null for a loose page, or a workspace
   * with neither: those have no series, so no notes either.
   */
  static async seriesOfPage(pageId: string): Promise<number | null> {
    const page = await db.select({ chapterId: pages.chapterId, workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
    if (!page) return null;
    let chapterId = page.chapterId;
    let workspaceSeries: number | null = null;
    if (chapterId === null && page.workspaceId !== null) {
      const workspace = await db.select({ chapterId: workspaces.chapterId, seriesId: workspaces.seriesId }).from(workspaces).where(eq(workspaces.id, page.workspaceId)).get();
      chapterId = workspace?.chapterId ?? null;
      workspaceSeries = workspace?.seriesId ?? null;
    }
    if (chapterId === null) return workspaceSeries;
    return (await db.select({ seriesId: chapters.seriesId }).from(chapters).where(eq(chapters.id, chapterId)).get())?.seriesId ?? null;
  }
}
