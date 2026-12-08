/**
 * Pages that show one image of a gallery: what a reader opens from a gallery's thumbnails, and no chapter to import.
 *
 * Nothing would claim them otherwise: a site's extractor matches its gallery address only, so one of these fell
 * through to the generic extractor, which saw one large image and offered it as a one-page chapter.
 */

export interface PageView {
  /** The site, for the popup to name. */
  site: string;
  /** The gallery the page belongs to, when the address or the page says; null when neither does. */
  gallery: string | null;
  /**
   * Whether an extractor can import that gallery. Offering to open a gallery that only the generic extractor would
   * read promises an import that doesn't come: it sees a gallery's thumbnails, not its pages.
   */
  importable: boolean;
}

const EXHENTAI_HOST = /(^|\.)(exhentai|e-hentai)\.org$/i;
/** `/s/<key>/<gid>-<n>`: one image of gallery `<gid>`. */
const EXHENTAI_PAGE = /^\/s\/[0-9a-f]+\/(\d+)-\d+\/?$/i;

const NHENTAI_HOST = /(^|\.)nhentai\.net$/i;
/** `/g/<id>/<n>/`: page `<n>` of gallery `<id>`, whose own address is `/g/<id>/`. */
const NHENTAI_PAGE = /^\/g\/(\d+)\/\d+\/?$/;

/** Whether this address is one image of a gallery rather than a chapter, and which gallery when that can be told. */
export function pageViewOf(url: URL, document?: Document): PageView | null {
  if (EXHENTAI_HOST.test(url.hostname)) {
    const page = EXHENTAI_PAGE.exec(url.pathname);
    if (!page) return null;
    // The address has the gallery's id but not its token, so the gallery's own address comes from the page's links
    return { site: "ExHentai", gallery: exhentaiGallery(url, page[1] ?? "", document), importable: true };
  }
  if (NHENTAI_HOST.test(url.hostname)) {
    const page = NHENTAI_PAGE.exec(url.pathname);
    if (!page) return null;
    // No nhentai extractor yet, so its gallery can't be imported either; the page still isn't taken for a chapter
    return { site: "nhentai", gallery: `${url.origin}/g/${page[1]}/`, importable: false };
  }
  return null;
}

/** The `/g/<gid>/<token>/` link on an image page that leads back to its own gallery, and no other gallery. */
function exhentaiGallery(url: URL, gid: string, document?: Document): string | null {
  if (!document || !gid) return null;
  const own = new RegExp(`^/g/${gid}/[0-9a-f]+/?$`, "i");
  for (const link of document.querySelectorAll("a[href]")) {
    try {
      const target = new URL(link.getAttribute("href") ?? "", url);
      if (target.host === url.host && own.test(target.pathname)) return `${target.origin}${target.pathname}`;
    } catch {
      // An address that won't parse leads nowhere
    }
  }
  return null;
}
