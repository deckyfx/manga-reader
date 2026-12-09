/**
 * The server's glossary as files: CSV, and the `[{"name", "message"}]` JSON that GalTransl and LinguaGacha read and
 * write. Browser-safe and free of the database, so the limits are the same in the editor and the routes, and the formats
 * can be tested on their own.
 *
 * In the JSON, `name` is the Japanese and `message` the English alone: those tools put `message` in for the word, so a
 * note there would end up in the translation. The note goes in a `note` key of its own, which they ignore, so a file
 * written here reads back whole and a file of theirs reads without one.
 */

/** The longest Japanese an entry may have: a word or a name, not a sentence. */
export const GLOSSARY_JA_MAX = 100;
export const GLOSSARY_EN_MAX = 200;
export const GLOSSARY_NOTE_MAX = 300;
/** The most entries the server keeps. Only those a page has go with it, so this is about the editor, not the model. */
export const GLOSSARY_MAX_ENTRIES = 5_000;

/**
 * The longest file an import takes: a full glossary at every field's limit, written by the format that grows most.
 * JSON writes a control character as `\uXXXX`, six characters for one, and each entry carries its keys and indents;
 * CSV at most doubles a field's quotes. So anything this server exports, and any file within the limits, is taken.
 */
export const GLOSSARY_IMPORT_MAX_CHARS = 64 + GLOSSARY_MAX_ENTRIES * (6 * (GLOSSARY_JA_MAX + GLOSSARY_EN_MAX + GLOSSARY_NOTE_MAX) + 64);

export const GLOSSARY_FORMATS = ["csv", "json"] as const;
export type GlossaryFormat = (typeof GLOSSARY_FORMATS)[number];

/** An entry as it is kept and sent. */
export interface GlossaryEntry {
  ja: string;
  en: string;
  note: string | null;
}

/** Spaces and line breaks inside a field say nothing; a field of nothing but them is empty. */
const tidy = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * An entry as it is kept, or why it can't be: both names there, every field within its length. The one place that
 * decides, for the editor's routes and an import alike.
 */
export function glossaryEntry(input: { ja: string; en: string; note?: string | null }): GlossaryEntry | string {
  const ja = tidy(input.ja);
  const en = tidy(input.en);
  const note = input.note ? tidy(input.note) || null : null;
  if (!ja) return "the Japanese is empty";
  if (!en) return "the English is empty";
  if (ja.length > GLOSSARY_JA_MAX) return `the Japanese is longer than ${GLOSSARY_JA_MAX} characters`;
  if (en.length > GLOSSARY_EN_MAX) return `the English is longer than ${GLOSSARY_EN_MAX} characters`;
  if (note && note.length > GLOSSARY_NOTE_MAX) return `the note is longer than ${GLOSSARY_NOTE_MAX} characters`;
  return { ja, en, note };
}

// ── CSV ──────────────────────────────────────────────────────────────────────

const CSV_HEADER = ["japanese", "english", "note"];

/**
 * What a spreadsheet reads as a formula: a cell starting with `=`, `+`, `-` or `@` (or a tab or carriage return, which a
 * kept value never starts with: spaces are tidied away). A glossary has such values — "-san", "+α" — and a file
 * somebody imported could have `=HYPERLINK(…)`, so the export never writes one as it is.
 */
const NEEDS_GUARD = /^'*[=+\-@\t\r]/;
/** A value the export guarded: an apostrophe before what is, behind any apostrophes, a formula's start. */
const GUARDED = /^'+[=+\-@\t\r]/;

/**
 * A value as the CSV export writes it: one apostrophe in front when it would start a formula — the guard spreadsheets
 * themselves use, shown as the plain text — and as it is otherwise. Values already starting with apostrophes before
 * such a character get one more, so {@link unguarded} gives back exactly the value, whatever it was.
 */
export const guarded = (value: string): string => (NEEDS_GUARD.test(value) ? `'${value}` : value);

