import { useMutation, useQueryClient } from "@tanstack/react-query";
import { setPageSkipped } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";

/** What the toggle needs of a page. */
interface SkippablePage {
  id: string;
  skipped: boolean;
  has_result: boolean;
}

/**
 * Skips a page (left as it is: its original is its finished image, and runs pass it by) or takes that back. Skipping a
 * page that has a result asks first, since what was done to it is replaced; the cards and the editor share this.
 */
export function useSkipToggle() {
  const qc = useQueryClient();
  const confirm = useConfirm();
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

  const toggle = async (page: SkippablePage) => {
    if (!page.skipped && page.has_result) {
      const ok = await confirm({
        title: "Skip this page?",
        message: "It is left as it is: its original becomes its finished image, and what was done to it — regions, text and lettering — is replaced. Working on it again starts from the original.",
        confirmLabel: "Skip",
        danger: true,
      });
      if (!ok) return;
    }
    skipM.mutate({ id: page.id, skipped: !page.skipped });
  };

  return { toggle, pendingId: skipM.isPending ? skipM.variables.id : null };
}
