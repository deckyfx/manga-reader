import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { Link } from "react-router";
import { getSettings, patchEngine } from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { fieldClass } from "../../lib/styles";
import { LlmRow } from "./LlmRow";
import { SettingField } from "./SettingField";

type Settings = Awaited<ReturnType<typeof getSettings>>;
type EngineState = Settings["translation_engines"][number];
type Engine = EngineState["value"];

/** What each engine is called. */
const ENGINE_NAMES: Record<Engine, string> = {
  auto: "auto — the best one set up",
  sugoi: "Sugoi",
  deepl: "DeepL",
  local: "built-in model",
  llm: "language model",
};

/** What an engine that isn't set up needs, in a word or two, for its status. */
const NEEDS: Partial<Record<Engine, string>> = { deepl: "needs a key", sugoi: "needs an address", llm: "not set up", local: "not ready" };

/**
 * What an engine is told beside the texts. The glossaries, the series' notes and the dictionary's notes go to the
 * language model only (shared/engine-reference.ts); DeepL still gets the page's surrounding lines.
 */
const REFERENCE: Record<Exclude<Engine, "auto">, string> = {
  deepl: "Uses no glossary, series notes or dictionary notes: only the language model does. It gets the page's surrounding lines as context",
  sugoi: "Uses no glossary, series notes or dictionary notes: only the language model does",
  local: "Uses no glossary, series notes or dictionary notes: only the language model does",
  llm: "Told the glossary, the series' notes and the dictionary's notes with every page",
};

/** The engines `auto` picks among, in the order it tries them. Never the language model: only choosing it starts it. */
const AUTO_ORDER = ["sugoi", "deepl", "local"] as const;

/**
 * Which engine translates, and only that engine's setup. Every engine can be chosen, set up or not: one that isn't is
 * shown as needing it, and the server refuses to translate with it (saying what it needs) rather than using another.
 * A key or address stays saved when another engine is chosen.
 */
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
  const engineM = useMutation({ mutationFn: patchEngine, onSuccess: () => void qc.invalidateQueries({ queryKey: ["settings"] }) });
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
        <AlertCircle size={14} /> Failed to load translation settings
      </div>
    );
  }

  const chosen = settings.preferred_translation_engine as Engine;
  const stateOf = (engine: Engine): EngineState | undefined => settings.translation_engines.find((each) => each.value === engine);
  const chosenState = stateOf(chosen);
  const needsSetup = chosen !== "auto" && chosenState !== undefined && !chosenState.available;

  return (
    <div className="flex max-w-2xl flex-col gap-2 text-sm">
      <div className="flex items-center justify-between gap-3 rounded-lg bg-gray-800 px-3 py-2">
        <span className="text-gray-400">Engine</span>
        <select
          value={chosen}
          onChange={(e) => engineM.mutate(e.target.value)}
          disabled={engineM.isPending || !mayChange}
          aria-label="Translation engine"
          className={fieldClass}
        >
          {settings.translation_engines.map((engine) => (
            <option key={engine.value} value={engine.value}>
              {ENGINE_NAMES[engine.value]}{engine.value !== "auto" && !engine.available ? ` (${NEEDS[engine.value] ?? "not set up"})` : ""}
            </option>
          ))}
        </select>
      </div>
      {needsSetup ? (
        <p className="flex items-start gap-2 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
          <AlertTriangle size={14} className="mt-px shrink-0" aria-hidden />
          <span>
            {ENGINE_NAMES[chosen]} {NEEDS[chosen] ?? "isn't set up"}: {chosenState.detail}. Until it is, translations are refused
            with that reason rather than made by another engine.
          </span>
        </p>
      ) : (
        chosenState?.detail && <p className="-mt-1 px-3 text-xs text-gray-500">{chosenState.detail}</p>
      )}

      {chosen === "auto" ? (
        <ul className="flex flex-col gap-1.5" aria-label="The engines auto chooses from, in order">
          {AUTO_ORDER.map((engine) => (
            <AutoEngine key={engine} engine={engine} state={stateOf(engine)} settings={settings} mayChange={mayChange} />
          ))}
        </ul>
      ) : (
        <>
          {/* Keyed by the engine, so a draft typed in one engine's field never carries into another's in the same place */}
          <EngineSetup key={chosen} engine={chosen} settings={settings} mayChange={mayChange} />
          <p className="px-3 text-xs text-gray-500">{REFERENCE[chosen]}</p>
        </>
      )}

      {!mayChange && <p className="text-xs text-gray-500">Only an admin can change which engine this server uses.</p>}
      {engineM.error && <p className="text-sm text-red-400">{engineM.error.message}</p>}
    </div>
  );
}

