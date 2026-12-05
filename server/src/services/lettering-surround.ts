/**
 * What lettering stands on when it isn't a plain bubble: an outline of its own, or a small box.
 *
 * Narration over artwork is usually drawn with an outline, white round black letters or the other way about. The
 * detector marks the letters only, so a clean that goes by its mask leaves the outline standing, and LaMa, which
 * continues what it finds round the hole, spreads that white over the art. The outline has to go with the letters.
 *
 * A box looks the same from close by: one colour all round the letters, which ends after a few pixels. But it is part
 * of the page and has to stay, so it is the letters on it that are filled, with its colour. What tells the two apart is
 * their edge. An outline is drawn at one distance from the letters, all the way round; a box has its own shape, and its
 * edge is near some letters and far from others.
 */
import { dilateMask, labelComponents, type Box } from "@/lib/mask";
import { colourDistance, medianColour } from "@/lib/colour";

/** How far apart letters and surround have to be on some colour channel, or the surround is only their soft edge. */
const MIN_CONTRAST = 80;
/** How far from the surround's colour a pixel may be and still be part of it: scans and JPEGs are never one colour. */
const SURROUND_TOLERANCE = 56;
/** Share of the pixels right next to the letters that has to be the surround's colour. */
const MIN_UNIFORM = 0.6;
/**
 * An outline is at most this share of the lettering's size wide. Outlines on real pages are about a sixth; a small
 * bubble closed tightly round one word can be near its letters all the way too, but not that near.
 */
const MAX_OUTLINE_SHARE = 0.3;
/** Widths looked at whatever the lettering's size: anything narrower goes with the mask's own growth. */
const MIN_REACH = 6;
const MAX_REACH = 48;
/** Share of the surround's edge that lies at one distance from the letters when it is an outline. */
const OUTLINE_EDGE_SHARE = 0.55;
/** Share of an outline's edge that has to be seen at a distance for the outline to reach that far. */
const EDGE_SEEN = 0.15;
/** Pixels taken beyond the outline's edge, where it fades into the art. */
const OUTLINE_FADE = 2;
/** Share of the pixels touching a letter that has to be inside the box: one running over the edge isn't on it. */
const MIN_BOXED = 0.9;
/**
 * Share of a pixel's surroundings (5 × 5) that has to be the box's colour too. White shows between the dots of a
 * screentone, and followed pixel by pixel a white box would run on into the tone beside it.
 */
const MIN_PLAIN = 0.8;
/** How far round a letter its box has to be plain, in pixels, and what share of it: speed lines are white in between. */
const PLAIN_REACH = 8;
const PLAIN_SHARE = 0.9;
/** …in a colour this near the box's own, which a light tone beside a white box isn't. */
const PLAIN_TOLERANCE = 32;
/**
 * Share of the lettering that has to be on the box for it to be one. On real pages a box or a small bubble held at least
 * 89% of its block; where it was about half, it was outlined lettering running over white in the art.
 */
const MIN_ON_BOX = 0.85;
/** Share of the surround that may reach the end of the search and still count as ending before it. */
const MAX_OPEN_SHARE = 0.02;

/** What was found; `pixels` are page pixel indices. */
export type Surround =
  /** The letters and their outline, letters the detector missed included: all of it has to be removed. */
  | { kind: "outline"; width: number; pixels: number[] }
  /**
   * The box, as far as its letters go: `pixels` is everything inside its edge, letters included, and `spare` what is
   * past the edge, which cleaning them must not touch. Pixels nearer to a letter that runs over the edge are in neither:
   * that letter is on the art (`whole` is false when there is one).
   */
  | { kind: "box"; pixels: number[]; spare: number[]; whole: boolean };

