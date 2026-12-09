/**
 * The whole app, put together but not listening: `src/index.ts` boots the server and then listens with it, and a test
 * can serve the same thing on a port of its own.
 */
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { api } from "@/api";
import { authGuard } from "@/plugins/auth/guard";
import { clientCompat } from "@/plugins/plugin-client-compat";
import { authPlugin } from "@/plugins/auth/index";
import { komgaPlugin } from "@/plugins/komga/index";
import { managePlugin } from "@/plugins/manage/index";
import { lineReportPlugin } from "@/plugins/manage/reports";
import { loggerPlugin } from "@/plugins/plugin-logger";
import { plainParams } from "@/plugins/plugin-plain-params";
import { readPlugin } from "@/plugins/read/index";
import { progressPlugin } from "@/plugins/read/progress";
import { routeResources } from "@/plugins/route-resources";
import { routeSettings } from "@/plugins/route-settings";
import { routeRoot, spaRoutes } from "@/plugins/route-spa";
import { studioPlugin } from "@/plugins/studio/index";

export const app = new Elysia({ serve: { routes: spaRoutes } })
  .use(loggerPlugin)
  // Before every route that has a parameter in its path
  .use(plainParams)
  .use(cors())
  // After cors, so a refused client's 426 carries the CORS headers and the extension can read why; before the guard,
  // so an old client is told to update rather than that its key is wrong
  .use(clientCompat)
  // Before every area: the table in plugins/auth/guard.ts decides what each path needs
  .use(authGuard)
  .use(authPlugin)
  .use(api)
  .use(routeSettings)
  .use(routeResources)
  .use(studioPlugin)
  .use(readPlugin)
  .use(progressPlugin)
  .use(managePlugin)
  .use(lineReportPlugin)
  .use(komgaPlugin)
  .use(routeRoot);

export type App = typeof app;
