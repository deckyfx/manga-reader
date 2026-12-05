import { t } from "elysia";
import { optionalEnum } from "@/lib/schemas";
import { runtimeSettings } from "@/stores/settings-store";
import { DEFAULT_SFX_LEVEL, SFX_LEVELS, type SfxLevel } from "@/shared/sfx-level";

/** How a request says what to do with sound effects. With neither, pages keep their level and new ones get the server's. */
export const SfxRequest = {
  // Not t.UnionEnum: that hands an omitted field over as its first value, which is "off"
  sfx_level: optionalEnum(SFX_LEVELS),
  /** What clients sent before there were levels: yes is the server's level, no is leaving them. */
  clean_sfx: t.Optional(t.Boolean()),
};

/** The level a request asks for, if it asks for one. */
export function requestedSfxLevel(body: { sfx_level?: SfxLevel; clean_sfx?: boolean } | null | undefined): SfxLevel | undefined {
  if (body?.sfx_level) return body.sfx_level;
  if (body?.clean_sfx === undefined) return undefined;
  return body.clean_sfx ? sfxLevelWhenOn() : "off";
}

/** The server's level, or the ordinary one where that is off and somebody asks for sound effects to be cleaned all the same. */
export const sfxLevelWhenOn = (): SfxLevel => (runtimeSettings.sfxLevel === "off" ? DEFAULT_SFX_LEVEL : runtimeSettings.sfxLevel);
