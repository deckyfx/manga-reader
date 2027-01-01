/**
 * Which fonts belong together, and which of them letters a run that is bold or italic. A family of installed fonts is
 * told from the file names alone (`WildWords-Regular.ttf`, `WildWords-Bold.ttf`, `WildWords-BoldItalic.ttf`), since
 * that is how fonts are shipped; Anime Ace's three files are a family too. A face the family doesn't have is made from
 * one it does (see {@link chooseMember}). Browser-safe.
 */

/** Whether a face is bold, italic, both or neither. */
export interface FaceKind {
  bold: boolean;
  italic: boolean;
}

/** What to letter a run in: one of the family's faces, thickened and slanted where the family has no such face. */
export interface MemberChoice<F> {
  face: F;
  /** Drawn bolder than the face is. */
  embolden: boolean;
  /** Slanted, the face being upright. */
  slant: boolean;
}

/** Style words at the end of a font's file name, before the extension: `-Bold`, ` Italic`, `BoldOblique`, `_Regular`. */
const STYLE_WORDS = /(?:[-_ ]?(?:regular|book|normal|roman|bold|black|heavy|italic|oblique))+$/i;
const EXTENSION = /\.(?:ttf|otf)$/i;

/** The family a font file belongs to: its name without the extension and the style words at its end, in lower case. */
export function familyName(file: string): string {
  const stem = file.replace(EXTENSION, "");
  // A name that is nothing but a style word (`Bold.ttf`) is a family of its own
  return (stem.replace(STYLE_WORDS, "").replace(/[-_ ]+$/, "") || stem).toLowerCase();
}

/** What a font file's name says it is. */
export function faceKindOf(file: string): FaceKind {
  const style = file.replace(EXTENSION, "").match(STYLE_WORDS)?.[0] ?? "";
  return { bold: /bold|black|heavy/i.test(style), italic: /italic|oblique/i.test(style) };
}

/** The fonts among `available` in the same family as `file`, itself included when it is there. */
export function familyOf<T extends string>(file: T, available: readonly T[]): T[] {
  const family = familyName(file);
  return available.filter((other) => familyName(other) === family);
}

/**
 * The face of a family to letter a run in, over the block's own face `base`: the face that is exactly what is wanted
 * when the family has it; otherwise the upright face of that weight, slanted (bold italic is bold, slanted), or the
 * italic thickened; failing all of those, the block's own face with both made. Bold asked of a face that is bold
 * already is thickened further, so it still stands out; italic asked of an italic face changes nothing.
 */
export function chooseMember<F>(
  members: readonly { face: F; kind: FaceKind }[],
  base: { face: F; kind: FaceKind },
  run: FaceKind,
): MemberChoice<F> {
  const want: FaceKind = { bold: base.kind.bold || run.bold, italic: base.kind.italic || run.italic };
  const bolder = base.kind.bold && run.bold;
  const find = (kind: FaceKind): F | undefined => members.find((m) => m.kind.bold === kind.bold && m.kind.italic === kind.italic)?.face;
  // The block's own face first: a family may have two of a kind (`Foo.ttf` and `Foo-Regular.ttf`)
  if (want.bold === base.kind.bold && want.italic === base.kind.italic) return { face: base.face, embolden: bolder, slant: false };
  const exact = find(want);
  if (exact !== undefined) return { face: exact, embolden: bolder, slant: false };
  const upright = find({ bold: want.bold, italic: false });
  if (upright !== undefined) return { face: upright, embolden: bolder, slant: want.italic };
  const slanted = find({ bold: false, italic: want.italic });
  if (slanted !== undefined) return { face: slanted, embolden: true, slant: false };
  return { face: base.face, embolden: bolder || (want.bold && !base.kind.bold), slant: want.italic && !base.kind.italic };
}
