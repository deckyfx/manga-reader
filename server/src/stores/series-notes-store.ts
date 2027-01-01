/**
 * What the people translating a series have written down for the translator: notes, a character sheet and a glossary.
 * Read and written as one thing, because that is how it is edited and how the language model is given it.
 */
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { chapters, pages, seriesCharacters, seriesNotes, seriesTerms, workspaces } from "@/db/schema";
import { normaliseNotes, type SeriesNotes } from "@/shared/series-brief";

export type { CharacterEntry, SeriesNotes, TermEntry } from "@/shared/series-brief";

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
