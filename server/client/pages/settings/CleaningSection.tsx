import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { getSettings, patchSfxLevel } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { fieldClass } from "../../lib/styles";
import { SFX_LEVEL_LABELS, SFX_LEVELS, type SfxLevel } from "../../../src/shared/sfx-level";
import { ReadyIcon } from "./ReadyIcon";

/**
 * How text is cleaned off a page: by whichever method fits each area (nothing to choose), and how many sound effects
 * go with it. The level is the server's, for runs and pages that don't say; an admin changes it.
 */
export function CleaningSection() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const mayChange = can("admin");
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: getSettings });
  const sfxM = useMutation({ mutationFn: patchSfxLevel, onSuccess: () => void qc.invalidateQueries({ queryKey: ["settings"] }) });
  const settings = settingsQ.data;

  if (settingsQ.isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500">
        <Loader2 size={14} className="animate-spin" /> Loading…
      </div>
    );
  }
  if (settingsQ.isError || !settings) {
    return (
      <div className="flex items-center gap-2 text-sm text-red-400">
        <AlertCircle size={14} /> Failed to load the cleaning settings
      </div>
    );
  }

  return (
    <div className="flex max-w-2xl flex-col gap-2 text-sm">
      {/* Nothing to choose: each text area is cleaned by whichever method fits it (services/inpaint-service.ts) */}
      <div className="flex items-center justify-between gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="flex flex-col text-gray-400">
          <span>
            Cleaning <span className="ml-1 rounded bg-gray-700 px-1.5 py-0.5 text-xs text-gray-300">automatic</span>
          </span>
          <span className="text-xs text-gray-500">
            Each text area by what is behind it: filled flat on a plain background, the shading continued on a smooth
            one, and redrawn by LaMa ({settings.inpaint.repo}) where it is art
          </span>
        </span>
        <ReadyIcon ready={settings.inpaint.enabled ? settings.inpaint.ready : "disabled"} />
      </div>
      <div className="flex items-center justify-between gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="flex flex-col text-gray-400">
          Sound effects to clean
          <span className="text-xs text-gray-500">{SFX_LEVEL_LABELS[settings.sfx_level].hint}</span>
        </span>
        <select
          value={settings.sfx_level}
          onChange={(e) => sfxM.mutate(e.target.value as SfxLevel)}
          disabled={sfxM.isPending || !mayChange}
          aria-label="Sound effects to clean"
          className={fieldClass}
        >
          {SFX_LEVELS.map((level) => <option key={level} value={level}>{SFX_LEVEL_LABELS[level].label}</option>)}
        </select>
      </div>
      {!mayChange && <p className="text-xs text-gray-500">Only an admin can change how much is cleaned.</p>}
      {sfxM.error && <p className="text-sm text-red-400">{sfxM.error.message}</p>}
    </div>
  );
}
