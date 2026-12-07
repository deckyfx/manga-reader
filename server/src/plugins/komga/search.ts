/**
 * Komga's search, for `POST /api/v1/series/list` and `/books/list`: a tree of conditions, a full-text term and a sort.
 *
 * What is evaluated is what the extension sends (KomgaFilters.kt): `deleted`, `libraryId`, `collectionId`,
 * `readStatus`, `seriesStatus`, `genre`, `tag`, `publisher` and `author`, under `allOf` / `anyOf`, with the
 * operators `is`, `isNot`, `isTrue` and `isFalse`. The library has no collections, genres or publishers, so asking
 * for one finds nothing, as it would on a Komga library without them.
 */
import { t, type Static } from "elysia";
import type { KomgaReadStatus } from "@/plugins/komga/dto";

const Operator = <T extends ReturnType<typeof t.String> | ReturnType<typeof t.Object>>(value: T) =>
  t.Object({ operator: t.UnionEnum(["is", "isNot", "isTrue", "isFalse"]), value: t.Optional(t.Nullable(value)) });

const AuthorMatch = t.Object({ name: t.String({ maxLength: 500 }), role: t.String({ maxLength: 100 }) });

/** One condition, or a group of them. Komga sends one key per object; several are all required. */
export const Condition = t.Recursive((This) =>
  t.Object({
    allOf: t.Optional(t.Array(This, { maxItems: 200 })),
    anyOf: t.Optional(t.Array(This, { maxItems: 200 })),
    deleted: t.Optional(Operator(t.String())),
    libraryId: t.Optional(Operator(t.String({ maxLength: 200 }))),
    collectionId: t.Optional(Operator(t.String({ maxLength: 200 }))),
    readStatus: t.Optional(Operator(t.String({ maxLength: 50 }))),
    seriesStatus: t.Optional(Operator(t.String({ maxLength: 50 }))),
    genre: t.Optional(Operator(t.String({ maxLength: 200 }))),
    tag: t.Optional(Operator(t.String({ maxLength: 200 }))),
    publisher: t.Optional(Operator(t.String({ maxLength: 200 }))),
    author: t.Optional(Operator(AuthorMatch)),
  }),
);
export type Condition = Static<typeof Condition>;

/** The body of a list request. */
export const SearchBody = t.Object({
  condition: t.Optional(Condition),
  fullTextSearch: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
});
export type SearchBody = Static<typeof SearchBody>;

/** What a condition is tested against: a series, or a book with what it inherits from its series. */
export interface Facts {
  libraryId: string;
  readStatus: KomgaReadStatus;
  seriesStatus: string;
  genres: readonly string[];
  tags: readonly string[];
  publisher: string;
  authors: readonly { name: string; role: string }[];
}

type Op<T> = { operator: "is" | "isNot" | "isTrue" | "isFalse"; value?: T | null };

const same = (a: string, b: string): boolean => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

/** `is` / `isNot` against a value the subject has (or doesn't); the boolean operators don't apply and match nothing. */
function compare<T>(op: Op<T>, has: (value: T) => boolean): boolean {
  if (op.value === undefined || op.value === null) return false;
  if (op.operator === "is") return has(op.value);
  if (op.operator === "isNot") return !has(op.value);
  return false;
}

/** Whether the subject meets the condition. An empty group holds, as Komga treats a missing condition. */
export function matches(condition: Condition, facts: Facts): boolean {
  if (condition.allOf && !condition.allOf.every((part) => matches(part, facts))) return false;
  if (condition.anyOf && condition.anyOf.length > 0 && !condition.anyOf.some((part) => matches(part, facts))) return false;
  // Nothing here is ever deleted
  if (condition.deleted && condition.deleted.operator !== "isFalse") return false;
  if (condition.libraryId && !compare(condition.libraryId, (id) => id === facts.libraryId)) return false;
  // There are no collections: "in this collection" holds for nothing, "not in it" for everything
  if (condition.collectionId && !compare(condition.collectionId, () => false)) return false;
  if (condition.readStatus && !compare(condition.readStatus, (status) => status === facts.readStatus)) return false;
  if (condition.seriesStatus && !compare(condition.seriesStatus, (status) => status === facts.seriesStatus)) return false;
  if (condition.genre && !compare(condition.genre, (genre) => facts.genres.some((own) => same(own, genre)))) return false;
  if (condition.tag && !compare(condition.tag, (tag) => facts.tags.some((own) => same(own, tag)))) return false;
  if (condition.publisher && !compare(condition.publisher, (publisher) => same(facts.publisher, publisher))) return false;
  if (condition.author && !compare(condition.author, (author) => facts.authors.some((own) => same(own.name, author.name) && own.role === author.role))) {
    return false;
  }
  return true;
}

/** Lucene's reserved characters, which the extension escapes with a backslash so they are searched for literally. */
const ESCAPED = /\\([-+&|!(){}[\]^"~*?:\\/])/g;

/** The words of a full-text term, with the extension's escaping undone; empty when there is nothing to search for. */
export function searchWords(term: string | null | undefined): string[] {
  return (term ?? "").replace(ESCAPED, "$1").normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
}

/** Whether every word appears in the text, case and width aside. */
export function matchesWords(text: string, words: readonly string[]): boolean {
  const haystack = text.normalize("NFKC").toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** A sort Komga was asked for: `field,asc` or `field,desc`. */
export interface Sort {
  field: string;
  descending: boolean;
}

/** Reads Spring's `sort=field,direction`; ascending when the direction is left out. */
export function parseSort(value: string | undefined): Sort | null {
  if (!value) return null;
  const [field, direction] = value.split(",").map((part) => part.trim());
  if (!field) return null;
  return { field, descending: direction?.toLowerCase() === "desc" };
}

/** Sorts by a key, in place, ties left in the order they came (the stable `Array.sort`). */
export function sortBy<T>(items: T[], key: (item: T) => string | number, descending: boolean): T[] {
  const direction = descending ? -1 : 1;
  return items.sort((a, b) => {
    const left = key(a);
    const right = key(b);
    const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return order * direction;
  });
}

/** Fisher–Yates, for Komga's `random` sort. */
export function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
