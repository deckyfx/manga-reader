import pkg from "../../package.json" with { type: "json" };

/**
 * The version a build was stamped with: `bun run build --version=1.2.3` (what a `server-v1.2.3` release does) replaces
 * this identifier with the string through `define` (build.ts). A run from source has no build, so the identifier is
 * never declared at runtime — `typeof` is the one way to ask about it without a ReferenceError.
 */
declare const MANGA_READER_VERSION: string | undefined;

/**
 * The server's own version, as `/health`, `--version` and `--doctor` report it: the one the build was stamped with,
 * else `server/package.json`'s. One place, so the three can't disagree with each other or with the release's tag.
 */
export const SERVER_VERSION: string =
  typeof MANGA_READER_VERSION === "string" ? MANGA_READER_VERSION : (pkg as { version: string }).version;

/** The commit a build was made from, through `define` like the version (build.ts); undeclared in a run from source. */
declare const MANGA_READER_REVISION: string | undefined;

/**
 * The git commit this build was made from, as build.ts found it (`--revision=<sha>`, else the checkout's `HEAD`), with
 * `-dirty` when the checkout had changes nobody committed. Null for a run from source, and for a build made where
 * there was no git to ask (an image built without the `REVISION` argument).
 */
export const SERVER_REVISION: string | null =
  typeof MANGA_READER_REVISION === "string" && MANGA_READER_REVISION !== "" ? MANGA_READER_REVISION : null;
