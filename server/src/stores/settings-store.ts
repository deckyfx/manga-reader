import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/index";
import { serverSettings } from "@/db/schema";
import { childLogger } from "@/lib/logger";
import { open, seal } from "@/lib/secret-box";
import {
  heldSetting,
  holdSetting,
  isSecret,
  normalisedSetting,
  RUNTIME_SETTING_NAMES,
  RUNTIME_SETTINGS,
  runtime,
  settingProblem,
  TRANSLATION_ENGINES,
  type RuntimeSettingName,
  type SettingChanges,
} from "@/runtime-config";
import type { SfxLevel } from "@/shared/sfx-level";
import { DEFAULT_NOTE_CATEGORIES, isNoteCategory, NOTE_CATEGORIES, type NoteCategory } from "@/shared/dictionary-notes";

export { TRANSLATION_ENGINES };

const log = childLogger("settings");

/**
 * The runtime choices the code reads most, under the names it has always read them by. The engine and the level are
 * runtime settings like the others (runtime-config.ts); the notes are kept here alone. Assigning one changes what this
 * process uses without writing it, which is what the tests do.
 */
export const runtimeSettings: {
  preferredTranslationEngine: (typeof TRANSLATION_ENGINES)[number];
  /** How a page's sound effects are cleaned when neither the request nor the page says. */
  sfxLevel: SfxLevel;
  /** Whether a page goes to the language model with notes from the dictionary (services/translation-notes.ts). */
  dictionaryNotes: boolean;
  /** Which kinds of sense a note is made for. */
  noteCategories: NoteCategory[];
} = {
  get preferredTranslationEngine() { return runtime.PREFERRED_TRANSLATION_ENGINE; },
  set preferredTranslationEngine(engine) { holdSetting("PREFERRED_TRANSLATION_ENGINE", engine); },
  get sfxLevel() { return runtime.SFX_LEVEL; },
  set sfxLevel(level) { holdSetting("SFX_LEVEL", level); },
  dictionaryNotes: true,
  noteCategories: [...DEFAULT_NOTE_CATEGORIES],
};

const NOTES_KEY = "dictionary_notes";
/** The categories, comma-separated; empty for none. */
const NOTE_CATEGORIES_KEY = "dictionary_note_categories";

/** Settings refused, by name, with what is wrong with each. */
export class SettingsRefused extends Error {
  constructor(readonly problems: Partial<Record<RuntimeSettingName, string>>) {
    super(Object.values(problems).join(" "));
  }
}

/**
 * Reads what an admin and the setup chose, at boot. A row that can't be opened (a secret sealed with a key this server
 * no longer has) is left as if it weren't there, and said; a value that is no longer one of a setting's choices is read
 * as its default by the getters, so an older or newer build's row does no harm.
 */
export async function loadRuntimeSettings(): Promise<void> {
  const stored = await ServerSettingStore.all();
  for (const name of RUNTIME_SETTING_NAMES) {
    const row = stored.get(RUNTIME_SETTINGS[name].key);
    if (row === undefined) {
      holdSetting(name, undefined);
      continue;
    }
    try {
      holdSetting(name, isSecret(name) ? open(row) : row);
    } catch {
      // Never the value: it is a secret
      log.warn(`${name} in Settings can't be opened with this server's secret key; set it again in Settings`);
      holdSetting(name, undefined);
    }
  }
  const notes = stored.get(NOTES_KEY);
  if (notes === "on" || notes === "off") runtimeSettings.dictionaryNotes = notes === "on";
  const categories = stored.get(NOTE_CATEGORIES_KEY);
  // A category an older or newer build knew and this one doesn't is dropped, not the whole choice
  if (categories !== undefined) runtimeSettings.noteCategories = NOTE_CATEGORIES.filter((c) => categories.split(",").includes(c));
}

/** What is wrong with each of the changes, by name; empty when nothing is. Unknown names are refused too. */
export function settingsProblems(changes: Record<string, unknown>): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const [name, value] of Object.entries(changes)) {
    if (!Object.hasOwn(RUNTIME_SETTINGS, name)) problems[name] = `${name} is not a setting`;
    else if (typeof value !== "string") problems[name] = `${name} must be text`;
    else {
      const problem = settingProblem(name as RuntimeSettingName, normalisedSetting(name as RuntimeSettingName, value));
      if (problem) problems[name] = problem;
    }
  }
  return problems;
}

