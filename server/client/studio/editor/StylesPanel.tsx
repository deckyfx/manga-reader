/**
 * The workspace's named lettering styles in the page editor's side panel: made, renamed, reordered, given a new look
 * and deleted, and applied to the selected block. A new look shows on this page at once and marks the render stale on
 * every page that uses the style, which are burned again only when somebody does it.
 */
import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, ChevronRight, Loader2, Palette, Pencil, Trash2 } from "lucide-react";
import { addPresetStyles, createStyle, deleteStyle, updateStyle, type NamedStyle, type StudioPageDetail, type StyleLook } from "../../api";
import { useConfirm } from "../../components/ConfirmDialog";
import { compactStyle, LookFields, useDebouncedSave } from "./StyleEditor";
import { useLettering } from "./lettering-context";

/** Every page's lettering may use a style just changed: the open page and any cached one are read again. */
const refreshPages = (qc: ReturnType<typeof useQueryClient>) => qc.invalidateQueries({ queryKey: ["studio-page"] });

export function StylesPanel({ pageId, selectedBlock, disabled, trackSave }: {
  pageId: string;
  /** The block a style is applied to with its button (and the keys 1–9). */
  selectedBlock: number | null;
  disabled: boolean;
  trackSave: (save: Promise<unknown>) => void;
}) {
  const { styles: all, workspaceId, applyStyle } = useLettering();
  const styles = all.filter((style) => style.workspace_id === workspaceId);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const qc = useQueryClient();
  const createM = useMutation({
    mutationFn: (newName: string) => createStyle(workspaceId ?? 0, newName),
    onSuccess: (_style, submitted) => {
      // Only the name that was made: one typed since stays, to be added next
      setName((current) => (current.trim() === submitted ? "" : current));
      void refreshPages(qc);
    },
  });
  const presetsM = useMutation({ mutationFn: () => addPresetStyles(workspaceId ?? 0), onSuccess: () => void refreshPages(qc) });
  const moveUpM = useMutation({
    // The keys follow the order: the list is numbered again with the two swapped, and only what moved is saved
    mutationFn: async (index: number) => {
      const order = [...styles];
      [order[index - 1], order[index]] = [order[index]!, order[index - 1]!];
      for (const [position, style] of order.entries()) {
        if (style.sort_order !== position + 1) await updateStyle(workspaceId ?? 0, style.id, { sort_order: position + 1 });
      }
    },
    onSettled: () => void refreshPages(qc),
  });

  return (
    <div className="pt-2 border-t border-gray-800 space-y-2">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 text-xs text-gray-400 hover:text-gray-200"
        title="Named lettering styles: change one and every block in it follows"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Palette size={13} /> Styles
        {styles.length > 0 && <span className="text-gray-500">{styles.length}</span>}
      </button>
      {open && (workspaceId === null ? (
        <p className="text-xs text-gray-500">Styles belong to a workspace. Put this page in one to letter it in named styles.</p>
      ) : (
        <div className="space-y-1.5 text-xs">
          {styles.length === 0 && <p className="text-gray-500">No styles yet. A style is a look — font, size, colours — that blocks follow.</p>}
          {styles.map((style, index) => (
            <StyleRow
              key={style.id}
              pageId={pageId}
              workspaceId={workspaceId}
              style={style}
              index={index}
              onMoveUp={index > 0 && !moveUpM.isPending ? () => moveUpM.mutate(index) : undefined}
              canApply={selectedBlock !== null && !disabled}
              onApply={() => selectedBlock !== null && applyStyle(selectedBlock, style.id)}
              disabled={disabled}
              trackSave={trackSave}
            />
          ))}
          <form
            className="flex items-center gap-1.5 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) createM.mutate(name.trim());
            }}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder="New style name"
              aria-label="New style name"
              className="min-w-0 flex-1 bg-gray-950 border border-gray-700 rounded px-2 py-1 focus:outline-none focus:border-violet-500"
            />
            <button type="submit" disabled={!name.trim() || createM.isPending} className="rounded bg-gray-800 px-2 py-1 text-gray-200 hover:bg-gray-700 disabled:opacity-40">
              Add
            </button>
          </form>
          <button
            type="button"
            disabled={presetsM.isPending}
            onClick={() => presetsM.mutate()}
            title="Dialogue, Shout, Whisper, Thought, Narration and SFX — those this workspace has no style of that name for"
            className="text-gray-400 hover:text-gray-50 disabled:opacity-40"
          >
            Add the usual six
          </button>
          {(createM.error ?? presetsM.error ?? moveUpM.error) && <p className="text-red-400">{(createM.error ?? presetsM.error ?? moveUpM.error)?.message}</p>}
        </div>
      ))}
    </div>
  );
}

