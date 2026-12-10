/**
 * A setting by its name, wherever it lives now: the runtime settings in what the server holds from Settings
 * (runtime-config.ts), the rest in the environment. For the tests that set a mixed list of them and put it back after.
 */
import { heldSetting, holdSetting, isRuntimeSettingName } from "@/runtime-config";

export function readValue(name: string): string | undefined {
  return isRuntimeSettingName(name) ? heldSetting(name) : Bun.env[name];
}

export function writeValue(name: string, value: string | undefined): void {
  if (isRuntimeSettingName(name)) holdSetting(name, value);
  else if (value === undefined) delete Bun.env[name];
  else Bun.env[name] = value;
}
