/**
 * Where settings live.
 *
 * `chrome.storage.sync` is copied to Google's servers and to every browser signed into the same profile, which is
 * fine for a language choice and wrong for a credential. The one secret left — the server's API key, since nothing
 * else is translated from here any more — is kept in `chrome.storage.local`, which stays on this machine, and so is
 * everything that decides where it goes: the server URL and the consent to send it over plain http. Were those
 * synced, another browser changing the URL would have this one hand its key to the new address unasked.
 *
 * Anything an older build saved into sync is moved across on first read and removed from sync.
 */
import { DEFAULT_SETTINGS, type Settings } from "./types";

/** Settings that never leave this machine. */
const LOCAL_KEYS = ["serverApiKey", "serverUrl", "allowInsecureServer"] as const;
type LocalKey = (typeof LOCAL_KEYS)[number];

const isLocal = (key: string): key is LocalKey => (LOCAL_KEYS as readonly string[]).includes(key);

/**
 * Settings this build no longer has, dropped wherever an older one left them. The server decides how things are
 * translated, so the DeepL key the extension used to keep is not a setting any more — it is somebody's credential
 * lying about, and it goes. Whether to translate and how to treat sound effects are the server's too now: what is
 * read is translated whenever there is a server to do it, with the server's engine and sound-effect level.
 */
const RETIRED_KEYS = [
  "deeplApiKey", "deeplTargetLang", "clientTranslation", "serverTranslation", "pageCleanSfx", "translate", "pageSfxLevel",
] as const;

/** Every setting, with anything an older build left in sync pulled across. */
export async function loadSettings(): Promise<Settings> {
  const keys = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];
  const [synced, local] = await Promise.all([
    chrome.storage.sync.get(keys) as Promise<Partial<Settings>>,
    chrome.storage.local.get([...LOCAL_KEYS]) as Promise<Partial<Settings>>,
  ]);

  // Anything an older build left in sync comes out of sync, whether or not it is still needed here
  const inSync = LOCAL_KEYS.filter((key) => Object.hasOwn(synced, key));
  if (inSync.length > 0) {
    // Only keys this machine has never stored: an empty local value is a key the user cleared, not one to restore
    const rescued = Object.fromEntries(inSync.filter((key) => !Object.hasOwn(local, key)).map((key) => [key, synced[key]]));
    if (Object.keys(rescued).length > 0) {
      await chrome.storage.local.set(rescued);
      Object.assign(local, rescued);
    }
    // Only once the values are safely local: a failed set would otherwise lose them
    await chrome.storage.sync.remove([...inSync]);
  }

  await retire();

  const shared = Object.fromEntries(Object.entries(synced).filter(([key]) => !isLocal(key)));
  const settings = { ...DEFAULT_SETTINGS, ...shared, ...local } as Settings;
  // Anything but the two choices (an empty value an older build saved) is Standard, so the options page shows one
  if (settings.tesseractQuality !== "4.0.0_best") settings.tesseractQuality = "4.0.0";
  // Likewise for the newer choices: anything a later build might store that this one doesn't know is the default
  if (settings.localReader !== "baberu") settings.localReader = "tesseract";
  if (settings.translateWith !== "browser" && settings.translateWith !== "server") settings.translateWith = "";
  return settings;
}

/** Clears what older builds stored. Best effort: a browser that won't let go of these shouldn't keep the settings from loading. */
async function retire(): Promise<void> {
  try {
    // Both stores: the engine choices were synced, the DeepL key was kept on this machine
    const [fromSync, fromLocal] = await Promise.all([
      chrome.storage.sync.get([...RETIRED_KEYS]) as Promise<Record<string, string | undefined>>,
      chrome.storage.local.get([...RETIRED_KEYS]) as Promise<Record<string, string | undefined>>,
    ]);
    // Only what is actually there. Settings are read on every scan, and chrome.storage.sync counts every remove
    // against its hourly quota whether or not it removed anything — spent here, it wouldn't be there for a save.
    await Promise.all([
      Object.keys(fromSync).length > 0 ? chrome.storage.sync.remove(Object.keys(fromSync)) : undefined,
      Object.keys(fromLocal).length > 0 ? chrome.storage.local.remove(Object.keys(fromLocal)) : undefined,
    ]);
  } catch {
    /* they'll be asked to go again next time */
  }
}

/** Saves everything, sending the machine-local settings to local storage and the rest to sync. */
export async function saveSettings(settings: Settings): Promise<void> {
  const local: Record<string, unknown> = {};
  const shared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (isLocal(key)) local[key] = value;
    else shared[key] = value;
  }
  await Promise.all([chrome.storage.local.set(local), chrome.storage.sync.set(shared)]);
  // Older builds may still have them in sync; drop that copy only once the local write has landed
  await chrome.storage.sync.remove([...LOCAL_KEYS]);
}

/** Just the pieces the content script needs to talk to the server. */
export async function loadServerAccess(): Promise<{ serverUrl: string; apiKey: string }> {
  const settings = await loadSettings();
  return {
    serverUrl: settings.serverUrl.replace(/\/$/, ""),
    apiKey: usableApiKey(settings),
  };
}

/**
 * Whether this address would put the key on a network in clear. Loopback never leaves the machine, https is
 * encrypted; anything else is a home LAN or worse, and the key is only sent there on purpose.
 */
export function isPlainHttpOverNetwork(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:") return false;
    const host = url.hostname;
    return !(host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost"));
  } catch {
    return false;
  }
}

/**
 * The key to send, which is nothing when it would travel in clear and that hasn't been allowed. The server then
 * refuses the request, which is the honest outcome: better a refusal you can read than a credential on the wire.
 */
export function usableApiKey(settings: Pick<Settings, "serverUrl" | "serverApiKey" | "allowInsecureServer">): string {
  if (!settings.serverApiKey) return "";
  if (isPlainHttpOverNetwork(settings.serverUrl) && !settings.allowInsecureServer) return "";
  return settings.serverApiKey;
}
