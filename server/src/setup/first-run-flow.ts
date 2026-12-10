/**
 * A first run: the server isn't set up, so somebody answers the setup before it starts.
 *
 * With a terminal, they choose: the questions there, or the browser wizard. Without one (Docker, systemd) the wizard
 * starts straight away and the setup key goes to the log, so nobody has to enter a container to set it up.
 *
 * Either way the result is the same: the settings written where this install keeps them, and the first admin held in
 * memory (`pending-admin.ts`) for the boot to make once the database exists.
 */
import * as p from "@clack/prompts";
import { resolve } from "node:path";
import { interactive, fixedListening, runTerminalFirstRun, saveSettings } from "@/commands/setup";
import { ANSWERED_SETTINGS, DEFAULT_OCR_ENGINE, DEFAULT_PORT, DEFAULT_SUGOI_URL } from "@/setup/answers";
import { databasePath } from "@/setup/first-run";
import type { HeldAdmin } from "@/setup/pending-admin";
import { issueSetupKey } from "@/setup/setup-key";
import { dataDirOf, inContainer, settingsTarget, type Environment, type Settings, type SettingsTarget } from "@/setup/settings-file";
import { startSetupWizard, type SetupWizard } from "@/setup/wizard-server";

/** What the first run hands to the boot. */
export interface FirstRunOutcome {
  settings: Settings;
  admin: HeldAdmin;
}

/** Where the server listens, by the environment as it stands (the settings aren't chosen yet). */
function listening(environment: Environment): { hostname: string; port: number } {
  const port = Number(environment.PORT ?? DEFAULT_PORT);
  return { hostname: environment.HOST ?? "127.0.0.1", port: Number.isInteger(port) && port > 0 ? port : Number(DEFAULT_PORT) };
}

/** The wizard's address and key, said so they can't be missed in a terminal or a container's log. */
function announce(wizard: SetupWizard, key: string, keyFile: string, container: boolean, hostname: string): void {
  const rule = "=".repeat(78);
  const lines = [
    "",
    rule,
    "manga-reader isn't set up yet. Set it up in a browser:",
    "",
    `  ${wizard.url}#key=${key}`,
    "",
    `Setup key: ${key}`,
    `(also in ${resolve(keyFile)}, readable by this account alone)`,
    "",
  ];
  if (container) {
    lines.push("In Docker, use the port compose publishes: 3579 unless MANGA_READER_PORT says otherwise.");
  } else if (hostname === "0.0.0.0" || hostname === "::") {
    lines.push("From another device, use this machine's address instead of localhost.");
  }
  lines.push(
    "Until setup is done, the setup key is all that stands between the network and the admin",
    "account: keep it to yourself. A restart makes a new one.",
    rule,
    "",
  );
  console.log(lines.join("\n"));
}

/** The browser wizard, from start to finish: the key, the page, the answers, then out of the way. */
async function runWebWizard(target: SettingsTarget, starting: Environment): Promise<FirstRunOutcome> {
  const dataDir = dataDirOf(Bun.env);
  const { key, path: keyFile } = await issueSetupKey(dataDir);
  const fixed = fixedListening(starting);
  const container = inContainer(starting);
  const { hostname, port } = listening(Bun.env);
  const wizard = startSetupWizard({
    hostname,
    port,
    setupKey: key,
    info: {
      container,
      dataDir: resolve(dataDir),
      databasePath: resolve(databasePath(Bun.env)),
      settingsPath: resolve(target.path),
      asks: { port: !fixed.includes("PORT"), reachable: !fixed.includes("HOST") },
      fixedListen: fixed,
      environmentWins: ANSWERED_SETTINGS.filter((name) => starting[name] !== undefined),
      defaults: { port: String(port), ocr: DEFAULT_OCR_ENGINE, sugoiUrl: DEFAULT_SUGOI_URL },
    },
    save: (settings) => saveSettings(settings, target, starting),
  });
  announce(wizard, key, keyFile, container, hostname);
  const result = await wizard.finished;
  await wizard.stop();
  console.log(`Setup is done; settings written to ${resolve(target.path)}. Starting the server.`);
  return result;
}

/**
 * Runs the first-run setup and answers what it decided. `starting` is the environment the server was started with
 * (`startingEnvironment()`), which decides which questions are already answered.
 */
export async function runFirstRun(starting: Environment): Promise<FirstRunOutcome> {
  const target = settingsTarget(starting);
  if (interactive()) {
    p.intro("manga-reader — first start");
    const where = await p.select({
      message: "This server isn't set up yet. Where would you like to answer the setup questions?",
      initialValue: "here",
      options: [
        { value: "here", label: "Here, in this terminal" },
        { value: "browser", label: "In a browser", hint: "prints a link and a setup key" },
      ],
    });
    if (p.isCancel(where)) {
      p.cancel("Nothing was written. Start it again when you are ready.");
      process.exit(0);
    }
    if (where === "here") return runTerminalFirstRun(target, starting);
    p.outro("Starting the setup page.");
  }
  return runWebWizard(target, starting);
}
