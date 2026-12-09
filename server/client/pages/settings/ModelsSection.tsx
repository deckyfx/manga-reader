import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { getSettings } from "../../api";
import { ReadyIcon } from "./ReadyIcon";

type Settings = Awaited<ReturnType<typeof getSettings>>;
type ModelKey = "text_seg" | "bubble" | "ocr" | "translate" | "inpaint";

/** What each model is for, in the order a page goes through them. */
const ROLES: Record<ModelKey, { title: string; does: string }> = {
  text_seg: { title: "Text detector", does: "Finds the lettering on a page, stroke by stroke" },
  bubble: { title: "Bubble detector", does: "Finds speech bubbles and text areas" },
  ocr: { title: "Text reader (OCR)", does: "Reads the Japanese" },
  translate: { title: "Built-in translator", does: "Translates on this machine, when it is the engine chosen" },
  inpaint: { title: "Cleaner (LaMa)", does: "Redraws the art under lettering that neither a flat fill nor a continued shading can clean" },
};

const ENGINE_NAMES: Record<Settings["translation_engine_in_use"], string> = {
  local: "the built-in translator",
  deepl: "DeepL",
  sugoi: "Sugoi",
  llm: "the language model",
};

/**
 * Whether a model that is up is actually used, as the engines are set now. Only the translator can be passed over, by
 * another engine. The cleaner's setting isn't read when a page is cleaned (LaMa still redraws what isn't plain), so
 * saying LaMa goes unused under "flood fill" would be saying the opposite of what happens.
 */
function standby(key: ModelKey, settings: Settings): string | null {
  if (key === "translate" && settings.translation_engine_in_use !== "local") {
    return `Not used: ${ENGINE_NAMES[settings.translation_engine_in_use]} translates (see Translation)`;
  }
  return null;
}

/**
 * Which model each stage of the pipeline loads, whether it is up, whether it is the one in use, and whether it is in
 * memory now: models load on first use and are let go when idle, so a ready one often isn't.
 */
export function ModelsSection() {
  // Models load and are let go as the server works, so what is in memory is asked again while this is on screen
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: getSettings, refetchInterval: 15_000 });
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
        <AlertCircle size={14} /> Failed to load model settings
      </div>
    );
  }

  return (
    <div className="grid max-w-4xl gap-2 text-sm sm:grid-cols-2">
      {(Object.keys(ROLES) as ModelKey[]).map((key) => {
        const model = settings[key];
        const role = ROLES[key];
        const idle = model.enabled && model.ready ? standby(key, settings) : null;
        return (
          <div key={key} className={`rounded-lg bg-gray-800 px-3 py-2 ${idle ? "opacity-70" : ""}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-gray-200">
                {role.title}
                {key === "ocr" && <span className="ml-1.5 font-normal text-gray-400">· {settings.ocr_engine}</span>}
              </span>
              <ReadyIcon ready={model.enabled ? model.ready : "disabled"} />
            </div>
            <div className="mt-0.5 text-xs text-gray-400">{role.does}</div>
            <div className="mt-0.5 truncate font-mono text-xs text-gray-500" title={model.repo}>{model.repo}</div>
            {model.enabled && model.ready && model.loaded !== undefined && (
              <div className="mt-0.5 text-xs text-gray-500">{model.loaded ? "In memory" : "Loads on use"}</div>
            )}
            {idle && <div className="mt-1 text-xs text-amber-300/80">{idle}</div>}
          </div>
        );
      })}
    </div>
  );
}
