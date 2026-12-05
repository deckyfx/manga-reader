/**
 * What the people translating a series have written down for the translator: notes, a character sheet and a glossary.
 * Read and written as one thing, because that is how it is edited and how the language model is given it.
 */
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, seriesCharacters, seriesNotes, seriesTerms, workspaces, type CharacterPronoun } from "@/db/schema";

/** One character, as the sheet holds them. Empty fields are null. */
export interface CharacterEntry {
  ja_name: string;
  en_name: string;
  pronoun: CharacterPronoun | null;
  speech: string | null;
  first_person: string | null;
  calls_others: string | null;
  note: string | null;
}

/** One glossary entry. */
export interface TermEntry {
  ja: string;
  en: string;
  note: string | null;
}

/** Everything written down about a series for its translator. */
export interface SeriesNotes {
  notes: string;
  characters: CharacterEntry[];
  terms: TermEntry[];
}

/** Trimmed, and null when nothing is left: an empty field says nothing, in the editor or to the model. */
const filled = (text: string | null | undefined): string | null => text?.trim() || null;

export class SeriesNotesStore {
  /** What is written down for this series; empty for one nobody has written anything for. */
  static async read(seriesId: number): Promise<SeriesNotes> {
    const [row, characters, terms] = await Promise.all([
      db.select({ notes: seriesNotes.notes }).from(seriesNotes).where(eq(seriesNotes.seriesId, seriesId)).get(),
      db.select().from(seriesCharacters).where(eq(seriesCharacters.seriesId, seriesId)).orderBy(asc(seriesCharacters.sortOrder), asc(seriesCharacters.id)),
      db.select().from(seriesTerms).where(eq(seriesTerms.seriesId, seriesId)).orderBy(asc(seriesTerms.sortOrder), asc(seriesTerms.id)),
    ]);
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
   * a half-saved one would be a sheet nobody wrote. Entries are kept in the order given; one whose names (or term) are
   * only spaces says nothing, and is dropped.
   */
  static replace(seriesId: number, next: SeriesNotes): void {
    db.transaction((tx) => {
      tx.insert(seriesNotes)
        .values({ seriesId, notes: next.notes.trim() })
        .onConflictDoUpdate({ target: seriesNotes.seriesId, set: { notes: next.notes.trim(), updatedAt: sql`(datetime('now'))` } })
        .run();
      tx.delete(seriesCharacters).where(eq(seriesCharacters.seriesId, seriesId)).run();
      tx.delete(seriesTerms).where(eq(seriesTerms.seriesId, seriesId)).run();
      const characters = next.characters.filter((c) => filled(c.ja_name) && filled(c.en_name));
      for (const [sortOrder, c] of characters.entries()) {
        tx.insert(seriesCharacters).values({
          seriesId,
          sortOrder,
          jaName: c.ja_name.trim(),
          enName: c.en_name.trim(),
          pronoun: c.pronoun,
          speech: filled(c.speech),
          firstPerson: filled(c.first_person),
          callsOthers: filled(c.calls_others),
          note: filled(c.note),
        }).run();
      }
      const terms = next.terms.filter((term) => filled(term.ja) && filled(term.en));
      for (const [sortOrder, term] of terms.entries()) {
        tx.insert(seriesTerms).values({ seriesId, sortOrder, ja: term.ja.trim(), en: term.en.trim(), note: filled(term.note) }).run();
      }
    });
  }

  /**
   * The series a page is translated for: its chapter's, or — for a draft or an import still in the Studio — that of the
   * chapter its workspace works on. Null for a loose page, or a workspace that isn't tied to a chapter yet: those have
   * no series, so no notes either.
   */
  static async seriesOfPage(pageId: string): Promise<number | null> {
    const page = await db.select({ chapterId: pages.chapterId, workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
    if (!page) return null;
    let chapterId = page.chapterId;
    if (chapterId === null && page.workspaceId !== null) {
      chapterId = (await db.select({ chapterId: workspaces.chapterId }).from(workspaces).where(eq(workspaces.id, page.workspaceId)).get())?.chapterId ?? null;
    }
    if (chapterId === null) return null;
    return (await db.select({ seriesId: chapters.seriesId }).from(chapters).where(eq(chapters.id, chapterId)).get())?.seriesId ?? null;
  }
}