/** Distance to the nearest set pixel, in pixels: a 3–4 chamfer, within a few percent of the true distance. */
function distanceTo(mask: Uint8Array, width: number, height: number): Float32Array {
  const far = 3 * (width + height);
  const d = new Float32Array(width * height);
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : far;
  const relax = (p: number, q: number, cost: number): void => {
    if (d[q]! + cost < d[p]!) d[p] = d[q]! + cost;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (x > 0) relax(p, p - 1, 3);
      if (y === 0) continue;
      relax(p, p - width, 3);
      if (x > 0) relax(p, p - width - 1, 4);
      if (x < width - 1) relax(p, p - width + 1, 4);
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const p = y * width + x;
      if (x < width - 1) relax(p, p + 1, 3);
      if (y === height - 1) continue;
      relax(p, p + width, 3);
      if (x < width - 1) relax(p, p + width + 1, 4);
      if (x > 0) relax(p, p + width - 1, 4);
    }
  }
  for (let i = 0; i < d.length; i++) d[i]! /= 3;
  return d;
}

/**
 * About how large a letter is. Letters of a line often touch in the mask, so a blob's short side is taken, which is the
 * line's thickness; and the large blobs count for more, or the reading aids beside the kanji would set the size.
 */
function letteringSize(strokes: Uint8Array, width: number, height: number): number {
  const { boxes } = labelComponents(strokes, width, height);
  const sides = boxes.map((b) => Math.min(b.w, b.h)).sort((a, b) => a - b);
  const total = sides.reduce((sum, side) => sum + side * side, 0);
  let seen = 0;
  for (const side of sides) {
    seen += side * side;
    if (seen >= total / 2) return side;
  }
  return 0;
}

/**
 * Looks at what is round the lettering of `region` and says whether it is an outline or a box; null when it is neither,
 * and the lettering stands on the art itself.
 *
 * `strokes` are the pixels known to be lettering. `keep` are pixels that must stay whatever they look like: what
 * somebody erased from the mask, and lettering that isn't being cleaned.
 */
