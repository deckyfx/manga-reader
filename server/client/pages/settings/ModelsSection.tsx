import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2, Trash2 } from "lucide-react";
import { getSettings, removeOcrFiles } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { useConfirm } from "../../components/ConfirmDialog";
import { Toggle } from "../../components/Toggle";
import { downloadSize } from "../../../src/shared/download-size";
import { ReadyIcon } from "./ReadyIcon";
import { SettingField, useSaveRuntime } from "./SettingField";

type Settings = Awaited<ReturnType<typeof getSettings>>;
type ModelKey = "text_seg" | "bubble" | "ocr" | "translate" | "inpaint";

/** The setting that switches each model on. */
const SWITCHES: Record<ModelKey | "dictionary", string> = {
  ocr: "OCR_MODEL_ENABLED",
  translate: "TRANSLATE_MODEL_ENABLED",
  text_seg: "TEXT_SEG_MODEL_ENABLED",
  inpaint: "INPAINT_MODEL_ENABLED",
  bubble: "BUBBLE_MODEL_ENABLED",
  dictionary: "DICT_MODEL_ENABLED",
};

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

/** What a model is doing about its files, under its card: downloading, readying, or why it couldn't be made ready. */
function Activity({ part }: { part: Settings["parts"][string] | undefined }) {
  if (!part) return null;
  if (part.busy === "downloading") {
    return (
      <div className="mt-1">
        <div className="text-xs text-gray-400">Downloading… {part.progress ?? 0}%</div>
        <progress
          max={100}
          value={part.progress ?? 0}
          aria-label="Download progress"
          className="mt-1 block h-1.5 w-full appearance-none overflow-clip rounded-full bg-gray-700 [&::-moz-progress-bar]:bg-indigo-500 [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:bg-indigo-500"
        />
      </div>
    );
  }
  if (part.busy === "readying") return <div className="mt-1 text-xs text-gray-400">Checking its files…</div>;
  return part.error ? <div className="mt-1 text-xs text-red-400">{part.error}</div> : null;
}

type OcrEngine = Settings["ocr_engines"][number];

/** Removes a reader's files, once asked whether to, and puts the settings the server answers with in place. */
function useRemoveOcrFiles() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const remove = useMutation({
    mutationFn: removeOcrFiles,
    onSuccess: (settings) => {
      qc.setQueryData(["settings"], settings);
      return qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });
  const ask = async (engine: OcrEngine) => {
    const confirmed = await confirm({
      title: `Remove ${engine.name}'s files?`,
      message: `${downloadSize(engine.bytes_on_disk)} of disk is freed. Choosing ${engine.name} again downloads it again (${downloadSize(engine.bytes)}).`,
      confirmLabel: "Remove files",
      danger: true,
    });
    if (confirmed) remove.mutate(engine.id);
  };
  return { ask, remove };
}

/**
 * The OCR readers there are: what each is, its size, whether it is downloaded (and what it takes on disk), and which
 * one reads now. Choosing one whose files aren't here downloads them; the reader before goes on reading until the new
 * one can take over. An admin can remove the files of a reader that isn't chosen.
 */
function OcrPicker({ settings, mayChange }: { settings: Settings; mayChange: boolean }) {
  const confirm = useConfirm();
  const save = useSaveRuntime();
  const { ask: askRemove, remove } = useRemoveOcrFiles();
  const choose = async (id: string) => {
    const engine = settings.ocr_engines.find((e) => e.id === id);
    if (!engine || id === settings.ocr_engine) return;
    const confirmed = await confirm({
      title: `Read with ${engine.name}?`,
      message: engine.downloaded
        ? "It takes over from the next crop: a page being read now has its remaining crops read by it."
        : `${downloadSize(engine.bytes)} to download first. ${settings.ocr_engine_serving
          ? `${settings.ocr_engines.find((e) => e.id === settings.ocr_engine_serving)?.name ?? settings.ocr_engine_serving} goes on reading until it is in.`
          : "Until it is in, there is no reader: OCR waits for it."}`,
      confirmLabel: engine.downloaded ? "Switch" : "Download and switch",
    });
    if (confirmed) save.mutate({ OCR_ENGINE: id });
  };
  return (
    <fieldset className="mt-2 flex flex-col gap-1" disabled={!mayChange || save.isPending}>
      <legend className="sr-only">OCR reader</legend>
      {settings.ocr_engines.map((engine) => (
        <div key={engine.id} className="flex items-start justify-between gap-2">
          <label className="flex items-start gap-2 text-xs text-gray-300">
            <input
              type="radio"
              name="ocr-engine"
              value={engine.id}
              checked={settings.ocr_engine === engine.id}
              onChange={() => void choose(engine.id)}
              className="mt-0.5 accent-indigo-500"
            />
            <span className="flex flex-col">
              <span>
                {engine.name}
                <span className="ml-1.5 text-gray-500">
                  · {downloadSize(engine.bytes)} ·{" "}
                  {engine.downloaded ? `downloaded (${downloadSize(engine.bytes_on_disk)} on disk)` : engine.bytes_on_disk > 0 ? `partly downloaded (${downloadSize(engine.bytes_on_disk)} on disk)` : "not downloaded"}
                </span>
                {settings.ocr_engine_serving === engine.id && <span className="ml-1.5 text-emerald-400/80">reading now</span>}
              </span>
              <span className="text-gray-500">{engine.hint}</span>
            </span>
          </label>
          {mayChange && engine.bytes_on_disk > 0 && engine.id !== settings.ocr_engine && (
            <button
              type="button"
              onClick={() => void askRemove(engine)}
              disabled={remove.isPending || !!engine.removal_blocked}
              title={engine.removal_blocked ?? `Remove ${engine.name}'s files from the server`}
              className="flex shrink-0 items-center gap-1 rounded-md border border-gray-700 px-2 py-0.5 text-xs text-gray-300 transition-colors hover:border-red-500/60 hover:text-red-300 disabled:opacity-50"
            >
              <Trash2 size={12} aria-hidden /> Remove files
            </button>
          )}
        </div>
      ))}
      {save.error && <span className="text-xs text-red-400">{save.error.message}</span>}
      {remove.error && <span className="text-xs text-red-400" role="alert">{remove.error.message}</span>}
    </fieldset>
  );
}

