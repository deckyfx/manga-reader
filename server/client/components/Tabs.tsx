import { useId, useRef, type ReactNode } from "react";
import { useSearchParams } from "react-router";

/** One tab: what its button says and what its panel holds. */
export interface TabDef<Id extends string> {
  id: Id;
  label: ReactNode;
  panel: ReactNode;
}

/**
 * Tabs over panels (the ARIA tablist pattern). Arrow keys, Home and End move between the tabs and select as they go;
 * only the selected tab is in the Tab order, and it is underlined, not only coloured. Every panel stays mounted, the
 * others hidden, so something half typed in one is still there on coming back.
 */
export function Tabs<Id extends string>({ label, tabs, selected, onSelect, listClassName = "px-4", panelClassName = "p-4" }: {
  /** What the tab list is called, for a screen reader. */
  label: string;
  tabs: readonly TabDef<Id>[];
  selected: Id;
  onSelect: (id: Id) => void;
  /** Spacing of the tab strip. */
  listClassName?: string;
  /** Spacing of each panel. */
  panelClassName?: string;
}) {
  const base = useId();
  const refs = useRef(new Map<Id, HTMLButtonElement>());
  const move = (to: number) => {
    const next = tabs[(to + tabs.length) % tabs.length]!.id;
    onSelect(next);
    refs.current.get(next)?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const at = tabs.findIndex((entry) => entry.id === selected);
    if (e.key === "ArrowRight") move(at + 1);
    else if (e.key === "ArrowLeft") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(-1);
    else return;
    e.preventDefault();
  };
  return (
    <>
      <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className={`flex gap-1 border-b border-gray-800 ${listClassName}`}>
        {tabs.map((entry) => {
          const isSelected = entry.id === selected;
          return (
            <button
              key={entry.id}
              ref={(el) => {
                if (el) refs.current.set(entry.id, el);
                else refs.current.delete(entry.id);
              }}
              id={`${base}-tab-${entry.id}`}
              role="tab"
              type="button"
              aria-selected={isSelected}
              aria-controls={`${base}-panel-${entry.id}`}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => onSelect(entry.id)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                isSelected ? "border-indigo-400 font-semibold text-gray-50" : "border-transparent text-gray-400 hover:border-gray-600 hover:text-gray-200"
              }`}
            >
              {entry.label}
            </button>
          );
        })}
      </div>
      {tabs.map((entry) => (
        <div
          key={entry.id}
          id={`${base}-panel-${entry.id}`}
          role="tabpanel"
          aria-labelledby={`${base}-tab-${entry.id}`}
          hidden={entry.id !== selected}
          tabIndex={0}
          className={`outline-none ${panelClassName}`}
        >
          {entry.panel}
        </div>
      ))}
    </>
  );
}

/**
 * The selected tab kept in the address (`?tab=`), so a reload, Back or a shared link comes back to it. The first tab
 * (`ids[0]`) is the default and leaves the address clean; anything the address says that is no tab reads as it.
 */
export function useAddressTab<Id extends string>(ids: readonly Id[]): [Id, (next: Id) => void] {
  const [params, setParams] = useSearchParams();
  const fallback = ids[0]!;
  const asked = params.get("tab");
  const tab = ids.find((id) => id === asked) ?? fallback;
  const select = (next: Id) => {
    if (next === tab) return;
    setParams((current) => {
      const updated = new URLSearchParams(current);
      if (next === fallback) updated.delete("tab");
      else updated.set("tab", next);
      return updated;
    });
  };
  return [tab, select];
}