/**
 * A cell of an imported CSV as the value it stands for: one leading apostrophe taken off where the export would have
 * put it (apostrophes, then a formula's start), and nothing done to anything else. A file written by hand that means an
 * apostrophe before `=` writes two.
 */
export const unguarded = (cell: string): string => (GUARDED.test(cell) ? cell.slice(1) : cell);

/** A field, guarded against formulas and quoted when it has to be (RFC 4180). */
const csvField = (value: string): string => {
  const safe = guarded(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The entries as CSV with a header row: `japanese,english,note`, lines ending CRLF as spreadsheets write them. */
export function glossaryCsv(entries: readonly GlossaryEntry[]): string {
  const rows = [CSV_HEADER, ...entries.map((e) => [e.ja, e.en, e.note ?? ""])];
  return rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}

/** A record of a CSV file: its fields, and the line of the file it starts on. */
export interface CsvRecord {
  line: number;
  cells: string[];
}

/**
 * The records of a CSV text (RFC 4180): quoted fields may hold commas, doubled quotes and line breaks. A byte-order mark
 * is dropped, and a blank line is no record. Each keeps the line it starts on, so an error can point into the file as it
 * is, blank lines and fields that run over lines included.
 *
 * Throws once there are more than `maxRecords`, and on what RFC 4180 doesn't allow, which a lenient reader would join into one field running over the rows after
 * it: a quoted field never closed, a quote inside a field that isn't quoted, and anything between a closing quote and
 * the next comma or line end.
 */
export function csvRows(text: string, maxRecords = Number.POSITIVE_INFINITY): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  /** Inside a quoted field; and just after one closed, where only a comma or a line end may come. */
  let quoted = false;
  let closed = false;
  let line = 1;
  let recordLine = 1;
  let fieldLine = 1;
  const source = text.replace(/^\uFEFF/, "");
  const endRecord = () => {
    cells.push(field);
    if (cells.some((cell) => cell.trim())) {
      // Stopped at once rather than after holding the rest of a file far too long to import
      if (records.length >= maxRecords) throw new Error(`the file has more than ${maxRecords} records, and a glossary holds ${GLOSSARY_MAX_ENTRIES} entries at most`);
      records.push({ line: recordLine, cells });
    }
    cells = [];
    field = "";
    closed = false;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quoted) {
      if (c === "\n" || (c === "\r" && source[i + 1] !== "\n")) line++;
      if (c !== '"') field += c;
      else if (source[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === ",") {
      cells.push(field);
      field = "";
      closed = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordLine = line;
    } else if (closed) {
      throw new Error(`line ${line}: something follows a quoted field before the next comma`);
    } else if (c === '"') {
      if (field) throw new Error(`line ${line}: a quote inside a field that isn't quoted (quote the whole field, and double the quotes in it)`);
      quoted = true;
      fieldLine = line;
    } else field += c;
  }
  if (quoted) throw new Error(`line ${fieldLine}: the quote opened here is never closed`);
  if (field || cells.length > 0 || closed) endRecord();
  return records;
}

/** What a file gave: the entries, in order, or what is wrong with it, row by row. */
export type ParsedGlossary = { entries: GlossaryEntry[] } | { errors: string[] };

/** Collects entries and the problems of the rows that aren't; the first few problems are enough to fix a file by. */
function collect(rows: { at: string; ja: unknown; en: unknown; note: unknown }[]): ParsedGlossary {
  const entries: GlossaryEntry[] = [];
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const { at, ja, en, note } of rows) {
    if (typeof ja !== "string" || typeof en !== "string" || (note !== undefined && note !== null && typeof note !== "string")) {
      errors.push(`${at}: the Japanese and the English must be text`);
      continue;
    }
    const entry = glossaryEntry({ ja, en, note: note as string | null | undefined });
    if (typeof entry === "string") {
      errors.push(`${at}: ${entry}`);
      continue;
    }
    // Two renderings of one word: which one is meant is for whoever wrote the file to say
    const first = seen.get(entry.ja);
    if (first) {
      errors.push(`${at}: 「${entry.ja}」 is already on ${first}`);
      continue;
    }
    seen.set(entry.ja, at);
    entries.push(entry);
  }
  if (errors.length > 0) return { errors: errors.slice(0, 10).concat(errors.length > 10 ? [`and ${errors.length - 10} more`] : []) };
  if (entries.length > GLOSSARY_MAX_ENTRIES) return { errors: [`the file has ${entries.length} entries, more than the ${GLOSSARY_MAX_ENTRIES} a glossary may hold`] };
  return { entries };
}

/** The column names a header row is made of, in order; the third column is optional. */
const HEADER_COLUMNS = [/^(japanese|ja)$/i, /^(english|en)$/i, /^(notes?)?$/i];

/**
 * Whether a record is a header row: its first two columns name the Japanese and the English (`japanese,english`, `ja,en`),
 * and a third, if any, the note. One word alone isn't enough — `JA,Japan Agricultural Cooperatives` is an entry.
 */
const isHeader = (cells: readonly string[]): boolean =>
  cells.length >= 2 && cells.length <= 3 && cells.every((cell, i) => HEADER_COLUMNS[i]!.test(cell.trim()));

/**
 * The entries of a CSV file: Japanese, English and an optional note, in that order, after a header row if there is one
 * ({@link isHeader}). Problems are told by the file's own line numbers.
 *
 * A cell the export guarded against spreadsheet formulas has that guard taken off ({@link unguarded}): only an
 * apostrophe before apostrophes and then `=`, `+`, `-` or `@`, which the export always writes doubled for a value that
 * itself begins that way. So `'-san` reads as `-san`, which is what the export of `-san` looks like; a file written by
 * hand that means the apostrophe writes `''-san`, and every other cell — `'tis`, `don't` — is read as it is.
 */
export function parseGlossaryCsv(text: string): ParsedGlossary {
  let records: CsvRecord[];
  try {
    // A full glossary, and its header
    records = csvRows(text, GLOSSARY_MAX_ENTRIES + 1);
  } catch (err) {
    return { errors: [err instanceof Error ? err.message : String(err)] };
  }
  const headed = records.length > 0 && isHeader(records[0]!.cells);
  return collect(records.slice(headed ? 1 : 0).map(({ line, cells }) => ({
    at: `line ${line}`,
    ja: unguarded(cells[0] ?? ""),
    en: unguarded(cells[1] ?? ""),
    note: cells[2] === undefined ? undefined : unguarded(cells[2]),
  })));
}

// ── JSON (GalTransl, LinguaGacha) ────────────────────────────────────────────

/** The entries as `[{"name", "message"}]`, with `note` beside them when there is one. */
export function glossaryJson(entries: readonly GlossaryEntry[]): string {
  return JSON.stringify(entries.map((e) => ({ name: e.ja, message: e.en, ...(e.note ? { note: e.note } : {}) })), null, 2) + "\n";
}

/** The entries of a `[{"name", "message"}]` file; an optional `note` is read too, and other keys are ignored. */
export function parseGlossaryJson(text: string): ParsedGlossary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return { errors: ["the file is not JSON"] };
  }
  if (!Array.isArray(parsed)) return { errors: ['the file must be a list of {"name", "message"} objects'] };
  if (parsed.length > GLOSSARY_MAX_ENTRIES) return { errors: [`the file has ${parsed.length} entries, more than the ${GLOSSARY_MAX_ENTRIES} a glossary may hold`] };
  return collect(parsed.map((item, i) => {
    const at = `entry ${i + 1}`;
    if (!item || typeof item !== "object") return { at, ja: undefined, en: undefined, note: undefined };
    const { name, message, note } = item as Record<string, unknown>;
    return { at, ja: name, en: message, note };
  }));
}

export const parseGlossary = (format: GlossaryFormat, text: string): ParsedGlossary =>
  format === "csv" ? parseGlossaryCsv(text) : parseGlossaryJson(text);

export const writeGlossary = (format: GlossaryFormat, entries: readonly GlossaryEntry[]): string =>
  format === "csv" ? glossaryCsv(entries) : glossaryJson(entries);
