/**
 * Makes the Japanese fallback lettering font, `assets/fonts/noto-sans-jp/NotoSansJP-Bold-lettering.ttf`, and copies its
 * licence beside it:
 *   bun run fonts:subset
 *
 * Noto Sans JP is published as one variable font of about 9.6 MB. The lettering needs a single weight of it and only
 * the characters Japanese left in a bubble is written in, so this pins the weight axis to Bold (700) and keeps kana,
 * the jōyō kanji (`joyo-kanji.txt`) and JIS X 0208's first level (`jis-level1-kanji.txt`, which has the everyday
 * kanji the jōyō list leaves out: 嘘 嬉 喋 噛), the iteration and closing marks and the brackets, in about a tenth of
 * the size.
 * The output is committed; run this again only to change what it keeps or to move to another release of the font.
 *
 * Both files are downloaded from google/fonts at a fixed commit and held to their git blob hashes, into memory only.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "opentype.js";
import subsetFont from "subset-font";

/** google/fonts at the commit the font was taken from (2026-03-25), and each file's git blob hash there. */
const COMMIT = "66a36c8c94b1a5d992ee4e7f392fccfe4945767c";
const SOURCE = `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/notosansjp`;
const FILES = {
  font: { name: "NotoSansJP%5Bwght%5D.ttf", blob: "cdd8f083c1f5928ff3361f8cda4d3fc9462cbe89" },
  licence: { name: "OFL.txt", blob: "1c9f43281b8f216c5461fe9ac729afbade7724e4" },
} as const;

const OUT_DIR = join(import.meta.dir, "../assets/fonts/noto-sans-jp");
const OUT_FONT = join(OUT_DIR, "NotoSansJP-Bold-lettering.ttf");
/** The kanji lists the subset keeps, each with the number of kanji it must have. */
const KANJI_LISTS = [
  { file: join(import.meta.dir, "joyo-kanji.txt"), count: 2136 },
  { file: join(import.meta.dir, "jis-level1-kanji.txt"), count: 2965 },
] as const;

/** Every character from `first` to `last`, code points inclusive. */
const range = (first: number, last: number): string => String.fromCodePoint(...Array.from({ length: last - first + 1 }, (_, i) => first + i));

/** The kanji of one of {@link KANJI_LISTS} (comments and whitespace left out), checked to be the whole list. */
async function kanji({ file, count }: (typeof KANJI_LISTS)[number]): Promise<string> {
  const text = await Bun.file(file).text();
  const chars = [...text.split("\n").filter((line) => !line.startsWith("#")).join("").replace(/\s/g, "")];
  const distinct = new Set(chars);
  if (chars.length !== count || distinct.size !== count) {
    throw new Error(`${file}: expected ${count} distinct kanji, found ${chars.length} (${distinct.size} distinct)`);
  }
  return chars.join("");
}

/** What the subset keeps, each character once. */
async function characters(): Promise<string> {
  const parts = [
    range(0x3041, 0x3096) + range(0x3099, 0x309f), // Hiragana, with the voicing marks and ゝゞ
    range(0x30a0, 0x30ff), // Katakana, with ・ ー ヽ ヾ
    range(0x31f0, 0x31ff), // Katakana phonetic extensions (small ㇰ ㇱ…, for Ainu and sound effects)
    range(0xff61, 0xff9f), // Half-width katakana
    ...(await Promise.all(KANJI_LISTS.map(kanji))),
    // Forms the 2010 list allows beside its own 𠮟 塡 剝 頰, and the ones text is usually typed in (first-level already)
    "叱填剥頬",
    "々〆〇〃〻", // iteration, closing and ditto marks, the kanji zero
    "、。「」『』【】〈〉《》〔〕〖〗〘〙〚〛〝〞〟〜〰〽〒〓※…‥", // punctuation and brackets
    // Never drawn (the fallback covers no Latin), but it is the capital the typesetter sizes a fallback font by
    "H",
  ];
  return [...new Set([...parts.join("")])].join("");
}

