/**
 * Where a block of comic lettering breaks into lines. Filling each line as far as it goes gives ragged blocks
 * (`IF YOU | KEEP | THIS UP, | YOU'LL`), so whole sets of breaks are scored instead, on the two things a letterer looks
 * at: the outline the lines make, and how the text reads across the breaks.
 *
 * The rules are the ones comic lettering guides agree on: the first and last lines no longer than those between them,
 * the body nearly flat rather than a diamond or an hourglass, the first of two lines the shorter, breaks after
 * punctuation, and nothing stranded — a lone mark, a short last word, a word left behind a comma or full stop.
 *
 * Costs are on one scale, where about 1 is a plainly bad line. They are ratios of widths, so the same breaks cost the
 * same at every size and laying a block out again at the size it was given changes nothing.
 */

/** A piece of text that stays whole on a line. */
export interface BreakPiece {
  text: string;
  /** Joins the piece before it without a space. */
  glue: boolean;
  /** Has to start a line. */
  startsLine: boolean;
  width: number;
}

/** The kind of block being broken. */
export interface BlockStyle {
  /** Centred lettering is shaped; text set against one side is a paragraph, whose last line may be what it likes. */
  centred: boolean;
  /** The block's line breaks were typed, so one more than those needs a better reason. */
  typed: boolean;
  /** Width over height of the room there is: a block of much the same proportions sits best in it. */
  aspect: number;
  /** 0 for a narration box, which takes wide lines as they come, to 1 for a round bubble, which wants a stack. */
  roundness: number;
  /** Height of a line, in the unit widths are in. */
  lineHeight: number;
}

/** Breaks for one number of lines: the index each line ends before, and what the set costs. */
export interface BreakSet {
  ends: number[];
  cost: number;
}

