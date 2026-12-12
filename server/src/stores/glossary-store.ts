/**
 * The server's glossary (`glossary_terms`): one English rendering per Japanese word, whatever the series. Edited in
 * Settings → Glossary; read by the translator for the entries a page has (services/translator.ts).
 */
import { asc, eq, or, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { glossaryTerms, type GlossaryTermRow } from "@/db/schema";
import type { GlossaryEntry } from "@/shared/glossary";

/** An entry as the editor shows it. */
export interface GlossaryItem extends GlossaryEntry {
  id: number;
  updated_at: string;
}

const toItem = (row: GlossaryTermRow): GlossaryItem => ({ id: row.id, ja: row.ja, en: row.en, note: row.note, updated_at: row.updatedAt });

/** Whether an error is the database refusing a second entry for the same Japanese. */
const isDuplicate = (err: unknown): boolean => err instanceof Error && /UNIQUE constraint failed: glossary_terms\.ja/.test(err.message);

/** What a change came to: the entry, or that another entry has its Japanese already, or that there is none to change. */
export type GlossaryChange = { item: GlossaryItem } | "duplicate" | "missing";

/** How an import treats a word the glossary has already. */
export const IMPORT_MODES = ["skip", "replace"] as const;
export type ImportMode = (typeof IMPORT_MODES)[number];

/** Escapes LIKE's own characters, so a search for "100%" means that. */
const likeText = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export class GlossaryStore {
  /** Every entry, by Japanese; with `query`, those whose Japanese, English or note has it. */
  static list(query?: string): GlossaryItem[] {
    const q = query?.trim();
    const where = q
      ? or(sql`${glossaryTerms.ja} LIKE ${likeText(q)} ESCAPE '\\'`, sql`${glossaryTerms.en} LIKE ${likeText(q)} ESCAPE '\\'`, sql`${glossaryTerms.note} LIKE ${likeText(q)} ESCAPE '\\'`)
      : undefined;
    return db.select().from(glossaryTerms).where(where).orderBy(asc(glossaryTerms.ja)).all().map(toItem);
  }

  /** Every entry, as the translator takes them: the Japanese, the English and the note. */
  static entries(): GlossaryEntry[] {
    return db.select({ ja: glossaryTerms.ja, en: glossaryTerms.en, note: glossaryTerms.note }).from(glossaryTerms).all();
  }

  static count(): number {
    return db.select({ n: sql<number>`count(*)` }).from(glossaryTerms).get()?.n ?? 0;
  }

  static add(entry: GlossaryEntry): GlossaryChange {
    try {
      const row = db.insert(glossaryTerms).values(entry).returning().get();
      return { item: toItem(row) };
    } catch (err) {
      if (isDuplicate(err)) return "duplicate";
      throw err;
    }
  }

  static update(id: number, entry: GlossaryEntry): GlossaryChange {
    try {
      const row = db.update(glossaryTerms).set({ ...entry, updatedAt: sql`(datetime('now'))` }).where(eq(glossaryTerms.id, id)).returning().get();
      return row ? { item: toItem(row) } : "missing";
    } catch (err) {
      if (isDuplicate(err)) return "duplicate";
      throw err;
    }
  }

  static remove(id: number): boolean {
    return db.delete(glossaryTerms).where(eq(glossaryTerms.id, id)).returning({ id: glossaryTerms.id }).all().length > 0;
  }

  /**
   * Adds the entries of a file, in one transaction. A word the glossary has already is left as it is (`skip`) or given
   * the file's English and note (`replace`). Says how many of each, and refuses — changing nothing — when the glossary
   * would hold more than `max`.
   */
  static import(entries: readonly GlossaryEntry[], mode: ImportMode, max: number): { added: number; replaced: number; skipped: number } | { over: number } {
    return db.transaction((tx) => {
      const existing = new Map(tx.select({ id: glossaryTerms.id, ja: glossaryTerms.ja }).from(glossaryTerms).all().map((row) => [row.ja, row.id]));
      const fresh = entries.filter((e) => !existing.has(e.ja));
      if (existing.size + fresh.length > max) return { over: existing.size + fresh.length };
      let replaced = 0;
      for (const entry of entries) {
        const id = existing.get(entry.ja);
        if (id === undefined) tx.insert(glossaryTerms).values(entry).run();
        else if (mode === "replace") {
          tx.update(glossaryTerms).set({ en: entry.en, note: entry.note, updatedAt: sql`(datetime('now'))` }).where(eq(glossaryTerms.id, id)).run();
          replaced++;
        }
      }
      return { added: fresh.length, replaced, skipped: entries.length - fresh.length - replaced };
    });
  }

  /**
   * The entries whose Japanese is in one of these texts, in the order the texts first have them (a longer word first
   * where two start at the same place). Spaces and line breaks in a text are not counted: OCR puts a line break where a
   * bubble's column ended, which can fall in the middle of a word.
   */
  static matching(texts: readonly string[], entries: readonly GlossaryEntry[] = GlossaryStore.entries()): GlossaryEntry[] {
    const flat = texts.map((text) => text.replace(/\s+/g, ""));
    if (!flat.some(Boolean)) return [];
    const found: { entry: GlossaryEntry; text: number; at: number }[] = [];
    for (const row of entries) {
      const word = row.ja.replace(/\s+/g, "");
      if (!word) continue;
      for (const [text, line] of flat.entries()) {
        const at = line.indexOf(word);
        if (at >= 0) {
          found.push({ entry: row, text, at });
          break;
        }
      }
    }
    return found
      .sort((a, b) => a.text - b.text || a.at - b.at || b.entry.ja.length - a.entry.ja.length)
      .map(({ entry }) => entry);
  }
}
