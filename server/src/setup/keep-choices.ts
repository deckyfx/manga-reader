/**
 * `--setup`'s runtime answers, kept in Settings straight away: that run stops once it has asked, so there is no boot to
 * hand them to. The database is opened and migrated here, as a start would, and they are saved through the path
 * Settings uses (`saveRuntimeSettings`), checked and sealed the same way.
 */
import type { SettingChanges } from "@/runtime-config";

export async function keepSetupChoices(choices: SettingChanges): Promise<void> {
  if (Object.keys(choices).length === 0) return;
  const { MigrationManager } = await import("@/db/migration-manager");
  await MigrationManager.init();
  const { loadRuntimeSettings, saveRuntimeSettings } = await import("@/stores/settings-store");
  await loadRuntimeSettings();
  await saveRuntimeSettings(choices);
  console.log("The reader, translator and models chosen are saved in Settings, where an admin can change them.");
}
