import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, XCircle } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { patchRuntime, testBackend, type getSettings } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { afterSave } from "../../lib/setting-draft";
import { fieldClass } from "../../lib/styles";

type Settings = Awaited<ReturnType<typeof getSettings>>;
type Value = Settings["values"][string];

const buttonClass = "shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50";
export const primary = `${buttonClass} bg-indigo-600 text-white hover:bg-indigo-500`;
export const secondary = `${buttonClass} border border-gray-700 text-gray-300 hover:bg-gray-700`;

/** Saves runtime settings and puts what the server answers with in place of the settings it had. */
export function useSaveRuntime() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: patchRuntime,
    onSuccess: (settings, changes) => {
      qc.setQueryData(["settings"], settings);
      // What a language-model server has pulled is asked with the saved address and key: a new key (the address keys
      // the query already, but it is cheap to be sure) can turn a refused answer into a list, and nothing else asks again
      // A lookup still running started with the old address or key: cancelled first, or its answer would fill the list
      if ("LLM_URL" in changes || "LLM_API_KEY" in changes) void qc.cancelQueries({ queryKey: ["llm-models"] }).then(() => qc.invalidateQueries({ queryKey: ["llm-models"] }));
      return qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

/**
 * One runtime setting: what it is now and, for an admin, a field to change it. A secret is never shown: only whether
 * one is set and its last four characters, with Replace and Clear. A field for a server somebody else runs has Test,
 * which tries what is typed (or, with nothing typed, what is saved) without saving it. A field with suggestions offers
 * them as it is typed in, and still takes anything else.
 */
export function SettingField({
  name,
  label,
  description,
  value,
  mayChange,
  placeholder,
  type = "text",
  test,
  testWith,
  suggestions,
}: {
  /** The setting's name, as runtime-config.ts knows it. */
  name: string;
  label: ReactNode;
  description?: ReactNode;
  value: Value;
  mayChange: boolean;
  placeholder?: string;
  type?: "text" | "number";
  /** The server this setting is part of, to test. */
  test?: "deepl" | "sugoi" | "llm";
  /** Other unsaved values the test should use with this one. */
  testWith?: Record<string, string>;
  /** Values to offer as it is typed in (the models a server has), each with what to say beside it. */
  suggestions?: { value: string; label?: string }[];
}) {
  const id = useId();
  const listId = useId();
  const offered = suggestions && suggestions.length > 0 && !value.secret;
  const confirm = useConfirm();
  const save = useSaveRuntime();
  // A secret starts empty (there is nothing to show); anything else starts as it is
  const [draft, setDraft] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const testM = useMutation({ mutationFn: (values?: Record<string, string>) => testBackend(test ?? "sugoi", values) });

  const shown = value.secret ? "" : value.value;
  const text = draft ?? shown;
  const dirty = draft !== null && draft !== shown;
  const editing = !value.secret || replacing || !value.set;

  // What was typed after a save was sent is kept, and the field with it: only the draft that was saved is cleared
  const latest = useRef(draft);
  latest.current = draft;
  const commit = (next: string) => {
    save.mutate({ [name]: next }, { onSuccess: () => {
      const after = afterSave(latest.current, next);
      setDraft(after.draft);
      setReplacing(after.editing);
    } });
  };
  const clear = async () => {
    const confirmed = await confirm({
      title: value.secret ? "Remove this key?" : "Clear this setting?",
      message: value.secret ? "The server stops using it at once." : "It goes back to its default.",
      confirmLabel: value.secret ? "Remove" : "Clear",
      danger: value.secret,
    });
    if (confirmed) commit("");
  };
  const runTest = () => testM.mutate(dirty ? { ...testWith, [name]: text } : testWith && Object.keys(testWith).length > 0 ? testWith : undefined);

  const current = value.secret
    ? value.set ? `set${value.last4 ? `, ending …${value.last4}` : ""}` : "none"
    : value.value || "none";

  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-gray-800 px-3 py-2">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={id} className="flex flex-col text-gray-400">
          <span>{label}</span>
          {description && <span className="text-xs text-gray-500">{description}</span>}
        </label>
        <span className="shrink-0 font-mono text-xs text-gray-500">
          {current}
          {value.source === "default" && !value.secret && <span className="ml-1 font-sans text-gray-600">(default)</span>}
        </span>
      </div>
      {mayChange && (
        <div className="flex flex-wrap items-center gap-2">
          {editing ? (
            <input
              id={id}
              type={value.secret ? "password" : type}
              autoComplete="off"
              spellCheck={false}
              value={text}
              list={offered ? listId : undefined}
              placeholder={value.secret ? "Paste the key" : placeholder}
              onChange={(e) => {
                setDraft(e.target.value);
                // What a test said was about what was typed before
                testM.reset();
              }}
              onKeyDown={(e) => {
                // One save at a time: a second Enter while one is on its way would race it
                if (e.key === "Enter" && dirty && !save.isPending) commit(text);
                if (e.key === "Escape") { setDraft(null); setReplacing(false); }
              }}
              className={`${fieldClass} min-w-0 flex-1 font-mono`}
            />
          ) : (
            <button type="button" id={id} onClick={() => setReplacing(true)} className={secondary}>Replace</button>
          )}
          {offered && (
            <datalist id={listId}>
              {suggestions.map((each) => <option key={each.value} value={each.value}>{each.label}</option>)}
            </datalist>
          )}
          {editing && dirty && (
            <button type="button" onClick={() => commit(text)} disabled={save.isPending} className={primary}>
              {save.isPending ? <Loader2 size={14} className="animate-spin" /> : "Save"}
            </button>
          )}
          {editing && value.secret && value.set && (
            <button type="button" onClick={() => { setReplacing(false); setDraft(null); }} className={secondary}>Cancel</button>
          )}
          {(value.secret ? value.set : value.source === "settings") && !dirty && (
            <button type="button" onClick={() => void clear()} disabled={save.isPending} className={secondary}>
              {value.secret ? "Remove" : "Reset"}
            </button>
          )}
          {test && (
            <button type="button" onClick={runTest} disabled={testM.isPending} className={secondary} title="Ask the server whether it answers, without translating anything">
              {testM.isPending ? <Loader2 size={14} className="animate-spin" /> : "Test"}
            </button>
          )}
        </div>
      )}
      {/* One live region, always there, so the test's result is announced with its warning rather than without it */}
      <div role="status" className="contents">
        {testM.data && (
          <p className={`flex items-center gap-1.5 text-xs ${testM.data.ok ? "text-emerald-400" : "text-red-400"}`}>
            {testM.data.ok ? <CheckCircle2 size={13} aria-hidden /> : <XCircle size={13} aria-hidden />} {testM.data.detail}
          </p>
        )}
        {testM.data?.warning && (
          <p className="flex items-start gap-1.5 rounded-lg border border-amber-400/40 bg-amber-400/10 px-2 py-1.5 text-xs text-amber-200">
            <AlertTriangle size={13} className="mt-px shrink-0" aria-hidden /> <span>{testM.data.warning}</span>
          </p>
        )}
      </div>
      {(save.error ?? testM.error) && <p className="text-xs text-red-400">{(save.error ?? testM.error)?.message}</p>}
    </div>
  );
}