export function findSurround(
  rgb: Buffer,
  pageWidth: number,
  pageHeight: number,
  strokes: Uint8Array,
  region: Box,
  keep?: Uint8Array,
): Surround | null {
  const inRegion = new Uint8Array(region.w * region.h);
  let count = 0;
  for (let y = 0; y < region.h; y++) {
    for (let x = 0; x < region.w; x++) {
      if (!strokes[(y + region.y) * pageWidth + x + region.x]) continue;
      inRegion[y * region.w + x] = 1;
      count++;
    }
  }
  if (count === 0) return null;
  const size = letteringSize(inRegion, region.w, region.h);
  const reach = Math.round(Math.min(MAX_REACH, Math.max(MIN_REACH, size * MAX_OUTLINE_SHARE)));
  // Twice as far as an outline can be: a box's edge may be further off, and what doesn't end by then is the page
  const limit = Math.max(reach, Math.round(Math.min(MAX_REACH, size * 0.45))) * 2;

  // From here on everything is in a window round the region, with its own coordinates
  const left = Math.max(0, region.x - limit - 2), top = Math.max(0, region.y - limit - 2);
  const width = Math.min(pageWidth, region.x + region.w + limit + 2) - left;
  const height = Math.min(pageHeight, region.y + region.h + limit + 2) - top;
  const onPage = (p: number): number => (Math.floor(p / width) + top) * pageWidth + (p % width) + left;
  const letters = new Uint8Array(width * height);
  const kept = new Uint8Array(width * height);
  for (let p = 0; p < letters.length; p++) {
    const q = onPage(p);
    letters[p] = strokes[q] ? 1 : 0;
    kept[p] = keep?.[q] ? 1 : 0;
  }
  // A neighbour's letters in the window are lettering too, but it is this region's that are asked about
  const own = Uint8Array.from(letters);
  for (let p = 0; p < own.length; p++) {
    const x = (p % width) + left, y = Math.floor(p / width) + top;
    if (x < region.x || y < region.y || x >= region.x + region.w || y >= region.y + region.h) own[p] = 0;
  }
  let distance = distanceTo(own, width, height);

  const inside: number[] = [], beside: number[] = [];
  for (let p = 0; p < own.length; p++) {
    if (own[p]) inside.push(onPage(p));
    // From the second pixel out: the first is the letters' own soft edge
    else if (!letters[p] && !kept[p] && distance[p]! > 1.5 && distance[p]! <= 4) beside.push(onPage(p));
  }
  if (beside.length === 0) return null;
  const letterColour = medianColour(rgb, inside);
  const colour = medianColour(rgb, beside);
  // Each letter pixel against the surround, and the middle of those: letters in several inks have a median colour that
  // may be none of them, and as like the surround as cyan, magenta and yellow together are like white
  const contrasts = Uint8Array.from(inside, (q) => colourDistance(rgb, q, colour)).sort();
  if (contrasts[Math.floor(contrasts.length / 2)]! < MIN_CONTRAST) return null;
  const isSurround = (p: number): boolean => colourDistance(rgb, onPage(p), colour) <= SURROUND_TOLERANCE;
  if (beside.filter((q) => colourDistance(rgb, q, colour) <= SURROUND_TOLERANCE).length / beside.length < MIN_UNIFORM) return null;

  /** The surround, followed from the letters outwards over the pixels `belongs` takes. */
  const follow = (belongs: (p: number) => boolean): { surround: Uint8Array; visited: Uint8Array; area: number; open: number } => {
    const surround = new Uint8Array(width * height);
    const visited = Uint8Array.from(own);
    const queue: number[] = [];
    for (let p = 0; p < own.length; p++) if (own[p]) queue.push(p);
    let area = 0, open = 0;
    while (queue.length > 0) {
      const p = queue.pop()!;
      const x = p % width;
      for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
        if (q < 0 || q >= visited.length || visited[q] || kept[q]) continue;
        const d = distance[q]!;
        if (!letters[q] && d > 1.5 && !belongs(q)) continue;
        visited[q] = 1;
        surround[q] = 1;
        area++;
        if (d > limit - 1) open++;
        if (d <= limit) queue.push(q);
      }
    }
    return { surround, visited, area, open };
  };
  /** Where a surround ends: the distance from the letters most of its edge lies at (`at`), the furthest it was seen at (`end`), and how much of it that is. */
  const edgeOf = ({ surround, visited, open }: ReturnType<typeof follow>): { at: number; end: number; share: number } => {
    const edge = new Float32Array(limit + 2);
    // What leaves the window has no edge there to count, so it counts as edge somewhere else
    let edges = open;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const p = y * width + x;
        if (!surround[p] || letters[p]) continue;
        const d = distance[p]!;
        if (d <= 1.5 || d > limit) continue;
        if (![p - 1, p + 1, p - width, p + width].some((q) => !visited[q] && !letters[q] && distance[q]! > d)) continue;
        edge[Math.round(d)]!++;
        edges++;
      }
    }
    let at = 0, best = 0, band = 0;
    for (let w = 2; w <= reach; w++) {
      const spread = Math.max(1, Math.round(w / 5));
      let near = 0;
      for (let d = Math.max(0, w - spread); d <= Math.min(limit, w + spread); d++) near += edge[d]!;
      if (near > best) [at, best, band] = [w, near, spread];
    }
    // The band is named by its middle, but the outline ends where its edge was seen: the furthest of it in the band, or
    // a wide outline keeps its outer rows when the first band to hold all of its edge is one centred short of it. A few
    // stray pixels further out are a corner of the art, not the edge
    let end = at;
    for (let d = Math.min(limit, at + band); d > at; d--) {
      if (edge[d]! >= best * EDGE_SEEN) {
        end = d;
        break;
      }
    }
    return { at, end, share: edges === 0 ? 0 : best / edges };
  };

  const isPlain = (p: number): boolean => colourDistance(rgb, onPage(p), colour) <= PLAIN_TOLERANCE;
  const plain = (p: number): boolean => {
    if (!isPlain(p)) return false;
    const px = p % width, py = Math.floor(p / width);
    let seen = 0, same = 0;
    for (let y = Math.max(0, py - 2); y <= Math.min(height - 1, py + 2); y++) {
      for (let x = Math.max(0, px - 2); x <= Math.min(width - 1, px + 2); x++) {
        const q = y * width + x;
        if (letters[q]) continue;
        seen++;
        if (isPlain(q)) same++;
      }
    }
    return same >= seen * MIN_PLAIN;
  };
  const box = follow(plain);
  // Followed pixel by pixel, white also runs on into the art along every thin white line there, and over the plain
  // surround alone an outline too thin for it ends nowhere: one of the two shows an outline that is there. The plain one
  // stops a pixel short, its last being next to the art
  const [byPixel, byPlain] = [edgeOf(follow(isSurround)), edgeOf(box)];
  const found = byPixel.share >= OUTLINE_EDGE_SHARE ? byPixel : byPlain.share >= OUTLINE_EDGE_SHARE ? { ...byPlain, at: byPlain.at + 1, end: byPlain.end + 1 } : null;
  const outline = found?.at ?? 0;
  if (found) {
    const missed = missedLetters(rgb, own, letters, kept, distance, outline, width, height, onPage, letterColour, colour, region, left, top);
    if (missed.length > 0) {
      for (const p of missed) own[p] = 1;
      distance = distanceTo(own, width, height);
    }
    const pixels: number[] = [];
    // Removed out to where its edge was seen, which can be past the width it is known by
    for (let p = 0; p < own.length; p++) if (distance[p]! <= found.end + OUTLINE_FADE && !kept[p]) pixels.push(onPage(p));
    return { kind: "outline", width: outline, pixels };
  }
  // Open paper isn't a box: lettering there is against something, or flat fill had taken it, and LaMa draws that on
  if (box.area === 0 || box.open / box.area > MAX_OPEN_SHARE) return null;
  // Its last pixels aren't plain, with the edge among their surroundings, but they are the box's
  const grown = dilateMask(box.visited, width, height, 2);
  for (let p = 0; p < grown.length; p++) if (grown[p] && !box.visited[p] && (kept[p] || !isSurround(p))) grown[p] = 0;
  const boxed = insideOf(grown, width, height);
  const onBox = new Uint8Array(own.length), overEdge = new Uint8Array(own.length);
  const { labels, boxes } = labelComponents(own, width, height);
  const touching = new Uint32Array(boxes.length + 1), held = new Uint32Array(boxes.length + 1);
  const around = new Uint32Array(boxes.length + 1), alike = new Uint32Array(boxes.length + 1);
  for (let p = 0; p < own.length; p++) {
    // Past the letter's soft edge
    if (labels[p] || distance[p]! <= 1.5 || distance[p]! > PLAIN_REACH) continue;
    const letter = nearestLabel(labels, p, PLAIN_REACH, width, height);
    if (distance[p]! <= 4) {
      touching[letter]!++;
      if (boxed[p]) held[letter]!++;
    }
    if (!boxed[p] || letters[p]) continue;
    around[letter]!++;
    if (isPlain(p)) alike[letter]!++;
  }
  let areaOnBox = 0;
  for (let p = 0; p < own.length; p++) {
    const letter = labels[p]!;
    if (letter === 0) {
      // Another block's letter isn't this box's to fill, and what is nearer to it isn't this box's to spare
      if (letters[p]) overEdge[p] = 1;
      continue;
    }
    if (held[letter]! >= touching[letter]! * MIN_BOXED && alike[letter]! >= around[letter]! * PLAIN_SHARE) {
      onBox[p] = 1;
      areaOnBox++;
    } else overEdge[p] = 1;
  }
  if (areaOnBox < count * MIN_ON_BOX) return null;
  const whole = areaOnBox === count;
  const toBox = distanceTo(onBox, width, height), toArt = distanceTo(overEdge, width, height);
  const pixels: number[] = [], spare: number[] = [];
  for (let p = 0; p < boxed.length; p++) {
    if (toArt[p]! <= toBox[p]!) continue;
    (boxed[p] && !kept[p] ? pixels : spare).push(onPage(p));
  }
  return { kind: "box", pixels, spare, whole };
}

