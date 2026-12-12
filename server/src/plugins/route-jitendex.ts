/**
 * Bringing the dictionary up to date, from Settings: an admin's, in a browser (the guard's table).
 *
 * GET    /api/settings/jitendex          what is installed, the newest release last seen, and the update's state
 * GET    /api/settings/jitendex/check    asks GitHub for the newest release first (a failure is in the answer)
 * POST   /api/settings/jitendex/update   puts the newest release in, in the background; 409 while one is running
 */
import Elysia, { t } from "elysia";
import { ErrBody } from "@/lib/schemas";
import { checkJitendex, jitendexStatus, startJitendexUpdate } from "@/services/jitendex-update";

const BuildSchema = t.Object({ tag: t.Nullable(t.String()), size: t.Integer(), installed_at: t.String() });
const ReleaseSchema = t.Object({ tag: t.String(), url: t.String(), size: t.Integer(), published_at: t.Nullable(t.String()) });

export const JitendexStatusSchema = t.Object({
  installed: t.Nullable(BuildSchema),
  latest: t.Nullable(ReleaseSchema),
  update_available: t.Boolean(),
  checked_at: t.Nullable(t.String()),
  check_error: t.Nullable(t.String()),
  update: t.Object({
    running: t.Boolean(),
    step: t.Nullable(t.Union([t.Literal("downloading"), t.Literal("indexing"), t.Literal("swapping")])),
    progress: t.Nullable(t.Integer()),
    error: t.Nullable(t.String()),
    finished_at: t.Nullable(t.String()),
  }),
});

export const routeJitendex = new Elysia({ prefix: "/jitendex" })
  .get("/", () => jitendexStatus(), { response: { 200: JitendexStatusSchema } })
  .get("/check", () => checkJitendex(), { response: { 200: JitendexStatusSchema } })
  .post(
    "/update",
    async ({ status }) => {
      if (!startJitendexUpdate()) return status(409, { error: "An update of the dictionary is running already" });
      return status(202, await jitendexStatus());
    },
    { response: { 202: JitendexStatusSchema, 409: ErrBody } },
  );
