/**
 * The server's glossary: a word and the English it is always given, for every series. The language model is told the
 * entries a page has, in that page's question; a series' own glossary (Manage → series → Notes) wins for the same word.
 * Admins change it; contributors read and export it.
 */
import { useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Check, Download, Loader2, Pencil, Plus, Search, Trash2, Upload, X } from "lucide-react";
import {
  addGlossaryEntry,
  deleteGlossaryEntry,
  glossaryExportUrl,
  importGlossary,
  listGlossary,
  updateGlossaryEntry,
  type GlossaryInput,
  type GlossaryItem,
} from "../../api";
import { useAuth } from "../../auth/AuthProvider";
import { useConfirm } from "../../components/ConfirmDialog";
import { EngineReferenceNotice } from "../../components/EngineReferenceNotice";
import { useToast } from "../../components/Toast";
import { fieldClass } from "../../lib/styles";
import { GLOSSARY_EN_MAX, GLOSSARY_JA_MAX, GLOSSARY_NOTE_MAX, type GlossaryFormat } from "../../../src/shared/glossary";

const buttonClass = "flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-40";
const iconButton = "rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-gray-200 disabled:opacity-40";

const blank: GlossaryInput = { ja: "", en: "", note: "" };

/** Whether a form still holds what was sent: only then is it done with when the save comes back. */
const same = (a: GlossaryInput, b: GlossaryInput): boolean => a.ja === b.ja && a.en === b.en && (a.note ?? "") === (b.note ?? "");

/** The three fields of an entry, for adding one or changing it. */
function EntryFields({ value, onChange, autoFocus }: { value: GlossaryInput; onChange: (next: GlossaryInput) => void; autoFocus?: boolean }) {
  return (
    <>
      <input
        value={value.ja}
        onChange={(e) => onChange({ ...value, ja: e.target.value })}
        maxLength={GLOSSARY_JA_MAX}
        placeholder="結界"
        aria-label="Japanese"
        autoFocus={autoFocus}
        className={`${fieldClass} w-full`}
      />
      <input
        value={value.en}
        onChange={(e) => onChange({ ...value, en: e.target.value })}
        maxLength={GLOSSARY_EN_MAX}
        placeholder="barrier"
        aria-label="English"
        className={`${fieldClass} w-full`}
      />
      <input
        value={value.note ?? ""}
        onChange={(e) => onChange({ ...value, note: e.target.value })}
        maxLength={GLOSSARY_NOTE_MAX}
        placeholder="optional: when it applies, who says it"
        aria-label="Note"
        className={`${fieldClass} w-full`}
      />
    </>
  );
}

