/**
 * The script view: every line of a workspace's or a chapter's pages in reading order — the line's picture, its
 * Japanese and its English — edited in place and confirmed one by one, from the keyboard. Edits and confirmations go
 * through the page editor's own block route, so they are the same edits the canvas makes.
 *
 * Long chapters stay quick because only the line being edited holds text fields; every other line is plain text, and
 * pages scrolled out of view are skipped by the browser's rendering (`content-visibility`).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Circle, ExternalLink, Keyboard, Loader2, Lock, PencilLine, TriangleAlert } from "lucide-react";
import { ApiError, getScript, pageFileUrl, updateBlock, type Script, type ScriptScope, type StudioPageDetail } from "../api";
import { LoadFailure } from "../components/LoadFailure";
import { Toggle } from "../components/Toggle";
import { useToast } from "../components/Toast";
import { isTyping } from "../studio/canvas/config";
import {
  cropView, flattenScript, lineRef, nextAwaiting, offerShown, offeredTranslation, scriptProgress, stepLine, stepPage, withSavedBlock,
  type FlatLine, type OfferedTranslation,
} from "../studio/script/lines";
import { scriptEdits, withEdits, type Texts } from "../studio/script/edit-store";

type Field = "source" | "translation";

/** The text being typed into the line that is open. */
interface Draft {
  source: string;
  translation: string;
}

/** The open line's fields, tied to their line by key. */
interface Editor {
  key: string;
  pageId: string;
  lineId: number;
  field: Field;
  /** What the line showed when they opened: a field still equal to it wasn't touched. */
  opened: Draft;
  /** The revision of the text it showed, which its save names (see edit-store). */
  rev: number;
  /** The session it was opened in: a new one retires it, and what it would submit is ignored. */
  epoch: number;
  draft: Draft;
}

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

