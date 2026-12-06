/**
 * The script view: every line of a workspace's or a chapter's pages in reading order — the line's picture, its
 * Japanese and its English — edited in place and confirmed one by one, from the keyboard. Edits and confirmations go
 * through the page editor's own block route, so they are the same edits the canvas makes.
 *
 * Long chapters stay quick because only the line being edited holds text fields; every other line is plain text, and
 * pages scrolled out of view are skipped by the browser's rendering (`content-visibility`).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Circle, ExternalLink, Keyboard, Loader2, Lock, PencilLine, TriangleAlert } from "lucide-react";
import { ApiError, getScript, pageFileUrl, updateBlock, type Script, type ScriptScope, type StudioPageDetail } from "../api";
import { LoadFailure } from "../components/LoadFailure";
import { Toggle } from "../components/Toggle";
import { useToast } from "../components/Toast";
import { isTyping } from "../studio/canvas/config";
import {
  cropView, flattenScript, lineRef, lineSave, nextAwaiting, offeredTranslation, owedSave, scriptProgress, stepLine, stepPage,
  withLine, withSavedBlock, type FlatLine, type LineDraft, type LineSave, type OfferedTranslation,
} from "../studio/script/lines";

type Field = "source" | "translation";

/** The text being typed into the line that is open. */
type Draft = LineDraft;

/** The largest a line's picture is drawn, in CSS pixels. */
const CROP_WIDTH = 168;
const CROP_HEIGHT = 132;
/** About how tall a line is, for holding a page's place while the browser skips drawing it. */
const LINE_HEIGHT_GUESS = 104;

/** The keys, as the help panel lists them. */
const KEYS: [string, string][] = [
  ["↓ / j, ↑ / k", "Next / previous line"],
  ["Enter, e", "Edit the translation"],
  ["Shift+Enter", "Edit the Japanese"],
  ["Ctrl+Enter", "Confirm (saving any edit) and go to the next unconfirmed line"],
  ["Esc", "Stop editing; what was typed is saved"],
  ["Alt+↓ / Alt+↑", "While editing: save and edit the next / previous line"],
  ["n / Shift+N", "Next / previous unconfirmed line"],
  ["a", "Use the offered translation (from a line with the same Japanese)"],
  ["u", "Take back a confirmation"],
  ["] / [", "First line of the next / previous page"],
  ["o", "Open the line on the canvas"],
  ["x", "Skip lines left out of cleaning, or stop skipping them"],
  ["?", "Show or hide these keys"],
];

/** Whether a key press belongs to an input method still composing (Japanese, say): its Enter or Esc is the IME's. */
const composing = (e: ReactKeyboardEvent | KeyboardEvent): boolean =>
  ("nativeEvent" in e ? e.nativeEvent.isComposing : e.isComposing) || e.keyCode === 229;

