import Elysia, { t } from "elysia";
import { bootState } from "@/boot-state";
import { SERVER_REVISION, SERVER_VERSION } from "@/lib/server-version";
import { API_VERSION, MIN_CLIENT_VERSIONS } from "@/shared/client-compat";

/** Read once: it can't change while the process runs. */
const VERSION = {
  server: SERVER_VERSION,
  bun: Bun.version,
  started_at: new Date().toISOString(),
  revision: SERVER_REVISION,
};

const HealthSchema = t.Object({
  status: t.Union([t.Literal("starting"), t.Literal("ready"), t.Literal("degraded")]),
  ocr: t.Boolean(),
  translate: t.Boolean(),
  dictionary: t.Boolean(),
  inpaint: t.Union([t.Boolean(), t.Literal("disabled")]),
  bubble: t.Union([t.Boolean(), t.Literal("disabled")]),
  text_seg: t.Union([t.Boolean(), t.Literal("disabled")]),
  /** Active downloads: label → 0-100 (percent), or -1 when size unknown. Empty when nothing downloading. */
  downloads: t.Record(t.String(), t.Integer()),
  /**
   * What is running here: the server's own version, the Bun it runs on, when it came up, and the commit it was built
   * from when the build knew (null from source, or an image built without its REVISION argument).
   */
  version: t.Object({ server: t.String(), bun: t.String(), started_at: t.String(), revision: t.Nullable(t.String()) }),
  /** The API this server speaks (shared/client-compat.ts), raised only for a breaking change. */
  api: t.Integer(),
  /** The oldest client of each kind it serves; one below is refused with 426 everywhere except here. */
  min_client: t.Object({ extension: t.String(), desktop: t.String() }),
});

export const routeHealth = new Elysia({ prefix: "/health" }).get(
  "/",
  () => ({
    status: bootState.healthStatus,
    ocr: bootState.reportedReady("ocr"),
    translate: bootState.reportedReady("translate"),
    dictionary: bootState.reportedReady("dictionary"),
    inpaint: bootState.inpaintEnabled ? bootState.reportedReady("inpaint") : ("disabled" as const),
    bubble: bootState.bubbleEnabled ? bootState.reportedReady("bubble") : ("disabled" as const),
    text_seg: bootState.textSegEnabled ? bootState.reportedReady("text_seg") : ("disabled" as const),
    downloads: bootState.activeDownloads,
    version: VERSION,
    api: API_VERSION,
    min_client: MIN_CLIENT_VERSIONS,
  }),
  { response: { 200: HealthSchema } },
);