/** One style: its key, name and use; opened, its name and look can be changed. */
function StyleRow({ pageId, workspaceId, style, index, onMoveUp, canApply, onApply, disabled, trackSave }: {
  pageId: string;
  workspaceId: number;
  style: NamedStyle;
  index: number;
  /** Swaps it with the style above; absent for the first, or while a move is saved. */
  onMoveUp: (() => void) | undefined;
  canApply: boolean;
  onApply: () => void;
  disabled: boolean;
  trackSave: (save: Promise<unknown>) => void;
}) {
  const { installedFonts, builtInFonts, registerFlush, whenSaved, holdStyle } = useLettering();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(style.name);
  /** The name field holds an edit of somebody's here, not yet saved: a refreshed name mustn't replace it. */
  const renaming = useRef(false);
  // Renamed elsewhere (another editor, another tab): the field follows, unless it is being edited here
  useEffect(() => {
    if (!renaming.current) setName(style.name);
  }, [style.name]);
  const qc = useQueryClient();
  const confirm = useConfirm();
  /** The look scheduled for saving: later edits build on it, not on a refresh that may come back before it lands. */
  const draft = useRef<{ look: StyleLook } | null>(null);
  const look = draft.current?.look ?? style.style;

  /** Shows the look on this page at once; the save replaces it with the server's answer. */
  const preview = (next: StyleLook) => qc.setQueryData<StudioPageDetail>(["studio-page", pageId], (current) =>
    current && { ...current, styles: current.styles.map((s) => (s.id === style.id ? { ...s, style: next } : s)) });
  const { schedule, flush, saving, error } = useDebouncedSave<StyleLook>(
    500,
    (next) => updateStyle(workspaceId, style.id, { style: next }).then(() => refreshPages(qc)).finally(() => {
      if (draft.current?.look === next) draft.current = null;
    }),
    trackSave,
    () => void refreshPages(qc),
  );
  // An action (deleting this style, Burn lettering) sends a look still in its pause first
  useEffect(() => registerFlush(flush), [registerFlush, flush]);
  /** Deleting it: from the confirmation until the delete has answered, its look and its blocks' looks are held. */
  const [deleting, setDeleting] = useState(false);

  const change = (patch: Partial<StyleLook>) => {
    const next = (compactStyle({ ...look, ...patch }) ?? {}) as StyleLook;
    draft.current = { look: next };
    preview(next);
    schedule(next);
  };

  /** Counts edits of the name field, so a rename that ends only lets go of the field when nothing newer was typed. */
  const nameEdit = useRef(0);
  /**
   * The name last sent and not yet answered: what the server will have once the renames waiting are in. A name typed
   * is compared with it (not with `style.name`, which lags until the refresh), so going back to the shown name while
   * another rename is under way is saved too. `release` is the field's edit that its landing lets go of: typing away
   * and back to the name on its way leaves the field to that rename rather than sending it twice.
   */
  const sent = useRef<{ name: string; edit: number; release: number } | null>(null);
  const renameM = useMutation({
    mutationFn: ({ newName }: { newName: string; edit: number }) => updateStyle(workspaceId, style.id, { name: newName }),
    // One style's renames reach the server in the order they were made, so an older one can't land last
    scope: { id: `style-rename-${style.id}` },
    onSuccess: () => void refreshPages(qc),
    onError: (_error, { edit }) => {
      if (edit === nameEdit.current) setName(style.name);
    },
    onSettled: (_data, _error, { edit }) => {
      const latest = sent.current;
      if (latest?.edit === edit) {
        sent.current = null;
        if (latest.release === nameEdit.current) renaming.current = false;
      } else if (edit === nameEdit.current) renaming.current = false;
    },
  });
  const deleteM = useMutation({ mutationFn: () => deleteStyle(workspaceId, style.id) });
  const remove = async () => {
    const used = style.blocks > 0
      ? `${style.blocks} block${style.blocks === 1 ? "" : "s"} on ${style.pages} page${style.pages === 1 ? "" : "s"} use it. They keep its look as their own and stop following it; nothing needs burning again.`
      : "No block uses it.";
    if (!(await confirm({ title: `Delete the style “${style.name}”?`, message: used, confirmLabel: "Delete style", danger: true }))) return;
    setDeleting(true);
    const letGo = holdStyle(style.id);
    try {
      // Its blocks keep the look they have on the server when it goes: this style's look and any block edits still
      // being saved go first. If one of those fails, the style stays and the row says why. A save that failed before
      // and was reported is over, and doesn't stand in the way
      await whenSaved();
      await deleteM.mutateAsync();
      // Its blocks stay held until the page shows them with the look they were given, so an edit made now builds on it
      await refreshPages(qc);
    } catch {
      // Shown by the failed save, or by the delete
    } finally {
      letGo();
      setDeleting(false);
    }
  };
  const failure = error ?? renameM.error?.message ?? deleteM.error?.message;

  return (
    <div className="rounded-md border border-gray-800 bg-gray-950/40">
      <div className="flex items-center gap-1.5 px-2 py-1">
        <kbd className="w-4 text-center text-[10px] text-gray-500" title={index < 9 ? `Key ${index + 1} letters the selected block in it` : undefined}>
          {index < 9 ? index + 1 : ""}
        </kbd>
        <span className="min-w-0 flex-1 truncate text-gray-200">{style.name}</span>
        <span className="text-[11px] text-gray-500" title={`${style.pages} page${style.pages === 1 ? "" : "s"}`}>
          {style.blocks} block{style.blocks === 1 ? "" : "s"}
        </span>
        {saving && <Loader2 size={11} className="animate-spin text-gray-500" />}
        <button type="button" disabled={!canApply} onClick={onApply} title="Letter the selected block in this style" className="rounded px-1.5 py-0.5 text-sky-300 hover:bg-gray-800 disabled:opacity-30">
          Apply
        </button>
        <button type="button" onClick={() => setEditing(!editing)} aria-expanded={editing} title="Change its name or look" className="p-1 rounded text-gray-400 hover:text-gray-50 hover:bg-gray-800">
          <Pencil size={12} />
        </button>
        <button
          type="button"
          disabled={disabled || !onMoveUp}
          onClick={onMoveUp}
          title="Move up (the keys follow the order)"
          className="p-1 rounded text-gray-400 hover:text-gray-50 hover:bg-gray-800 disabled:opacity-30"
        >
          <ArrowUp size={12} />
        </button>
        <button type="button" disabled={disabled || deleting} onClick={() => void remove()} title="Delete this style" className="p-1 rounded text-gray-400 hover:text-red-200 hover:bg-red-900/50 disabled:opacity-30">
          <Trash2 size={12} />
        </button>
      </div>
      {editing && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-2 px-2 pb-2 pt-1 text-gray-400">
          <label className="col-span-2 flex items-center justify-between gap-2">
            Name
            <input
              value={name}
              maxLength={60}
              disabled={disabled}
              onChange={(e) => {
                nameEdit.current += 1;
                renaming.current = true;
                setName(e.target.value);
              }}
              onBlur={() => {
                const typed = name.trim();
                const pending = sent.current;
                if (typed && typed !== (pending?.name ?? style.name)) {
                  sent.current = { name: typed, edit: nameEdit.current, release: nameEdit.current };
                  renameM.mutate({ newName: typed, edit: nameEdit.current });
                } else if (pending && typed === pending.name) {
                  // The name already on its way: the field is let go when it lands
                  sent.current = { ...pending, release: nameEdit.current };
                } else {
                  renaming.current = false;
                  setName(style.name);
                }
              }}
              className="min-w-0 flex-1 bg-gray-900 border border-gray-700 rounded px-1 py-0.5 text-gray-200"
            />
          </label>
          <LookFields shown={look} base={{}} onChange={change} disabled={disabled || deleting} installedFonts={installedFonts} builtInFonts={builtInFonts} />
          <p className="col-span-2 text-[11px] text-gray-500">
            A change shows here at once. Pages using this style need Burn lettering again; they are marked for it, not burned.
          </p>
        </div>
      )}
      {failure && <p className="px-2 pb-1.5 text-red-400">{failure}</p>}
    </div>
  );
}
