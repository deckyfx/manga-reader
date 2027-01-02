import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, Download } from "lucide-react";
import { useId } from "react";
import { downloadLlm, getLlmModels, type getSettings } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { downloadSize } from "../../../src/shared/download-size";
import { fieldClass } from "../../lib/styles";
import { ReadyIcon } from "./ReadyIcon";
import { SettingField, useSaveRuntime } from "./SettingField";

type Settings = Awaited<ReturnType<typeof getSettings>>;
type Llm = Settings["llm"];

/**
 * The language model of the "language model" engine: the server's own, picked from its catalogue and downloaded here,
 * or one a server of its own runs, at an address. Choosing the engine doesn't download anything. The model is
 * gigabytes, so it is asked for here, with the size said first.
 */
export function LlmRow({ llm, values, mayChange }: { llm: Llm; values: Settings["values"]; mayChange: boolean }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const labelId = useId();
  const pickId = useId();
  const save = useSaveRuntime();
  // Settled, not succeeded: a request that failed after the server took it may still have started the download
  const downloadM = useMutation({ mutationFn: downloadLlm, onSettled: () => void qc.invalidateQueries({ queryKey: ["settings"] }) });
  const size = downloadSize(llm.download_bytes);
  const missing = !llm.ready && !llm.installing;
  const remote = llm.url !== "";
  const chosen = llm.catalogue.find((model) => model.id === llm.local_model);
  // Only an Ollama says what it has pulled; asked again whenever the saved address changes. Admin only, as the route is.
  const ollamaQ = useQuery({ queryKey: ["llm-models", llm.url], queryFn: getLlmModels, enabled: remote && mayChange, retry: false });
  const ollama = remote ? ollamaQ.data?.ollama ?? null : null;
  const pulled = ollama ? ollamaQ.data?.models ?? [] : [];

  const download = async () => {
    const confirmed = await confirm({
      title: `Download ${size}?`,
      message: `The server fetches llama.cpp and ${chosen?.name ?? "the model"}, and goes on working meanwhile. ${chosen?.description ?? ""}`,
      confirmLabel: "Download",
    });
    if (confirmed) downloadM.mutate();
  };
  const pick = async (id: string) => {
    const next = llm.catalogue.find((model) => model.id === id);
    if (!next) return;
    const confirmed = await confirm({
      title: `Run ${next.name}?`,
      message: next.downloaded
        ? "The model running now is let go, and the next page starts this one."
        : `It isn't downloaded yet (${downloadSize(next.bytes)}): download it below once chosen. Until then the language model can't translate.`,
      confirmLabel: "Choose it",
    });
    if (confirmed) save.mutate({ LLM_LOCAL_MODEL: id });
  };

  /** What there is to say beyond ready or not. Announced politely, since a download ends minutes after it was asked for. */
  const status = llm.installing ? `Downloading… ${llm.progress ?? 0}%`
    : remote ? null
    : llm.ready ? null
    : !llm.supported ? "There is no llama.cpp build for this kind of machine; give the address of a language-model server below."
    : `Not downloaded yet (${size}). Once it is, choose the language model above.`;
  const error = downloadM.error?.message ?? save.error?.message ?? (missing ? llm.error : null);

  return (
    <div className="flex flex-col gap-2 rounded-lg bg-gray-800 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <span id={labelId} className="text-gray-400" title="It goes on from the pages before, with the translations you corrected">
          Language model <span className="font-mono text-xs text-gray-500">{remote ? `${llm.url}${llm.model ? `, ${llm.model}` : ""}` : chosen?.name}</span>
        </span>
        {missing && !remote && llm.supported && mayChange ? (
          <button
            type="button"
            onClick={() => void download()}
            disabled={downloadM.isPending}
            className="flex shrink-0 items-center gap-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
          >
            <Download size={14} /> Download
          </button>
        ) : (
          !llm.installing && <ReadyIcon ready={llm.ready} />
        )}
      </div>
      {!remote && (
        <div className="flex flex-col gap-1">
          <label htmlFor={pickId} className="text-xs text-gray-500">On this machine</label>
          <select
            id={pickId}
            value={llm.local_model}
            onChange={(e) => void pick(e.target.value)}
            disabled={!mayChange || save.isPending || llm.installing}
            className={fieldClass}
          >
            {llm.catalogue.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name} · {downloadSize(model.bytes)} · {model.downloaded ? "downloaded" : "not downloaded"}
              </option>
            ))}
          </select>
          {chosen && <span className="text-xs text-gray-500">{chosen.description} {chosen.licence}.</span>}
        </div>
      )}
      {llm.device && !remote && (
        <p className="flex items-center gap-1.5 text-xs text-gray-500">
          <Cpu size={13} />
          {llm.device.gpu
            ? `Last start ran on ${llm.device.gpu}${llm.device.offloaded ? `, ${llm.device.offloaded} layers on the GPU` : ""}`
            : llm.device.offloaded
              ? `Last start ran on the processor: ${llm.device.offloaded} layers on the GPU`
              : "Last start ran on the processor: llama.cpp listed no GPU"}
        </p>
      )}
      {llm.installing && (
        // Drawn by hand: Tailwind's reset takes the browser's own look away, and each engine names the filled part differently
        <progress
          aria-labelledby={labelId}
          max={100}
          value={llm.progress ?? 0}
          className="block h-1.5 w-full appearance-none overflow-clip rounded-full bg-gray-700 [&::-moz-progress-bar]:bg-indigo-500 [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:bg-indigo-500"
        />
      )}
      <p role="status" className={status ? "text-xs text-gray-500" : "sr-only"}>{status ?? "The language model is ready."}</p>
      {error && <p className="text-xs text-red-400">{error}</p>}
      <details className="rounded-lg bg-gray-900/40 px-2 py-1.5" open={remote}>
        <summary className="cursor-pointer text-xs text-gray-400">A language-model server of its own instead</summary>
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-xs text-gray-500">
            Any OpenAI-compatible address (Ollama's is http://127.0.0.1:11434/v1). Given one, nothing is downloaded or run
            here. What a page says is sent there, and free hosted services often keep it.
          </p>
          <SettingField name="LLM_URL" label="Address, up to /v1" value={values.LLM_URL!} mayChange={mayChange} placeholder="http://127.0.0.1:11434/v1" test="llm" />
          <SettingField
            name="LLM_MODEL"
            label="Model to ask for"
            description={ollama ? "Ollama needs one: a name ollama list shows on that machine" : "Most servers need it; one with a single model doesn't"}
            value={values.LLM_MODEL!}
            mayChange={mayChange}
            suggestions={pulled.map((model) => ({ value: model.name, label: modelFacts(model) }))}
          />
          {ollama && (
            <p role="status" className="px-1 text-xs text-gray-500">
              {ollamaQ.data?.error
                ?? (pulled.length === 0
                  ? `Ollama ${ollama.version}, with no models pulled yet: pull one on that machine (ollama pull <name>), then name it above.`
                  : `Ollama ${ollama.version}, with ${pulled.length === 1 ? "one model" : `${pulled.length} models`} pulled, offered as the model is typed. Test says the context window it gets.`)}
            </p>
          )}
          <SettingField name="LLM_API_KEY" label="API key" value={values.LLM_API_KEY!} mayChange={mayChange} />
        </div>
      </details>
    </div>
  );
}

/** What Ollama says about a model it has pulled, for the list the model field offers: `8.2B · Q4_K_M · 5.2 GB`. */
function modelFacts(model: { size: number | null; parameter_size: string | null; quantization: string | null }): string {
  return [model.parameter_size, model.quantization, model.size === null ? null : downloadSize(model.size)].filter((part) => part !== null).join(" · ");
}