/**
 * Which model each stage of the pipeline loads, whether it is up, whether it is the one in use, and whether it is in
 * memory now: models load on first use and are let go when idle, so a ready one often isn't. An admin switches each on
 * (downloading it if it must) or off (letting it go), and chooses the OCR reader.
 */
export function ModelsSection() {
  const { can } = useAuth();
  const mayChange = can("admin");
  const confirm = useConfirm();
  const save = useSaveRuntime();
  // Models load and are let go as the server works, so what is in memory is asked again while this is on screen; a
  // download is followed more closely
  const settingsQ = useQuery({
    queryKey: ["settings"],
    queryFn: getSettings,
    refetchInterval: (query) => (Object.values(query.state.data?.parts ?? {}).some((part) => part.busy) ? 2000 : 15_000),
  });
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

  const flip = async (key: ModelKey | "dictionary", title: string, on: boolean) => {
    if (!on) {
      const confirmed = await confirm({
        title: `Switch ${title.toLowerCase()} off?`,
        message: "It is let go once nothing uses it, and what needs it stops working until it is switched on again. Its files stay.",
        confirmLabel: "Switch off",
      });
      if (!confirmed) return;
    }
    save.mutate({ [SWITCHES[key]]: on ? "true" : "false" });
  };

  return (
    <div className="flex max-w-4xl flex-col gap-2 text-sm">
      <div className="grid gap-2 sm:grid-cols-2">
        {(Object.keys(ROLES) as ModelKey[]).map((key) => {
          const model = settings[key];
          const role = ROLES[key];
          const part = settings.parts[key];
          const idle = model.enabled && model.ready ? standby(key, settings) : null;
          return (
            <div key={key} className={`rounded-lg bg-gray-800 px-3 py-2 ${idle ? "opacity-70" : ""}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-gray-200">
                  {role.title}
                  {key === "ocr" && <span className="ml-1.5 font-normal text-gray-400">· {settings.ocr_engine}</span>}
                </span>
                <span className="flex items-center gap-2">
                  <ReadyIcon ready={model.enabled ? model.ready : "disabled"} />
                  {mayChange && (
                    <Toggle size="sm" checked={model.enabled} onChange={(on) => void flip(key, role.title, on)} disabled={save.isPending || !!part?.busy}>
                      <span className="sr-only">{role.title}</span>
                    </Toggle>
                  )}
                </span>
              </div>
              <div className="mt-0.5 text-xs text-gray-400">{role.does}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-gray-500" title={model.repo}>{model.repo}</div>
              {model.enabled && model.ready && model.loaded !== undefined && (
                <div className="mt-0.5 text-xs text-gray-500">{model.loaded ? "In memory" : "Loads on use"}</div>
              )}
              {idle && <div className="mt-1 text-xs text-amber-300/80">{idle}</div>}
              <Activity part={part} />
              {key === "ocr" && <OcrPicker settings={settings} mayChange={mayChange} />}
            </div>
          );
        })}
        <div className="rounded-lg bg-gray-800 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-gray-200">Dictionary</span>
            <span className="flex items-center gap-2">
              <ReadyIcon ready={settings.parts.dictionary?.enabled ? settings.dictionary_notes.available : "disabled"} />
              {mayChange && (
                <Toggle size="sm" checked={!!settings.parts.dictionary?.enabled} onChange={(on) => void flip("dictionary", "The dictionary", on)} disabled={save.isPending || !!settings.parts.dictionary?.busy}>
                  <span className="sr-only">Dictionary</span>
                </Toggle>
              )}
            </span>
          </div>
          <div className="mt-0.5 text-xs text-gray-400">Word lookups, and notes on slang for the language model (Jitendex, kuromoji)</div>
          <Activity part={settings.parts.dictionary} />
        </div>
      </div>
      <SettingField
        name="MODEL_IDLE_MINUTES"
        type="number"
        label="Minutes a model stays in memory with nothing to do"
        description="0 keeps each one once it is loaded"
        value={settings.values.MODEL_IDLE_MINUTES!}
        mayChange={mayChange}
      />
      {save.error && <p className="text-xs text-red-400">{save.error.message}</p>}
      {!mayChange && <p className="text-xs text-gray-500">Only an admin can switch models on and off.</p>}
    </div>
  );
}
