import { useQuery } from "@tanstack/react-query";
import { SFX_LEVEL_LABELS, SFX_LEVELS, type SfxLevel } from "../../src/shared/sfx-level";
import { getSettings } from "../api";
import { fieldClass } from "../lib/styles";

/** Which sound effects a run cleans. Empty, the usual choice, leaves it to the server and to pages that have a level. */
export function SfxLevelSelect({ value, onChange, disabled = false, className = "" }: {
  value: SfxLevel | "";
  onChange: (value: SfxLevel | "") => void;
  disabled?: boolean;
  className?: string;
}) {
  const usual = useQuery({ queryKey: ["settings"], queryFn: getSettings }).data?.sfx_level;
  return (
    <label className={`flex items-center gap-2 ${className}`}>
      Sound effects
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as SfxLevel | "")}
        disabled={disabled}
        title={value ? SFX_LEVEL_LABELS[value].hint : `What the server is set to${usual ? `: ${SFX_LEVEL_LABELS[usual].hint.toLowerCase()}` : ""}. Pages cleaned before keep their level`}
        className={fieldClass}
      >
        <option value="">Usual{usual ? ` (${SFX_LEVEL_LABELS[usual].label.toLowerCase()})` : ""}</option>
        {SFX_LEVELS.map((level) => <option key={level} value={level} title={SFX_LEVEL_LABELS[level].hint}>{SFX_LEVEL_LABELS[level].label}</option>)}
      </select>
    </label>
  );
}
