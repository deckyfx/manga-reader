import Elysia from "elysia";
import index from "../../client/index.html";
import favicon from "../../assets/icons/favicon-32.png" with { type: "file" };

/**
 * Client routes that serve the React SPA, passed to Bun.serve through Elysia's `serve.routes`.
 *
 * The HTML bundle can't be returned from an Elysia handler (it would be serialised as `{}`), and Elysia only
 * turns inline values into Bun static routes when no request hooks exist — CORS adds one. Bun matches exact API
 * paths (e.g. `/studio/api/pages/:id`, which Elysia registers too) before these wildcards.
 *
 * `/` is deliberately not here: a static route would override the redirect in `routeRoot`.
 */
export const spaRoutes = {
  "/home": index,
  "/studio": index,
  "/studio/*": index,
  "/read": index,
  "/read/*": index,
  "/manage": index,
  "/manage/*": index,
  "/settings": index,
  "/settings/*": index,
  "/login": index,
  "/setup": index,
  "/register": index,
  "/admin": index,
  "/admin/*": index,
  "/user": index,
  "/user/*": index,
  "/about": index,
};

/**
 * `/` sends browsers to the landing page that links to the Studio and the reader. The favicon is the extension's own
 * icon (a PNG: every browser takes one at /favicon.ico), embedded so the compiled binary has it too.
 */
export const routeRoot = new Elysia()
  .get("/", ({ redirect }) => redirect("/home", 302))
  .get("/favicon.ico", () => new Response(Bun.file(favicon), {
    headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
  }));
