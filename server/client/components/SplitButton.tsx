import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

/** Another thing the button can do, offered from its caret. */
export interface SplitAction {
  key: string;
  label: string;
  hint?: string;
  onSelect: () => void;
  /** Destroys something: drawn in red. */
  danger?: boolean;
}

/** How wide a quiet button's menu is, so it can be placed to end at the caret. */
const QUIET_MENU_WIDTH = 240;

/**
 * A button with its main action, and a caret beside it for the others. The main half is whatever `children` is (a
 * submit button, say); the caret opens a menu. Keyboard: Enter, Space or ↓ on the caret opens it, ↑ ↓ move, Escape
 * closes it and gives focus back to the caret.
 */
export function SplitButton({ children, actions, label, disabled = false, quiet = false }: {
  children: ReactNode;
  actions: SplitAction[];
  label: string;
  disabled?: boolean;
  /** A small caret beside an icon button, rather than half of a solid one. */
  quiet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // A quiet one sits in small, clipped places (a page tile, a list row): its menu is placed on the screen instead
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const focusItem = (index: number) => itemRefs.current[(index + actions.length) % actions.length]?.focus();
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  /** Opens the menu, placed under the caret first when it is a quiet one. */
  const show = () => {
    if (quiet && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      setAt({ top: rect.bottom + 4, left: Math.max(8, Math.min(rect.right, window.innerWidth - 8) - QUIET_MENU_WIDTH) });
    }
    setOpen(true);
  };

  // Placed under the caret, then — once it is drawn and its height known — above it instead when the screen ends first,
  // before it is seen: a menu below the fold can't be scrolled to, since scrolling closes it
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!open || !quiet || !at || !menu || !trigger) return;
    const height = menu.getBoundingClientRect().height;
    const below = at.top + height <= window.innerHeight - 8;
    const above = Math.max(8, trigger.getBoundingClientRect().top - 4 - height);
    if (!below && above !== at.top) setAt({ ...at, top: above });
  }, [open, quiet, at]);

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
    // A menu placed on the screen would stay behind while what it belongs to scrolls away
    const onScroll = () => setOpen(false);
    if (quiet) window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, quiet]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    // Enter and Space are the button's own click
    if (e.key === "ArrowDown") {
      e.preventDefault();
      show();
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
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        className={quiet
          ? "flex items-center rounded px-0.5 text-gray-500 hover:bg-gray-800 hover:text-gray-200 disabled:opacity-40"
          : "flex items-center rounded-r-lg border-l border-indigo-400/40 bg-indigo-600 px-1.5 text-white hover:bg-indigo-500 disabled:opacity-40"}
      >
        <ChevronDown size={quiet ? 12 : 14} className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (!quiet || at) && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          style={quiet && at ? { position: "fixed", top: at.top, left: at.left, width: QUIET_MENU_WIDTH } : undefined}
          className={`${quiet ? "z-50" : "absolute right-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-2rem)]"} rounded-lg border border-gray-700 bg-gray-900 py-1 shadow-xl`}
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
              className={`flex w-full flex-col px-3 py-2 text-left text-sm outline-none ${
                action.danger ? "text-red-300 hover:bg-red-900/40 focus:bg-red-900/40" : "text-gray-200 hover:bg-gray-800 focus:bg-gray-800"
              }`}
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
