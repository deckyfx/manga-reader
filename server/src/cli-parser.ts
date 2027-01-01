/**
 * What the server was asked to do, before it does any of it.
 *
 * Parsing happens before anything is set up, so `--help` answers instantly and a first run can offer to write its
 * settings rather than starting with defaults nobody chose.
 */

export type CliResult =
  | { type: "help" }
  | { type: "version" }
  /** Write the settings file, then stop — for changing one's mind later. */
  | { type: "setup" }
  /** Print the licences of what the executable carries, then stop. */
  | { type: "licenses" }
  /** Say what this machine can and cannot run, then stop. */
  | { type: "doctor" }
  /** Switch signing in with the provider only off, so passwords work again, then stop: for a provider that is down. */
  | { type: "allow-passwords" }
  /** Start the server, asking the setup questions first if there are no settings and somebody is watching. */
  | { type: "serve" };

/** ANSI colour, or nothing at all when this isn't a terminal (piped output, a log file, a service manager). */
function colour(css: string): string {
  if (!process.stdout.isTTY) return "";
  return Bun.color(css, "ansi") ?? "";
}

const RESET = process.stdout.isTTY ? "\x1b[0m" : "";
const BOLD = process.stdout.isTTY ? "\x1b[1m" : "";

export function printUsage(): void {
  const cyan = colour("cyan");
  const green = colour("green");
  const gray = colour("gray");

  console.log(`
${BOLD}manga-reader${RESET} — OCR, translation and a Studio for manga pages

${BOLD}Usage:${RESET}
  ${cyan}app${RESET}                  Start the server (sets it up first on a first run: here, or in a browser)
  ${cyan}app --setup${RESET}          Answer the setup questions again: where it listens goes to .env, the rest to Settings
  ${cyan}app --doctor${RESET}         Check this machine: libraries, models, fonts, folders
  ${cyan}app --allow-passwords${RESET} Let passwords sign in again, when signing in with the provider only has locked you out
  ${cyan}app --help${RESET}           Show this
  ${cyan}app --version${RESET}        Print the version
  ${cyan}app --licenses${RESET}       Print the licence of the font that comes with it

${BOLD}Where it listens${RESET} and where it keeps things come from the environment, then ${green}.env${RESET} in the directory you
start it from, then ${green}DATA_DIR/settings.env${RESET} (what the setup writes in a container): PORT, HOST, SOCKET_PATH, DATA_DIR,
DATABASE_URL, TRUST_PROXY, WEBAUTHN_*, SECRET_KEY, the folders, and an expert's model repos, revisions and files.
Everything else — the OCR reader, the translator, DeepL / Sugoi / language-model keys and addresses, timeouts, which
models are switched on, sound effects — is chosen in the setup and changed in ${green}Settings${RESET}, in the browser.
Everything it stores — the database, the models, the pages, the logs — lives under ${green}DATA_DIR${RESET} (./data).

${BOLD}Examples:${RESET}
  ${gray}# First run: it asks a few questions (here, or in a browser with a setup key), writes .env, then starts${RESET}
  ./app

  ${gray}# Without a terminal, a first run serves the setup page and prints its link and setup key${RESET}
  PORT=8080 DATA_DIR=/var/lib/manga-reader ./app </dev/null

  ${gray}# Scripted: skip the setup, start on the defaults and the environment, and make the admin at /setup${RESET}
  ${gray}# with the setup key the log prints${RESET}
  MANGA_READER_SETUP=skip PORT=8080 DATA_DIR=/var/lib/manga-reader ./app

  ${gray}# Before asking why it won't work${RESET}
  ./app --doctor
`);
}

/** Reads the arguments. Never throws: an unknown one is not worth refusing to start over. */
export function parseCli(argv: readonly string[] = Bun.argv): CliResult {
  if (argv.includes("-h") || argv.includes("--help")) return { type: "help" };
  if (argv.includes("-V") || argv.includes("--version")) return { type: "version" };
  if (argv.includes("--licenses")) return { type: "licenses" };
  if (argv.includes("--setup")) return { type: "setup" };
  if (argv.includes("--doctor")) return { type: "doctor" };
  if (argv.includes("--allow-passwords")) return { type: "allow-passwords" };
  return { type: "serve" };
}
