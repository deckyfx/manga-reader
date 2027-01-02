import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Loader2, Plus } from "lucide-react";
import { createSeries, listSeries } from "../api";
import { initialActive, seriesOptions, stepActive, type SeriesEntry, type SeriesOption } from "../lib/series-choice";

/** The longest title a series can be made with, as the server allows. */
const MAX_TITLE = 200;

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
  /** Told while a new series is being made, so what depends on the choice can wait for it. */
  onMaking?: (making: boolean) => void;
}) {
  const qc = useQueryClient();
  // Asked as the library, not as a reader: an adult series is as much a series to translate for
  const seriesQ = useQuery({ queryKey: ["series", {}, "library"], queryFn: () => listSeries({ library: true }) });
  const makeM = useMutation({
    mutationFn: (title: string) => createSeries({ title }),
    onSuccess: (made) => {
      void qc.invalidateQueries({ queryKey: ["series"] });
      onChange(made.series.id);
    },
  });
  const making = makeM.isPending;
  useEffect(() => onMaking?.(making), [making, onMaking]);

  return (
    <div className="space-y-1">
      <SeriesCombobox
        list={seriesQ.data ?? []}
        value={value}
        onChange={onChange}
        onCreate={(title) => makeM.mutate(title)}
        // Not while one is being made: its answer would choose it after all, over whatever was chosen since
        disabled={disabled || seriesQ.isLoading || making}
        busy={making}
        id={id}
      />
      {makeM.error && <p className="text-xs text-red-400">{makeM.error.message}</p>}
      {seriesQ.error && <p className="text-xs text-red-400">The series couldn't be loaded: {seriesQ.error.message}</p>}
    </div>
  );
}

/**
 * A text field that filters the series as it is typed into, over a list moved through with ↑ / ↓ and picked with
 * Enter or a click (the ARIA combobox pattern, focus staying in the field). "Create “…”" makes a series by what was
 * typed. The list is a manual popover, so it is drawn in the top layer: a dialog's scrolling body can't clip it.
 * Escape closes the list (not the dialog around it), a press outside closes it, and Tab leaves without choosing.
 */
export function SeriesCombobox({ list, value, onChange, onCreate, disabled, busy, id }: {
  list: readonly SeriesEntry[];
  value: number | null;
  onChange: (seriesId: number | null) => void;
  onCreate: (title: string) => void;
  disabled: boolean;
  /** A series is being made: shown as a spinner in the field. */
  busy: boolean;
  id?: string;
}) {
  const base = useId();
  const listId = `${base}-list`;
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  /** What was typed since the list opened; null while the field just shows the choice. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(-1);

  const options = useMemo(() => seriesOptions(list, query ?? ""), [list, query]);
  const chosen = value === null ? null : list.find((entry) => entry.id === value);
  const shown = query ?? (value === null ? "" : chosen?.title ?? "");

  const close = useCallback(() => {
    setOpen(false);
    setQuery(null);
    setActive(-1);
  }, []);

  const openList = () => {
    if (open || disabled) return;
    setOpen(true);
    setActive(initialActive(seriesOptions(list, ""), value, false));
  };

  const choose = (option: SeriesOption | undefined) => {
    if (!option) return;
    close();
    if (option.kind === "none") onChange(null);
    else if (option.kind === "series") onChange(option.id);
    else if (option.title !== "") onCreate(option.title.slice(0, MAX_TITLE));
  };

  // A press anywhere but the field and its list closes it. The list is a child of the wrapper in the document even
  // while it is drawn in the top layer, so one `contains` covers both
  useEffect(() => {
    if (!open) return;
    const onPress = (e: PointerEvent) => {
      if (e.target instanceof Node && wrapRef.current?.contains(e.target)) return;
      close();
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [open, close]);

  // Disabled while open (a request started): nothing can be typed or picked, so the list goes
  useEffect(() => {
    if (disabled && open) close();
  }, [disabled, open, close]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // While an input method is composing (a Japanese title), Enter confirms the word and the arrows pick its
    // candidates: none of them is the picker's. 229 is what some browsers report for such a key
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        openList();
        return;
      }
      // Alt+↑ closes, as a native select does; Alt+↓ only opens
      if (e.altKey) {
        if (e.key === "ArrowUp") close();
        return;
      }
      setActive((at) => stepActive(at, options.length, e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter") {
      // Closed, Enter is the form's (it submits it); open, it picks
      if (!open) return;
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === "Escape") {
      if (!open) return;
      // The dialog leaves this Escape alone (`data-closes-on-escape` while open); nothing else should act on it either
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      if (open) close();
    }
  };

  return (
    <div ref={wrapRef} className="relative" data-closes-on-escape={open ? "" : undefined}>
      <input
        ref={inputRef}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? `${base}-option-${active}` : undefined}
        value={shown}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          // Typed: the best match; emptied: "No series", so clearing the field and pressing Enter takes the series off
          setActive(initialActive(seriesOptions(list, e.target.value), value, true));
        }}
        onClick={openList}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          // Focus moving within the picker isn't leaving it
          if (e.relatedTarget instanceof Node && wrapRef.current?.contains(e.relatedTarget)) return;
          if (open) close();
        }}
        disabled={disabled}
        maxLength={MAX_TITLE}
        placeholder={value === null ? "No series — type to find or make one" : "Type to find a series"}
        autoComplete="off"
        spellCheck={false}
        className="w-full rounded-lg border border-gray-700 bg-gray-950 py-2 pl-3 pr-9 text-sm text-gray-100 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
      />
      {/* Only a sign that it opens: a press on it lands on the field, which opens the list. Not a button, which a
          dialog's Tab would stop at between the field and whatever follows it */}
      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-0 flex w-9 items-center justify-center text-gray-500">
        {busy ? <Loader2 size={14} className="animate-spin" /> : <ChevronDown size={14} className={open ? "rotate-180" : ""} />}
      </span>
      {open && (
        <SeriesListbox
          id={listId}
          base={base}
          anchor={inputRef}
          options={options}
          active={active}
          value={value}
          onHover={setActive}
          onPick={(index) => choose(options[index])}
        />
      )}
    </div>
  );
}

