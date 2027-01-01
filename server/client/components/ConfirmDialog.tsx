import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { ChoiceRequests, isConfirmed, type Choice } from "../lib/choice-requests";
import { useDialogHold } from "../stores/dialog-hold";

export type { Choice } from "../lib/choice-requests";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive action: red confirm button, and focus starts on Cancel so Enter can't confirm by accident. */
  danger?: boolean;
}

/** A second thing the dialog can do, beside its main action: "Delete and purge…" beside "Delete". */
export interface ChoiceAlternative {
  label: string;
  /** Destroys something: drawn in red. */
  danger?: boolean;
}

export interface ChoiceOptions extends ConfirmOptions {
  /** Offered between Cancel and the main action. Left out, the dialog is a plain confirmation. */
  alternative?: ChoiceAlternative;
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>;
type Choose = (options: ChoiceOptions) => Promise<Choice>;

const ChoiceContext = createContext<ChoiceRequests<ChoiceOptions> | null>(null);

/** Provides `useConfirm` and `useChoice`: one styled dialog for the whole app instead of the browser's native confirm. */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [requests] = useState(() => new ChoiceRequests<ChoiceOptions>());
  const dialog = useSyncExternalStore(requests.subscribe, () => requests.current);

  return (
    <ChoiceContext.Provider value={requests}>
      {children}
      {dialog && <ConfirmDialogView dialog={dialog} onClose={(choice) => requests.answer(choice)} />}
    </ChoiceContext.Provider>
  );
}

function useRequests(hook: string): ChoiceRequests<ChoiceOptions> {
  const requests = useContext(ChoiceContext);
  if (!requests) throw new Error(`${hook} must be used inside ConfirmProvider`);
  return requests;
}

/** Returns `confirm(options)`, resolving to true when the user confirms. Must be used inside `ConfirmProvider`. */
export function useConfirm(): Confirm {
  const requests = useRequests("useConfirm");
  // Stable for as long as the provider is: effects may list it
  return useCallback<Confirm>((options) => requests.ask(options).then(isConfirmed), [requests]);
}

/**
 * Returns `choose(options)`, the same dialog with a second action when `options.alternative` is given: resolves to
 * `"confirm"`, `"alternative"`, or false when cancelled. Must be used inside `ConfirmProvider`.
 */
export function useChoice(): Choose {
  const requests = useRequests("useChoice");
  return useCallback<Choose>((options) => requests.ask(options), [requests]);
}

function ConfirmDialogView({ dialog, onClose }: { dialog: ChoiceOptions; onClose: (choice: Choice) => void }) {
  const titleId = useId();
  const messageId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const alternativeRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Read by the key handler without making it a dependency, so focus isn't reset on every render
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // A destructive second action makes the dialog a dangerous one too: focus starts on Cancel
  const safeStart = dialog.danger || dialog.alternative?.danger;
  // While a page can't confirm whose session it is, only Cancel answers: the choice would act for whoever it turns out to be
  const held = useDialogHold((state) => state.reason);

  // Focus the safe choice, trap Tab inside the dialog, cancel on Escape, and hand focus back afterwards
  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    (safeStart ? cancelRef : confirmRef).current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current(false);
      } else if (e.key === "Tab") {
        const buttons = [cancelRef.current, alternativeRef.current, confirmRef.current].filter((b): b is HTMLButtonElement => b !== null && !b.disabled);
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        buttons[(index + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
      }
    };
    // Capture phase: the dialog handles keys before page shortcuts (e.g. the canvas's Delete or Escape)
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previouslyFocused?.focus();
    };
  }, [dialog, safeStart]);

  // A hold disables Confirm and the alternative, and a disabled button keeps no focus: Cancel, the one answer left, takes it
  useEffect(() => {
    if (held !== null) cancelRef.current?.focus();
  }, [held]);

  return (
    <div
      // Above the app's dialogs: a question asked from one (Replace?) must not open behind it
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={dialog.message ? messageId : undefined}
        className="w-full max-w-md rounded-xl border border-gray-800 bg-gray-900 shadow-xl"
      >
        <div className="flex gap-3 p-5">
          {dialog.danger && (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-900/50 text-red-300">
              <TriangleAlert size={18} />
            </span>
          )}
          <div className="min-w-0 space-y-1.5">
            <h2 id={titleId} className="text-sm font-semibold text-gray-100">{dialog.title}</h2>
            {dialog.message && <div id={messageId} className="text-sm text-gray-400">{dialog.message}</div>}
            {held !== null && <p className="text-sm text-amber-300">Couldn't confirm who is signed in ({held}), so only Cancel answers until it is.</p>}
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-gray-800 px-5 py-3">
          <button
            ref={cancelRef}
            onClick={() => onClose(false)}
            className="rounded-lg px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
          >
            {dialog.cancelLabel ?? "Cancel"}
          </button>
          {dialog.alternative && (
            // Outlined rather than solid, so the main action stays the obvious one
            <button
              ref={alternativeRef}
              disabled={held !== null}
              onClick={() => onClose("alternative")}
              className={`rounded-lg border px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 ${
                dialog.alternative.danger
                  ? "border-red-500/60 text-red-300 hover:bg-red-900/40 focus-visible:ring-red-500"
                  : "border-gray-700 text-gray-200 hover:bg-gray-800 focus-visible:ring-indigo-500"
              }`}
            >
              {dialog.alternative.label}
            </button>
          )}
          <button
            ref={confirmRef}
            disabled={held !== null}
            onClick={() => onClose("confirm")}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 ${
              dialog.danger ? "bg-red-600 hover:bg-red-500 focus-visible:ring-red-500" : "bg-indigo-600 hover:bg-indigo-500 focus-visible:ring-indigo-500"
            }`}
          >
            {dialog.confirmLabel ?? "Confirm"}
          </button>
        </div>
      </div>
    </div>
  );
}