/**
 * The one way runtime settings are changed: by an admin in Settings and by the setup's answers alike, so a value is
 * kept the same whichever way it came. Each is checked and normalised; secrets are sealed; all of them are written in
 * one transaction, and only then used. "" clears a setting (its row goes). Answers the names whose value changed.
 *
 * Never logs a value: some are keys.
 */
/** A check made inside the save's transaction, at the moment it commits: problems by setting, or null to go on. */
export type LastWord = () => Partial<Record<RuntimeSettingName, string>> | null;

export async function saveRuntimeSettings(asked: SettingChanges, lastWord?: LastWord): Promise<RuntimeSettingName[]> {
  // A client secret belongs to its provider: a new issuer saved without a secret of its own forgets the old one, so no
  // sign-in or link in between can send it to the new provider's token endpoint
  const issuerChanges = asked.OIDC_ISSUER !== undefined && normalisedSetting("OIDC_ISSUER", asked.OIDC_ISSUER) !== (heldSetting("OIDC_ISSUER") ?? "");
  const changes: SettingChanges = issuerChanges && asked.OIDC_CLIENT_SECRET === undefined ? { ...asked, OIDC_CLIENT_SECRET: "" } : asked;
  const problems = settingsProblems(changes);
  // …and a secret is saved with the issuer it was typed for, never alone: saved alone, from a page loaded before
  // another admin changed the issuer, it would go to the new provider. Saved together, they are written as one pair
  if (changes.OIDC_CLIENT_SECRET && changes.OIDC_ISSUER === undefined) {
    problems.OIDC_CLIENT_SECRET ??= "A client secret is saved together with the issuer it is for (OIDC_ISSUER)";
  }
  if (Object.keys(problems).length > 0) throw new SettingsRefused(problems);
  const names = Object.keys(changes) as RuntimeSettingName[];
  const values = new Map(names.map((name) => [name, normalisedSetting(name, changes[name] ?? "")] as const));
  const changed = names.filter((name) => (heldSetting(name) ?? "") !== values.get(name));
  const provenChanged = changed.some((name) => OIDC_PROVEN_SETTINGS.includes(name));
  const providerOff = changed.includes("OIDC_ENABLED") && values.get("OIDC_ENABLED") !== "true";
  // Signing in with the provider only was switched on for the provider that was proven, while it was on: another one,
  // another client there, or the provider switched off, turns it off in the same write. It never comes back by itself,
  // only through a save that checks the admin is linked (oidcOnlyProblem)
  if (provenChanged || providerOff) {
    if ((heldSetting("OIDC_ONLY") ?? "") !== "" && !changed.includes("OIDC_ONLY")) changed.push("OIDC_ONLY");
    values.set("OIDC_ONLY", "");
  }
  const written: Record<string, string> = {};
  const removed: string[] = [];
  for (const [name, value] of values) {
    if (value === "") removed.push(RUNTIME_SETTINGS[name].key);
    else written[RUNTIME_SETTINGS[name].key] = isSecret(name) ? seal(value) : value;
  }
  // A sign-in provider's proof is of the settings it was made with: changing the issuer, client or secret removes it in
  // the same write, so no failure or restart after this one can leave it for settings changed back later
  if (provenChanged) removed.push(OIDC_PROOF_KEY);
  await ServerSettingStore.apply(written, removed, lastWord);
  for (const [name, value] of values) holdSetting(name, value === "" ? undefined : value);
  if (changed.length > 0) log.info({ settings: changed }, "Settings changed");
  return changed;
}


/** Turns dictionary notes on or off, or changes what they are for, and remembers it: written down first, as an engine is. */
export async function setDictionaryNotes(change: { enabled?: boolean; categories?: readonly string[] }): Promise<void> {
  const categories = change.categories && NOTE_CATEGORIES.filter((c) => change.categories!.includes(c));
  const unknown = change.categories?.filter((c) => !isNoteCategory(c)) ?? [];
  if (unknown.length > 0) throw new Error(`${unknown.join(", ")} is not one of: ${NOTE_CATEGORIES.join(", ")}`);
  await ServerSettingStore.setMany({
    ...(change.enabled !== undefined ? { [NOTES_KEY]: change.enabled ? "on" : "off" } : {}),
    ...(categories ? { [NOTE_CATEGORIES_KEY]: categories.join(",") } : {}),
  });
  if (change.enabled !== undefined) runtimeSettings.dictionaryNotes = change.enabled;
  if (categories) runtimeSettings.noteCategories = categories;
}

