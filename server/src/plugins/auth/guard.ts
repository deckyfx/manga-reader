/**
 * One place that decides what a request needs. A table beats hooks spread over the plugins: the whole policy can be
 * read at once, and it fails closed — a path nobody listed needs an account.
 *
 * The SPA's own pages are served by Bun's `serve.routes`, outside Elysia, so they never reach this; the client shows
 * the sign-in screen and the API refuses anything it shouldn't serve.
 */
import Elysia from "elysia";
import { authContext } from "@/plugins/auth/index";
import { AUTH_FAILED, hasRole } from "@/services/auth";
import type { UserRole } from "@/db/schema";

/**
 * What a path needs: nothing, a role, and whether a tool's API key may be used at all. First match wins, so order
 * matters. `sessionOnly` marks the places where a stolen extension key must not reach — an API key exists to run
 * OCR, not to hand out accounts. `exact` matches that one path only; without it an entry covers its whole subtree.
 * `changes` limits an entry to requests that change something (not GET, HEAD or OPTIONS), for an area anybody may read
 * and only some may edit: a read falls through to the next entry that matches.
 */
const POLICY: { prefix: string; needs: UserRole | "public"; sessionOnly?: boolean; exact?: boolean; changes?: true }[] = [
  // Where you are in what you read is your own, kept for an account in a browser. Listed before the reader's own rule,
  // which would let a key at it
  { prefix: "/read/api/progress", needs: "reader", sessionOnly: true },
  // Reading needs an account, as everything else does: a home server's library is nobody else's to browse
  { prefix: "/read/api", needs: "reader" },
  // What a browser asks of the site itself, before or beside any page: the redirect from / to /home and the favicon
  // (routeRoot in route-spa.ts). The SPA's pages and bundled files are Bun's static routes and never reach this table;
  // these two are Elysia's, so without a rule they fell to the closed default — a guest sent to sign in from /, a
  // reader refused the favicon. Exact, so nothing under them is opened with them
  { prefix: "/", needs: "public", exact: true },
  { prefix: "/favicon.ico", needs: "public", exact: true },
  // Signing in, setting up, registering and asking who you are. Listed one by one rather than as all of /auth/api,
  // so an account route added later falls to the closed default instead of being public. Exact paths, for the same
  // reason: nothing nested under a public route inherits it.
  // Changing your own profile is a person's, in a browser: a tool's key reads who it is (below) but changes nothing.
  // Listed first, since the public rule under it would otherwise take the change too
  { prefix: "/auth/api/me", needs: "reader", sessionOnly: true, exact: true, changes: true },
  { prefix: "/auth/api/me", needs: "public", exact: true },
  { prefix: "/auth/api/setup", needs: "public", exact: true },
  { prefix: "/auth/api/register", needs: "public", exact: true },
  { prefix: "/auth/api/login", needs: "public", exact: true },
  { prefix: "/auth/api/login/totp", needs: "public", exact: true },
  { prefix: "/auth/api/login/recovery", needs: "public", exact: true },
  { prefix: "/auth/api/login/passkey", needs: "public", exact: true },
  { prefix: "/auth/api/login/passkey/options", needs: "public", exact: true },
  { prefix: "/auth/api/logout", needs: "public", exact: true },
  // Your own account: any role, from the browser only (a tool's key must not add factors, mint keys or list sessions)
  { prefix: "/auth/api/password", needs: "reader", sessionOnly: true },
  { prefix: "/auth/api/recovery", needs: "reader", sessionOnly: true },
  { prefix: "/auth/api/totp", needs: "reader", sessionOnly: true },
  { prefix: "/auth/api/passkeys", needs: "reader", sessionOnly: true },
  { prefix: "/auth/api/sessions", needs: "reader", sessionOnly: true },
  // Your own picture, set and removed in a browser; exact, so nothing nested under it is opened with it
  { prefix: "/auth/api/avatar", needs: "reader", sessionOnly: true, exact: true },
  // Anybody's picture, for any account: they show beside reviews and in lists. A guest is given initials instead
  { prefix: "/auth/api/avatars", needs: "reader" },
  // Listing is open to every account (a reader sees the section, disabled); creating one checks for a contributor
  { prefix: "/auth/api/keys", needs: "reader", sessionOnly: true },
  // Anyone may start a sign-in with the provider and come back from it; testing it is an admin's, linking an account's
  { prefix: "/auth/api/oidc/login", needs: "public", exact: true },
  { prefix: "/auth/api/oidc/callback", needs: "public", exact: true },
  { prefix: "/auth/api/oidc/test", needs: "admin", sessionOnly: true, exact: true },
  { prefix: "/auth/api/oidc", needs: "reader", sessionOnly: true },
  // Readiness, so a client can tell "still loading models" from "needs a key"
  { prefix: "/health", needs: "public" },
  // The Komga API, for Mihon (plugins/komga): any account, by a session, an API key or — on these paths only — its
  // password over HTTP Basic, which the plugin turns into a session before this table is consulted
  { prefix: "/api/v1", needs: "reader" },
  { prefix: "/api/v2", needs: "reader" },

  // Accounts and roles are the admin's business (listed first: the general /manage rule would be too weak)
  { prefix: "/manage/api/users", needs: "admin", sessionOnly: true },
  { prefix: "/manage/api/settings", needs: "admin", sessionOnly: true },
  { prefix: "/manage/api/sessions", needs: "admin", sessionOnly: true },
  // Removing pages and their files for good, beyond what the plain deletes do: an admin, in a browser
  { prefix: "/manage/api/purge", needs: "admin", sessionOnly: true },
  // Republishing the whole library is maintenance, not library work: an admin, in a browser
  { prefix: "/manage/api/publish-backfill", needs: "admin", sessionOnly: true },
  // Reviews are readers' business, so the lowest role is enough — but a person, not a tool's key
  { prefix: "/manage/api/reviews", needs: "reader", sessionOnly: true },
  // So is saying a line is wrong; the Studio's list of them is a contributor's (under /studio/api)
  { prefix: "/manage/api/reports", needs: "reader", sessionOnly: true },

  // Deleting from one's scan log is the account's own business, like its other changes: a person, in a browser
  { prefix: "/manage/api/scans", needs: "contributor", sessionOnly: true, changes: true },
  // Building the library and editing pages
  { prefix: "/manage/api", needs: "contributor" },
  { prefix: "/studio/api", needs: "contributor" },

  // The tools: OCR, translation, dictionary and page jobs, for the extension and the desktop app
  { prefix: "/ocr", needs: "contributor" },
  { prefix: "/jobs", needs: "contributor" },
  { prefix: "/translate", needs: "contributor" },
  { prefix: "/analyze", needs: "contributor" },
  { prefix: "/api/translate-page", needs: "contributor" },
  { prefix: "/api/whoami", needs: "contributor" },
  // Which engine this server uses is everyone's setting and it outlives the restart: an admin changes it, in a
  // browser. Listed before the general rule below, which would be too weak. Reading the settings stays open to a
  // contributor — the extension asks what this server can do before it imports.
  { prefix: "/api/settings/engine", needs: "admin", sessionOnly: true },
  // Every runtime setting, keys and addresses among them, and the tests that call the servers they name
  { prefix: "/api/settings/runtime", needs: "admin", sessionOnly: true },
  // Gigabytes onto the server's disk, and what a language-model server of its own has pulled
  { prefix: "/api/settings/llm", needs: "admin", sessionOnly: true },
  // Removing a model's files from the server's disk
  { prefix: "/api/settings/models", needs: "admin", sessionOnly: true },
  { prefix: "/api/settings/sfx-level", needs: "admin", sessionOnly: true },
  { prefix: "/api/settings/dictionary-notes", needs: "admin", sessionOnly: true },
  // Which dictionary build this server has, and replacing it with a newer one from GitHub
  { prefix: "/api/settings/jitendex", needs: "admin", sessionOnly: true },
  // The server's glossary goes with every series' pages: an admin edits it, in a browser; a contributor may read and
  // export it (the general rule below)
  { prefix: "/api/settings/glossary", needs: "admin", sessionOnly: true, changes: true },
  { prefix: "/api/settings", needs: "contributor" },
  // What the machine is doing, for the Studio's own display: a person working on pages, in a browser. Not an API
  // key's business — it says nothing about the library, and everything about the machine it runs on.
  { prefix: "/api/resources", needs: "contributor", sessionOnly: true },
];

