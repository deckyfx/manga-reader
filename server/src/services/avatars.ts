/**
 * Account pictures: an upload is checked by what it is (not what it is called), cropped square from its centre, made
 * 256 and 64 pixels across and stored as WebP under `<DATA_DIR>/avatars`, beside the page folders rather than in
 * them. Re-encoding drops whatever the file carried besides pixels (EXIF, GPS, colour profiles, comments).
 *
 * A picture's files are named `<user id>-<hash of the picture>`, the stem the account row keeps. A new picture is a
 * new name, so its address changes and the year-long cache the route gives it never shows the old one.
 */
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "@/lib/sharp";
import { env } from "@/env";

/** Where the pictures live. Read when asked, so a test's data folder is the one used. */
export const avatarsDir = (): string => join(env.DATA_DIR, "avatars");

/** The largest upload taken, before anything is decoded. */
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/** Sides of the two stored sizes: the profile's, and the small one for lists and the sidebar. */
export const AVATAR_SIZE = 256;
export const AVATAR_SMALL_SIZE = 64;

/**
 * The most pixels a picture may have before decoding is refused: a small file can still claim to be enormous (a
 * "decompression bomb"), and sharp would allocate for what it claims.
 */
const MAX_INPUT_PIXELS = 40_000_000;

/** What sharp reports for the formats taken. SVG, TIFF, HEIF, AVIF and the rest are refused. */
const ACCEPTED_FORMATS = new Set(["png", "jpeg", "webp", "gif"]);

/** A stem as the account row holds it: the user's id and sixteen hex digits of the picture's hash. */
const STEM = /^(\d+)-([0-9a-f]{16})$/;

/** A stored file's name, for the serving route: the stem with `.webp` or `-64.webp`. */
export const AVATAR_FILE = /^\d+-[0-9a-f]{16}(?:-64)?\.webp$/;

/** Why an upload was refused, with the status the route answers with. */
export class AvatarRejected extends Error {
  constructor(message: string, readonly status: 413 | 415 | 422) {
    super(message);
    this.name = "AvatarRejected";
  }
}

/** The addresses of a stored picture, as the API hands them out; null for an account without one. */
export function avatarUrls(stem: string | null): { large: string; small: string } | null {
  if (!stem || !STEM.test(stem)) return null;
  return { large: `/auth/api/avatars/${stem}.webp`, small: `/auth/api/avatars/${stem}-${AVATAR_SMALL_SIZE}.webp` };
}

/** The files a stem names. */
const filesOf = (stem: string): string[] => [
  join(avatarsDir(), `${stem}.webp`),
  join(avatarsDir(), `${stem}-${AVATAR_SMALL_SIZE}.webp`),
];

/** A square of the picture's middle, `side` pixels across, as WebP with nothing but the pixels. */
function square(input: Buffer, side: number): Promise<Buffer> {
  // `pages: 1` takes a GIF's (or an animated WebP's) first frame; rotate() applies the EXIF orientation before the
  // metadata goes, so a phone photo isn't stored on its side. sharp writes no metadata unless asked to
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    .rotate()
    .resize(side, side, { fit: "cover", position: "centre" })
    .webp({ quality: 85 })
    .toBuffer();
}

/**
 * Stores an uploaded picture for an account and answers the stem to save on its row. Refuses, before anything is
 * written, what is too large, isn't an image or is an image of a kind not taken.
 */
export async function storeAvatar(userId: number, bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new AvatarRejected(`That picture is too large: ${MAX_AVATAR_BYTES / 1024 / 1024} MB at most.`, 413);
  }
  const input = Buffer.from(bytes);
  let format: string | undefined;
  try {
    format = (await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()).format;
  } catch {
    throw new AvatarRejected("That file isn't a picture this server can read.", 415);
  }
  if (!format || !ACCEPTED_FORMATS.has(format)) {
    throw new AvatarRejected("A picture is PNG, JPEG, WebP or GIF.", 415);
  }

  let large: Buffer;
  let small: Buffer;
  try {
    [large, small] = await Promise.all([square(input, AVATAR_SIZE), square(input, AVATAR_SMALL_SIZE)]);
  } catch {
    // The header read, but the pixels didn't: truncated, corrupt, or over the pixel limit
    throw new AvatarRejected("That picture couldn't be read: it may be damaged, or too many pixels across.", 422);
  }

  const hash = new Bun.CryptoHasher("sha256").update(large).digest("hex").slice(0, 16);
  const stem = `${userId}-${hash}`;
  await mkdir(avatarsDir(), { recursive: true });
  // Written beside and renamed, so a request for the address never finds half a file
  for (const [file, data] of [[`${stem}.webp`, large], [`${stem}-${AVATAR_SMALL_SIZE}.webp`, small]] as const) {
    const path = join(avatarsDir(), file);
    const partial = `${path}.${crypto.randomUUID()}.partial`;
    await Bun.write(partial, data);
    await rename(partial, path);
  }
  return stem;
}

/**
 * Removes a picture's files: the one replaced, the one removed, or a deleted account's. Nothing to remove is fine;
 * a stem that doesn't look like one is ignored rather than turned into a path.
 */
export async function removeAvatarFiles(stem: string | null | undefined): Promise<void> {
  if (!stem || !STEM.test(stem)) return;
  await Promise.all(filesOf(stem).map((file) => rm(file, { force: true })));
}
