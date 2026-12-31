import { create } from "zustand";

interface DialogHoldState {
  /** Why nothing a dialog would send may be sent now, or null when dialogs work as usual. */
  reason: string | null;
  setReason: (reason: string | null) => void;
}

/**
 * Holds every open dialog's actions while a page can't confirm whose session it is (the account page, after a background
 * lookup failed). A store rather than a context, because confirmations are drawn at the root, outside the page. A held
 * dialog keeps what was typed in sight and can still be closed; it sends nothing until the hold is lifted.
 */
export const useDialogHold = create<DialogHoldState>((set) => ({
  reason: null,
  setReason: (reason) => set({ reason }),
}));
