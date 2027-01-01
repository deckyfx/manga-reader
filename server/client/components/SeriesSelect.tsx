import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus } from "lucide-react";
import { createSeries, listSeries } from "../api";

/**
 * Chooses the series a workspace is translated for, or none; a series that doesn't exist yet can be made here by its
 * title. Its notes, characters and glossary are what the pages are then translated with.
 */
export function SeriesSelect({
  value,
  onChange,
  disabled = false,
  id,
  onMaking,
}: {
  value: number | null;
  onChange: (seriesId: number | null) => void;
  disabled?: boolean;
  /** For a label's `htmlFor`. */
  id?: string;
  /** Told while a new series is being named or made, so what depends on the choice can wait for it. */
  onMaking?: (making: boolean) => void;
}) {
  const qc = useQueryClient();
  // Asked as the library, not as a reader: an adult series is as much a series to translate for
  const seriesQ = useQuery({ queryKey: ["series", {}, "library"], queryFn: () => listSeries({ library: true }) });
  const [making, setMaking] = useState<string | null>(null);
  useEffect(() => onMaking?.(making !== null), [making, onMaking]);
  const makeM = useMutation({
    mutationFn: (title: string) => createSeries({ title }),
    onSuccess: (made) => {
      void qc.invalidateQueries({ queryKey: ["series"] });
      setMaking(null);
      onChange(made.series.id);
    },
  });

  if (making !== null) {
    return (
      // Escape cancels the making, not the dialog it is in
      <div className="space-y-1" data-closes-on-escape>
        <div className="flex gap-2">
          <input
            value={making}
            onChange={(e) => setMaking(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && making.trim()) { e.preventDefault(); makeM.mutate(making.trim()); }
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setMaking(null); }
            }}
            autoFocus
            maxLength={200}
            placeholder="Series title"
            disabled={makeM.isPending}
            className="min-w-0 flex-1 rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => making.trim() && makeM.mutate(making.trim())}
            disabled={!making.trim() || makeM.isPending}
            className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {makeM.isPending && <Loader2 size={14} className="animate-spin" />} Make
          </button>
          {/* Not while it is being made: its answer would choose it after all, over whatever was chosen since */}
          <button type="button" onClick={() => setMaking(null)} disabled={makeM.isPending} className="rounded-lg px-2 py-1.5 text-sm text-gray-400 hover:bg-gray-800 disabled:opacity-50">Cancel</button>
        </div>
        {makeM.error && <p className="text-xs text-red-400">{makeM.error.message}</p>}
      </div>
    );
  }

  const list = seriesQ.data ?? [];
  return <SeriesChoice list={list} value={value} onChange={onChange} disabled={disabled || seriesQ.isLoading} id={id} onMake={() => setMaking("")} />;
}

/** The select and its New button, apart so the making form can replace them. */
function SeriesChoice({ list, value, onChange, disabled, id, onMake }: {
  list: readonly { id: number; title: string }[];
  value: number | null;
  onChange: (seriesId: number | null) => void;
  disabled: boolean;
  id?: string;
  onMake: () => void;
}) {
  return (
    <div className="flex gap-2">
      <select
        id={id}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        disabled={disabled}
        className="min-w-0 flex-1 rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none"
      >
        <option value="">No series</option>
        {list.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
      </select>
      <button
        type="button"
        onClick={onMake}
        disabled={disabled}
        title="Make a new series"
        className="flex items-center gap-1 rounded-lg border border-gray-700 px-2.5 py-1.5 text-sm text-gray-300 hover:bg-gray-800 disabled:opacity-50"
      >
        <Plus size={14} /> New
      </button>
    </div>
  );
}
