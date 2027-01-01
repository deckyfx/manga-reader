import { useMutation, useQueryClient } from "@tanstack/react-query";
import { setPageSkipped } from "../api";
import { useToast } from "../components/Toast";

/** What the toggle needs of a page. */
interface SkippablePage {
  id: string;
  skipped: boolean;
}

/**
 * Skips a page (left as it is from now on: runs pass it by; one never worked on becomes a finished page with nothing
 * found) or takes that back, which keeps the page as it is. Nothing is lost either way, so nothing is asked; the cards
 * and the editor share this.
 */
export function useSkipToggle() {
  const qc = useQueryClient();
  const toast = useToast();
  const skipM = useMutation({
    mutationFn: ({ id, skipped }: { id: string; skipped: boolean }) => setPageSkipped(id, skipped),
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

  const toggle = (page: SkippablePage) => skipM.mutate({ id: page.id, skipped: !page.skipped });

  return { toggle, pendingId: skipM.isPending ? skipM.variables.id : null };
}