/** Changes how sound effects are cleaned by default, and remembers it. */
export async function setSfxLevel(level: SfxLevel): Promise<void> {
  await saveRuntimeSettings({ SFX_LEVEL: level });
}

/**
 * Changes the translation engine and remembers it. It is written down before it takes effect, so a failed write can't
 * leave the running server on an engine the next restart won't know about — and one that isn't a choice changes nothing.
 */
export async function setRuntimeEngine(which: "translation", engine: string): Promise<void> {
  void which;
  const choices: readonly string[] = TRANSLATION_ENGINES;
  if (!choices.includes(engine)) throw new Error(`${engine} is not one of: ${choices.join(", ")}`);
  await saveRuntimeSettings({ PREFERRED_TRANSLATION_ENGINE: engine });
}

/** The key/value table behind the runtime policy an admin can change (see services/server-settings.ts). */
/** Where the proof that the sign-in provider's settings work is kept (`services/oidc-settings.ts`). */
export const OIDC_PROOF_KEY = "oidc_verified";

/** The settings that proof is of: a change to any of them removes it. */
const OIDC_PROVEN_SETTINGS: readonly RuntimeSettingName[] = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"];

export class ServerSettingStore {
  static async all(): Promise<Map<string, string>> {
    const rows = await db.select().from(serverSettings);
    return new Map(rows.map((row) => [row.key, row.value]));
  }

  static async set(key: string, value: string): Promise<void> {
    await db
      .insert(serverSettings)
      .values({ key, value })
      .onConflictDoUpdate({ target: serverSettings.key, set: { value, updatedAt: sql`(datetime('now'))` } });
  }

  /** Writes several settings in one transaction: all of them land, or none do. */
  static async setMany(entries: Record<string, string>): Promise<void> {
    db.transaction((tx) => {
      for (const [key, value] of Object.entries(entries)) {
        tx.insert(serverSettings)
          .values({ key, value })
          .onConflictDoUpdate({ target: serverSettings.key, set: { value, updatedAt: sql`(datetime('now'))` } })
          .run();
      }
    });
  }

  /** Writes some settings and removes others, in one transaction. */
  static async apply(written: Record<string, string>, removed: readonly string[], lastWord?: LastWord): Promise<void> {
    db.transaction((tx) => {
      // Refused here, nothing is written
      const problems = lastWord?.();
      if (problems) throw new SettingsRefused(problems);
      for (const [key, value] of Object.entries(written)) {
        tx.insert(serverSettings)
          .values({ key, value })
          .onConflictDoUpdate({ target: serverSettings.key, set: { value, updatedAt: sql`(datetime('now'))` } })
          .run();
      }
      if (removed.length > 0) tx.delete(serverSettings).where(inArray(serverSettings.key, [...removed])).run();
    });
  }

  /**
   * Writes one setting at once, in a transaction with `allowed()`, when it still says yes: nothing is awaited between
   * the check and the write. False, and nothing written, when it doesn't.
   */
  static setIf(key: string, value: string, allowed: () => boolean = () => true): boolean {
    return db.transaction((tx) => {
      if (!allowed()) return false;
      tx.insert(serverSettings)
        .values({ key, value })
        .onConflictDoUpdate({ target: serverSettings.key, set: { value, updatedAt: sql`(datetime('now'))` } })
        .run();
      return true;
    });
  }

  /** One setting as stored, read at once: for a check inside a transaction, where nothing may be awaited. */
  static getNow(key: string): string | undefined {
    return db.select().from(serverSettings).where(eq(serverSettings.key, key)).get()?.value;
  }

  static async get(key: string): Promise<string | undefined> {
    const row = await db.select().from(serverSettings).where(eq(serverSettings.key, key)).get();
    return row?.value;
  }
}
