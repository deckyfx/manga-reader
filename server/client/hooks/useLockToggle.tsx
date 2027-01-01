import { useMutation, useQueryClient } from "@tanstack/react-query";
import { setPageLocked } from "../api";
import { useToast } from "../components/Toast";

/** What the toggle needs of a page. */
interface LockablePage {
  id: string;
  locked: boolean;
}

/**
 * Locks a page (nothing changes it, no run and no edit, until it is unlocked; one never worked on becomes a finished
 * page with nothing found) or unlocks it, which keeps the page as it is. Nothing is lost either way, so nothing is
 * asked; the cards and the editor share this.
 */
export function useLockToggle() {
  const qc = useQueryClient();
  const toast = useToast();
  const lockM = useMutation({
    mutationFn: ({ id, locked }: { id: string; locked: boolean }) => setPageLocked(id, locked),
    onSuccess: (detail, { id }) => {
      qc.setQueryData(["studio-page", id], detail);
      void qc.invalidateQueries({ queryKey: ["studio-page", id] });
      void qc.invalidateQueries({ queryKey: ["workspace"] });
      void qc.invalidateQueries({ queryKey: ["workspaces"] });
      void qc.invalidateQueries({ queryKey: ["workspace-run"] });
      void qc.invalidateQueries({ queryKey: ["studio-pages"] });
    },
    onError: (error) => toast.error(error.message),
  });

  const toggle = (page: LockablePage) => lockM.mutate({ id: page.id, locked: !page.locked });
  /** The same, answering once it is done (a failure is told by the toast, and answers too). */
  const toggleAsync = (page: LockablePage): Promise<unknown> => lockM.mutateAsync({ id: page.id, locked: !page.locked }).catch(() => undefined);

  return { toggle, toggleAsync, pendingId: lockM.isPending ? lockM.variables.id : null };
}
