import { FabricImage, type Canvas } from "fabric";
import { pageFileUrl, type PageFile, type RetouchBrush } from "../../api";
import { strokeBounds, type Area, type Point } from "./brush";
import type { PageSize } from "./geometry";
import { context, pageCanvas, paintedPng, sameData } from "./mask-layers";

/** Tint of a remove stroke while it is painted and while its spot is being cleaned. */
const REMOVE_COLOR = "#e879f9";
const REMOVE_OPACITY = 0.5;

/**
 * One stroke's change to the retouch layer: its pixels around the stroke before and after, for undo and redo. A remove
 * stroke has one too when it took clone or restore strokes off (see `eraseUnder`).
 */
export interface RetouchRecord {
  brush: RetouchBrush;
  area: Area;
  before: ImageData;
  after: ImageData;
}

/** One remove stroke: the spot to clean again, as the area it lies in and a page-size painted mask (PNG data URL). */
export interface RemoveRecord {
  brush: "remove";
  area: Area;
  mask: string;
}

interface Stroke {
  brush: RetouchBrush;
  size: number;
  last: Point;
  min: Point;
  max: Point;
  /** What a clone or restore stroke copies from, and how far from the brush (nothing for remove). */
  source: HTMLCanvasElement | null;
  offset: Point;
}

