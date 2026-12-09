/**
 * Reads `X-Client` on every request (see shared/client-compat.ts): a known client below its minimum is refused with
 * 426 and the reason, anything else is served as it would be without the header. `/health` is never refused — it is
 * where a refused client learns the minimum.
 */
import Elysia from "elysia";
import { childLogger } from "@/lib/logger";
import {
  CLIENT_HEADER,
  MIN_CLIENT_VERSIONS,
  clientRefusal,
  parseClientHeader,
  type ClientId,
  type ClientKind,
} from "@/shared/client-compat";

const log = childLogger("client");

/** Enough for every version anybody really runs; past it a stream of made-up versions stops reaching the log. */
const MAX_LOGGED = 200;

export interface ClientCompatOptions {
  /** The minimums to hold clients to; a test raises one here rather than editing the constant. */
  minimums?: Record<ClientKind, string>;
  /** Told once per kind and version this process serves. */
  onClient?: (client: ClientId) => void;
}

const isHealth = (pathname: string): boolean => pathname === "/health" || pathname.startsWith("/health/");

export function clientCompatPlugin(options: ClientCompatOptions = {}) {
  const minimums = options.minimums ?? MIN_CLIENT_VERSIONS;
  const onClient = options.onClient
    ?? ((client: ClientId) => log.info({ client: client.kind, version: client.version }, `serving ${client.kind} ${client.version}`));
  // Which clients have been seen, so the log says which are in use without a line for every request
  const seen = new Set<string>();

  // No name: Elysia would take two of these with different options for one and mount only the first
  return new Elysia().onRequest(({ request, status }) => {
    const client = parseClientHeader(request.headers.get(CLIENT_HEADER));
    if (!client) return undefined;
    const refusal = clientRefusal(client, minimums);
    if (refusal) {
      if (isHealth(new URL(request.url).pathname)) return undefined;
      return status(426, refusal);
    }
    const key = `${client.kind}/${client.version}`;
    if (!seen.has(key) && seen.size < MAX_LOGGED) {
      seen.add(key);
      onClient(client);
    }
    return undefined;
  });
}

/** The one the app uses, holding clients to `MIN_CLIENT_VERSIONS`. */
export const clientCompat = clientCompatPlugin();
