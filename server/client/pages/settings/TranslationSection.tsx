import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, BookA, Loader2 } from "lucide-react";
import { Link } from "react-router";
import { getSettings, patchDictionaryNotes, patchEngine, patchSfxLevel } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { fieldClass } from "../../lib/styles";
import { SFX_LEVEL_LABELS, SFX_LEVELS, type SfxLevel } from "../../../src/shared/sfx-level";
import { NOTE_CATEGORIES, NOTE_CATEGORY_LABELS } from "../../../src/shared/dictionary-notes";
import { Toggle } from "../../components/Toggle";
import { LlmRow } from "./LlmRow";
import { ReadyIcon } from "./ReadyIcon";
import { SettingField } from "./SettingField";

/** What each engine is called in the picker. */
const ENGINE_NAMES: Record<string, string> = {
  auto: "auto — the best one set up",
  sugoi: "Sugoi",
  deepl: "DeepL",
  local: "built-in model",
  llm: "language model",
};

/**
 * Which engine translates, and which one cleans text off the page. Chosen here rather than by whoever asks for a
 * translation: one server, one answer, and every client gets the same one.
 */
type Settings = Awaited<ReturnType<typeof getSettings>>;

export function TranslationSection() {
  const qc = useQueryClient();
  // The engine is the whole server's, and it is remembered: an admin chooses it. Everyone else can see what it is.
  const { can } = useAuth();
  const mayChange = can("admin");
  const settingsQ = useQuery({
    queryKey: ["settings"],
    queryFn: getSettings,
    // Only while there is a download to follow
    refetchInterval: (query) => (query.state.data?.llm.installing ? 2000 : false),
  });
  const settings = settingsQ.data;
  const invalidate = () => void qc.invalidateQueries({ queryKey: ["settings"] });
  const translationM = useMutation({ mutationFn: patchEngine, onSuccess: invalidate });
  const sfxM = useMutation({ mutationFn: patchSfxLevel, onSuccess: invalidate });
  // Each toggle sends the whole list it sees, so the next one must see this one's: the answer goes into the settings at
  // once, and the controls stay disabled (the mutation pending) until they have been read again
  const notesM = useMutation({
    mutationFn: patchDictionaryNotes,
    onSuccess: (notes) => {
      qc.setQueryData<Settings>(["settings"], (old) => old && { ...old, dictionary_notes: notes });
      return qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });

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
        <AlertCircle size={14} /> Failed to load translation settings
      </div>
    );
  }

  /**
   * Every engine is listed, with what it needs when it can't be chosen yet: the server says which can and why not, so
   * the picker and the translation agree. The one chosen stays choosable, so the list never hides the setting.
   */
  const engines = settings.translation_engines.map((engine) => ({
    value: engine.value,
    label: engine.available ? ENGINE_NAMES[engine.value] ?? engine.value : `${ENGINE_NAMES[engine.value] ?? engine.value} — ${engine.detail}`,
    ready: engine.available || engine.value === settings.preferred_translation_engine,
  }));
  const chosenDetail = settings.translation_engines.find((engine) => engine.value === settings.preferred_translation_engine)?.detail;
  const values = settings.values;
  const saving = translationM.isPending || sfxM.isPending || notesM.isPending || !mayChange;
  const notes = settings.dictionary_notes;
  const error = translationM.error ?? sfxM.error ?? notesM.error;

  return (
    <div className="flex max-w-2xl flex-col gap-2 text-sm">
      <div className="flex items-center justify-between gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="text-gray-400">Engine</span>
        <select
          value={settings.preferred_translation_engine}
          onChange={(e) => translationM.mutate(e.target.value)}
          disabled={saving}
          className={fieldClass}
        >
          {engines.map((engine) => (
            <option key={engine.value} value={engine.value} disabled={!engine.ready}>{engine.label}</option>
          ))}
        </select>
      </div>
      {chosenDetail && <p className="-mt-1 px-3 text-xs text-gray-500">{chosenDetail}</p>}
      <SettingField
        name="DEEPL_API_KEY"
        label="DeepL API key"
        description="A free key ends with :fx. Test asks DeepL how much of it is used, which spends nothing"
        value={values.DEEPL_API_KEY!}
        mayChange={mayChange}
        test="deepl"
      />
      <SettingField
        name="SUGOI_URL"
        label="Sugoi server"
        description="A Sugoi translation server of your own (tools/sugoi/ sets one up)"
        value={values.SUGOI_URL!}
        mayChange={mayChange}
        placeholder="http://127.0.0.1:14366"
        test="sugoi"
      />
      <LlmRow llm={settings.llm} values={values} mayChange={mayChange} />
      <details className="rounded-lg bg-gray-800/60 px-3 py-2">
        <summary className="cursor-pointer text-gray-400">Time limits</summary>
        <div className="mt-2 flex flex-col gap-2">
          <SettingField name="SUGOI_TIMEOUT_MS" type="number" label="Sugoi: one request, at most (ms)" value={values.SUGOI_TIMEOUT_MS!} mayChange={mayChange} />
          <SettingField name="LLM_TIMEOUT_MS" type="number" label="Language model: one page, at most (ms)" description="Without a GPU it can need minutes" value={values.LLM_TIMEOUT_MS!} mayChange={mayChange} />
          <SettingField name="LLM_IDLE_MINUTES" type="number" label="Language model: stays in memory idle (minutes)" value={values.LLM_IDLE_MINUTES!} mayChange={mayChange} />
        </div>
      </details>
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
          disabled={saving}
          aria-label="Sound effects to clean"
          className={fieldClass}
        >
          {SFX_LEVELS.map((level) => <option key={level} value={level}>{SFX_LEVEL_LABELS[level].label}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-2 rounded-lg bg-gray-800 px-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <span className="flex flex-col text-gray-400">
            Dictionary notes
            <span className="text-xs text-gray-500">
              {notes.available
                ? "The language model is told what the dictionary says about a page's slang, crude and Internet words (not DeepL, which reads them worse)"
                : "The dictionary isn't loaded, so pages go without notes"}
            </span>
          </span>
          <Toggle checked={notes.enabled} onChange={(enabled) => notesM.mutate({ enabled })} disabled={saving}>
            <span className="sr-only">Dictionary notes</span>
          </Toggle>
        </div>
        {notes.enabled && (
          // One category a line, with what it covers under its name: side by side, they wrapped into a ragged block
          <ul className="flex flex-col gap-1.5">
            {NOTE_CATEGORIES.map((category) => (
              <li key={category}>
                <Toggle
                  size="sm"
                  checked={notes.categories.includes(category)}
                  onChange={(on) =>
                    notesM.mutate({ categories: on ? [...notes.categories, category] : notes.categories.filter((c) => c !== category) })
                  }
                  disabled={saving}
                  className="items-start text-sm text-gray-300"
                >
                  <span className="flex flex-col">
                    {NOTE_CATEGORY_LABELS[category].label}
                    <span className="text-xs text-gray-500">{NOTE_CATEGORY_LABELS[category].hint}</span>
                  </span>
                </Toggle>
              </li>
            ))}
          </ul>
        )}
        <Link to="/settings/glossary" className="flex items-center gap-1.5 self-start text-xs text-indigo-300 hover:text-indigo-200">
          <BookA size={13} /> Your own terms: Glossary
        </Link>
      </div>
      {!mayChange && <p className="text-xs text-gray-500">Only an admin can change which engine this server uses.</p>}
      {error && <p className="text-sm text-red-400">{error.message}</p>}
    </div>
  );
}
