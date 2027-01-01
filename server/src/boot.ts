/**
 * The entry: everything starts here, whether from source or from the built executable.
 *
 * Two things have to happen before the server itself is imported, which is why it is brought in by hand at the
 * end rather than with a static import that would be hoisted above them.
 *
 * The shared libraries the embedded native addons open must already be loaded, or the addons will not find them.
 *
 * And a command that isn't "serve" must be answered before the server's imports run, because those imports *do*
 * things: the database module opens its file on import, creating it, and the logger makes its directory. A
 * question like --doctor is meant to describe the machine, not change it.
 *
 * The first-run setup is the same: it runs before migrations, so a choice of database can join it later, as an
 * install step that comes before anything touches one. An install with no settings file, no database file and no
 * DATABASE_URL (setup/first-run.ts) is asked, in the terminal or the browser wizard (setup/first-run-flow.ts); the
 * answers apply to this run, and the admin it collected is made once migrations have run (services/first-admin.ts).
 */
// First of all, and before anything that might reach the passkey library: @simplewebauthn pulls in @peculiar/x509,
// which uses tsyringe, which refuses to load unless this polyfill is already there. From source it happens to be
// loaded in time; in a bundle the order is the bundler's, and tsyringe gets there first.
import "reflect-metadata";
import { preloadNativeLibraries } from "@/lib/native-libs";

preloadNativeLibraries();

const { parseCli, printUsage } = await import("@/cli-parser");
const command = parseCli();

if (command.type === "help") {
  printUsage();
  process.exit(0);
}

if (command.type === "version") {
  const { SERVER_VERSION } = await import("@/lib/server-version");
  console.log(`manga-reader ${SERVER_VERSION}`);
  process.exit(0);
}

if (command.type === "licenses") {
  const { printLicences } = await import("@/lib/licences");
  printLicences();
  process.exit(0);
}

// The environment as started, before the data folder's settings file fills in beneath it: what decides which setup
// questions are already answered
const { loadDataDirSettings, startingEnvironment } = await import("@/setup/settings-file");
const starting = startingEnvironment();
// Settings the setup wrote inside a container, read beneath the environment and .env, before anything reads env
loadDataDirSettings();

if (command.type === "doctor") {
  const { runDoctor } = await import("@/commands/doctor");
  await runDoctor();
}

if (command.type === "setup") {
  const { runSetup } = await import("@/commands/setup");
  const { choices } = await runSetup(process.cwd(), false, starting);
  // The answers that are runtime settings go to Settings, as a first run's do: this is an install step, so the
  // database is opened (and migrated) here, where a question like --doctor never opens it
  const { keepSetupChoices } = await import("@/setup/keep-choices");
  await keepSetupChoices(choices);
  process.exit(0);
}

if (command.type === "allow-passwords") {
  // The way back in when the provider is down and passwords are switched off: written to Settings as any change is
  const { keepSetupChoices } = await import("@/setup/keep-choices");
  await keepSetupChoices({ OIDC_ONLY: "false" });
  console.log("Passwords sign in again. Switch signing in with the provider only back on in Settings → Authentication.");
  process.exit(0);
}

// A first run: nothing set up yet. Asked here or in the browser, and the answers used by this run rather than
// asking anyone to start the server a second time
const { firstRunFacts, needsFirstRunSetup } = await import("@/setup/first-run");
if (needsFirstRunSetup(firstRunFacts())) {
  const { runFirstRun } = await import("@/setup/first-run-flow");
  const { applySettings } = await import("@/setup/settings-file");
  const { holdFirstAdmin } = await import("@/setup/pending-admin");
  // The runtime choices are in Settings already: the setup kept them before it said it was done
  const { settings, admin } = await runFirstRun(starting);
  applySettings(settings);
  holdFirstAdmin(admin);
}

await import("@/index");