/** Tallest the list may grow, and the least room below the field before it opens above instead. */
const LIST_MAX = 288;
const LIST_MIN_BELOW = 160;

/** The combobox's list: a manual popover placed under its field (or over it, near the bottom of the window). */
function SeriesListbox({ id, base, anchor, options, active, value, onHover, onPick }: {
  id: string;
  base: string;
  anchor: React.RefObject<HTMLInputElement | null>;
  options: readonly SeriesOption[];
  active: number;
  value: number | null;
  onHover: (index: number) => void;
  onPick: (index: number) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });

  // Into the top layer on mount. Manual, not auto: an auto popover would close itself on a press on its own field,
  // and would close any other auto popover open on the page
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof list.showPopover !== "function") return;
    list.showPopover();
    return () => {
      if (list.matches(":popover-open")) list.hidePopover();
    };
  }, []);

  // Kept against the field: anchor positioning isn't in every browser yet, so it is measured, again whenever anything
  // scrolls (the dialog's body included: capture catches every scroller) or the window changes size
  useLayoutEffect(() => {
    const measure = () => {
      const field = anchor.current;
      if (!field) return;
      const box = field.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 8;
      const above = box.top - 8;
      const up = below < LIST_MIN_BELOW && above > below;
      setPlace({
        left: box.left,
        width: box.width,
        maxHeight: Math.min(LIST_MAX, up ? above : below),
        ...(up ? { bottom: window.innerHeight - box.top + 4, top: "auto" } : { top: box.bottom + 4, bottom: "auto" }),
      });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [anchor]);

  // The active line stays in sight as the arrows move it
  useEffect(() => {
    if (active < 0) return;
    document.getElementById(`${base}-option-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, base]);

  return (
    <ul
      ref={listRef}
      id={id}
      role="listbox"
      popover="manual"
      aria-label="Series"
      // Keeps focus in the field, on a line or the scrollbar alike: the list is never focused, only pointed at by
      // aria-activedescendant, and the field's blur would close it
      onMouseDown={(e) => e.preventDefault()}
      style={{ position: "fixed", right: "auto", margin: 0, ...place }}
      // z-index only matters where there is no top layer (no popover support): above the dialog's backdrop
      className="z-[110] overflow-y-auto rounded-lg border border-gray-700 bg-gray-900 p-1 text-sm text-gray-100 shadow-xl"
    >
      {options.map((option, index) => {
        const selected = option.kind === "none" ? value === null : option.kind === "series" && option.id === value;
        return (
          <li
            key={option.kind === "series" ? option.id : option.kind}
            id={`${base}-option-${index}`}
            role="option"
            aria-selected={selected}
            onMouseMove={() => index !== active && onHover(index)}
            onClick={() => onPick(index)}
            className={`flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 ${index === active ? "bg-indigo-600/30 text-gray-50" : ""} ${
              selected ? "font-medium text-indigo-200" : ""
            }`}
          >
            {option.kind === "none" && <span className="text-gray-400">No series</span>}
            {option.kind === "series" && <span className="break-words">{option.title}</span>}
            {option.kind === "create" && (
              <>
                <Plus size={13} className="shrink-0 text-indigo-300" aria-hidden />
                <span className="min-w-0 break-words">Create “{option.title}”</span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
