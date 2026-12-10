/**
 * The setup wizard: a small server that stands where the real one will, until it is set up.
 *
 * Started from boot.ts before the server's imports, on the address the server will use, it serves one page
 * (`wizard-page.ts`) and two requests, both of which must carry the setup key:
 *
 * - `POST /api/setup/session`: is this the key? Answers what the page shows (where the database will be, which
 *   questions the environment has already answered).
 * - `POST /api/setup`: the answers. Checked with the same rules as the terminal's questions, Settings and the auth
 *   routes; once they pass, the runtime choices are saved to Settings (the database is migrated for it) and where to
 *   listen to the settings file, the password hashed, and `finished` resolves. Only the admin waits in memory for the
 *   boot.
 *
 * `GET /health` answers `{"status":"setup"}` with 503, so the page and a container's health check can tell the
 * wizard from the server. Every other path is the page, which asks for the key when the link didn't carry it.
 */
import type { Server } from "bun";
import { passwordProblem, usernameProblem } from "@/shared/account-rules";
import { hashPassword } from "@/lib/password-hash";
import {
  ANSWER_STEPS,
  LLM_MODEL_CHOICES,
  MODEL_SWITCHES,
  OCR_CHOICES,
  settingsFromAnswers,
  SFX_CHOICES,
  TRANSLATOR_CHOICES,
  type Choice,
  type ModelSwitch,
  type SetupAnswers,
} from "@/setup/answers";
import type { SettingChanges } from "@/runtime-config";
import type { HeldAdmin } from "@/setup/pending-admin";
import { SETUP_KEY_HEADER, setupKeyMatches } from "@/setup/setup-key";
import type { Settings } from "@/setup/settings-file";
import { WIZARD_PAGE } from "@/setup/wizard-page";

/** What the page is told once the key is right. Paths and choices, nothing secret. */
export interface WizardInfo {
  container: boolean;
  dataDir: string;
  databasePath: string;
  settingsPath: string;
  /** Which listening questions to ask: one the environment already answers is left out. */
  asks: { port: boolean; reachable: boolean };
  /** The listening settings the environment fixes, by name (`PORT`, `HOST`). */
  fixedListen: string[];
  defaults: { port: string; ocr: string; sugoiUrl: string; llmLocalModel: string; sfxLevel: string };
  translators: readonly Choice<string>[];
  ocrs: readonly Choice<string>[];
  llmModels: readonly Choice<string>[];
  sfxLevels: readonly Choice<string>[];
  models: readonly { part: string; label: string; hint: string; on: boolean }[];
  /** Which step asks each answer, so a problem the server finds is shown on its step. */
  steps: Record<string, number>;
}

/** What a finished wizard hands to the boot. */
export interface WizardResult {
  settings: Settings;
  /** The runtime settings the answers chose, for Settings. */
  choices: SettingChanges;
  admin: HeldAdmin;
}

export interface WizardOptions {
  hostname: string;
  /** 0 asks for any free port (the tests do). */
  port: number;
  /** A Unix socket to listen on instead of the port, as the server will (`SOCKET_PATH`). */
  unix?: string;
  /** The setup key every request must carry. */
  setupKey: string;
  info: Omit<WizardInfo, "translators" | "ocrs" | "llmModels" | "sfxLevels" | "models" | "steps">;
  /**
   * Saves what the answers made — the runtime choices to Settings, then the settings file — and the wizard has finished
   * only once it has: nothing is acknowledged that a crash could still lose.
   */
  save: (settings: Settings, choices: SettingChanges) => Promise<void>;
}

export interface SetupWizard {
  /** Where it listens, as a link (without the key); `unix:<path>` on a socket. */
  url: string;
  /** The port, or 0 on a socket. */
  port: number;
  /** Resolves once somebody has set the server up. */
  finished: Promise<WizardResult>;
  /** Stops listening, letting a request in progress finish. */
  stop: () => Promise<void>;
}

/** The largest request it reads: answers are a few hundred bytes. */
const MAX_BODY = 64 * 1024;

