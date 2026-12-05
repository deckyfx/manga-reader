import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useId } from "react";
import { downloadLlm, type getSettings } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { bytes } from "../../lib/format";
import { ReadyIcon } from "./ReadyIcon";

type Llm = Awaited<ReturnType<typeof getSettings>>["llm"];

/**
 * The language model of the "language model" engine: whether it is there, and for the server's own, the way to have it.
 * Choosing the engine doesn't download it. It is gigabytes, so it is asked for here, with the size said first.
 */
export function LlmRow({ llm, mayChange }: { llm: Llm; mayChange: boolean }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const labelId = useId();
  // Settled, not succeeded: a request that failed after the server took it may still have started the download
  const downloadM = useMutation({ mutationFn: downloadLlm, onSettled: () => void qc.invalidateQueries({ queryKey: ["settings"] }) });
  const size = bytes(llm.download_bytes);
  const missing = !llm.ready && !llm.installing;

  const download = async () => {
    const confirmed = await confirm({
      title: `Download ${size}?`,
      message: "The server fetches llama.cpp and the Index-Translate model, and goes on working meanwhile. Translating with it then takes about 7 GB of memory while it works.",
      confirmLabel: "Download",
    });
    if (confirmed) downloadM.mutate();
  };

  /** What there is to say beyond ready or not. Announced politely, since a download ends minutes after it was asked for. */
  const status = llm.installing ? `Downloading… ${llm.progress ?? 0}%`
    : llm.ready ? null
    : !llm.supported ? "There is no build for this kind of machine; set LLM_URL to use one running elsewhere."
    : `Not downloaded yet (${size}). Once it is, choose it above.`;
  const error = downloadM.error?.message ?? (missing ? llm.error : null);

  return (
    <div className="rounded-lg bg-gray-800 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <span id={labelId} className="text-gray-400" title="Runs on this machine, or at LLM_URL. It goes on from the pages before, with the translations you corrected">
          Language model <span className="font-mono text-xs text-gray-500">{llm.url || llm.model}</span>
        </span>
        {missing && llm.supported && mayChange ? (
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
      {llm.installing && (
        // Drawn by hand: Tailwind's reset takes the browser's own look away, and each engine names the filled part differently
        <progress
          aria-labelledby={labelId}
          max={100}
          value={llm.progress ?? 0}
          className="mt-2 block h-1.5 w-full appearance-none overflow-clip rounded-full bg-gray-700 [&::-moz-progress-bar]:bg-indigo-500 [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:bg-indigo-500"
        />
      )}
      <p role="status" className={status ? "mt-1 text-xs text-gray-500" : "sr-only"}>{status ?? "The language model is ready."}</p>
      {error && <p className="mt-1 text-xs text-red-400">{error}</p>}
    </div>
  );
}
