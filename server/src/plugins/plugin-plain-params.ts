import Elysia from "elysia";

/**
 * Gives every route a copy of its path parameters that can be changed.
 *
 * On a listening server it is Bun's router that reads `/workspaces/:id`, and the properties of the `params` it hands
 * over can't be redefined. Since 1.4.31 Elysia does just that while validating them, so any request whose parameters
 * have a schema ended in a 500: "Attempting to change configurable attribute of unconfigurable property"
 * (https://github.com/elysiajs/elysia/issues/2045). `app.handle()` goes through Elysia's own router, whose parameters
 * are an ordinary object, so only a request over a socket shows it (test/served.test.ts).
 *
 * Elysia's own router is not the way out: the SPA's `/studio/*` would then be matched before `/studio/api/...`.
 *
 * This can go once Elysia copies them itself.
 */
export const plainParams = new Elysia({ name: "plain-params" }).onTransform({ as: "global" }, (context) => {
  if (context.params) context.params = { ...context.params };
});