export function GlossarySection() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const mayChange = can("admin");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<GlossaryInput>(blank);
  const [editing, setEditing] = useState<{ id: number; value: GlossaryInput } | null>(null);
  const [importMode, setImportMode] = useState<"skip" | "replace">("skip");
  const fileRef = useRef<HTMLInputElement>(null);

  const listQ = useQuery({ queryKey: ["glossary", query.trim()], queryFn: () => listGlossary(query), placeholderData: keepPreviousData });
  const refresh = () => qc.invalidateQueries({ queryKey: ["glossary"] });
  // What the latest change to fail said: an older one's error mustn't stand in for it, nor outlive a change that worked
  const [error, setError] = useState<Error | null>(null);
  const tracked = { onMutate: () => setError(null), onError: (err: Error) => setError(err) };

  const addM = useMutation({
    mutationFn: addGlossaryEntry,
    ...tracked,
    // The form is cleared only if it still holds what was added: anything typed since is kept
    onSuccess: (_entry, sent) => {
      setDraft((current) => (same(current, sent) ? blank : current));
      return refresh();
    },
  });
  const updateM = useMutation({
    mutationFn: ({ id, value }: { id: number; value: GlossaryInput }) => updateGlossaryEntry(id, value),
    ...tracked,
    onSuccess: (_entry, sent) => {
      setEditing((current) => (current && current.id === sent.id && same(current.value, sent.value) ? null : current));
      return refresh();
    },
  });
  const deleteM = useMutation({ mutationFn: deleteGlossaryEntry, ...tracked, onSuccess: refresh });
  const importM = useMutation({
    mutationFn: importGlossary,
    ...tracked,
    onSuccess: (result) => {
      toast.success(`Imported: ${result.added} added, ${result.replaced} replaced, ${result.skipped} already there and kept`);
      return refresh();
    },
  });

  const remove = async (entry: GlossaryItem) => {
    const ok = await confirm({ title: `Remove 「${entry.ja}」?`, message: `Pages translated from now on won't be told it is “${entry.en}”.`, confirmLabel: "Remove", danger: true });
    if (ok) deleteM.mutate(entry.id);
  };

  /** Reads the chosen file and sends it; the format is told by its name. */
  const importFile = async (file: File) => {
    const format: GlossaryFormat = file.name.toLowerCase().endsWith(".json") ? "json" : "csv";
    importM.mutate({ format, text: await file.text(), mode: importMode });
  };

  const list = listQ.data;
  const busy = addM.isPending || updateM.isPending || deleteM.isPending || importM.isPending;

  return (
    <div className="flex max-w-4xl flex-col gap-3 text-sm">
      <EngineReferenceNotice kept="glossary" />
      <p className="text-xs text-gray-500">
        When a page has one of these words, the language model is told its English with that page. A series' own glossary
        wins for the same word, and an entry here wins over the dictionary's note on it. Only the language model uses this
        glossary; DeepL, Sugoi and the built-in model don't.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <label className="relative flex-1 min-w-48">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Japanese, English or note"
            aria-label="Search the glossary"
            className={`${fieldClass} w-full pl-8`}
          />
        </label>
        <a href={glossaryExportUrl("csv")} download className={buttonClass} title="The whole glossary: japanese, english, note">
          <Download size={13} /> CSV
        </a>
        <a href={glossaryExportUrl("json")} download className={buttonClass} title='GalTransl / LinguaGacha: [{"name": Japanese, "message": English}], with "note" beside them'>
          <Download size={13} /> JSON
        </a>
      </div>

      {mayChange && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-gray-800/60 px-3 py-2">
          <span className="text-xs text-gray-400">Import a .csv (japanese, english, note) or GalTransl / LinguaGacha .json</span>
          <select value={importMode} onChange={(e) => setImportMode(e.target.value as "skip" | "replace")} aria-label="Words already in the glossary" className={fieldClass}>
            <option value="skip">keep words already here</option>
            <option value="replace">replace them with the file's</option>
          </select>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFile(file);
            }}
          />
          <button onClick={() => fileRef.current?.click()} disabled={busy} className={buttonClass}>
            {importM.isPending ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />} Import…
          </button>
        </div>
      )}

      {mayChange && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            addM.mutate(draft);
          }}
          className="grid grid-cols-[11rem_14rem_1fr_auto] items-center gap-2"
          aria-label="Add an entry"
        >
          <EntryFields value={draft} onChange={setDraft} />
          <button type="submit" disabled={busy || !draft.ja.trim() || !draft.en.trim()} className={buttonClass}>
            {addM.isPending ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} Add
          </button>
        </form>
      )}

      {error && <p className="flex items-center gap-1.5 text-sm text-red-400"><AlertCircle size={14} /> {error.message}</p>}

      {listQ.isLoading ? (
        <div className="flex items-center gap-2 text-gray-500"><Loader2 size={14} className="animate-spin" /> Loading…</div>
      ) : listQ.isError || !list ? (
        <div className="flex items-center gap-2 text-red-400"><AlertCircle size={14} /> Failed to load the glossary</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-separate border-spacing-y-1 text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th className="w-44 px-2 font-medium">Japanese</th>
                <th className="w-56 px-2 font-medium">English</th>
                <th className="px-2 font-medium">Note</th>
                {mayChange && <th className="w-20" />}
              </tr>
            </thead>
            <tbody>
              {list.entries.map((entry) =>
                editing?.id === entry.id ? (
                  <tr key={entry.id} className="bg-gray-800/60">
                    <td colSpan={3} className="px-1 py-1">
                      <div className="grid grid-cols-[11rem_14rem_1fr] gap-2">
                        <EntryFields value={editing.value} onChange={(value) => setEditing({ id: entry.id, value })} autoFocus />
                      </div>
                    </td>
                    <td className="px-1 text-right whitespace-nowrap">
                      <button onClick={() => updateM.mutate(editing)} disabled={busy || !editing.value.ja.trim() || !editing.value.en.trim()} aria-label="Save" title="Save" className={iconButton}><Check size={14} /></button>
                      <button onClick={() => setEditing(null)} aria-label="Cancel" title="Cancel" className={iconButton}><X size={14} /></button>
                    </td>
                  </tr>
                ) : (
                  <tr key={entry.id} className="bg-gray-800/60">
                    <td className="rounded-l-lg px-2 py-1.5 text-gray-100">{entry.ja}</td>
                    <td className="px-2 py-1.5 text-gray-200">{entry.en}</td>
                    <td className={`px-2 py-1.5 text-xs text-gray-400 ${mayChange ? "" : "rounded-r-lg"}`}>{entry.note}</td>
                    {mayChange && (
                      <td className="rounded-r-lg px-1 text-right whitespace-nowrap">
                        <button onClick={() => setEditing({ id: entry.id, value: { ja: entry.ja, en: entry.en, note: entry.note ?? "" } })} disabled={busy} aria-label={`Edit ${entry.ja}`} title="Edit" className={iconButton}><Pencil size={13} /></button>
                        <button onClick={() => void remove(entry)} disabled={busy} aria-label={`Remove ${entry.ja}`} title="Remove" className={`${iconButton} hover:text-red-300`}><Trash2 size={13} /></button>
                      </td>
                    )}
                  </tr>
                ),
              )}
            </tbody>
          </table>
          {list.entries.length === 0 && (
            <p className="px-2 py-3 text-xs text-gray-500">{query.trim() ? "Nothing matches." : "No entries yet."}</p>
          )}
          <p className="px-2 pt-1 text-xs text-gray-500">
            {query.trim() ? `${list.entries.length} of ${list.total}` : list.total} entr{list.total === 1 ? "y" : "ies"} · at most {list.max.toLocaleString("en")}
          </p>
        </div>
      )}
      {!mayChange && <p className="text-xs text-gray-500">Only an admin can change the glossary.</p>}
    </div>
  );
}
