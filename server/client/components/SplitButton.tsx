import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

/** Another thing the button can do, offered from its caret. */
export interface SplitAction {
  key: string;
  label: string;
  hint?: string;
  onSelect: () => void;
}

/**
 * A button with its main action, and a caret beside it for the others. The main half is whatever `children` is (a
 * submit button, say); the caret opens a menu. Keyboard: Enter, Space or ↓ on the caret opens it, ↑ ↓ move, Escape
 * closes it and gives focus back to the caret.
 */
export function SplitButton({ children, actions, label, disabled = false }: { children: ReactNode; actions: SplitAction[]; label: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuId = useId();

  const focusItem = (index: number) => itemRefs.current[(index + actions.length) % actions.length]?.focus();
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (open) focusItem(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A press anywhere outside closes it
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    // Enter and Space are the button's own click
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      // Not the dialog around it as well
      e.stopPropagation();
      close(true);
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const current = itemRefs.current.findIndex((item) => item === document.activeElement);
    if (e.key === "ArrowDown") focusItem(current + 1);
    else if (e.key === "ArrowUp") focusItem(current < 0 ? -1 : current - 1);
    else if (e.key === "Escape") {
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") close(false);
    else return;
    if (e.key !== "Tab") e.preventDefault();
  };

  return (
    <div ref={rootRef} className="relative flex items-stretch" data-closes-on-escape={open || undefined}>
      {children}
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        className="flex items-center rounded-r-lg border-l border-indigo-400/40 bg-indigo-600 px-1.5 text-white hover:bg-indigo-500 disabled:opacity-40"
      >
        <ChevronDown size={14} className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-gray-700 bg-gray-900 py-1 shadow-xl"
        >
          {actions.map((action, i) => (
            <button
              key={action.key}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              onClick={() => {
                close(true);
                action.onSelect();
              }}
              className="flex w-full flex-col px-3 py-2 text-left text-sm text-gray-200 outline-none hover:bg-gray-800 focus:bg-gray-800"
            >
              {action.label}
              {action.hint && <span className="text-xs text-gray-500">{action.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