const json = (body: object, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** A field of a parsed body, if it is a string. */
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The wizard's body, read into the answers it holds; fields of the wrong type are treated as missing. */
export function readWizardBody(body: unknown, asks: WizardInfo["asks"]): { answers: SetupAnswers; username: string; password: string } {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const admin = typeof record.admin === "object" && record.admin !== null ? (record.admin as Record<string, unknown>) : {};
  const switches = typeof record.models === "object" && record.models !== null ? (record.models as Record<string, unknown>) : {};
  const models: Partial<Record<ModelSwitch, boolean>> = {};
  for (const { part } of MODEL_SWITCHES) if (typeof switches[part] === "boolean") models[part] = switches[part];
  return {
    username: (text(admin.username) ?? "").trim(),
    password: text(admin.password) ?? "",
    answers: {
      // A question the page wasn't asked is not answered, whatever the request says
      port: asks.port ? text(record.port) ?? (typeof record.port === "number" ? String(record.port) : "") : undefined,
      reachable: asks.reachable ? record.reachable === true : undefined,
      ocr: text(record.ocr) ?? "",
      translator: text(record.translator) ?? "",
      deeplKey: text(record.deeplKey),
      sugoiUrl: text(record.sugoiUrl),
      llmUrl: text(record.llmUrl),
      llmModel: text(record.llmModel),
      llmKey: text(record.llmKey),
      llmLocalModel: text(record.llmLocalModel),
      sfxLevel: text(record.sfxLevel),
      models,
    },
  };
}

/** Starts the wizard. It stops only when asked: the boot stops it once `finished` resolves. */
export function startSetupWizard(options: WizardOptions): SetupWizard {
  const info: WizardInfo = {
    ...options.info,
    translators: TRANSLATOR_CHOICES,
    ocrs: OCR_CHOICES,
    llmModels: LLM_MODEL_CHOICES,
    sfxLevels: SFX_CHOICES,
    models: MODEL_SWITCHES.map(({ part, label, hint, on }) => ({ part, label, hint, on })),
    steps: ANSWER_STEPS,
  };
  /** `open` until a valid answer arrives; `claimed` while it is saved, so a second can't slip in; then `done`. */
  let state: "open" | "claimed" | "done" = "open";
  let finish: (result: WizardResult) => void = () => {};
  const finished = new Promise<WizardResult>((resolve) => {
    finish = resolve;
  });

  /** Where the page should look for the server afterwards: a port only when it was asked and changed. */
  let destination: number | null = null;

  const keyed = (request: Request): boolean => setupKeyMatches(request.headers.get(SETUP_KEY_HEADER), options.setupKey);
  const refused = (): Response => json({ error: "the setup key doesn't match" }, 401);
  /**
   * Not open: a setup in progress (which may yet fail, so the page keeps its form) or a finished one (so the page waits
   * for the server, where the finished one said it would be).
   */
  const taken = (): Response =>
    state === "claimed"
      ? json({ error: "another browser is saving the setup right now", state: "saving" }, 409)
      : json({ error: "this server is already set up", state: "done", port: destination }, 409);

  async function setUp(request: Request): Promise<Response> {
    if (!keyed(request)) return refused();
    if (state !== "open") return taken();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "the answers weren't JSON" }, 400);
    }
    const { answers, username, password } = readWizardBody(body, info.asks);
    const { settings, choices, problems } = settingsFromAnswers(answers);
    const nameProblem = usernameProblem(username);
    const secretProblem = passwordProblem(password);
    if (nameProblem) problems.username = nameProblem;
    if (secretProblem) problems.password = secretProblem;
    if (Object.keys(problems).length > 0) return json({ problems }, 400);
    // Checked again: another request may have claimed it while this body was read
    if (state !== "open") return taken();

    state = "claimed";
    try {
      const passwordHash = await hashPassword(password);
      await options.save(settings, choices);
      destination = info.asks.port && settings.PORT !== undefined && settings.PORT !== info.defaults.port ? Number(settings.PORT) : null;
      state = "done";
      finish({ settings, choices, admin: { username, passwordHash } });
    } catch (err) {
      state = "open";
      return json({ error: `the settings couldn't be saved: ${err instanceof Error ? err.message : String(err)}` }, 500);
    }
    return json({ ok: true, port: destination });
  }

  const handler = {
    maxRequestBodySize: MAX_BODY,
    fetch(request: Request): Response | Promise<Response> {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname === "/api/setup/session") {
        if (!keyed(request)) return refused();
        return state === "open" ? json(info) : taken();
      }
      if (request.method === "POST" && pathname === "/api/setup") return setUp(request);
      if (pathname === "/health") return json({ status: "setup" }, 503);
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "not found" }, 404);
      return new Response(WIZARD_PAGE, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src *; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
        },
      });
    },
  };
  // On a socket when the server will be on one, so the proxy in front of it reaches the setup the same way
  const server: Server<undefined> = options.unix
    ? Bun.serve({ ...handler, unix: options.unix })
    : Bun.serve({ ...handler, hostname: options.hostname, port: options.port });

  const port = options.unix ? 0 : server.port ?? options.port;
  const shown = options.hostname === "0.0.0.0" || options.hostname === "::" ? "localhost" : options.hostname;
  return {
    url: options.unix ? `unix:${options.unix}` : `http://${shown.includes(":") ? `[${shown}]` : shown}:${port}/`,
    port,
    finished,
    async stop() {
      // Gracefully, so the answer to the request that finished it still goes out; then anything lingering is closed,
      // so the server that follows can listen on the same port
      await Promise.race([server.stop(), Bun.sleep(2000)]);
      await server.stop(true);
    },
  };
}