/** Fetches a page image into a page-size canvas; null when the page doesn't have it. */
async function fetchInto(pageId: string, file: PageFile, page: PageSize, signal: AbortSignal): Promise<HTMLCanvasElement | null> {
  const res = await fetch(pageFileUrl(pageId, file, Date.now()), { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  const bitmap = await createImageBitmap(await res.blob());
  const canvas = pageCanvas(page);
  context(canvas).drawImage(bitmap, 0, 0, page.width, page.height);
  bitmap.close();
  return canvas;
}

/**
 * The page's retouch layer (retouch.png on the server) as the Studio paints it: a page-size canvas drawn over the
 * cleaned page, through a Fabric image above the background and below everything else. The clone brush copies the page
 * as it shows (the cleaned page with this layer over it), the restore brush the original; the remove brush paints a
 * tinted spot on a separate overlay, which the server cleans and the canvas then drops.
 *
 * The page images the brushes copy from are loaded only once the tool is picked (`loadSources`): walking through
 * pages shouldn't download every page's original twice.
 */
export class RetouchLayer {
  private readonly layer: HTMLCanvasElement;
  /** The layer as it was when the current stroke began. */
  private readonly snapshot: HTMLCanvasElement;
  /** Remove strokes, waiting to be cleaned. */
  private readonly removal: HTMLCanvasElement;
  private readonly image: FabricImage;
  private readonly removalImage: FabricImage;
  private original: HTMLCanvasElement | null = null;
  private cleaned: HTMLCanvasElement | null = null;
  private sources: Promise<void> | null = null;
  /** The sources have been loaded (or found missing). */
  private loaded = false;
  private stroke: Stroke | null = null;
  /** Ends the downloads of the brushes' sources when the layer leaves the canvas. */
  private readonly downloads = new AbortController();

  constructor(private readonly pageId: string, private readonly page: PageSize) {
    this.layer = pageCanvas(page);
    this.snapshot = pageCanvas(page);
    this.removal = pageCanvas(page);
    const options = { originX: "left", originY: "top", left: 0, top: 0, selectable: false, evented: false, objectCaching: false } as const;
    this.image = new FabricImage(this.layer, { ...options, visible: false });
    this.removalImage = new FabricImage(this.removal, { ...options, opacity: REMOVE_OPACITY, visible: false });
  }

  /** Loads the saved layer; a page without one starts empty. */
  async load(signal: AbortSignal): Promise<void> {
    const saved = await fetchInto(this.pageId, "retouch.png", this.page, signal);
    if (saved) context(this.layer).drawImage(saved, 0, 0);
  }

  /**
   * Loads what the brushes copy from: the original, and the latest cleaned page (the one the render letters on).
   * Once per layer; a failure lets the next call try again.
   */
  loadSources(): Promise<void> {
    this.sources ??= (async () => {
      const [original, cleaned] = await Promise.all([
        fetchInto(this.pageId, "original.png", this.page, this.downloads.signal),
        this.fetchCleaned(),
      ]);
      this.original = original;
      this.cleaned = cleaned;
      this.loaded = true;
    })().catch((err: unknown) => {
      this.sources = null;
      throw err;
    });
    return this.sources;
  }

  /** Loads the latest cleaned page again, after a re-clean rewrote it (once the sources have been asked for). */
  async reloadCleaned(): Promise<void> {
    if (!this.sources) return;
    await this.sources;
    this.cleaned = await this.fetchCleaned();
  }

  /** Whether the layer has left the canvas: its downloads were stopped on purpose, and nobody needs to hear of it. */
  get detached(): boolean {
    return this.downloads.signal.aborted;
  }

  private async fetchCleaned(): Promise<HTMLCanvasElement | null> {
    const { signal } = this.downloads;
    return (await fetchInto(this.pageId, "clean-sfx.png", this.page, signal)) ?? fetchInto(this.pageId, "clean-text.png", this.page, signal);
  }

  /** Why `brush` can't paint yet, or null when it can. */
  unready(brush: RetouchBrush): string | null {
    if (brush === "remove") return null;
    if (!this.loaded) return "Loading the page images…";
    if (!this.cleaned) return "Clean the page first: the brushes paint over the cleaned page";
    if (brush === "restore" && !this.original) return "This page has no original to restore from";
    return null;
  }

  /** Adds the layer just above the background, and the remove overlay on top. */
  attach(canvas: Canvas): void {
    canvas.insertAt(0, this.image);
    canvas.add(this.removalImage);
  }

  detach(canvas: Canvas): void {
    this.downloads.abort();
    canvas.remove(this.image, this.removalImage);
  }

  /** Puts the layer back under everything else (the mask overlay is added at the bottom as well). */
  sendToBack(canvas: Canvas): void {
    canvas.sendObjectToBack(this.image);
  }

  /** The layer shows over a cleaned page, which is what it is drawn on; over the original or the result it would mislead. */
  setVisible(visible: boolean): void {
    this.image.visible = visible;
  }

  /**
   * Starts a stroke at `point`. `offset` is how far the clone brush's source is from it (see CloneAim); the other
   * brushes take what is under the brush. Call `unready` first.
   */
  beginStroke(brush: RetouchBrush, point: Point, size: number, canvas: Canvas, offset: Point = { x: 0, y: 0 }): void {
    const { width, height } = this.page;
    const snapshot = context(this.snapshot);
    snapshot.clearRect(0, 0, width, height);
    snapshot.drawImage(this.layer, 0, 0);
    let source: HTMLCanvasElement | null = null;
    if (brush === "restore") source = this.original;
    else if (brush === "clone" && this.cleaned) {
      // The page as it shows when the stroke starts: copying from where this stroke has already painted would smear it
      source = pageCanvas(this.page);
      const ctx = context(source);
      ctx.drawImage(this.cleaned, 0, 0);
      ctx.drawImage(this.layer, 0, 0);
    } else if (brush === "remove") {
      this.removalImage.visible = true;
      canvas.bringObjectToFront(this.removalImage);
    }
    this.stroke = { brush, size, last: point, min: { ...point }, max: { ...point }, source, offset };
    this.paint(point, point);
  }

  strokeTo(point: Point): void {
    const stroke = this.stroke;
    if (!stroke) return;
    this.paint(stroke.last, point);
    stroke.last = point;
    stroke.min = { x: Math.min(stroke.min.x, point.x), y: Math.min(stroke.min.y, point.y) };
    stroke.max = { x: Math.max(stroke.max.x, point.x), y: Math.max(stroke.max.y, point.y) };
  }

  /** Ends the stroke; null when it changed nothing (e.g. cloning from off the page). */
  endStroke(): RetouchRecord | RemoveRecord | null {
    const stroke = this.stroke;
    if (!stroke) return null;
    this.stroke = null;
    const area = strokeBounds(stroke.min, stroke.max, stroke.size, this.page);
    if (stroke.brush === "remove") return { brush: "remove", area, mask: paintedPng(this.removal, this.page) };
    const before = context(this.snapshot).getImageData(area.x, area.y, area.w, area.h);
    const after = context(this.layer).getImageData(area.x, area.y, area.w, area.h);
    if (sameData(before, after)) return null;
    return { brush: stroke.brush, area, before, after };
  }

  /**
   * Takes what the clone and restore brushes painted off the spot a remove stroke covers: the remove brush cleans the
   * page under the layer, and a clone left over the spot would hide that. Null when the layer had nothing there.
   */
  eraseUnder(record: RemoveRecord): RetouchRecord | null {
    const { area } = record;
    const ctx = context(this.layer);
    const before = ctx.getImageData(area.x, area.y, area.w, area.h);
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.drawImage(this.removal, area.x, area.y, area.w, area.h, area.x, area.y, area.w, area.h);
    ctx.restore();
    const after = ctx.getImageData(area.x, area.y, area.w, area.h);
    if (sameData(before, after)) return null;
    return { brush: "remove", area, before, after };
  }

  /** Drops the remove strokes once their spot has been cleaned (or couldn't be). */
  clearRemoval(): void {
    context(this.removal).clearRect(0, 0, this.page.width, this.page.height);
    this.removalImage.visible = false;
  }

  /** Puts a stroke's pixels back to how they were before or after it. */
  apply(record: RetouchRecord, state: "before" | "after"): void {
    context(this.layer).putImageData(record[state], record.area.x, record.area.y);
  }

  /** The layer's pixels in `area` as the server stores a patch: a PNG data URL with transparency. */
  exportPatch(area: Area): string {
    const out = document.createElement("canvas");
    out.width = area.w;
    out.height = area.h;
    context(out).drawImage(this.layer, area.x, area.y, area.w, area.h, 0, 0, area.w, area.h);
    return out.toDataURL("image/png");
  }

  /**
   * Paints one brush segment. Remove tints the overlay. Clone and restore draw the segment's round-capped line into a
   * scratch canvas the size of the segment, keep the source's pixels inside it (`source-in`), and lay that on the layer.
   */
  private paint(from: Point, to: Point): void {
    const stroke = this.stroke;
    if (!stroke) return;
    const line = (ctx: CanvasRenderingContext2D, color: string, dx: number, dy: number) => {
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.lineWidth = stroke.size;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      // A zero-length line draws nothing in some browsers: a click paints a dot instead
      if (from.x === to.x && from.y === to.y) {
        ctx.arc(to.x - dx, to.y - dy, stroke.size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(from.x - dx, from.y - dy);
        ctx.lineTo(to.x - dx, to.y - dy);
        ctx.stroke();
      }
    };
    if (stroke.brush === "remove") {
      line(context(this.removal), REMOVE_COLOR, 0, 0);
      return;
    }
    if (!stroke.source) return;
    const box = strokeBounds({ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y) }, { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y) }, stroke.size, this.page);
    const scratch = document.createElement("canvas");
    scratch.width = box.w;
    scratch.height = box.h;
    const ctx = context(scratch);
    line(ctx, "#fff", box.x, box.y);
    ctx.globalCompositeOperation = "source-in";
    // The source's pixels at the same distance; what lies off the page stays transparent and paints nothing
    ctx.drawImage(stroke.source, -box.x - stroke.offset.x, -box.y - stroke.offset.y);
    context(this.layer).drawImage(scratch, box.x, box.y);
  }
}