/** Downloads one of {@link FILES} and checks it is the file that commit has. */
async function download(file: (typeof FILES)[keyof typeof FILES]): Promise<Uint8Array> {
  const res = await fetch(`${SOURCE}/${file.name}`);
  if (!res.ok) throw new Error(`${file.name}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Git's blob hash: SHA-1 over a "blob <size>\0" header and the content
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update(`blob ${bytes.byteLength}\0`);
  hasher.update(bytes);
  const blob = hasher.digest("hex");
  if (blob !== file.blob) throw new Error(`${file.name}: blob ${blob}, expected ${file.blob}`);
  return bytes;
}

/**
 * The names the instance goes by. HarfBuzz pins the axis but keeps the variable font's names, which are its default
 * instance's, Thin; and a cut-down copy shouldn't claim the whole font's name either, so a program that has the real
 * Noto Sans JP installed never takes one for the other.
 */
const NAMES: Record<number, string> = {
  1: "Noto Sans JP Lettering",
  2: "Bold",
  3: "2.004;NotoSansJPLettering-Bold;subset",
  4: "Noto Sans JP Lettering Bold",
  6: "NotoSansJPLettering-Bold",
};
/** Name IDs kept from the original (copyright to licence URL); the rest described the variable font. */
const KEPT_NAME_IDS = 14;

/** A table of a TrueType font: its tag and bytes. */
interface Table {
  tag: string;
  data: Uint8Array;
}

/** The sum of a table's big-endian 32-bit words, zero-padded to a whole word, as the table directory records it. */
function checksum(data: Uint8Array): number {
  const padded = new Uint8Array(Math.ceil(data.byteLength / 4) * 4);
  padded.set(data);
  const view = new DataView(padded.buffer);
  let sum = 0;
  for (let at = 0; at < padded.byteLength; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
  return sum;
}

function readTables(font: Uint8Array): Table[] {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  return Array.from({ length: view.getUint16(4) }, (_, i) => {
    const record = 12 + i * 16;
    const tag = String.fromCharCode(...font.subarray(record, record + 4));
    const offset = view.getUint32(record + 8), length = view.getUint32(record + 12);
    return { tag, data: font.slice(offset, offset + length) };
  });
}

/** The font put back together from its tables (sorted by tag, as the directory must be), with every checksum made again. */
function writeTables(tables: readonly Table[]): Uint8Array {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const header = 12 + sorted.length * 16;
  const size = sorted.reduce((total, { data }) => total + Math.ceil(data.byteLength / 4) * 4, header);
  const font = new Uint8Array(size);
  const view = new DataView(font.buffer);
  const power = 2 ** Math.floor(Math.log2(sorted.length));
  view.setUint32(0, 0x00010000);
  view.setUint16(4, sorted.length);
  view.setUint16(6, power * 16);
  view.setUint16(8, Math.log2(power));
  view.setUint16(10, sorted.length * 16 - power * 16);
  let offset = header, headAt = -1;
  for (const [i, { tag, data }] of sorted.entries()) {
    const record = 12 + i * 16;
    if (tag === "head") {
      headAt = offset;
      // checkSumAdjustment is left out of the head table's own checksum, and set last
      new DataView(data.buffer, data.byteOffset, data.byteLength).setUint32(8, 0);
    }
    font.set([...tag].map((c) => c.charCodeAt(0)), record);
    view.setUint32(record + 4, checksum(data));
    view.setUint32(record + 8, offset);
    view.setUint32(record + 12, data.byteLength);
    font.set(data, offset);
    offset += Math.ceil(data.byteLength / 4) * 4;
  }
  view.setUint32(headAt + 8, (0xb1b0afba - checksum(font)) >>> 0);
  return font;
}

/**
 * A format 0 name table of the Windows English records: those of {@link KEPT_NAME_IDS} and below as the font has them,
 * {@link NAMES} in place of its own.
 */
function renamed(name: Uint8Array): Uint8Array {
  const view = new DataView(name.buffer, name.byteOffset, name.byteLength);
  const strings = view.getUint16(4);
  const names = new Map<number, string>();
  for (let i = 0; i < view.getUint16(2); i++) {
    const at = 6 + i * 12;
    const [platform, encoding, language, id] = [0, 2, 4, 6].map((field) => view.getUint16(at + field));
    if (platform !== 3 || encoding !== 1 || language !== 0x409 || id > KEPT_NAME_IDS) continue;
    const start = strings + view.getUint16(at + 10);
    const utf16 = name.subarray(start, start + view.getUint16(at + 8));
    names.set(id, String.fromCharCode(...Array.from({ length: utf16.length / 2 }, (_, c) => (utf16[c * 2] << 8) | utf16[c * 2 + 1])));
  }
  for (const [id, value] of Object.entries(NAMES)) names.set(Number(id), value);
  const records = [...names.entries()].sort(([a], [b]) => a - b);
  // UTF-16 code units, big-endian (a character past the BMP is two of them)
  const encoded = records.map(([, value]) => {
    const bytes = new Uint8Array(value.length * 2);
    for (let unit = 0; unit < value.length; unit++) new DataView(bytes.buffer).setUint16(unit * 2, value.charCodeAt(unit));
    return bytes;
  });
  const table = new Uint8Array(6 + records.length * 12 + encoded.reduce((total, bytes) => total + bytes.byteLength, 0));
  const out = new DataView(table.buffer);
  out.setUint16(2, records.length);
  out.setUint16(4, 6 + records.length * 12);
  let offset = 0;
  for (const [i, [id]] of records.entries()) {
    const at = 6 + i * 12;
    for (const [field, value] of [[0, 3], [2, 1], [4, 0x409], [6, id], [8, encoded[i].byteLength], [10, offset]]) out.setUint16(at + field, value);
    table.set(encoded[i], 6 + records.length * 12 + offset);
    offset += encoded[i].byteLength;
  }
  return table;
}

/** The instance under {@link NAMES}, and marked bold where a program looks for that (OS/2's selection, head's style). */
function asBold(font: Uint8Array): Uint8Array {
  return writeTables(readTables(font).map(({ tag, data }) => {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (tag === "name") return { tag, data: renamed(data) };
    // fsSelection: BOLD on, REGULAR off
    if (tag === "OS/2") view.setUint16(62, (view.getUint16(62) | 0x20) & ~0x40);
    // macStyle: bold
    if (tag === "head") view.setUint16(44, view.getUint16(44) | 0x01);
    return { tag, data };
  }));
}

const text = await characters();
const [font, licence] = await Promise.all([download(FILES.font), download(FILES.licence)]);

// A Buffer, not a plain Uint8Array: subset-font reads the signature through Buffer's toString
const subset = await subsetFont(Buffer.from(font), text, {
  targetFormat: "sfnt",
  variationAxes: { wght: 700 },
  // The typesetter draws outlines one glyph at a time, so shaping and hinting would be dead weight; vertical metrics
  // too, since stacked lettering sets each glyph upright by its outline. STAT only named the axis
  keepFeatures: [],
  noHinting: true,
  dropTables: ["GSUB", "GPOS", "GDEF", "BASE", "vhea", "vmtx", "VORG", "DSIG", "gasp", "STAT"],
  // The copyright and licence name records travel with the font, as the OFL asks (the rest are replaced: see NAMES)
  preserveNameIds: Array.from({ length: KEPT_NAME_IDS + 1 }, (_, i) => i),
  notdefOutline: true,
});
const lettering = asBold(new Uint8Array(subset.buffer, subset.byteOffset, subset.byteLength));

// Every character asked for must be in the result: a kanji missing here would be lettered as an empty box
const parsed = parse(lettering.buffer);
const missing = [...text].filter((char) => parsed.charToGlyphIndex(char) === 0);
if (missing.length > 0) throw new Error(`the font has no glyph for ${missing.length} of them: ${missing.join("")}`);

await mkdir(OUT_DIR, { recursive: true });
await Bun.write(OUT_FONT, lettering);
await Bun.write(join(OUT_DIR, "OFL.txt"), licence);
console.log(`✔ ${OUT_FONT}: ${[...text].length} characters, ${parsed.numGlyphs} glyphs, ${(lettering.byteLength / 1000).toFixed(0)} kB`);
