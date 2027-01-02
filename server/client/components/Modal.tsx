import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useDialogHold } from "../stores/dialog-hold";

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Buttons for the footer; the modal supplies the separator and spacing. */
  footer?: ReactNode;
  /** Tailwind max-width class for wider forms (default `max-w-lg`). */
  width?: string;
  /** Tailwind height class for a dialog that keeps one size whatever it shows (default: as tall as its content). */
  height?: string;
  /**
   * False when the content scrolls its own parts (a list beside a list): the body then lays it out as a column filling
   * the dialog and never scrolls as a whole. Default true.
   */
  scrollBody?: boolean;
}

/**
 * The app's dialog shell: a styled modal instead of the browser's native dialogs. Escape and a click on the backdrop
 * close it, Tab stays inside, and focus returns to whatever opened it.
 */
export function Modal({ title, onClose, children, footer, width = "max-w-lg", height = "", scrollBody = true }: ModalProps) {
  const titleId = useId();
  const frameRef = useRef<HTMLDivElement>(null);
  const held = useDialogHold((state) => state.reason);
  // Read by the key handler without making it a dependency: a new callback (a parent whose close depends on a request's
  // state) must not move focus again or forget what opened the dialog
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Once, when the dialog opens
  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => focusableIn(frameRef.current);
    focusable()[0]?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // An open menu inside the dialog closes itself first; the next Escape is the dialog's
        if (e.target instanceof Element && e.target.closest("[data-closes-on-escape]")) return;
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      } else if (e.key === "Tab") {
        const items = focusable();
        if (items.length === 0) return;
        const index = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(index + (e.shiftKey ? items.length - 1 : 1)) % items.length]?.focus();
      }
    };
    // Capture phase: the dialog takes keys before page shortcuts (the canvas's Delete, the reader's arrows)
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previouslyFocused?.focus();
    };
  }, []);

  // After every render: a control that had focus may have been disabled (a request started, a hold began) or removed
  // (a hold ended and the footer came back), and the browser leaves focus on the body. The first control still usable
  // takes it, so focus stays inside and Tab and Escape go on working
  useEffect(() => {
    const frame = frameRef.current;
    const active = document.activeElement;
    const lost = active === null || active === document.body || (frame?.contains(active) === true && active.matches(":disabled"));
    if (lost) focusableIn(frame)[0]?.focus();
  });

  // On the body, not where it was opened: a page that holds its controls (a disabled fieldset) must not hold the dialog's
  // own Close with them (a hold reaches dialogs through `useDialogHold`), and no ancestor's overflow or transform can
  // clip or move it
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={frameRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`w-full ${width} ${height} max-h-[90vh] flex flex-col rounded-xl border border-gray-800 bg-gray-900 shadow-xl`}
      >
        <div className="flex items-center gap-3 border-b border-gray-800 px-5 py-3">
          <h2 id={titleId} className="text-sm font-semibold text-gray-100">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="ml-auto rounded-md p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-50">
            <X size={16} />
          </button>
        </div>
        <div className={`min-h-0 flex-1 px-5 py-4 ${scrollBody ? "overflow-y-auto" : "flex flex-col overflow-hidden"}`}>
          {/* Held, what was typed stays in sight but nothing can be changed or sent, and the footer's actions give way to
              Close */}
          <fieldset disabled={held !== null} className="contents">{children}</fieldset>
        </div>
        {held !== null ? (
          <div className="flex items-center gap-3 border-t border-gray-800 px-5 py-3">
            <p className="text-sm text-amber-300">Couldn't confirm who is signed in ({held}), so this can't be sent until it is.</p>
            <button type="button" onClick={onClose} className="ml-auto shrink-0 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">
              Close
            </button>
          </div>
        ) : (
          footer && <div className="flex justify-end gap-2 border-t border-gray-800 px-5 py-3">{footer}</div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/**
 * The controls inside `frame` that Tab reaches now, in order: shown, not disabled (by themselves or a fieldset), and not
 * taken out of the Tab order with a negative `tabIndex` (a tab list's unselected tabs, which its arrow keys reach).
 */
function focusableIn(frame: HTMLElement | null): HTMLElement[] {
  return Array.from(
    frame?.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea") ?? [],
  ).filter((el) => el.offsetParent !== null && !el.matches(":disabled") && el.tabIndex >= 0);
}