export function StudioScriptPage({ kind }: { kind: "workspace" | "chapter" }) {
  const { id = "" } = useParams();
  const scopeId = Number(id);
  const scope: ScriptScope = kind === "workspace" ? { workspace_id: scopeId } : { chapter_id: scopeId };
  const queryKey = useMemo(() => ["script", kind, scopeId] as const, [kind, scopeId]);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();

  const validScope = Number.isInteger(scopeId) && scopeId > 0;
  const scriptQ = useQuery({
    queryKey,
    queryFn: () => getScript(scope),
    enabled: validScope,
    // Coming back from the canvas shows what was done there
    staleTime: 0,
    // A page still in the pipeline gets its lines when it finishes
    refetchInterval: (query) => (query.state.data?.pages.some((page) => page.status === "queued" || page.status === "running") ? 3000 : false),
  });
  const script = scriptQ.data;
  const lines = useMemo(() => (script ? flattenScript(script) : []), [script]);
  const indexOf = useMemo(() => new Map(lines.map((entry, i) => [entry.key, i])), [lines]);

  // The line the keyboard is on lives in the address, so the canvas's back button lands on it again
  const [params, setParams] = useSearchParams();
  const activeKey = params.get("line");
  const active = activeKey !== null ? (indexOf.get(activeKey) ?? -1) : -1;
  const setActive = useCallback((index: number) => {
    const entry = lines[index];
    if (!entry) return;
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("line", entry.key);
      return next;
    }, { replace: true });
  }, [lines, setParams]);

  // Nothing chosen yet (or the line is gone): start at the first line waiting for somebody, else the first line
  useEffect(() => {
    if (lines.length === 0 || active >= 0) return;
    const first = nextAwaiting(lines, -1);
    setActive(first ?? 0);
  }, [lines, active, setActive]);

  const [editing, setEditing] = useState<Field | null>(null);
  const [draft, setDraft] = useState<Draft>({ source: "", translation: "" });
  const [skipExcluded, setSkipExcluded] = useState(true);
  const [showKeys, setShowKeys] = useState(false);
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  /** Saves the server refused or never got, by line: what was typed stays shown and is sent again with Retry. */
  const [unsaved, setUnsaved] = useState<ReadonlyMap<string, { save: LineSave; message: string }>>(() => new Map());
  /** The newest save of each line: an older one answering late must not put back what it replaced. */
  const latestSave = useRef(new Map<string, number>());
  const saveSeq = useRef(0);

  const saveM = useMutation({
    mutationFn: ({ pageId, lineId, ...fields }: LineSave) => updateBlock(pageId, lineId, fields),
    onMutate: ({ pageId, lineId, ...fields }) => {
      const key = lineRef(pageId, lineId);
      const seq = ++saveSeq.current;
      latestSave.current.set(key, seq);
      setSaving((current) => new Set(current).add(key));
      // This save carries whatever an earlier failed one owed (see lineSave)
      setUnsaved((current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      // Shown at once, the way the server will answer: a text changed without a confirmation takes it back
      const textChanged = fields.source_text !== undefined || fields.translated_text !== undefined;
      qc.setQueryData<Script>(queryKey, (current) => current && withLine(current, pageId, lineId, {
        ...(fields.source_text !== undefined ? { source_text: fields.source_text } : {}),
        ...(fields.translated_text !== undefined ? { translated_text: fields.translated_text } : {}),
        ...(fields.confirmed !== undefined ? { confirmed: fields.confirmed } : textChanged ? { confirmed: false } : {}),
      }));
      return { seq };
    },
    onSuccess: (detail: StudioPageDetail, { pageId, lineId }, context) => {
      // Only this line, and only if no newer save of it has gone out since: every answer carries the whole page, and
      // an earlier save answering late would otherwise put back other lines' old text
      if (latestSave.current.get(lineRef(pageId, lineId)) !== context.seq) return;
      const block = detail.blocks.find((b) => b.id === lineId);
      if (!block) {
        void qc.invalidateQueries({ queryKey });
        return;
      }
      qc.setQueryData<Script>(queryKey, (current) => current && withSavedBlock(current, pageId, block));
      // The canvas's copy of the page gets the same block, and is read again when it is next shown
      qc.setQueryData<StudioPageDetail>(["studio-page", pageId], (current) =>
        current && { ...current, blocks: current.blocks.map((b) => (b.id === lineId ? block : b)) });
      void qc.invalidateQueries({ queryKey: ["studio-page", pageId] });
    },
    onError: (error, save) => {
      const status = error instanceof ApiError ? error.status : 0;
      const owed = owedSave(save, status);
      if (status === 409) {
        // The line changed since it was read: show it as it is now. What was typed (if anything) waits to be sent again
        toast.error(error.message);
        void qc.invalidateQueries({ queryKey });
      }
      if (owed) {
        const key = lineRef(save.pageId, save.lineId);
        setUnsaved((current) => new Map(current).set(key, { save: owed, message: error.message }));
      }
    },
    onSettled: (_data, _error, { pageId, lineId }) => {
      setSaving((current) => {
        const next = new Set(current);
        next.delete(lineRef(pageId, lineId));
        return next;
      });
    },
  });

  /** Whether a line can be changed now; a line of a page in the pipeline, finalized or about to start over can't. */
  const editable = (entry: FlatLine | undefined): entry is FlatLine & { page: { read_only: null } } => entry !== undefined && entry.page.read_only === null;

  /** Saves what was typed into the open line, with a confirmation when asked; nothing goes out when nothing changed. */
  const commit = useCallback((options: { confirm?: boolean } = {}) => {
    const entry = lines[active];
    if (!editable(entry)) return;
    const save = lineSave(entry.page, entry.line, editing !== null ? draft : null, options.confirm ?? false, unsaved.get(entry.key)?.save);
    if (save) saveM.mutate(save);
  }, [lines, active, editing, draft, saveM, unsaved]);

  /** Sends a failed save again, or gives up on it and shows what the server holds. */
  const retry = useCallback((key: string) => {
    const failed = unsaved.get(key);
    if (failed) saveM.mutate(failed.save);
  }, [unsaved, saveM]);
  const discard = useCallback((key: string) => {
    setUnsaved((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    void qc.invalidateQueries({ queryKey });
  }, [qc, queryKey]);

  /** Opens a line's fields, starting from what it holds (or from `translation`, an offer being taken). */
  const startEditing = useCallback((index: number, field: Field, translation?: string) => {
    const entry = lines[index];
    if (!editable(entry)) {
      if (entry !== undefined) toast.info(`Page ${entry.page.number} can't be changed now: ${entry.page.read_only}`);
      return;
    }
    setDraft({ source: entry.line.source_text ?? "", translation: translation ?? entry.line.translated_text ?? "" });
    setEditing(field);
  }, [lines, toast]);

  const stopEditing = useCallback(() => {
    commit();
    setEditing(null);
  }, [commit]);

  /** Goes to another line; an open line is saved first, and with `keepEditing` the same field opens on the new one. */
  const moveTo = useCallback((index: number, keepEditing = false) => {
    if (index === active || index < 0) return;
    const field = editing;
    commit();
    setEditing(null);
    setActive(index);
    if (keepEditing && field !== null) startEditing(index, field);
  }, [active, editing, commit, setActive, startEditing]);

  const confirmAndNext = useCallback(() => {
    const entry = lines[active];
    if (!editable(entry)) {
      if (entry !== undefined) toast.info(`Page ${entry.page.number} can't be changed now: ${entry.page.read_only}`);
      return;
    }
    const wasEditing = editing;
    commit({ confirm: true });
    setEditing(null);
    const next = nextAwaiting(lines, active);
    if (next === null) {
      toast.success("Every line is confirmed");
      return;
    }
    setActive(next);
    // Typing goes on into the next line, as it would in a translation grid
    if (wasEditing !== null) startEditing(next, wasEditing);
  }, [lines, active, editing, commit, setActive, startEditing, toast]);

  const offers = useMemo(() => {
    const remembered = script?.remembered ?? [];
    return lines.map((_, i) => offeredTranslation(lines, i, remembered));
  }, [lines, script?.remembered]);

  const openOnCanvas = useCallback((entry: FlatLine) => {
    commit();
    setEditing(null);
    void navigate(`/studio/pages/${entry.page.id}?block=${entry.line.id}`);
  }, [commit, navigate]);

  // The keys, while no field has the keyboard (a field handles its own: see onFieldKeyDown)
  useEffect(() => {
    const options = { skipExcluded };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTyping(e.target) || composing(e)) return;
      // A button or link keeps its own Enter and Space
      if (e.target instanceof Element && e.target.closest("button, a[href]") && (e.key === "Enter" || e.key === " ")) return;
      const entry = lines[active];
      const handled = (() => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) return confirmAndNext(), true;
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        switch (e.key) {
          case "ArrowDown": case "j": return moveTo(stepLine(lines, active, 1, options)), true;
          case "ArrowUp": case "k": return moveTo(stepLine(lines, active, -1, options)), true;
          case "Enter": return startEditing(active, e.shiftKey ? "source" : "translation"), true;
          case "e": return startEditing(active, "translation"), true;
          case "n": { const next = nextAwaiting(lines, active, 1); if (next !== null) moveTo(next); return true; }
          case "N": { const previous = nextAwaiting(lines, active, -1); if (previous !== null) moveTo(previous); return true; }
          case "]": return moveTo(stepPage(lines, active, 1, options)), true;
          case "[": return moveTo(stepPage(lines, active, -1, options)), true;
          case "a": {
            const offer = offers[active];
            if (offer) startEditing(active, "translation", offer.en);
            return true;
          }
          case "u":
            if (editable(entry) && entry.line.confirmed) saveM.mutate({ pageId: entry.page.id, lineId: entry.line.id, confirmed: false });
            return true;
          case "o": if (entry) openOnCanvas(entry); return true;
          case "x": return setSkipExcluded((skip) => !skip), true;
          case "?": return setShowKeys((shown) => !shown), true;
          default: return false;
        }
      })();
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lines, active, skipExcluded, offers, confirmAndNext, moveTo, startEditing, openOnCanvas, saveM]);

  /** Keys inside the open line's fields: everything else is typing. */
  const onFieldKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composing(e)) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      confirmAndNext();
    } else if (e.key === "Escape") {
      e.preventDefault();
      stopEditing();
    } else if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      moveTo(stepLine(lines, active, e.key === "ArrowDown" ? 1 : -1, { skipExcluded }), true);
    }
  };

  // The keyboard follows the line: its row, or the field being typed into
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const activeEntry = lines[active];
  useEffect(() => {
    if (!activeEntry) return;
    const row = rowRefs.current.get(activeEntry.key);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    const field = editing !== null ? row.querySelector<HTMLTextAreaElement>(`textarea[data-field="${editing}"]`) : null;
    (field ?? row).focus({ preventScroll: true });
  }, [activeEntry?.key, editing]);

  const registerRow = useCallback((key: string, element: HTMLLIElement | null) => {
    if (element) rowRefs.current.set(key, element);
    else rowRefs.current.delete(key);
  }, []);

  // What the rows call, kept the same object from render to render so a row is drawn again only when its own line
  // changes: typing into one line must not redraw the hundreds of others. Each call reaches the latest state.
  const latest = useRef({ lines, active, moveTo, startEditing, stopEditing, openOnCanvas, onFieldKeyDown, retry, discard });
  useLayoutEffect(() => {
    latest.current = { lines, active, moveTo, startEditing, stopEditing, openOnCanvas, onFieldKeyDown, retry, discard };
  });
  // Leaving the view while a line is open (the browser's back button, say) saves what was typed, as leaving the field does
  useEffect(() => () => latest.current.stopEditing(), []);
  const rowActions = useMemo<RowActions>(() => ({
    choose: (index) => latest.current.moveTo(index),
    edit: (index, field) => {
      const now = latest.current;
      if (index !== now.active) now.moveTo(index);
      now.startEditing(index, field);
    },
    open: (index) => {
      const entry = latest.current.lines[index];
      if (entry) latest.current.openOnCanvas(entry);
    },
    leave: () => latest.current.stopEditing(),
    fieldKeyDown: (e) => latest.current.onFieldKeyDown(e),
    draft: setDraft,
    register: registerRow,
    retry: (key) => latest.current.retry(key),
    discard: (key) => latest.current.discard(key),
  }), [registerRow]);

  if (!validScope) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-gray-400">
        <p>There is no {kind} {id ? `“${id}”` : ""} to show the script of.</p>
        <Link to={kind === "workspace" ? "/studio" : "/manage"} className="text-indigo-300 hover:text-indigo-200">
          {kind === "workspace" ? "Back to the Studio" : "Back to the library"}
        </Link>
      </div>
    );
  }
  if (scriptQ.error) return <LoadFailure message={scriptQ.error.message} onRetry={() => void scriptQ.refetch()} />;
  if (!script) {
    return <div className="flex h-full items-center justify-center text-gray-500"><Loader2 className="animate-spin" /></div>;
  }

  const progress = scriptProgress(lines);
  const back = kind === "workspace" ? `/studio/w/${scopeId}` : `/manage/chapters/${scopeId}`;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-gray-800 px-4 py-3">
        <Link to={back} className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-gray-50">
          <ArrowLeft size={16} /> {kind === "workspace" ? "Workspace" : "Chapter"}
        </Link>
        <h1 className="min-w-0 truncate text-base font-semibold" title={script.scope.name}>Script · {script.scope.name}</h1>
        <span className="text-xs text-gray-400" aria-live="polite">
          {progress.confirmed} of {progress.open} line{progress.open === 1 ? "" : "s"} confirmed
          {progress.untranslated > 0 && ` · ${progress.untranslated} untranslated`}
        </span>
        <div className="ml-auto flex items-center gap-3">
          <Toggle size="sm" checked={skipExcluded} onChange={setSkipExcluded} className="text-xs text-gray-300" title="Moving line by line passes over lines left out of cleaning (x)">
            Skip left-out lines
          </Toggle>
          <button
            onClick={() => setShowKeys((shown) => !shown)}
            aria-expanded={showKeys}
            className="flex items-center gap-1.5 rounded-lg border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
          >
            <Keyboard size={14} /> Keys
          </button>
        </div>
      </div>

      {showKeys && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-b border-gray-800 bg-gray-900/60 px-4 py-3 text-xs">
          {KEYS.map(([keys, what]) => (
            <div key={keys} className="contents">
              <dt className="font-mono text-gray-200">{keys}</dt>
              <dd className="text-gray-400">{what}</dd>
            </div>
          ))}
        </dl>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {script.pages.length === 0 && <p className="text-sm text-gray-500">No pages yet.</p>}
        {script.pages.map((page, pageIndex) => (
          <section
            key={page.id}
            aria-label={`Page ${page.number}`}
            className="mb-4"
            // Pages below the first are drawn only when scrolled near; the guess holds their place until then
            style={pageIndex > 0 ? { contentVisibility: "auto", containIntrinsicSize: `auto none auto ${Math.max(1, page.lines.length) * LINE_HEIGHT_GUESS + 40}px` } : undefined}
          >
            <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-gray-800 bg-gray-950/95 py-1.5 text-xs">
              <span className="font-semibold text-gray-200">Page {page.number}</span>
              {page.name && <span className="truncate text-gray-500">{page.name}</span>}
              {page.read_only !== null && (
                <span className="flex items-center gap-1 text-amber-400" title={page.read_only}>
                  <Lock size={12} aria-hidden /> {page.finalized ? "finalized" : "read-only"}: {page.read_only}
                </span>
              )}
              <Link to={`/studio/pages/${page.id}`} className="ml-auto flex items-center gap-1 text-gray-400 hover:text-gray-50">
                Open on canvas <ExternalLink size={12} aria-hidden />
              </Link>
            </header>
            {page.lines.length === 0 ? (
              <p className="py-2 text-xs text-gray-500">
                {page.finalized ? "This page is finalized: its lines weren't kept, only the finished image." : page.status === "queued" || page.status === "running" ? "Being translated…" : "No text found on this page."}
              </p>
            ) : (
              <ol className="divide-y divide-gray-900">
                {page.lines.map((line) => {
                  const key = lineRef(page.id, line.id);
                  const index = indexOf.get(key) ?? -1;
                  const isActive = index === active;
                  return (
                    <ScriptRow
                      key={key}
                      index={index}
                      entry={lines[index]!}
                      active={isActive}
                      editing={isActive ? editing : null}
                      draft={isActive && editing !== null ? draft : null}
                      offer={offers[index] ?? null}
                      saving={saving.has(key)}
                      failure={unsaved.get(key)?.message ?? null}
                      actions={rowActions}
                    />
                  );
                })}
              </ol>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

/** What a row can ask of the view, by its line's place in the script. */
interface RowActions {
  choose: (index: number) => void;
  edit: (index: number, field: Field) => void;
  open: (index: number) => void;
  /** The keyboard left the open line's fields: save and close them. */
  leave: () => void;
  fieldKeyDown: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  draft: (draft: Draft) => void;
  register: (key: string, element: HTMLLIElement | null) => void;
  retry: (key: string) => void;
  discard: (key: string) => void;
}

interface RowProps {
  index: number;
  entry: FlatLine;
  active: boolean;
  editing: Field | null;
  draft: Draft | null;
  offer: OfferedTranslation | null;
  saving: boolean;
  /** Why the last save of this line failed; what was typed is still shown, and Retry sends it again. */
  failure: string | null;
  actions: RowActions;
}

/**
 * Whether a row would be drawn the same. The script is rebuilt after every save, but a line or page nobody touched
 * keeps its object, and an offer is compared by what it says: so a save redraws the rows of its own page, not all.
 */
function sameRow(a: RowProps, b: RowProps): boolean {
  return a.index === b.index && a.entry.line === b.entry.line && a.entry.page === b.entry.page
    && a.active === b.active && a.editing === b.editing && a.draft === b.draft && a.saving === b.saving && a.failure === b.failure && a.actions === b.actions
    && a.offer?.en === b.offer?.en && a.offer?.confirmed === b.offer?.confirmed && a.offer?.page === b.offer?.page;
}

/** One line: its picture, its Japanese, its English, and where it stands. Only the open line has text fields. */
const ScriptRow = memo(function ScriptRow({ index, entry, active, editing, draft, offer, saving, failure, actions }: RowProps) {
  const { page, line } = entry;
  const readOnly = page.read_only !== null;
  const field = (which: Field) => {
    const value = which === "source" ? draft?.source ?? "" : draft?.translation ?? "";
    return (
      <textarea
        data-field={which}
        lang={which === "source" ? "ja" : "en"}
        value={value}
        aria-label={which === "source" ? "Japanese" : "Translation"}
        onChange={(e) => draft && actions.draft(which === "source" ? { ...draft, source: e.target.value } : { ...draft, translation: e.target.value })}
        onKeyDown={actions.fieldKeyDown}
        rows={3}
        maxLength={2000}
        className="w-full resize-none rounded border border-indigo-500 bg-gray-900 px-2 py-1 text-sm text-gray-100 focus:outline-none [field-sizing:content] min-h-[3lh] max-h-[12lh]"
      />
    );
  };
  const text = (value: string | null, which: Field, placeholder: string) => (
    <div
      lang={which === "source" ? "ja" : "en"}
      onDoubleClick={() => !readOnly && actions.edit(index, which)}
      className={`whitespace-pre-wrap break-words text-sm ${value?.trim() ? "" : "italic text-gray-600"}`}
    >
      {value?.trim() ? value : placeholder}
    </div>
  );

  return (
    <li
      ref={(element) => actions.register(entry.key, element)}
      tabIndex={active ? 0 : -1}
      aria-current={active ? "true" : undefined}
      aria-describedby={`${entry.key}-status`}
      onClick={() => !active && actions.choose(index)}
      onBlur={(e) => {
        // Leaving the line's fields for somewhere else on the page saves them; Tab between its own two doesn't
        if (editing !== null && !(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) actions.leave();
      }}
      className={`grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1.3fr)_7.5rem] items-start gap-3 px-2 py-2 outline-none ${
        active ? "bg-indigo-950/40 ring-1 ring-inset ring-indigo-500/70" : "hover:bg-gray-900/60"
      } ${line.include ? "" : "opacity-45"}`}
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={() => actions.open(index)}
        title={`Open line ${line.id} on the canvas (o)`}
        className="shrink-0"
      >
        <LineCrop entry={entry} />
      </button>
      <div className="min-w-0 space-y-1">
        <div className="text-[11px] text-gray-500">#{line.id}{line.source_edited && " · typed"}</div>
        {editing !== null ? field("source") : text(line.source_text, "source", "No text read")}
      </div>
      <div className="min-w-0 space-y-1">
        <div className="text-[11px] text-gray-500">
          English{line.translation_edited && " · typed"}
          {line.needs_translate && <span className="ml-1 text-amber-400" title="Its Japanese changed since it was translated">· Japanese changed</span>}
        </div>
        {editing !== null ? field("translation") : text(line.translated_text, "translation", line.include ? "Not translated" : "Left out")}
        {offer && !line.confirmed && (
          <p className="text-xs text-sky-300/90" title={offer.page !== null ? `The same Japanese on page ${offer.page}` : "The same Japanese elsewhere in the series"}>
            <span className="text-gray-500">{offer.page !== null ? `p. ${offer.page}` : "series"}{offer.confirmed ? " (confirmed)" : ""}:</span> {offer.en}
            {active && <kbd className="ml-1 rounded border border-gray-700 px-1 text-[10px] text-gray-400">a</kbd>}
          </p>
        )}
      </div>
      <div id={`${entry.key}-status`} className="flex flex-col items-end gap-1 text-xs">
        {failure !== null && !saving && (
          <span role="alert" className="flex flex-col items-end gap-1 text-red-400" title={failure}>
            Not saved
            <span className="flex gap-2">
              <button type="button" onClick={() => actions.retry(entry.key)} className="rounded border border-red-500/60 px-1.5 text-red-300 hover:bg-red-950">Retry</button>
              <button type="button" onClick={() => actions.discard(entry.key)} className="text-gray-400 hover:text-gray-100" title="Show what the server holds instead">Discard</button>
            </span>
          </span>
        )}
        {saving ? (
          <span className="flex items-center gap-1 text-gray-400"><Loader2 size={13} className="animate-spin" /> saving</span>
        ) : line.confirmed ? (
          <span className="flex items-center gap-1 text-emerald-400"><CheckCircle2 size={14} aria-hidden /> confirmed</span>
        ) : readOnly ? (
          <span className="flex items-center gap-1 text-gray-500"><Lock size={12} aria-hidden /> read-only</span>
        ) : !line.include ? (
          <span className="text-gray-500">left out</span>
        ) : (
          <span className="flex items-center gap-1 text-gray-500"><Circle size={13} aria-hidden /> to confirm</span>
        )}
        {!line.translated_text?.trim() && line.include && <span className="flex items-center gap-1 text-amber-400"><TriangleAlert size={12} aria-hidden /> untranslated</span>}
        {active && !readOnly && editing === null && (
          <button type="button" tabIndex={-1} onClick={() => actions.edit(index, "translation")} className="flex items-center gap-1 text-gray-400 hover:text-gray-100">
            <PencilLine size={12} aria-hidden /> edit
          </button>
        )}
      </div>
    </li>
  );
}, sameRow);

/** The line's box, cut from the page's original: the whole page drawn and moved, so one image serves every line on it. */
function LineCrop({ entry }: { entry: FlatLine }) {
  const { page, line } = entry;
  if (!page.has_original || page.width === 0 || page.height === 0) {
    return <div className="flex h-16 w-24 items-center justify-center rounded bg-gray-900 text-[10px] text-gray-600">no image</div>;
  }
  const view = cropView(line, page, CROP_WIDTH, CROP_HEIGHT);
  return (
    <div className="relative overflow-hidden rounded bg-white" style={{ width: view.width, height: view.height }}>
      <img
        src={pageFileUrl(page.id, "original.png")}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        className="absolute max-w-none select-none"
        style={{ left: view.left, top: view.top, width: view.imageWidth, height: view.imageHeight }}
      />
    </div>
  );
}