/** A full stop or its like closing a word, or the heart or note that does a full stop's job in manga. */
const SENTENCE_END = /[.!?♥♡♩♪♫♬★☆]["'”’)\]]*$/;
const TRAILING_OFF = /(?:\.{2,}|…|--|—|[,;:])["'”’)\]]*$/;
/** Abbreviated titles, whose full stop ends nothing. */
const ABBREVIATION = /^["'“‘(]*(?:mr|mrs|ms|dr|st|vs|prof)\.$/i;
/** Whether a word closes a sentence, its full stop being more than an abbreviation's. */
export const endsSentence = (word: string): boolean => SENTENCE_END.test(word) && !ABBREVIATION.test(word);
const HAS_WORD = /[\p{L}\p{N}]/u;

const MARK_ALONE = 8;
/** A mark set off by a space (`LA LA LA ♪`) belongs to what it follows. */
const MARK_FIRST = 2;
const DANGLING_SENTENCE = 0.9;
const DANGLING_CLAUSE = 0.45;
/** The other way about: a line that opens with the last word of what the line before was saying (`TEN YEARS | AGO, THE`). */
const CARRIED_SENTENCE = 0.6;
const CARRIED_CLAUSE = 0.3;
/** A title at the end of a line, away from its name. */
const TITLE_LEFT = 0.6;
const SENTENCE_INSIDE = 0.08;
const BREAK_AFTER_SENTENCE = -0.25;
const BREAK_AFTER_CLAUSE = -0.15;
/** A word of up to three letters with a line of the body to itself. */
const TINY_WORD_ALONE = 0.5;
const TINY_WORD = 3;
/** A single short word left for the last line. */
const SHORT_LAST_WORD = 0.5;
const SHORT_LAST_RATIO = 0.5;
/** Differences in width below this share aren't seen, hand lettering being what it is. */
const UNNOTICED = 0.04;
/** An edge line outside the body, or the first of two the longer: wrong at once, and worse the further it goes. */
const WRONG_WAY = 0.3;
const WRONG_WAY_SLOPE = 3;
const BODY_FLATNESS = 3;
/** An edge line may be this short of the body before it looks cut off. */
const SHORT_EDGE = 0.5;
const SHORT_EDGE_SLOPE = 2;
const LOPSIDED = 0.35;
const LOPSIDED_SLOPE = 0.5;
const ASPECT = 0.15;
/** Proportions past these aren't followed: a tall thin bubble doesn't want a tall thin block. */
const ASPECT_RANGE = [0.9, 3] as const;
/** A box takes a line as wide as it comes: without a reason to, its text isn't broken. */
const LINE_IN_BOX = 0.05;
/** For a break nobody typed, in text whose breaks were: never for looks, only for lines that don't fit as typed. */
const EXTRA_BREAK = 10;
/** Widths of the edge lines, as shares of the body's, that the search aims for. Each aim is scored on what it finds. */
const EDGE_AIMS = [0.95, 0.8, 0.6];

/** A text's pieces with what every line made of them needs, worked out once and used for each size and line count. */
export class LineBreaker {
  private readonly widthUpTo: number[] = [0];
  private readonly gapUpTo: number[] = [0];
  private readonly sentence: boolean[];
  private readonly clause: boolean[];
  private readonly forced: number;
  /** Pieces with no letter or digit in them, and words short enough to look lost on a line of their own. */
  private readonly mark: boolean[];
  private readonly tiny: boolean[];
  private readonly sentencesUpTo: number[] = [0];
  /** How many pieces there are, the widest of them, and the width of them all without the spaces. */
  readonly count: number;
  readonly widest: number;
  readonly inked: number;

  constructor(private readonly pieces: readonly BreakPiece[], private readonly space: number, private readonly style: BlockStyle) {
    for (const [i, piece] of pieces.entries()) {
      this.widthUpTo.push(this.widthUpTo[i] + piece.width);
      this.gapUpTo.push(this.gapUpTo[i] + (i === 0 || piece.glue ? 0 : space));
    }
    this.clause = pieces.map(({ text }) => TRAILING_OFF.test(text));
    this.sentence = pieces.map(({ text }, i) => !this.clause[i] && endsSentence(text));
    this.forced = pieces.filter((piece, i) => i > 0 && piece.startsLine).length;
    this.mark = pieces.map(({ text }) => !HAS_WORD.test(text));
    this.tiny = pieces.map(({ text }) => (text.match(/[\p{L}\p{N}]/gu) ?? []).length <= TINY_WORD);
    for (const [i, ends] of this.sentence.entries()) this.sentencesUpTo.push(this.sentencesUpTo[i] + (ends ? 1 : 0));
    this.count = pieces.length;
    this.widest = pieces.reduce((widest, piece) => Math.max(widest, piece.width), 0);
    this.inked = this.widthUpTo[pieces.length];
  }

  /** Width of a line holding the pieces from `start` up to `end`. */
  width(start: number, end: number): number {
    return this.widthUpTo[end] - this.widthUpTo[start] + this.gapUpTo[end] - this.gapUpTo[start + 1];
  }

  /** Whether the pieces go into lines of these widths at all, using every line. */
  fits(available: readonly number[]): boolean {
    const { pieces } = this;
    if (available.length > pieces.length) return false;
    let next = 0, usedAll = true;
    for (const room of available) {
      const end = this.fill(next, next, room);
      if (end === next) usedAll = false;
      next = end;
    }
    // Every line took all it had room for, so if something is left over then nothing else would do either
    if (next < pieces.length) return false;
    // A line left empty may still be filled by taking less of the ones before it
    return usedAll || this.fitsInEvery(available);
  }

  /** Where a line of this width from `start` would be full, knowing it holds the pieces up to `end`. */
  private fill(start: number, end: number, room: number): number {
    const { pieces } = this;
    while (end < pieces.length && (end === start || !pieces[end].startsLine) && this.width(start, end + 1) <= room) end++;
    return end;
  }

  /**
   * The same as {@link fits}, sure of the answer where a line is too narrow for the piece that filling the ones before
   * it leaves there (a notch, the waist of two joined bubbles): every place each line could end is kept, not the furthest.
   */
  private fitsInEvery(available: readonly number[]): boolean {
    const total = this.pieces.length;
    let reached = new Uint8Array(total + 1);
    reached[0] = 1;
    for (const room of available) {
      const next = new Uint8Array(total + 1);
      // A line starting later ends no earlier, so each place is marked once
      let marked = 0;
      for (let start = 0, end = 0; start < total; start++) {
        if (!reached[start]) continue;
        end = this.fill(start, Math.max(start, end), room);
        for (marked = Math.max(marked, start); marked < end; marked++) next[marked + 1] = 1;
      }
      reached = next;
    }
    return reached[total] === 1;
  }

  /** The best breaks into exactly as many lines as there are widths, or null when they don't go. */
  best(available: readonly number[]): BreakSet | null {
    const count = available.length;
    if (count > this.pieces.length || count <= this.forced) return null;
    let best: BreakSet | null = null;
    for (const edge of count === 1 ? [1] : EDGE_AIMS) {
      const ends = this.search(available, edge);
      // What fits doesn't depend on the aim
      if (!ends) return null;
      const cost = this.cost(ends);
      if (!best || cost < best.cost) best = { ends, cost };
    }
    return best;
  }

  /**
   * The breaks closest to a block whose edge lines (a paragraph's last) are `edge` as wide as its body. Lines are
   * weighed one by one here, which is what lets every set of breaks be covered at once; how they look together is for
   * {@link cost}.
   */
  private search(available: readonly number[], edge: number): number[] | null {
    const { pieces } = this;
    const count = available.length, total = pieces.length;
    const { centred } = this.style;
    const isEdge = (line: number): boolean => (centred ? line === 0 || (count > 2 && line === count - 1) : line === count - 1);
    const shares = available.map((_, line) => (isEdge(line) ? edge : 1));
    // Each break drops a space, as far as there are any: glued pieces have none between them
    const dropped = Math.min((count - 1) * this.space, this.gapUpTo[total]);
    const body = Math.max(Number.EPSILON, this.width(0, total) - dropped) / shares.reduce((sum, share) => sum + share, 0);

    // reached[end]: the cheapest way to have set the pieces before `end` in the lines so far
    let reached = new Float64Array(total + 1).fill(Infinity);
    reached[0] = 0;
    const from: Int32Array[] = [];
    for (const [line, room] of available.entries()) {
      const next = new Float64Array(total + 1).fill(Infinity);
      const origin = new Int32Array(total + 1).fill(-1);
      const last = line === count - 1;
      for (let start = line; start < total; start++) {
        if (reached[start] === Infinity) continue;
        for (let end = start + 1; end <= total; end++) {
          if (end - 1 > start && pieces[end - 1].startsLine) break;
          const width = this.width(start, end);
          if (width > room) break;
          if (last && end < total) continue;
          const off = (width - shares[line] * body) / body;
          const cost = reached[start] + BODY_FLATNESS * off * off + this.readingCost(start, end);
          if (cost < next[end]) {
            next[end] = cost;
            origin[end] = start;
          }
        }
      }
      reached = next;
      from.push(origin);
    }
    if (reached[total] === Infinity) return null;
    const ends: number[] = [];
    for (let line = count - 1, end = total; line >= 0; line--) {
      ends.unshift(end);
      end = from[line][end];
    }
    return ends;
  }

  /** What a set of breaks costs: how each line reads, the outline they make, and its proportions against the room. */
  cost(ends: readonly number[]): number {
    const { style } = this;
    const widths = ends.map((end, line) => this.width(line === 0 ? 0 : ends[line - 1], end));
    let cost = ends.reduce((sum, end, line) => sum + this.readingCost(line === 0 ? 0 : ends[line - 1], end), 0);
    cost += style.centred ? outlineCost(widths) : paragraphCost(widths);
    if (widths.length > 1) {
      const last = widths.length - 1;
      const alone = ends[last] - ends[last - 1] === 1;
      if (alone && widths[last] < SHORT_LAST_RATIO * Math.max(...widths.slice(0, last))) cost += SHORT_LAST_WORD;
    }
    const [least, most] = ASPECT_RANGE;
    const wanted = Math.min(most, Math.max(least, style.aspect));
    const off = Math.log(Math.max(...widths) / (widths.length * style.lineHeight) / wanted);
    // A single short word is wider than it is high whatever is done with it
    if (this.pieces.length > 1) cost += ASPECT * (0.1 + 0.9 * style.roundness) * off * off;
    cost += LINE_IN_BOX * (1 - style.roundness) * (widths.length - 1);
    if (style.typed) cost += EXTRA_BREAK * (widths.length - 1 - this.forced);
    return cost;
  }

  /** How one line reads: where it stops, and what is left hanging at its end. */
  private readingCost(start: number, end: number): number {
    const { pieces, sentence, clause } = this;
    const last = end === pieces.length;
    const alone = end - start === 1;
    let cost = 0;
    if (this.mark[start]) cost += alone ? MARK_ALONE : start > 0 ? MARK_FIRST : 0;
    else if (alone && this.tiny[start] && start > 0 && !last && !sentence[start] && !clause[start]) cost += TINY_WORD_ALONE;
    if (!alone && start > 0 && !sentence[start - 1] && !clause[start - 1]) cost += sentence[start] ? CARRIED_SENTENCE : clause[start] ? CARRIED_CLAUSE : 0;
    cost += SENTENCE_INSIDE * (this.sentencesUpTo[end - 1] - this.sentencesUpTo[start]);
    if (last) return cost;
    if (ABBREVIATION.test(pieces[end - 1].text)) return cost + TITLE_LEFT;
    if (sentence[end - 1]) return cost + BREAK_AFTER_SENTENCE;
    if (clause[end - 1]) return cost + BREAK_AFTER_CLAUSE;
    if (!alone && sentence[end - 2]) cost += DANGLING_SENTENCE;
    else if (!alone && clause[end - 2]) cost += DANGLING_CLAUSE;
    return cost;
  }
}

/** The outline a centred block's lines make. */
function outlineCost(widths: readonly number[]): number {
  if (widths.length === 1) return 0;
  const first = widths[0], last = widths[widths.length - 1];
  if (widths.length === 2) {
    const longer = Math.max(first, last);
    return wrongWay((first - last) / longer) + shortEdge(first / longer);
  }
  const body = widths.slice(1, -1);
  const widest = Math.max(...body);
  let cost = 0;
  for (const edge of [first, last]) cost += wrongWay((edge - widest) / Math.max(edge, widest)) + shortEdge(edge / widest);
  for (const width of body) cost += BODY_FLATNESS * (1 - width / widest) ** 2;
  return cost + LOPSIDED_SLOPE * Math.max(0, Math.abs(first - last) / widest - LOPSIDED);
}

/** Text set against one side: an even edge, whatever is left for the last line. */
function paragraphCost(widths: readonly number[]): number {
  const widest = Math.max(...widths);
  return widths.slice(0, -1).reduce((sum, width) => sum + BODY_FLATNESS * (1 - width / widest) ** 2, 0);
}

/** A line longer than the one that should be, by this share. */
const wrongWay = (excess: number): number => (excess > UNNOTICED ? WRONG_WAY + WRONG_WAY_SLOPE * excess : 0);
const shortEdge = (ratio: number): number => SHORT_EDGE_SLOPE * Math.max(0, SHORT_EDGE - ratio);