/** The label nearest to `p` within `radius` pixels, or 0. */
function nearestLabel(labels: Int32Array, p: number, radius: number, width: number, height: number): number {
  const px = p % width, py = Math.floor(p / width);
  let label = 0, best = Infinity;
  for (let y = Math.max(0, py - radius); y <= Math.min(height - 1, py + radius); y++) {
    for (let x = Math.max(0, px - radius); x <= Math.min(width - 1, px + radius); x++) {
      const found = labels[y * width + x]!;
      const d = (x - px) ** 2 + (y - py) ** 2;
      if (found && d < best) [label, best] = [found, d];
    }
  }
  return label;
}

/** `shape` with its holes filled: everything that can't be reached from the window's edge without crossing it. */
function insideOf(shape: Uint8Array, width: number, height: number): Uint8Array {
  const outside = new Uint8Array(shape.length);
  const queue: number[] = [];
  const reach = (p: number): void => {
    if (shape[p] || outside[p]) return;
    outside[p] = 1;
    queue.push(p);
  };
  for (let x = 0; x < width; x++) { reach(x); reach((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { reach(y * width); reach(y * width + width - 1); }
  while (queue.length > 0) {
    const p = queue.pop()!;
    const x = p % width;
    if (x > 0) reach(p - 1);
    if (x < width - 1) reach(p + 1);
    if (p >= width) reach(p - width);
    if (p < shape.length - width) reach(p + width);
  }
  return outside.map((v) => (v ? 0 : 1));
}

/**
 * Letters the detector missed beside the ones it found, as it does with long dashes and dots: blobs of the letters'
 * colour inside the block that wear the same outline. Both halves of that matter. The colour all round at the outline's
 * width says it has one, and something else just past it says the outline ends there, which artwork on white doesn't.
 */
function missedLetters(
  rgb: Buffer, own: Uint8Array, letters: Uint8Array, kept: Uint8Array, distance: Float32Array, outline: number,
  width: number, height: number, onPage: (p: number) => number, letterColour: readonly number[], colour: readonly number[],
  region: Box, left: number, top: number,
): number[] {
  const candidates = new Uint8Array(own.length);
  for (let p = 0; p < own.length; p++) {
    const x = (p % width) + left, y = Math.floor(p / width) + top;
    if (x < region.x || y < region.y || x >= region.x + region.w || y >= region.y + region.h) continue;
    if (letters[p] || kept[p] || distance[p]! <= 1.5) continue;
    if (colourDistance(rgb, onPage(p), letterColour) < colourDistance(rgb, onPage(p), colour)) candidates[p] = 1;
  }
  const { labels, boxes, areas } = labelComponents(candidates, width, height);
  const found: number[] = [];
  const margin = outline + 6;
  // The band is the outline's inside, short of its fading edge; for a thin one that would be nothing, so it is the
  // pixel next to the blob's soft edge at least
  const bandEnd = Math.max(outline - 1, 2);
  for (const [i, box] of boxes.entries()) {
    if (areas[i]! < outline) continue;
    const x0 = Math.max(0, box.x - margin), y0 = Math.max(0, box.y - margin);
    const w = Math.min(width, box.x + box.w + margin) - x0, h = Math.min(height, box.y + box.h + margin) - y0;
    const blob = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (labels[(y + y0) * width + x + x0] === i + 1) blob[y * w + x] = 1;
    const d = distanceTo(blob, w, h);
    let band = 0, bandSurround = 0, past = 0, pastSurround = 0;
    for (let q = 0; q < d.length; q++) {
      const p = (Math.floor(q / w) + y0) * width + (q % w) + x0;
      // Near a letter already found, its outline and this one's are the same white
      if (distance[p]! <= outline + OUTLINE_FADE) continue;
      const same = colourDistance(rgb, onPage(p), colour) <= SURROUND_TOLERANCE;
      if (d[q]! > 1.5 && d[q]! <= bandEnd) { band++; if (same) bandSurround++; }
      else if (d[q]! > outline + 2 && d[q]! <= outline + 5) { past++; if (same) pastSurround++; }
    }
    if (band === 0 || past === 0 || bandSurround / band < 0.85 || pastSurround / past > 0.5) continue;
    for (let q = 0; q < blob.length; q++) if (blob[q]) found.push((Math.floor(q / w) + y0) * width + (q % w) + x0);
  }
  return found;
}