/** What one engine needs set up: only that, for the engine chosen, or for one `auto` lists. */
function EngineSetup({ engine, settings, mayChange }: { engine: Exclude<Engine, "auto">; settings: Settings; mayChange: boolean }) {
  const values = settings.values;
  switch (engine) {
    case "deepl":
      return (
        <SettingField
          name="DEEPL_API_KEY"
          label="DeepL API key"
          description="A free key ends with :fx. Test asks DeepL how much of it is used, which spends nothing"
          value={values.DEEPL_API_KEY!}
          mayChange={mayChange}
          test="deepl"
        />
      );
    case "sugoi":
      return (
        <>
          <SettingField
            name="SUGOI_URL"
            label="Sugoi server"
            description="A Sugoi translation server of your own (tools/sugoi/ sets one up)"
            value={values.SUGOI_URL!}
            mayChange={mayChange}
            placeholder="http://127.0.0.1:14366"
            test="sugoi"
          />
          <SettingField name="SUGOI_TIMEOUT_MS" type="number" label="One request, at most (ms)" value={values.SUGOI_TIMEOUT_MS!} mayChange={mayChange} />
        </>
      );
    case "llm":
      return (
        <>
          <LlmRow llm={settings.llm} values={values} mayChange={mayChange} />
          <SettingField name="LLM_TIMEOUT_MS" type="number" label="One page, at most (ms)" description="Without a GPU it can need minutes" value={values.LLM_TIMEOUT_MS!} mayChange={mayChange} />
          <SettingField name="LLM_IDLE_MINUTES" type="number" label="Stays in memory idle (minutes)" value={values.LLM_IDLE_MINUTES!} mayChange={mayChange} />
        </>
      );
    case "local":
      return (
        <p className="rounded-lg bg-gray-800 px-3 py-2 text-xs text-gray-400">
          The built-in model runs on this machine and needs nothing set up here; it is switched on and downloaded in{" "}
          <Link to="/settings/models" className="text-indigo-300 hover:text-indigo-200">Models</Link>.
        </p>
      );
  }
}

/** One engine `auto` may use: whether it is set up, and its setup on request. */
function AutoEngine({ engine, state, settings, mayChange }: {
  engine: (typeof AUTO_ORDER)[number];
  state: EngineState | undefined;
  settings: Settings;
  mayChange: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ready = state?.available ?? false;
  return (
    <li className="flex flex-col gap-2 rounded-lg bg-gray-800/60 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <span className="flex flex-col">
          <span className="flex items-center gap-1.5 text-gray-300">
            {ready ? <CheckCircle2 size={13} className="text-emerald-400" aria-hidden /> : <AlertTriangle size={13} className="text-amber-300" aria-hidden />}
            {ENGINE_NAMES[engine]}
            <span className={`text-xs ${ready ? "text-emerald-400" : "text-amber-300"}`}>{ready ? "ready" : NEEDS[engine] ?? "not set up"}</span>
          </span>
          {state?.detail && <span className="text-xs text-gray-500">{state.detail}</span>}
          <span className="text-xs text-gray-500">{REFERENCE[engine]}</span>
        </span>
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex shrink-0 items-center gap-1 rounded-lg border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-700"
        >
          {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />} Set up
        </button>
      </div>
      {open && <EngineSetup engine={engine} settings={settings} mayChange={mayChange} />}
    </li>
  );
}