/** The server's text of the fields somebody typed into, as a conflict shows it next to theirs. */
function conflictText(typed: Texts, server: Draft | undefined): string {
  if (!server) return "";
  return [typed.source !== undefined ? server.source : undefined, typed.translation !== undefined ? server.translation : undefined]
    .filter((t) => t !== undefined).join(" / ") || "(empty)";
}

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
    // A page still in the pipeline, or claimed by a run that will start it over, gets its lines when that is done
    refetchInterval: (query) => (query.state.data?.pages.some((page) => page.status === "queued" || page.status === "running" || page.awaits_start_over) ? 3000 : false),
  });
  const script = scriptQ.data;
  const stored = useMemo(() => (script ? flattenScript(script) : []), [script]);

  // Edits live in the session's store, not here: leaving for the canvas and coming back finds them as they were
  const edits = useSyncExternalStore(scriptEdits.subscribe, scriptEdits.getSnapshot);
  const epoch = useSyncExternalStore(scriptEdits.subscribe, scriptEdits.getEpoch);
  useEffect(() => {
    scriptEdits.connect({
      send: async (pageId, lineId, body) => {
        const detail = await updateBlock(pageId, lineId, body);
        const block = detail.blocks.find((b) => b.id === lineId);
        if (!block) throw new Error("this line is no longer on its page");
        return block;
      },
      saved: async (pageId, block) => {
        // A fetch of a script showing this page that started before the save would land after it with the old line.
        // Only those: another chapter's first fetch has nothing to put back, and stopping it would leave it empty
        const showing = qc.getQueriesData<Script>({ queryKey: ["script"] })
          .filter(([, data]) => data?.pages.some((page) => page.id === pageId))
          .map(([queryKey]) => queryKey);
        await Promise.all(showing.map((queryKey) => qc.cancelQueries({ queryKey, exact: true })));
        qc.setQueriesData<Script>({ queryKey: ["script"] }, (current) => current && withSavedBlock(current, pageId, block));
        // A script's first fetch may show this page too (a workspace page filed into a chapter) and may have read it
        // before the save: fetched again, so what it lands with is from after it
        void qc.invalidateQueries({ queryKey: ["script"], predicate: (query) => query.state.data === undefined && query.state.fetchStatus === "fetching" });
        // The canvas's copy of the page gets the same block, and is read again when it is next shown
        qc.setQueryData<StudioPageDetail>(["studio-page", pageId], (current) =>
          current && { ...current, blocks: current.blocks.map((b) => (b.id === block.id ? block : b)) });
        void qc.invalidateQueries({ queryKey: ["studio-page", pageId] });
      },
      isConflict: (error) => error instanceof ApiError && error.status === 409,
      conflict: (_pageId, message) => {
        toast.error(message);
        void qc.invalidateQueries({ queryKey: ["script"] });
      },
    });
  }, [qc, toast]);

  const lines = useMemo(() => withEdits(stored, edits), [stored, edits]);
  /** The server's text of each line, without what was typed: what typing starts from, and what a conflict is shown against. */
  const storedText = useMemo(() => new Map(stored.map((entry) => [entry.key, { source: entry.line.source_text ?? "", translation: entry.line.translated_text ?? "" }])), [stored]);
  const indexOfStored = useMemo(() => new Map(stored.map((entry, i) => [entry.key, i])), [stored]);
  /** Typed text whose line isn't on its page any more (deleted, or the page started over): kept to copy or discard. */
  const orphans = useMemo(() => {
    const pages = new Map(script?.pages.map((page) => [page.id, page.number]) ?? []);
    return [...edits].filter(([key, edit]) => pages.has(edit.pageId) && !storedText.has(key)
      && (edit.typed.source !== undefined || edit.typed.translation !== undefined))
      .map(([key, edit]) => ({ key, edit, pageNumber: pages.get(edit.pageId) ?? 0 }));
  }, [edits, script?.pages, storedText]);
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

  /**
   * The open line's fields: which line they belong to (by key, never by place), the field with the keyboard, what is
   * typed, and what the line showed when they opened — a field still equal to that wasn't touched, and isn't sent.
   */
  const [editor, setEditor] = useState<Editor | null>(null);
  // Another session (signed out, or in as somebody else) retires the open fields: what they hold isn't this session's
  if (editor && editor.epoch !== epoch) setEditor(null);
  /** The last line was confirmed: say so once the server has taken it and nothing is left to confirm. */
  const [announceDone, setAnnounceDone] = useState(false);
  const [skipExcluded, setSkipExcluded] = useState(true);
  const [showKeys, setShowKeys] = useState(false);

  /** Whether a line can be changed now; a line of a page in the pipeline, finalized or about to start over can't. */
  const editable = (entry: FlatLine | undefined): entry is FlatLine & { page: { read_only: null } } => entry !== undefined && entry.page.read_only === null;

  /**
   * Closes the open fields. What was changed in them goes to the store — to be saved, or, when the line can't be
   * changed now or is gone, kept with the reason — and with `confirm`, the line is confirmed as it was shown.
   */
  const closeEditor = useCallback((options: { confirm?: boolean } = {}) => {
    if (!editor) return;
    setEditor(null);
    const texts: Texts = {
      ...(editor.draft.source !== editor.opened.source ? { source: editor.draft.source } : {}),
      ...(editor.draft.translation !== editor.opened.translation ? { translation: editor.draft.translation } : {}),
    };
    const changed = texts.source !== undefined || texts.translation !== undefined;
    const entry = lines[indexOf.get(editor.key) ?? -1];
    if (!entry || !editable(entry)) {
      if (!changed) return;
      const reason = entry ? `page ${entry.page.number} can't be changed now: ${entry.page.read_only}` : "this line is no longer on its page";
      scriptEdits.hold(editor.epoch, editor.pageId, editor.lineId, texts, editor.rev, reason);
      toast.error(`Not saved — ${reason}. What you typed is kept ${entry ? "on the line" : "at the top of the script"}.`);
      return;
    }
    if (options.confirm) scriptEdits.submit(editor.epoch, editor.pageId, editor.lineId, texts, editor.rev, { kind: "confirm", rev: editor.rev });
    else if (changed) scriptEdits.submit(editor.epoch, editor.pageId, editor.lineId, texts, editor.rev, { kind: "save" });
  }, [editor, lines, indexOf, toast]);

  /** Opens a line's fields, starting from what it shows (or from `translation`, an offer being taken). */
  const startEditing = useCallback((index: number, field: Field, translation?: string) => {
    const entry = lines[index];
    if (!editable(entry)) {
      if (entry !== undefined) toast.info(`Page ${entry.page.number} can't be changed now: ${entry.page.read_only}`);
      return;
    }
    const opened = { source: entry.line.source_text ?? "", translation: entry.line.translated_text ?? "" };
    // The revision of the text shown: the server's, or, over typed text, the one that text is written over
    setEditor({
      key: entry.key, pageId: entry.page.id, lineId: entry.line.id, field, opened, rev: entry.line.text_rev, epoch: scriptEdits.getEpoch(),
      draft: { ...opened, translation: translation ?? opened.translation },
    });
  }, [lines, toast]);

  /** Goes to another line; open fields are closed (and saved) first, and with `keepEditing` open on the new one. */
  const moveTo = useCallback((index: number, keepEditing = false) => {
    if (index === active || index < 0) return;
    const field = editor?.field ?? null;
    closeEditor();
    setActive(index);
    if (keepEditing && field !== null) startEditing(index, field);
  }, [active, editor, closeEditor, setActive, startEditing]);

  const confirmAndNext = useCallback(() => {
    const entry = lines[active];
    if (!editable(entry)) {
      closeEditor();
      if (entry !== undefined) toast.info(`Page ${entry.page.number} can't be changed now: ${entry.page.read_only}`);
      return;
    }
    const wasEditing = editor?.key === entry.key ? editor.field : null;
    if (wasEditing !== null) closeEditor({ confirm: true });
    else {
      closeEditor();
      // What the reviewer is looking at is what they confirm: both texts, at the revision shown
      const rev = entry.line.text_rev;
      if (!entry.line.confirmed) scriptEdits.submit(scriptEdits.getEpoch(), entry.page.id, entry.line.id, {}, rev, { kind: "confirm", rev });
    }
    const next = nextAwaiting(lines, active);
    if (next === null) {
      // Said once the server has taken the last of them, and nothing is left to confirm (see the effect below)
      setAnnounceDone(true);
      return;
    }
    setActive(next);
    // Typing goes on into the next line, as it would in a translation grid
    if (wasEditing !== null) startEditing(next, wasEditing);
  }, [lines, active, editor, closeEditor, setActive, startEditing, toast]);

  // "Every line is confirmed" only once nothing is on its way and nothing is left to confirm; a failure says otherwise
  useEffect(() => {
    if (!announceDone) return;
    const pending = [...edits.values()];
    if (pending.some((edit) => edit.failed !== null)) {
      setAnnounceDone(false);
      return;
    }
    if (pending.some((edit) => edit.busy)) return;
    setAnnounceDone(false);
    if (nextAwaiting(lines, -1) === null) toast.success("Every line is confirmed");
  }, [announceDone, edits, lines, toast]);

  const offers = useMemo(() => {
    const remembered = script?.remembered ?? [];
    return lines.map((_, i) => offeredTranslation(lines, i, remembered));
  }, [lines, script?.remembered]);

  const openOnCanvas = useCallback((entry: FlatLine) => {
    closeEditor();
    void navigate(`/studio/pages/${entry.page.id}?block=${entry.line.id}`);
  }, [closeEditor, navigate]);

  // A refresh that takes away the open line's row closes its fields: what was typed is kept on that line, in the
  // store, and never shown in another row
  useEffect(() => {
    if (editor && !indexOf.has(editor.key)) closeEditor();
  }, [editor, indexOf, closeEditor]);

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
            // Only what the row shows: a confirmed line offers nothing
            const offer = offers[active];
            if (entry && offerShown(offer, entry.line)) startEditing(active, "translation", offer.en);
            return true;
          }
          case "u":
            // Typed text not saved yet goes along with it, as with every request about the line
            if (editable(entry) && (entry.line.confirmed || edits.has(entry.key))) scriptEdits.submit(scriptEdits.getEpoch(), entry.page.id, entry.line.id, {}, entry.line.text_rev, { kind: "unconfirm" });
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
  }, [lines, active, skipExcluded, offers, edits, confirmAndNext, moveTo, startEditing, openOnCanvas]);

  /** Keys inside the open line's fields: everything else is typing. */
  const onFieldKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composing(e)) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      confirmAndNext();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeEditor();
    } else if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      moveTo(stepLine(lines, active, e.key === "ArrowDown" ? 1 : -1, { skipExcluded }), true);
    }
  };

  // The keyboard follows the line: its row, or the field being typed into
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const activeEntry = lines[active];
  const editingField = editor && editor.key === activeEntry?.key ? editor.field : null;
  useEffect(() => {
    if (!activeEntry) return;
    const row = rowRefs.current.get(activeEntry.key);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    const field = editingField !== null ? row.querySelector<HTMLTextAreaElement>(`textarea[data-field="${editingField}"]`) : null;
    (field ?? row).focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the line's key: a new copy of the same line must not scroll or focus again
  }, [activeEntry?.key, editingField]);

  const registerRow = useCallback((key: string, element: HTMLLIElement | null) => {
    if (element) rowRefs.current.set(key, element);
    else rowRefs.current.delete(key);
  }, []);

  // What the rows call, kept the same object from render to render so a row is drawn again only when its own line
  // changes: typing into one line must not redraw the hundreds of others. Each call reaches the latest state.
  const latest = useRef({ lines, active, stored, indexOfStored, moveTo, startEditing, closeEditor, openOnCanvas, onFieldKeyDown });
  useLayoutEffect(() => {
    latest.current = { lines, active, stored, indexOfStored, moveTo, startEditing, closeEditor, openOnCanvas, onFieldKeyDown };
  });
  // Leaving the view with a line open hands what was typed to the store, as leaving the field does
  useEffect(() => () => latest.current.closeEditor(), []);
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
    leave: () => latest.current.closeEditor(),
    fieldKeyDown: (e) => latest.current.onFieldKeyDown(e),
    draft: (key, draft) => setEditor((current) => (current && current.key === key ? { ...current, draft } : current)),
    register: registerRow,
    retry: (index) => {
      const entry = latest.current.lines[index];
      // After a conflict the reviewer is shown the line's new text beside theirs: saving is over that text only
      const server = entry && latest.current.stored[latest.current.indexOfStored.get(entry.key) ?? -1];
      if (entry) scriptEdits.retry(entry.page.id, entry.line.id, server?.line.text_rev);
    },
    discard: (index) => {
      const entry = latest.current.lines[index];
      if (!entry) return;
      setEditor((current) => (current?.key === entry.key ? null : current));
      scriptEdits.discard(entry.page.id, entry.line.id);
      void qc.invalidateQueries({ queryKey: ["script"] });
    },
  }), [registerRow, qc]);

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

      <div className="min-h-0 flex-1 overflow-y-auto hud-clear px-4 py-3">
        {orphans.length > 0 && (
          <section aria-label="Unsaved text from lines no longer on the page" className="mb-4 rounded-lg border border-amber-700/60 bg-amber-950/20 p-3 text-xs">
            <h2 className="mb-2 font-semibold text-amber-300">Unsaved text from lines no longer on the page</h2>
            <ul className="space-y-2">
              {orphans.map(({ key, edit, pageNumber }) => {
                const text = [edit.typed.source, edit.typed.translation].filter((t) => t !== undefined).join("\n");
                return (
                  <li key={key} className="flex items-start gap-3">
                    <span className="shrink-0 text-gray-400">Page {pageNumber}, line #{edit.lineId}</span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-gray-200">{text}</span>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard.writeText(text).then(() => toast.success("Copied"), () => toast.error("Couldn't copy"))}
                      className="rounded border border-gray-600 px-1.5 text-gray-300 hover:bg-gray-800"
                    >
                      Copy
                    </button>
                    <button type="button" onClick={() => scriptEdits.discard(edit.pageId, edit.lineId)} className="text-gray-400 hover:text-gray-100">Discard</button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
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
                      editing={editor?.key === key ? editor.field : null}
                      draft={editor?.key === key ? editor.draft : null}
                      offer={offers[index] ?? null}
                      saving={edits.get(key)?.busy ?? false}
                      failure={edits.get(key)?.busy ? null : (edits.get(key)?.failed?.message ?? null)}
                      conflict={edits.get(key)?.failed?.conflict ? conflictText(edits.get(key)?.typed ?? {}, storedText.get(key)) : null}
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
  draft: (key: string, draft: Draft) => void;
  register: (key: string, element: HTMLLIElement | null) => void;
  retry: (index: number) => void;
  discard: (index: number) => void;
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
  /** After a conflict: the line's text on the server now, shown beside what was typed; Retry saves over exactly that. */
  conflict: string | null;
  actions: RowActions;
}

/**
 * Whether a row would be drawn the same. The script is rebuilt after every save, but a line or page nobody touched
 * keeps its object, and an offer is compared by what it says: so a save redraws the rows of its own page, not all.
 */
function sameRow(a: RowProps, b: RowProps): boolean {
  return a.index === b.index && a.entry.line === b.entry.line && a.entry.page === b.entry.page
    && a.active === b.active && a.editing === b.editing && a.draft === b.draft && a.saving === b.saving && a.failure === b.failure && a.conflict === b.conflict && a.actions === b.actions
    && a.offer?.en === b.offer?.en && a.offer?.confirmed === b.offer?.confirmed && a.offer?.page === b.offer?.page;
}

/** One line: its picture, its Japanese, its English, and where it stands. Only the open line has text fields. */
const ScriptRow = memo(function ScriptRow({ index, entry, active, editing, draft, offer, saving, failure, conflict, actions }: RowProps) {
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
        onChange={(e) => draft && actions.draft(entry.key, which === "source" ? { ...draft, source: e.target.value } : { ...draft, translation: e.target.value })}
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
        {offerShown(offer, line) && (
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
            {conflict !== null && <span className="max-w-48 text-right text-gray-400">Now on the page: {conflict}</span>}
            <span className="flex gap-2">
              <button type="button" onClick={() => actions.retry(index)} className="rounded border border-red-500/60 px-1.5 text-red-300 hover:bg-red-950">
                {conflict !== null ? "Save mine" : "Retry"}
              </button>
              <button type="button" onClick={() => actions.discard(index)} className="text-gray-400 hover:text-gray-100" title="Show what the server holds instead">Discard</button>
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