/** The rule for a path; anything unlisted needs an admin through a browser, so a new route is never left open. */
export function ruleFor(pathname: string, method = "GET"): { needs: UserRole | "public"; sessionOnly: boolean } {
  // Elysia serves every route at its address with a trailing slash too: that alias must meet the route's own rule,
  // not fall through an `exact` entry to a looser one beneath it
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "") || "/";
  const changes = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  const rule = POLICY.find((entry) =>
    (!entry.changes || changes) && (pathname === entry.prefix || (!entry.exact && pathname.startsWith(`${entry.prefix}/`))));
  return { needs: rule?.needs ?? "admin", sessionOnly: rule?.sessionOnly ?? rule === undefined };
}

/** Just the role, for tests and for anything that only cares about that. */
export const policyFor = (pathname: string): UserRole | "public" => ruleFor(pathname).needs;

/**
 * Whether this is a person typing a URL rather than a program calling an API. A top-level navigation says so
 * outright (`Sec-Fetch-Mode: navigate`); otherwise asking for HTML and not for JSON is the next best sign. The
 * SPA's own calls, the extension and the desktop app all ask for JSON, and SSE asks for text/event-stream.
 */
function isBrowserNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (request.headers.get("sec-fetch-mode") === "navigate") return true;
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/html") && !accept.includes("application/json");
}

/**
 * Applies the table to every Elysia route. Registered once, at the top of the app, so no plugin can forget it.
 */
export const authGuard = new Elysia({ name: "auth-guard" })
  .use(authContext)
  .onBeforeHandle({ as: "global" }, ({ request, principal, status, redirect }) => {
    const url = new URL(request.url);
    const { needs, sessionOnly } = ruleFor(url.pathname, request.method);
    if (needs === "public") return undefined;

    if (!principal) {
      // Somebody following a link deserves the sign-in screen, not a JSON error; everything else gets the 401
      if (isBrowserNavigation(request)) {
        return redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 302);
      }
      return status(401, { error: AUTH_FAILED });
    }

    if (!hasRole(principal.user, needs)) return status(403, { error: `this needs the ${needs} role` });
    // An admin's API key is still only a key: accounts, server settings and sessions want the browser
    if (sessionOnly && principal.via !== "session") {
      return status(403, { error: "this needs a signed-in browser, not an API key" });
    }
    return undefined;
  });
