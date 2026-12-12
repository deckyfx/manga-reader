import { eq, lt, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { translationCache, type TranslationCacheRow } from "@/db/schema";

/** How long a cached translation is kept: long enough for a chapter read again, short enough that an old recipe's results go. */
export const TRANSLATION_CACHE_DAYS = 30;

/** Single texts' translations by the key services/translation-cache.ts makes of the text and what made its translation. */
export class TranslationCacheStore {
  static get(key: string): TranslationCacheRow | null {
    return db.select().from(translationCache).where(eq(translationCache.key, key)).get() ?? null;
  }

  /** Keeps a translation under its key, replacing what was there: a "Translate again" is the one to keep. */
  static put(key: string, translation: string, engine: string): void {
    db.insert(translationCache)
      .values({ key, translation, engine })
      .onConflictDoUpdate({ target: translationCache.key, set: { translation, engine, createdAt: sql`(datetime('now'))` } })
      .run();
  }

  /** Drops what is older than `days`, and says how many went. */
  static purgeOlderThan(days: number = TRANSLATION_CACHE_DAYS): number {
    return db
      .delete(translationCache)
      .where(lt(translationCache.createdAt, sql`datetime('now', ${`-${days} days`})`))
      .returning({ key: translationCache.key })
      .all().length;
  }
}
