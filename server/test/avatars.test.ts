/**
 * Account pictures: what is taken (judged by the bytes, not the name or the type the browser claims), what is stored
 * (a 256 and a 64 pixel WebP, square from the middle, with nothing but the pixels), that a replaced or removed
 * picture's files go, and who may fetch one.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { ruleFor } from "@/plugins/auth/guard";
import { createApiKey, SESSION_COOKIE } from "@/services/auth";
import { avatarsDir, MAX_AVATAR_BYTES, sweepAvatars } from "@/services/avatars";
import { UserStore } from "@/stores/user-store";
import { app, call, png, signedIn } from "./harness";

type Urls = { large: string; small: string } | null;
interface UserBody { user: { id: number; avatar: Urls }; error?: string }

/** Uploads bytes as the account's picture, under whatever name and type the test says the browser gave. */
function upload(cookie: string, bytes: Uint8Array<ArrayBuffer>, name = "me.png", type = "image/png") {
  const form = new FormData();
  form.append("avatar", new File([bytes], name, { type }));
  return call<UserBody>("PUT", "/auth/api/avatar", form, { cookie });
}

/** Fetches a picture's address as somebody, keeping the raw response. */
function fetchAs(url: string, as: { cookie?: string; key?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (as.cookie) headers.cookie = `${SESSION_COOKIE}=${as.cookie}`;
  if (as.key) headers["x-api-key"] = as.key;
  return app.handle(new Request(`http://localhost${url}`, { headers }));
}

/** The file an address serves, on disk. */
const fileOf = (url: string): string => join(avatarsDir(), url.split("/").pop()!);

/** Three bands, left to right: red, green, blue. A square crop from the middle is green from edge to edge. */
async function bands(format: "png" | "jpeg" | "webp" | "gif"): Promise<Uint8Array<ArrayBuffer>> {
  const band = (r: number, g: number, b: number) => sharp({ create: { width: 100, height: 100, channels: 3, background: { r, g, b } } }).png().toBuffer();
  const image = sharp({ create: { width: 300, height: 100, channels: 3, background: "#000" } })
    .composite([
      { input: await band(255, 0, 0), left: 0, top: 0 },
      { input: await band(0, 255, 0), left: 100, top: 0 },
      { input: await band(0, 0, 255), left: 200, top: 0 },
    ]);
  return Uint8Array.from(await image.toFormat(format).toBuffer());
}

describe("uploading a picture", () => {
  for (const format of ["png", "jpeg", "webp", "gif"] as const) {
    test(`a ${format.toUpperCase()} is taken, cropped square from its middle and stored as WebP at 256 and 64`, async () => {
      const { cookie } = await signedIn("reader");
      const sent = await upload(cookie, await bands(format), `me.${format}`, `image/${format}`);
      expect(sent.status).toBe(200);
      const avatar = sent.body.user.avatar!;
      expect(avatar.large).toMatch(/^\/auth\/api\/avatars\/\d+-[0-9a-f]{16}\.webp$/);
      expect(avatar.small).toBe(avatar.large.replace(".webp", "-64.webp"));

      for (const [url, side] of [[avatar.large, 256], [avatar.small, 64]] as const) {
        const meta = await sharp(fileOf(url)).metadata();
        expect(meta).toMatchObject({ format: "webp", width: side, height: side });
        // The middle band fills the square, side to side: the outer bands were cut away (a picture squeezed or
        // letterboxed would be red at the left and blue at the right). A few pixels in, past what lossy encoding
        // smears across the edge between bands in a JPEG or a WebP
        const { data, info } = await sharp(fileOf(url)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const inset = Math.round(side * 0.08);
        for (const [x, y] of [[inset, inset], [side - 1 - inset, side - 1 - inset], [side / 2, side / 2]]) {
          const at = (y * info.width + x) * info.channels;
          expect(data[at + 1]).toBeGreaterThan(200);
          expect(data[at]).toBeLessThan(60);
          expect(data[at + 2]).toBeLessThan(60);
        }
      }
    });
  }

  test("an animated GIF gives its first frame", async () => {
    const { cookie } = await signedIn("reader");
    const frame = (colour: string) => sharp({ create: { width: 40, height: 40, channels: 3, background: colour } }).raw().toBuffer();
    const frames = Buffer.concat([await frame("#ff0000"), await frame("#0000ff")]);
    const gif = await sharp(frames, { raw: { width: 40, height: 80, channels: 3, pageHeight: 40 } as never })
      .gif({ delay: [100, 100] })
      .toBuffer();
    expect((await sharp(gif).metadata()).pages).toBe(2);
    const sent = await upload(cookie, Uint8Array.from(gif), "spin.gif", "image/gif");
    expect(sent.status).toBe(200);
    const { data } = await sharp(fileOf(sent.body.user.avatar!.large)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    // Red, the first frame, rather than both stacked and squashed into one square
    expect(data[(128 * 256 + 128) * 3]).toBeGreaterThan(200);
    expect(data[(128 * 256 + 128) * 3 + 2]).toBeLessThan(60);
    expect(data[(250 * 256 + 128) * 3]).toBeGreaterThan(200);
    // And one frame, not an animation carried over at the new size
    expect((await sharp(fileOf(sent.body.user.avatar!.large)).metadata()).pages ?? 1).toBe(1);
  });

  test("keeps nothing but the pixels: the EXIF a photo carried is gone", async () => {
    const { cookie } = await signedIn("reader");
    const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#808080" } })
      .jpeg()
      .withMetadata({ exif: { IFD0: { Copyright: "where I live", Artist: "me" } } })
      .toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    const sent = await upload(cookie, Uint8Array.from(photo), "photo.jpg", "image/jpeg");
    expect(sent.status).toBe(200);
    const stored = await sharp(fileOf(sent.body.user.avatar!.large)).metadata();
    expect(stored.exif).toBeUndefined();
    expect(stored.icc).toBeUndefined();
    expect(stored.xmp).toBeUndefined();
  });

  test("judges the bytes: text called a PNG, an SVG and a TIFF are refused, whatever they are named", async () => {
    const { cookie } = await signedIn("reader");
    const text = new TextEncoder().encode("this is not a picture at all");
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    const tiff = Uint8Array.from(await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).tiff().toBuffer());
    for (const [bytes, name] of [[text, "fake.png"], [svg, "vector.png"], [tiff, "scan.png"]] as const) {
      const refused = await upload(cookie, bytes as Uint8Array<ArrayBuffer>, name, "image/png");
      expect(refused.status).toBe(415);
    }
    // A real PNG called something else entirely is still a PNG
    expect((await upload(cookie, await png(), "notes.txt", "text/plain")).status).toBe(200);
  });

  test("refuses a damaged picture, and one over the size limit, without storing anything", async () => {
    const { cookie, id } = await signedIn("reader");
    const whole = await png("#123456", 200, 200);
    const truncated = whole.slice(0, Math.floor(whole.length / 2));
    expect([415, 422]).toContain((await upload(cookie, truncated)).status);

    const large = new Uint8Array(MAX_AVATAR_BYTES + 1);
    large.set(whole);
    const tooLarge = await upload(cookie, large);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error).toContain("5 MB");

    const mine = existsSync(avatarsDir()) ? readdirSync(avatarsDir()).filter((file) => file.startsWith(`${id}-`)) : [];
    expect(mine).toEqual([]);
  });

  test("a new picture replaces the old one's files; the same picture again keeps them", async () => {
    const { cookie } = await signedIn("reader");
    const first = (await upload(cookie, await png("#ff0000"))).body.user.avatar!;
    expect(existsSync(fileOf(first.large))).toBe(true);
    expect(existsSync(fileOf(first.small))).toBe(true);

    const second = (await upload(cookie, await png("#00ff00"))).body.user.avatar!;
    expect(second.large).not.toBe(first.large);
    expect(existsSync(fileOf(first.large))).toBe(false);
    expect(existsSync(fileOf(first.small))).toBe(false);
    expect(existsSync(fileOf(second.large))).toBe(true);

    const again = (await upload(cookie, await png("#00ff00"))).body.user.avatar!;
    expect(again.large).toBe(second.large);
    expect(existsSync(fileOf(second.large))).toBe(true);
    expect(existsSync(fileOf(second.small))).toBe(true);
  });

  test("removing it takes the files and goes back to initials", async () => {
    const { cookie } = await signedIn("reader");
    const avatar = (await upload(cookie, await png())).body.user.avatar!;
    const removed = await call<UserBody>("DELETE", "/auth/api/avatar", undefined, { cookie });
    expect(removed.status).toBe(200);
    expect(removed.body.user.avatar).toBeNull();
    expect(existsSync(fileOf(avatar.large))).toBe(false);
    expect(existsSync(fileOf(avatar.small))).toBe(false);
    const me = await call<{ user: { avatar: Urls } }>("GET", "/auth/api/me", undefined, { cookie });
    expect(me.body.user.avatar).toBeNull();
    // Nothing to remove is fine too
    expect((await call("DELETE", "/auth/api/avatar", undefined, { cookie })).status).toBe(200);
  });

  test("is your own, in a browser: a guest is refused and so is a tool's key", async () => {
    const owner = await signedIn("contributor");
    const { key } = await createApiKey(owner.id, "extension");
    const form = new FormData();
    form.append("avatar", new File([await png()], "me.png", { type: "image/png" }));
    expect((await call("PUT", "/auth/api/avatar", form)).status).toBe(401);
    const byKey = new FormData();
    byKey.append("avatar", new File([await png()], "me.png", { type: "image/png" }));
    expect((await call("PUT", "/auth/api/avatar", byKey, { key })).status).toBe(403);
    expect((await call("DELETE", "/auth/api/avatar", undefined, { key })).status).toBe(403);
    expect(ruleFor("/auth/api/avatar", "PUT")).toEqual({ needs: "reader", sessionOnly: true });
    // Exact: nothing nested under it inherits the rule (it falls to the closed default)
    expect(ruleFor("/auth/api/avatar/other", "PUT")).toEqual({ needs: "admin", sessionOnly: true });
  });
});

describe("fetching a picture", () => {
  test("is for any signed-in account, by session or key, with a long private cache; a guest is refused", async () => {
    const owner = await signedIn("reader");
    const url = (await upload(owner.cookie, await png("#336699"))).body.user.avatar!.small;

    const other = await signedIn("reader");
    const seen = await fetchAs(url, { cookie: other.cookie });
    expect(seen.status).toBe(200);
    expect(seen.headers.get("content-type")).toBe("image/webp");
    expect(seen.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(seen.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await sharp(Buffer.from(await seen.arrayBuffer())).metadata()).width).toBe(64);

    const tool = await signedIn("contributor");
    const { key } = await createApiKey(tool.id, "desktop");
    expect((await fetchAs(url, { key })).status).toBe(200);

    expect((await fetchAs(url)).status).toBe(401);
  });

  test("serves only what an avatar's name looks like, and nothing that isn't there", async () => {
    const { cookie } = await signedIn("reader");
    // Something else in the folder (a half-written upload, a file somebody left) is never served, whatever it holds
    await mkdir(avatarsDir(), { recursive: true });
    await Bun.write(join(avatarsDir(), "notes.txt"), "not a picture");
    await Bun.write(join(avatarsDir(), "1-0123456789abcdef.webp.1234.partial"), await png());
    for (const name of ["notes.txt", "1-0123456789abcdef.webp.1234.partial", "..%2Focr.db", "secret.key", "1-0123456789abcdef.webp"]) {
      expect((await fetchAs(`/auth/api/avatars/${name}`, { cookie })).status).toBe(404);
    }
  });
});

describe("an admin and the pictures of others", () => {
  test("an admin can take somebody's picture down; nobody else can", async () => {
    const owner = await signedIn("reader");
    const avatar = (await upload(owner.cookie, await png("#aa00aa"))).body.user.avatar!;
    for (const role of ["reader", "contributor"] as const) {
      const someone = await signedIn(role);
      expect((await call("DELETE", `/manage/api/users/${owner.id}/avatar`, undefined, { cookie: someone.cookie })).status).toBe(403);
    }
    expect(existsSync(fileOf(avatar.large))).toBe(true);

    const admin = await signedIn("admin");
    const down = await call<{ avatar: Urls }>("DELETE", `/manage/api/users/${owner.id}/avatar`, undefined, { cookie: admin.cookie });
    expect(down.status).toBe(200);
    expect(down.body.avatar).toBeNull();
    expect(existsSync(fileOf(avatar.large))).toBe(false);
    expect(existsSync(fileOf(avatar.small))).toBe(false);
    expect((await call("DELETE", "/manage/api/users/999999/avatar", undefined, { cookie: admin.cookie })).status).toBe(404);
  });

  test("the account list shows each account's picture", async () => {
    const owner = await signedIn("reader");
    const avatar = (await upload(owner.cookie, await png())).body.user.avatar;
    const admin = await signedIn("admin");
    const list = await call<{ id: number; avatar: Urls }[]>("GET", "/manage/api/users", undefined, { cookie: admin.cookie });
    expect(list.body.find((user) => user.id === owner.id)?.avatar).toEqual(avatar);
  });

  test("deleting an account deletes its picture", async () => {
    const owner = await signedIn("reader");
    const avatar = (await upload(owner.cookie, await png("#0a0a0a"))).body.user.avatar!;
    const admin = await signedIn("admin");
    expect((await call("DELETE", `/manage/api/users/${owner.id}`, undefined, { cookie: admin.cookie })).status).toBe(200);
    expect(existsSync(fileOf(avatar.large))).toBe(false);
    expect(existsSync(fileOf(avatar.small))).toBe(false);
  });
});

describe("pictures beside reviews", () => {
  test("a signed-in reader sees the author's picture; a guest, who couldn't fetch it, gets initials", async () => {
    const owner = await signedIn("contributor");
    const made = await call<{ series: { id: number } }>("POST", "/manage/api/series", { title: `Avatars ${crypto.randomUUID()}` }, { cookie: owner.cookie });
    const seriesId = made.body.series.id;
    const author = await signedIn("reader");
    const avatar = (await upload(author.cookie, await png("#ffaa00"))).body.user.avatar;
    await call("PUT", `/manage/api/reviews/series/${seriesId}`, { rating: 5 }, { cookie: author.cookie });

    type Reviews = { reviews: { user_id: number; avatar: Urls }[] };
    const signedInView = await call<Reviews>("GET", `/read/api/series/${seriesId}/reviews`, undefined, { cookie: owner.cookie });
    expect(signedInView.body.reviews[0]).toMatchObject({ user_id: author.id, avatar });
    const guestView = await call<Reviews>("GET", `/read/api/series/${seriesId}/reviews`);
    expect(guestView.body.reviews[0]).toMatchObject({ user_id: author.id, avatar: null });
  });
});

describe("a picture's files and its row agree, whatever goes wrong or runs at once", () => {
  /** The row's stem, and whether both its files are there. */
  async function state(id: number): Promise<{ stem: string | null; files: boolean }> {
    const stem = (await UserStore.findById(id))?.avatar ?? null;
    return { stem, files: stem !== null && existsSync(join(avatarsDir(), `${stem}.webp`)) && existsSync(join(avatarsDir(), `${stem}-64.webp`)) };
  }
  const mine = (id: number) => (existsSync(avatarsDir()) ? readdirSync(avatarsDir()).filter((file) => file.startsWith(`${id}-`)) : []);

  test("the same picture uploaded again beside a removal never leaves the row naming files that are gone", async () => {
    const { id, cookie } = await signedIn("reader");
    const picture = await png("#225588");
    await upload(cookie, picture);

    // The upload's swap is held back until the removal has cleared the row, or a short while if the removal is
    // waiting its turn: without one critical section the removal then deletes the files the upload put back
    const real = UserStore.swapAvatar;
    let removal: Promise<unknown> | null = null;
    let cleared!: () => void;
    const rowCleared = new Promise<void>((resolve) => { cleared = resolve; });
    UserStore.swapAvatar = async (userId: number, stem: string | null) => {
      if (userId !== id) return real(userId, stem);
      if (stem === null) {
        const answer = await real(userId, stem);
        cleared();
        return answer;
      }
      removal = call("DELETE", "/auth/api/avatar", undefined, { cookie });
      await Promise.race([rowCleared, Bun.sleep(300)]);
      return real(userId, stem);
    };
    try {
      expect((await upload(cookie, picture)).status).toBe(200);
      expect((await removal!) as { status: number }).toMatchObject({ status: 200 });
    } finally {
      UserStore.swapAvatar = real;
    }
    const after = await state(id);
    if (after.stem !== null) expect(after.files).toBe(true);
    // The removal came second, so nothing is left: no row, no files
    expect(after).toEqual({ stem: null, files: false });
    expect(mine(id)).toEqual([]);
  });

  test("a failed save of the row leaves the new picture's files behind for nobody, and keeps the old one", async () => {
    const { id, cookie } = await signedIn("reader");
    const old = (await upload(cookie, await png("#101010"))).body.user.avatar!;
    const real = UserStore.swapAvatar;
    UserStore.swapAvatar = async (userId: number, stem: string | null) => {
      if (userId === id) throw new Error("the disk is full");
      return real(userId, stem);
    };
    try {
      // A different picture: its files go again
      expect((await upload(cookie, await png("#fafafa"))).status).toBe(500);
      expect(mine(id).sort()).toEqual([fileOf(old.large), fileOf(old.small)].map((path) => path.split("/").pop()!).sort());
      // The same picture as the one it has: those files are the row's, and stay
      expect((await upload(cookie, await png("#101010"))).status).toBe(500);
      expect(await state(id)).toEqual({ stem: fileOf(old.large).split("/").pop()!.replace(".webp", ""), files: true });
    } finally {
      UserStore.swapAvatar = real;
    }
  });

  /** A picture left behind as a failed removal leaves it: the row no longer names it, and its files are still there. */
  async function leftBehind(cookie: string, id: number, colour: string): Promise<{ large: string; small: string }> {
    const avatar = (await upload(cookie, await png(colour))).body.user.avatar!;
    await UserStore.swapAvatar(id, null);
    return avatar;
  }
  const anHourAgo = () => new Date(Date.now() - 2 * 60 * 60_000);

  // A folder that can't be written to makes the unlink fail, except to root (which ignores the mode) and on Windows
  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "a removal that couldn't delete the files still stands, and leaves them to the sweep",
    async () => {
      const { cookie } = await signedIn("reader");
      const lost = (await upload(cookie, await png("#aa0000"))).body.user.avatar!;
      await chmod(avatarsDir(), 0o555);
      let removed: { status: number; body: UserBody };
      try {
        removed = await call<UserBody>("DELETE", "/auth/api/avatar", undefined, { cookie });
      } finally {
        await chmod(avatarsDir(), 0o755);
      }
      expect(removed.status).toBe(200);
      expect(removed.body.user.avatar).toBeNull();
      expect(existsSync(fileOf(lost.large))).toBe(true);
      for (const url of [lost.large, lost.small]) await utimes(fileOf(url), anHourAgo(), anHourAgo());
      await sweepAvatars();
      expect(existsSync(fileOf(lost.large))).toBe(false);
    },
  );

  test("the sweep removes files nobody names once they are old, and keeps what a row names, however old", async () => {
    const { id, cookie } = await signedIn("reader");
    const keep = await signedIn("reader");
    const kept = (await upload(keep.cookie, await png("#00aa00"))).body.user.avatar!;
    const lost = await leftBehind(cookie, id, "#aa0000");

    // Too new for the sweep's default, which spares an upload whose row isn't saved yet
    await sweepAvatars();
    expect(existsSync(fileOf(lost.large))).toBe(true);
    for (const url of [lost.large, lost.small, kept.large, kept.small]) await utimes(fileOf(url), anHourAgo(), anHourAgo());
    expect(await sweepAvatars()).toBeGreaterThanOrEqual(2);
    expect(existsSync(fileOf(lost.large))).toBe(false);
    expect(existsSync(fileOf(lost.small))).toBe(false);
    expect(mine(id)).toEqual([]);
    expect(existsSync(fileOf(kept.large))).toBe(true);
    expect(existsSync(fileOf(kept.small))).toBe(true);
  });

  test("the sweep doesn't take a leftover's name from the same picture being put back up while it runs", async () => {
    const { id, cookie } = await signedIn("reader");
    const picture = await png("#4466aa");
    const avatar = await leftBehind(cookie, id, "#4466aa");
    const anHourAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (const url of [avatar.large, avatar.small]) await utimes(fileOf(url), anHourAgo, anHourAgo);

    // The same picture goes up again between the sweep reading which names the rows hold and its deciding on them.
    // Its files keep the old ones' times here, as they would to a sweep that looked at them a moment before the
    // upload replaced them: the age alone can't tell this upload from the leftover
    const real = UserStore.avatarStems;
    UserStore.avatarStems = async () => {
      const named = await real();
      expect((await upload(cookie, picture)).status).toBe(200);
      for (const url of [avatar.large, avatar.small]) await utimes(fileOf(url), anHourAgo, anHourAgo);
      return named;
    };
    try {
      await sweepAvatars();
    } finally {
      UserStore.avatarStems = real;
    }
    expect(await state(id)).toEqual({ stem: fileOf(avatar.large).split("/").pop()!.replace(".webp", ""), files: true });
  });
});
